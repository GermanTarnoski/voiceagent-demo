/**
 * `users` stores birth year as `dob date` OR `birth_year smallint` (year-only registrations omit `dob`).
 * Year is always derived via COALESCE(EXTRACT(YEAR FROM dob), birth_year).
 */

import { fetch } from "./db.js";

export interface Child {
  userId: number;
  firstName: string;
  birthYear: number | null;
  programIds: number[];
}

/** A recognized family keyed on the calling parent. */
export interface Caller {
  parentUserId: number;
  firstName: string;
  lastName: string;
  phone: string;
  children: Child[];
}

function digitsOnly(phone: string): string {
  return phone.replace(/\D/g, "");
}

/** Returns null for unknown callers — not an error, just an unrecognized number. */
export async function recognizeCaller(phone: string): Promise<Caller | null> {
  const normalized = digitsOnly(phone);
  // Anonymous/withheld caller ID — don't match against rows with empty/non-numeric phones.
  if (!normalized) return null;

  const parents = await fetch<{
    user_id: number;
    first_name: string;
    last_name: string;
    phone: string;
  }>(
    `SELECT user_id, first_name, last_name, phone
     FROM users
     WHERE regexp_replace(phone, '[^0-9]', '', 'g') = $1
     LIMIT 1`,
    [normalized]
  );

  if (parents.length === 0) return null;
  const parent = parents[0];

  const childRows = await fetch<{
    user_id: number;
    first_name: string;
    birth_year: number | null;
    program_id: number;
  }>(
    `SELECT c.user_id, c.first_name,
            COALESCE(EXTRACT(YEAR FROM c.dob)::int, c.birth_year) AS birth_year,
            pb.program_id
     FROM program_bookings pb
     JOIN users c ON c.user_id = pb.user_id
     WHERE pb.parent_id = $1
       AND pb.status = 1
       AND (c.dob IS NOT NULL OR c.birth_year IS NOT NULL)`,
    [parent.user_id]
  );

  const childMap = new Map<number, Child>();
  for (const row of childRows) {
    if (!childMap.has(row.user_id)) {
      childMap.set(row.user_id, {
        userId: row.user_id,
        firstName: row.first_name,
        birthYear: row.birth_year,
        programIds: [],
      });
    }
    childMap.get(row.user_id)!.programIds.push(row.program_id);
  }

  return {
    parentUserId: parent.user_id,
    firstName: parent.first_name,
    lastName: parent.last_name,
    phone: parent.phone,
    children: Array.from(childMap.values()),
  };
}

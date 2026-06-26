/**
 * Schedule answers come from `programs.weekday + start_time`, not a separate schedule table.
 * `min_dob`/`max_dob` are DATE columns (dob windows, not ages).
 */

import { fetch } from "./db.js";

export interface Program {
  programId: number;
  name: string;
  price: number | null;
  weekday: string | null;
  seasonTime: string | null;
  startDate: string | null;
  sessionLength: string | null;
  category: string | null;
  ageMin: string | null;
  ageMax: string | null;
}

export interface SearchProgramsParams {
  query?: string | null;
  yearOfBirth?: number | null;
  dayOfWeek?: string | null;
  timeOfDay?: string | null;
}

/** Structured result wrapper — never return null/[] to Claude. */
type ProgramResult =
  | { found: true; programs: Program[] }
  | { found: false; reason: string };

/** Approximate a date of birth from a year of birth (mid-year), for comparing
 * against the min_dob/max_dob dob-window columns. */
function yobToApproxDob(yearOfBirth: number): string {
  return `${yearOfBirth}-06-15`;
}

interface ProgramRow {
  program_id: number;
  name: string;
  price: number | null;
  start_time: string | null;
  start_date: Date | null;
  session_length: string | null;
  weekday: string | null;
  category: string | null;
  min_dob: Date | null;
  max_dob: Date | null;
}

function mapRow(row: ProgramRow): Program {
  return {
    programId: row.program_id,
    name: row.name,
    price: row.price != null ? Number(row.price) : null,
    weekday: row.weekday ?? null,
    seasonTime: row.start_time ?? null,
    startDate: row.start_date ? (row.start_date as Date).toISOString().slice(0, 10) : null,
    sessionLength: row.session_length ?? null,
    category: row.category ?? null,
    ageMin: row.min_dob ? (row.min_dob as Date).toISOString().slice(0, 10) : null,
    ageMax: row.max_dob ? (row.max_dob as Date).toISOString().slice(0, 10) : null,
  };
}

export async function searchPrograms(params: SearchProgramsParams = {}): Promise<ProgramResult> {
  const conditions: string[] = ["visible = true", "status = '1'"];
  const args: unknown[] = [];

  if (params.query) {
    args.push(`%${params.query}%`);
    conditions.push(
      `(name ILIKE $${args.length} OR category ILIKE $${args.length})`
    );
  }

  if (params.yearOfBirth != null) {
    // Compare an approximate dob against the date-of-birth window
    // (min_dob <= dob <= max_dob means eligible).
    args.push(yobToApproxDob(params.yearOfBirth));
    const n = args.length;
    // NULL min_dob/max_dob means "no age limit" on that side — don't exclude.
    conditions.push(
      `(min_dob IS NULL OR min_dob <= $${n}::date) AND (max_dob IS NULL OR max_dob >= $${n}::date)`
    );
  }

  if (params.dayOfWeek) {
    args.push(params.dayOfWeek);
    conditions.push(`weekday ILIKE $${args.length}`);
  }

  if (params.timeOfDay) {
    args.push(`%${params.timeOfDay}%`);
    conditions.push(`start_time ILIKE $${args.length}`);
  }

  const where = conditions.join(" AND ");
  const rows = await fetch<ProgramRow>(
    `SELECT program_id, name, price, start_time,
            start_date, session_length, weekday, category, min_dob, max_dob
     FROM programs
     WHERE ${where}
     ORDER BY start_date, weekday, start_time
     LIMIT 20`,
    args
  );

  if (rows.length === 0) {
    return { found: false, reason: "no matching program" };
  }
  return { found: true, programs: rows.map(mapRow) };
}

/** Fetches enrolled-family programs for the greeting. Not a Claude tool. Returns [] on empty input. */
export async function getProgramsByIds(programIds: number[]): Promise<Program[]> {
  if (programIds.length === 0) return [];
  const rows = await fetch<ProgramRow>(
    `SELECT program_id, name, price, start_time,
            start_date, session_length, weekday, category, min_dob, max_dob
     FROM programs
     WHERE program_id = ANY($1::int[])`,
    [programIds]
  );
  return rows.map(mapRow);
}

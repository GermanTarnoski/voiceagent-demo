/**
 * Process-wide Postgres connection pool. All SQL lives in knowledge/families,
 * knowledge/programs, and knowledge/vectorstore. Not here.
 */

import { Pool, type QueryResultRow } from "pg";
import { settings } from "../config.js";

let pool: Pool | null = null;

export async function openPool(): Promise<void> {
  if (pool !== null) return;
  pool = new Pool({ connectionString: settings.databaseUrl });
  await pool.query("SELECT 1");
}

export async function closePool(): Promise<void> {
  if (pool === null) return;
  await pool.end();
  pool = null;
}

export async function fetch<T extends QueryResultRow = any>(
  query: string,
  params: ReadonlyArray<unknown> = []
): Promise<T[]> {
  if (pool === null) {
    throw new Error("DB pool not open — call openPool() at startup first.");
  }
  const result = await pool.query<T>(query, params as unknown[]);
  return result.rows;
}

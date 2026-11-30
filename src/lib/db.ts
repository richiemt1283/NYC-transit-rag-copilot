import { Pool, type QueryResultRow } from "pg";

declare global {
  var __nycTransitPool: Pool | undefined;
}

export function getPool(): Pool {
  if (!globalThis.__nycTransitPool) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error(
        "DATABASE_URL is not set. Copy .env.example to .env and configure PostgreSQL with pgvector."
      );
    }
    const isLocal =
      connectionString.includes("localhost") ||
      connectionString.includes("127.0.0.1");

    globalThis.__nycTransitPool = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30_000,
      ...(isLocal ? {} : { ssl: { rejectUnauthorized: false } }),
    });
  }
  return globalThis.__nycTransitPool;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params: unknown[] = []
): Promise<T[]> {
  const pool = getPool();
  const result = await pool.query<T>(text, params);
  return result.rows;
}

export function formatPgVector(values: number[]): string {
  return `[${values.map((v) => (Number.isFinite(v) ? v : 0)).join(",")}]`;
}

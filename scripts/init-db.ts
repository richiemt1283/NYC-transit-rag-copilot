import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { getPool } from "../src/lib/db";

async function main() {
  const schemaPath = path.join(process.cwd(), "db", "schema.sql");
  const sql = await fs.readFile(schemaPath, "utf-8");
  const pool = getPool();

  console.log("Applying PostgreSQL schema from db/schema.sql...");
  await pool.query(sql);
  console.log("Schema initialized successfully (pgvector + tsvector + GTFS tables).");
  await pool.end();
}

main().catch((err) => {
  console.error("Failed to initialize database:", err);
  process.exit(1);
});

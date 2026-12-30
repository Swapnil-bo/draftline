import { drizzle } from "drizzle-orm/node-postgres";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema.js";

export type Database = NodePgDatabase<typeof schema>;

export interface DatabaseHandle {
  readonly db: Database;
  readonly pool: Pool;
  close(): Promise<void>;
}

export function openDatabase(connectionString: string): DatabaseHandle {
  const pool = new Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000 });
  // An idle connection dropping (e.g. Postgres restarting) must not crash the process.
  pool.on("error", (error) => console.error("postgres pool:", error.message));
  return { db: drizzle(pool, { schema }), pool, close: () => pool.end() };
}

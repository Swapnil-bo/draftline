/** Shared by integration tests. Each caller gets the TEST database, wiped and freshly migrated. */
import { loadConfig } from "../config.js";
import { openDatabase } from "./client.js";
import type { DatabaseHandle } from "./client.js";
import { migrateDatabase } from "./migrate.js";

export async function freshTestDatabase(): Promise<DatabaseHandle> {
  try {
    process.loadEnvFile(new URL("../../.env", import.meta.url));
  } catch {
    // No .env file: the variables may come from the environment instead (e.g. CI).
  }
  const { testDatabaseUrl } = loadConfig();
  if (testDatabaseUrl === null) {
    throw new Error("Integration tests need TEST_DATABASE_URL: see apps/server/.env.example");
  }

  const handle = openDatabase(testDatabaseUrl);
  // Second safety net before DROP SCHEMA: only ever wipe a database whose name says "test".
  const { rows } = await handle.pool.query<{ name: string }>("select current_database() as name");
  if (!rows[0]?.name.endsWith("_test")) {
    await handle.close();
    throw new Error("refusing to wipe a database whose name does not end in _test");
  }
  await handle.pool.query(
    "drop schema if exists drizzle cascade; drop schema public cascade; create schema public;",
  );
  await migrateDatabase(handle.db);
  return handle;
}

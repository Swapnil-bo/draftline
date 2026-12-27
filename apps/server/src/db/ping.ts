/** `pnpm --filter @draftline/server db:ping` - can we reach the configured databases? */
import { Client } from "pg";
import { ConfigError, loadConfig } from "../config.js";

async function ping(label: string, connectionString: string): Promise<boolean> {
  const client = new Client({ connectionString, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const result = await client.query<{ version: string; database: string; role: string }>(
      `select current_setting('server_version') as version,
              current_database() as database,
              current_user as role`,
    );
    const row = result.rows[0];
    console.log(
      `${label}: ok - PostgreSQL ${row?.version}, database ${row?.database}, role ${row?.role}`,
    );
    return true;
  } catch (error) {
    console.error(`${label}: FAILED - ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  let ok = await ping("DATABASE_URL", config.databaseUrl);
  if (config.testDatabaseUrl !== null) {
    ok = (await ping("TEST_DATABASE_URL", config.testDatabaseUrl)) && ok;
  }
  if (!ok) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exitCode = 1;
});

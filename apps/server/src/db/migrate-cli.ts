/** `pnpm --filter @draftline/server db:migrate` */
import { ConfigError, loadConfig } from "../config.js";
import { openDatabase } from "./client.js";
import { migrateDatabase } from "./migrate.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const targets = [
    ["DATABASE_URL", config.databaseUrl],
    ["TEST_DATABASE_URL", config.testDatabaseUrl],
  ] as const;
  for (const [name, url] of targets) {
    if (url === null) continue;
    const handle = openDatabase(url);
    try {
      await migrateDatabase(handle.db);
      console.log(`${name}: migrations applied`);
    } finally {
      await handle.close();
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigError ? error.message : error);
  process.exitCode = 1;
});

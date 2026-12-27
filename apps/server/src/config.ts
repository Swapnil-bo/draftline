/** Runtime configuration, read from environment variables. */
export interface Config {
  readonly databaseUrl: string;
  /** A separate database the integration tests may wipe; null when not configured. */
  readonly testDatabaseUrl: string | null;
}

/** Messages never contain the offending value, because connection strings carry passwords. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

function parsePostgresUrl(name: string, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a valid URL`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new ConfigError(`${name} must start with postgres:// or postgresql://`);
  }
  if (url.pathname.length <= 1) throw new ConfigError(`${name} must name a database`);
  return url;
}

/** host:port/database, treating the usual spellings of "this machine" as equal. */
function databaseIdentity(url: URL): string {
  const host = ["127.0.0.1", "[::1]", ""].includes(url.hostname) ? "localhost" : url.hostname;
  return `${host}:${url.port || "5432"}${url.pathname}`;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const databaseUrl = env["DATABASE_URL"];
  if (!databaseUrl) {
    throw new ConfigError(
      "DATABASE_URL is not set (copy apps/server/.env.example to apps/server/.env)",
    );
  }
  const main = parsePostgresUrl("DATABASE_URL", databaseUrl);

  const testDatabaseUrl = env["TEST_DATABASE_URL"] || null;
  if (testDatabaseUrl !== null) {
    const test = parsePostgresUrl("TEST_DATABASE_URL", testDatabaseUrl);
    if (databaseIdentity(test) === databaseIdentity(main)) {
      throw new ConfigError("TEST_DATABASE_URL must differ from DATABASE_URL: tests wipe it");
    }
  }
  return { databaseUrl, testDatabaseUrl };
}

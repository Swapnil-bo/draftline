import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "./config.js";

const DEV = "postgres://draftline:s3cret@localhost:5432/draftline";
const TEST = "postgres://draftline:s3cret@localhost:5432/draftline_test";

describe("loadConfig", () => {
  it("reads both database URLs", () => {
    expect(loadConfig({ DATABASE_URL: DEV, TEST_DATABASE_URL: TEST })).toEqual({
      databaseUrl: DEV,
      testDatabaseUrl: TEST,
    });
  });

  it("treats the test database as optional", () => {
    expect(loadConfig({ DATABASE_URL: DEV }).testDatabaseUrl).toBeNull();
  });

  it("requires DATABASE_URL and says how to fix it", () => {
    expect(() => loadConfig({})).toThrow(/\.env\.example/);
  });

  it("rejects URLs that are not PostgreSQL or name no database", () => {
    for (const bad of ["nonsense", "mysql://a@localhost/db", "postgres://a@localhost:5432"]) {
      expect(() => loadConfig({ DATABASE_URL: bad })).toThrow(ConfigError);
    }
  });

  it("refuses to let tests wipe the development database, however it is spelled", () => {
    for (const same of [
      DEV,
      "postgresql://other:pw@127.0.0.1/draftline",
      "postgres://draftline@[::1]:5432/draftline",
    ]) {
      expect(() => loadConfig({ DATABASE_URL: DEV, TEST_DATABASE_URL: same })).toThrow(/differ/);
    }
  });

  it("never puts a password into an error message", () => {
    const attempts = [
      { DATABASE_URL: "mysql://u:s3cret@localhost/db" },
      { DATABASE_URL: DEV, TEST_DATABASE_URL: DEV },
    ];
    for (const env of attempts) {
      expect(() => loadConfig(env)).toThrow(ConfigError);
      try {
        loadConfig(env);
      } catch (error) {
        expect(String(error)).not.toContain("s3cret");
      }
    }
  });
});

import { describe, expect, it } from "vitest";
import { ConfigError } from "./config.js";
import { loadServerConfig } from "./server-config.js";

const DATABASE_URL = "postgres://u:p@localhost:5432/draftline";

describe("loadServerConfig", () => {
  it("returns a JWT secret of 32 characters or more", () => {
    const JWT_SECRET = "a".repeat(32);
    expect(loadServerConfig({ DATABASE_URL, JWT_SECRET }).jwtSecret).toBe(JWT_SECRET);
  });

  it("reads SNAPSHOT_EVERY, defaulting to 200", () => {
    const env = { DATABASE_URL, JWT_SECRET: "a".repeat(32) };
    expect(loadServerConfig(env).snapshotEvery).toBe(200);
    expect(loadServerConfig({ ...env, SNAPSHOT_EVERY: "50" }).snapshotEvery).toBe(50);
    for (const SNAPSHOT_EVERY of ["0", "-1", "1.5", "many"]) {
      expect(() => loadServerConfig({ ...env, SNAPSHOT_EVERY })).toThrow(ConfigError);
    }
  });

  it("refuses a missing or short secret without echoing it", () => {
    for (const JWT_SECRET of [undefined, "", "tooshort".repeat(3)]) {
      expect(() => loadServerConfig({ DATABASE_URL, JWT_SECRET })).toThrow(ConfigError);
    }
    expect(() => loadServerConfig({ DATABASE_URL, JWT_SECRET: "hunter2" })).not.toThrow(/hunter2/);
  });
});

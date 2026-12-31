import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "./db/client.js";
import { freshTestDatabase } from "./db/database.test-helper.js";
import { loadConfig } from "./config.js";
import { startServer } from "./server.js";
import type { ServerConfig } from "./server-config.js";

let handle: DatabaseHandle;
let config: ServerConfig;
beforeAll(async () => {
  handle = await freshTestDatabase(); // also loads .env
  const { testDatabaseUrl } = loadConfig();
  config = {
    databaseUrl: testDatabaseUrl ?? "",
    testDatabaseUrl: null,
    jwtSecret: "test-secret-".repeat(4),
  };
});
afterAll(async () => {
  await handle?.close();
});

describe("startServer", () => {
  it("serves real HTTP on localhost until stopped", async () => {
    const server = await startServer(config, 0); // 0: any free port
    try {
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const response = await fetch(`${server.url}/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: "live@example.com",
          password: "correct horse battery",
          displayName: "Live",
        }),
      });
      expect(response.status).toBe(201);
    } finally {
      await server.stop();
    }
    await expect(fetch(`${server.url}/auth/me`)).rejects.toThrow();
  });

  it("refuses to start without a reachable database", async () => {
    const unreachable = { ...config, databaseUrl: "postgres://u:p@127.0.0.1:1/draftline" };
    await expect(startServer(unreachable, 0)).rejects.toThrow(/ECONNREFUSED/);
  });

  it("refuses to start on a port that is taken", async () => {
    const first = await startServer(config, 0);
    try {
      const port = Number(new URL(first.url).port);
      await expect(startServer(config, port)).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await first.stop();
    }
  });
});

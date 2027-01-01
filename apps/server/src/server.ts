/** Connects to the database and listens. main.ts adds the process handling around it. */
import type { AddressInfo } from "node:net";
import { buildApp } from "./app.js";
import { openDatabase } from "./db/client.js";
import type { ServerConfig } from "./server-config.js";

export interface RunningServer {
  readonly url: string;
  stop(): Promise<void>;
}

export async function startServer(config: ServerConfig, port: number): Promise<RunningServer> {
  const database = openDatabase(config.databaseUrl);
  try {
    await database.pool.query("select 1"); // fail at startup, not on the first request
    const app = await buildApp({
      db: database.db,
      jwtSecret: config.jwtSecret,
      ...(config.snapshotEvery === undefined ? {} : { snapshotEvery: config.snapshotEvery }),
    });
    await app.listen({ host: "127.0.0.1", port });
    // Read back from the socket: Fastify's own URL says 127.0.0.1 even when bound to every interface.
    const bound = app.server.address() as AddressInfo;
    return {
      url: `http://${bound.address}:${bound.port}`,
      async stop() {
        await app.close(); // finishes requests in flight before the pool goes away
        await database.close();
      },
    };
  } catch (error) {
    await database.close();
    throw error;
  }
}

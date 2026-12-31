/** `pnpm dev` - run the server on 127.0.0.1 (port 3000, or PORT). */
import { ConfigError } from "./config.js";
import { loadServerConfig } from "./server-config.js";
import { startServer } from "./server.js";

async function main(): Promise<void> {
  const port = Number(process.env["PORT"] || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError("PORT must be a whole number from 1 to 65535");
  }
  const server = await startServer(loadServerConfig(), port);
  console.log(`draftline server listening on ${server.url} (Ctrl+C to stop)`);

  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return; // Ctrl+C can arrive twice: once from the terminal, once from pnpm
    stopping = true;
    server.stop().then(
      () => console.log("draftline server stopped"),
      (error: unknown) => {
        console.error("shutdown failed:", error);
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  const { message, code } = error as { message?: string; code?: string };
  console.error(
    error instanceof ConfigError ? error.message : `could not start: ${message || code}`,
  );
  process.exitCode = 1;
});

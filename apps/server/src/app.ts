/** Builds the HTTP app without listening, so tests can drive it in memory. */
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { hashPassword, verifyPassword } from "./auth/password.js";
import { registerAuthRoutes } from "./auth/routes.js";
import type { Passwords } from "./auth/routes.js";
import { createTokens } from "./auth/tokens.js";
import type { Database } from "./db/client.js";
import { installErrorHandlers } from "./http/errors.js";

export interface AppOptions {
  readonly db: Database;
  readonly jwtSecret: string;
  readonly passwords?: Passwords;
  readonly log?: (line: string) => void;
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({ bodyLimit: 16 * 1024 });
  installErrorHandlers(app, options.log ?? ((line) => console.error(line)));
  await registerAuthRoutes(app, {
    db: options.db,
    tokens: createTokens(options.jwtSecret),
    passwords: options.passwords ?? { hash: hashPassword, verify: verifyPassword },
  });
  return app;
}

/** Builds the HTTP app without listening, so tests can drive it in memory. */
import { CloseCode } from "@draftline/shared";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { hashPassword, verifyPassword } from "./auth/password.js";
import { createRequireSession } from "./auth/require-session.js";
import { registerAuthRoutes } from "./auth/routes.js";
import type { Passwords } from "./auth/routes.js";
import { createTokens } from "./auth/tokens.js";
import type { Database } from "./db/client.js";
import { registerDocumentRoutes } from "./documents/routes.js";
import { installErrorHandlers } from "./http/errors.js";
import { registerShareLinkRoutes } from "./share-links/routes.js";
import { registerSyncUpgrade } from "./sync/upgrade.js";
import type { ConnectionHandler } from "./sync/upgrade.js";
import { registerMemberRoutes } from "./workspaces/member-routes.js";
import { registerWorkspaceRoutes } from "./workspaces/routes.js";

export interface AppOptions {
  readonly db: Database;
  readonly jwtSecret: string;
  readonly passwords?: Passwords;
  readonly log?: (line: string) => void;
  readonly onConnection?: ConnectionHandler;
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({ bodyLimit: 16 * 1024 });
  const log = options.log ?? ((line: string) => console.error(line));
  installErrorHandlers(app, log);
  const { db } = options;
  const tokens = createTokens(options.jwtSecret);
  const requireSession = createRequireSession(db, tokens);
  await registerAuthRoutes(app, {
    db,
    tokens,
    requireSession,
    passwords: options.passwords ?? { hash: hashPassword, verify: verifyPassword },
  });
  registerWorkspaceRoutes(app, { db, requireSession });
  registerMemberRoutes(app, { db, requireSession });
  registerDocumentRoutes(app, { db, requireSession });
  registerShareLinkRoutes(app, { db, requireSession });
  // Rooms arrive in Part 8b; until then an authorized socket is closed politely.
  const onConnection: ConnectionHandler =
    options.onConnection ?? ((socket) => socket.close(CloseCode.GoingAway, "sync not ready"));
  registerSyncUpgrade(app, { db, tokens, onConnection, log });
  return app;
}

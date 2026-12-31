/** The signed-in check every protected route starts with. */
import type { FastifyRequest } from "fastify";
import type { Database } from "../db/client.js";
import { ApiError } from "../http/errors.js";
import { authenticate } from "./authenticate.js";
import type { Session } from "./authenticate.js";
import type { Tokens } from "./tokens.js";

export type RequireSession = (request: FastifyRequest) => Promise<Session>;

export function createRequireSession(db: Database, tokens: Tokens): RequireSession {
  return async (request) => {
    const match = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? "");
    const session = match?.[1] ? await authenticate(db, tokens, match[1]) : null;
    if (session === null) throw new ApiError(401, "unauthorized", "Sign in to continue");
    return session;
  };
}

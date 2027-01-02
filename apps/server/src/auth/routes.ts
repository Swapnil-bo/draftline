import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { loginRequestSchema, registerRequestSchema } from "@draftline/shared";
import type { AuthResponse, User } from "@draftline/shared";
import type { Database } from "../db/client.js";
import { users } from "../db/schema.js";
import { ApiError, parseBody } from "../http/errors.js";
import type { Revoke } from "../sync/revocations.js";
import type { LoginLimiter } from "./login-limiter.js";
import type { hashPassword, verifyPassword } from "./password.js";
import type { RequireSession } from "./require-session.js";
import type { Tokens } from "./tokens.js";

export interface Passwords {
  readonly hash: typeof hashPassword;
  readonly verify: typeof verifyPassword;
}

export interface AuthDependencies {
  readonly db: Database;
  readonly tokens: Tokens;
  readonly passwords: Passwords;
  readonly requireSession: RequireSession;
  readonly revoke: Revoke;
  readonly logins: LoginLimiter;
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  { db, tokens, passwords, requireSession, revoke, logins }: AuthDependencies,
): Promise<void> {
  // Verified against when the email is unknown, so both failures cost the same time.
  const dummyHash = await passwords.hash("no account has this password");

  const respond = async (user: User, tokenVersion: number): Promise<AuthResponse> => ({
    token: await tokens.sign({ userId: user.id, tokenVersion }),
    user,
  });

  app.post("/auth/register", async (request, reply) => {
    const { email, password, displayName } = parseBody(registerRequestSchema, request.body);
    const passwordHash = await passwords.hash(password);
    // The unique index decides, so two simultaneous registrations cannot both win.
    const [user] = await db
      .insert(users)
      .values({ email, passwordHash, displayName })
      .onConflictDoNothing({ target: users.email })
      .returning({ id: users.id, email: users.email, displayName: users.displayName });
    if (!user) throw new ApiError(409, "email_taken", "That email is already registered");
    reply.code(201);
    return respond(user, 0);
  });

  app.post("/auth/login", async (request, reply) => {
    const { email, password } = parseBody(loginRequestSchema, request.body);
    // Counted before the password is checked, or parallel guesses would all get through.
    const attempt = `${email}\n${request.ip}`;
    const wait = logins.attempt(attempt);
    if (wait !== null) {
      reply.header("retry-after", wait);
      throw new ApiError(429, "rate_limited", "Too many failed sign-ins. Try again later");
    }
    const [row] = await db.select().from(users).where(eq(users.email, email));
    const matches = await passwords.verify(password, row?.passwordHash ?? dummyHash);
    if (!row || !matches) {
      throw new ApiError(401, "invalid_credentials", "Wrong email or password");
    }
    logins.succeeded(attempt);
    const user = { id: row.id, email: row.email, displayName: row.displayName };
    return respond(user, row.tokenVersion);
  });

  /** Ends every session of this user, on all devices. */
  app.post("/auth/logout", async (request, reply) => {
    const { user, tokenVersion } = await requireSession(request);
    await db
      .update(users)
      .set({ tokenVersion: sql`${users.tokenVersion} + 1` })
      .where(and(eq(users.id, user.id), eq(users.tokenVersion, tokenVersion)));
    revoke((s) => s.userId === user.id, "signed out");
    return reply.code(204).send();
  });

  app.get("/auth/me", async (request) => (await requireSession(request)).user);
}

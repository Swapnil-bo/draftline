/** Token to user. REST uses this now; the WebSocket upgrade will use it too. */
import { and, eq } from "drizzle-orm";
import type { User } from "@draftline/shared";
import type { Database } from "../db/client.js";
import { users } from "../db/schema.js";
import type { Tokens } from "./tokens.js";

export interface Session {
  readonly user: User;
  readonly tokenVersion: number;
}

export async function authenticate(
  db: Database,
  tokens: Tokens,
  token: string,
): Promise<Session | null> {
  const claims = await tokens.verify(token);
  if (claims === null) return null;
  const [user] = await db
    .select({ id: users.id, email: users.email, displayName: users.displayName })
    .from(users)
    .where(and(eq(users.id, claims.userId), eq(users.tokenVersion, claims.tokenVersion)));
  return user ? { user, tokenVersion: claims.tokenVersion } : null;
}

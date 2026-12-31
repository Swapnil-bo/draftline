/** Who may touch a workspace. Outsiders get 404, so they cannot tell that it exists. */
import { and, eq } from "drizzle-orm";
import { can } from "@draftline/shared";
import type { Permission, Role } from "@draftline/shared";
import type { Database } from "../db/client.js";
import { memberships } from "../db/schema.js";
import { ApiError } from "../http/errors.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const workspaceNotFound = (): ApiError =>
  new ApiError(404, "not_found", "Workspace not found");
export const memberNotFound = (): ApiError => new ApiError(404, "not_found", "Member not found");

/**
 * An id from the URL, lowercased. The database ignores UUID case but `===` does not, so comparing
 * the raw text would let an upper-case id slip past a check.
 */
export function parseId(value: string, notFound: () => ApiError): string {
  const id = value.toLowerCase();
  if (!UUID.test(id)) throw notFound();
  return id;
}

export async function requireMembership(
  db: Pick<Database, "select">,
  workspaceId: string,
  userId: string,
): Promise<Role> {
  const [membership] = await db
    .select({ role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId)));
  if (!membership) throw workspaceNotFound();
  return membership.role;
}

export function requirePermission(role: Role, permission: Permission): void {
  if (!can(role, permission)) {
    throw new ApiError(403, "forbidden", "Your role does not allow this");
  }
}

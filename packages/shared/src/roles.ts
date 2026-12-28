import { z } from "zod";

export const roleSchema = z.enum(["owner", "editor", "commenter", "viewer"]);
export type Role = z.infer<typeof roleSchema>;

/** A share link can never grant ownership. */
export const shareRoleSchema = z.enum(["editor", "commenter", "viewer"]);
export type ShareRole = z.infer<typeof shareRoleSchema>;

export type Permission = "read" | "comment" | "edit" | "manage";

/** The ONE place that says what a role may do. */
const GRANTS: Record<Role, readonly Permission[]> = {
  owner: ["read", "comment", "edit", "manage"],
  editor: ["read", "comment", "edit"],
  commenter: ["read", "comment"],
  viewer: ["read"],
};

export function can(role: Role, permission: Permission): boolean {
  return GRANTS[role].includes(permission);
}

const RANK: Record<Role, number> = { viewer: 0, commenter: 1, editor: 2, owner: 3 };

/** When someone has access two ways (membership and a share link), the stronger role wins. */
export function strongestRole(a: Role | null, b: Role | null): Role | null {
  if (a === null) return b;
  if (b === null) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

/**
 * REST payloads. Request schemas are STRICT: an unknown key is an error, so a client cannot smuggle
 * in fields like "role" or "ownerId" and hope something copies them through.
 */
import { z } from "zod";
import { roleSchema, shareRoleSchema } from "./roles.js";

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
/** The upper bound stops someone making the server hash megabytes. */
const password = z.string().min(8).max(200);
const name = z.string().trim().min(1).max(80);
const title = z.string().trim().min(1).max(200);

export const registerRequestSchema = z.strictObject({ email, password, displayName: name });
export const loginRequestSchema = z.strictObject({ email, password: z.string().min(1).max(200) });

export const createWorkspaceRequestSchema = z.strictObject({ name });
export const addMemberRequestSchema = z.strictObject({ email, role: roleSchema });
export const updateMemberRequestSchema = z.strictObject({ role: roleSchema });

export const createDocumentRequestSchema = z.strictObject({ title });
export const updateDocumentRequestSchema = z.strictObject({ title });

export const createShareLinkRequestSchema = z.strictObject({
  role: shareRoleSchema,
  expiresInHours: z
    .int()
    .min(1)
    .max(24 * 30)
    .optional(),
});
export const redeemShareLinkRequestSchema = z.strictObject({ token: z.string().min(1).max(200) });

export const userSchema = z.object({ id: z.uuid(), email: z.email(), displayName: name });
export const authResponseSchema = z.object({ token: z.string(), user: userSchema });
export const workspaceSchema = z.object({ id: z.uuid(), name, role: roleSchema });
export const memberSchema = z.object({
  userId: z.uuid(),
  email: z.email(),
  displayName: name,
  role: roleSchema,
});
export const documentSchema = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  title,
  updatedAt: z.iso.datetime(),
  role: roleSchema,
});
export const shareLinkSchema = z.object({
  id: z.uuid(),
  role: shareRoleSchema,
  expiresAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  /** Present only in the creation response: the server stores just a hash of it. */
  token: z.string().optional(),
});
export const apiErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

export type RegisterRequest = z.infer<typeof registerRequestSchema>;
export type LoginRequest = z.infer<typeof loginRequestSchema>;
export type User = z.infer<typeof userSchema>;
export type AuthResponse = z.infer<typeof authResponseSchema>;
export type Workspace = z.infer<typeof workspaceSchema>;
export type Member = z.infer<typeof memberSchema>;
export type Document = z.infer<typeof documentSchema>;
export type ShareLink = z.infer<typeof shareLinkSchema>;

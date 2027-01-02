/** Who may open a document: a workspace member, the holder of a live share link, or both. */
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import { strongestRole } from "@draftline/shared";
import type { Document, Role, ShareRole } from "@draftline/shared";
import type { Database } from "../db/client.js";
import { documents, memberships, shareLinks } from "../db/schema.js";
import { ApiError } from "../http/errors.js";
import { hashShareToken } from "../share-links/token.js";

export const documentNotFound = (): ApiError =>
  new ApiError(404, "not_found", "Document not found");

export const columns = {
  id: documents.id,
  workspaceId: documents.workspaceId,
  title: documents.title,
  updatedAt: documents.updatedAt,
};
type Row = { id: string; workspaceId: string; title: string; updatedAt: Date };
export const toDocument = (row: Row, role: Role): Document => ({
  ...row,
  updatedAt: row.updatedAt.toISOString(),
  role,
});

/** Not revoked and not expired, by the database's clock. */
export const linkIsLive = () =>
  and(
    isNull(shareLinks.revokedAt),
    or(isNull(shareLinks.expiresAt), gt(shareLinks.expiresAt, sql`now()`)),
  );

export interface ShareGrant {
  readonly linkId: string;
  readonly documentId: string;
  readonly role: ShareRole;
  readonly expiresAt: Date | null;
}

/** Null for unknown, expired and revoked tokens alike. */
export async function findShareLink(
  db: Pick<Database, "select">,
  token: string,
): Promise<ShareGrant | null> {
  const [link] = await db
    .select({
      linkId: shareLinks.id,
      documentId: shareLinks.docId,
      role: shareLinks.role,
      expiresAt: shareLinks.expiresAt,
    })
    .from(shareLinks)
    .where(and(eq(shareLinks.tokenHash, hashShareToken(token)), linkIsLive()));
  return link ? { ...link, role: link.role as ShareRole } : null;
}

export interface Credentials {
  readonly userId: string | null;
  readonly shareToken: string | null;
}

/** The document with the caller's strongest role, or null if they have no way in. */
export async function openDocument(
  db: Pick<Database, "select">,
  documentId: string,
  { userId, shareToken }: Credentials,
): Promise<Document | null> {
  const [row] = await db.select(columns).from(documents).where(eq(documents.id, documentId));
  if (!row) return null;

  let role: Role | null = null;
  if (userId !== null) {
    const [membership] = await db
      .select({ role: memberships.role })
      .from(memberships)
      .where(and(eq(memberships.workspaceId, row.workspaceId), eq(memberships.userId, userId)));
    role = membership?.role ?? null;
  }
  if (shareToken !== null) {
    const link = await findShareLink(db, shareToken);
    if (link?.documentId === row.id) role = strongestRole(role, link.role);
  }
  return role === null ? null : toDocument(row, role);
}

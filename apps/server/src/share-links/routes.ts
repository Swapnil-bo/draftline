import { and, asc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { createShareLinkRequestSchema, redeemShareLinkRequestSchema } from "@draftline/shared";
import type { Document, ShareLink, ShareRole } from "@draftline/shared";
import type { Database } from "../db/client.js";
import { documents, memberships, shareLinks, workspaces } from "../db/schema.js";
import { documentNotFound, findShareLink, linkIsLive, openDocument } from "../documents/access.js";
import { ApiError, parseBody } from "../http/errors.js";
import { parseId, requirePermission } from "../workspaces/access.js";
import type { WorkspaceDependencies } from "../workspaces/routes.js";
import { hashShareToken, newShareToken } from "./token.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

const linkNotFound = () => new ApiError(404, "not_found", "Share link not found");

const columns = {
  id: shareLinks.id,
  role: shareLinks.role,
  expiresAt: shareLinks.expiresAt,
  createdAt: shareLinks.createdAt,
};
type Row = { id: string; role: string; expiresAt: Date | null; createdAt: Date };
const toShareLink = (row: Row): ShareLink => ({
  id: row.id,
  role: row.role as ShareRole,
  expiresAt: row.expiresAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
});

export function registerShareLinkRoutes(
  app: FastifyInstance,
  { db, requireSession, revoke }: WorkspaceDependencies,
): void {
  /** For owners only. The shared lock stops a demotion landing between the check and the work. */
  function manage<T>(
    documentId: string,
    actorId: string,
    work: (tx: Transaction) => Promise<T>,
  ): Promise<T> {
    return db.transaction(async (tx) => {
      const [doc] = await tx
        .select({ workspaceId: documents.workspaceId })
        .from(documents)
        .where(eq(documents.id, documentId));
      if (!doc) throw documentNotFound();
      await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, doc.workspaceId))
        .for("share");
      const [membership] = await tx
        .select({ role: memberships.role })
        .from(memberships)
        .where(and(eq(memberships.workspaceId, doc.workspaceId), eq(memberships.userId, actorId)));
      if (!membership) throw documentNotFound();
      requirePermission(membership.role, "manage");
      return work(tx);
    });
  }

  app.post<{ Params: { docId: string } }>(
    "/docs/:docId/share-links",
    async (request, reply): Promise<ShareLink> => {
      const { user } = await requireSession(request);
      const documentId = parseId(request.params.docId, documentNotFound);
      const { role, expiresInHours } = parseBody(createShareLinkRequestSchema, request.body);
      const token = newShareToken(); // returned once; only its hash is stored
      const link = await manage(documentId, user.id, async (tx) => {
        const [row] = await tx
          .insert(shareLinks)
          .values({
            docId: documentId,
            tokenHash: hashShareToken(token),
            role,
            expiresAt:
              expiresInHours === undefined
                ? null
                : sql`now() + make_interval(hours => ${expiresInHours}::int)`,
          })
          .returning(columns);
        if (!row) throw new Error("insert returned no row");
        return toShareLink(row);
      });
      reply.code(201);
      return { ...link, token };
    },
  );

  /** Links that still work. Tokens cannot be shown again. */
  app.get<{ Params: { docId: string } }>(
    "/docs/:docId/share-links",
    async (request): Promise<ShareLink[]> => {
      const { user } = await requireSession(request);
      const documentId = parseId(request.params.docId, documentNotFound);
      return manage(documentId, user.id, async (tx) => {
        const rows = await tx
          .select(columns)
          .from(shareLinks)
          .where(and(eq(shareLinks.docId, documentId), linkIsLive()))
          .orderBy(asc(shareLinks.createdAt), asc(shareLinks.id));
        return rows.map(toShareLink);
      });
    },
  );

  app.delete<{ Params: { docId: string; linkId: string } }>(
    "/docs/:docId/share-links/:linkId",
    async (request, reply) => {
      const { user } = await requireSession(request);
      const documentId = parseId(request.params.docId, documentNotFound);
      const linkId = parseId(request.params.linkId, linkNotFound);
      await manage(documentId, user.id, async (tx) => {
        // The row stays (client ids refer to it); revoking twice keeps the first time.
        const revoked = await tx
          .update(shareLinks)
          .set({ revokedAt: sql`coalesce(${shareLinks.revokedAt}, now())` })
          .where(and(eq(shareLinks.id, linkId), eq(shareLinks.docId, documentId)))
          .returning({ id: shareLinks.id });
        if (revoked.length === 0) throw linkNotFound();
      });
      revoke((s) => s.shareLinkId === linkId, "link revoked");
      return reply.code(204).send();
    },
  );

  /** No account needed. Grants nothing lasting: the token is checked again on every use. */
  app.post("/share-links/redeem", async (request): Promise<Document> => {
    const { token } = parseBody(redeemShareLinkRequestSchema, request.body);
    const link = await findShareLink(db, token);
    const document =
      link && (await openDocument(db, link.documentId, { userId: null, shareToken: token }));
    if (!document) throw linkNotFound();
    return document;
  });
}

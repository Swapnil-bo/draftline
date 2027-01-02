import { and, desc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { createDocumentRequestSchema, updateDocumentRequestSchema } from "@draftline/shared";
import type { Document, Permission, Role } from "@draftline/shared";
import type { Database } from "../db/client.js";
import { documents, workspaces } from "../db/schema.js";
import { parseBody } from "../http/errors.js";
import {
  parseId,
  requireMembership,
  requirePermission,
  workspaceNotFound,
} from "../workspaces/access.js";
import type { WorkspaceDependencies } from "../workspaces/routes.js";
import { columns, documentNotFound, openDocument, toDocument } from "./access.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
interface DocumentParams {
  wsId: string;
  docId: string;
}

/** A document only counts when it is in the workspace named in the URL. */
const inWorkspace = (workspaceId: string, documentId: string) =>
  and(eq(documents.id, documentId), eq(documents.workspaceId, workspaceId));

export function registerDocumentRoutes(
  app: FastifyInstance,
  { db, requireSession, revoke }: WorkspaceDependencies,
): void {
  /**
   * Runs a write while holding a shared lock on the workspace row. Writes do not block each other,
   * but a role change (which takes the exclusive lock) cannot slip between the check and the write.
   */
  function write<T>(
    workspaceId: string,
    actorId: string,
    permission: Permission,
    work: (tx: Transaction, role: Role) => Promise<T>,
  ): Promise<T> {
    return db.transaction(async (tx) => {
      const [workspace] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .for("share");
      if (!workspace) throw workspaceNotFound();
      const role = await requireMembership(tx, workspaceId, actorId);
      requirePermission(role, permission);
      return work(tx, role);
    });
  }

  app.get<{ Params: { wsId: string } }>(
    "/workspaces/:wsId/docs",
    async (request): Promise<Document[]> => {
      const { user } = await requireSession(request);
      const workspaceId = parseId(request.params.wsId, workspaceNotFound);
      const role = await requireMembership(db, workspaceId, user.id);
      const rows = await db
        .select(columns)
        .from(documents)
        .where(eq(documents.workspaceId, workspaceId))
        .orderBy(desc(documents.updatedAt), desc(documents.id));
      return rows.map((row) => toDocument(row, role));
    },
  );

  /** Signed in, holding a share link (x-share-token), or both. */
  app.get<{ Params: { docId: string } }>("/docs/:docId", async (request): Promise<Document> => {
    const header = request.headers["x-share-token"];
    const shareToken = typeof header === "string" ? header : null;
    // A bad sign-in token is always a 401: it must not quietly fall back to the link.
    const signedIn = request.headers.authorization !== undefined || shareToken === null;
    const userId = signedIn ? (await requireSession(request)).user.id : null;
    const documentId = parseId(request.params.docId, documentNotFound);
    const found = await openDocument(db, documentId, { userId, shareToken });
    if (!found) throw documentNotFound();
    return found;
  });

  app.post<{ Params: { wsId: string } }>(
    "/workspaces/:wsId/docs",
    async (request, reply): Promise<Document> => {
      const { user } = await requireSession(request);
      const workspaceId = parseId(request.params.wsId, workspaceNotFound);
      const { title } = parseBody(createDocumentRequestSchema, request.body);
      const created = await write(workspaceId, user.id, "edit", async (tx, role) => {
        const [row] = await tx
          .insert(documents)
          .values({ workspaceId, title, createdBy: user.id })
          .returning(columns);
        if (!row) throw new Error("insert returned no row");
        return toDocument(row, role);
      });
      reply.code(201);
      return created;
    },
  );

  app.patch<{ Params: DocumentParams }>(
    "/workspaces/:wsId/docs/:docId",
    async (request): Promise<Document> => {
      const { user } = await requireSession(request);
      const workspaceId = parseId(request.params.wsId, workspaceNotFound);
      const documentId = parseId(request.params.docId, documentNotFound);
      const { title } = parseBody(updateDocumentRequestSchema, request.body);
      return write(workspaceId, user.id, "edit", async (tx, role) => {
        const [row] = await tx
          .update(documents)
          .set({ title, updatedAt: sql`now()` })
          .where(inWorkspace(workspaceId, documentId))
          .returning(columns);
        if (!row) throw documentNotFound();
        return toDocument(row, role);
      });
    },
  );

  app.delete<{ Params: DocumentParams }>(
    "/workspaces/:wsId/docs/:docId",
    async (request, reply) => {
      const { user } = await requireSession(request);
      const workspaceId = parseId(request.params.wsId, workspaceNotFound);
      const documentId = parseId(request.params.docId, documentNotFound);
      await write(workspaceId, user.id, "manage", async (tx) => {
        const removed = await tx
          .delete(documents)
          .where(inWorkspace(workspaceId, documentId))
          .returning({ id: documents.id });
        if (removed.length === 0) throw documentNotFound();
      });
      revoke((s) => s.documentId === documentId, "document deleted");
      return reply.code(204).send();
    },
  );
}

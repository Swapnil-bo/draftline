import { and, desc, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { createDocumentRequestSchema, updateDocumentRequestSchema } from "@draftline/shared";
import type { Document, Permission, Role } from "@draftline/shared";
import type { Database } from "../db/client.js";
import { documents, memberships, workspaces } from "../db/schema.js";
import { ApiError, parseBody } from "../http/errors.js";
import {
  parseId,
  requireMembership,
  requirePermission,
  workspaceNotFound,
} from "../workspaces/access.js";
import type { WorkspaceDependencies } from "../workspaces/routes.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
interface DocumentParams {
  wsId: string;
  docId: string;
}

const documentNotFound = () => new ApiError(404, "not_found", "Document not found");

const columns = {
  id: documents.id,
  workspaceId: documents.workspaceId,
  title: documents.title,
  updatedAt: documents.updatedAt,
};
type Row = { id: string; workspaceId: string; title: string; updatedAt: Date };
const toDocument = (row: Row, role: Role): Document => ({
  ...row,
  updatedAt: row.updatedAt.toISOString(),
  role,
});

/** A document only counts when it is in the workspace named in the URL. */
const inWorkspace = (workspaceId: string, documentId: string) =>
  and(eq(documents.id, documentId), eq(documents.workspaceId, workspaceId));

export function registerDocumentRoutes(
  app: FastifyInstance,
  { db, requireSession }: WorkspaceDependencies,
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

  app.get<{ Params: { docId: string } }>("/docs/:docId", async (request): Promise<Document> => {
    const { user } = await requireSession(request);
    const documentId = parseId(request.params.docId, documentNotFound);
    const [found] = await db
      .select({ ...columns, role: memberships.role })
      .from(documents)
      .innerJoin(
        memberships,
        and(eq(memberships.workspaceId, documents.workspaceId), eq(memberships.userId, user.id)),
      )
      .where(eq(documents.id, documentId));
    if (!found) throw documentNotFound();
    return toDocument(found, found.role);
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
      return reply.code(204).send();
    },
  );
}

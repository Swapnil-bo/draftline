import { asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { createWorkspaceRequestSchema } from "@draftline/shared";
import type { Workspace } from "@draftline/shared";
import type { RequireSession } from "../auth/require-session.js";
import type { Database } from "../db/client.js";
import { memberships, workspaces } from "../db/schema.js";
import { parseBody } from "../http/errors.js";
import type { Revoke } from "../sync/revocations.js";

export interface WorkspaceDependencies {
  readonly db: Database;
  readonly requireSession: RequireSession;
  readonly revoke: Revoke;
}

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  { db, requireSession }: WorkspaceDependencies,
): void {
  app.post("/workspaces", async (request, reply): Promise<Workspace> => {
    const { user } = await requireSession(request);
    const { name } = parseBody(createWorkspaceRequestSchema, request.body);
    // One transaction: a workspace without its owner's membership would be unreachable.
    const id = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(workspaces)
        .values({ name, ownerId: user.id })
        .returning({ id: workspaces.id });
      if (!created) throw new Error("insert returned no row");
      await tx
        .insert(memberships)
        .values({ workspaceId: created.id, userId: user.id, role: "owner" });
      return created.id;
    });
    reply.code(201);
    return { id, name, role: "owner" };
  });

  app.get("/workspaces", async (request): Promise<Workspace[]> => {
    const { user } = await requireSession(request);
    return db
      .select({ id: workspaces.id, name: workspaces.name, role: memberships.role })
      .from(memberships)
      .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
      .where(eq(memberships.userId, user.id))
      .orderBy(asc(workspaces.createdAt), asc(workspaces.id));
  });
}

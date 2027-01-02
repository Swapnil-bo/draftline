import { and, asc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { addMemberRequestSchema, updateMemberRequestSchema } from "@draftline/shared";
import type { Member } from "@draftline/shared";
import type { Database } from "../db/client.js";
import { memberships, users, workspaces } from "../db/schema.js";
import { ApiError, parseBody } from "../http/errors.js";
import {
  memberNotFound,
  parseId,
  requireMembership,
  requirePermission,
  workspaceNotFound,
} from "./access.js";
import type { WorkspaceDependencies } from "./routes.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
interface MemberParams {
  wsId: string;
  userId: string;
}

const creatorProtected = () =>
  new ApiError(409, "creator_protected", "The workspace creator cannot be removed or demoted");

const ofMember = (workspaceId: string, userId: string) =>
  and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId));

export function registerMemberRoutes(
  app: FastifyInstance,
  { db, requireSession, revoke }: WorkspaceDependencies,
): void {
  /**
   * Runs one membership change with the workspace row locked. Changes to a workspace therefore
   * happen one at a time, and nobody acts on a role that another request is taking away.
   */
  function change<T>(
    workspaceId: string,
    actorId: string,
    work: (
      tx: Transaction,
      actor: Awaited<ReturnType<typeof requireMembership>>,
      creatorId: string,
    ) => Promise<T>,
  ): Promise<T> {
    return db.transaction(async (tx) => {
      const [workspace] = await tx
        .select({ ownerId: workspaces.ownerId })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .for("update");
      if (!workspace) throw workspaceNotFound();
      const role = await requireMembership(tx, workspaceId, actorId);
      return work(tx, role, workspace.ownerId);
    });
  }

  app.get<{ Params: { wsId: string } }>(
    "/workspaces/:wsId/members",
    async (request): Promise<Member[]> => {
      const { user } = await requireSession(request);
      const workspaceId = parseId(request.params.wsId, workspaceNotFound);
      await requireMembership(db, workspaceId, user.id); // any member may look
      return db
        .select({
          userId: users.id,
          email: users.email,
          displayName: users.displayName,
          role: memberships.role,
        })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(eq(memberships.workspaceId, workspaceId))
        .orderBy(asc(memberships.createdAt), asc(users.id));
    },
  );

  app.post<{ Params: { wsId: string } }>(
    "/workspaces/:wsId/members",
    async (request, reply): Promise<Member> => {
      const { user } = await requireSession(request);
      const workspaceId = parseId(request.params.wsId, workspaceNotFound);
      const { email, role } = parseBody(addMemberRequestSchema, request.body);
      const member = await change(workspaceId, user.id, async (tx, actor) => {
        requirePermission(actor, "manage");
        const [found] = await tx
          .select({ userId: users.id, email: users.email, displayName: users.displayName })
          .from(users)
          .where(eq(users.email, email));
        if (!found) throw new ApiError(404, "user_not_found", "No account has that email");
        const added = await tx
          .insert(memberships)
          .values({ workspaceId, userId: found.userId, role })
          .onConflictDoNothing()
          .returning({ userId: memberships.userId });
        if (added.length === 0) {
          throw new ApiError(409, "already_member", "That person is already a member");
        }
        return { ...found, role };
      });
      reply.code(201);
      return member;
    },
  );

  app.patch<{ Params: MemberParams }>(
    "/workspaces/:wsId/members/:userId",
    async (request): Promise<Member> => {
      const { user } = await requireSession(request);
      const workspaceId = parseId(request.params.wsId, workspaceNotFound);
      const targetId = parseId(request.params.userId, memberNotFound);
      const { role } = parseBody(updateMemberRequestSchema, request.body);
      const member = await change(workspaceId, user.id, async (tx, actor, creatorId) => {
        requirePermission(actor, "manage");
        if (targetId === creatorId && role !== "owner") throw creatorProtected();
        const [target] = await tx
          .select({ userId: users.id, email: users.email, displayName: users.displayName })
          .from(memberships)
          .innerJoin(users, eq(users.id, memberships.userId))
          .where(ofMember(workspaceId, targetId));
        if (!target) throw memberNotFound();
        await tx.update(memberships).set({ role }).where(ofMember(workspaceId, targetId));
        return { ...target, role };
      });
      revoke(
        (s) => s.workspaceId === workspaceId && s.userId === targetId && s.role !== role,
        "your role changed",
      );
      return member;
    },
  );

  app.delete<{ Params: MemberParams }>(
    "/workspaces/:wsId/members/:userId",
    async (request, reply) => {
      const { user } = await requireSession(request);
      const workspaceId = parseId(request.params.wsId, workspaceNotFound);
      const targetId = parseId(request.params.userId, memberNotFound);
      await change(workspaceId, user.id, async (tx, actor, creatorId) => {
        if (targetId !== user.id) requirePermission(actor, "manage"); // anyone may leave
        if (targetId === creatorId) throw creatorProtected();
        const removed = await tx
          .delete(memberships)
          .where(ofMember(workspaceId, targetId))
          .returning({ userId: memberships.userId });
        if (removed.length === 0) throw memberNotFound();
      });
      revoke((s) => s.workspaceId === workspaceId && s.userId === targetId, "access removed");
      return reply.code(204).send();
    },
  );
}

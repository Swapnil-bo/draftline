import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { authResponseSchema, workspaceSchema } from "@draftline/shared";
import { buildApp } from "../app.js";
import type { DatabaseHandle } from "../db/client.js";
import { freshTestDatabase } from "../db/database.test-helper.js";

let handle: DatabaseHandle;
let app: FastifyInstance;
beforeAll(async () => {
  handle = await freshTestDatabase();
  app = await buildApp({ db: handle.db, jwtSecret: "test-secret-".repeat(4), log: () => {} });
});
afterAll(async () => {
  await app?.close();
  await handle?.close();
});

async function register(email: string) {
  const response = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { email, password: "correct horse battery", displayName: "W" },
  });
  return authResponseSchema.parse(response.json());
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const create = (token: string, payload: object) =>
  app.inject({ method: "POST", url: "/workspaces", payload, headers: bearer(token) });
const list = async (token: string) => {
  const response = await app.inject({ method: "GET", url: "/workspaces", headers: bearer(token) });
  expect(response.statusCode).toBe(200);
  return workspaceSchema.array().parse(response.json());
};
const total = async () =>
  (await handle.pool.query<{ n: number }>("select count(*)::int as n from workspaces")).rows[0]?.n;

describe("workspaces", () => {
  it("makes the creator the owner and lists workspaces oldest first", async () => {
    const { token, user } = await register("maker@example.com");
    const first = await create(token, { name: "  First  " });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ name: "First", role: "owner" });
    const second = await create(token, { name: "Second" });

    expect(await list(token)).toEqual([first.json(), second.json()]);
    const { rows } = await handle.pool.query("select owner_id from workspaces where id = $1", [
      first.json().id,
    ]);
    expect(rows[0].owner_id).toBe(user.id);
  });

  it("shows each user only their memberships, with the role stored there", async () => {
    const owner = await register("owner@example.com");
    const guest = await register("guest@example.com");
    const { id } = (await create(owner.token, { name: "Private" })).json();
    expect(await list(guest.token)).toEqual([]);

    await handle.pool.query(
      "insert into memberships (workspace_id, user_id, role) values ($1, $2, 'viewer')",
      [id, guest.user.id],
    );
    expect(await list(guest.token)).toEqual([{ id, name: "Private", role: "viewer" }]);
  });

  it("refuses callers who are not signed in", async () => {
    const before = await total();
    for (const method of ["GET", "POST"] as const) {
      const response = await app.inject({ method, url: "/workspaces" });
      expect(response.statusCode).toBe(401);
    }
    expect((await create("garbage", { name: "Nope" })).statusCode).toBe(401);
    expect(await total()).toBe(before);
  });

  it("rejects blank names and smuggled fields", async () => {
    const { token } = await register("strict@example.com");
    for (const bad of [
      { name: "   " },
      { name: "x".repeat(81) },
      { name: "Mine", ownerId: "0b0f6c1e-1111-4222-8333-444455556666" },
    ]) {
      expect((await create(token, bad)).statusCode).toBe(400);
    }
    expect(await list(token)).toEqual([]);
  });

  it("creates nothing at all if the owner's membership cannot be written", async () => {
    const { token } = await register("atomic@example.com");
    const before = await total();
    await handle.pool.query("alter table memberships rename to memberships_gone");
    try {
      expect((await create(token, { name: "Half" })).statusCode).toBe(500);
    } finally {
      await handle.pool.query("alter table memberships_gone rename to memberships");
    }
    expect(await total()).toBe(before);
  });
});

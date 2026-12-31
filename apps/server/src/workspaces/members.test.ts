import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { authResponseSchema, memberSchema } from "@draftline/shared";
import type { Role } from "@draftline/shared";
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

let counter = 0;
async function register() {
  const email = `person${++counter}@example.com`;
  const response = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { email, password: "correct horse battery", displayName: "M" },
  });
  const { token, user } = authResponseSchema.parse(response.json());
  return { token, id: user.id, email };
}
type Person = Awaited<ReturnType<typeof register>>;

const call = (
  as: Person,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  url: string,
  payload?: object,
) =>
  app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${as.token}` },
    ...(payload ? { payload } : {}),
  });

/** A fresh workspace with its creator and one member per requested role. */
async function team<const R extends readonly Role[]>(...roles: R) {
  const creator = await register();
  const created = await call(creator, "POST", "/workspaces", { name: "Team" });
  const url = `/workspaces/${created.json().id}/members`;
  const others: Person[] = [];
  for (const role of roles) {
    const person = await register();
    const added = await call(creator, "POST", url, { email: person.email, role });
    expect(added.statusCode).toBe(201);
    others.push(person);
  }
  return {
    creator,
    url,
    id: created.json().id as string,
    others: others as { [K in keyof R]: Person },
  };
}
const roles = async (as: Person, url: string) => {
  const response = await call(as, "GET", url);
  expect(response.statusCode).toBe(200);
  return Object.fromEntries(
    memberSchema
      .array()
      .parse(response.json())
      .map((m) => [m.userId, m.role]),
  );
};

describe("members", () => {
  it("lets any member see the list, and owners add, change and remove", async () => {
    const { creator, url, others } = await team("viewer");
    const [viewer] = others;
    expect(await roles(viewer, url)).toEqual({ [creator.id]: "owner", [viewer.id]: "viewer" });

    const changed = await call(creator, "PATCH", `${url}/${viewer.id}`, { role: "editor" });
    expect(changed.json()).toMatchObject({
      userId: viewer.id,
      email: viewer.email,
      role: "editor",
    });
    expect((await call(creator, "DELETE", `${url}/${viewer.id}`)).statusCode).toBe(204);
    expect(await roles(creator, url)).toEqual({ [creator.id]: "owner" });
    expect((await call(viewer, "GET", url)).statusCode).toBe(404);
  });

  it("answers 403 when a non-owner tries to manage", async () => {
    const { creator, url, others } = await team("editor", "commenter", "viewer");
    const outsider = await register();
    const before = await roles(creator, url);
    for (const person of others) {
      const attempts = [
        await call(person, "POST", url, { email: outsider.email, role: "viewer" }),
        await call(person, "PATCH", `${url}/${person.id}`, { role: "owner" }),
        await call(person, "DELETE", `${url}/${creator.id}`),
      ];
      expect(attempts.map((r) => r.statusCode)).toEqual([403, 403, 403]);
    }
    expect(await roles(creator, url)).toEqual(before);
  });

  it("hides the workspace from outsiders", async () => {
    const { creator, url } = await team();
    const outsider = await register();
    const attempts = [
      await call(outsider, "GET", url),
      await call(outsider, "POST", url, { email: outsider.email, role: "owner" }),
      await call(outsider, "PATCH", `${url}/${creator.id}`, { role: "viewer" }),
      await call(outsider, "DELETE", `${url}/${creator.id}`),
      await call(creator, "GET", "/workspaces/not-a-uuid/members"),
    ];
    expect(attempts.map((r) => r.statusCode)).toEqual([404, 404, 404, 404, 404]);
    expect(await roles(creator, url)).toEqual({ [creator.id]: "owner" });
  });

  it("lets any member leave", async () => {
    const { creator, url, others } = await team("viewer");
    const [viewer] = others;
    expect((await call(viewer, "DELETE", `${url}/${viewer.id}`)).statusCode).toBe(204);
    expect(await roles(creator, url)).toEqual({ [creator.id]: "owner" });
  });

  it("protects the creator, even from other owners and upper-case ids", async () => {
    const { creator, url, others } = await team("owner");
    const [coOwner] = others;
    for (const id of [creator.id, creator.id.toUpperCase()]) {
      for (const as of [coOwner, creator]) {
        expect((await call(as, "DELETE", `${url}/${id}`)).statusCode).toBe(409);
        expect((await call(as, "PATCH", `${url}/${id}`, { role: "editor" })).statusCode).toBe(409);
      }
    }
    expect(await roles(creator, url)).toEqual({ [creator.id]: "owner", [coOwner.id]: "owner" });
  });

  it("refuses duplicates, unknown accounts, unknown members and unknown roles", async () => {
    const { creator, url, others } = await team("viewer");
    const [viewer] = others;
    const stranger = await register();
    const add = (payload: object) => call(creator, "POST", url, payload);
    expect((await add({ email: viewer.email.toUpperCase(), role: "owner" })).statusCode).toBe(409);
    expect((await add({ email: "nobody@example.com", role: "viewer" })).statusCode).toBe(404);
    expect((await add({ email: stranger.email, role: "admin" })).statusCode).toBe(400);
    const patch = await call(creator, "PATCH", `${url}/${stranger.id}`, { role: "editor" });
    expect(patch.statusCode).toBe(404);
    expect((await call(creator, "DELETE", `${url}/${stranger.id}`)).statusCode).toBe(404);
    expect((await roles(creator, url))[viewer.id]).toBe("viewer");
  });

  it("does not let an owner act on a role that is being taken away", async () => {
    const { url, id, others } = await team("owner");
    const [coOwner] = others;
    const newcomer = await register();
    const client = await handle.pool.connect();
    try {
      // Stand in for a demotion that holds the lock and has not committed yet.
      await client.query("begin");
      await client.query("select 1 from workspaces where id = $1 for update", [id]);
      await client.query(
        "update memberships set role = 'viewer' where workspace_id = $1 and user_id = $2",
        [id, coOwner.id],
      );
      const pending = call(coOwner, "POST", url, { email: newcomer.email, role: "owner" }).then(
        (response) => response.statusCode,
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.query("commit");
      expect(await pending).toBe(403);
    } finally {
      client.release();
    }
  });
});

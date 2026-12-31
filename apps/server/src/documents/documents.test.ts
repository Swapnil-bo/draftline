import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { authResponseSchema, documentSchema } from "@draftline/shared";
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
  const email = `writer${++counter}@example.com`;
  const response = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { email, password: "correct horse battery", displayName: "D" },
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

async function workspace(...roles: Role[]) {
  const creator = await register();
  const id: string = (await call(creator, "POST", "/workspaces", { name: "Docs" })).json().id;
  const others: Person[] = [];
  for (const role of roles) {
    const person = await register();
    await call(creator, "POST", `/workspaces/${id}/members`, { email: person.email, role });
    others.push(person);
  }
  return { creator, id, url: `/workspaces/${id}/docs`, others };
}
const create = async (as: Person, url: string, title: string) => {
  const response = await call(as, "POST", url, { title });
  expect(response.statusCode).toBe(201);
  return documentSchema.parse(response.json());
};
const titles = async (as: Person, url: string) =>
  documentSchema
    .array()
    .parse((await call(as, "GET", url)).json())
    .map((d) => d.title);

describe("documents", () => {
  it("lets every member list and open, showing each their own role", async () => {
    const { creator, url, others } = await workspace("editor", "commenter", "viewer");
    const doc = await create(others[0]!, url, "  Plan  ");
    expect(doc).toMatchObject({ title: "Plan", role: "editor" });
    for (const [person, role] of [
      [creator, "owner"],
      [others[1]!, "commenter"],
      [others[2]!, "viewer"],
    ] as const) {
      expect((await call(person, "GET", `/docs/${doc.id}`)).json()).toEqual({ ...doc, role });
      expect((await call(person, "GET", url)).json()).toEqual([{ ...doc, role }]);
    }
  });

  it("limits writing to editors and deleting to owners", async () => {
    const { creator, url, others } = await workspace("editor", "commenter", "viewer");
    const [editor, commenter, viewer] = others as [Person, Person, Person];
    const doc = await create(creator, url, "Kept");
    for (const person of [commenter, viewer]) {
      expect((await call(person, "POST", url, { title: "x" })).statusCode).toBe(403);
      expect((await call(person, "PATCH", `${url}/${doc.id}`, { title: "x" })).statusCode).toBe(
        403,
      );
      expect((await call(person, "DELETE", `${url}/${doc.id}`)).statusCode).toBe(403);
    }
    expect((await call(editor, "DELETE", `${url}/${doc.id}`)).statusCode).toBe(403);
    expect(await titles(creator, url)).toEqual(["Kept"]);
  });

  it("hides everything from outsiders", async () => {
    const { creator, url } = await workspace();
    const doc = await create(creator, url, "Secret");
    const outsider = await register();
    const attempts = [
      await call(outsider, "GET", url),
      await call(outsider, "POST", url, { title: "x" }),
      await call(outsider, "GET", `/docs/${doc.id}`),
      await call(outsider, "PATCH", `${url}/${doc.id}`, { title: "x" }),
      await call(outsider, "DELETE", `${url}/${doc.id}`),
      await call(creator, "GET", "/docs/not-a-uuid"),
    ];
    expect(attempts.map((r) => r.statusCode)).toEqual([404, 404, 404, 404, 404, 404]);
    expect(await titles(creator, url)).toEqual(["Secret"]);
  });

  it("cannot reach another workspace's document through your own workspace", async () => {
    const theirs = await workspace();
    const mine = await workspace();
    const doc = await create(theirs.creator, theirs.url, "Theirs");
    const path = `${mine.url}/${doc.id}`;
    expect((await call(mine.creator, "PATCH", path, { title: "Mine" })).statusCode).toBe(404);
    expect((await call(mine.creator, "DELETE", path)).statusCode).toBe(404);
    expect(await titles(theirs.creator, theirs.url)).toEqual(["Theirs"]);
  });

  it("lists the most recently updated first, and renaming counts", async () => {
    const { creator, url } = await workspace();
    const older = await create(creator, url, "Older");
    await create(creator, url, "Newer");
    expect(await titles(creator, url)).toEqual(["Newer", "Older"]);

    const renamed = await call(creator, "PATCH", `${url}/${older.id}`, { title: "Renamed" });
    expect(Date.parse(renamed.json().updatedAt)).toBeGreaterThan(Date.parse(older.updatedAt));
    expect(await titles(creator, url)).toEqual(["Renamed", "Newer"]);
  });

  it("deletes a document together with its history", async () => {
    const { creator, url } = await workspace();
    const doc = await create(creator, url, "Gone");
    await handle.pool.query(
      "insert into doc_updates (doc_id, client_id, payload) values ($1, 1, '\\x00')",
      [doc.id],
    );
    expect((await call(creator, "DELETE", `${url}/${doc.id}`)).statusCode).toBe(204);
    expect((await call(creator, "GET", `/docs/${doc.id}`)).statusCode).toBe(404);
    expect((await call(creator, "DELETE", `${url}/${doc.id}`)).statusCode).toBe(404);
    const { rows } = await handle.pool.query("select 1 from doc_updates where doc_id = $1", [
      doc.id,
    ]);
    expect(rows).toEqual([]);
  });

  it("rejects blank or long titles and smuggled fields", async () => {
    const { creator, url, id } = await workspace();
    for (const bad of [
      { title: "  " },
      { title: "x".repeat(201) },
      { title: "ok", workspaceId: id },
    ]) {
      expect((await call(creator, "POST", url, bad)).statusCode).toBe(400);
    }
    expect(await titles(creator, url)).toEqual([]);
  });

  it("does not let an editor write while being demoted", async () => {
    const { creator, url, id, others } = await workspace("editor");
    const editor = others[0]!;
    const client = await handle.pool.connect();
    try {
      // Stand in for a demotion that holds the lock and has not committed yet.
      await client.query("begin");
      await client.query("select 1 from workspaces where id = $1 for update", [id]);
      await client.query(
        "update memberships set role = 'viewer' where workspace_id = $1 and user_id = $2",
        [id, editor.id],
      );
      const pending = call(editor, "POST", url, { title: "Late" }).then((r) => r.statusCode);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.query("commit");
      expect(await pending).toBe(403);
    } finally {
      client.release();
    }
    expect(await titles(creator, url)).toEqual([]);
  });
});

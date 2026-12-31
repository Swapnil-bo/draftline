import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import {
  authResponseSchema,
  documentSchema,
  parseSocketProtocols,
  shareLinkSchema,
  socketProtocols,
} from "@draftline/shared";
import type { Role, ShareRole } from "@draftline/shared";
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
  const email = `sharer${++counter}@example.com`;
  const response = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { email, password: "correct horse battery", displayName: "S" },
  });
  const { token, user } = authResponseSchema.parse(response.json());
  return { token, id: user.id, email };
}
type Person = Awaited<ReturnType<typeof register>>;

const call = (
  as: Person | null,
  method: "GET" | "POST" | "DELETE",
  url: string,
  payload?: object,
  headers: Record<string, string> = {},
) =>
  app.inject({
    method,
    url,
    headers: { ...(as ? { authorization: `Bearer ${as.token}` } : {}), ...headers },
    ...(payload ? { payload } : {}),
  });
const open = (as: Person | null, docId: string, shareToken: string) =>
  call(as, "GET", `/docs/${docId}`, undefined, { "x-share-token": shareToken });
const redeem = (token: string) => call(null, "POST", "/share-links/redeem", { token });

async function setup(...roles: Role[]) {
  const owner = await register();
  const workspaceId: string = (await call(owner, "POST", "/workspaces", { name: "S" })).json().id;
  const others: Person[] = [];
  for (const role of roles) {
    const person = await register();
    await call(owner, "POST", `/workspaces/${workspaceId}/members`, { email: person.email, role });
    others.push(person);
  }
  const created = await call(owner, "POST", `/workspaces/${workspaceId}/docs`, { title: "Doc" });
  const docId: string = created.json().id;
  return { owner, others, workspaceId, docId, url: `/docs/${docId}/share-links` };
}
async function share(as: Person, url: string, role: ShareRole, expiresInHours?: number) {
  const response = await call(as, "POST", url, {
    role,
    ...(expiresInHours === undefined ? {} : { expiresInHours }),
  });
  expect(response.statusCode).toBe(201);
  const link = shareLinkSchema.parse(response.json());
  return { ...link, token: link.token ?? "" };
}

describe("share links", () => {
  it("shows the token once and stores only its hash", async () => {
    const { owner, url } = await setup();
    const link = await share(owner, url, "editor");
    expect(link.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const credential = { kind: "share" as const, token: link.token };
    expect(parseSocketProtocols(socketProtocols(credential).join(", "))).toEqual(credential);

    const { rows } = await handle.pool.query("select * from share_links where id = $1", [link.id]);
    expect(JSON.stringify(rows)).not.toContain(link.token);
    const listed = (await call(owner, "GET", url)).json();
    expect(listed).toEqual([
      { id: link.id, role: "editor", expiresAt: null, createdAt: link.createdAt },
    ]);
  });

  it("lets someone without an account open the document, and nothing else", async () => {
    const { owner, url, docId, workspaceId } = await setup();
    const { token } = await share(owner, url, "commenter");
    const redeemed = documentSchema.parse((await redeem(token)).json());
    expect(redeemed).toMatchObject({ id: docId, role: "commenter" });
    expect((await open(null, docId, token)).json()).toEqual(redeemed);

    const headers = { "x-share-token": token };
    expect((await call(null, "GET", url, undefined, headers)).statusCode).toBe(401);
    const docs = `/workspaces/${workspaceId}/docs`;
    expect((await call(null, "GET", docs, undefined, headers)).statusCode).toBe(401);
    const members = await handle.pool.query("select 1 from memberships where workspace_id = $1", [
      workspaceId,
    ]);
    expect(members.rowCount).toBe(1);
  });

  it("gives a member with a link whichever role is stronger", async () => {
    const { owner, others, url, docId } = await setup("viewer");
    const viewer = others[0]!;
    const editorLink = await share(owner, url, "editor");
    const viewerLink = await share(owner, url, "viewer");
    expect((await open(viewer, docId, editorLink.token)).json().role).toBe("editor");
    expect((await open(owner, docId, viewerLink.token)).json().role).toBe("owner");
    const stranger = await register();
    expect((await open(stranger, docId, viewerLink.token)).json().role).toBe("viewer");
  });

  it("answers unknown, expired, revoked and wrong-document tokens identically", async () => {
    const { owner, url, docId } = await setup();
    const other = await setup();
    const expired = await share(owner, url, "editor", 1);
    const revoked = await share(owner, url, "editor");
    const elsewhere = await share(other.owner, other.url, "editor");
    expect((await open(null, docId, expired.token)).statusCode).toBe(200);
    expect((await open(null, docId, revoked.token)).statusCode).toBe(200);

    await handle.pool.query(
      "update share_links set expires_at = now() - interval '1 second' where id = $1",
      [expired.id],
    );
    expect((await call(owner, "DELETE", `${url}/${revoked.id}`)).statusCode).toBe(204);
    expect((await call(owner, "DELETE", `${url}/${revoked.id}`)).statusCode).toBe(204);

    const unknown = await open(null, docId, "a".repeat(43));
    expect(unknown.statusCode).toBe(404);
    for (const token of [expired.token, revoked.token, elsewhere.token, "", "not a token"]) {
      const response = await open(null, docId, token);
      expect([response.statusCode, response.json()]).toEqual([404, unknown.json()]);
    }
    for (const token of [expired.token, revoked.token]) {
      expect((await redeem(token)).statusCode).toBe(404);
    }
    expect((await call(owner, "GET", url)).json()).toEqual([]);
  });

  it("sets the expiry that was asked for", async () => {
    const { owner, url } = await setup();
    const link = await share(owner, url, "viewer", 48);
    const hours = (Date.parse(link.expiresAt ?? "") - Date.parse(link.createdAt)) / 3_600_000;
    expect(hours).toBeCloseTo(48, 3);
  });

  it("lets only owners manage links", async () => {
    const { owner, others, url } = await setup("editor", "viewer");
    const link = await share(owner, url, "viewer");
    const outsider = await register();
    for (const [person, status] of [
      [others[0]!, 403],
      [others[1]!, 403],
      [outsider, 404],
    ] as const) {
      const attempts = [
        await call(person, "POST", url, { role: "editor" }),
        await call(person, "GET", url),
        await call(person, "DELETE", `${url}/${link.id}`),
      ];
      expect(attempts.map((r) => r.statusCode)).toEqual([status, status, status]);
    }
    expect((await redeem(link.token)).statusCode).toBe(200);
  });

  it("cannot revoke another document's link through your own document", async () => {
    const theirs = await setup();
    const mine = await setup();
    const link = await share(theirs.owner, theirs.url, "viewer");
    expect((await call(mine.owner, "DELETE", `${mine.url}/${link.id}`)).statusCode).toBe(404);
    expect((await redeem(link.token)).statusCode).toBe(200);
  });

  it("does not fall back to the link when a sign-in token is bad", async () => {
    const { owner, url, docId } = await setup();
    const { token } = await share(owner, url, "viewer");
    expect((await open({ ...owner, token: "garbage" }, docId, token)).statusCode).toBe(401);
    expect((await call(null, "GET", `/docs/${docId}`)).statusCode).toBe(401);
  });

  it("rejects ownership, long expiry and smuggled fields", async () => {
    const { owner, url } = await setup();
    for (const bad of [
      { role: "owner" },
      { role: "viewer", expiresInHours: 721 },
      { role: "viewer", expiresAt: null },
    ]) {
      expect((await call(owner, "POST", url, bad)).statusCode).toBe(400);
    }
  });

  it("does not let an owner share while being demoted", async () => {
    const { others, url, workspaceId } = await setup("owner");
    const coOwner = others[0]!;
    const client = await handle.pool.connect();
    try {
      await client.query("begin");
      await client.query("select 1 from workspaces where id = $1 for update", [workspaceId]);
      await client.query(
        "update memberships set role = 'viewer' where workspace_id = $1 and user_id = $2",
        [workspaceId, coOwner.id],
      );
      const pending = call(coOwner, "POST", url, { role: "editor" }).then((r) => r.statusCode);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.query("commit");
      expect(await pending).toBe(403);
    } finally {
      client.release();
    }
  });
});

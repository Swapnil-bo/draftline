import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { authResponseSchema, socketProtocols } from "@draftline/shared";
import type { Role, ShareRole, SocketCredential } from "@draftline/shared";
import { buildApp } from "../app.js";
import type { DatabaseHandle } from "../db/client.js";
import { freshTestDatabase } from "../db/database.test-helper.js";
import type { SyncSession } from "./authorize.js";

const SECRET = "test-secret-".repeat(4);
let handle: DatabaseHandle;
let app: FastifyInstance;
let base: string;
const sessions: SyncSession[] = [];

async function start(): Promise<void> {
  app = await buildApp({
    db: handle.db,
    jwtSecret: SECRET,
    log: () => {},
    onConnection: (_socket, session) => sessions.push(session),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `ws://127.0.0.1:${typeof address === "object" ? address?.port : 0}`;
}
beforeAll(async () => {
  handle = await freshTestDatabase();
  await start();
});
afterAll(async () => {
  await app?.close();
  await handle?.close();
});

let counter = 0;
async function register() {
  const response = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: {
      email: `socket${++counter}@example.com`,
      password: "correct horse battery",
      displayName: "S",
    },
  });
  return authResponseSchema.parse(response.json());
}
type Person = Awaited<ReturnType<typeof register>>;
const call = (as: Person, method: "POST" | "DELETE", url: string, payload?: object) =>
  app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${as.token}` },
    ...(payload ? { payload } : {}),
  });

async function setup(...roles: Role[]) {
  const owner = await register();
  const workspaceId = (await call(owner, "POST", "/workspaces", { name: "W" })).json().id;
  const others: Person[] = [];
  for (const role of roles) {
    const person = await register();
    const url = `/workspaces/${workspaceId}/members`;
    await call(owner, "POST", url, { email: person.user.email, role });
    others.push(person);
  }
  const created = await call(owner, "POST", `/workspaces/${workspaceId}/docs`, { title: "D" });
  return { owner, others, docId: created.json().id as string };
}
async function share(owner: Person, docId: string, role: ShareRole) {
  const response = await call(owner, "POST", `/docs/${docId}/share-links`, { role });
  return response.json() as { id: string; token: string };
}

const bearer = (person: Person): SocketCredential => ({ kind: "bearer", token: person.token });
const link = (token: string): SocketCredential => ({ kind: "share", token });

interface Attempt {
  status: number;
  socket: WebSocket | null;
}
function connect(path: string, protocols: string[]): Promise<Attempt> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${base}${path}`, protocols);
    socket.once("open", () => resolve({ status: 101, socket }));
    socket.once("unexpected-response", (_request, response) => {
      resolve({ status: response.statusCode ?? 0, socket: null });
      socket.terminate();
    });
    socket.on("error", reject);
  });
}
/** Connect successfully and return the session the server created. */
async function join(docId: string, credential: SocketCredential) {
  const { status, socket } = await connect(`/sync/${docId}`, socketProtocols(credential));
  expect(status).toBe(101);
  const session = sessions.at(-1)!;
  return { socket: socket!, session };
}
const closed = (socket: WebSocket) =>
  new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
const rows = async (docId: string) =>
  (await handle.pool.query("select 1 from doc_clients where doc_id = $1", [docId])).rowCount;

describe("sync upgrade", () => {
  it("accepts a member and never echoes the token back", async () => {
    const { owner, docId } = await setup();
    const { socket, session } = await join(docId, bearer(owner));
    expect(socket.protocol).toBe("draftline.v1");
    expect(session).toMatchObject({
      documentId: docId,
      role: "owner",
      userId: owner.user.id,
      shareLinkId: null,
      clientId: 1,
    });
    socket.close();
  });

  it("gives every connection a new id, and returns earlier ids only to the same user", async () => {
    const { owner, others, docId } = await setup("editor");
    const first = await join(docId, bearer(owner));
    const editor = await join(docId, bearer(others[0]!));
    const again = await join(docId, bearer(owner));
    expect([first, editor, again].map((c) => c.session.clientId)).toEqual([1, 2, 3]);
    expect([...again.session.ownedClients].sort()).toEqual([1, 3]);
    expect([...editor.session.ownedClients]).toEqual([2]);
    for (const c of [first, editor, again]) c.socket.close();
  });

  it("gives readers no id", async () => {
    const { others, docId } = await setup("viewer", "commenter");
    for (const person of others) {
      const { socket, session } = await join(docId, bearer(person));
      expect(session.clientId).toBe(0);
      expect(session.ownedClients.size).toBe(0);
      socket.close();
    }
    expect(await rows(docId)).toBe(0);
  });

  it("keeps strangers who share a link out of each other's ids", async () => {
    const { owner, docId } = await setup();
    const { id, token } = await share(owner, docId, "editor");
    const first = await join(docId, link(token));
    const second = await join(docId, link(token));
    expect(first.session).toMatchObject({ role: "editor", userId: null, shareLinkId: id });
    expect([...second.session.ownedClients]).toEqual([second.session.clientId]);
    expect(second.session.clientId).not.toBe(first.session.clientId);
    first.socket.close();
    second.socket.close();
  });

  it("refuses everyone else without allocating anything", async () => {
    const { owner, docId } = await setup();
    const other = await setup();
    const outsider = await register();
    const revoked = await share(owner, docId, "editor");
    await call(owner, "DELETE", `/docs/${docId}/share-links/${revoked.id}`);
    const elsewhere = await share(other.owner, other.docId, "editor");
    const loggedOut = await register();
    await call(loggedOut, "POST", "/auth/logout");

    const path = `/sync/${docId}`;
    const as = (credential: SocketCredential) => socketProtocols(credential);
    const cases: [string, string[], number][] = [
      [path, [], 401],
      [path, ["draftline.v1"], 401],
      [path, as({ kind: "bearer", token: "garbage" }), 401],
      [path, as(bearer(loggedOut)), 401],
      [path, as(bearer(outsider)), 404],
      [path, as(link("a".repeat(43))), 404],
      [path, as(link(revoked.token)), 404],
      [path, as(link(elsewhere.token)), 404],
      ["/sync/not-a-uuid", as(bearer(owner)), 404],
      [`${path}?token=${owner.token}`, as(bearer(owner)), 404],
      [`/other/${docId}`, as(bearer(owner)), 404],
    ];
    const before = sessions.length;
    for (const [url, protocols, status] of cases) {
      expect([url, (await connect(url, protocols)).status]).toEqual([url, status]);
    }
    expect(sessions.length).toBe(before);
    expect(await rows(docId)).toBe(0);
  });

  it("never hands out the same id twice under concurrency", async () => {
    const { owner, docId } = await setup();
    const joined = await Promise.all(
      Array.from({ length: 20 }, () => connect(`/sync/${docId}`, socketProtocols(bearer(owner)))),
    );
    expect(joined.map((j) => j.status)).toEqual(Array(20).fill(101));
    const ids = sessions.slice(-20).map((s) => s.clientId);
    expect(ids.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    for (const j of joined) j.socket?.close();
  });

  it("closes a socket that sends an oversized frame", async () => {
    const { owner, docId } = await setup();
    const { socket } = await join(docId, bearer(owner));
    const code = closed(socket);
    socket.send(new Uint8Array(1024 * 1024 + 1));
    expect(await code).toBe(1009);
  });

  it("closes open sockets when the server stops", async () => {
    const { owner, docId } = await setup();
    const { socket } = await join(docId, bearer(owner));
    const code = closed(socket);
    await app.close();
    expect(await code).toBe(1001);
    await start(); // for afterAll and any later test
  });
});

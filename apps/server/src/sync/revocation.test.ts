import { SignJWT, decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { RgaDocument, encodeOperations } from "@draftline/crdt";
import { authResponseSchema, decodeFrame, encodeFrame, socketProtocols } from "@draftline/shared";
import type { Role, ShareRole, SocketCredential } from "@draftline/shared";
import { buildApp } from "../app.js";
import type { DatabaseHandle } from "../db/client.js";
import { freshTestDatabase } from "../db/database.test-helper.js";

const SECRET = "test-secret-".repeat(4);
let handle: DatabaseHandle;
let app: FastifyInstance;
let base: string;
beforeAll(async () => {
  handle = await freshTestDatabase();
  app = await buildApp({ db: handle.db, jwtSecret: SECRET, log: () => {} });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `ws://127.0.0.1:${typeof address === "object" ? address?.port : 0}`;
});
afterAll(async () => {
  await app?.close();
  await handle?.close();
});

const pause = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await pause(5);
  }
}

let counter = 0;
async function register() {
  const response = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: {
      email: `revoke${++counter}@example.com`,
      password: "correct horse battery",
      displayName: "R",
    },
  });
  return authResponseSchema.parse(response.json());
}
type Person = Awaited<ReturnType<typeof register>>;
async function call(
  as: Person,
  method: "POST" | "PATCH" | "DELETE",
  url: string,
  payload?: object,
) {
  const response = await app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${as.token}` },
    ...(payload ? { payload } : {}),
  });
  expect(response.statusCode).toBeLessThan(300);
  return response;
}

async function setup(...roles: Role[]) {
  const owner = await register();
  const workspaceId: string = (await call(owner, "POST", "/workspaces", { name: "W" })).json().id;
  const members = `/workspaces/${workspaceId}/members`;
  const others: Person[] = [];
  for (const role of roles) {
    const person = await register();
    await call(owner, "POST", members, { email: person.user.email, role });
    others.push(person);
  }
  const docs = `/workspaces/${workspaceId}/docs`;
  const newDoc = async (): Promise<string> =>
    (await call(owner, "POST", docs, { title: "D" })).json().id;
  return { owner, others, members, docs, newDoc, docId: await newDoc() };
}
async function share(owner: Person, docId: string, role: ShareRole, expiresInHours?: number) {
  const response = await call(owner, "POST", `/docs/${docId}/share-links`, {
    role,
    ...(expiresInHours === undefined ? {} : { expiresInHours }),
  });
  return response.json() as { id: string; token: string };
}

const bearer = (person: Person): SocketCredential => ({ kind: "bearer", token: person.token });
const link = (token: string): SocketCredential => ({ kind: "share", token });
const open = (docId: string, credential: SocketCredential) =>
  new WebSocket(`${base}/sync/${docId}`, socketProtocols(credential));

async function join(docId: string, credential: SocketCredential) {
  const client = {
    socket: open(docId, credential),
    doc: new RgaDocument(0),
    synced: false,
    closeCode: null as number | null,
    errors: [] as string[],
    type(text: string) {
      const op = client.doc.localInsert(client.doc.length, text);
      client.socket.send(encodeFrame({ type: "update", update: encodeOperations([op]) }));
    },
  };
  client.socket.on("close", (code) => (client.closeCode = code));
  client.socket.on("message", (data: Buffer) => {
    const frame = decodeFrame(data);
    if (frame.type === "error") client.errors.push(frame.code);
    if (frame.type === "update") client.doc.applyUpdate(frame.update);
    if (frame.type !== "sync-step-2") return;
    client.doc = new RgaDocument(frame.clientId);
    client.doc.applyUpdate(frame.update);
    client.synced = true;
  });
  await new Promise((resolve, reject) => {
    client.socket.once("open", resolve);
    client.socket.once("error", reject);
  });
  const stateVector = client.doc.encodeStateVector();
  client.socket.send(encodeFrame({ type: "sync-step-1", stateVector }));
  await until(() => client.synced);
  return client;
}
type Client = Awaited<ReturnType<typeof join>>;

async function expectRevoked(...clients: Client[]) {
  await until(() => clients.every((c) => c.closeCode !== null));
  for (const c of clients) expect([c.closeCode, c.errors]).toEqual([4003, ["REVOKED"]]);
}
async function expectOpen(...clients: Client[]) {
  await pause();
  for (const c of clients) expect([c.closeCode, c.errors]).toEqual([null, []]);
}

describe("live revocation", () => {
  it("cuts off a removed member on every open document, and nobody else", async () => {
    const s = await setup("editor", "editor");
    const [gone, stays] = s.others as [Person, Person];
    const secondDoc = await s.newDoc();
    const elsewhere = await setup();
    await call(elsewhere.owner, "POST", elsewhere.members, {
      email: gone.user.email,
      role: "editor",
    });
    const here = await join(s.docId, bearer(gone));
    const alsoHere = await join(secondDoc, bearer(gone));
    const otherWorkspace = await join(elsewhere.docId, bearer(gone));
    const colleague = await join(s.docId, bearer(stays));

    await call(s.owner, "DELETE", `${s.members}/${gone.user.id}`);
    await expectRevoked(here, alsoHere);
    await expectOpen(otherWorkspace, colleague);
  });

  it("disconnects on any role change, but not when the role is unchanged", async () => {
    const s = await setup("editor", "viewer");
    const [editor, viewer] = s.others as [Person, Person];
    const e = await join(s.docId, bearer(editor));
    const v = await join(s.docId, bearer(viewer));
    await call(s.owner, "PATCH", `${s.members}/${editor.user.id}`, { role: "editor" });
    await expectOpen(e, v);
    await call(s.owner, "PATCH", `${s.members}/${editor.user.id}`, { role: "viewer" });
    await call(s.owner, "PATCH", `${s.members}/${viewer.user.id}`, { role: "editor" });
    await expectRevoked(e, v);

    const back = await join(s.docId, bearer(viewer));
    expect(back.doc.clientId).toBeGreaterThan(0); // the new role applies on reconnect
  });

  it("disconnects someone who leaves", async () => {
    const s = await setup("viewer");
    const viewer = s.others[0]!;
    const client = await join(s.docId, bearer(viewer));
    await call(viewer, "DELETE", `${s.members}/${viewer.user.id}`);
    await expectRevoked(client);
  });

  it("ignores anything a revoked client still sends", async () => {
    const s = await setup("editor");
    const editor = s.others[0]!;
    const watcher = await join(s.docId, bearer(s.owner));
    const client = await join(s.docId, bearer(editor));
    client.socket.pause(); // a client that has not noticed, or will not
    await call(s.owner, "DELETE", `${s.members}/${editor.user.id}`);
    client.type("after the ban");
    await pause();
    expect(watcher.doc.getText()).toBe("");
    const { rows } = await handle.pool.query("select 1 from doc_updates where doc_id = $1", [
      s.docId,
    ]);
    expect(rows).toEqual([]);
    client.socket.resume();
    await expectRevoked(client);
  });

  it("keeps edits accepted before the revocation", async () => {
    const s = await setup("editor");
    const editor = s.others[0]!;
    const watcher = await join(s.docId, bearer(s.owner));
    const client = await join(s.docId, bearer(editor));
    client.type("in time");
    await pause(10); // received, not yet written
    await call(s.owner, "DELETE", `${s.members}/${editor.user.id}`);
    await until(() => watcher.doc.getText() === "in time");
  });

  it("cuts off only the holders of a revoked link", async () => {
    const s = await setup();
    const revoked = await share(s.owner, s.docId, "editor");
    const kept = await share(s.owner, s.docId, "viewer");
    const a = await join(s.docId, link(revoked.token));
    const b = await join(s.docId, link(kept.token));
    const owner = await join(s.docId, bearer(s.owner));
    await call(s.owner, "DELETE", `/docs/${s.docId}/share-links/${revoked.id}`);
    await expectRevoked(a);
    await expectOpen(b, owner);
  });

  it("ends every socket of a user who logs out", async () => {
    const s = await setup("editor");
    const editor = s.others[0]!;
    const a = await join(s.docId, bearer(editor));
    const b = await join(s.docId, bearer(editor));
    const owner = await join(s.docId, bearer(s.owner));
    await call(editor, "POST", "/auth/logout");
    await expectRevoked(a, b);
    await expectOpen(owner);
  });

  it("ends every socket of a deleted document at once", async () => {
    const s = await setup("viewer");
    const a = await join(s.docId, bearer(s.owner));
    const b = await join(s.docId, bearer(s.others[0]!));
    await call(s.owner, "DELETE", `${s.docs}/${s.docId}`);
    await expectRevoked(a, b);
  });

  it("disconnects when a share link expires, even a far-off one stays until then", async () => {
    const s = await setup();
    const soon = await share(s.owner, s.docId, "viewer", 1);
    const later = await share(s.owner, s.docId, "viewer", 720); // longer than a timer can hold
    await handle.pool.query(
      "update share_links set expires_at = now() + interval '1 second' where id = $1",
      [soon.id],
    );
    const a = await join(s.docId, link(soon.token));
    const b = await join(s.docId, link(later.token));
    await expectOpen(a, b);
    await expectRevoked(a);
    await expectOpen(b);
  });

  it("disconnects when the sign-in token expires", async () => {
    const s = await setup();
    const short = await new SignJWT({ ...decodeJwt(s.owner.token) })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime(Math.floor(Date.now() / 1000) + 2)
      .sign(new TextEncoder().encode(SECRET));
    const client = await join(s.docId, { kind: "bearer", token: short });
    await expectRevoked(client);
  });

  it.each(["removal", "logout"] as const)(
    "refuses a socket that was still connecting during a %s",
    async (cause) => {
      const s = await setup("editor");
      const editor = s.others[0]!;
      const lock = await handle.pool.connect();
      try {
        await lock.query("begin");
        await lock.query("lock table doc_clients in exclusive mode"); // the upgrade waits here
        const socket = open(s.docId, bearer(editor));
        const outcome = new Promise<number>((resolve) => {
          socket.once("open", () => resolve(101));
          socket.once("unexpected-response", (_request, response) => {
            resolve(response.statusCode ?? 0);
            socket.terminate();
          });
          socket.on("error", () => {});
        });
        await pause();
        if (cause === "logout") await call(editor, "POST", "/auth/logout");
        else await call(s.owner, "DELETE", `${s.members}/${editor.user.id}`);
        await lock.query("commit");
        expect(await outcome).toBe(503);
      } finally {
        lock.release();
      }
    },
  );
});

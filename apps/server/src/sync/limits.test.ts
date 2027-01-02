import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { RgaDocument, encodeOperations } from "@draftline/crdt";
import {
  authResponseSchema,
  decodeFrame,
  decodeJson,
  encodeFrame,
  encodeJson,
  serverPresenceSchema,
  socketProtocols,
} from "@draftline/shared";
import type { Role, ServerPresence } from "@draftline/shared";
import { buildApp } from "../app.js";
import type { DatabaseHandle } from "../db/client.js";
import { freshTestDatabase } from "../db/database.test-helper.js";
import type { Limits } from "../limits/defaults.js";

let handle: DatabaseHandle;
let app: FastifyInstance;
let base: string;

async function start(limits: Partial<Limits> = {}): Promise<void> {
  app = await buildApp({
    db: handle.db,
    jwtSecret: "test-secret-".repeat(4),
    log: () => {},
    limits,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `ws://127.0.0.1:${typeof address === "object" ? address?.port : 0}`;
}
beforeAll(async () => {
  handle = await freshTestDatabase();
});
afterEach(async () => {
  await app?.close();
});
afterAll(async () => {
  await handle?.close();
});

/** Slow enough never to refill during a test. */
const only = (burst: number) => ({ rate: 0.001, burst });

const pause = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await pause(5);
  }
}

let counter = 0;
async function register(displayName = "L") {
  const email = `limit${++counter}@example.com`;
  const response = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { email, password: "correct horse battery", displayName },
  });
  return { ...authResponseSchema.parse(response.json()), email };
}
type Person = Awaited<ReturnType<typeof register>>;
const call = async (as: Person, url: string, payload: object, method: "POST" | "DELETE" = "POST") =>
  app.inject({ method, url, payload, headers: { authorization: `Bearer ${as.token}` } });

async function setup(...roles: Role[]) {
  const owner = await register("Owner");
  const workspaceId: string = (await call(owner, "/workspaces", { name: "W" })).json().id;
  const members = `/workspaces/${workspaceId}/members`;
  const others: Person[] = [];
  for (const role of roles) {
    const person = await register(role);
    await call(owner, members, { email: person.email, role });
    others.push(person);
  }
  const docs = `/workspaces/${workspaceId}/docs`;
  const docId: string = (await call(owner, docs, { title: "D" })).json().id;
  return { owner, others, members, docId };
}

async function join(docId: string, as: Person) {
  const protocols = socketProtocols({ kind: "bearer", token: as.token });
  const client = {
    socket: new WebSocket(`${base}/sync/${docId}`, protocols),
    doc: new RgaDocument(0),
    synced: false,
    closeCode: null as number | null,
    errors: [] as string[],
    seen: [] as ServerPresence[],
    send(bytes: Uint8Array) {
      client.socket.send(bytes);
    },
    type(text: string) {
      const op = client.doc.localInsert(client.doc.length, text);
      client.send(encodeFrame({ type: "update", update: encodeOperations([op]) }));
    },
    resync() {
      const stateVector = client.doc.encodeStateVector();
      client.send(encodeFrame({ type: "sync-step-1", stateVector }));
    },
    present(payload: object = { cursor: null }) {
      client.send(encodeFrame({ type: "awareness", payload: encodeJson(payload) }));
    },
  };
  client.socket.on("close", (code) => (client.closeCode = code));
  client.socket.on("message", (data: Buffer) => {
    const frame = decodeFrame(data);
    if (frame.type === "error") client.errors.push(frame.code);
    if (frame.type === "update") client.doc.applyUpdate(frame.update);
    if (frame.type === "awareness") {
      client.seen.push(decodeJson(frame.payload, serverPresenceSchema));
    }
    if (frame.type !== "sync-step-2" || client.synced) return;
    client.doc = new RgaDocument(frame.clientId);
    client.doc.applyUpdate(frame.update);
    client.synced = true;
  });
  await new Promise((resolve, reject) => {
    client.socket.once("open", resolve);
    client.socket.once("error", reject);
  });
  client.resync();
  await until(() => client.synced);
  return client;
}
type Client = Awaited<ReturnType<typeof join>>;

async function expectLimited(client: Client) {
  await until(() => client.closeCode !== null);
  expect([client.closeCode, client.errors]).toEqual([4029, ["RATE_LIMITED"]]);
}

describe("rate limits", () => {
  it("closes a flooding user, keeps what was within budget, and spares others", async () => {
    await start({ updates: only(5) });
    const s = await setup("editor");
    const calm = await join(s.docId, s.others[0]!);
    const flood = await join(s.docId, s.owner);
    for (let i = 0; i < 20; i++) flood.type("x");
    await expectLimited(flood);
    await until(() => calm.doc.getText() === "xxxxx");
    calm.type("y");

    const again = await join(s.docId, s.owner); // reconnecting does not refill
    again.type("z");
    await expectLimited(again);
    await pause();
    expect([calm.closeCode, calm.doc.getText()]).toEqual([null, "xxxxxy"]);
  });

  it("limits update bytes", async () => {
    await start({ updateBytes: only(5000) });
    const s = await setup();
    const client = await join(s.docId, s.owner);
    client.type("a".repeat(3000));
    client.type("b".repeat(3000));
    await expectLimited(client);
  });

  it("limits a document across users", async () => {
    await start({ documentUpdates: only(3) });
    const s = await setup("editor");
    const a = await join(s.docId, s.owner);
    const b = await join(s.docId, s.others[0]!);
    for (const text of ["1", "2", "3"]) a.type(text);
    await until(() => b.doc.length === 3);
    b.type("4");
    await expectLimited(b);
    expect(a.closeCode).toBeNull();
  });

  it("drops excess presence without closing anyone", async () => {
    await start({ awareness: only(3) });
    const s = await setup("editor");
    const watcher = await join(s.docId, s.others[0]!);
    const client = await join(s.docId, s.owner);
    for (let i = 0; i < 20; i++) client.present();
    await pause();
    expect(watcher.seen).toHaveLength(3);
    client.type("still welcome");
    await until(() => watcher.doc.getText() === "still welcome");
    expect([client.closeCode, client.errors]).toEqual([null, []]);
  });

  it("closes a socket that keeps asking for the whole document", async () => {
    await start({ syncs: only(3) });
    const s = await setup();
    const client = await join(s.docId, s.owner); // the first
    client.resync();
    client.resync();
    await pause();
    expect(client.closeCode).toBeNull();
    client.resync();
    await expectLimited(client);
  });

  it("stops accepting edits when too many are waiting for the database", async () => {
    await start({ maxUnsaved: 3 });
    const s = await setup();
    const client = await join(s.docId, s.owner);
    const lock = await handle.pool.connect();
    try {
      await lock.query("begin");
      await lock.query("lock table doc_updates in exclusive mode");
      for (let i = 0; i < 10; i++) client.type("q");
      await expectLimited(client);
      await lock.query("commit");
    } finally {
      lock.release();
    }
    await pause();
    const { rows } = await handle.pool.query("select 1 from doc_updates where doc_id = $1", [
      s.docId,
    ]);
    expect(rows).toHaveLength(3);
  });

  it("cuts off a reader that stops reading, and nobody else", async () => {
    const huge = { rate: 1e9, burst: 1e9 };
    await start({ updateBytes: huge, softBuffer: 256 * 1024, hardBuffer: 1024 * 1024 });
    const s = await setup("viewer", "viewer");
    const stuck = await join(s.docId, s.others[0]!);
    const healthy = await join(s.docId, s.others[1]!);
    const writer = await join(s.docId, s.owner);
    stuck.socket.pause();
    for (let i = 1; i <= 40; i++) {
      writer.type("a".repeat(500_000));
      await until(() => healthy.doc.length === i * 500_000);
    }
    stuck.socket.resume();
    await until(() => stuck.closeCode !== null);
    expect(stuck.closeCode).toBe(1006);
    expect([healthy.closeCode, writer.closeCode]).toEqual([null, null]);
  });
});

describe("presence", () => {
  const cursor = {
    anchor: { itemId: { client: 1, clock: 0 }, assoc: 1 },
    head: { itemId: null, assoc: -1 },
  };

  it("relays a cursor with the identity the server knows", async () => {
    await start();
    const s = await setup("editor");
    const a = await join(s.docId, s.owner);
    const b = await join(s.docId, s.others[0]!);
    a.present({ cursor });
    await until(() => b.seen.length === 1);
    expect(b.seen[0]).toEqual({
      clientId: a.doc.clientId,
      userId: s.owner.user.id,
      displayName: "Owner",
      online: true,
      cursor,
    });
    expect(a.seen).toEqual([]);

    const late = await join(s.docId, s.others[0]!);
    await until(() => late.seen.length === 1);
    expect(late.seen[0]).toEqual(b.seen[0]);

    a.socket.close();
    await until(() => b.seen.length === 2);
    expect(b.seen[1]).toMatchObject({ clientId: a.doc.clientId, online: false, cursor: null });
  });

  it("removes a revoked member's cursor at once, even if they never answer", async () => {
    await start();
    const s = await setup("editor");
    const editor = s.others[0]!;
    const watcher = await join(s.docId, s.owner);
    const client = await join(s.docId, editor);
    client.present();
    await until(() => watcher.seen.length === 1);
    client.socket.pause();
    await call(s.owner, `${s.members}/${editor.user.id}`, {}, "DELETE");
    await until(() => watcher.seen.length === 2);
    expect(watcher.seen[1]).toMatchObject({ online: false });
    client.socket.terminate();
  });

  it("lets readers see others without being announced", async () => {
    await start();
    const s = await setup("viewer");
    const owner = await join(s.docId, s.owner);
    const viewer = await join(s.docId, s.others[0]!);
    viewer.present();
    owner.present();
    await until(() => viewer.seen.length === 1);
    await pause();
    expect(owner.seen).toEqual([]);
  });

  it("refuses a client that tries to say who it is", async () => {
    await start();
    const s = await setup();
    const client = await join(s.docId, s.owner);
    client.present({ cursor: null, displayName: "Someone else" });
    await until(() => client.closeCode !== null);
    expect([client.closeCode, client.errors]).toEqual([4400, ["BAD_FRAME"]]);
  });
});

describe("sign-in limit", () => {
  it(
    "answers 429 after ten failures for that email, even to the right password",
    { timeout: 30_000 },
    async () => {
      await start();
      const victim = await register();
      const bystander = await register();
      const login = (email: string, password: string) =>
        app.inject({ method: "POST", url: "/auth/login", payload: { email, password } });

      const guesses = await Promise.all(
        Array.from({ length: 15 }, () => login(victim.email, "wrong guess")),
      );
      expect(guesses.filter((r) => r.statusCode === 401)).toHaveLength(10);
      expect(guesses.filter((r) => r.statusCode === 429)).toHaveLength(5);

      const locked = await login(victim.email, "correct horse battery");
      expect(locked.statusCode).toBe(429);
      expect(locked.json().error.code).toBe("rate_limited");
      expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);
      for (let i = 0; i < 11; i++) {
        expect((await login(bystander.email, "correct horse battery")).statusCode).toBe(200);
      }
    },
  );
});

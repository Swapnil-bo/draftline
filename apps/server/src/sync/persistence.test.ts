import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { RgaDocument, encodeOperations } from "@draftline/crdt";
import { authResponseSchema, decodeFrame, encodeFrame, socketProtocols } from "@draftline/shared";
import { buildApp } from "../app.js";
import type { DatabaseHandle } from "../db/client.js";
import { freshTestDatabase } from "../db/database.test-helper.js";

let handle: DatabaseHandle;
let app: FastifyInstance;
let base: string;

async function start(): Promise<void> {
  app = await buildApp({
    db: handle.db,
    jwtSecret: "test-secret-".repeat(4),
    log: () => {},
    snapshotEvery: 5,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `ws://127.0.0.1:${typeof address === "object" ? address?.port : 0}`;
}
async function restart(): Promise<void> {
  await app.close();
  await start();
}
beforeAll(async () => {
  handle = await freshTestDatabase();
  await start();
});
afterAll(async () => {
  await app?.close();
  await handle?.close();
});

const pause = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await pause(5);
  }
}

let counter = 0;
async function setup() {
  const response = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: {
      email: `disk${++counter}@example.com`,
      password: "correct horse battery",
      displayName: "P",
    },
  });
  const { token } = authResponseSchema.parse(response.json());
  const headers = { authorization: `Bearer ${token}` };
  const post = async (url: string, payload: object) =>
    (await app.inject({ method: "POST", url, payload, headers })).json();
  const workspaceId: string = (await post("/workspaces", { name: "W" })).id;
  const docId: string = (await post(`/workspaces/${workspaceId}/docs`, { title: "D" })).id;
  /** Behind the server's back, so that only a failing write can tell it. */
  const remove = () => handle.pool.query("delete from documents where id = $1", [docId]);
  return { token, docId, remove };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function join({ token, docId }: Setup, previous?: RgaDocument) {
  const client = {
    doc: new RgaDocument(0),
    closeCode: null as number | null,
    synced: false,
    socket: new WebSocket(`${base}/sync/${docId}`, socketProtocols({ kind: "bearer", token })),
    get text() {
      return client.doc.getText();
    },
    send(update: Uint8Array) {
      client.socket.send(encodeFrame({ type: "update", update }));
    },
    type(index: number, text: string) {
      client.send(encodeOperations([client.doc.localInsert(index, text)]));
    },
    erase(index: number, length: number) {
      client.send(encodeOperations([client.doc.localDelete(index, length)]));
    },
  };
  client.socket.on("close", (code) => (client.closeCode = code));
  client.socket.on("message", (data: Buffer) => {
    const frame = decodeFrame(data);
    if (frame.type === "update") client.doc.applyUpdate(frame.update);
    if (frame.type !== "sync-step-2") return;
    client.doc = previous
      ? RgaDocument.loadFromSnapshot(previous.encodeSnapshot(), frame.clientId)
      : new RgaDocument(frame.clientId);
    client.doc.applyUpdate(frame.update);
    if (previous) client.send(client.doc.encodeStateAsUpdate(frame.stateVector));
    client.synced = true;
  });
  await new Promise((resolve, reject) => {
    client.socket.once("open", resolve);
    client.socket.once("error", reject);
  });
  const stateVector = (previous ?? client.doc).encodeStateVector();
  client.socket.send(encodeFrame({ type: "sync-step-1", stateVector }));
  await until(() => client.synced);
  return client;
}
/** What someone who connects now is given. */
async function stored(s: Setup): Promise<string> {
  const client = await join(s);
  client.socket.close();
  return client.text;
}
const count = async (table: "doc_updates" | "doc_snapshots", docId: string) =>
  (await handle.pool.query(`select 1 from ${table} where doc_id = $1`, [docId])).rowCount;

describe("persistence", () => {
  it("recovers the exact document after a restart, and editing carries on", async () => {
    const s = await setup();
    const a = await join(s);
    a.type(0, "Hello cruel world 😀");
    a.erase(5, 6);
    await pause();
    await restart();

    const b = await join(s);
    expect(b.text).toBe("Hello world 😀");
    b.type(0, "> ");
    await pause();
    await restart();
    expect(await stored(s)).toBe("> Hello world 😀");
  });

  it("shows nobody an edit before it is on disk", async () => {
    const s = await setup();
    const a = await join(s);
    const b = await join(s);
    const lock = await handle.pool.connect();
    try {
      await lock.query("begin");
      await lock.query("lock table doc_updates in exclusive mode"); // writes wait
      a.type(0, "not yet");
      await pause();
      expect(b.text).toBe("");
      expect(await stored(s)).toBe("");
      await lock.query("commit");
    } finally {
      lock.release();
    }
    await until(() => b.text === "not yet");
  });

  it("writes a burst of updates together, in order", async () => {
    const s = await setup();
    const a = await join(s);
    for (let i = 0; i < 20; i++) {
      a.type(i, String(i % 10));
      await pause(2); // spread out, as typing is
    }
    await pause();
    const { rows } = await handle.pool.query(
      "select count(*)::int as rows, count(distinct created_at)::int as writes " +
        "from doc_updates where doc_id = $1",
      [s.docId],
    );
    expect(rows[0].rows).toBe(20);
    expect(rows[0].writes).toBeLessThan(7); // one transaction shares one timestamp
    await restart();
    expect(await stored(s)).toBe("01234567890123456789");
  });

  it("snapshots every K operations and loads from the latest one", async () => {
    const s = await setup();
    const a = await join(s);
    const b = await join(s);
    for (let i = 0; i < 12; i++) {
      a.type(i, "abcdefghijkl"[i]!);
      await until(() => b.text.length === i + 1);
    }
    await pause();
    expect(await count("doc_snapshots", s.docId)).toBe(2);
    const { rows } = await handle.pool.query(
      "select op_count_since_snapshot as ops from documents where id = $1",
      [s.docId],
    );
    expect(rows[0].ops).toBe(2);

    // Only the tail is needed: remove what the latest snapshot already contains.
    await handle.pool.query(
      "delete from doc_updates where doc_id = $1 and seq <= " +
        "(select max(seq_watermark) from doc_snapshots where doc_id = $1)",
      [s.docId],
    );
    expect(await count("doc_updates", s.docId)).toBe(2);
    await restart();
    expect(await stored(s)).toBe("abcdefghijkl");
  });

  it("unloads an idle document and reads it again on the next join", async () => {
    const s = await setup();
    const a = await join(s);
    a.type(0, "one");
    a.socket.close();
    await pause();
    // Written behind the server's back: only a fresh load can see it.
    const other = new RgaDocument(77);
    await handle.pool.query(
      "insert into doc_updates (doc_id, client_id, payload) values ($1, 77, $2)",
      [s.docId, Buffer.from(encodeOperations([other.localInsert(0, "two ")]))],
    );
    expect(await stored(s)).toContain("two ");
  });

  it("has everything on disk once the server has stopped", async () => {
    const s = await setup();
    const a = await join(s);
    a.type(0, "last words");
    await pause(10); // received, but the batch timer has not fired
    await app.close();
    expect(await count("doc_updates", s.docId)).toBe(1);
    await start();
    expect(await stored(s)).toBe("last words");
  });

  it("keeps edits while the database refuses writes, then saves and relays them", async () => {
    const s = await setup();
    const a = await join(s);
    const b = await join(s);
    await handle.pool.query("alter table doc_updates rename to doc_updates_gone");
    try {
      a.type(0, "patient");
      await pause();
      expect(b.text).toBe("");
    } finally {
      await handle.pool.query("alter table doc_updates_gone rename to doc_updates");
    }
    await until(() => b.text === "patient");
    await restart();
    expect(await stored(s)).toBe("patient");
  });

  it("does not write anything when a reconnecting client has nothing new", async () => {
    const s = await setup();
    const a = await join(s);
    a.type(0, "abc");
    a.erase(1, 1);
    await pause();
    const before = await count("doc_updates", s.docId);
    await join(s, a.doc); // sends its delete set again
    await pause();
    expect(await count("doc_updates", s.docId)).toBe(before);
  });

  it("disconnects editors of a document that has been deleted", async () => {
    const s = await setup();
    const a = await join(s);
    await s.remove();
    a.type(0, "too late");
    await until(() => a.closeCode !== null);
    expect(a.closeCode).toBe(4003);
  });
});

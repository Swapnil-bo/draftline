import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { RgaDocument, encodeOperations } from "@draftline/crdt";
import type { Operation } from "@draftline/crdt";
import {
  authResponseSchema,
  decodeFrame,
  encodeFrame,
  encodeJson,
  socketProtocols,
} from "@draftline/shared";
import type { Frame, Role } from "@draftline/shared";
import { buildApp } from "../app.js";
import type { DatabaseHandle } from "../db/client.js";
import { freshTestDatabase } from "../db/database.test-helper.js";

let handle: DatabaseHandle;
let app: FastifyInstance;
let base: string;
beforeAll(async () => {
  handle = await freshTestDatabase();
  app = await buildApp({ db: handle.db, jwtSecret: "test-secret-".repeat(4), log: () => {} });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  base = `ws://127.0.0.1:${typeof address === "object" ? address?.port : 0}`;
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
      email: `room${++counter}@example.com`,
      password: "correct horse battery",
      displayName: "R",
    },
  });
  return authResponseSchema.parse(response.json());
}
type Person = Awaited<ReturnType<typeof register>>;
const post = (as: Person, url: string, payload: object) =>
  app.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${as.token}` } });

async function setup(...roles: Role[]) {
  const owner = await register();
  const workspaceId = (await post(owner, "/workspaces", { name: "W" })).json().id;
  const others: Person[] = [];
  for (const role of roles) {
    const person = await register();
    await post(owner, `/workspaces/${workspaceId}/members`, { email: person.user.email, role });
    others.push(person);
  }
  const newDoc = async (): Promise<string> =>
    (await post(owner, `/workspaces/${workspaceId}/docs`, { title: "D" })).json().id;
  return { owner, others, docId: await newDoc(), newDoc };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** What the browser client will do: sync, send what the server lacks, then stream edits. */
class Client {
  doc = new RgaDocument(0);
  readonly errors: string[] = [];
  closeCode: number | null = null;
  updates = 0;
  socket!: WebSocket;
  #synced = false;

  static async open(as: Person, docId: string, previous?: RgaDocument): Promise<Client> {
    const client = new Client();
    const protocols = socketProtocols({ kind: "bearer", token: as.token });
    client.socket = new WebSocket(`${base}/sync/${docId}`, protocols);
    client.socket.on("message", (data: Buffer) => client.#receive(decodeFrame(data), previous));
    client.socket.on("close", (code) => (client.closeCode = code));
    await new Promise((resolve, reject) => {
      client.socket.once("open", resolve);
      client.socket.once("error", reject);
    });
    const stateVector = (previous ?? client.doc).encodeStateVector();
    client.send({ type: "sync-step-1", stateVector });
    await until(() => client.#synced);
    return client;
  }

  #receive(frame: Frame, previous?: RgaDocument): void {
    if (frame.type === "error") this.errors.push(frame.code);
    if (frame.type === "update") {
      this.updates++;
      this.doc.applyUpdate(frame.update);
    }
    if (frame.type !== "sync-step-2") return;
    // A returning client keeps its content under a new replica id.
    this.doc = previous
      ? RgaDocument.loadFromSnapshot(previous.encodeSnapshot(), frame.clientId)
      : new RgaDocument(frame.clientId);
    this.doc.applyUpdate(frame.update);
    if (previous) {
      this.send({ type: "update", update: this.doc.encodeStateAsUpdate(frame.stateVector) });
    }
    this.#synced = true;
  }

  send(frame: Frame): void {
    this.socket.send(encodeFrame(frame));
  }
  sendOps(...ops: Operation[]): void {
    this.send({ type: "update", update: encodeOperations(ops) });
  }
  type(index: number, text: string): void {
    this.sendOps(this.doc.localInsert(index, text));
  }
  remove(index: number, length: number): void {
    this.sendOps(this.doc.localDelete(index, length));
  }
  get text(): string {
    return this.doc.getText();
  }
}

/** Long enough for a batch to be written. */
const written = () => new Promise((resolve) => setTimeout(resolve, 150));

/** What someone who connects now is given. */
async function serverText(as: Person, docId: string): Promise<string> {
  const client = await Client.open(as, docId);
  client.socket.close();
  return client.text;
}

describe("sync rooms", () => {
  it("relays inserts and deletes, and gives late joiners everything", async () => {
    const { owner, others, docId } = await setup("editor");
    const a = await Client.open(owner, docId);
    const b = await Client.open(others[0]!, docId);
    a.type(0, "Hello world 😀");
    await until(() => b.text === "Hello world 😀");
    b.remove(5, 6);
    await until(() => a.text === "Hello 😀");
    expect(await serverText(owner, docId)).toBe("Hello 😀");
  });

  it("converges when several people type at once", async () => {
    const { owner, others, docId } = await setup("editor", "editor");
    const clients = await Promise.all(
      [owner, ...others].map((person) => Client.open(person, docId)),
    );
    for (let i = 0; i < 30; i++) {
      for (const [n, client] of clients.entries()) client.type(client.doc.length, `${n}`);
    }
    await until(() => clients.every((c) => c.text.length === 90));
    const text = clients[0]!.text;
    expect(clients.map((c) => c.text)).toEqual([text, text, text]);
    expect(await serverText(owner, docId)).toBe(text);
  });

  it("accepts edits made offline, under the user's earlier id", async () => {
    const { owner, others, docId } = await setup("editor");
    const a = await Client.open(owner, docId);
    const b = await Client.open(others[0]!, docId);
    a.type(0, "base");
    await until(() => b.text === "base");
    a.socket.close();
    await until(() => a.closeCode !== null);
    a.doc.localInsert(4, " offline"); // never sent
    b.type(0, "> ");

    const back = await Client.open(owner, docId, a.doc);
    await until(() => b.text === "> base offline" && back.text === "> base offline");
    expect(back.errors).toEqual([]);
    expect(await serverText(owner, docId)).toBe("> base offline");
  });

  it("lets viewers and commenters read but not write", async () => {
    const { owner, others, docId } = await setup("viewer", "commenter");
    const a = await Client.open(owner, docId);
    for (const person of others) {
      const reader = await Client.open(person, docId);
      expect(reader.doc.clientId).toBe(0);
      reader.sendOps(new RgaDocument(99).localInsert(0, "graffiti"));
      await until(() => reader.errors.length === 1);
      expect(reader.errors).toEqual(["PERMISSION_DENIED"]);
      a.type(a.doc.length, "ok");
      await until(() => reader.text === a.text); // still connected and still receiving
    }
    expect(await serverText(owner, docId)).toBe("okok");
  });

  it("refuses text written under someone else's id and drops the sender", async () => {
    const { owner, others, docId } = await setup("editor");
    const a = await Client.open(owner, docId);
    const b = await Client.open(others[0]!, docId);
    a.type(0, "mine");
    await until(() => b.text === "mine");

    const good = b.doc.localInsert(4, "!");
    const forged: Operation = {
      type: "insert",
      id: { client: a.doc.clientId, clock: 4 },
      originLeft: { client: a.doc.clientId, clock: 3 },
      originRight: null,
      content: "forged",
    };
    b.sendOps(good, forged);
    await until(() => b.closeCode !== null);
    expect([b.errors, b.closeCode]).toEqual([["INVALID_UPDATE"], 4400]);
    await until(() => a.text === "mine!"); // the honest part still arrived
    expect(await serverText(owner, docId)).toBe("mine!");
  });

  it("holds nothing back: an operation with a missing dependency is refused", async () => {
    const { owner, docId } = await setup();
    const a = await Client.open(owner, docId);
    const first = a.doc.localInsert(0, "first ");
    const second = a.doc.localInsert(6, "second");
    a.sendOps(second);
    await until(() => a.closeCode !== null);
    expect(a.errors).toEqual(["INVALID_UPDATE"]);

    const b = await Client.open(owner, docId, a.doc); // resync sends both, in one update
    await until(() => b.errors.length === 0 && b.text === "first second");
    await written();
    expect(await serverText(owner, docId)).toBe("first second");
    expect(first.type).toBe("insert");
  });

  it("disconnects anyone who sends nonsense, and keeps those who send presence", async () => {
    const { owner, docId } = await setup();
    const nonsense: (string | Uint8Array)[] = [
      "text frame",
      Uint8Array.of(9, 1),
      Uint8Array.of(2),
      Uint8Array.of(2, 255, 255, 255),
      Uint8Array.of(0, 255),
      encodeFrame({ type: "error", code: "REVOKED", message: "no" }),
    ];
    for (const bytes of nonsense) {
      const client = await Client.open(owner, docId);
      client.socket.send(bytes);
      await until(() => client.closeCode !== null);
      expect([client.errors, client.closeCode]).toEqual([["BAD_FRAME"], 4400]);
    }
    const client = await Client.open(owner, docId);
    client.send({ type: "awareness", payload: encodeJson({ cursor: null }) });
    client.type(0, "still here");
    await written();
    expect(await serverText(owner, docId)).toBe("still here");
    expect([client.errors, client.closeCode]).toEqual([[], null]);
  });

  it("never echoes to the sender, and keeps the document when everyone leaves", async () => {
    const { owner, others, docId } = await setup("editor");
    const a = await Client.open(owner, docId);
    const b = await Client.open(others[0]!, docId);
    a.type(0, "kept");
    await until(() => b.text === "kept");
    b.type(4, "!");
    await until(() => a.text === "kept!");
    expect([a.updates, b.updates]).toEqual([1, 1]);

    for (const client of [a, b]) client.socket.close();
    await until(() => a.closeCode !== null && b.closeCode !== null);
    await new Promise((resolve) => setTimeout(resolve, 50)); // let the server see both go
    expect(await serverText(owner, docId)).toBe("kept!");
  });

  it("keeps documents apart", async () => {
    const { owner, docId, newDoc } = await setup();
    const otherId = await newDoc();
    const a = await Client.open(owner, docId);
    const b = await Client.open(owner, otherId);
    a.type(0, "one");
    await written();
    expect(await serverText(owner, docId)).toBe("one");
    expect(await serverText(owner, otherId)).toBe("");
    expect(b.text).toBe("");
  });
});

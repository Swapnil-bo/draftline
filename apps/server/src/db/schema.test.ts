import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "./client.js";
import { freshTestDatabase } from "./database.test-helper.js";
import { migrateDatabase } from "./migrate.js";
import { docUpdates } from "./schema.js";

let handle: DatabaseHandle;
beforeAll(async () => {
  handle = await freshTestDatabase();
});
afterAll(async () => {
  await handle?.close();
});

/** PostgreSQL error codes. */
const UNIQUE = "23505";
const CHECK = "23514";
const FOREIGN_KEY = "23503";

async function insert(sql: string, values: unknown[] = []): Promise<string> {
  const { rows } = await handle.pool.query<{ id: string }>(sql, values);
  return rows[0]?.id ?? "";
}
const rejects = (code: string, sql: string, values: unknown[] = []) =>
  expect(handle.pool.query(sql, values)).rejects.toMatchObject({ code });
const count = async (table: string, column: string, value: string): Promise<number> => {
  const query = `select count(*)::int as n from ${table} where ${column} = $1`;
  return (await handle.pool.query<{ n: number }>(query, [value])).rows[0]?.n ?? -1;
};

const newUser = () =>
  insert(
    "insert into users (email, password_hash, display_name) values ($1, 'x', 'n') returning id",
    [`${randomUUID()}@example.com`],
  );

async function newDocument() {
  const owner = await newUser();
  const workspace = await insert(
    "insert into workspaces (name, owner_id) values ('w', $1) returning id",
    [owner],
  );
  const doc = await insert(
    "insert into documents (workspace_id, title, created_by) values ($1, 't', $2) returning id",
    [workspace, owner],
  );
  return { owner, workspace, doc };
}

const addShareLink = (doc: string, role = "editor", hash: string = randomUUID()) =>
  insert("insert into share_links (doc_id, token_hash, role) values ($1, $2, $3) returning id", [
    doc,
    hash,
    role,
  ]);

describe("migration", () => {
  it("turns an empty database into exactly these tables and columns", async () => {
    const { rows } = await handle.pool.query<{ t: string; columns: string }>(
      `select table_name as t, string_agg(column_name, ' ' order by ordinal_position) as columns
       from information_schema.columns where table_schema = 'public' group by table_name`,
    );
    expect(Object.fromEntries(rows.map((row) => [row.t, row.columns]))).toEqual({
      users: "id email password_hash display_name token_version created_at",
      workspaces: "id name owner_id created_at",
      memberships: "workspace_id user_id role created_at",
      documents: "id workspace_id title created_by updated_at op_count_since_snapshot",
      doc_updates: "doc_id seq client_id payload created_at",
      doc_snapshots: "id doc_id seq_watermark state created_by label created_at",
      share_links: "id doc_id token_hash role expires_at revoked_at created_at",
      comments: "id doc_id author_id start_anchor end_anchor body resolved created_at updated_at",
      doc_clients: "doc_id client_id user_id share_link_id created_at",
    });
  });

  it("is safe to run again", async () => {
    await migrateDatabase(handle.db);
    const { rows } = await handle.pool.query<{ n: number }>(
      "select count(*)::int as n from drizzle.__drizzle_migrations",
    );
    expect(rows[0]?.n).toBe(1);
  });
});

describe("rules the database enforces on its own", () => {
  it("keeps emails unique and lowercase", async () => {
    const sql = "insert into users (email, password_hash, display_name) values ($1, 'x', 'n')";
    const email = `${randomUUID()}@example.com`;
    await handle.pool.query(sql, [email]);
    await rejects(UNIQUE, sql, [email]);
    await rejects(CHECK, sql, [email.toUpperCase()]);
  });

  it("allows one membership per user per workspace, with a known role", async () => {
    const { owner, workspace } = await newDocument();
    const sql = "insert into memberships (workspace_id, user_id, role) values ($1, $2, $3)";
    await rejects(CHECK, sql, [workspace, owner, "admin"]);
    await handle.pool.query(sql, [workspace, owner, "owner"]);
    await rejects(UNIQUE, sql, [workspace, owner, "viewer"]);
  });

  it("never lets a share link grant ownership, and keeps token hashes unique", async () => {
    const { doc } = await newDocument();
    const sql = "insert into share_links (doc_id, token_hash, role) values ($1, $2, $3)";
    await rejects(CHECK, sql, [doc, "h-owner", "owner"]);
    const hash = randomUUID();
    await addShareLink(doc, "viewer", hash);
    await rejects(UNIQUE, sql, [doc, hash, "viewer"]);
  });

  it("reserves client id 0 for the server and limits ids to 32 bits", async () => {
    const { doc, owner } = await newDocument();
    const own = "insert into doc_clients (doc_id, client_id, user_id) values ($1, $2, $3)";
    await rejects(CHECK, own, [doc, 0, owner]);
    await rejects(CHECK, own, [doc, "4294967296", owner]);
    await handle.pool.query(own, [doc, "4294967295", owner]);
    await rejects(UNIQUE, own, [doc, "4294967295", owner]); // one owner per id
    const link = await addShareLink(doc);
    await rejects(
      CHECK,
      "insert into doc_clients (doc_id, client_id, user_id, share_link_id) values ($1, 5, $2, $3)",
      [doc, owner, link],
    );
  });

  it("refuses rows that point at nothing", async () => {
    await rejects(
      FOREIGN_KEY,
      "insert into doc_updates (doc_id, client_id, payload) values ($1, 1, '\\x00')",
      [randomUUID()],
    );
  });
});

describe("deleting", () => {
  it("removes everything belonging to a document", async () => {
    const { doc, owner } = await newDocument();
    const link = await addShareLink(doc);
    await handle.pool.query(
      "insert into doc_updates (doc_id, client_id, payload) values ($1, 1, '\\x00')",
      [doc],
    );
    await handle.pool.query(
      "insert into doc_snapshots (doc_id, seq_watermark, state) values ($1, 0, '\\x00')",
      [doc],
    );
    await handle.pool.query(
      `insert into comments (doc_id, author_id, start_anchor, end_anchor, body)
       values ($1, $2, '{}', '{}', 'hi')`,
      [doc, owner],
    );
    await handle.pool.query(
      "insert into doc_clients (doc_id, client_id, share_link_id) values ($1, 1, $2)",
      [doc, link],
    );

    await handle.pool.query("delete from documents where id = $1", [doc]);
    for (const table of [
      "doc_updates",
      "doc_snapshots",
      "share_links",
      "comments",
      "doc_clients",
    ]) {
      expect(await count(table, "doc_id", doc)).toBe(0);
    }
  });

  it("refuses to delete a user who still owns a workspace", async () => {
    const { owner } = await newDocument();
    await rejects(FOREIGN_KEY, "delete from users where id = $1", [owner]);
  });

  it("keeps a removed user's work, and keeps their client id reserved", async () => {
    const { doc } = await newDocument();
    const guest = await newUser();
    await handle.pool.query(
      "insert into doc_clients (doc_id, client_id, user_id) values ($1, 7, $2)",
      [doc, guest],
    );
    await handle.pool.query(
      `insert into comments (doc_id, author_id, start_anchor, end_anchor, body)
       values ($1, $2, '{}', '{}', 'kept')`,
      [doc, guest],
    );
    await handle.pool.query("delete from users where id = $1", [guest]);
    expect(await count("comments", "doc_id", doc)).toBe(1);
    expect(await count("doc_clients", "doc_id", doc)).toBe(1); // id 7 can never be reissued
  });
});

describe("binary data through Drizzle", () => {
  it("round-trips every byte value, the largest client id, and orders updates by seq", async () => {
    const { doc } = await newDocument();
    const everyByte = Uint8Array.from({ length: 256 }, (_, i) => i);
    const view = everyByte.subarray(10, 20); // a view into a larger buffer
    const add = (clientId: number, payload: Uint8Array) =>
      handle.db.insert(docUpdates).values({ docId: doc, clientId, payload });
    await add(0xffff_ffff, everyByte);
    await add(1, view);

    const rows = await handle.db
      .select()
      .from(docUpdates)
      .where(eq(docUpdates.docId, doc))
      .orderBy(asc(docUpdates.seq));
    expect(rows.map((row) => row.payload)).toEqual([everyByte, Uint8Array.from(view)]);
    expect(rows[0]?.clientId).toBe(0xffff_ffff);
    expect(rows[1]?.seq).toBeGreaterThan(rows[0]?.seq ?? Number.POSITIVE_INFINITY);
  });
});

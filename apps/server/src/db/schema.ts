/**
 * The database, as the single source of truth for migrations. After changing this file run
 * `pnpm --filter @draftline/server db:generate` and commit the new SQL.
 *
 * Self-contained on purpose: drizzle-kit loads it on its own.
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (value) => Buffer.from(value.buffer, value.byteOffset, value.byteLength),
  fromDriver: (value) => new Uint8Array(value),
});

const id = () => uuid("id").primaryKey().defaultRandom();
const moment = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => moment("created_at").notNull().defaultNow();

export const users = pgTable(
  "users",
  {
    id: id(),
    email: text("email").notNull().unique(),
    passwordHash: text("password_hash").notNull(),
    displayName: text("display_name").notNull(),
    /** Bumped on logout; tokens carrying an older number are refused. */
    tokenVersion: integer("token_version").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [check("users_email_lowercase", sql`${t.email} = lower(${t.email})`)],
);

export const workspaces = pgTable("workspaces", {
  id: id(),
  name: text("name").notNull(),
  ownerId: uuid("owner_id")
    .notNull()
    .references(() => users.id, { onDelete: "restrict" }),
  createdAt: createdAt(),
});

export const memberships = pgTable(
  "memberships",
  {
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["owner", "editor", "commenter", "viewer"] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId] }),
    index("memberships_user_idx").on(t.userId),
    check("memberships_role", sql`${t.role} in ('owner', 'editor', 'commenter', 'viewer')`),
  ],
);

export const documents = pgTable(
  "documents",
  {
    id: id(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: moment("updated_at").notNull().defaultNow(),
    opCountSinceSnapshot: integer("op_count_since_snapshot").notNull().default(0),
  },
  (t) => [
    index("documents_workspace_idx").on(t.workspaceId),
    check("documents_op_count", sql`${t.opCountSinceSnapshot} >= 0`),
  ],
);

export const docUpdates = pgTable(
  "doc_updates",
  {
    docId: uuid("doc_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    seq: bigserial("seq", { mode: "number" }).notNull(),
    /** A CRDT replica id is an unsigned 32-bit number, which does not fit int4. */
    clientId: bigint("client_id", { mode: "number" }).notNull(),
    payload: bytea("payload").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.docId, t.seq] }), // the (doc_id, seq) index
    check("doc_updates_client_id", sql`${t.clientId} between 0 and 4294967295`),
  ],
);

export const docSnapshots = pgTable(
  "doc_snapshots",
  {
    id: id(),
    docId: uuid("doc_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    /** Every doc_updates row with seq <= this is contained in `state`. */
    seqWatermark: bigint("seq_watermark", { mode: "number" }).notNull(),
    state: bytea("state").notNull(),
    /** Null for automatic checkpoints. */
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    label: text("label"),
    createdAt: createdAt(),
  },
  (t) => [
    index("doc_snapshots_latest_idx").on(t.docId, t.seqWatermark),
    check("doc_snapshots_watermark", sql`${t.seqWatermark} >= 0`),
  ],
);

export const shareLinks = pgTable(
  "share_links",
  {
    id: id(),
    docId: uuid("doc_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    /** Only a hash is stored, so reading the database does not reveal usable links. */
    tokenHash: text("token_hash").notNull().unique(),
    role: text("role", { enum: ["editor", "commenter", "viewer"] }).notNull(),
    expiresAt: moment("expires_at"),
    revokedAt: moment("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    index("share_links_doc_idx").on(t.docId),
    check("share_links_role", sql`${t.role} in ('editor', 'commenter', 'viewer')`),
  ],
);

export const comments = pgTable(
  "comments",
  {
    id: id(),
    docId: uuid("doc_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    authorId: uuid("author_id").references(() => users.id, { onDelete: "set null" }),
    startAnchor: jsonb("start_anchor").notNull(),
    endAnchor: jsonb("end_anchor").notNull(),
    body: text("body").notNull(),
    resolved: boolean("resolved").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: moment("updated_at").notNull().defaultNow(),
  },
  (t) => [index("comments_doc_idx").on(t.docId)],
);

/**
 * Who owns each CRDT client id within a document. Two replicas sharing an id would corrupt the
 * document, so a row is NEVER deleted while its document exists: if its user or link goes away,
 * the reference is cleared and the id stays reserved. Id 0 belongs to the server.
 */
export const docClients = pgTable(
  "doc_clients",
  {
    docId: uuid("doc_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    clientId: bigint("client_id", { mode: "number" }).notNull(),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    shareLinkId: uuid("share_link_id").references(() => shareLinks.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.docId, t.clientId] }),
    check("doc_clients_client_id", sql`${t.clientId} between 1 and 4294967295`),
    check("doc_clients_one_owner", sql`num_nonnulls(${t.userId}, ${t.shareLinkId}) <= 1`),
  ],
);

/** A document on disk: the latest snapshot plus the updates written after it. */
import { asc, and, desc, eq, gt, sql } from "drizzle-orm";
import { RgaDocument } from "@draftline/crdt";
import type { Database } from "../db/client.js";
import { docSnapshots, docUpdates, documents } from "../db/schema.js";

export interface StoredDocument {
  readonly doc: RgaDocument;
  readonly lastSeq: number;
  readonly opsSinceSnapshot: number;
}

export interface StoredUpdate {
  readonly clientId: number;
  readonly payload: Uint8Array;
}

/** Null if the document does not exist. */
export async function loadDocument(
  db: Database,
  documentId: string,
): Promise<StoredDocument | null> {
  const [row] = await db
    .select({ ops: documents.opCountSinceSnapshot })
    .from(documents)
    .where(eq(documents.id, documentId));
  if (!row) return null;
  const [snapshot] = await db
    .select({ state: docSnapshots.state, watermark: docSnapshots.seqWatermark })
    .from(docSnapshots)
    .where(eq(docSnapshots.docId, documentId))
    .orderBy(desc(docSnapshots.seqWatermark))
    .limit(1);
  const doc = snapshot ? RgaDocument.loadFromSnapshot(snapshot.state, 0) : new RgaDocument(0);
  let lastSeq = snapshot?.watermark ?? 0;
  const tail = await db
    .select({ seq: docUpdates.seq, payload: docUpdates.payload })
    .from(docUpdates)
    .where(and(eq(docUpdates.docId, documentId), gt(docUpdates.seq, lastSeq)))
    .orderBy(asc(docUpdates.seq));
  for (const update of tail) {
    doc.applyUpdate(update.payload);
    lastSeq = update.seq;
  }
  return { doc, lastSeq, opsSinceSnapshot: row.ops };
}

/** Writes a batch in order, all or nothing. Returns the last sequence number used. */
export function appendUpdates(
  db: Database,
  documentId: string,
  updates: readonly StoredUpdate[],
  opsSinceSnapshot: number,
): Promise<number> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .insert(docUpdates)
      .values(updates.map(({ clientId, payload }) => ({ docId: documentId, clientId, payload })))
      .returning({ seq: docUpdates.seq });
    await tx
      .update(documents)
      .set({ opCountSinceSnapshot: opsSinceSnapshot, updatedAt: sql`now()` })
      .where(eq(documents.id, documentId));
    return Math.max(...rows.map((row) => row.seq));
  });
}

/** `state` must contain every update up to `watermark`. */
export async function saveSnapshot(
  db: Database,
  documentId: string,
  state: Uint8Array,
  watermark: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(docSnapshots).values({ docId: documentId, seqWatermark: watermark, state });
    await tx.update(documents).set({ opCountSinceSnapshot: 0 }).where(eq(documents.id, documentId));
  });
}

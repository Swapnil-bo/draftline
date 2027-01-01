/** CRDT replica ids. Two writers sharing one would corrupt a document, so the server hands them out. */
import { eq, max } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { docClients, documents } from "../db/schema.js";

export type ClientOwner = { readonly userId: string } | { readonly shareLinkId: string };

/** The next unused id (from 1; 0 is the server's), or null if the document is gone. */
export function allocateClientId(
  db: Database,
  documentId: string,
  owner: ClientOwner,
): Promise<number | null> {
  return db.transaction(async (tx) => {
    // One allocation per document at a time, or two could read the same maximum.
    const [doc] = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, documentId))
      .for("no key update");
    if (!doc) return null;
    const [last] = await tx
      .select({ clientId: max(docClients.clientId) })
      .from(docClients)
      .where(eq(docClients.docId, documentId));
    const clientId = Number(last?.clientId ?? 0) + 1;
    await tx.insert(docClients).values({ docId: documentId, clientId, ...owner });
    return clientId;
  });
}

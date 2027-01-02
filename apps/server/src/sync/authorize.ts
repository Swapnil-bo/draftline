/** Decides, during the HTTP upgrade, whether a socket may open a document and as whom. */
import { and, eq } from "drizzle-orm";
import { decodeJwt } from "jose";
import { can, parseSocketProtocols } from "@draftline/shared";
import type { Role } from "@draftline/shared";
import { authenticate } from "../auth/authenticate.js";
import type { Tokens } from "../auth/tokens.js";
import type { Database } from "../db/client.js";
import { docClients } from "../db/schema.js";
import { findShareLink, openDocument } from "../documents/access.js";
import { allocateClientId } from "./client-ids.js";
import type { ClientOwner } from "./client-ids.js";

export interface SyncSession {
  readonly documentId: string;
  readonly workspaceId: string;
  readonly role: Role;
  /** What others are shown. */
  readonly displayName: string;
  /** Exactly one of these two is set. */
  readonly userId: string | null;
  readonly shareLinkId: string | null;
  /** This connection's replica id; 0 for roles that cannot edit. */
  readonly clientId: number;
  /** Ids this socket may create text under (earlier ones too, for offline edits). */
  readonly ownedClients: ReadonlySet<number>;
  /** When the token or link runs out (ms since 1970), or null for never. */
  readonly expiresAt: number | null;
}

export type Decision =
  | { readonly ok: true; readonly session: SyncSession }
  | { readonly ok: false; readonly status: 401 | 404 };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNAUTHORIZED: Decision = { ok: false, status: 401 };
const NOT_FOUND: Decision = { ok: false, status: 404 };

export async function authorizeSocket(
  db: Database,
  tokens: Tokens,
  rawDocumentId: string,
  protocolHeader: string | undefined,
): Promise<Decision> {
  const credential = parseSocketProtocols(protocolHeader);
  if (credential === null) return UNAUTHORIZED;

  let userId: string | null = null;
  let shareToken: string | null = null;
  let expiresAt: number | null = null;
  let displayName = "Guest";
  if (credential.kind === "bearer") {
    const signedIn = await authenticate(db, tokens, credential.token);
    if (signedIn === null) return UNAUTHORIZED;
    userId = signedIn.user.id;
    displayName = signedIn.user.displayName;
    const { exp } = decodeJwt(credential.token); // just verified
    expiresAt = exp === undefined ? null : exp * 1000;
  } else {
    shareToken = credential.token;
  }

  const documentId = rawDocumentId.toLowerCase();
  if (!UUID.test(documentId)) return NOT_FOUND;
  const document = await openDocument(db, documentId, { userId, shareToken });
  if (document === null) return NOT_FOUND;
  const link = shareToken === null ? null : await findShareLink(db, shareToken);
  const shareLinkId = link?.linkId ?? null;
  if (link) expiresAt = link.expiresAt?.getTime() ?? null;

  let clientId = 0;
  const ownedClients = new Set<number>();
  if (can(document.role, "edit")) {
    const owner: ClientOwner | null =
      userId !== null ? { userId } : shareLinkId !== null ? { shareLinkId } : null;
    const allocated = owner && (await allocateClientId(db, documentId, owner));
    if (!allocated) return NOT_FOUND;
    clientId = allocated;
    ownedClients.add(clientId);
    // Only a signed-in user gets earlier ids back. A link is shared by strangers, who must not
    // be able to write under one another's ids.
    if (userId !== null) {
      const earlier = await db
        .select({ clientId: docClients.clientId })
        .from(docClients)
        .where(and(eq(docClients.docId, documentId), eq(docClients.userId, userId)));
      for (const row of earlier) ownedClients.add(row.clientId);
    }
  }

  const session: SyncSession = {
    documentId,
    workspaceId: document.workspaceId,
    role: document.role,
    displayName,
    userId,
    shareLinkId,
    clientId,
    ownedClients,
    expiresAt,
  };
  return { ok: true, session };
}

/** What it means to take access away from open sockets. */
import type { SyncSession } from "./authorize.js";

/** True for the sessions whose access has just ended or changed. */
export type Matches = (session: SyncSession) => boolean;

/** REST handlers call this after their change is committed. */
export type Revoke = (matches: Matches, reason: string) => void;

/**
 * An upgrade in progress. Its database reads may predate a revocation that has already swept the
 * open sockets, so it is asked again just before the socket is accepted.
 */
export interface Admission {
  allows(session: SyncSession): boolean;
  release(): void;
}

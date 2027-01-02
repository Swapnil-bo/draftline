/** Every limit on the sync server, in one place. Rates are per second. */
export interface Rate {
  readonly rate: number;
  readonly burst: number;
}

export interface Limits {
  /** Per user per document (per connection for share links). */
  readonly updates: Rate;
  readonly updateBytes: Rate;
  readonly awareness: Rate;
  /** Across everyone on one document. */
  readonly documentUpdates: Rate;
  readonly documentAwareness: Rate;
  /** Per connection. */
  readonly syncs: Rate;
  /** Bytes waiting to be sent: above this a socket gets no presence... */
  readonly softBuffer: number;
  /** ...and above this it is closed. */
  readonly hardBuffer: number;
  /** Edits of one document waiting for the database. */
  readonly maxUnsaved: number;
}

const MIB = 1024 * 1024;

export const DEFAULT_LIMITS: Limits = {
  updates: { rate: 60, burst: 200 },
  updateBytes: { rate: 2 * MIB, burst: 8 * MIB },
  awareness: { rate: 20, burst: 40 },
  documentUpdates: { rate: 500, burst: 1000 },
  documentAwareness: { rate: 200, burst: 400 },
  syncs: { rate: 1, burst: 5 },
  softBuffer: MIB,
  hardBuffer: 8 * MIB,
  maxUnsaved: 10_000,
};

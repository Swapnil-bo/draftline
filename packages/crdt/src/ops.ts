import type { ID } from "./id.js";

/**
 * Insert a run of characters. The first character gets `id`, the rest consecutive clocks.
 * `originLeft` / `originRight` are the ids of the characters immediately left / right of the run
 * when it was created (null = document start / end). Tombstones count as neighbours.
 *
 * `tombstone` is set only for content-less structs produced by state sync: the run was already
 * deleted when it was encoded, so only its length travels. For those, `content` is "".
 */
export interface InsertOp {
  readonly type: "insert";
  readonly id: ID;
  readonly originLeft: ID | null;
  readonly originRight: ID | null;
  readonly content: string;
  readonly tombstone?: number;
}

/** Number of characters an insert covers. */
export function insertLength(op: InsertOp): number {
  return op.tombstone ?? op.content.length;
}

/** A contiguous range of ids of one client: (client, clock) .. (client, clock + length - 1). */
export interface DeleteRange {
  readonly client: number;
  readonly clock: number;
  readonly length: number;
}

/** Tombstone every character covered by `ranges`. Idempotent. */
export interface DeleteOp {
  readonly type: "delete";
  readonly ranges: readonly DeleteRange[];
}

export type Operation = InsertOp | DeleteOp;

/** Read-only view of one RLE block, for tests, debugging and later phases. */
export interface BlockSnapshot {
  readonly id: ID;
  readonly originLeft: ID | null;
  readonly originRight: ID | null;
  /** Empty for tombstones: deleted blocks release their text and keep only `length`. */
  readonly content: string;
  readonly length: number;
  readonly deleted: boolean;
}

export interface ApplyResult {
  /** Inserts integrated + delete ranges (fully or partly) applied, including released ones. */
  readonly applied: number;
  /** Inserts dropped because every character was already integrated. */
  readonly duplicates: number;
  /** Inserts + delete ranges still waiting for causal dependencies after this call. */
  readonly pending: number;
}

/**
 * Stable anchor for a cursor or comment. `itemId` is the character the anchor sticks to:
 *  - assoc = 1  : the character immediately to the RIGHT of the position (null = document end)
 *  - assoc = -1 : the character immediately to the LEFT of the position (null = document start)
 */
export interface RelativePosition {
  readonly itemId: ID | null;
  readonly assoc: -1 | 1;
}

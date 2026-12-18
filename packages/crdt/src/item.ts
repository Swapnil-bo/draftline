import type { ID } from "./id.js";

/**
 * One RLE block: a run of characters inserted by ONE client with consecutive clocks, where every
 * character after the first has the previous character as its originLeft and all characters share
 * the same originRight. Only the first character's origins are stored.
 *
 * A deleted block releases its text (`content === ""`) and keeps only `length`, so a tombstone
 * costs a fixed few words no matter how much text it once held.
 */
export class Item {
  /** Document-order neighbours (tombstones included). */
  prev: Item | null = null;
  next: Item | null = null;
  /** Set when this block was absorbed into its left neighbour by a merge. */
  mergedAway = false;

  constructor(
    readonly id: ID,
    readonly originLeft: ID | null,
    readonly originRight: ID | null,
    public content: string,
    public length: number,
    public deleted: boolean,
  ) {}

  /** Id of the last character of this block. */
  get lastId(): ID {
    return { client: this.id.client, clock: this.id.clock + this.length - 1 };
  }

  /** Tombstone the block and release its text. */
  markDeleted(): void {
    this.deleted = true;
    this.content = "";
  }
}

/** The budgets the sync server keeps, and where it keeps them. */
import type { Limits } from "./defaults.js";
import { TokenBucket } from "./token-bucket.js";

export interface SenderBuckets {
  readonly updates: TokenBucket;
  readonly bytes: TokenBucket;
  readonly awareness: TokenBucket;
}

export interface DocumentBuckets {
  readonly updates: TokenBucket;
  readonly awareness: TokenBucket;
}

export const senderBuckets = (limits: Limits): SenderBuckets => ({
  updates: new TokenBucket(limits.updates),
  bytes: new TokenBucket(limits.updateBytes),
  awareness: new TokenBucket(limits.awareness),
});

export const documentBuckets = (limits: Limits): DocumentBuckets => ({
  updates: new TokenBucket(limits.documentUpdates),
  awareness: new TokenBucket(limits.documentAwareness),
});

const SWEEP_AT = 1000;

/** Budgets by key. Full ones carry no information, so they are thrown away as the map grows. */
export class BucketStore<T extends object> {
  readonly #entries = new Map<string, T>();

  get(key: string, make: () => T): T {
    let entry = this.#entries.get(key);
    if (entry === undefined) {
      if (this.#entries.size >= SWEEP_AT) this.#sweep();
      entry = make();
      this.#entries.set(key, entry);
    }
    return entry;
  }

  #sweep(): void {
    for (const [key, entry] of this.#entries) {
      if (Object.values(entry).every((bucket) => (bucket as TokenBucket).full)) {
        this.#entries.delete(key);
      }
    }
  }
}

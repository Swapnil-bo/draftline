import type { ID } from "./id.js";
import type { Item } from "./item.js";
import type { StateVector } from "./state-vector.js";

export function itemAt(items: readonly Item[], index: number): Item {
  const item = items[index];
  if (item === undefined) throw new Error(`internal error: no block at index ${index}`);
  return item;
}

/** Binary search: index of the block containing `clock`, or -1. O(log n). */
export function findItemIndex(items: readonly Item[], clock: number): number {
  let lo = 0;
  let hi = items.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const item = itemAt(items, mid);
    if (clock < item.id.clock) hi = mid - 1;
    else if (clock >= item.id.clock + item.length) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/**
 * Per-client index of integrated blocks, sorted by clock: a Map for O(1) client lookup, then a
 * binary search for O(log n) clock lookup. Causal delivery guarantees one client's blocks cover
 * [0, nextClock) with no gaps, which is what makes the binary search valid.
 */
export class ItemStore {
  readonly #byClient = new Map<number, Item[]>();

  /** Next unused clock for `client` = number of its characters integrated so far. O(1). */
  nextClock(client: number): number {
    const items = this.#byClient.get(client);
    if (items === undefined || items.length === 0) return 0;
    const last = itemAt(items, items.length - 1);
    return last.id.clock + last.length;
  }

  /** Block containing the character `id`, if integrated. */
  find(id: ID): Item | undefined {
    const items = this.#byClient.get(id.client);
    if (items === undefined) return undefined;
    const index = findItemIndex(items, id.clock);
    return index < 0 ? undefined : items[index];
  }

  /** Live array of a client's blocks (do not mutate from outside); empty if unknown. */
  items(client: number): readonly Item[] {
    return this.#byClient.get(client) ?? [];
  }

  clients(): IterableIterator<number> {
    return this.#byClient.keys();
  }

  /** Per-client next clock of everything stored. */
  stateVector(): StateVector {
    const state: StateVector = new Map();
    for (const client of this.#byClient.keys()) state.set(client, this.nextClock(client));
    return state;
  }

  /** Register a freshly integrated block; it must start exactly at the client's next clock. */
  append(item: Item): void {
    if (item.id.clock !== this.nextClock(item.id.client)) {
      throw new Error(`internal error: clock gap appending ${item.id.client}:${item.id.clock}`);
    }
    const items = this.#byClient.get(item.id.client);
    if (items === undefined) this.#byClient.set(item.id.client, [item]);
    else items.push(item);
  }

  /** Register `right`, the freshly split-off tail of `left` (left must already be shortened). */
  insertAfter(left: Item, right: Item): void {
    const items = this.#byClient.get(left.id.client);
    if (items === undefined) throw new Error("internal error: split of unknown block");
    const index = findItemIndex(items, left.id.clock);
    if (index < 0) throw new Error("internal error: split block not in store");
    items.splice(index + 1, 0, right);
  }

  /** Unregister a block that is about to be merged away. Call BEFORE extending its left part. */
  remove(item: Item): void {
    const items = this.#byClient.get(item.id.client);
    if (items === undefined) throw new Error("internal error: removing unknown block");
    const index = findItemIndex(items, item.id.clock);
    if (index < 0) throw new Error("internal error: removed block not in store");
    items.splice(index, 1);
  }

  /** Install a whole client's blocks at once (snapshot loading). Must be clock-sorted. */
  adopt(client: number, items: Item[]): void {
    this.#byClient.set(client, items);
  }
}

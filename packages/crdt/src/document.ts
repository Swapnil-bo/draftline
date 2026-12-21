import { assertClientId, createID, idEquals, idToString } from "./id.js";
import { Item } from "./item.js";
import type { BlockSnapshot, DeleteOp, DeleteRange, InsertOp } from "./ops.js";
import type { StateVector } from "./state-vector.js";
import { ItemStore } from "./store.js";
import { assertWellFormed, isHighSurrogate } from "./unicode.js";

/**
 * Replicated Growable Array built from run-length-encoded blocks.
 *
 * Part 3 covers the LOCAL half: positions are UTF-16 code units, and no edit may split a
 * surrogate pair (that keeps every block encodable as UTF-8 for the wire format).
 *
 * ORIGINS. A block created locally is linked directly between two existing neighbours, so it
 * records them as its originLeft (the last character of the block on its left) and originRight
 * (the first character of the block on its right, tombstones included). A local op is always
 * adjacent to both, so it can never conflict with anything.
 */
export class RgaDocument {
  readonly clientId: number;

  #head: Item | null = null;
  #visibleLength = 0;
  readonly #store = new ItemStore();

  constructor(clientId: number) {
    assertClientId(clientId);
    this.clientId = clientId;
  }

  // ---------------------------------------------------------------------------------------
  // Reading
  // ---------------------------------------------------------------------------------------

  /** Number of visible characters (UTF-16 code units). */
  get length(): number {
    return this.#visibleLength;
  }

  getText(): string {
    const parts: string[] = [];
    for (let item = this.#head; item !== null; item = item.next) {
      if (!item.deleted) parts.push(item.content);
    }
    return parts.join("");
  }

  /** Per-client count of characters ever integrated (= next clock). */
  stateVector(): StateVector {
    return this.#store.stateVector();
  }

  /** Snapshot of all blocks in document order, tombstones included. */
  blocks(): BlockSnapshot[] {
    const out: BlockSnapshot[] = [];
    for (let item = this.#head; item !== null; item = item.next) {
      out.push({
        id: item.id,
        originLeft: item.originLeft,
        originRight: item.originRight,
        content: item.content,
        length: item.length,
        deleted: item.deleted,
      });
    }
    return out;
  }

  // ---------------------------------------------------------------------------------------
  // Local edits (each returns the operation to broadcast)
  // ---------------------------------------------------------------------------------------

  /**
   * Insert `text` at visible position `index`. Throws RangeError for an index out of range,
   * empty text, an unpaired surrogate, or a position inside a surrogate pair.
   * Cost: O(B) to find the position (B = blocks) plus O(1) amortized to link and coalesce.
   */
  localInsert(index: number, text: string): InsertOp {
    assertIndex(index, this.#visibleLength, "index");
    if (text.length === 0) throw new RangeError("text must not be empty");
    assertWellFormed(text);

    const { before: left, after: right } = this.#boundary(index);
    const item = new Item(
      createID(this.clientId, this.#store.nextClock(this.clientId)),
      left === null ? null : left.lastId,
      right === null ? null : right.id,
      text,
      text.length,
      false,
    );
    const op: InsertOp = {
      type: "insert",
      id: item.id,
      originLeft: item.originLeft,
      originRight: item.originRight,
      content: text,
    };
    this.#link(item, left);
    return op;
  }

  /**
   * Delete `length` visible characters starting at `index`. A zero length returns an empty
   * DeleteOp. Neither boundary may fall inside a surrogate pair. Already-deleted text between the
   * boundaries is skipped, and the reported ranges cover only characters deleted by this call.
   */
  localDelete(index: number, length: number): DeleteOp {
    assertIndex(index, this.#visibleLength, "index");
    assertIndex(length, this.#visibleLength - index, "length");
    if (length === 0) return { type: "delete", ranges: [] };

    const start = this.#boundary(index);
    const end = this.#boundary(index + length);

    const ranges: DeleteRange[] = [];
    const touched: Item[] = [];
    for (let item = start.after; item !== null && item !== end.after; item = item.next) {
      if (item.deleted) continue;
      this.#visibleLength -= item.length;
      item.markDeleted();
      touched.push(item);
      const last = ranges[ranges.length - 1];
      if (
        last !== undefined &&
        last.client === item.id.client &&
        last.clock + last.length === item.id.clock
      ) {
        ranges[ranges.length - 1] = { ...last, length: last.length + item.length };
      } else {
        ranges.push({ client: item.id.client, clock: item.id.clock, length: item.length });
      }
    }
    this.#compact(touched);
    return { type: "delete", ranges };
  }

  // ---------------------------------------------------------------------------------------
  // Block surgery
  // ---------------------------------------------------------------------------------------

  /** Splice `item` directly after `left` (or at the head) and register it. */
  #link(item: Item, left: Item | null): void {
    item.prev = left;
    if (left !== null) {
      item.next = left.next;
      left.next = item;
    } else {
      item.next = this.#head;
      this.#head = item;
    }
    if (item.next !== null) item.next.prev = item;

    this.#store.append(item);
    if (!item.deleted) this.#visibleLength += item.length;
    this.#compact([item]);
  }

  /** Split `item` at `offset` (0 < offset < length); both halves keep exact (client, clock). */
  #split(item: Item, offset: number): Item {
    const tail = new Item(
      createID(item.id.client, item.id.clock + offset),
      createID(item.id.client, item.id.clock + offset - 1),
      item.originRight,
      item.deleted ? "" : item.content.slice(offset),
      item.length - offset,
      item.deleted,
    );
    if (!item.deleted) item.content = item.content.slice(0, offset);
    item.length = offset;
    tail.prev = item;
    tail.next = item.next;
    if (item.next !== null) item.next.prev = tail;
    item.next = tail;
    this.#store.insertAfter(item, tail);
    return tail;
  }

  /**
   * Boundary before visible character `index`, splitting a block if it falls inside one:
   * `before` ends at visible char index-1 (null at the document start) and `after` is the block
   * right behind it in list order, tombstones included. Refuses to cut a surrogate pair.
   */
  #boundary(index: number): { before: Item | null; after: Item | null } {
    if (index === 0) return { before: null, after: this.#head };

    let remaining = index;
    for (let item = this.#head; item !== null; item = item.next) {
      if (item.deleted) continue;
      if (remaining > item.length) {
        remaining -= item.length;
        continue;
      }
      if (isHighSurrogate(item.content.charCodeAt(remaining - 1))) {
        throw new RangeError(`position ${index} lies inside a surrogate pair`);
      }
      if (remaining < item.length) this.#split(item, remaining);
      return { before: item, after: item.next };
    }
    throw new RangeError(`position ${index} is out of range`);
  }

  /** True if `right` is exactly the continuation a split of `left` would have produced. */
  #canMerge(left: Item, right: Item): boolean {
    return (
      left.next === right &&
      left.id.client === right.id.client &&
      left.id.clock + left.length === right.id.clock &&
      left.deleted === right.deleted &&
      idEquals(right.originLeft, left.lastId) &&
      idEquals(left.originRight, right.originRight)
    );
  }

  #merge(left: Item, right: Item): void {
    this.#store.remove(right);
    left.content += right.content;
    left.length += right.length;
    left.next = right.next;
    if (right.next !== null) right.next.prev = left;
    right.mergedAway = true;
  }

  /** Re-fuse blocks around `touched` that are exactly what a split would have produced. */
  #compact(touched: readonly Item[]): void {
    for (const item of touched) {
      if (item.mergedAway) continue;
      let current = item;
      const before = current.prev;
      if (before !== null && this.#canMerge(before, current)) {
        this.#merge(before, current);
        current = before;
      }
      while (current.next !== null && this.#canMerge(current, current.next)) {
        this.#merge(current, current.next);
      }
    }
  }

  // ---------------------------------------------------------------------------------------
  // Verification
  // ---------------------------------------------------------------------------------------

  /**
   * Exhaustively check every structural invariant; throws on the first violation.
   * O(B log B). Used by tests and fuzzers, not on hot paths.
   */
  validate(): void {
    const fail = (message: string): never => {
      throw new Error(`RgaDocument invariant violated: ${message}`);
    };

    const order = new Map<Item, number>();
    let previous: Item | null = null;
    let visible = 0;
    for (let item = this.#head; item !== null; item = item.next) {
      if (order.has(item)) fail(`cycle at ${idToString(item.id)}`);
      if (item.prev !== previous) fail(`broken prev link at ${idToString(item.id)}`);
      if (item.mergedAway) fail(`merged-away block still linked: ${idToString(item.id)}`);
      if (item.length <= 0) fail(`empty block ${idToString(item.id)}`);
      if (item.deleted) {
        if (item.content !== "") fail(`tombstone ${idToString(item.id)} kept its text`);
      } else {
        if (item.content.length !== item.length) fail(`length mismatch at ${idToString(item.id)}`);
        assertWellFormed(item.content);
      }
      order.set(item, order.size);
      if (!item.deleted) visible += item.length;
      previous = item;
    }
    if (visible !== this.#visibleLength) {
      fail(`visible length ${this.#visibleLength} != actual ${visible}`);
    }

    let registered = 0;
    for (const client of this.#store.clients()) {
      let expected = 0;
      for (const item of this.#store.items(client)) {
        if (item.id.client !== client) fail(`block ${idToString(item.id)} filed under ${client}`);
        if (item.id.clock !== expected) fail(`clock gap before ${idToString(item.id)}`);
        if (!order.has(item)) fail(`block ${idToString(item.id)} is stored but not linked`);
        expected += item.length;
        registered++;
      }
    }
    if (registered !== order.size) fail(`list has ${order.size} blocks, store has ${registered}`);

    for (const [item, position] of order) {
      if (item.originLeft !== null) {
        const origin = this.#store.find(item.originLeft);
        const at = origin === undefined ? undefined : order.get(origin);
        if (at === undefined || at >= position) {
          fail(`originLeft of ${idToString(item.id)} is not left of it`);
        }
      }
      if (item.originRight !== null) {
        const origin = this.#store.find(item.originRight);
        const at = origin === undefined ? undefined : order.get(origin);
        if (at === undefined || at <= position) {
          fail(`originRight of ${idToString(item.id)} is not right of it`);
        }
      }
    }
  }
}

function assertIndex(value: number, max: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${name} must be an integer in [0, ${max}], got ${value}`);
  }
}

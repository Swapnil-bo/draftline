import { DecodeError, Decoder, Encoder } from "./bytes.js";
import {
  SNAPSHOT_MAGIC,
  SNAPSHOT_VERSION,
  SNAP_DELETED,
  SNAP_KNOWN,
  SNAP_ORIGIN_LEFT,
  SNAP_ORIGIN_LEFT_PREV,
  SNAP_ORIGIN_RIGHT,
  decodeStateVector,
  decodeUpdate,
  encodeStateVector,
  readClient,
  readID,
  writeDeleteSet,
  writeID,
  writeStruct,
} from "./codec.js";
import { assertClientId, createID, idEquals, idToString } from "./id.js";
import type { ID } from "./id.js";
import { Item } from "./item.js";
import { insertLength } from "./ops.js";
import { DEFAULT_LIMITS } from "./policy.js";
import type { UntrustedResult, UpdatePolicy } from "./policy.js";
import type {
  ApplyResult,
  BlockSnapshot,
  DeleteOp,
  DeleteRange,
  InsertOp,
  Operation,
  RelativePosition,
} from "./ops.js";
import type { StateVector } from "./state-vector.js";
import { findItemIndex, itemAt, ItemStore } from "./store.js";
import { assertWellFormed, isHighSurrogate, isLowSurrogate } from "./unicode.js";

/** After this many refusals the rest of an update is refused unread: checks cost CPU. */
const MAX_REFUSALS = 100;

/** One live block and the visible index of its first character: a shortcut for nearby edits. */
interface Marker {
  readonly item: Item;
  readonly start: number;
}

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
 *
 * Part 4 adds the REMOTE half (`applyRemoteOp`).
 *
 * ORDERING INVARIANT. Every block sits strictly between its originLeft and originRight in the
 * list. Concurrent blocks that compete for the same gap are ordered by the YATA conflict scan in
 * `#integrate`: among blocks with the SAME originLeft the one with the smaller clientId goes
 * first, and blocks that hang off other conflicting blocks stay glued to their parents. The final
 * order is a deterministic function of the SET of operations, independent of arrival order, which
 * is what makes integration commutative.
 *
 * `applyRemoteOp` assumes well-formed operations (valid origins). Input from someone you do not
 * trust goes through `applyUntrustedUpdate`.
 */
export class RgaDocument {
  readonly clientId: number;

  #head: Item | null = null;
  #visibleLength = 0;
  /** Position cache. Cleared by anything that could shift or merge its block. */
  #marker: Marker | null = null;
  readonly #store = new ItemStore();

  /** Inserts waiting on a missing dependency, keyed by the client whose clock they wait for. */
  readonly #pendingInserts = new Map<number, InsertOp[]>();
  /** Delete ranges that reach beyond what is integrated yet, keyed by the range's client. */
  readonly #pendingDeletes = new Map<number, DeleteRange[]>();
  #pendingCount = 0;

  /** Set by the first `applyUntrustedUpdate`: from then on every remote op is checked. */
  #checked = false;
  /** Only during an untrusted apply: what it refused, and what it added to the buffers. */
  #refused: string[] = [];
  #buffered: Set<InsertOp | DeleteRange> | null = null;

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

  /** Number of inserts and delete ranges buffered for missing dependencies. */
  get pendingCount(): number {
    return this.#pendingCount;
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

    const { before: left, after: right, beforeStart } = this.#boundary(index);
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
    this.#marker =
      item.mergedAway && left !== null
        ? { item: left, start: beforeStart }
        : { item, start: index };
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
    this.#marker = null;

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
    if (start.before !== null) this.#marker = { item: start.before, start: start.beforeStart };
    return { type: "delete", ranges };
  }

  // ---------------------------------------------------------------------------------------
  // Remote operations
  // ---------------------------------------------------------------------------------------

  /**
   * Apply operations from other replicas, in ANY order and any number of times.
   *
   * Causal delivery is enforced here: an insert whose originLeft / originRight (or an earlier
   * insert of the same client) has not been integrated yet is buffered and released automatically
   * once the dependency arrives. Characters that are already integrated are ignored (idempotent),
   * and an op that partially overlaps integrated state is trimmed to its new suffix. Draining the
   * buffer is iterative, so arbitrarily long dependency chains cannot overflow the stack.
   */
  applyRemoteOp(input: Operation | readonly Operation[]): ApplyResult {
    const ops: readonly Operation[] = "type" in input ? [input] : input;
    const tally = { applied: 0, duplicates: 0 };
    const dirty = new Set<number>();

    for (const op of ops) {
      if (op.type === "insert") {
        this.#receiveInsert(op, tally, dirty);
      } else {
        for (const range of op.ranges) this.#receiveDelete(range, tally);
      }
    }
    this.#drain(dirty, tally);
    return { applied: tally.applied, duplicates: tally.duplicates, pending: this.#pendingCount };
  }

  /**
   * Apply a binary update from `encodeOperations` or `encodeStateAsUpdate`. The whole update is
   * decoded BEFORE anything is applied, so a malformed update throws DecodeError and changes
   * nothing.
   */
  applyUpdate(update: Uint8Array): ApplyResult {
    const { inserts, deletes } = decodeUpdate(update);
    const ops: Operation[] = [...inserts];
    if (deletes.length > 0) ops.push({ type: "delete", ranges: deletes });
    return this.applyRemoteOp(ops);
  }

  /**
   * Apply an update from someone who may be buggy or hostile. Operations that would damage the
   * document are left out and counted in `rejected`; the rest are applied, so the document is
   * always valid afterwards. Throws DecodeError, changing nothing, if the bytes are unreadable or
   * too large. Relay what was accepted (`encodeStateAsUpdate` from the earlier state vector), not
   * the original bytes, whenever `rejected` is not zero.
   */
  applyUntrustedUpdate(update: Uint8Array, policy: UpdatePolicy): UntrustedResult {
    const limits = { ...DEFAULT_LIMITS, ...policy };
    if (update.length > limits.maxBytes) {
      throw new DecodeError(`update of ${update.length} bytes exceeds ${limits.maxBytes}`);
    }
    const { inserts, deletes } = decodeUpdate(update);
    this.#checked = true;
    this.#refused = [];

    const ops: Operation[] = [];
    let tombstones = 0;
    for (const op of inserts) {
      const { client, clock } = op.id;
      const isNew = clock + insertLength(op) > this.#store.nextClock(client);
      const waitsOnItself = [op.originLeft, op.originRight].some(
        (origin) => origin !== null && origin.client === client && origin.clock >= clock,
      );
      tombstones += op.tombstone ?? 0;
      if (isNew && !limits.allowedClients.has(client)) {
        this.#refused.push(`insert under client ${client}, which the sender does not own`);
      } else if (waitsOnItself) {
        this.#refused.push("origin refers to the insert itself or to its future");
      } else if (tombstones > limits.maxTombstoneLength) {
        this.#refused.push("too much deleted content in one update");
      } else {
        ops.push(op);
      }
    }
    if (deletes.length > 0) ops.push({ type: "delete", ranges: deletes });

    const added = new Set<InsertOp | DeleteRange>();
    this.#buffered = added;
    let result: ApplyResult;
    try {
      result = this.applyRemoteOp(ops);
    } finally {
      this.#buffered = null;
    }
    if (this.#pendingCount > limits.maxPending) this.#evict(added);

    const refused = this.#refused;
    this.#refused = [];
    return {
      ...result,
      pending: this.#pendingCount,
      rejected: refused.length,
      reason: refused[0] ?? null,
    };
  }

  // ---------------------------------------------------------------------------------------
  // State sync
  // ---------------------------------------------------------------------------------------

  /** What this replica has, as bytes, to send to a peer asking for a diff. */
  encodeStateVector(): Uint8Array {
    return encodeStateVector(this.stateVector());
  }

  /**
   * Everything the holder of `targetStateVector` is missing: every character with a clock at or
   * beyond the target's clock for its client (already-deleted ones as content-less tombstones),
   * plus the delete set for characters the target already has. A state vector does not record
   * deletions, so those are always re-sent; applying them is idempotent. With no target this is
   * the full state. Buffered (not yet integrated) operations are not included.
   */
  encodeStateAsUpdate(targetStateVector?: Uint8Array): Uint8Array {
    const target: StateVector =
      targetStateVector === undefined ? new Map() : decodeStateVector(targetStateVector);
    const known = (client: number): number => target.get(client) ?? 0;

    const clients = [...this.#store.clients()].sort((a, b) => a - b);
    const sending = clients.filter((client) => this.#store.nextClock(client) > known(client));

    const enc = new Encoder();
    enc.writeVarUint(sending.length);
    for (const client of sending) {
      const items = this.#store.items(client);
      const from = known(client);
      const first = from === 0 ? 0 : findItemIndex(items, from);
      enc.writeVarUint(client);
      enc.writeVarUint(from);
      enc.writeVarUint(items.length - first);
      for (let i = first; i < items.length; i++) {
        const item = itemAt(items, i);
        // The target may already hold a prefix of the first block: send only the rest of it.
        const offset = i === first ? from - item.id.clock : 0;
        writeStruct(
          enc,
          client,
          item.id.clock + offset,
          offset > 0 ? createID(client, item.id.clock + offset - 1) : item.originLeft,
          item.originRight,
          item.deleted ? null : item.content.slice(offset),
          item.length - offset,
        );
      }
    }

    const ranges: DeleteRange[] = [];
    for (const client of clients) {
      const limit = known(client);
      for (const item of this.#store.items(client)) {
        if (item.id.clock >= limit) break;
        if (!item.deleted) continue;
        const length = Math.min(item.length, limit - item.id.clock);
        ranges.push({ client, clock: item.id.clock, length }); // writeDeleteSet merges runs
      }
    }
    writeDeleteSet(enc, ranges);
    return enc.finish();
  }

  // ---------------------------------------------------------------------------------------
  // Relative positions (cursors and comments)
  // ---------------------------------------------------------------------------------------

  /**
   * Anchor the gap before visible character `index` to a character id, so that it survives any
   * concurrent edit. assoc = 1 sticks to the character on the right (the position moves along
   * when text is inserted AT it); assoc = -1 sticks to the character on the left. O(B).
   */
  createRelativePosition(index: number, assoc: -1 | 1): RelativePosition {
    assertIndex(index, this.#visibleLength, "index");
    if (assoc !== 1 && assoc !== -1) throw new RangeError("assoc must be -1 or 1");

    if (index > 0 && index < this.#visibleLength) {
      const previous = this.#charAt(index - 1);
      if (isHighSurrogate(previous.item.content.charCodeAt(previous.offset))) {
        throw new RangeError(`position ${index} lies inside a surrogate pair`);
      }
    }
    const target = assoc === 1 ? index : index - 1;
    if (target < 0 || target >= this.#visibleLength) return { itemId: null, assoc };
    const { item, offset } = this.#charAt(target);
    return { itemId: createID(item.id.client, item.id.clock + offset), assoc };
  }

  /**
   * Current visible index of an anchor. If the anchored character has been deleted, the position
   * collapses to the gap where it used to be. Throws RangeError if the anchored character has
   * not been integrated here yet (sync first, then resolve). O(B).
   */
  resolveRelativePosition(anchor: RelativePosition): number {
    if (anchor.itemId === null) return anchor.assoc === -1 ? 0 : this.#visibleLength;
    const target = this.#store.find(anchor.itemId);
    if (target === undefined) {
      throw new RangeError(`anchor ${idToString(anchor.itemId)} is not integrated yet`);
    }
    let before = 0;
    for (let item = this.#head; item !== null && item !== target; item = item.next) {
      if (!item.deleted) before += item.length;
    }
    if (target.deleted) return before;
    const offset = anchor.itemId.clock - target.id.clock;
    return anchor.assoc === 1 ? before + offset : before + offset + 1;
  }

  // ---------------------------------------------------------------------------------------
  // Snapshots
  // ---------------------------------------------------------------------------------------

  /**
   * Serialize the integrated state in document order, tombstones included. Buffered (not yet
   * integrable) operations are not part of a snapshot.
   */
  encodeSnapshot(): Uint8Array {
    const enc = new Encoder();
    for (const byte of SNAPSHOT_MAGIC) enc.writeUint8(byte);
    enc.writeUint8(SNAPSHOT_VERSION);

    let count = 0;
    for (let item = this.#head; item !== null; item = item.next) count++;
    enc.writeVarUint(count);

    let previous: Item | null = null;
    for (let item = this.#head; item !== null; item = item.next) {
      const chained =
        item.originLeft !== null && previous !== null && idEquals(item.originLeft, previous.lastId);
      let flags = 0;
      if (item.originLeft !== null) flags |= chained ? SNAP_ORIGIN_LEFT_PREV : SNAP_ORIGIN_LEFT;
      if (item.originRight !== null) flags |= SNAP_ORIGIN_RIGHT;
      if (item.deleted) flags |= SNAP_DELETED;
      enc.writeUint8(flags);
      writeID(enc, item.id);
      if (item.originLeft !== null && !chained) writeID(enc, item.originLeft);
      if (item.originRight !== null) writeID(enc, item.originRight);
      if (item.deleted) enc.writeVarUint(item.length);
      else enc.writeString(item.content);
      previous = item;
    }
    return enc.finish();
  }

  /**
   * Rebuild a document from `encodeSnapshot()` output in one pass, with no conflict resolution.
   * `clientId` must not be in use by any OTHER live replica (reusing the id this state was saved
   * under is right for the same replica resuming). The rebuilt structure is fully validated; any
   * inconsistency throws DecodeError and no document is returned.
   */
  static loadFromSnapshot(snapshot: Uint8Array, clientId: number): RgaDocument {
    const dec = new Decoder(snapshot);
    for (const expected of SNAPSHOT_MAGIC) {
      if (dec.readUint8() !== expected) throw new DecodeError("not a Draftline snapshot");
    }
    const version = dec.readUint8();
    if (version !== SNAPSHOT_VERSION) {
      throw new DecodeError(`unsupported snapshot version ${version}`);
    }

    const doc = new RgaDocument(clientId);
    const count = dec.readCount(4);
    const byClient = new Map<number, Item[]>();
    let previous: Item | null = null;

    for (let i = 0; i < count; i++) {
      const flags = dec.readUint8();
      if ((flags & ~SNAP_KNOWN) !== 0 || (flags & 0x03) === 0x03) {
        throw new DecodeError(`invalid block flags 0x${flags.toString(16)}`);
      }
      const client = readClient(dec);
      const clock = dec.readVarUint();
      let originLeft: ID | null = null;
      if ((flags & SNAP_ORIGIN_LEFT) !== 0) originLeft = readID(dec);
      else if ((flags & SNAP_ORIGIN_LEFT_PREV) !== 0) {
        if (previous === null) throw new DecodeError("chained originLeft on the first block");
        originLeft = previous.lastId;
      }
      const originRight = (flags & SNAP_ORIGIN_RIGHT) !== 0 ? readID(dec) : null;
      const deleted = (flags & SNAP_DELETED) !== 0;
      const content = deleted ? "" : dec.readString();
      const length = deleted ? dec.readVarUint() : content.length;
      if (length === 0) throw new DecodeError("empty block");

      const id = createID(client, clock);
      const item: Item = new Item(id, originLeft, originRight, content, length, deleted);
      item.prev = previous;
      if (previous === null) doc.#head = item;
      else previous.next = item;
      previous = item;
      if (!deleted) doc.#visibleLength += length;

      const list = byClient.get(client);
      if (list === undefined) byClient.set(client, [item]);
      else list.push(item);
    }
    dec.expectEnd();

    for (const [client, items] of byClient) {
      items.sort((a, b) => a.id.clock - b.id.clock);
      doc.#store.adopt(client, items);
    }
    try {
      doc.validate();
    } catch (error) {
      throw new DecodeError(error instanceof Error ? error.message : "corrupt snapshot");
    }
    return doc;
  }

  // ---------------------------------------------------------------------------------------
  // Integration internals
  // ---------------------------------------------------------------------------------------

  #receiveInsert(
    op: InsertOp,
    tally: { applied: number; duplicates: number },
    dirty: Set<number>,
  ): void {
    const client = op.id.client;
    const state = this.#store.nextClock(client);
    const length = insertLength(op);
    if (length === 0 || op.id.clock + length <= state) {
      tally.duplicates++;
      return;
    }

    let effective = op;
    if (op.id.clock < state) {
      if (this.#checked && isLowSurrogate(op.content.charCodeAt(state - op.id.clock))) {
        this.#refused.push("overlap would cut a surrogate pair");
        return;
      }
      // Partial overlap: keep only the not-yet-integrated suffix, chained to our last character.
      const suffix = {
        type: "insert" as const,
        id: createID(client, state),
        originLeft: createID(client, state - 1),
        originRight: op.originRight,
      };
      effective =
        op.tombstone === undefined
          ? { ...suffix, content: op.content.slice(state - op.id.clock) }
          : { ...suffix, content: "", tombstone: op.id.clock + length - state };
    }

    const blocker = this.#blockingClient(effective);
    if (blocker !== null) {
      const queue = this.#pendingInserts.get(blocker);
      if (queue === undefined) this.#pendingInserts.set(blocker, [effective]);
      else queue.push(effective);
      this.#pendingCount++;
      this.#buffered?.add(effective);
      return;
    }

    if (this.#checked) {
      const gaveUp = this.#buffered !== null && this.#refused.length >= MAX_REFUSALS;
      const problem = gaveUp ? "too many bad operations" : this.#originProblem(effective);
      if (problem !== null) {
        this.#refused.push(problem);
        return;
      }
    }
    this.#integrate(effective);
    tally.applied++;
    dirty.add(client);
  }

  #receiveDelete(range: DeleteRange, tally: { applied: number }): void {
    if (range.length <= 0) return;
    const state = this.#store.nextClock(range.client);
    const end = range.clock + range.length;

    if (range.clock >= state) {
      this.#enqueueDelete(range);
      return;
    }
    const stop = Math.min(end, state);
    if (
      this.#checked &&
      (this.#cutsPair(range.client, range.clock) || this.#cutsPair(range.client, stop))
    ) {
      this.#refused.push("delete would cut a surrogate pair");
      return;
    }
    this.#deleteRange(range.client, range.clock, stop - range.clock);
    tally.applied++;
    if (end > state) {
      this.#enqueueDelete({ client: range.client, clock: state, length: end - state });
    }
  }

  #enqueueDelete(range: DeleteRange): void {
    const queue = this.#pendingDeletes.get(range.client);
    if (queue === undefined) this.#pendingDeletes.set(range.client, [range]);
    else queue.push(range);
    this.#pendingCount++;
    this.#buffered?.add(range);
  }

  /** Why integrating this causally ready insert would damage the document, or null. */
  #originProblem({ originLeft, originRight }: InsertOp): string | null {
    const left = originLeft === null ? null : this.#requireItem(originLeft);
    const right = originRight === null ? null : this.#requireItem(originRight);

    if (originLeft !== null && left !== null && !left.deleted) {
      const code = left.content.charCodeAt(originLeft.clock - left.id.clock);
      if (isHighSurrogate(code)) return "insert inside a surrogate pair";
    }
    if (originRight !== null && right !== null && !right.deleted) {
      const code = right.content.charCodeAt(originRight.clock - right.id.clock);
      if (isLowSurrogate(code)) return "insert inside a surrogate pair";
    }
    if (originLeft === null || originRight === null) return null;

    // The left origin must come strictly before the right one. Usually they are neighbours.
    if (left === right) {
      return originLeft.clock < originRight.clock ? null : "origins are out of order";
    }
    for (let item = left?.next ?? null; item !== null; item = item.next) {
      if (item === right) return null;
    }
    return "origins are out of order";
  }

  /** True if splitting just before (client, clock) would separate the halves of a pair. */
  #cutsPair(client: number, clock: number): boolean {
    const item = this.#store.find(createID(client, clock));
    if (item === undefined || item.deleted) return false;
    const offset = clock - item.id.clock;
    return offset > 0 && isLowSurrogate(item.content.charCodeAt(offset));
  }

  /** Take back what one update added to the buffers, leaving earlier entries alone. */
  #evict(added: ReadonlySet<InsertOp | DeleteRange>): void {
    const sweep = <T extends InsertOp | DeleteRange>(buffer: Map<number, T[]>): void => {
      for (const [client, queue] of buffer) {
        const kept = queue.filter((entry) => !added.has(entry));
        const removed = queue.length - kept.length;
        if (removed === 0) continue;
        this.#pendingCount -= removed;
        for (let i = 0; i < removed; i++) this.#refused.push("pending buffer is full");
        if (kept.length === 0) buffer.delete(client);
        else buffer.set(client, kept);
      }
    };
    sweep(this.#pendingInserts);
    sweep(this.#pendingDeletes);
  }

  /** Client whose missing clock blocks `op`, or null if it can be integrated now. */
  #blockingClient(op: InsertOp): number | null {
    if (op.id.clock > this.#store.nextClock(op.id.client)) return op.id.client;
    const left = op.originLeft;
    if (left !== null && this.#store.nextClock(left.client) <= left.clock) return left.client;
    const right = op.originRight;
    if (right !== null && this.#store.nextClock(right.client) <= right.clock) return right.client;
    return null;
  }

  /** Retry buffered work for every client whose state advanced, until a fixpoint. */
  #drain(dirty: Set<number>, tally: { applied: number; duplicates: number }): void {
    while (dirty.size > 0) {
      const next = dirty.values().next();
      if (next.done === true) break;
      const client = next.value;
      dirty.delete(client);

      const inserts = this.#pendingInserts.get(client);
      if (inserts !== undefined) {
        this.#pendingInserts.delete(client);
        this.#pendingCount -= inserts.length;
        inserts.sort((a, b) => a.id.clock - b.id.clock);
        for (const op of inserts) this.#receiveInsert(op, tally, dirty);
      }

      const deletes = this.#pendingDeletes.get(client);
      if (deletes !== undefined) {
        this.#pendingDeletes.delete(client);
        this.#pendingCount -= deletes.length;
        for (const range of deletes) this.#receiveDelete(range, tally);
      }
    }
  }

  /** Integrate a causally ready insert whose clock equals its client's next clock. */
  #integrate(op: InsertOp): void {
    const deleted = op.tombstone !== undefined;
    const item = new Item(
      op.id,
      op.originLeft,
      op.originRight,
      deleted ? "" : op.content,
      insertLength(op),
      deleted,
    );

    // Make both origins fall exactly on block boundaries.
    let left = op.originLeft === null ? null : this.#cleanEnd(op.originLeft);
    const right = op.originRight === null ? null : this.#cleanStart(op.originRight);

    // YATA conflict scan over the blocks currently between the origins.
    const first = left === null ? this.#head : left.next;
    if (first !== right) {
      const scanned = new Set<Item>(); // blocks passed so far (all lie right of originLeft)
      const conflicting = new Set<Item>(); // scanned blocks that may still precede `item`
      for (let o = first; o !== null && o !== right; o = o.next) {
        scanned.add(o);
        conflicting.add(o);
        if (idEquals(op.originLeft, o.originLeft)) {
          // Same left origin: order by client id; equal right origins also settle it.
          if (o.id.client < op.id.client) {
            left = o;
            conflicting.clear();
          } else if (idEquals(op.originRight, o.originRight)) {
            break;
          }
        } else if (o.originLeft !== null) {
          const origin = this.#store.find(o.originLeft);
          if (origin !== undefined && scanned.has(origin)) {
            // `o` hangs off a block inside the conflict zone. If that block can no longer
            // precede `item` (it was passed over), `o` belongs to a subtree that ends up
            // left of `item`, so `item` goes after it.
            if (!conflicting.has(origin)) {
              left = o;
              conflicting.clear();
            }
          } else {
            break;
          }
        } else {
          break;
        }
      }
    }

    this.#link(item, left);
  }

  /** Tombstone ids (client, clock) .. +length. Precondition: all of them are integrated. */
  #deleteRange(client: number, clock: number, length: number): void {
    this.#marker = null;
    const items = this.#store.items(client);
    let index = findItemIndex(items, clock);
    if (index < 0) throw new Error("internal error: delete range below state is not integrated");

    const first = itemAt(items, index);
    if (first.id.clock < clock) {
      this.#split(first, clock - first.id.clock);
      index += 1;
    }

    const end = clock + length;
    const touched: Item[] = [];
    let cursor = clock;
    while (cursor < end) {
      const item = itemAt(items, index);
      if (item.id.clock + item.length > end) this.#split(item, end - item.id.clock);
      if (!item.deleted) {
        this.#visibleLength -= item.length;
        item.markDeleted();
        touched.push(item);
      }
      cursor = item.id.clock + item.length;
      index += 1;
    }
    this.#compact(touched);
  }

  /** Block that ENDS exactly at `id`, splitting if `id` is inside a block. */
  #cleanEnd(id: ID): Item {
    const item = this.#requireItem(id);
    const offset = id.clock - item.id.clock + 1;
    if (offset < item.length) this.#split(item, offset);
    return item;
  }

  /** Block that STARTS exactly at `id`, splitting if `id` is inside a block. */
  #cleanStart(id: ID): Item {
    const item = this.#requireItem(id);
    const offset = id.clock - item.id.clock;
    return offset > 0 ? this.#split(item, offset) : item;
  }

  #requireItem(id: ID): Item {
    const item = this.#store.find(id);
    if (item === undefined) throw new Error(`internal error: ${idToString(id)} is not integrated`);
    return item;
  }

  // ---------------------------------------------------------------------------------------
  // Block surgery
  // ---------------------------------------------------------------------------------------

  /** Splice `item` directly after `left` (or at the head) and register it. */
  #link(item: Item, left: Item | null): void {
    this.#marker = null;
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

  /** Live block holding visible character `index`, and the offset inside it. */
  #charAt(index: number): { item: Item; offset: number } {
    let remaining = index;
    for (let item = this.#head; item !== null; item = item.next) {
      if (item.deleted) continue;
      if (remaining < item.length) return { item, offset: remaining };
      remaining -= item.length;
    }
    throw new RangeError(`position ${index} is out of range`);
  }

  /**
   * Boundary before visible character `index`, splitting a block if it falls inside one:
   * `before` ends at visible char index-1 (null at the document start), `after` is the block right
   * behind it in list order (tombstones included) and `beforeStart` is where `before` begins.
   * Walks from the position cache when that is nearer than the head, so an edit costs
   * O(distance from the previous one). Refuses to cut a surrogate pair.
   */
  #boundary(index: number): { before: Item | null; after: Item | null; beforeStart: number } {
    if (index === 0) return { before: null, after: this.#head, beforeStart: 0 };

    let { item, start } = this.#startingPoint(index);
    let remaining = index - start;
    for (; item !== null; item = item.next) {
      if (item.deleted) continue;
      if (remaining > item.length) {
        remaining -= item.length;
        start += item.length;
        continue;
      }
      if (isHighSurrogate(item.content.charCodeAt(remaining - 1))) {
        throw new RangeError(`position ${index} lies inside a surrogate pair`);
      }
      if (remaining < item.length) this.#split(item, remaining);
      this.#marker = { item, start };
      return { before: item, after: item.next, beforeStart: start };
    }
    throw new RangeError(`position ${index} is out of range`);
  }

  /** A live block starting before `index` from which to scan forward: the cache or the head. */
  #startingPoint(index: number): { item: Item | null; start: number } {
    const marker = this.#marker;
    if (marker !== null) {
      if (marker.start < index) return marker;
      if (marker.start - index < index) {
        // The target lies a short way BEFORE the cached block: walk backwards to it.
        let start = marker.start;
        for (let item = marker.item.prev; item !== null; item = item.prev) {
          if (item.deleted) continue;
          start -= item.length;
          if (start < index) return { item, start };
        }
      }
    }
    return { item: this.#head, start: 0 };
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
    const marker = this.#marker;
    let markerStart = -1;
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
      if (item === marker?.item) markerStart = visible;
      if (!item.deleted) visible += item.length;
      previous = item;
    }
    if (visible !== this.#visibleLength) {
      fail(`visible length ${this.#visibleLength} != actual ${visible}`);
    }

    if (marker !== null) {
      if (marker.item.deleted) fail("position cache points at a tombstone");
      if (markerStart !== marker.start) fail("position cache is stale");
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

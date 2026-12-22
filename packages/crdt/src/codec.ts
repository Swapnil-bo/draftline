import { DecodeError, Decoder, Encoder } from "./bytes.js";
import { MAX_CLIENT_ID, createID } from "./id.js";
import type { ID } from "./id.js";
import { insertLength } from "./ops.js";
import type { DeleteRange, InsertOp, Operation } from "./ops.js";
import type { StateVector } from "./state-vector.js";

/*
 * Wire format of an UPDATE (all integers are unsigned LEB128 varints):
 *
 *   update    := groupCount, group*, deleteSet
 *   group     := client, firstClock, structCount, struct*      (structs have consecutive clocks)
 *   struct    := info:u8, [originLeft], [originRight], payload
 *   deleteSet := clientCount, (client, rangeCount, (gapFromPreviousEnd, length)*)*
 *
 *   info 0x01  originLeft explicit -> (client, clock)
 *   info 0x02  originLeft implicit -> (this client, clock - 1)     [typed runs cost 0 bytes]
 *   info 0x04  originRight present -> (client, clock)
 *   info 0x08  tombstone           -> payload is `length`, no text
 *   otherwise the payload is a length-prefixed UTF-8 string
 *   neither 0x01 nor 0x02          -> originLeft = null
 */
const INFO_ORIGIN_LEFT = 0x01;
const INFO_ORIGIN_LEFT_PREV = 0x02;
const INFO_ORIGIN_RIGHT = 0x04;
const INFO_TOMBSTONE = 0x08;
const INFO_KNOWN = 0x0f;

export interface DecodedUpdate {
  readonly inserts: InsertOp[];
  readonly deletes: DeleteRange[];
}

export function readClient(dec: Decoder): number {
  const client = dec.readVarUint();
  if (client > MAX_CLIENT_ID) throw new DecodeError(`client id ${client} out of range`);
  return client;
}

export function readID(dec: Decoder): ID {
  const client = readClient(dec);
  return createID(client, dec.readVarUint());
}

export function writeID(enc: Encoder, id: ID): void {
  enc.writeVarUint(id.client);
  enc.writeVarUint(id.clock);
}

/** Write one struct. `content === null` writes a content-less tombstone of `length` characters. */
export function writeStruct(
  enc: Encoder,
  client: number,
  clock: number,
  originLeft: ID | null,
  originRight: ID | null,
  content: string | null,
  length: number,
): void {
  const chained =
    originLeft !== null && originLeft.client === client && originLeft.clock === clock - 1;
  let info = 0;
  if (originLeft !== null) info |= chained ? INFO_ORIGIN_LEFT_PREV : INFO_ORIGIN_LEFT;
  if (originRight !== null) info |= INFO_ORIGIN_RIGHT;
  if (content === null) info |= INFO_TOMBSTONE;
  enc.writeUint8(info);
  if (originLeft !== null && !chained) writeID(enc, originLeft);
  if (originRight !== null) writeID(enc, originRight);
  if (content === null) enc.writeVarUint(length);
  else enc.writeString(content);
}

/** Sort, merge and write delete ranges, grouped by client with delta-encoded clocks. */
export function writeDeleteSet(enc: Encoder, ranges: readonly DeleteRange[]): void {
  const byClient = new Map<number, DeleteRange[]>();
  for (const range of ranges) {
    if (range.length <= 0) continue;
    const list = byClient.get(range.client);
    if (list === undefined) byClient.set(range.client, [range]);
    else list.push(range);
  }
  const clients = [...byClient.keys()].sort((a, b) => a - b);
  enc.writeVarUint(clients.length);
  for (const client of clients) {
    const sorted = [...(byClient.get(client) ?? [])].sort((a, b) => a.clock - b.clock);
    const merged: { clock: number; end: number }[] = [];
    for (const range of sorted) {
      const last = merged[merged.length - 1];
      const end = range.clock + range.length;
      if (last !== undefined && range.clock <= last.end) last.end = Math.max(last.end, end);
      else merged.push({ clock: range.clock, end });
    }
    enc.writeVarUint(client);
    enc.writeVarUint(merged.length);
    let previousEnd = 0;
    for (const m of merged) {
      enc.writeVarUint(m.clock - previousEnd);
      enc.writeVarUint(m.end - m.clock);
      previousEnd = m.end;
    }
  }
}

/** Encode a batch of operations (e.g. fresh local edits) as one update. */
export function encodeOperations(ops: readonly Operation[]): Uint8Array {
  const inserts: InsertOp[] = [];
  const ranges: DeleteRange[] = [];
  for (const op of ops) {
    if (op.type === "insert") {
      if (insertLength(op) > 0) inserts.push(op);
    } else {
      for (const range of op.ranges) ranges.push(range);
    }
  }
  inserts.sort((a, b) => a.id.client - b.id.client || a.id.clock - b.id.clock);

  // Group runs of consecutive clocks of one client, so clocks need not be stored per struct.
  const groups: InsertOp[][] = [];
  let current: InsertOp[] | null = null;
  let expectedClient = -1;
  let expectedClock = -1;
  for (const op of inserts) {
    if (current === null || op.id.client !== expectedClient || op.id.clock !== expectedClock) {
      current = [];
      groups.push(current);
    }
    current.push(op);
    expectedClient = op.id.client;
    expectedClock = op.id.clock + insertLength(op);
  }

  const enc = new Encoder();
  enc.writeVarUint(groups.length);
  for (const group of groups) {
    const first = group[0];
    if (first === undefined) continue;
    enc.writeVarUint(first.id.client);
    enc.writeVarUint(first.id.clock);
    enc.writeVarUint(group.length);
    for (const op of group) {
      writeStruct(
        enc,
        op.id.client,
        op.id.clock,
        op.originLeft,
        op.originRight,
        op.tombstone === undefined ? op.content : null,
        insertLength(op),
      );
    }
  }
  writeDeleteSet(enc, ranges);
  return enc.finish();
}

/** Parse an update into operations. Throws DecodeError on any malformed input. */
export function decodeUpdate(bytes: Uint8Array): DecodedUpdate {
  const dec = new Decoder(bytes);
  const inserts: InsertOp[] = [];

  const groupCount = dec.readCount(3);
  for (let g = 0; g < groupCount; g++) {
    const client = readClient(dec);
    let clock = dec.readVarUint();
    const structCount = dec.readCount(2);
    for (let s = 0; s < structCount; s++) {
      const info = dec.readUint8();
      if ((info & ~INFO_KNOWN) !== 0 || (info & 0x03) === 0x03) {
        throw new DecodeError(`invalid struct info byte 0x${info.toString(16)}`);
      }
      let originLeft: ID | null = null;
      if ((info & INFO_ORIGIN_LEFT) !== 0) originLeft = readID(dec);
      else if ((info & INFO_ORIGIN_LEFT_PREV) !== 0) {
        if (clock === 0) throw new DecodeError("implicit originLeft at clock 0");
        originLeft = createID(client, clock - 1);
      }
      const originRight = (info & INFO_ORIGIN_RIGHT) !== 0 ? readID(dec) : null;
      const id = createID(client, clock);
      const base = { type: "insert" as const, id, originLeft, originRight };

      let length: number;
      if ((info & INFO_TOMBSTONE) !== 0) {
        length = dec.readVarUint();
        if (length === 0) throw new DecodeError("empty tombstone");
        inserts.push({ ...base, content: "", tombstone: length });
      } else {
        const content = dec.readString();
        length = content.length;
        if (length === 0) throw new DecodeError("empty insert");
        inserts.push({ ...base, content });
      }
      clock += length;
      if (!Number.isSafeInteger(clock)) throw new DecodeError("clock overflow");
    }
  }

  const deletes: DeleteRange[] = [];
  const clientCount = dec.readCount(3);
  for (let c = 0; c < clientCount; c++) {
    const client = readClient(dec);
    const rangeCount = dec.readCount(2);
    let previousEnd = 0;
    for (let r = 0; r < rangeCount; r++) {
      const clock = previousEnd + dec.readVarUint();
      const length = dec.readVarUint();
      if (length === 0) throw new DecodeError("empty delete range");
      previousEnd = clock + length;
      if (!Number.isSafeInteger(previousEnd)) throw new DecodeError("clock overflow");
      deletes.push({ client, clock, length });
    }
  }
  dec.expectEnd();
  return { inserts, deletes };
}

/** State vector wire format: count, then (client, clock) pairs sorted by client. */
export function encodeStateVector(state: ReadonlyMap<number, number>): Uint8Array {
  const clients = [...state.keys()].sort((a, b) => a - b);
  const enc = new Encoder();
  enc.writeVarUint(clients.length);
  for (const client of clients) {
    enc.writeVarUint(client);
    enc.writeVarUint(state.get(client) ?? 0);
  }
  return enc.finish();
}

export function decodeStateVector(bytes: Uint8Array): StateVector {
  const dec = new Decoder(bytes);
  const state: StateVector = new Map();
  const count = dec.readCount(2);
  for (let i = 0; i < count; i++) {
    const client = readClient(dec);
    const clock = dec.readVarUint();
    if (state.has(client)) throw new DecodeError(`duplicate client ${client} in state vector`);
    state.set(client, clock);
  }
  dec.expectEnd();
  return state;
}

/*
 * Wire format of a SNAPSHOT (the integrated state in document order, so loading needs no
 * conflict resolution):
 *
 *   snapshot := "DLS", version:u8, blockCount, block*
 *   block    := flags:u8, client, clock, [originLeft], [originRight], payload
 *
 *   flags 0x01  originLeft explicit -> (client, clock)
 *   flags 0x02  originLeft = last character of the PREVIOUS block in document order
 *   flags 0x04  originRight present -> (client, clock)
 *   flags 0x08  deleted             -> payload is `length`, otherwise a UTF-8 string
 */
export const SNAPSHOT_MAGIC = [0x44, 0x4c, 0x53] as const; // "DLS"
export const SNAPSHOT_VERSION = 1;
export const SNAP_ORIGIN_LEFT = 0x01;
export const SNAP_ORIGIN_LEFT_PREV = 0x02;
export const SNAP_ORIGIN_RIGHT = 0x04;
export const SNAP_DELETED = 0x08;
export const SNAP_KNOWN = 0x0f;

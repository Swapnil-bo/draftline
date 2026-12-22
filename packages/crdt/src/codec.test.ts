import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { decodeStateVector, decodeUpdate, encodeOperations, encodeStateVector } from "./codec.js";
import { DecodeError, RgaDocument } from "./index.js";
import type { DeleteRange, InsertOp, Operation } from "./index.js";

const insert = (client: number, clock: number, content: string): InsertOp => ({
  type: "insert",
  id: { client, clock },
  originLeft: null,
  originRight: null,
  content,
});

describe("update wire format", () => {
  it("pins the exact bytes of a minimal update (persisted data depends on this)", () => {
    expect(encodeOperations([insert(1, 0, "a")])).toEqual(
      //          groups client clock structs info len  'a'  deleteSet
      Uint8Array.of(1, 1, 0, 1, 0, 1, 97, 0),
    );
    expect(encodeOperations([])).toEqual(Uint8Array.of(0, 0));
  });

  it("round-trips real local edits: emoji, explicit origins, chained origins and deletes", () => {
    const doc = new RgaDocument(5);
    const ops: Operation[] = [
      doc.localInsert(0, "héllo 😀"),
      doc.localInsert(2, "XY"),
      doc.localInsert(doc.length, "!"),
      doc.localDelete(1, 3),
    ];
    const { inserts, deletes } = decodeUpdate(encodeOperations(ops));
    const expected = ops.filter((op): op is InsertOp => op.type === "insert");
    expect(inserts).toEqual([...expected].sort((a, b) => a.id.clock - b.id.clock));
    expect(deletes.reduce((sum, r) => sum + r.length, 0)).toBe(3);
  });

  it("stores a chained originLeft in zero bytes", () => {
    const first = insert(9, 0, "a");
    const chained: InsertOp = { ...insert(9, 1, "b"), originLeft: { client: 9, clock: 0 } };
    const one = encodeOperations([first]).length;
    const two = encodeOperations([first, chained]).length;
    expect(two - one).toBe(3); // info byte + string length + "b"
  });

  it("keeps non-consecutive clocks and several clients apart", () => {
    const ops = [insert(2, 10, "cc"), insert(1, 0, "a"), insert(2, 0, "bb")];
    const { inserts } = decodeUpdate(encodeOperations(ops));
    expect(inserts.map((op) => `${op.id.client}:${op.id.clock}:${op.content}`)).toEqual([
      "1:0:a",
      "2:0:bb",
      "2:10:cc",
    ]);
  });

  it("sends a tombstone as a length with no text", () => {
    const tombstone: InsertOp = { ...insert(3, 4, ""), tombstone: 5000 };
    const bytes = encodeOperations([tombstone]);
    expect(bytes.length).toBeLessThan(12);
    expect(decodeUpdate(bytes).inserts).toEqual([tombstone]);
  });

  it("sorts and merges overlapping delete ranges", () => {
    const del = (...ranges: DeleteRange[]): Operation => ({ type: "delete", ranges });
    const bytes = encodeOperations([
      del({ client: 3, clock: 10, length: 5 }, { client: 3, clock: 12, length: 6 }),
      del({ client: 1, clock: 0, length: 2 }, { client: 3, clock: 30, length: 1 }),
      del({ client: 3, clock: 18, length: 2 }, { client: 7, clock: 0, length: 0 }),
    ]);
    expect(decodeUpdate(bytes).deletes).toEqual([
      { client: 1, clock: 0, length: 2 },
      { client: 3, clock: 10, length: 10 },
      { client: 3, clock: 30, length: 1 },
    ]);
  });

  it("writes originLeft explicitly when it belongs to another client, even at clock - 1", () => {
    const foreign: InsertOp = { ...insert(2, 5, "z"), originLeft: { client: 7, clock: 4 } };
    expect(decodeUpdate(encodeOperations([foreign])).inserts).toEqual([foreign]);
  });

  it("rejects unknown flag bits and contradictory originLeft flags", () => {
    const withInfo = (info: number) => Uint8Array.of(1, 1, 1, 1, info, 1, 97, 0);
    expect(decodeUpdate(withInfo(0)).inserts).toHaveLength(1);
    expect(() => decodeUpdate(withInfo(0x10))).toThrow(/info byte/);
    expect(() => decodeUpdate(withInfo(0x80))).toThrow(/info byte/);
    expect(() => decodeUpdate(withInfo(0x03))).toThrow(/info byte/);
  });

  it("rejects trailing bytes after a complete update", () => {
    const bytes = encodeOperations([insert(1, 0, "a")]);
    expect(() => decodeUpdate(Uint8Array.from([...bytes, 0]))).toThrow(/trailing/);
  });
});

describe("state vector wire format", () => {
  it("round-trips and is deterministic regardless of insertion order", () => {
    const bytes = encodeStateVector(
      new Map([
        [9, 4],
        [2, 100],
        [5, 0],
      ]),
    );
    expect([...decodeStateVector(bytes)]).toEqual([
      [2, 100],
      [5, 0],
      [9, 4],
    ]);
    const reordered = new Map([
      [5, 0],
      [2, 100],
      [9, 4],
    ]);
    expect(encodeStateVector(reordered)).toEqual(bytes);
  });

  it("rejects a duplicate client, trailing bytes and truncation", () => {
    expect(() => decodeStateVector(Uint8Array.of(2, 1, 5, 1, 6))).toThrow(/duplicate/);
    expect(() => decodeStateVector(Uint8Array.of(0, 0))).toThrow(DecodeError);
    expect(() => decodeStateVector(Uint8Array.of(1, 1))).toThrow(DecodeError);
  });
});

describe("decoder robustness", () => {
  const valid = (() => {
    const doc = new RgaDocument(1);
    return encodeOperations([doc.localInsert(0, "robust 😀 text"), doc.localDelete(2, 3)]);
  })();

  const onlyDecodeErrors = (run: () => unknown): void => {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(DecodeError);
    }
  };

  it("rejects a valid update cut at every possible point", () => {
    for (let cut = 0; cut < valid.length; cut++) {
      expect(() => decodeUpdate(valid.slice(0, cut))).toThrow(DecodeError);
    }
  });

  it("throws nothing but DecodeError on arbitrary bytes (property)", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64, size: "max" }), (bytes) => {
        onlyDecodeErrors(() => decodeUpdate(bytes));
        onlyDecodeErrors(() => decodeStateVector(bytes));
      }),
      { numRuns: 3000, seed: 20261218 },
    );
  });

  it("throws nothing but DecodeError on corrupted valid updates (property)", async () => {
    const corruption = fc.array(fc.tuple(fc.nat(valid.length - 1), fc.nat(255)), {
      minLength: 1,
      maxLength: 4,
    });
    await fc.assert(
      fc.property(corruption, (edits) => {
        const mutated = valid.slice();
        for (const [at, value] of edits) mutated[at] = value;
        onlyDecodeErrors(() => decodeUpdate(mutated));
      }),
      { numRuns: 3000, seed: 20261218 },
    );
  });
});

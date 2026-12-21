import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RgaDocument } from "./index.js";

/** Compact block view: id, text, length, deleted. */
function shape(doc: RgaDocument) {
  return doc.blocks().map((b) => ({
    id: `${b.id.client}:${b.id.clock}`,
    text: b.content,
    length: b.length,
    deleted: b.deleted,
  }));
}

describe("localInsert", () => {
  it("matches a plain string for simple inserts and deletes", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "hello");
    doc.localInsert(5, " world");
    doc.localInsert(5, ",");
    doc.localDelete(0, 1);
    expect(doc.getText()).toBe("ello, world");
    expect(doc.length).toBe(11);
    doc.validate();
  });

  it("coalesces char-by-char typing into ONE block with chained ops", () => {
    const doc = new RgaDocument(1);
    const ops = [..."hello"].map((ch, i) => doc.localInsert(i, ch));

    expect(shape(doc)).toEqual([{ id: "1:0", text: "hello", length: 5, deleted: false }]);
    ops.forEach((op, i) => {
      expect(op.id).toEqual({ client: 1, clock: i });
      expect(op.originLeft).toEqual(i === 0 ? null : { client: 1, clock: i - 1 });
      expect(op.originRight).toBeNull();
    });
    doc.validate();
  });

  it("does not coalesce text that is not a continuation of the block", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "ab");
    doc.localInsert(0, "X"); // before "ab": different originLeft
    expect(shape(doc).map((b) => b.id)).toEqual(["1:2", "1:0"]);
    doc.validate();
  });

  it("splits a block on a mid-block insert and keeps exact (client, clock) coordinates", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "hello");
    const op = doc.localInsert(2, "XY");

    expect(op.id).toEqual({ client: 1, clock: 5 });
    expect(op.originLeft).toEqual({ client: 1, clock: 1 });
    expect(op.originRight).toEqual({ client: 1, clock: 2 });
    expect(doc.getText()).toBe("heXYllo");
    expect(shape(doc)).toEqual([
      { id: "1:0", text: "he", length: 2, deleted: false },
      { id: "1:5", text: "XY", length: 2, deleted: false },
      { id: "1:2", text: "llo", length: 3, deleted: false },
    ]);
    doc.validate();
  });

  it("keeps originRight on BOTH halves when a block that has one is split", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "ab");
    doc.localInsert(0, "XYZ"); // block 1:2 with originRight = the "a" at 1:0
    doc.localInsert(1, "-"); // splits XYZ into X | YZ

    expect(doc.getText()).toBe("X-YZab");
    const [x, dash, yz] = doc.blocks();
    expect(x?.originRight).toEqual({ client: 1, clock: 0 });
    expect(yz?.originRight).toEqual({ client: 1, clock: 0 });
    expect(yz?.originLeft).toEqual({ client: 1, clock: 2 });
    expect(dash?.originLeft).toEqual({ client: 1, clock: 2 });
    expect(dash?.originRight).toEqual({ client: 1, clock: 3 });
    doc.validate();
  });

  it("records the document edges as null origins", () => {
    const doc = new RgaDocument(1);
    const first = doc.localInsert(0, "mid");
    expect(first.originLeft).toBeNull();
    expect(first.originRight).toBeNull();

    const atStart = doc.localInsert(0, "<");
    expect(atStart.originLeft).toBeNull();
    expect(atStart.originRight).toEqual({ client: 1, clock: 0 });

    const atEnd = doc.localInsert(doc.length, ">");
    expect(atEnd.originLeft).toEqual({ client: 1, clock: 2 });
    expect(atEnd.originRight).toBeNull();
    expect(doc.getText()).toBe("<mid>");
    doc.validate();
  });

  it("uses a tombstone as originRight when inserting in front of one", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "abc");
    doc.localDelete(2, 1); // "ab" + tombstone "c"
    const op = doc.localInsert(2, "Z"); // directly after "b", before the tombstone
    expect(op.originLeft).toEqual({ client: 1, clock: 1 });
    expect(op.originRight).toEqual({ client: 1, clock: 2 });
    expect(doc.getText()).toBe("abZ");
    doc.validate();
  });

  it("keeps clocks counting characters ever inserted, across deletes", () => {
    const doc = new RgaDocument(7);
    doc.localInsert(0, "abc");
    doc.localDelete(0, 3);
    const op = doc.localInsert(0, "de");
    expect(op.id).toEqual({ client: 7, clock: 3 });
    expect(doc.stateVector().get(7)).toBe(5);
  });

  it("rejects empty text, bad indexes, lone surrogates and positions inside a pair", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "a😀b");
    expect(() => doc.localInsert(1, "")).toThrow(RangeError);
    expect(() => doc.localInsert(10, "x")).toThrow(RangeError);
    expect(() => doc.localInsert(-1, "x")).toThrow(RangeError);
    expect(() => doc.localInsert(1.5, "x")).toThrow(RangeError);
    expect(() => doc.localInsert(0, "\ud83d")).toThrow(RangeError);
    expect(() => doc.localInsert(2, "x")).toThrow(RangeError); // between the halves of 😀
    expect(doc.getText()).toBe("a😀b");
    doc.validate();
  });
});

describe("localDelete", () => {
  it("splits a block on a sub-range delete, reports the exact id range and releases the text", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "hello");
    const op = doc.localDelete(1, 3);

    expect(op.ranges).toEqual([{ client: 1, clock: 1, length: 3 }]);
    expect(doc.getText()).toBe("ho");
    expect(shape(doc)).toEqual([
      { id: "1:0", text: "h", length: 1, deleted: false },
      { id: "1:1", text: "", length: 3, deleted: true },
      { id: "1:4", text: "o", length: 1, deleted: false },
    ]);
    doc.validate();
  });

  it("deletes across several blocks and lists ranges in document order", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "abc");
    doc.localInsert(1, "XY"); // aXYbc  -> blocks a | XY | bc
    const op = doc.localDelete(0, 5);
    expect(op.ranges).toEqual([
      { client: 1, clock: 0, length: 1 },
      { client: 1, clock: 3, length: 2 },
      { client: 1, clock: 1, length: 2 },
    ]);
    expect(doc.getText()).toBe("");
    doc.validate();
  });

  it("merges contiguous ids into one range and skips text that is already deleted", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "abcdef");
    doc.localDelete(2, 2); // "cd"
    const op = doc.localDelete(0, 4); // visible "abef"
    expect(op.ranges).toEqual([
      { client: 1, clock: 0, length: 2 },
      { client: 1, clock: 4, length: 2 },
    ]);
    expect(doc.getText()).toBe("");
    doc.validate();
  });

  it("re-fuses adjacent tombstones, e.g. after backspacing a typed run", () => {
    const doc = new RgaDocument(1);
    for (const [i, ch] of [..."abc"].entries()) doc.localInsert(i, ch);
    doc.localDelete(2, 1);
    doc.localDelete(1, 1);
    expect(doc.getText()).toBe("a");
    expect(shape(doc)).toEqual([
      { id: "1:0", text: "a", length: 1, deleted: false },
      { id: "1:1", text: "", length: 2, deleted: true },
    ]);
    doc.validate();
  });

  it("returns an empty op for length 0 and rejects out-of-range arguments", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "ab");
    expect(doc.localDelete(1, 0)).toEqual({ type: "delete", ranges: [] });
    expect(() => doc.localDelete(1, 5)).toThrow(RangeError);
    expect(() => doc.localDelete(3, 0)).toThrow(RangeError);
    expect(() => doc.localDelete(-1, 1)).toThrow(RangeError);
    expect(() => doc.localDelete(0, 0.5)).toThrow(RangeError);
    expect(doc.getText()).toBe("ab");
  });

  it("never cuts a surrogate pair in half, but deletes a whole pair", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "a😀b");
    expect(() => doc.localDelete(1, 1)).toThrow(RangeError);
    expect(() => doc.localDelete(2, 1)).toThrow(RangeError);
    expect(doc.localDelete(1, 2).ranges).toEqual([{ client: 1, clock: 1, length: 2 }]);
    expect(doc.getText()).toBe("ab");
    doc.validate();
  });
});

describe("model check", () => {
  const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
  /** Move an index forward if it would fall between the halves of a surrogate pair. */
  const snap = (text: string, index: number): number =>
    index > 0 && isHigh(text.charCodeAt(index - 1)) ? index + 1 : index;

  it("always equals a plain string under random inserts and deletes (property)", async () => {
    const step = fc.record({
      kind: fc.constantFrom("insert" as const, "insert" as const, "delete" as const),
      a: fc.nat(1000),
      b: fc.nat(1000),
      text: fc.constantFrom("a", "bc", "😀", "xyz", "😀😀", "\n"),
    });

    await fc.assert(
      fc.property(fc.array(step, { maxLength: 100, size: "max" }), (steps) => {
        const doc = new RgaDocument(1);
        let model = "";
        for (const s of steps) {
          if (s.kind === "insert") {
            const index = snap(model, s.a % (model.length + 1));
            doc.localInsert(index, s.text);
            model = model.slice(0, index) + s.text + model.slice(index);
          } else if (model.length > 0) {
            const start = snap(model, s.a % model.length);
            const end = snap(model, Math.min(model.length, start + 1 + (s.b % 6)));
            if (end > start) {
              doc.localDelete(start, end - start);
              model = model.slice(0, start) + model.slice(end);
            }
          }
          expect(doc.getText()).toBe(model);
          expect(doc.length).toBe(model.length);
        }
        doc.validate();
      }),
      { numRuns: 400, seed: 20261218 },
    );
  });
});

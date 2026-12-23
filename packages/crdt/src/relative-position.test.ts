import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RgaDocument } from "./index.js";
import type { RelativePosition } from "./index.js";

const FUZZ_RUNS = Number(process.env["FUZZ_RUNS"] ?? 500);
const FUZZ_SEED = Number(process.env["FUZZ_SEED"] ?? 20261218);
const insidePair = (text: string, index: number): boolean => {
  const code = text.charCodeAt(index - 1);
  return index > 0 && index < text.length && code >= 0xd800 && code <= 0xdbff;
};

function sync(from: RgaDocument, to: RgaDocument): void {
  to.applyUpdate(from.encodeStateAsUpdate(to.encodeStateVector()));
}

const documentWith = (text: string, client = 1): RgaDocument => {
  const doc = new RgaDocument(client);
  doc.localInsert(0, text);
  return doc;
};

describe("relative positions", () => {
  it("round-trips every index and association on a document with tombstones", () => {
    const doc = documentWith("hello world");
    doc.localDelete(2, 3);
    for (let i = 0; i <= doc.length; i++) {
      for (const assoc of [-1, 1] as const) {
        expect(doc.resolveRelativePosition(doc.createRelativePosition(i, assoc))).toBe(i);
      }
    }
  });

  it("anchors to the exact character id on the chosen side", () => {
    const doc = documentWith("abc");
    expect(doc.createRelativePosition(1, 1)).toEqual({
      itemId: { client: 1, clock: 1 },
      assoc: 1,
    });
    expect(doc.createRelativePosition(1, -1)).toEqual({
      itemId: { client: 1, clock: 0 },
      assoc: -1,
    });
  });

  it("uses null anchors for the document edges, which keep meaning start and end", () => {
    const doc = documentWith("abc");
    const start = doc.createRelativePosition(0, -1);
    const end = doc.createRelativePosition(3, 1);
    expect(start.itemId).toBeNull();
    expect(end.itemId).toBeNull();
    doc.localInsert(0, ">>");
    doc.localInsert(doc.length, "<<");
    expect(doc.resolveRelativePosition(start)).toBe(0);
    expect(doc.resolveRelativePosition(end)).toBe(doc.length);
  });

  it("moves with inserts before it and ignores inserts after it", () => {
    const doc = documentWith("hello world");
    const anchor = doc.createRelativePosition(6, 1); // before "w"
    doc.localInsert(0, ">>> ");
    expect(doc.resolveRelativePosition(anchor)).toBe(10);
    doc.localInsert(doc.length, "!!!");
    expect(doc.resolveRelativePosition(anchor)).toBe(10);
  });

  it("assoc decides which side of an insert AT the position the anchor stays on", () => {
    const doc = documentWith("ab");
    const right = doc.createRelativePosition(1, 1); // sticks to "b"
    const left = doc.createRelativePosition(1, -1); // sticks to "a"
    doc.localInsert(1, "XYZ"); // aXYZb
    expect(doc.resolveRelativePosition(right)).toBe(4);
    expect(doc.resolveRelativePosition(left)).toBe(1);
  });

  it("collapses to where the text used to be when the anchored character is deleted", () => {
    const doc = documentWith("0123456789");
    const right = doc.createRelativePosition(5, 1);
    const left = doc.createRelativePosition(5, -1);
    doc.localDelete(3, 4); // removes "3456", which holds both anchored characters
    expect(doc.getText()).toBe("012789");
    expect(doc.resolveRelativePosition(right)).toBe(3);
    expect(doc.resolveRelativePosition(left)).toBe(3);
    doc.localDelete(0, doc.length);
    expect(doc.resolveRelativePosition(right)).toBe(0);
  });

  it("survives concurrent remote edits and resolves identically on both replicas", () => {
    const a = documentWith("shared text here");
    const b = new RgaDocument(2);
    sync(a, b);
    const anchor = a.createRelativePosition(7, 1); // before "text"

    a.localInsert(0, "A:");
    b.localInsert(7, "[b]");
    b.localDelete(0, 3);
    sync(a, b);
    sync(b, a);

    expect(a.getText()).toBe(b.getText());
    const resolved = a.resolveRelativePosition(anchor);
    expect(b.resolveRelativePosition(anchor)).toBe(resolved);
    expect(a.getText().slice(resolved, resolved + 4)).toBe("text");
  });

  it("survives a snapshot round trip and a sync of deleted text", () => {
    const a = documentWith("keep DELETE keep");
    const anchor = a.createRelativePosition(8, 1);
    a.localDelete(5, 7);

    const loaded = RgaDocument.loadFromSnapshot(a.encodeSnapshot(), 1);
    expect(loaded.resolveRelativePosition(anchor)).toBe(5);

    const fresh = new RgaDocument(3); // receives the anchored character only as a tombstone
    sync(a, fresh);
    expect(fresh.resolveRelativePosition(anchor)).toBe(5);
  });

  it("refuses bad input, surrogate pair interiors and anchors it has not received", () => {
    const doc = documentWith("a😀b");
    expect(() => doc.createRelativePosition(2, 1)).toThrow(/surrogate/);
    expect(() => doc.createRelativePosition(9, 1)).toThrow(RangeError);
    expect(() => doc.createRelativePosition(1, 0 as unknown as 1)).toThrow(RangeError);
    const unknown: RelativePosition = { itemId: { client: 42, clock: 0 }, assoc: 1 };
    expect(() => doc.resolveRelativePosition(unknown)).toThrow(/not integrated/);
  });

  it(`${FUZZ_RUNS} scenarios: every replica resolves every anchor to the same place`, async () => {
    const step = fc.record({
      replica: fc.nat(2),
      del: fc.boolean(),
      a: fc.nat(1000),
      b: fc.nat(1000),
      assoc: fc.constantFrom(-1 as const, 1 as const),
      text: fc.constantFrom("a", "bc", "😀", "hello ", "\n"),
    });
    await fc.assert(
      fc.property(fc.array(step, { minLength: 5, maxLength: 60, size: "max" }), (steps) => {
        const docs = [new RgaDocument(1), new RgaDocument(2), new RgaDocument(3)];
        const anchors: RelativePosition[] = [];

        for (const s of steps) {
          const doc = docs[s.replica];
          if (doc === undefined) continue;
          const text = doc.getText();
          let index = s.a % (text.length + 1);
          if (insidePair(text, index)) index++;

          anchors.push(doc.createRelativePosition(index, s.assoc));
          expect(doc.resolveRelativePosition(anchors[anchors.length - 1]!)).toBe(index);

          if (!s.del) doc.localInsert(index, s.text);
          else if (index < text.length) {
            let end = Math.min(text.length, index + 1 + (s.b % 5));
            if (insidePair(text, end)) end++;
            doc.localDelete(index, end - index);
          }
          const other = docs[(s.replica + 1) % docs.length];
          if (other !== undefined && s.b % 4 === 0) sync(doc, other);
        }

        for (let round = 0; round < 2; round++) {
          for (const from of docs) for (const to of docs) if (from !== to) sync(from, to);
        }
        for (const anchor of anchors) {
          const places = docs.map((doc) => doc.resolveRelativePosition(anchor));
          expect(new Set(places).size).toBe(1);
          expect(places[0]).toBeGreaterThanOrEqual(0);
          expect(places[0]).toBeLessThanOrEqual(docs[0]?.length ?? 0);
        }
      }),
      { numRuns: FUZZ_RUNS, seed: FUZZ_SEED },
    );
  }, 3_600_000);
});

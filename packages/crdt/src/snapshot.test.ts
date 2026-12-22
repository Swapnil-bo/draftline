import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DecodeError, RgaDocument } from "./index.js";

/** A document with splits, tombstones, emoji and text from two clients. */
function messyDocument(): RgaDocument {
  const a = new RgaDocument(1);
  const b = new RgaDocument(2);
  a.localInsert(0, "The quick brown fox 😀");
  b.applyUpdate(a.encodeStateAsUpdate());
  a.localDelete(4, 6);
  b.localInsert(10, "[b]");
  b.localDelete(0, 2);
  a.applyUpdate(b.encodeStateAsUpdate(a.encodeStateVector()));
  return a;
}

const load =
  (bytes: Uint8Array, clientId = 9) =>
  () =>
    RgaDocument.loadFromSnapshot(bytes, clientId);

describe("snapshots", () => {
  it("pins the exact bytes of a minimal snapshot (persisted data depends on this)", () => {
    const doc = new RgaDocument(1);
    doc.localInsert(0, "a");
    //                            D   L   S  ver count flags client clock len 'a'
    expect(doc.encodeSnapshot()).toEqual(Uint8Array.of(68, 76, 83, 1, 1, 0, 1, 0, 1, 97));
  });

  it("round-trips text, block structure and state vector exactly", () => {
    const doc = messyDocument();
    const loaded = RgaDocument.loadFromSnapshot(doc.encodeSnapshot(), 1);
    expect(loaded.getText()).toBe(doc.getText());
    expect(loaded.length).toBe(doc.length);
    expect(loaded.blocks()).toEqual(doc.blocks());
    expect(loaded.stateVector()).toEqual(doc.stateVector());
    expect(loaded.encodeSnapshot()).toEqual(doc.encodeSnapshot());
    loaded.validate();
  });

  it("keeps working after loading: clocks continue and sync still converges", () => {
    const doc = messyDocument();
    const peer = new RgaDocument(3);
    peer.applyUpdate(doc.encodeStateAsUpdate());

    const resumed = RgaDocument.loadFromSnapshot(doc.encodeSnapshot(), 1);
    const before = resumed.stateVector().get(1) ?? 0;
    expect(resumed.localInsert(0, "new ").id).toEqual({ client: 1, clock: before });
    peer.localInsert(peer.length, "!");

    peer.applyUpdate(resumed.encodeStateAsUpdate(peer.encodeStateVector()));
    resumed.applyUpdate(peer.encodeStateAsUpdate(resumed.encodeStateVector()));
    expect(resumed.getText()).toBe(peer.getText());
    expect(resumed.encodeStateVector()).toEqual(peer.encodeStateVector());
    resumed.validate();
  });

  it("loads an empty document", () => {
    const loaded = load(new RgaDocument(1).encodeSnapshot(), 5)();
    expect(loaded.getText()).toBe("");
    expect(loaded.clientId).toBe(5);
    expect(loaded.blocks()).toEqual([]);
  });

  it("rejects bad magic, a future version, every truncation and trailing bytes", () => {
    const good = messyDocument().encodeSnapshot();
    expect(load(Uint8Array.of(1, 2, 3, 4))).toThrow(/not a Draftline snapshot/);
    expect(load(Uint8Array.from([...good.slice(0, 3), 2, ...good.slice(4)]))).toThrow(/version 2/);
    for (let cut = 0; cut < good.length; cut++)
      expect(load(good.slice(0, cut))).toThrow(DecodeError);
    expect(load(Uint8Array.from([...good, 0]))).toThrow(/trailing/);
  });

  it("rejects well-formed bytes that describe an impossible document", () => {
    const header = [68, 76, 83, 1];
    const bytes = (...body: number[]) => Uint8Array.from([...header, ...body]);
    // one block whose clock starts at 5: a gap in client 1's history
    expect(load(bytes(1, 0, 1, 5, 1, 97))).toThrow(/clock gap/);
    // originLeft points at a character (9:0) that is not in the snapshot
    expect(load(bytes(1, 1, 1, 0, 9, 0, 1, 97))).toThrow(/originLeft/);
    // originRight points at a character that is not in the snapshot
    expect(load(bytes(1, 4, 1, 0, 9, 0, 1, 97))).toThrow(/originRight/);
    // chained originLeft on the very first block
    expect(load(bytes(1, 2, 1, 0, 1, 97))).toThrow(/first block/);
    // unknown flag bit, contradictory flags, empty block
    expect(load(bytes(1, 16, 1, 0, 1, 97))).toThrow(/flags/);
    expect(load(bytes(1, 3, 1, 0, 1, 97))).toThrow(/flags/);
    expect(load(bytes(1, 8, 1, 0, 0))).toThrow(/empty block/);
    for (const bad of [bytes(1, 0, 1, 5, 1, 97), bytes(1, 1, 1, 0, 9, 0, 1, 97)]) {
      expect(load(bad)).toThrow(DecodeError);
    }
  });

  it("never loads a broken document from corrupted bytes (property)", async () => {
    const good = messyDocument().encodeSnapshot();
    const corruption = fc.array(fc.tuple(fc.nat(good.length - 1), fc.nat(255)), {
      minLength: 1,
      maxLength: 4,
    });
    await fc.assert(
      fc.property(corruption, (edits) => {
        const mutated = good.slice();
        for (const [at, value] of edits) mutated[at] = value;
        try {
          const loaded = RgaDocument.loadFromSnapshot(mutated, 9);
          loaded.validate(); // whatever loads must satisfy every structural invariant
          expect(loaded.getText()).toHaveLength(loaded.length);
        } catch (error) {
          expect(error).toBeInstanceOf(DecodeError);
        }
      }),
      { numRuns: 3000, seed: 20261218 },
    );
  });

  it("round-trips after any editing history (property)", async () => {
    const step = fc.record({
      replica: fc.nat(1),
      del: fc.boolean(),
      a: fc.nat(1000),
      text: fc.constantFrom("a", "bc", "hello ", "\n", "日本"),
    });
    await fc.assert(
      fc.property(fc.array(step, { maxLength: 60, size: "max" }), (steps) => {
        const docs = [new RgaDocument(1), new RgaDocument(2)] as const;
        for (const s of steps) {
          const doc = docs[s.replica] ?? docs[0];
          if (!s.del) doc.localInsert(s.a % (doc.length + 1), s.text);
          else if (doc.length > 0) doc.localDelete(s.a % doc.length, 1);
          const other = doc === docs[0] ? docs[1] : docs[0];
          if (s.a % 3 === 0) other.applyUpdate(doc.encodeStateAsUpdate(other.encodeStateVector()));
        }
        for (const doc of docs) {
          const loaded = RgaDocument.loadFromSnapshot(doc.encodeSnapshot(), doc.clientId);
          expect(loaded.blocks()).toEqual(doc.blocks());
          expect(loaded.stateVector()).toEqual(doc.stateVector());
        }
      }),
      { numRuns: 500, seed: 20261218 },
    );
  });
});

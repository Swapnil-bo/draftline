import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DecodeError, RgaDocument, decodeUpdate, encodeOperations } from "./index.js";

/** One entry per character in document order: "client:clock", suffixed "x" when tombstoned. */
function signature(doc: RgaDocument): string[] {
  const out: string[] = [];
  for (const block of doc.blocks()) {
    for (let k = 0; k < block.length; k++) {
      out.push(`${block.id.client}:${block.id.clock + k}${block.deleted ? "x" : ""}`);
    }
  }
  return out;
}

/** Send `to` exactly what it is missing from `from`, over bytes only. */
function sync(from: RgaDocument, to: RgaDocument): Uint8Array {
  const update = from.encodeStateAsUpdate(to.encodeStateVector());
  to.applyUpdate(update);
  return update;
}

describe("applyUpdate", () => {
  it("replicates local edits sent as encoded operations", () => {
    const a = new RgaDocument(1);
    const ops = [a.localInsert(0, "héllo 😀"), a.localInsert(2, "XY"), a.localDelete(1, 3)];
    const b = new RgaDocument(2);
    b.applyUpdate(encodeOperations(ops));
    expect(b.getText()).toBe(a.getText());
    expect(signature(b)).toEqual(signature(a));
    b.validate();
  });

  it("changes nothing when the update is corrupt (all or nothing)", () => {
    const a = new RgaDocument(1);
    a.localInsert(0, "first ");
    a.localInsert(0, "second ");
    const good = a.encodeStateAsUpdate();

    const b = new RgaDocument(2);
    expect(() => b.applyUpdate(good.slice(0, good.length - 1))).toThrow(DecodeError);
    expect(() => b.applyUpdate(Uint8Array.from([...good, 7]))).toThrow(DecodeError);
    expect(b.getText()).toBe("");
    expect(b.pendingCount).toBe(0);
    expect(b.stateVector().size).toBe(0);
  });

  it("buffers an update that arrives before the one it depends on", () => {
    const a = new RgaDocument(1);
    a.localInsert(0, "base ");
    const first = a.encodeStateAsUpdate();
    const seen = a.encodeStateVector();
    a.localInsert(a.length, "more");
    const second = a.encodeStateAsUpdate(seen);

    const b = new RgaDocument(2);
    expect(b.applyUpdate(second).pending).toBeGreaterThan(0);
    expect(b.getText()).toBe("");
    b.applyUpdate(first);
    expect(b.getText()).toBe("base more");
    expect(b.pendingCount).toBe(0);
  });
});

describe("encodeStateAsUpdate", () => {
  it("transfers the full state, structure and state vector to a fresh replica", () => {
    const a = new RgaDocument(1);
    a.localInsert(0, "The quick brown fox 😀");
    a.localDelete(4, 6);
    a.localInsert(4, "slow ");
    const b = new RgaDocument(2);
    b.applyUpdate(a.encodeStateAsUpdate());
    expect(b.getText()).toBe(a.getText());
    expect(signature(b)).toEqual(signature(a));
    expect(b.stateVector()).toEqual(a.stateVector());
    b.validate();
  });

  it("keeps a typed run compact: 1000 keystrokes cost about 1000 bytes", () => {
    const doc = new RgaDocument(7);
    for (let i = 0; i < 1000; i++) doc.localInsert(i, "a");
    expect(doc.encodeStateAsUpdate().length).toBeLessThan(1000 + 16);
  });

  it("sends deleted text as a length only, and the receiver can keep editing", () => {
    const a = new RgaDocument(1);
    a.localInsert(0, "x".repeat(5000));
    a.localDelete(0, 5000);
    const update = a.encodeStateAsUpdate();
    expect(update.length).toBeLessThan(32);

    const b = new RgaDocument(2);
    b.applyUpdate(update);
    expect(b.getText()).toBe("");
    expect(b.stateVector().get(1)).toBe(5000);
    b.validate();

    b.localInsert(0, "after");
    sync(b, a);
    expect(a.getText()).toBe("after");
    expect(signature(a)).toEqual(signature(b));
  });

  it("sends only what the target is missing, including later deletes of known text", () => {
    const a = new RgaDocument(1);
    const b = new RgaDocument(2);
    a.localInsert(0, "hello world. ".repeat(50));
    sync(a, b);

    a.localDelete(0, 6);
    a.localInsert(5, "!!!");
    b.localInsert(0, ">> "); // concurrent edit on b

    const full = a.encodeStateAsUpdate();
    const diff = sync(a, b);
    expect(diff.length).toBeLessThan(full.length / 10);
    expect(decodeUpdate(diff).inserts.map((op) => op.content)).toEqual(["!!!"]);

    sync(b, a);
    expect(a.getText()).toBe(b.getText());
    expect(signature(a)).toEqual(signature(b));
    a.validate();
    b.validate();
  });

  it("splits a block when the target already has a prefix of it", () => {
    const a = new RgaDocument(1);
    const b = new RgaDocument(2);
    a.localInsert(0, "abc");
    sync(a, b);
    a.localInsert(3, "def"); // coalesces into one block "abcdef" on a
    expect(a.blocks()).toHaveLength(1);

    const diff = sync(a, b);
    expect(decodeUpdate(diff).inserts.map((op) => op.content)).toEqual(["def"]);
    expect(b.getText()).toBe("abcdef");
    expect(signature(b)).toEqual(signature(a));
  });

  it("gives an up-to-date target an empty update, and only deletes once text was removed", () => {
    const a = new RgaDocument(1);
    const b = new RgaDocument(2);
    a.localInsert(0, "abc");
    sync(a, b);
    expect(sync(a, b)).toEqual(Uint8Array.of(0, 0));

    a.localDelete(1, 1);
    sync(a, b);
    const again = decodeUpdate(a.encodeStateAsUpdate(b.encodeStateVector()));
    expect(again.inserts).toEqual([]);
    expect(again.deletes).toEqual([{ client: 1, clock: 1, length: 1 }]);
    expect(b.getText()).toBe("ac");
  });
});

describe("state-vector sync (property)", () => {
  const FUZZ_RUNS = Number(process.env["FUZZ_RUNS"] ?? 500);
  const FUZZ_SEED = Number(process.env["FUZZ_SEED"] ?? 20261218);
  const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
  const snap = (text: string, index: number): number =>
    index > 0 && isHigh(text.charCodeAt(index - 1)) ? index + 1 : index;

  const step = fc.oneof(
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant("edit" as const),
        replica: fc.nat(5),
        del: fc.boolean(),
        a: fc.nat(1000),
        b: fc.nat(1000),
        text: fc.constantFrom("a", "bc", "😀", "hello ", "\n"),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant("sync" as const),
        from: fc.nat(5),
        to: fc.nat(5),
      }),
    },
  );

  it(`${FUZZ_RUNS} scenarios: replicas that only exchange byte diffs converge`, async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 4 }),
        fc.array(step, { minLength: 10, maxLength: 80, size: "max" }),
        (count, steps) => {
          const docs = Array.from({ length: count }, (_, i) => new RgaDocument(i + 1));
          const at = (n: number): RgaDocument => {
            const doc = docs[n % count];
            if (doc === undefined) throw new Error("no replica");
            return doc;
          };

          for (const s of steps) {
            if (s.kind === "sync") {
              sync(at(s.from), at(s.to));
              continue;
            }
            const doc = at(s.replica);
            const text = doc.getText();
            if (!s.del) doc.localInsert(snap(text, s.a % (text.length + 1)), s.text);
            else if (text.length > 0) {
              const start = snap(text, s.a % text.length);
              const end = snap(text, Math.min(text.length, start + 1 + (s.b % 6)));
              if (end > start) doc.localDelete(start, end - start);
            }
          }

          // Two rounds of all-pairs exchange reach everyone from everyone.
          for (let round = 0; round < 2; round++) {
            for (const from of docs) for (const to of docs) if (from !== to) sync(from, to);
          }

          const first = at(0);
          for (const doc of docs) {
            doc.validate();
            expect(doc.pendingCount).toBe(0);
            expect(doc.getText()).toBe(first.getText());
            expect(signature(doc)).toEqual(signature(first));
            expect(doc.encodeStateVector()).toEqual(first.encodeStateVector());
          }
        },
      ),
      { numRuns: FUZZ_RUNS, seed: FUZZ_SEED },
    );
  }, 3_600_000);
});

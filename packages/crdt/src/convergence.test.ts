import * as fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { RgaDocument } from "./index.js";
import type { Operation } from "./index.js";

/** Scenarios per property. Override for stress runs: FUZZ_RUNS=2000 pnpm test */
const FUZZ_RUNS = Number(process.env["FUZZ_RUNS"] ?? 500);
/** Fixed default seed so the numbers are reproducible. Override with FUZZ_SEED=... */
const FUZZ_SEED = Number(process.env["FUZZ_SEED"] ?? 20261218);

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const snap = (text: string, index: number): number =>
  index > 0 && isHighSurrogate(text.charCodeAt(index - 1)) ? index + 1 : index;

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

function stateKey(doc: RgaDocument): string {
  return [...doc.stateVector()]
    .sort((x, y) => x[0] - y[0])
    .map(([client, clock]) => `${client}=${clock}`)
    .join(",");
}

/** Deterministic scramble of 0..count-1 driven by the generated `order` numbers. */
function scrambled(count: number, order: readonly number[], salt: number): number[] {
  const key = (i: number): number =>
    (order[(i * 31 + salt * 7) % Math.max(1, order.length)] ?? 0) * 1009 +
    ((i * 7919 + salt) % 997);
  return Array.from({ length: count }, (_, i) => i).sort((x, y) => key(x) - key(y));
}

const stats = {
  convergenceScenarios: 0,
  convergenceEdits: 0,
  convergenceDeliveries: 0,
  maxBuffered: 0,
  wordScenarios: 0,
  wordsChecked: 0,
  backwardScenarios: 0,
  backwardWordsChecked: 0,
  backwardWordsInterleaved: 0,
};

// ---------------------------------------------------------------------------------------
// Property 1: convergence under arbitrary delivery
// ---------------------------------------------------------------------------------------

type Action =
  | {
      readonly kind: "edit";
      readonly replica: number;
      readonly del: boolean;
      readonly a: number;
      readonly b: number;
      readonly text: string;
    }
  | { readonly kind: "deliver"; readonly replica: number; readonly pick: number };

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("edit" as const),
      replica: fc.nat(7),
      del: fc.boolean(),
      a: fc.nat(1000),
      b: fc.nat(1000),
      text: fc.constantFrom("a", "bc", "😀", "xyz", "hello ", "\n", "日本"),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("deliver" as const),
      replica: fc.nat(7),
      pick: fc.nat(100_000),
    }),
  },
);

function localEdit(doc: RgaDocument, action: Extract<Action, { kind: "edit" }>): Operation | null {
  const text = doc.getText();
  if (action.del) {
    if (text.length === 0) return null;
    const start = snap(text, action.a % text.length);
    const end = snap(text, Math.min(text.length, start + 1 + (action.b % 6)));
    return end > start ? doc.localDelete(start, end - start) : null;
  }
  return doc.localInsert(snap(text, action.a % (text.length + 1)), action.text);
}

describe("convergence under arbitrary delivery order (property)", () => {
  it(`${FUZZ_RUNS} scenarios: 2-4 replicas converge; any order, any duplicates`, async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 4 }),
        fc.array(actionArb, { minLength: 20, maxLength: 120, size: "max" }),
        fc.array(fc.nat(1000), { minLength: 1, maxLength: 50, size: "max" }),
        (replicaCount, actions, order) => {
          const docs = Array.from({ length: replicaCount }, (_, i) => new RgaDocument(i + 1));
          const pool: Operation[] = [];

          for (const action of actions) {
            const doc = docs[action.replica % replicaCount];
            if (doc === undefined) continue;
            if (action.kind === "edit") {
              const op = localEdit(doc, action);
              if (op !== null) {
                pool.push(op);
                stats.convergenceEdits++;
              }
            } else if (pool.length > 0) {
              const op = pool[action.pick % pool.length];
              if (op !== undefined) {
                const result = doc.applyRemoteOp(op); // may be a duplicate or an echo
                stats.convergenceDeliveries++;
                stats.maxBuffered = Math.max(stats.maxBuffered, result.pending);
              }
            }
          }

          // Full delivery: every replica gets every op, in its own scrambled order, twice.
          docs.forEach((doc, r) => {
            const indices = scrambled(pool.length, order, r + 1);
            for (const i of indices) {
              const op = pool[i];
              if (op !== undefined) doc.applyRemoteOp(op);
            }
            for (const i of [...indices].reverse()) {
              const op = pool[i];
              if (op !== undefined) doc.applyRemoteOp(op);
            }
          });

          const first = docs[0];
          if (first === undefined) throw new Error("no replicas");
          const reference = signature(first);
          for (const doc of docs) {
            doc.validate();
            expect(doc.pendingCount).toBe(0);
            expect(doc.getText()).toBe(first.getText());
            expect(doc.length).toBe(first.length);
            expect(stateKey(doc)).toBe(stateKey(first));
            expect(signature(doc)).toEqual(reference);
          }

          // Commutativity: a brand-new replica replaying every op in yet another order agrees.
          const replay = new RgaDocument(1000);
          for (const i of scrambled(pool.length, order, 99)) {
            const op = pool[i];
            if (op !== undefined) replay.applyRemoteOp(op);
          }
          expect(replay.pendingCount).toBe(0);
          expect(signature(replay)).toEqual(reference);

          stats.convergenceScenarios++;
        },
      ),
      { numRuns: FUZZ_RUNS, seed: FUZZ_SEED },
    );
  }, 3_600_000);
});

// ---------------------------------------------------------------------------------------
// Property 2: words typed forward never interleave
// ---------------------------------------------------------------------------------------

describe("non-interleaving (property)", () => {
  /** Run typists who each write one word at a random spot of the same base text. */
  function typeConcurrently(
    baseText: string,
    typists: readonly { at: number; len: number; mode: "forward" | "paste" | "backward" }[],
    order: readonly number[],
  ) {
    const author = new RgaDocument(100);
    const seed = baseText.length > 0 ? author.localInsert(0, baseText) : null;
    const docs = typists.map((_, i) => {
      const doc = new RgaDocument(i + 1);
      if (seed !== null) doc.applyRemoteOp(seed);
      return doc;
    });

    const runs = typists.map((t, i) => {
      const doc = docs[i];
      if (doc === undefined) throw new Error("missing replica");
      // Every character of every word is unique, so "contiguous" is unambiguous.
      const chars = Array.from({ length: t.len }, (_, k) =>
        String.fromCharCode(0x4e00 + i * 16 + k),
      );
      const word = chars.join("");
      const at = t.at % (baseText.length + 1);
      const ops: Operation[] = [];
      if (t.mode === "paste") ops.push(doc.localInsert(at, word));
      else if (t.mode === "forward")
        chars.forEach((ch, k) => ops.push(doc.localInsert(at + k, ch)));
      else [...chars].reverse().forEach((ch) => ops.push(doc.localInsert(at, ch))); // right to left
      return { word, ops, mode: t.mode };
    });

    docs.forEach((doc, r) => {
      const incoming = runs.flatMap((run, j) => (j === r ? [] : run.ops));
      for (const i of scrambled(incoming.length, order, r + 1)) {
        const op = incoming[i];
        if (op !== undefined) doc.applyRemoteOp(op);
      }
    });

    const first = docs[0];
    if (first === undefined) throw new Error("no replicas");
    for (const doc of docs) {
      doc.validate();
      expect(doc.pendingCount).toBe(0);
      expect(doc.getText()).toBe(first.getText());
      expect(signature(doc)).toEqual(signature(first));
    }
    return { text: first.getText(), runs };
  }

  const typistArb = (modes: readonly ("forward" | "paste" | "backward")[]) =>
    fc.array(
      fc.record({
        at: fc.nat(100),
        len: fc.integer({ min: 2, max: 8 }),
        mode: fc.constantFrom(...modes),
      }),
      { minLength: 2, maxLength: 6, size: "max" },
    );
  const baseArb = fc.string({
    minLength: 0,
    maxLength: 12,
    unit: fc.constantFrom("a", "b", "c", "."),
  });
  const orderArb = fc.array(fc.nat(1000), { minLength: 1, maxLength: 40, size: "max" });

  it(`${FUZZ_RUNS} scenarios: a word typed forward (or pasted) stays contiguous`, async () => {
    await fc.assert(
      fc.property(
        baseArb,
        typistArb(["forward", "paste"]),
        orderArb,
        (baseText, typists, order) => {
          const { text, runs } = typeConcurrently(baseText, typists, order);
          for (const run of runs) {
            expect(text.includes(run.word)).toBe(true);
            stats.wordsChecked++;
          }
          stats.wordScenarios++;
        },
      ),
      { numRuns: FUZZ_RUNS, seed: FUZZ_SEED },
    );
  }, 3_600_000);

  it(`${FUZZ_RUNS} scenarios: backward typing always converges (contiguity is measured, not promised)`, async () => {
    await fc.assert(
      fc.property(
        baseArb,
        typistArb(["forward", "paste", "backward"]),
        orderArb,
        (baseText, typists, order) => {
          const { text, runs } = typeConcurrently(baseText, typists, order); // asserts convergence
          for (const run of runs) {
            if (run.mode !== "backward") continue;
            stats.backwardWordsChecked++;
            if (!text.includes(run.word)) stats.backwardWordsInterleaved++;
          }
          stats.backwardScenarios++;
        },
      ),
      { numRuns: FUZZ_RUNS, seed: FUZZ_SEED },
    );
  }, 3_600_000);
});

afterAll(() => {
  console.log(
    [
      "",
      "property suite summary",
      `  convergence : ${stats.convergenceScenarios} scenarios, ${stats.convergenceEdits} local edits, ${stats.convergenceDeliveries} mid-run deliveries, max buffered ops ${stats.maxBuffered}`,
      `  forward/paste words contiguous : ${stats.wordsChecked} words in ${stats.wordScenarios} scenarios, 0 broken (a break would have failed the test)`,
      `  backward words (informational) : ${stats.backwardWordsInterleaved} interleaved out of ${stats.backwardWordsChecked} words in ${stats.backwardScenarios} scenarios`,
      "",
    ].join("\n"),
  );
});

/**
 * Adversarial network simulator.
 *
 * NETWORK MODEL. Every message is a binary update. Sends go into an in-flight pool; "deliver"
 * picks ANY message (reordering + delay), may leave it in the pool (duplication), and drops it if
 * a partition currently separates sender and receiver. Replicas also request state-vector diffs.
 * After the hostile phase the partitions heal, the pool is flushed in scrambled order and the
 * replicas run anti-entropy (diffs only) until their state vectors stop changing.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { arch, cpus, platform } from "node:os";
import * as fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { RgaDocument, encodeOperations } from "./index.js";
import type { Operation, RelativePosition } from "./index.js";

const FUZZ_RUNS = Number(process.env["FUZZ_RUNS"] ?? 500);
const FUZZ_SEED = Number(process.env["FUZZ_SEED"] ?? 20261218);

type Action =
  | {
      readonly t: "edit";
      readonly r: number;
      readonly del: boolean;
      readonly a: number;
      readonly b: number;
      readonly text: string;
    }
  | { readonly t: "sameOffset"; readonly a: number; readonly text: string }
  | { readonly t: "deliver"; readonly pick: number; readonly keep: boolean }
  | { readonly t: "sync"; readonly from: number; readonly to: number }
  | { readonly t: "partition"; readonly mask: number }
  | { readonly t: "heal" }
  | { readonly t: "anchor"; readonly r: number; readonly a: number; readonly right: boolean };

/** Single characters and multi-character pastes, including emoji and newlines. */
const textArb = fc.constantFrom(
  "a",
  "b",
  "x",
  "\n",
  "hello",
  "paste-me ",
  "😀",
  "日本",
  "0123456789",
);

const actionArb: fc.Arbitrary<Action> = fc.oneof(
  {
    weight: 9,
    arbitrary: fc.record({
      t: fc.constant("edit" as const),
      r: fc.nat(11),
      del: fc.integer({ min: 0, max: 2 }).map((n) => n === 0),
      a: fc.nat(1000),
      b: fc.nat(1000),
      text: textArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ t: fc.constant("sameOffset" as const), a: fc.nat(1000), text: textArb }),
  },
  {
    weight: 7,
    arbitrary: fc.record({
      t: fc.constant("deliver" as const),
      pick: fc.nat(100_000),
      keep: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant("sync" as const), from: fc.nat(11), to: fc.nat(11) }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("partition" as const), mask: fc.nat(63) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("heal" as const) }) },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("anchor" as const),
      r: fc.nat(11),
      a: fc.nat(1000),
      right: fc.boolean(),
    }),
  },
);

const totals = {
  scenarios: 0,
  minReplicas: Number.POSITIVE_INFINITY,
  maxReplicas: 0,
  localEdits: 0,
  multiCharPastes: 0,
  deletes: 0,
  sameOffsetBursts: 0,
  messagesSent: 0,
  messagesDelivered: 0,
  duplicateDeliveries: 0,
  droppedByPartition: 0,
  stateVectorDiffs: 0,
  partitions: 0,
  relativePositionsChecked: 0,
  antiEntropyRounds: 0,
  bytesOnWire: 0,
  maxBufferedOps: 0,
};

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
/** Move an index forward if it would fall between the halves of a surrogate pair. */
const snap = (text: string, index: number): number =>
  index > 0 && index < text.length && isHighSurrogate(text.charCodeAt(index - 1))
    ? index + 1
    : index;

/** One entry per character in document order: "client:clock", suffixed "x" when tombstoned. */
function signature(doc: RgaDocument): string {
  const out: string[] = [];
  for (const block of doc.blocks()) {
    for (let k = 0; k < block.length; k++) {
      out.push(`${block.id.client}:${block.id.clock + k}${block.deleted ? "x" : ""}`);
    }
  }
  return out.join(",");
}

function stateKey(doc: RgaDocument): string {
  return [...doc.stateVector()]
    .sort((x, y) => x[0] - y[0])
    .map(([client, clock]) => `${client}=${clock}`)
    .join(",");
}

interface Message {
  readonly from: number;
  readonly to: number;
  readonly bytes: Uint8Array;
}

/** Run one adversarial scenario and assert every convergence property at the end. */
function runScenario(replicas: number, actions: readonly Action[], order: readonly number[]): void {
  const docs = Array.from({ length: replicas }, (_, i) => new RgaDocument(i + 1));
  const pool: Message[] = [];
  const editLog: Uint8Array[] = []; // one update per local edit, for the replay check
  const anchors: RelativePosition[] = [];
  let groups: number[] | null = null;

  const doc = (r: number): RgaDocument => {
    const found = docs[r % replicas];
    if (found === undefined) throw new Error("no such replica");
    return found;
  };
  const send = (message: Message): void => {
    pool.push(message);
    totals.messagesSent++;
    totals.bytesOnWire += message.bytes.length;
  };
  const deliver = (message: Message): void => {
    const result = doc(message.to).applyUpdate(message.bytes);
    totals.messagesDelivered++;
    totals.maxBufferedOps = Math.max(totals.maxBufferedOps, result.pending);
  };
  const broadcast = (author: number, op: Operation): void => {
    const bytes = encodeOperations([op]);
    editLog.push(bytes);
    totals.localEdits++;
    for (let to = 0; to < replicas; to++) if (to !== author) send({ from: author, to, bytes });
  };
  const insert = (author: number, index: number, text: string): void => {
    if (text.length > 1) totals.multiCharPastes++;
    broadcast(author, doc(author).localInsert(index, text));
  };

  for (const action of actions) {
    switch (action.t) {
      case "edit": {
        const author = action.r % replicas;
        const text = doc(author).getText();
        if (!action.del) {
          insert(author, snap(text, action.a % (text.length + 1)), action.text);
        } else if (text.length > 0) {
          const start = snap(text, action.a % text.length);
          const end = snap(text, Math.min(text.length, start + 1 + (action.b % 6)));
          if (end > start) {
            totals.deletes++;
            broadcast(author, doc(author).localDelete(start, end - start));
          }
        }
        break;
      }
      case "sameOffset": {
        // EVERY replica types at the same numeric offset before hearing from anyone else.
        const offset = action.a % (Math.min(...docs.map((d) => d.length)) + 1);
        for (let r = 0; r < replicas; r++) insert(r, snap(doc(r).getText(), offset), action.text);
        totals.sameOffsetBursts++;
        break;
      }
      case "deliver": {
        if (pool.length === 0) break;
        const index = action.pick % pool.length;
        const message = pool[index];
        if (message === undefined) break;
        if (groups !== null && groups[message.from] !== groups[message.to]) {
          pool.splice(index, 1);
          totals.droppedByPartition++;
          break;
        }
        deliver(message);
        if (action.keep) totals.duplicateDeliveries++;
        else pool.splice(index, 1);
        break;
      }
      case "sync": {
        const from = action.from % replicas;
        const to = action.to % replicas;
        if (from === to) break;
        // The diff is computed now but may be delivered much later (a stale diff).
        send({ from, to, bytes: doc(from).encodeStateAsUpdate(doc(to).encodeStateVector()) });
        totals.stateVectorDiffs++;
        break;
      }
      case "partition":
        groups = Array.from({ length: replicas }, (_, i) => (action.mask >> i) & 1);
        totals.partitions++;
        break;
      case "heal":
        groups = null;
        break;
      case "anchor": {
        const target = doc(action.r);
        const index = snap(target.getText(), action.a % (target.length + 1));
        const anchor = target.createRelativePosition(index, action.right ? 1 : -1);
        expect(target.resolveRelativePosition(anchor)).toBe(index); // correct where it was made
        anchors.push(anchor);
        break;
      }
    }
  }

  // ---- heal, flush the pool in scrambled order (then once more), then anti-entropy ----------
  groups = null;
  const key = (i: number): number =>
    (order[(i * 31 + 7) % Math.max(1, order.length)] ?? 0) * 1009 + ((i * 7919) % 997);
  const flush = pool.map((message, i) => ({ message, k: key(i) })).sort((x, y) => x.k - y.k);
  for (const { message } of flush) deliver(message);
  for (const { message } of flush.slice().reverse()) {
    deliver(message);
    totals.duplicateDeliveries++;
  }
  for (let round = 0; round < 6; round++) {
    const before = docs.map(stateKey).join("|");
    for (let from = 0; from < replicas; from++) {
      for (let to = 0; to < replicas; to++) {
        if (from === to) continue;
        const bytes = doc(from).encodeStateAsUpdate(doc(to).encodeStateVector());
        totals.bytesOnWire += bytes.length;
        deliver({ from, to, bytes });
      }
    }
    totals.antiEntropyRounds++;
    if (docs.map(stateKey).join("|") === before) break;
  }

  // ---- assertions --------------------------------------------------------------------------
  const first = doc(0);
  const expected = signature(first);
  for (const d of docs) {
    d.validate();
    expect(d.pendingCount).toBe(0);
    expect(d.getText()).toBe(first.getText());
    expect(stateKey(d)).toBe(stateKey(first));
    expect(signature(d)).toBe(expected);
  }

  // Relative positions resolve to the same index on every replica.
  for (const anchor of anchors) {
    const place = first.resolveRelativePosition(anchor);
    for (const d of docs) expect(d.resolveRelativePosition(anchor)).toBe(place);
    totals.relativePositionsChecked++;
  }

  // Commutativity: a fresh replica replaying every edit in a scrambled order converges too.
  const replay = new RgaDocument(1000);
  const replayOrder = editLog.map((_, i) => i).sort((x, y) => key(x + 3) - key(y + 3));
  for (const i of replayOrder) replay.applyUpdate(editLog[i] ?? Uint8Array.of(0, 0));
  expect(replay.pendingCount).toBe(0);
  expect(signature(replay)).toBe(expected);

  // Idempotency: re-applying everyone's full state changes nothing.
  const fullStates = docs.map((d) => d.encodeStateAsUpdate());
  for (const d of docs) for (const bytes of fullStates) d.applyUpdate(bytes);
  for (const d of docs) expect(signature(d)).toBe(expected);

  // A snapshot round trip preserves the structure.
  expect(signature(RgaDocument.loadFromSnapshot(first.encodeSnapshot(), 1))).toBe(expected);

  totals.scenarios++;
  totals.minReplicas = Math.min(totals.minReplicas, replicas);
  totals.maxReplicas = Math.max(totals.maxReplicas, replicas);
}

let propertyPassed = false;

describe("adversarial network convergence", () => {
  it("a hand-built partition and merge converges and keeps every word intact", () => {
    const [a, b, c] = [new RgaDocument(1), new RgaDocument(2), new RgaDocument(3)];
    const seed = a.localInsert(0, "[]");
    b.applyRemoteOp(seed);
    c.applyRemoteOp(seed);

    // {a} and {b, c} are partitioned, and everyone types at the same offset.
    [..."AAAA"].forEach((ch, i) => a.localInsert(1 + i, ch));
    const opsB = [..."BBBB"].map((ch, i) => b.localInsert(1 + i, ch));
    const opC = c.localInsert(1, "CCCC");
    c.applyRemoteOp(opsB);
    b.applyRemoteOp(opC);

    // Heal: exchange state-vector diffs only.
    for (const [from, to] of [
      [a, b],
      [b, a],
      [a, c],
      [c, a],
      [b, c],
      [c, b],
    ] as const) {
      to.applyUpdate(from.encodeStateAsUpdate(to.encodeStateVector()));
    }
    expect(b.getText()).toBe(a.getText());
    expect(c.getText()).toBe(a.getText());
    expect(signature(c)).toBe(signature(a));
    for (const word of ["AAAA", "BBBB", "CCCC"]) expect(a.getText()).toContain(word);
    expect(a.getText()).toHaveLength(14);
  });

  it(`${FUZZ_RUNS} scenarios: 3-6 replicas under reorder, duplication, delay and partitions`, async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 3, max: 6 }),
        fc.array(actionArb, { minLength: 30, maxLength: 160, size: "max" }),
        fc.array(fc.nat(1000), { minLength: 1, maxLength: 60, size: "max" }),
        runScenario,
      ),
      { numRuns: FUZZ_RUNS, seed: FUZZ_SEED },
    );
    expect(totals.scenarios).toBeGreaterThanOrEqual(FUZZ_RUNS);
    propertyPassed = true;
  }, 3_600_000);
});

// The report is written ONLY when the property passed, so it can never claim an unproven result.
// It holds no timestamps or durations, so the same seed and machine reproduce it byte for byte.
afterAll(() => {
  if (!propertyPassed) return;
  const { scenarios, minReplicas, maxReplicas, maxBufferedOps, ...counts } = totals;
  const report = {
    suite: "phase1-convergence",
    seed: FUZZ_SEED,
    requestedRuns: FUZZ_RUNS,
    scenariosPassed: scenarios,
    replicas: { min: minReplicas, max: maxReplicas },
    totals: counts,
    maxBufferedOps,
    assertedInEveryScenario: [
      "identical getText() on every replica",
      "identical per-character internal order and tombstone flags",
      "identical state vectors, empty causal buffer, structural invariants hold",
      "relative positions resolve to the same index everywhere",
      "commutativity: scrambled replay of all edits converges",
      "idempotency: re-applying full state changes nothing",
      "snapshot round trip preserves structure",
    ],
    environment: {
      node: process.version,
      platform: platform(),
      arch: arch(),
      cpu: cpus()[0]?.model ?? "unknown",
    },
  };
  const dir = new URL("../../../reports/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(new URL("phase1-convergence.json", dir), `${JSON.stringify(report, null, 2)}\n`);
});

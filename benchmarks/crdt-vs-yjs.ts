/**
 * Draftline RGA engine vs Yjs.
 *
 * Both engines replay IDENTICAL deterministic editing scripts and are measured the same way:
 *  - local apply  : N local edits, each one also producing its binary update
 *  - remote merge : a replica applies the other side's incremental binary updates one by one
 *  - payload      : size of the full-state binary update of the final document
 *  - heap         : retained V8 heap of the final document after a forced GC
 *
 * Yjs appears ONLY here, as a measuring stick (devDependency of this package).
 * Set BENCH_LABEL=name to save the reports under a suffix, BENCH_RUNS=n to change repetitions.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { RgaDocument, encodeOperations } from "@draftline/crdt";
import * as Y from "yjs";

// ---------------------------------------------------------------------------------------
// Deterministic workloads
// ---------------------------------------------------------------------------------------

type Step =
  | { readonly kind: "insert"; readonly at: number; readonly text: string }
  | { readonly kind: "delete"; readonly at: number; readonly len: number };

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz  \n";

function randomText(random: () => number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i++) out += ALPHABET.charAt(Math.floor(random() * ALPHABET.length));
  return out;
}

/**
 * A realistic editing session: 78% typing, 10% backspace, 4% paste, 6% cursor jump,
 * 2% block delete.
 */
function makeScript(seed: number, count: number, startLength: number): Step[] {
  const random = mulberry32(seed);
  const steps: Step[] = [];
  let length = startLength;
  let cursor = Math.floor(random() * (length + 1));
  while (steps.length < count) {
    const roll = random();
    if (roll < 0.78 || length === 0) {
      steps.push({ kind: "insert", at: cursor, text: randomText(random, 1) });
      cursor += 1;
      length += 1;
    } else if (roll < 0.88) {
      if (cursor === 0) continue;
      steps.push({ kind: "delete", at: cursor - 1, len: 1 });
      cursor -= 1;
      length -= 1;
    } else if (roll < 0.92) {
      const text = randomText(random, 5 + Math.floor(random() * 36));
      steps.push({ kind: "insert", at: cursor, text });
      cursor += text.length;
      length += text.length;
    } else if (roll < 0.98) {
      cursor = Math.floor(random() * (length + 1));
    } else {
      const len = Math.min(length - cursor, 2 + Math.floor(random() * 19));
      if (len <= 0) continue;
      steps.push({ kind: "delete", at: cursor, len });
      length -= len;
    }
  }
  return steps;
}

// ---------------------------------------------------------------------------------------
// Engine adapters
// ---------------------------------------------------------------------------------------

interface Replica {
  readonly text: () => string;
  readonly apply: (update: Uint8Array) => void;
  readonly fullState: () => Uint8Array;
  /** Yjs only: the same state in its more compact, optional V2 encoding. */
  readonly compactState?: () => Uint8Array;
}

interface Local extends Replica {
  /** Live array: Yjs also appends to it when remote updates are applied. */
  readonly updates: Uint8Array[];
  readonly localMs: number;
}

interface Engine {
  readonly name: string;
  readonly fresh: (clientId: number) => Replica;
  /** Run `steps` locally on top of an optional base state, capturing one update per edit. */
  readonly runLocal: (clientId: number, steps: readonly Step[], base?: Uint8Array) => Local;
  /** Same edits without capturing updates, for the heap measurement. */
  readonly build: (
    clientId: number,
    steps: readonly Step[],
    incoming: readonly Uint8Array[],
    base?: Uint8Array,
  ) => unknown;
}

function draftlineReplica(doc: RgaDocument): Replica {
  return {
    text: () => doc.getText(),
    apply: (update) => void doc.applyUpdate(update),
    fullState: () => doc.encodeStateAsUpdate(),
  };
}

function draftlineEdit(doc: RgaDocument, step: Step) {
  return step.kind === "insert"
    ? doc.localInsert(step.at, step.text)
    : doc.localDelete(step.at, step.len);
}

const draftline: Engine = {
  name: "Draftline RGA",
  fresh: (clientId) => draftlineReplica(new RgaDocument(clientId)),
  runLocal: (clientId, steps, base) => {
    const doc = new RgaDocument(clientId);
    if (base !== undefined) doc.applyUpdate(base);
    const updates: Uint8Array[] = [];
    const started = performance.now();
    for (const step of steps) updates.push(encodeOperations([draftlineEdit(doc, step)]));
    const localMs = performance.now() - started;
    return { ...draftlineReplica(doc), updates, localMs };
  },
  build: (clientId, steps, incoming, base) => {
    const doc = new RgaDocument(clientId);
    if (base !== undefined) doc.applyUpdate(base);
    for (const step of steps) draftlineEdit(doc, step);
    for (const update of incoming) doc.applyUpdate(update);
    return doc;
  },
};

function yjsDocument(clientId: number, base?: Uint8Array) {
  const doc = new Y.Doc();
  doc.clientID = clientId;
  if (base !== undefined) Y.applyUpdate(doc, base);
  const text = doc.getText("t");
  const replica: Replica = {
    text: () => text.toString(),
    apply: (update) => Y.applyUpdate(doc, update),
    fullState: () => Y.encodeStateAsUpdate(doc),
    compactState: () => Y.encodeStateAsUpdateV2(doc),
  };
  return { doc, text, replica };
}

function yjsEdit(text: Y.Text, step: Step): void {
  if (step.kind === "insert") text.insert(step.at, step.text);
  else text.delete(step.at, step.len);
}

const yjs: Engine = {
  name: "Yjs",
  fresh: (clientId) => yjsDocument(clientId).replica,
  runLocal: (clientId, steps, base) => {
    const { doc, text, replica } = yjsDocument(clientId, base);
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => {
      updates.push(update);
    });
    const started = performance.now();
    for (const step of steps) yjsEdit(text, step);
    const localMs = performance.now() - started;
    return { ...replica, updates, localMs };
  },
  build: (clientId, steps, incoming, base) => {
    const { doc, text } = yjsDocument(clientId, base);
    for (const step of steps) yjsEdit(text, step);
    for (const update of incoming) Y.applyUpdate(doc, update);
    return doc;
  },
};

// ---------------------------------------------------------------------------------------
// Measurement helpers
// ---------------------------------------------------------------------------------------

const RUNS = Number(process.env["BENCH_RUNS"] ?? 5);
const LABEL = process.env["BENCH_LABEL"];

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) {
  throw new Error("Run with --expose-gc: pnpm --filter @draftline/benchmarks run crdt");
}
const collect: () => void = gc;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function checksum(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
  return `${text.length}:${hash.toString(16)}`;
}

function heapMegabytes(build: () => unknown): number {
  collect();
  collect();
  const before = process.memoryUsage().heapUsed;
  const keep = build();
  collect();
  collect();
  const after = process.memoryUsage().heapUsed;
  if (keep === undefined) throw new Error("unreachable"); // keeps the document alive until here
  return Math.max(0, after - before) / (1024 * 1024);
}

// ---------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------

interface Result {
  scenario: string;
  ops: number;
  engine: string;
  localApplyMs: number;
  localOpsPerSec: number;
  remoteMergeMs: number;
  remoteOpsPerSec: number;
  payloadBytes: number;
  payloadV2Bytes: number | null;
  avgUpdateBytes: number;
  heapMB: number;
  checksum: string;
}

const bytesOf = (updates: readonly Uint8Array[]): number =>
  updates.reduce((sum, update) => sum + update.length, 0);

function sequential(engine: Engine, ops: number): Result {
  const steps = makeScript(1, ops, 0);
  const local: number[] = [];
  const merge: number[] = [];
  let payloadBytes = 0;
  let payloadV2Bytes: number | null = null;
  let updateBytes = 0;
  let digest = "";
  for (let run = 0; run < RUNS; run++) {
    const author = engine.runLocal(1, steps);
    local.push(author.localMs);
    const reader = engine.fresh(2);
    const started = performance.now();
    for (const update of author.updates) reader.apply(update);
    merge.push(performance.now() - started);
    if (reader.text() !== author.text()) throw new Error(`${engine.name}: replay diverged`);
    payloadBytes = author.fullState().length;
    payloadV2Bytes = author.compactState?.().length ?? null;
    updateBytes = bytesOf(author.updates);
    digest = checksum(author.text());
  }
  const heapMB = heapMegabytes(() => engine.build(1, steps, []));
  const localApplyMs = median(local);
  const remoteMergeMs = median(merge);
  return {
    scenario: "sequential (1 replica)",
    ops,
    engine: engine.name,
    localApplyMs,
    localOpsPerSec: ops / (localApplyMs / 1000),
    remoteMergeMs,
    remoteOpsPerSec: ops / (remoteMergeMs / 1000),
    payloadBytes,
    payloadV2Bytes,
    avgUpdateBytes: updateBytes / ops,
    heapMB,
    checksum: digest,
  };
}

function concurrent(engine: Engine, ops: number, replicas = 3, baseChars = 2000): Result {
  const perReplica = Math.floor(ops / replicas);
  const totalOps = perReplica * replicas;
  const baseStep: Step = { kind: "insert", at: 0, text: randomText(mulberry32(7), baseChars) };
  const base = engine.runLocal(100, [baseStep]).fullState();
  const scripts = Array.from({ length: replicas }, (_, r) =>
    makeScript(11 + r, perReplica, baseChars),
  );

  const local: number[] = [];
  const merge: number[] = [];
  let payloadBytes = 0;
  let payloadV2Bytes: number | null = null;
  let updateBytes = 0;
  let digest = "";
  let others: Uint8Array[] = [];
  for (let run = 0; run < RUNS; run++) {
    const authors = scripts.map((script, r) => engine.runLocal(r + 1, script, base));
    local.push(authors.reduce((sum, author) => sum + author.localMs, 0));
    // Copy what each replica produced LOCALLY before any remote update is applied
    // (Yjs also emits "update" events for remote updates, which would inflate the numbers).
    const produced = authors.map((author) => [...author.updates]);
    updateBytes = bytesOf(produced.flat());
    others = produced.slice(1).flat();

    const target = authors[0];
    if (target === undefined) throw new Error("no replicas");
    const started = performance.now();
    for (const update of others) target.apply(update);
    merge.push(performance.now() - started);

    // Everyone receives everything (not timed) and must converge.
    authors.forEach((author, r) => {
      if (r === 0) return;
      produced.forEach((updates, j) => {
        if (j !== r) for (const update of updates) author.apply(update);
      });
    });
    const expected = target.text();
    if (authors.some((author) => author.text() !== expected)) {
      throw new Error(`${engine.name}: replicas diverged`);
    }
    payloadBytes = target.fullState().length;
    payloadV2Bytes = target.compactState?.().length ?? null;
    digest = checksum(expected);
  }
  const heapMB = heapMegabytes(() => engine.build(1, scripts[0] ?? [], others, base));
  const localApplyMs = median(local);
  const remoteMergeMs = median(merge);
  return {
    scenario: `concurrent (${replicas} replicas)`,
    ops: totalOps,
    engine: engine.name,
    localApplyMs,
    localOpsPerSec: totalOps / (localApplyMs / 1000),
    remoteMergeMs,
    remoteOpsPerSec: others.length / (remoteMergeMs / 1000),
    payloadBytes,
    payloadV2Bytes,
    avgUpdateBytes: updateBytes / totalOps,
    heapMB,
    checksum: digest,
  };
}

// ---------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------

const fmt = (n: number, digits = 0): string =>
  n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

const COLUMNS = [
  "scenario",
  "ops",
  "engine",
  "local ms",
  "local ops/s",
  "merge ms",
  "merge ops/s",
  "payload B",
  "Yjs V2 B",
  "B/update",
  "heap MB",
];

function cells(r: Result): string[] {
  return [
    r.scenario,
    fmt(r.ops),
    r.engine,
    fmt(r.localApplyMs, 1),
    fmt(r.localOpsPerSec),
    fmt(r.remoteMergeMs, 1),
    fmt(r.remoteOpsPerSec),
    fmt(r.payloadBytes),
    r.payloadV2Bytes === null ? "-" : fmt(r.payloadV2Bytes),
    fmt(r.avgUpdateBytes, 1),
    fmt(r.heapMB, 2),
  ];
}

function table(results: readonly Result[]): string {
  const rows = results.map(cells);
  const widths = COLUMNS.map((name, i) =>
    Math.max(name.length, ...rows.map((row) => row[i]?.length ?? 0)),
  );
  const line = (row: string[]): string =>
    row
      .map((cell, i) =>
        i === 0 || i === 2 ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0),
      )
      .join("  ");
  return [line(COLUMNS), widths.map((w) => "-".repeat(w)).join("  "), ...rows.map(line)].join("\n");
}

const BASELINE = new URL("../reports/phase1-crdt-vs-yjs-baseline.json", import.meta.url);

/** Markdown lines comparing Draftline's local edit time with the saved baseline, if any. */
function comparedWithBaseline(results: readonly Result[]): string[] {
  if (LABEL !== undefined || !existsSync(BASELINE)) return [];
  const baseline = (JSON.parse(readFileSync(BASELINE, "utf8")) as { results: Result[] }).results;
  const find = (list: readonly Result[], engine: string, like: Result): Result | undefined =>
    list.find((r) => r.engine === engine && r.scenario === like.scenario && r.ops === like.ops);

  const rows = results
    .filter((r) => r.engine === draftline.name)
    .flatMap((now) => {
      const before = find(baseline, draftline.name, now);
      const other = find(results, yjs.name, now);
      if (before === undefined || other === undefined) return [];
      const speedup = `${fmt(before.localApplyMs / now.localApplyMs, 1)}x`;
      return [
        `| ${now.scenario} | ${fmt(now.ops)} | ${fmt(before.localApplyMs, 1)} | ` +
          `${fmt(now.localApplyMs, 1)} | ${speedup} | ${fmt(other.localApplyMs, 1)} |`,
      ];
    });
  return [
    "## Local edit time (ms): position cache vs baseline",
    "",
    "| scenario | ops | Draftline before | Draftline now | speed-up | Yjs now |",
    "|---|---:|---:|---:|---:|---:|",
    ...rows,
    "",
  ];
}

function main(): void {
  const environment = {
    node: process.version,
    platform: platform(),
    arch: arch(),
    cpu: cpus()[0]?.model ?? "unknown",
    cores: cpus().length,
    memoryGB: Math.round(totalmem() / 1024 ** 3),
  };
  console.log(
    `Draftline RGA vs Yjs | ${environment.cpu} | ${environment.platform}/${environment.arch} | ` +
      `Node ${environment.node} | median of ${RUNS} runs\n`,
  );

  // Warm up the JIT for both engines so the first measured scenario is not penalised.
  for (const engine of [draftline, yjs]) engine.runLocal(1, makeScript(99, 3000, 0));

  const results: Result[] = [];
  for (const ops of [10_000, 50_000]) {
    const pair = [draftline, yjs].map((engine) => sequential(engine, ops));
    if (pair[0]?.checksum !== pair[1]?.checksum) {
      throw new Error(`engines disagree on the final text of the ${ops}-op sequential script`);
    }
    results.push(...pair);
    for (const engine of [draftline, yjs]) results.push(concurrent(engine, ops));
  }
  console.log(table(results));
  console.log(
    "\nCross-check passed: both engines produce identical text on the sequential scripts.",
  );
  const comparison = comparedWithBaseline(results);
  if (comparison.length > 0) console.log(`\n${comparison.join("\n")}`);

  const name = `phase1-crdt-vs-yjs${LABEL === undefined ? "" : `-${LABEL}`}`;
  const markdown = [
    "# Draftline RGA vs Yjs",
    "",
    `${environment.cpu}, ${environment.platform}/${environment.arch}, Node ${environment.node}, ` +
      `${environment.memoryGB} GB RAM. Median of ${RUNS} runs.`,
    "",
    `| ${COLUMNS.join(" | ")} |`,
    `|${COLUMNS.map((_, i) => (i === 0 || i === 2 ? "---" : "---:")).join("|")}|`,
    ...results.map((r) => `| ${cells(r).join(" | ")} |`),
    "",
    "- local: N local edits, each also producing its binary update.",
    "- merge: a replica applying the other side's incremental updates one by one.",
    "- payload: full-state update of the final document. B/update: average incremental update.",
    "- Yjs V2: the same Yjs state in its optional compact encoding (Draftline has one format).",
    "- heap: retained V8 heap of the final document after forced GC.",
    "- Yjs offers far more (rich types, undo, subdocuments); this compares plain-text editing only.",
    "",
    ...comparison,
  ].join("\n");

  const directory = new URL("../reports/", import.meta.url);
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    new URL(`${name}.json`, directory),
    `${JSON.stringify({ suite: name, runs: RUNS, environment, results }, null, 2)}\n`,
  );
  writeFileSync(new URL(`${name}.md`, directory), markdown);
  console.log(`\nSaved reports/${name}.json and reports/${name}.md`);
}

main();

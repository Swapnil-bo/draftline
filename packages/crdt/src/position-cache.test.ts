/**
 * The position cache is an optimisation, so it must never change a result. A stale entry would
 * silently put text in the wrong place; `validate()` checks the entry after every step here.
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { RgaDocument } from "./index.js";

const FUZZ_RUNS = Number(process.env["FUZZ_RUNS"] ?? 500);
const FUZZ_SEED = Number(process.env["FUZZ_SEED"] ?? 20261218);

/** A document holding "0123456789" x 20 as many separate blocks, plus a matching string. */
function blocky(): { doc: RgaDocument; model: string } {
  const doc = new RgaDocument(1);
  let model = "";
  for (let i = 0; i < 20; i++) {
    doc.localInsert(0, "0123456789"); // inserting at the front never coalesces
    model = `0123456789${model}`;
  }
  return { doc, model };
}

const insertAt = (text: string, index: number, piece: string): string =>
  text.slice(0, index) + piece + text.slice(index);

describe("position cache", () => {
  it("stays correct for backward typing and long jumps in both directions", () => {
    let { doc, model } = blocky();
    for (const index of [150, 149, 148, 147, 100, 99, 180, 3, 4, 0, 200, 1, 199, 75]) {
      doc.localInsert(index, "x");
      model = insertAt(model, index, "x");
      expect(doc.getText()).toBe(model);
      doc.validate();
    }
  });

  it("stays correct when deletes remove the cached block or merge around it", () => {
    let { doc, model } = blocky();
    for (const [index, length] of [
      [150, 10],
      [149, 1],
      [148, 1],
      [0, 5],
      [90, 40],
      [89, 2],
    ] as const) {
      doc.localDelete(index, length);
      model = model.slice(0, index) + model.slice(index + length);
      expect(doc.getText()).toBe(model);
      doc.validate();
    }
  });

  it("is dropped when a remote insert or delete shifts the text before it", () => {
    const local = new RgaDocument(1);
    const remote = new RgaDocument(2);
    remote.applyRemoteOp(local.localInsert(0, "hello world"));
    local.localInsert(11, "!"); // cache now sits near the end

    local.applyRemoteOp(remote.localInsert(0, ">>> "));
    local.validate();
    local.localInsert(10, "X");
    expect(local.getText()).toBe(">>> hello Xworld!");

    local.applyRemoteOp(remote.localDelete(0, 4));
    local.validate();
    local.localInsert(local.length, "?");
    expect(local.getText()).toBe("hello Xworld!?");
    local.validate();
  });

  it(`${FUZZ_RUNS} scenarios: nearby and distant edits mixed with remote ops (property)`, async () => {
    const step = fc.record({
      who: fc.constantFrom("local", "local", "local", "remote"),
      del: fc.boolean(),
      nearby: fc.integer({ min: 0, max: 3 }).map((n) => n !== 0),
      offset: fc.integer({ min: -6, max: 6 }),
      far: fc.nat(100_000),
      text: fc.constantFrom("a", "bc", "hello ", "\n", "日本"),
    });

    await fc.assert(
      fc.property(fc.array(step, { minLength: 10, maxLength: 80, size: "max" }), (steps) => {
        const local = new RgaDocument(1);
        const remote = new RgaDocument(2);
        const mirror = new RgaDocument(3); // applies ops only, so it never uses a local cache
        let cursor = 0;

        for (const s of steps) {
          const author = s.who === "local" ? local : remote;
          const wanted = s.nearby && author === local ? cursor + s.offset : s.far;
          const index = s.nearby
            ? Math.max(0, Math.min(author.length, wanted))
            : wanted % (author.length + 1);
          const before = author.getText();

          let op;
          if (!s.del) {
            op = author.localInsert(index, s.text);
            expect(author.getText()).toBe(insertAt(before, index, s.text));
          } else {
            const length = Math.min(3, author.length - index);
            op = author.localDelete(index, length);
            expect(author.getText()).toBe(before.slice(0, index) + before.slice(index + length));
          }
          if (author === local) cursor = index;

          author.validate();
          const other = author === local ? remote : local;
          other.applyRemoteOp(op);
          mirror.applyRemoteOp(op);
          other.validate();
          expect(other.getText()).toBe(author.getText());
          expect(mirror.getText()).toBe(author.getText());
        }
      }),
      { numRuns: FUZZ_RUNS, seed: FUZZ_SEED },
    );
  }, 3_600_000);
});

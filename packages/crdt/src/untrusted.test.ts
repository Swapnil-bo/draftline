import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DecodeError, RgaDocument, encodeOperations } from "./index.js";
import type { Operation, UpdatePolicy } from "./index.js";

const id = (client: number, clock: number) => ({ client, clock });
const POLICY: UpdatePolicy = { allowedClients: new Set([2]) };

/** A server document holding `text`, typed by client 1. */
function server(text: string): RgaDocument {
  const doc = new RgaDocument(0);
  doc.applyUntrustedUpdate(encodeOperations([new RgaDocument(1).localInsert(0, text)]), {
    allowedClients: new Set([1]),
  });
  return doc;
}
const send = (doc: RgaDocument, ops: Operation[], policy: UpdatePolicy = POLICY) =>
  doc.applyUntrustedUpdate(encodeOperations(ops), policy);
const insert = (
  clock: number,
  originLeft: ReturnType<typeof id> | null,
  originRight: ReturnType<typeof id> | null,
  content = "X",
  client = 2,
): Operation => ({ type: "insert", id: id(client, clock), originLeft, originRight, content });
const remove = (client: number, clock: number, length: number): Operation => ({
  type: "delete",
  ranges: [{ client, clock, length }],
});

function sound(doc: RgaDocument): void {
  doc.validate();
  const copy = RgaDocument.loadFromSnapshot(doc.encodeSnapshot(), 9);
  expect(copy.getText()).toBe(doc.getText());
}

describe("applyUntrustedUpdate", () => {
  it.each([
    ["origins swapped", "abc", insert(0, id(1, 2), id(1, 0))],
    ["both origins the same character", "abc", insert(0, id(1, 1), id(1, 1))],
    ["insert inside an emoji", "a😀b", insert(0, id(1, 1), id(1, 2))],
    ["right origin on half an emoji", "a😀b", insert(0, null, id(1, 2))],
    ["delete half an emoji (start)", "a😀b", remove(1, 2, 1)],
    ["delete half an emoji (end)", "a😀b", remove(1, 1, 1)],
    ["origin on itself", "abc", insert(0, id(2, 0), null)],
    ["origin in its own future", "abc", insert(0, null, id(2, 5))],
    ["someone else's client id", "abc", insert(3, id(1, 2), null, "X", 1)],
  ])("refuses: %s", (_name, text, op) => {
    const doc = server(text);
    const result = send(doc, [op]);
    expect(result.rejected).toBe(1);
    expect(result.reason).toEqual(expect.any(String));
    expect(doc.getText()).toBe(text);
    expect(doc.pendingCount).toBe(0);
    sound(doc);
  });

  it("refuses an overlap that would cut an emoji in two", () => {
    const doc = server("abc");
    send(doc, [insert(0, id(1, 2), null, "q")]);
    const result = send(doc, [insert(0, id(1, 2), null, "😀")]);
    expect(result.rejected).toBe(1);
    expect(doc.getText()).toBe("abcq");
    sound(doc);
  });

  it("applies the good operations that arrive alongside a bad one", () => {
    const doc = server("abc");
    const result = send(doc, [insert(0, id(1, 2), null, "ok"), insert(2, id(1, 2), id(1, 0))]);
    expect(result).toMatchObject({ applied: 1, rejected: 1 });
    expect(doc.getText()).toBe("abcok");
    sound(doc);
  });

  it("stops checking an update after 100 bad operations", () => {
    const doc = server("abc");
    // Each bad insert uses its own client, so that every one of them is ready to be checked.
    const flood = Array.from({ length: 150 }, (_, i) =>
      insert(0, id(1, 2), id(1, 0), "X", 100 + i),
    );
    const good = insert(0, id(1, 2), null, "z", 999); // sorts last on the wire
    const everyone = new Set([999, ...Array.from({ length: 150 }, (_, i) => 100 + i)]);
    const result = send(doc, [...flood, good], { allowedClients: everyone });
    expect(result).toMatchObject({ applied: 0, rejected: 151 });
    expect(doc.getText()).toBe("abc");
    // The next update starts afresh.
    expect(send(doc, [insert(0, id(1, 2), null, "z")]).rejected).toBe(0);
    sound(doc);
  });

  it("lets others echo existing text and delete it", () => {
    const doc = server("abc");
    const echo = insert(0, null, null, "abc", 1);
    expect(send(doc, [echo, remove(1, 1, 1)])).toMatchObject({ duplicates: 1, rejected: 0 });
    expect(doc.getText()).toBe("ac");
  });

  it("caps the pending buffer without touching what was already waiting", () => {
    const doc = server("abc");
    const policy = { ...POLICY, maxPending: 3 };
    expect(send(doc, [insert(10, null, null), remove(7, 0, 1)], policy).pending).toBe(2);

    const flood = Array.from({ length: 50 }, (_, i) => insert(20 + i * 2, null, null));
    const result = send(doc, flood, policy);
    expect(result).toMatchObject({ pending: 2, rejected: 50, reason: "pending buffer is full" });
    expect(send(doc, [insert(100, null, null)], policy)).toMatchObject({ pending: 3, rejected: 0 });
  });

  it("does not count operations that only wait for others in the same update", () => {
    const writer = new RgaDocument(2);
    const ops = [writer.localInsert(0, "a"), writer.localInsert(1, "b")];
    const doc = new RgaDocument(0);
    const result = send(doc, ops.reverse(), { ...POLICY, maxPending: 0 });
    expect(result).toMatchObject({ pending: 0, rejected: 0 });
    expect(doc.getText()).toBe("ab");
  });

  it("checks an operation that was buffered first and became ready later", () => {
    const doc = server("abc");
    // Waits for (2,0), and its origins are the wrong way round.
    expect(send(doc, [insert(1, id(1, 2), id(1, 0))]).pending).toBe(1);
    const result = send(doc, [insert(0, id(1, 2), null, "y")]);
    expect(result).toMatchObject({ pending: 0, rejected: 1 });
    expect(doc.getText()).toBe("abcy");
    sound(doc);
  });

  it("limits size and declared tombstones, and rejects unreadable bytes whole", () => {
    const doc = server("abc");
    const ghost: Operation = { ...insert(0, null, null, ""), tombstone: 11 } as Operation;
    expect(send(doc, [ghost], { ...POLICY, maxTombstoneLength: 10 }).rejected).toBe(1);
    expect(() => send(doc, [insert(0, null, null)], { ...POLICY, maxBytes: 3 })).toThrow(
      DecodeError,
    );
    expect(() => doc.applyUntrustedUpdate(Uint8Array.of(9, 9, 9), POLICY)).toThrow(DecodeError);
    expect(doc.getText()).toBe("abc");
  });

  it("accepts everything honest editors produce, emoji included", async () => {
    const edit = fc.record({
      who: fc.constantFrom(0, 1),
      at: fc.nat(40),
      text: fc.constantFrom("a", "bc", "😀", " \n", ""),
      cut: fc.nat(3),
      sync: fc.boolean(),
    });
    await fc.assert(
      fc.property(fc.array(edit, { maxLength: 60 }), (edits) => {
        const doc = new RgaDocument(0);
        const editors = [new RgaDocument(1), new RgaDocument(2)] as const;
        const policy = { allowedClients: new Set([1, 2]) };
        const push = (from: RgaDocument) => {
          const diff = from.encodeStateAsUpdate(doc.encodeStateVector());
          expect(doc.applyUntrustedUpdate(diff, policy)).toMatchObject({ rejected: 0, pending: 0 });
          from.applyUpdate(doc.encodeStateAsUpdate(from.encodeStateVector()));
        };
        for (const { who, at, text, cut, sync } of edits) {
          const editor = editors[who as 0 | 1];
          try {
            const index = at % (editor.length + 1);
            if (text) editor.localInsert(index, text);
            else editor.localDelete(index, Math.min(cut, editor.length - index));
          } catch (error) {
            if (!(error instanceof RangeError)) throw error; // landed inside an emoji
          }
          if (sync) push(editor);
        }
        push(editors[0]);
        push(editors[1]);
        push(editors[0]);
        expect(editors[0].getText()).toBe(doc.getText());
        expect(editors[1].getText()).toBe(doc.getText());
        sound(doc);
      }),
      { numRuns: 300 },
    );
  });

  it("stays structurally valid under random hostile operations", async () => {
    const anyId = fc.record({ client: fc.constantFrom(1, 2, 3), clock: fc.nat(12) });
    const origin = fc.option(anyId, { nil: null });
    const op: fc.Arbitrary<Operation> = fc.oneof(
      fc
        .record({
          at: fc.nat(12),
          originLeft: origin,
          originRight: origin,
          content: fc.constantFrom("x", "yz", "😀"),
        })
        .map(({ at, originLeft, originRight, content }) =>
          insert(at, originLeft, originRight, content),
        ),
      fc
        .record({
          client: fc.constantFrom(1, 2),
          clock: fc.nat(12),
          length: fc.integer({ min: 1, max: 5 }),
        })
        .map(({ client, clock, length }) => remove(client, clock, length)),
    );
    await fc.assert(
      fc.property(fc.array(fc.array(op, { maxLength: 6 }), { maxLength: 12 }), (updates) => {
        const doc = server("ab😀cd");
        for (const ops of updates) {
          send(doc, ops, { ...POLICY, maxPending: 5 });
          expect(doc.pendingCount).toBeLessThanOrEqual(5);
          sound(doc);
        }
        // A fresh replica that syncs from the server must see what the server sees.
        const fresh = new RgaDocument(8);
        fresh.applyUpdate(doc.encodeStateAsUpdate());
        expect(fresh.getText()).toBe(doc.getText());
        fresh.validate();
      }),
      { numRuns: 3000 },
    );
  });
});

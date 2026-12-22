import { describe, expect, it } from "vitest";
import { RgaDocument } from "./index.js";
import type { InsertOp, Operation } from "./index.js";

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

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

function shape(doc: RgaDocument) {
  return doc.blocks().map((b) => ({
    id: `${b.id.client}:${b.id.clock}`,
    text: b.content,
    length: b.length,
    deleted: b.deleted,
  }));
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}

describe("concurrent inserts", () => {
  it("orders two inserts at the same spot by client id on both replicas", () => {
    const a = new RgaDocument(1);
    const b = new RgaDocument(2);
    const opA = a.localInsert(0, "x");
    const opB = b.localInsert(0, "y");
    a.applyRemoteOp(opB);
    b.applyRemoteOp(opA);
    expect(a.getText()).toBe("xy");
    expect(b.getText()).toBe("xy");
    expect(signature(a)).toEqual(signature(b));
    a.validate();
    b.validate();
  });

  it("gives the same result for every arrival order of three concurrent inserts", () => {
    const ops = [1, 2, 3].map((client) =>
      new RgaDocument(client).localInsert(0, "abc"[client - 1] ?? "?"),
    );
    const results = permutations(ops).map((order) => {
      const doc = new RgaDocument(99);
      for (const op of order) doc.applyRemoteOp(op);
      doc.validate();
      return { text: doc.getText(), sig: signature(doc).join(",") };
    });
    expect(new Set(results.map((r) => r.text))).toEqual(new Set(["abc"]));
    expect(new Set(results.map((r) => r.sig)).size).toBe(1);
  });

  it("keeps a reply glued to its parent however the three ops arrive", () => {
    // p (client 1) and y (client 3) both go right after "[". q (client 2) is typed after p.
    const base = new RgaDocument(9).localInsert(0, "[]");
    const a = new RgaDocument(1);
    const b = new RgaDocument(2);
    const c = new RgaDocument(3);
    for (const doc of [a, b, c]) doc.applyRemoteOp(base);
    const p = a.localInsert(1, "p");
    b.applyRemoteOp(p);
    const q = b.localInsert(2, "q");
    const y = c.localInsert(1, "y");

    const results = permutations<Operation>([p, q, y]).map((order) => {
      const doc = new RgaDocument(99);
      doc.applyRemoteOp(base);
      for (const op of order) doc.applyRemoteOp(op);
      doc.validate();
      expect(doc.pendingCount).toBe(0);
      return { text: doc.getText(), sig: signature(doc).join(",") };
    });
    expect(new Set(results.map((r) => r.text))).toEqual(new Set(["[pqy]"]));
    expect(new Set(results.map((r) => r.sig)).size).toBe(1);
  });

  it("keeps each replica's forward-typed word contiguous (hand-built, three typists)", () => {
    const seed = new RgaDocument(100).localInsert(0, "[]");
    const words = ["AAAA", "BBBB", "CCCC"];
    const docs = words.map((_, i) => {
      const doc = new RgaDocument(i + 1);
      doc.applyRemoteOp(seed);
      return doc;
    });
    const emitted = docs.map((doc, i) =>
      [...must(words[i])].map((ch, k) => doc.localInsert(1 + k, ch)),
    );

    docs.forEach((doc, i) => {
      emitted.forEach((ops, j) => {
        if (i !== j) doc.applyRemoteOp([...ops].reverse()); // worst-case order: backwards
      });
    });
    const texts = docs.map((d) => d.getText());
    expect(new Set(texts)).toEqual(new Set(["[AAAABBBBCCCC]"]));
    for (const doc of docs) {
      expect(signature(doc)).toEqual(signature(must(docs[0])));
      doc.validate();
    }
  });

  it("converges when one replica deletes a character the other inserts next to", () => {
    const a = new RgaDocument(1);
    const b = new RgaDocument(2);
    b.applyRemoteOp(a.localInsert(0, "abc"));

    const del = a.localDelete(1, 1); // remove "b"
    const ins = b.localInsert(1, "X"); // insert between "a" and "b"
    a.applyRemoteOp(ins);
    b.applyRemoteOp(del);

    expect(a.getText()).toBe("aXc");
    expect(b.getText()).toBe("aXc");
    expect(signature(a)).toEqual(signature(b));
    a.validate();
    b.validate();
  });

  it("splits at originLeft when the receiver's block has grown past what the sender saw", () => {
    // Client 1 types "hello" one key at a time. Client 0 sees only "he" and appends "X".
    const typist = new RgaDocument(1);
    const keystrokes = [..."hello"].map((ch, i) => typist.localInsert(i, ch));
    const other = new RgaDocument(0);
    other.applyRemoteOp(keystrokes.slice(0, 2));
    const x = other.localInsert(2, "X"); // originLeft = the "e", originRight = null

    typist.applyRemoteOp(x); // typist holds ONE block "hello"; X must split it after "he"
    other.applyRemoteOp(keystrokes.slice(2));

    expect(typist.getText()).toBe("heXllo"); // client 0 < client 1, so X goes first
    expect(other.getText()).toBe("heXllo");
    expect(signature(typist)).toEqual(signature(other));
    typist.validate();
    other.validate();
  });

  it("splits a block when a remote insert lands in the middle of it", () => {
    const a = new RgaDocument(1);
    const b = new RgaDocument(2);
    b.applyRemoteOp(a.localInsert(0, "hello"));
    const ins = b.localInsert(2, "XY");
    a.applyRemoteOp(ins);
    expect(a.getText()).toBe("heXYllo");
    expect(shape(a)).toEqual([
      { id: "1:0", text: "he", length: 2, deleted: false },
      { id: "2:0", text: "XY", length: 2, deleted: false },
      { id: "1:2", text: "llo", length: 3, deleted: false },
    ]);
    a.validate();
  });
});

describe("causal buffering", () => {
  it("buffers out-of-order operations and releases them once dependencies arrive", () => {
    const author = new RgaDocument(1);
    const ops: InsertOp[] = [..."hello"].map((ch, i) => author.localInsert(i, ch));

    const replica = new RgaDocument(2);
    for (const op of ops.slice(1).reverse()) replica.applyRemoteOp(op);
    expect(replica.getText()).toBe("");
    expect(replica.pendingCount).toBe(4);

    const result = replica.applyRemoteOp(must(ops[0]));
    expect(result).toEqual({ applied: 5, duplicates: 0, pending: 0 });
    expect(replica.getText()).toBe("hello");
    expect(shape(replica)).toEqual([{ id: "1:0", text: "hello", length: 5, deleted: false }]);
    replica.validate();
  });

  it("buffers an insert that depends on another client's character", () => {
    const a = new RgaDocument(1);
    const b = new RgaDocument(2);
    const base = a.localInsert(0, "ab");
    b.applyRemoteOp(base);
    const reply = b.localInsert(1, "X");

    const c = new RgaDocument(3);
    c.applyRemoteOp(reply); // depends on client 1's "ab"
    expect(c.getText()).toBe("");
    expect(c.pendingCount).toBe(1);
    c.applyRemoteOp(base);
    expect(c.getText()).toBe("aXb");
    expect(c.pendingCount).toBe(0);
    c.validate();
  });

  it("buffers an insert whose only missing dependency is its originRight", () => {
    const a = new RgaDocument(1);
    const base = a.localInsert(0, "ab");
    const b = new RgaDocument(2);
    b.applyRemoteOp(base);
    const atStart = b.localInsert(0, "X"); // originLeft = null, originRight = the "a" of client 1

    const c = new RgaDocument(3);
    c.applyRemoteOp(atStart);
    expect(c.getText()).toBe("");
    expect(c.pendingCount).toBe(1);
    c.applyRemoteOp(base);
    expect(c.getText()).toBe("Xab");
    expect(c.pendingCount).toBe(0);
    c.validate();
  });

  it("buffers a delete that arrives before the insert it targets", () => {
    const a = new RgaDocument(1);
    const insert = a.localInsert(0, "abc");
    const del = a.localDelete(1, 1);

    const b = new RgaDocument(2);
    b.applyRemoteOp(del);
    expect(b.pendingCount).toBe(1);
    b.applyRemoteOp(insert);
    expect(b.getText()).toBe("ac");
    expect(b.pendingCount).toBe(0);
    b.validate();
  });

  it("applies the integrated part of a delete range and buffers the rest", () => {
    const a = new RgaDocument(1);
    const first = a.localInsert(0, "ab");
    const second = a.localInsert(2, "cd");
    const del = a.localDelete(0, 4);

    const b = new RgaDocument(2);
    b.applyRemoteOp(first);
    b.applyRemoteOp(del);
    expect(b.getText()).toBe("");
    expect(b.pendingCount).toBe(1);
    b.applyRemoteOp(second);
    expect(b.getText()).toBe("");
    expect(b.pendingCount).toBe(0);
    b.validate();
  });

  it("drains a very long reversed dependency chain without recursion", () => {
    const author = new RgaDocument(1);
    const ops: InsertOp[] = [];
    for (let i = 0; i < 40_000; i++) ops.push(author.localInsert(i, "x"));

    const replica = new RgaDocument(2);
    for (let i = ops.length - 1; i >= 1; i--) replica.applyRemoteOp(must(ops[i]));
    expect(replica.pendingCount).toBe(39_999);
    replica.applyRemoteOp(must(ops[0]));
    expect(replica.length).toBe(40_000);
    expect(replica.pendingCount).toBe(0);
  });

  it("drains a long cross-client ping-pong chain delivered in reverse", () => {
    const a = new RgaDocument(1);
    const b = new RgaDocument(2);
    const ops: InsertOp[] = [];
    for (let i = 0; i < 3_000; i++) {
      const author = i % 2 === 0 ? a : b;
      const other = i % 2 === 0 ? b : a;
      const op = author.localInsert(author.length, i % 2 === 0 ? "a" : "b");
      other.applyRemoteOp(op);
      ops.push(op);
    }
    const c = new RgaDocument(3);
    for (const op of [...ops].reverse()) c.applyRemoteOp(op);
    expect(c.pendingCount).toBe(0);
    expect(c.getText()).toBe(a.getText());
  });
});

describe("idempotency", () => {
  it("ignores an insert it has already integrated", () => {
    const a = new RgaDocument(1);
    const op = a.localInsert(0, "hi");
    const b = new RgaDocument(2);
    expect(b.applyRemoteOp(op)).toEqual({ applied: 1, duplicates: 0, pending: 0 });
    expect(b.applyRemoteOp(op)).toEqual({ applied: 0, duplicates: 1, pending: 0 });
    expect(b.getText()).toBe("hi");
    expect(b.stateVector().get(1)).toBe(2);
  });

  it("trims a partially overlapping insert to its new suffix", () => {
    const doc = new RgaDocument(9);
    const head: InsertOp = {
      type: "insert",
      id: { client: 7, clock: 0 },
      originLeft: null,
      originRight: null,
      content: "ab",
    };
    const whole: InsertOp = { ...head, content: "abcd" };

    expect(doc.applyRemoteOp(head)).toEqual({ applied: 1, duplicates: 0, pending: 0 });
    expect(doc.applyRemoteOp(whole)).toEqual({ applied: 1, duplicates: 0, pending: 0 });
    expect(doc.getText()).toBe("abcd");
    expect(shape(doc)).toEqual([{ id: "7:0", text: "abcd", length: 4, deleted: false }]);
    expect(doc.stateVector().get(7)).toBe(4);
    doc.validate();
  });

  it("ignores its own operations when they are echoed back", () => {
    const doc = new RgaDocument(1);
    const op = doc.localInsert(0, "hi");
    expect(doc.applyRemoteOp(op).duplicates).toBe(1);
    expect(doc.getText()).toBe("hi");
  });

  it("applying the same delete twice changes nothing the second time", () => {
    const a = new RgaDocument(1);
    const insert = a.localInsert(0, "hello");
    const del = a.localDelete(1, 3);

    const b = new RgaDocument(2);
    b.applyRemoteOp([insert, del]);
    const before = signature(b);
    b.applyRemoteOp(del);
    expect(b.getText()).toBe("ho");
    expect(signature(b)).toEqual(before);
    expect(b.length).toBe(2);
    b.validate();
  });

  it("accepts a whole batch in any order and reaches the same state", () => {
    const a = new RgaDocument(1);
    const ops: Operation[] = [
      a.localInsert(0, "hello world"),
      a.localInsert(5, ","),
      a.localDelete(0, 2),
      a.localInsert(0, "J"),
    ];
    const reference = new RgaDocument(2);
    reference.applyRemoteOp(ops);

    for (const order of permutations(ops)) {
      const doc = new RgaDocument(3);
      doc.applyRemoteOp(order);
      expect(doc.pendingCount).toBe(0);
      expect(doc.getText()).toBe(a.getText());
      expect(signature(doc)).toEqual(signature(reference));
    }
  });
});

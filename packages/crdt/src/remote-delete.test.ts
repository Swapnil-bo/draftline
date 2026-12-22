import { describe, expect, it } from "vitest";
import { RgaDocument } from "./index.js";
import type { Operation } from "./index.js";

function shape(doc: RgaDocument) {
  return doc.blocks().map((b) => ({
    id: `${b.id.client}:${b.id.clock}`,
    text: b.content,
    length: b.length,
    deleted: b.deleted,
  }));
}

describe("remote deletes mirror local deletes", () => {
  it("splits a block on a sub-range delete and releases the text, exactly like the author", () => {
    const author = new RgaDocument(1);
    const ops: Operation[] = [author.localInsert(0, "hello"), author.localDelete(1, 3)];

    const replica = new RgaDocument(2);
    replica.applyRemoteOp(ops);
    expect(replica.getText()).toBe("ho");
    expect(shape(replica)).toEqual(shape(author));
    expect(shape(replica)).toEqual([
      { id: "1:0", text: "h", length: 1, deleted: false },
      { id: "1:1", text: "", length: 3, deleted: true },
      { id: "1:4", text: "o", length: 1, deleted: false },
    ]);
    replica.validate();
  });

  it("re-fuses adjacent tombstones after remote deletes, e.g. a backspaced run", () => {
    const author = new RgaDocument(1);
    const ops: Operation[] = [..."abc"].map((ch, i) => author.localInsert(i, ch));
    ops.push(author.localDelete(2, 1), author.localDelete(1, 1));

    const replica = new RgaDocument(2);
    replica.applyRemoteOp(ops);
    expect(replica.getText()).toBe("a");
    expect(shape(replica)).toEqual([
      { id: "1:0", text: "a", length: 1, deleted: false },
      { id: "1:1", text: "", length: 2, deleted: true },
    ]);
    replica.validate();
  });

  it("deleting a range that spans blocks of two clients tombstones all of it", () => {
    const a = new RgaDocument(1);
    const b = new RgaDocument(2);
    b.applyRemoteOp(a.localInsert(0, "abcd"));
    const mid = b.localInsert(2, "XY"); // abXYcd
    a.applyRemoteOp(mid);
    const del = a.localDelete(1, 4); // "bXYc" across two clients' blocks

    b.applyRemoteOp(del);
    expect(a.getText()).toBe("ad");
    expect(b.getText()).toBe("ad");
    expect(shape(a)).toEqual(shape(b));
    a.validate();
    b.validate();
  });

  it("keeps the visible length right when the same delete arrives repeatedly", () => {
    const a = new RgaDocument(1);
    const insert = a.localInsert(0, "hello world");
    const del = a.localDelete(0, 6);

    const b = new RgaDocument(2);
    b.applyRemoteOp(insert);
    for (let i = 0; i < 3; i++) b.applyRemoteOp(del);
    expect(b.getText()).toBe("world");
    expect(b.length).toBe(5);
    b.validate();
  });
});

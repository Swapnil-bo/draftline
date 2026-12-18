import { describe, expect, it } from "vitest";
import { Item } from "./item.js";

describe("Item", () => {
  const block = () =>
    new Item({ client: 3, clock: 10 }, null, { client: 1, clock: 0 }, "abc", 3, false);

  it("starts unlinked with its text and length", () => {
    const item = block();
    expect(item.prev).toBeNull();
    expect(item.next).toBeNull();
    expect(item.mergedAway).toBe(false);
    expect(item.content).toBe("abc");
    expect(item.length).toBe(3);
  });

  it("owns the clock range [clock, clock + length) and reports its last id", () => {
    expect(block().lastId).toEqual({ client: 3, clock: 12 });
  });

  it("releases its text when deleted but keeps its length and coordinates", () => {
    const item = block();
    item.markDeleted();
    expect(item.deleted).toBe(true);
    expect(item.content).toBe("");
    expect(item.length).toBe(3);
    expect(item.lastId).toEqual({ client: 3, clock: 12 });
  });
});

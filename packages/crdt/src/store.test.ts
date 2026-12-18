import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Item } from "./item.js";
import { ItemStore, findItemIndex } from "./store.js";

const block = (client: number, clock: number, length: number): Item =>
  new Item({ client, clock }, null, null, "x".repeat(length), length, false);

/** Shorten `left` to `offset` characters and return the tail, as a real block split does. */
function split(left: Item, offset: number): Item {
  const tail = block(left.id.client, left.id.clock + offset, left.length - offset);
  left.content = left.content.slice(0, offset);
  left.length = offset;
  return tail;
}

describe("ItemStore", () => {
  it("is empty at the start", () => {
    const store = new ItemStore();
    expect(store.nextClock(1)).toBe(0);
    expect(store.find({ client: 1, clock: 0 })).toBeUndefined();
    expect(store.items(1)).toEqual([]);
    expect(store.stateVector().size).toBe(0);
  });

  it("appends contiguous blocks and resolves every clock, including block boundaries", () => {
    const store = new ItemStore();
    const a = block(1, 0, 3);
    const b = block(1, 3, 5);
    const c = block(1, 8, 1);
    for (const item of [a, b, c]) store.append(item);

    expect(store.nextClock(1)).toBe(9);
    const owners = [a, a, a, b, b, b, b, b, c];
    owners.forEach((owner, clock) => {
      expect(store.find({ client: 1, clock })).toBe(owner);
    });
    expect(store.find({ client: 1, clock: 9 })).toBeUndefined();
  });

  it("keeps clients independent", () => {
    const store = new ItemStore();
    const one = block(1, 0, 4);
    const two = block(2, 0, 2);
    store.append(one);
    store.append(two);
    expect(store.find({ client: 1, clock: 3 })).toBe(one);
    expect(store.find({ client: 2, clock: 1 })).toBe(two);
    expect(store.find({ client: 2, clock: 2 })).toBeUndefined();
    expect(store.find({ client: 3, clock: 0 })).toBeUndefined();
  });

  it("rejects an append that would leave a clock gap or overlap", () => {
    const store = new ItemStore();
    store.append(block(1, 0, 3));
    expect(() => store.append(block(1, 4, 1))).toThrow(/gap/);
    expect(() => store.append(block(1, 2, 1))).toThrow(/gap/);
    expect(() => store.append(block(2, 5, 1))).toThrow(/gap/);
  });

  it("reports a state vector of next clocks", () => {
    const store = new ItemStore();
    store.append(block(5, 0, 4));
    store.append(block(5, 4, 6));
    store.append(block(2, 0, 3));
    expect([...store.stateVector()].sort((x, y) => x[0] - y[0])).toEqual([
      [2, 3],
      [5, 10],
    ]);
  });

  it("finds both halves after a block is split and re-fuses after a merge", () => {
    const store = new ItemStore();
    const whole = block(1, 0, 10);
    store.append(whole);

    const tail = split(whole, 4);
    store.insertAfter(whole, tail);
    expect(store.find({ client: 1, clock: 3 })).toBe(whole);
    expect(store.find({ client: 1, clock: 4 })).toBe(tail);
    expect(store.find({ client: 1, clock: 9 })).toBe(tail);
    expect(store.items(1)).toHaveLength(2);
    expect(store.nextClock(1)).toBe(10);

    store.remove(tail);
    whole.length += tail.length;
    expect(store.items(1)).toEqual([whole]);
    expect(store.find({ client: 1, clock: 9 })).toBe(whole);
  });

  it("adopts a whole client's blocks at once", () => {
    const store = new ItemStore();
    const items = [block(4, 0, 2), block(4, 2, 2)];
    store.adopt(4, items);
    expect(store.nextClock(4)).toBe(4);
    expect(store.find({ client: 4, clock: 3 })).toBe(items[1]);
  });

  it("binary search returns -1 outside the covered range", () => {
    const items = [block(1, 0, 2), block(1, 2, 2)];
    expect(findItemIndex(items, 0)).toBe(0);
    expect(findItemIndex(items, 3)).toBe(1);
    expect(findItemIndex(items, 4)).toBe(-1);
    expect(findItemIndex([], 0)).toBe(-1);
  });

  it("resolves every clock of every client correctly, before and after random splits (property)", async () => {
    const layout = fc.array(
      fc.array(fc.integer({ min: 1, max: 9 }), { minLength: 1, maxLength: 40 }),
      {
        minLength: 1,
        maxLength: 5,
      },
    );
    await fc.assert(
      fc.property(layout, fc.array(fc.nat(10_000), { maxLength: 30 }), (clients, splitPicks) => {
        const store = new ItemStore();
        const owner = new Map<string, Item>();
        const totals: number[] = [];

        clients.forEach((lengths, c) => {
          let clock = 0;
          for (const length of lengths) {
            const item = block(c, clock, length);
            store.append(item);
            for (let k = 0; k < length; k++) owner.set(`${c}:${clock + k}`, item);
            clock += length;
          }
          totals.push(clock);
        });

        const check = (): void => {
          clients.forEach((_, c) => {
            expect(store.nextClock(c)).toBe(totals[c]);
            for (let clock = 0; clock < (totals[c] ?? 0); clock++) {
              expect(store.find({ client: c, clock })).toBe(owner.get(`${c}:${clock}`));
            }
            expect(store.find({ client: c, clock: totals[c] ?? 0 })).toBeUndefined();
          });
        };
        check();

        // Split random blocks (only blocks longer than 1), updating the expected owners.
        for (const pick of splitPicks) {
          const c = pick % clients.length;
          const candidates = store.items(c).filter((item) => item.length > 1);
          const target = candidates[pick % Math.max(1, candidates.length)];
          if (target === undefined) continue;
          const offset = 1 + (pick % (target.length - 1));
          const tail = split(target, offset);
          store.insertAfter(target, tail);
          for (let k = 0; k < tail.length; k++) owner.set(`${c}:${tail.id.clock + k}`, tail);
        }
        check();
      }),
      { numRuns: 200, seed: 20261218 },
    );
  });
});

import { describe, expect, it } from "vitest";
import { MAX_CLIENT_ID, compareIDs, createID, idEquals, idToString } from "./index.js";
import { assertClientId } from "./id.js";

describe("ID helpers", () => {
  it("compares ids by value and treats null as the document edge", () => {
    expect(idEquals(createID(1, 5), createID(1, 5))).toBe(true);
    expect(idEquals(createID(1, 5), createID(1, 6))).toBe(false);
    expect(idEquals(createID(1, 5), createID(2, 5))).toBe(false);
    expect(idEquals(null, null)).toBe(true);
    expect(idEquals(null, createID(0, 0))).toBe(false);
    expect(idEquals(createID(0, 0), null)).toBe(false);
  });

  it("orders ids by client first, then clock", () => {
    const ids = [createID(2, 0), createID(1, 9), createID(1, 2), createID(0, 100)];
    expect([...ids].sort(compareIDs).map(idToString)).toEqual(["0:100", "1:2", "1:9", "2:0"]);
  });

  it("prints ids for diagnostics", () => {
    expect(idToString(createID(7, 42))).toBe("7:42");
    expect(idToString(null)).toBe("null");
  });

  it("accepts client ids in [0, 2^32 - 1] and rejects everything else", () => {
    expect(() => assertClientId(0)).not.toThrow();
    expect(() => assertClientId(MAX_CLIENT_ID)).not.toThrow();
    for (const bad of [-1, 1.5, MAX_CLIENT_ID + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => assertClientId(bad)).toThrow(RangeError);
    }
  });
});

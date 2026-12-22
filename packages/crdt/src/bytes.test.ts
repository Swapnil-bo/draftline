import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DecodeError, Decoder, Encoder, utf8Length } from "./bytes.js";

const encode = (write: (enc: Encoder) => void): Uint8Array => {
  const enc = new Encoder();
  write(enc);
  return enc.finish();
};

describe("varuint", () => {
  it("round-trips boundary values exactly, up to 2^53 - 1", () => {
    const values = [
      0,
      1,
      127,
      128,
      16383,
      16384,
      2 ** 31 - 1,
      2 ** 31,
      2 ** 32,
      2 ** 40 + 5,
      Number.MAX_SAFE_INTEGER,
    ];
    const dec = new Decoder(encode((e) => values.forEach((v) => e.writeVarUint(v))));
    for (const v of values) expect(dec.readVarUint()).toBe(v);
    dec.expectEnd();
  });

  it("uses the shortest LEB128 form", () => {
    const size = (v: number) => encode((e) => e.writeVarUint(v)).length;
    expect([size(0), size(127), size(128), size(16383), size(16384)]).toEqual([1, 1, 2, 2, 3]);
    expect(encode((e) => e.writeVarUint(300))).toEqual(Uint8Array.of(0xac, 0x02));
  });

  it("refuses to write negative, fractional or unsafe numbers", () => {
    for (const bad of [-1, 1.5, 2 ** 53, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new Encoder().writeVarUint(bad)).toThrow(RangeError);
    }
  });

  it("rejects truncated, over-long and too-large input with DecodeError", () => {
    const read = (bytes: number[]) => () => new Decoder(Uint8Array.from(bytes)).readVarUint();
    expect(read([])).toThrow(DecodeError);
    expect(read([0x80])).toThrow(DecodeError);
    expect(read(new Array<number>(9).fill(0xff))).toThrow(DecodeError);
    expect(read([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x10])).toThrow(/2\^53/); // exactly 2^53
  });
});

describe("strings", () => {
  const samples = ["", "ascii", "héllo wörld", "日本語のテキスト", "😀🎉 mixed ✓", "\uFEFFbom"];

  it("round-trips multi-byte text and emoji, including a leading BOM", () => {
    const dec = new Decoder(encode((e) => samples.forEach((s) => e.writeString(s))));
    for (const s of samples) expect(dec.readString()).toBe(s);
    dec.expectEnd();
  });

  it("computes the same byte length as the platform UTF-8 encoder (property)", async () => {
    await fc.assert(
      fc.property(fc.string({ unit: "binary", maxLength: 40 }), (text) => {
        expect(utf8Length(text)).toBe(new TextEncoder().encode(text).length);
      }),
      { numRuns: 500, seed: 20261218 },
    );
  });

  it("rejects a length that runs past the end, and invalid UTF-8", () => {
    const read = (bytes: number[]) => () => new Decoder(Uint8Array.from(bytes)).readString();
    expect(read([5, 0x61])).toThrow(DecodeError);
    expect(read([2, 0xc3, 0x28])).toThrow(/UTF-8/);
  });
});

describe("framing", () => {
  it("grows its buffer well past the initial capacity without corrupting data", () => {
    const long = "abc😀".repeat(2000);
    const dec = new Decoder(
      encode((e) => {
        for (let i = 0; i < 500; i++) e.writeVarUint(i * 1000);
        e.writeString(long);
      }),
    );
    for (let i = 0; i < 500; i++) expect(dec.readVarUint()).toBe(i * 1000);
    expect(dec.readString()).toBe(long);
    dec.expectEnd();
  });

  it("rejects counts that cannot fit, and unread trailing bytes", () => {
    expect(() => new Decoder(Uint8Array.of(100, 1, 2)).readCount(1)).toThrow(DecodeError);
    expect(new Decoder(Uint8Array.of(2, 1, 2)).readCount(1)).toBe(2);
    expect(() => new Decoder(Uint8Array.of(0)).expectEnd()).toThrow(/trailing/);
  });

  it("round-trips any mixed sequence of values (property)", async () => {
    const field = fc.oneof(
      fc.record({ kind: fc.constant("byte" as const), value: fc.integer({ min: 0, max: 255 }) }),
      fc.record({ kind: fc.constant("uint" as const), value: fc.maxSafeNat() }),
      fc.record({ kind: fc.constant("text" as const), value: fc.string({ unit: "grapheme" }) }),
    );
    await fc.assert(
      fc.property(fc.array(field, { maxLength: 50, size: "max" }), (fields) => {
        const dec = new Decoder(
          encode((e) => {
            for (const f of fields) {
              if (f.kind === "byte") e.writeUint8(f.value);
              else if (f.kind === "uint") e.writeVarUint(f.value);
              else e.writeString(f.value);
            }
          }),
        );
        for (const f of fields) {
          if (f.kind === "byte") expect(dec.readUint8()).toBe(f.value);
          else if (f.kind === "uint") expect(dec.readVarUint()).toBe(f.value);
          else expect(dec.readString()).toBe(f.value);
        }
        dec.expectEnd();
      }),
      { numRuns: 300, seed: 20261218 },
    );
  });
});

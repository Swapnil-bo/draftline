import { Decoder, Encoder } from "@draftline/crdt";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  ProtocolError,
  decodeFrame,
  decodeJson,
  encodeFrame,
  encodeJson,
  errorCodeSchema,
} from "./protocol.js";
import type { Frame } from "./protocol.js";
import { clientPresenceSchema, serverPresenceSchema } from "./presence.js";

const bytes = (...values: number[]) => Uint8Array.from(values);

describe("frames on the wire", () => {
  it("pins the exact bytes of every frame type", () => {
    expect(encodeFrame({ type: "sync-step-1", stateVector: bytes(9, 9) })).toEqual(bytes(0, 9, 9));
    expect(
      encodeFrame({
        type: "sync-step-2",
        clientId: 300,
        stateVector: bytes(1, 2),
        update: bytes(3),
      }),
    ).toEqual(bytes(1, 0xac, 0x02, 2, 1, 2, 3));
    expect(encodeFrame({ type: "update", update: bytes(7) })).toEqual(bytes(2, 7));
    expect(encodeFrame({ type: "awareness", payload: bytes(8) })).toEqual(bytes(3, 8));
    expect(encodeFrame({ type: "error", code: "REVOKED", message: "no" })[0]).toBe(4);
  });

  it("round-trips every frame type", () => {
    const frames: Frame[] = [
      { type: "sync-step-1", stateVector: bytes(0) },
      { type: "sync-step-2", clientId: 0xffff_ffff, stateVector: bytes(0), update: bytes(0, 0) },
      { type: "update", update: new Uint8Array(100_000).fill(5) },
      { type: "awareness", payload: encodeJson({ cursor: null }) },
      { type: "error", code: "PERMISSION_DENIED", message: "viewers cannot edit" },
    ];
    for (const frame of frames) expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
  });

  it("returns copies, so reusing a network buffer cannot change a decoded frame", () => {
    const wire = encodeFrame({ type: "update", update: bytes(1, 2, 3) });
    const frame = decodeFrame(wire);
    wire.fill(0);
    expect(frame).toEqual({ type: "update", update: bytes(1, 2, 3) });
  });

  it("rejects empty, unknown, truncated, out-of-range and oversized frames", () => {
    const rejected = [
      bytes(), // nothing
      bytes(5, 1), // unknown type
      bytes(0), // sync-step-1 without a body
      bytes(2), // update without a body
      bytes(1, 1, 5, 1), // state vector longer than the frame
      bytes(1, 1, 1, 0), // no update after the state vector
      bytes(1, 0x80, 0x80, 0x80, 0x80, 0x10, 0, 1), // clientId = 2^32
      bytes(4, 123), // broken JSON
    ];
    for (const wire of rejected) expect(() => decodeFrame(wire)).toThrow(ProtocolError);
    expect(() => decodeFrame(bytes(2, 1, 2, 3), 3)).toThrow(/too large/);
  });

  it("accepts only known error codes with no extra fields", () => {
    const error = (body: unknown) => Uint8Array.from([4, ...encodeJson(body)]);
    expect(() => decodeFrame(error({ code: "NOPE", message: "x" }))).toThrow(ProtocolError);
    expect(() => decodeFrame(error({ code: "REVOKED", message: "x", admin: true }))).toThrow(
      ProtocolError,
    );
    expect(errorCodeSchema.options).toContain("REVOKED");
  });

  it("throws nothing but ProtocolError on arbitrary bytes (property)", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64, size: "max" }), (wire) => {
        try {
          const frame = decodeFrame(wire);
          expect(decodeFrame(encodeFrame(frame))).toEqual(frame);
        } catch (error) {
          expect(error).toBeInstanceOf(ProtocolError);
        }
      }),
      { numRuns: 3000, seed: 20261218 },
    );
  });

  it("builds on the CRDT's byte codec: raw bytes round-trip without a length prefix", () => {
    const enc = new Encoder();
    enc.writeBytes(bytes(1, 2, 3));
    const dec = new Decoder(enc.finish());
    expect(dec.readBytes(2)).toEqual(bytes(1, 2));
    expect(dec.remaining).toBe(1);
    expect(() => dec.readBytes(2)).toThrow();
  });
});

describe("presence payloads", () => {
  const anchor = { itemId: { client: 1, clock: 4 }, assoc: 1 as const };

  it("lets a client send only its cursor, never an identity", () => {
    const read = (value: unknown) => decodeJson(encodeJson(value), clientPresenceSchema);
    expect(read({ cursor: { anchor, head: anchor } })).toEqual({
      cursor: { anchor, head: anchor },
    });
    expect(read({ cursor: null })).toEqual({ cursor: null });
    expect(() => read({ cursor: null, displayName: "Admin" })).toThrow(ProtocolError);
    expect(() => read({ cursor: { anchor: { itemId: null, assoc: 0 }, head: anchor } })).toThrow(
      ProtocolError,
    );
  });

  it("describes what the server relays, with identity attached", () => {
    expect(
      serverPresenceSchema.safeParse({
        clientId: 3,
        userId: null,
        displayName: "Guest",
        online: true,
        cursor: null,
      }).success,
    ).toBe(true);
  });
});

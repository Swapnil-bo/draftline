/**
 * Draftline's WebSocket protocol. Every message is ONE binary frame: a type byte, then a body.
 *
 *   0x00 SYNC_STEP_1  client -> server   stateVector
 *   0x01 SYNC_STEP_2  server -> client   clientId, stateVectorLength, stateVector, update
 *   0x02 UPDATE       both directions    update
 *   0x03 AWARENESS    both directions    UTF-8 JSON (see presence.ts)
 *   0x04 ERROR        server -> client   UTF-8 JSON {code, message}
 *
 * clientId is the CRDT replica id the server assigns to this session; lengths are varuints.
 */
import { DecodeError, Decoder, Encoder, MAX_CLIENT_ID } from "@draftline/crdt";
import { z } from "zod";

export const FrameType = {
  SyncStep1: 0x00,
  SyncStep2: 0x01,
  Update: 0x02,
  Awareness: 0x03,
  Error: 0x04,
} as const;

export const errorCodeSchema = z.enum([
  "PERMISSION_DENIED",
  "REVOKED",
  "RATE_LIMITED",
  "BAD_FRAME",
  "INVALID_UPDATE",
  "SERVER_SHUTDOWN",
]);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

/** WebSocket close codes (4000-4999 are reserved for applications). */
export const CloseCode = {
  GoingAway: 1001,
  MessageTooBig: 1009,
  BadFrame: 4400,
  AccessRevoked: 4003,
  RateLimited: 4029,
  SlowConsumer: 4008,
} as const;

/** Largest frame the server accepts from a client. Server-to-client syncs may be larger. */
export const MAX_CLIENT_FRAME_BYTES = 1024 * 1024;

export type Frame =
  | { readonly type: "sync-step-1"; readonly stateVector: Uint8Array }
  | {
      readonly type: "sync-step-2";
      readonly clientId: number;
      readonly stateVector: Uint8Array;
      readonly update: Uint8Array;
    }
  | { readonly type: "update"; readonly update: Uint8Array }
  | { readonly type: "awareness"; readonly payload: Uint8Array }
  | { readonly type: "error"; readonly code: ErrorCode; readonly message: string };

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

const errorBodySchema = z.strictObject({ code: errorCodeSchema, message: z.string().max(500) });
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** Parse a UTF-8 JSON body against a schema. */
export function decodeJson<T>(bytes: Uint8Array, schema: z.ZodType<T>): T {
  let value: unknown;
  try {
    value = JSON.parse(textDecoder.decode(bytes));
  } catch {
    throw new ProtocolError("body is not valid UTF-8 JSON");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ProtocolError("body does not match its schema");
  return parsed.data;
}

export function encodeJson(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value));
}

export function encodeFrame(frame: Frame): Uint8Array {
  const enc = new Encoder();
  switch (frame.type) {
    case "sync-step-1":
      enc.writeUint8(FrameType.SyncStep1);
      enc.writeBytes(frame.stateVector);
      break;
    case "sync-step-2":
      enc.writeUint8(FrameType.SyncStep2);
      enc.writeVarUint(frame.clientId);
      enc.writeVarUint(frame.stateVector.length);
      enc.writeBytes(frame.stateVector);
      enc.writeBytes(frame.update);
      break;
    case "update":
      enc.writeUint8(FrameType.Update);
      enc.writeBytes(frame.update);
      break;
    case "awareness":
      enc.writeUint8(FrameType.Awareness);
      enc.writeBytes(frame.payload);
      break;
    case "error":
      enc.writeUint8(FrameType.Error);
      enc.writeBytes(encodeJson({ code: frame.code, message: frame.message }));
      break;
  }
  return enc.finish();
}

/**
 * Parse one frame. Throws ProtocolError for anything malformed; it never guesses. The CRDT bytes
 * inside are NOT decoded here: the engine validates them when they are applied.
 */
export function decodeFrame(bytes: Uint8Array, maxBytes = Number.MAX_SAFE_INTEGER): Frame {
  if (bytes.length > maxBytes) throw new ProtocolError("frame is too large");
  const dec = new Decoder(bytes);
  try {
    const type = dec.readUint8();
    const rest = (): Uint8Array => {
      if (dec.remaining === 0) throw new ProtocolError("frame has no body");
      return dec.readBytes(dec.remaining);
    };
    switch (type) {
      case FrameType.SyncStep1:
        return { type: "sync-step-1", stateVector: rest() };
      case FrameType.SyncStep2: {
        const clientId = dec.readVarUint();
        if (clientId > MAX_CLIENT_ID) throw new ProtocolError("clientId out of range");
        const stateVector = dec.readBytes(dec.readVarUint());
        return { type: "sync-step-2", clientId, stateVector, update: rest() };
      }
      case FrameType.Update:
        return { type: "update", update: rest() };
      case FrameType.Awareness:
        return { type: "awareness", payload: rest() };
      case FrameType.Error:
        return { type: "error", ...decodeJson(rest(), errorBodySchema) };
      default:
        throw new ProtocolError(`unknown frame type 0x${type.toString(16)}`);
    }
  } catch (error) {
    if (error instanceof DecodeError) throw new ProtocolError(error.message);
    throw error;
  }
}

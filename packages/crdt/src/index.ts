export const PACKAGE_NAME = "@draftline/crdt" as const;

export { RgaDocument } from "./document.js";
export { MAX_CLIENT_ID, compareIDs, createID, idEquals, idToString } from "./id.js";
export type { ID } from "./id.js";
export type {
  ApplyResult,
  BlockSnapshot,
  DeleteOp,
  DeleteRange,
  InsertOp,
  Operation,
} from "./ops.js";
export type { StateVector } from "./state-vector.js";
export { DecodeError } from "./bytes.js";
export { decodeStateVector, decodeUpdate, encodeOperations, encodeStateVector } from "./codec.js";
export type { DecodedUpdate } from "./codec.js";
export { insertLength } from "./ops.js";
export { DEFAULT_LIMITS } from "./policy.js";
export type { UntrustedResult, UpdatePolicy } from "./policy.js";
export type { RelativePosition } from "./ops.js";
export { Decoder, Encoder } from "./bytes.js";

export const PACKAGE_NAME = "@draftline/crdt" as const;

export { MAX_CLIENT_ID, compareIDs, createID, idEquals, idToString } from "./id.js";
export type { ID } from "./id.js";
export type { StateVector } from "./state-vector.js";

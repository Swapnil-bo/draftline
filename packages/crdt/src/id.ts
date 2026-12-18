/**
 * Globally unique identifier of ONE character (UTF-16 code unit) in the document.
 *
 * `client` is a compact integer replica id; `clock` is a per-client counter that increases by
 * exactly one for every character that client ever inserts. An RLE block with id (c, k) and
 * length n therefore owns the ids (c, k) .. (c, k + n - 1).
 */
export interface ID {
  readonly client: number;
  readonly clock: number;
}

/** Client ids must fit an unsigned 32-bit varint (binary wire format, Part 5). */
export const MAX_CLIENT_ID = 0xffff_ffff;

export function createID(client: number, clock: number): ID {
  return { client, clock };
}

export function idEquals(a: ID | null, b: ID | null): boolean {
  if (a === b) return true;
  return a !== null && b !== null && a.client === b.client && a.clock === b.clock;
}

/** Total order on ids: by client, then by clock. */
export function compareIDs(a: ID, b: ID): number {
  return a.client !== b.client ? a.client - b.client : a.clock - b.clock;
}

export function idToString(id: ID | null): string {
  return id === null ? "null" : `${id.client}:${id.clock}`;
}

export function assertClientId(client: number): void {
  if (!Number.isInteger(client) || client < 0 || client > MAX_CLIENT_ID) {
    throw new RangeError(`clientId must be an integer in [0, ${MAX_CLIENT_ID}], got ${client}`);
  }
}

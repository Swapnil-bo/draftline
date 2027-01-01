/** Limits for `RgaDocument.applyUntrustedUpdate`. */
import type { ApplyResult } from "./ops.js";

export const DEFAULT_LIMITS = {
  /** Largest update accepted, in bytes. */
  maxBytes: 4 * 1024 * 1024,
  /** Most operations that may wait for missing dependencies, per document. */
  maxPending: 1000,
  /** Most already-deleted characters one update may declare (they cost almost no bytes). */
  maxTombstoneLength: 5_000_000,
} as const;

export interface UpdatePolicy {
  /** Client ids the sender may create new characters under. */
  readonly allowedClients: ReadonlySet<number>;
  readonly maxBytes?: number;
  readonly maxPending?: number;
  readonly maxTombstoneLength?: number;
}

export interface UntrustedResult extends ApplyResult {
  /** Operations left out. Anything above zero means the sender is broken or hostile. */
  readonly rejected: number;
  /** The first reason, for logs. */
  readonly reason: string | null;
}

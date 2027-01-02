/** At most `max` unsuccessful sign-ins per key within the window. Kept in memory. */
const SWEEP_AT = 10_000;

export class LoginLimiter {
  readonly #attempts = new Map<string, number[]>();
  readonly #max: number;
  readonly #windowMs: number;
  readonly #now: () => number;

  constructor(max = 10, windowMs = 15 * 60 * 1000, now: () => number = Date.now) {
    this.#max = max;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  /** Records an attempt, or returns how many seconds to wait before making one. */
  attempt(key: string): number | null {
    const since = this.#now() - this.#windowMs;
    const recent = (this.#attempts.get(key) ?? []).filter((time) => time > since);
    if (recent.length >= this.#max) {
      return Math.ceil((recent[0]! - since) / 1000);
    }
    if (this.#attempts.size >= SWEEP_AT) this.#sweep(since);
    recent.push(this.#now());
    this.#attempts.set(key, recent);
    return null;
  }

  succeeded(key: string): void {
    this.#attempts.delete(key);
  }

  #sweep(since: number): void {
    for (const [key, times] of this.#attempts) {
      if (times.every((time) => time <= since)) this.#attempts.delete(key);
    }
  }
}

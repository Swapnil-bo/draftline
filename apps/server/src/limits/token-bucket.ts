/** Holds up to `burst` tokens and gains `rate` of them each second. */
import type { Rate } from "./defaults.js";

export class TokenBucket {
  readonly #limit: Rate;
  readonly #now: () => number;
  #tokens: number;
  #at: number;

  constructor(limit: Rate, now: () => number = () => performance.now()) {
    this.#limit = limit;
    this.#now = now;
    this.#tokens = limit.burst;
    this.#at = now();
  }

  /** Spends `cost` tokens, or nothing at all if there are not enough. */
  take(cost = 1): boolean {
    this.#refill();
    if (cost > this.#tokens) return false;
    this.#tokens -= cost;
    return true;
  }

  get full(): boolean {
    this.#refill();
    return this.#tokens >= this.#limit.burst;
  }

  #refill(): void {
    const now = this.#now();
    const gained = ((now - this.#at) / 1000) * this.#limit.rate;
    this.#tokens = Math.min(this.#limit.burst, this.#tokens + gained);
    this.#at = now;
  }
}

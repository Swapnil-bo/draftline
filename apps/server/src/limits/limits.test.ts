import { describe, expect, it, vi } from "vitest";
import { LoginLimiter } from "../auth/login-limiter.js";
import { deliver } from "./backpressure.js";
import { BucketStore } from "./buckets.js";
import { TokenBucket } from "./token-bucket.js";

describe("TokenBucket", () => {
  it("allows a burst, then refills at the rate, never beyond the burst", () => {
    let now = 0;
    const bucket = new TokenBucket({ rate: 2, burst: 3 }, () => now);
    expect([bucket.take(), bucket.take(), bucket.take(), bucket.take()]).toEqual([
      true,
      true,
      true,
      false,
    ]);
    now = 500;
    expect([bucket.take(), bucket.take()]).toEqual([true, false]);
    now = 60_000;
    expect(bucket.full).toBe(true);
    expect([bucket.take(4), bucket.take(3)]).toEqual([false, true]);
  });

  it("is forgotten only once it is full again", () => {
    let now = 0;
    const store = new BucketStore<{ bucket: TokenBucket }>();
    const make = () => ({ bucket: new TokenBucket({ rate: 1, burst: 1 }, () => now) });
    const spent = store.get("spent", make);
    spent.bucket.take();
    const idle = store.get("idle", make);
    for (let i = 0; i < 1000; i++) store.get(`other${i}`, make);
    expect(store.get("spent", make)).toBe(spent);
    expect(store.get("idle", make)).not.toBe(idle);
  });
});

describe("LoginLimiter", () => {
  it("blocks after the limit until the oldest attempt ages out", () => {
    let now = 1_000_000;
    const logins = new LoginLimiter(2, 10_000, () => now);
    expect(logins.attempt("a")).toBeNull();
    now += 4000;
    expect(logins.attempt("a")).toBeNull();
    expect(logins.attempt("a")).toBe(6);
    expect(logins.attempt("b")).toBeNull();
    now += 6000;
    expect(logins.attempt("a")).toBeNull();
    logins.succeeded("a");
    expect([logins.attempt("a"), logins.attempt("a")]).toEqual([null, null]);
  });
});

describe("backpressure", () => {
  const limits = { softBuffer: 100, hardBuffer: 1000 };
  const receiver = (bufferedAmount: number, allowance = 0) => ({
    socket: { readyState: 1 as const, bufferedAmount, send: vi.fn(), terminate: vi.fn() },
    allowance,
  });
  const frame = Uint8Array.of(1);

  it("drops presence first and everyone else's data never", () => {
    const slow = receiver(500);
    expect(deliver(slow, frame, limits, true)).toBe("dropped");
    expect(deliver(slow, frame, limits, false)).toBe("sent");
    expect(slow.socket.send).toHaveBeenCalledTimes(1);
    expect(deliver(receiver(100), frame, limits, true)).toBe("sent");
  });

  it("terminates above the hard limit", () => {
    const stuck = receiver(1001);
    expect(deliver(stuck, frame, limits, false)).toBe("terminated");
    expect(stuck.socket.terminate).toHaveBeenCalled();
    expect(stuck.socket.send).not.toHaveBeenCalled();
  });

  it("makes room for a large sync response until it has drained", () => {
    const syncing = receiver(5000, 5000);
    expect(deliver(syncing, frame, limits, false)).toBe("sent");
    syncing.socket.bufferedAmount = 50;
    deliver(syncing, frame, limits, false);
    expect(syncing.allowance).toBe(0);
  });
});

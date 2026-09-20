/**
 * Rate limiting tests (§10.5 max_mbps): token bucket math with an injected
 * clock, fake-timer waits, per-key isolation and LRU capping. No network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimiter, TokenBucket, mbpsToBytesPerSecond } from "../src/rate-limit.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("mbpsToBytesPerSecond", () => {
  it("converts mbps → bytes/sec as mbps*1e6/8", () => {
    expect(mbpsToBytesPerSecond(8)).toBe(1_000_000);
    expect(mbpsToBytesPerSecond(100)).toBe(12_500_000);
    expect(mbpsToBytesPerSecond(0.064)).toBeCloseTo(8000, 6);
  });

  it("rejects non-positive / non-finite rates", () => {
    expect(() => mbpsToBytesPerSecond(0)).toThrow(/positive/);
    expect(() => mbpsToBytesPerSecond(-1)).toThrow(/positive/);
    expect(() => mbpsToBytesPerSecond(Number.NaN)).toThrow(/positive/);
  });
});

describe("TokenBucket refill math (injected clock)", () => {
  it("starts full, refills at bytesPerSecond, caps at burst", () => {
    let t = 0;
    const bucket = new TokenBucket(1000, 1000, { now: () => t });
    expect(bucket.tryTake(1000, t)).toEqual({ ok: true, retryAfterMs: 0 });
    expect(bucket.tryTake(1, t).ok).toBe(false); // empty

    t = 500; // +500 tokens
    expect(bucket.tryTake(500, t)).toEqual({ ok: true, retryAfterMs: 0 });
    const denied = bucket.tryTake(1, t);
    expect(denied.ok).toBe(false);
    expect(denied.retryAfterMs).toBe(1); // 1 byte at 1000 B/s = 1ms

    t = 5_000; // long idle: refill capped at burst capacity, not 4.5s*rate
    expect(bucket.tryTake(1000, t).ok).toBe(true);
    expect(bucket.tryTake(1, t).ok).toBe(false);
  });

  it("reports retryAfterMs for the deficit", () => {
    let t = 0;
    const bucket = new TokenBucket(1000, 1000, { now: () => t });
    bucket.tryTake(1000, t);
    const r = bucket.tryTake(750, t);
    expect(r.ok).toBe(false);
    expect(r.retryAfterMs).toBe(750); // 750 bytes at 1000 B/s
    t = 300; // +300 tokens → deficit 450 → 450ms
    expect(bucket.tryTake(750, t).retryAfterMs).toBe(450);
  });

  it("honors a custom burst size", () => {
    let t = 0;
    const bucket = new TokenBucket(1000, 2000, { now: () => t }); // 2s burst
    expect(bucket.capacity).toBe(2000);
    expect(bucket.tryTake(2000, t).ok).toBe(true);
    expect(bucket.tryTake(1, t).ok).toBe(false);
    t = 1000; // refills 1000, NOT capped below burst
    expect(bucket.tryTake(1000, t).ok).toBe(true);
  });

  it("admits oversized takes (n > capacity) only from a full bucket, with bounded debt", () => {
    let t = 0;
    const bucket = new TokenBucket(100, 100, { now: () => t });
    expect(bucket.tryTake(500, t).ok).toBe(true); // full bucket → admitted, debt clamped to -100
    const after = bucket.tryTake(100, t);
    expect(after.ok).toBe(false);
    expect(after.retryAfterMs).toBe(2000); // recover debt 100 + refill 100 at 100 B/s
    t = 1999;
    expect(bucket.tryTake(500, t).ok).toBe(false);
    t = 2000; // tokens back to capacity
    expect(bucket.tryTake(500, t).ok).toBe(true);
  });

  it("never mints tokens when the clock moves backwards", () => {
    let t = 10_000;
    const bucket = new TokenBucket(1000, 1000, { now: () => t });
    bucket.tryTake(1000, t);
    t = 0; // fake-timer reset
    expect(bucket.tryTake(1, t).ok).toBe(false);
  });
});

describe("TokenBucket.reserve (waits)", () => {
  it("waits via the injected sleeper until tokens refill", async () => {
    let t = 0;
    const slept: number[] = [];
    const bucket = new TokenBucket(1000, 1000, {
      now: () => t,
      sleep: async (ms) => {
        slept.push(ms);
        t += ms; // the fake sleeper advances the fake clock
      },
    });
    bucket.tryTake(1000, t);
    await bucket.reserve(1000);
    expect(slept).toEqual([1000]);
    // oversized reserve chunks through the debt model
    await bucket.reserve(2500);
    expect(slept.length).toBeGreaterThan(1);
  });

  it("waits via fake timers with the default setTimeout sleeper", async () => {
    vi.useFakeTimers();
    const bucket = new TokenBucket(1000, 1000);
    bucket.tryTake(1000);
    const pending = bucket.reserve(1000);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe(true);
  });
});

describe("RateLimiter (per-key buckets, LRU cap)", () => {
  it("isolates keys and passes unknown keys through unlimited", () => {
    let t = 0;
    const limiter = new RateLimiter({ now: () => t });
    limiter.configure("job-a", 8); // 8 mbps = 1e6 B/s, burst 1e6
    expect(limiter.tryTake("job-a", 1_000_000, t).ok).toBe(true);
    expect(limiter.tryTake("job-a", 1, t).ok).toBe(false); // drained
    // job-b is untouched: still full, and job-a's drain did not affect it
    limiter.configure("job-b", 8);
    expect(limiter.tryTake("job-b", 1_000_000, t).ok).toBe(true);
    // unknown key → unlimited pass-through
    expect(limiter.tryTake("job-unknown", 999_999_999, t).ok).toBe(true);
  });

  it("refills per key independently over time", () => {
    let t = 0;
    const limiter = new RateLimiter({ now: () => t });
    limiter.configure("job-a", 8);
    limiter.configure("job-b", 8);
    limiter.tryTake("job-a", 1_000_000, t);
    t = 500; // +500k tokens for both
    expect(limiter.tryTake("job-a", 500_000, t).ok).toBe(true);
    expect(limiter.tryTake("job-b", 1_000_000, t).ok).toBe(true);
  });

  it("removes the bucket when the rate is cleared (null → unlimited)", () => {
    const limiter = new RateLimiter();
    limiter.configure("job-a", 8);
    expect(limiter.has("job-a")).toBe(true);
    limiter.configure("job-a", null);
    expect(limiter.has("job-a")).toBe(false);
    expect(limiter.tryTake("job-a", 1e12).ok).toBe(true);
  });

  it("caps keys with LRU eviction (least-recently-used goes first)", () => {
    let t = 0;
    const limiter = new RateLimiter({ maxKeys: 2, now: () => t });
    limiter.configure("a", 8);
    limiter.configure("b", 8);
    limiter.tryTake("a", 1, t); // touch "a" → LRU order becomes [b, a]
    limiter.configure("c", 8); // inserts c → evicts oldest ("b")
    expect(limiter.size).toBe(2);
    expect(limiter.has("a")).toBe(true);
    expect(limiter.has("b")).toBe(false); // evicted
    expect(limiter.has("c")).toBe(true);
    // evicted key falls back to unlimited until re-configured (documented caveat)
    expect(limiter.tryTake("b", 1e12, t).ok).toBe(true);
  });
});

/** T01 (#604) F-A04: LoginGuard unit invariants — client-isolated backoff,
 * bounded per-IP spray map, bounded wait queue with typed refusal and
 * leak-free slot handoff. No timing assertions. */
import { describe, expect, it } from "vitest";
import { LoginGuard, LoginQueueSaturatedError } from "../src/login-guard.ts";

describe("LoginGuard backoff", () => {
  it("engages after maxFailures and clears on success", () => {
    const guard = new LoginGuard({ maxFailures: 3, backoffMs: 10_000, maxBackoffMs: 60_000 });
    expect(guard.isAllowed("c1", "alice")).toBe(true);
    guard.recordFailure("c1", "alice");
    guard.recordFailure("c1", "alice");
    expect(guard.isAllowed("c1", "alice")).toBe(true); // below threshold
    guard.recordFailure("c1", "alice"); // third failure -> backoff
    expect(guard.isAllowed("c1", "alice")).toBe(false);
    guard.recordSuccess("c1", "alice");
    expect(guard.isAllowed("c1", "alice")).toBe(true);
  });

  it("is client-isolated: one client's failures never block another client", () => {
    const guard = new LoginGuard({ maxFailures: 2, backoffMs: 10_000 });
    guard.recordFailure("c1", "alice");
    guard.recordFailure("c1", "alice"); // c1|alice now in backoff
    expect(guard.isAllowed("c1", "alice")).toBe(false);
    // Same account from a different client is untouched.
    expect(guard.isAllowed("c2", "alice")).toBe(true);
    // Same client, different account is untouched.
    expect(guard.isAllowed("c1", "bob")).toBe(true);
  });

  it("per-IP spray backoff throttles one client across many usernames (bounded map)", () => {
    const guard = new LoginGuard({ maxFailures: 3, maxClientFailures: 3, backoffMs: 10_000, maxTrackedClients: 8 });
    for (let i = 0; i < 3; i++) guard.recordFailure("sprayer", `victim-${i}`);
    // 3 failures from one client -> every username from that client is throttled.
    expect(guard.isAllowed("sprayer", "anyone")).toBe(false);
    expect(guard.isAllowed("other", "anyone")).toBe(true);
    // The spray map itself is bounded.
    for (let i = 0; i < 50; i++) guard.recordFailure(`ip-${i}`, "x");
    expect(guard.trackedClients).toBeLessThanOrEqual(8);
  });

  it("(client, username) map is bounded (no unbounded growth under many keys)", () => {
    const guard = new LoginGuard({ maxFailures: 5, maxTracked: 16 });
    for (let i = 0; i < 100; i++) guard.recordFailure(`c-${i}`, `user-${i}`);
    expect(guard.tracked).toBeLessThanOrEqual(16);
  });

  it("backoff expiry restores access (bounded windows)", () => {
    let now = 1_000_000;
    const guard = new LoginGuard({ maxFailures: 2, backoffMs: 5_000, maxBackoffMs: 5_000 });
    guard.recordFailure("c1", "bob", now);
    guard.recordFailure("c1", "bob", now);
    expect(guard.isAllowed("c1", "bob", now)).toBe(false);
    expect(guard.isAllowed("c1", "bob", now + 5_001)).toBe(true);
  });
});

describe("LoginGuard bounded concurrency", () => {
  it("caps in-flight hashing", async () => {
    const guard = new LoginGuard({ maxInFlight: 2 });
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        await guard.runBounded(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active -= 1;
        });
      }),
    );
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBeGreaterThan(0);
  });

  it("refuses immediately with a typed error when the wait queue is saturated", async () => {
    const guard = new LoginGuard({ maxInFlight: 1, maxWaiters: 1 });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const first = guard.runBounded(async () => {
      await gate; // holds the only in-flight slot
    });
    // Second call occupies the single waiter slot.
    const second = guard.runBounded(async () => {
      await new Promise((r) => setTimeout(r, 1));
    });
    expect(guard.queued).toBe(1);
    // Third call finds the queue full -> immediate typed refusal, no leak.
    await expect(guard.runBounded(async () => "never")).rejects.toMatchObject({
      code: "login_queue_saturated",
      name: "LoginQueueSaturatedError",
    });
    expect(guard.queued).toBe(1); // refusal did not consume or add a slot

    release();
    await first;
    await second;
    expect(guard.queued).toBe(0);
    // All slots returned: a fresh run works (no leaked waiter slots).
    await expect(guard.runBounded(async () => "ok")).resolves.toBe("ok");
    expect(guard.queued).toBe(0);
  });

  it("releases slots even when the verification throws (no leaked slots)", async () => {
    const guard = new LoginGuard({ maxInFlight: 1, maxWaiters: 4 });
    await expect(
      guard.runBounded(async () => {
        throw new Error("bad credentials path");
      }),
    ).rejects.toThrow("bad credentials path");
    expect(guard.queued).toBe(0);
    await expect(guard.runBounded(async () => "ok")).resolves.toBe("ok");
  });
});

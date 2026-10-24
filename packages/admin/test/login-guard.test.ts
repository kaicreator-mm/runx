/** T01 (#604) F-A04: LoginGuard unit invariants — bounded backoff map and
 * bounded in-flight hashing concurrency, with no timing assertions. */
import { describe, expect, it } from "vitest";
import { LoginGuard } from "../src/login-guard.ts";

describe("LoginGuard", () => {
  it("backoff engages after maxFailures and clears on success", () => {
    const guard = new LoginGuard({ maxFailures: 3, backoffMs: 10_000, maxBackoffMs: 60_000 });
    expect(guard.isAllowed("alice")).toBe(true);
    guard.recordFailure("alice");
    guard.recordFailure("alice");
    expect(guard.isAllowed("alice")).toBe(true); // below threshold
    guard.recordFailure("alice"); // third failure -> backoff
    expect(guard.isAllowed("alice")).toBe(false);
    guard.recordSuccess("alice");
    expect(guard.isAllowed("alice")).toBe(true);
  });

  it("failure map is bounded (no unbounded growth under many distinct keys)", () => {
    const guard = new LoginGuard({ maxFailures: 5, maxTracked: 16 });
    for (let i = 0; i < 100; i++) guard.recordFailure(`user-${i}`);
    expect(guard.tracked).toBeLessThanOrEqual(16);
  });

  it("in-flight hashing concurrency is capped", async () => {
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

  it("backoff expiry restores access (bounded windows)", () => {
    let now = 1_000_000;
    const guard = new LoginGuard({ maxFailures: 2, backoffMs: 5_000, maxBackoffMs: 5_000 });
    guard.recordFailure("bob", now);
    guard.recordFailure("bob", now);
    expect(guard.isAllowed("bob", now)).toBe(false);
    expect(guard.isAllowed("bob", now + 5_001)).toBe(true);
  });
});

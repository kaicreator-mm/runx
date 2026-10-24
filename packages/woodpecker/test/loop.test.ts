/**
 * runAutoScaler loop: ticks on the interval (fake timers), per-tick errors are
 * audited and never kill the loop, stop() and AbortSignal both stop cleanly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAutoScaler } from "../src/loop.ts";
import type { AutoScalerLike } from "../src/loop.ts";
import { FakeWoodpeckerClient, HttpWoodpeckerClient } from "../src/client.ts";
import { FakeEcfLeaseClient } from "../src/ecf-fake.ts";
import { AutoScaler } from "../src/scaler.ts";
import type { FetchLike, FetchResponseLike } from "../src/http.ts";

function jsonRes(body: unknown): FetchResponseLike {
  const text = JSON.stringify(body);
  return { status: 200, ok: true, text: async () => text };
}

const NOW = Date.parse("2026-09-20T12:00:00Z");
const IMAGE = `woodpeckerci/woodpecker-agent:v2.11.0@sha256:${"a".repeat(64)}`;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("runAutoScaler", () => {
  it("ticks immediately and then on the interval; stop() ends the loop", async () => {
    let ticks = 0;
    const stub: AutoScalerLike = {
      intervalMs: 1000,
      async tick() {
        ticks++;
      },
    };

    const handle = runAutoScaler(stub);
    expect(ticks).toBe(1); // immediate first tick

    await vi.advanceTimersByTimeAsync(3500);
    expect(ticks).toBe(4); // t=0, 1000, 2000, 3000

    handle.stop();
    await handle.done;
    await vi.advanceTimersByTimeAsync(5000);
    expect(ticks).toBe(4); // no ticks after stop
  });

  it("uses opts.intervalMs over scaler.intervalMs and an injected timer when given", async () => {
    let ticks = 0;
    const stub: AutoScalerLike = {
      intervalMs: 60_000,
      async tick() {
        ticks++;
      },
    };
    const scheduled: number[] = [];
    const handle = runAutoScaler(stub, {
      intervalMs: 500,
      setTimer: (fn, ms) => {
        scheduled.push(ms);
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
    });

    await vi.advanceTimersByTimeAsync(1600);
    handle.stop();
    await handle.done;

    // ticks at t=0/500/1000/1500; the sleep scheduled after the 4th tick is
    // cancelled by stop() before firing.
    expect(scheduled).toEqual([500, 500, 500, 500]);
    expect(ticks).toBe(4);
  });

  it("a tick error is audited, reported to onError, and does NOT kill the loop", async () => {
    const errors: unknown[] = [];
    const audited: unknown[] = [];
    let n = 0;
    const stub: AutoScalerLike = {
      intervalMs: 1000,
      async tick() {
        n++;
        if (n === 1) throw new Error("boom");
      },
      auditError(err) {
        audited.push(err);
      },
    };

    const handle = runAutoScaler(stub, { onError: (e) => errors.push(e) });
    await vi.advanceTimersByTimeAsync(2500);

    expect(n).toBe(3); // tick 1 failed, ticks 2 and 3 still ran
    expect(errors).toHaveLength(1);
    expect(audited).toHaveLength(1);
    expect((audited[0] as Error).message).toBe("boom");

    handle.stop();
    await handle.done;
  });

  it("an exploding onError/auditError still does not kill the loop", async () => {
    let n = 0;
    const stub: AutoScalerLike = {
      intervalMs: 1000,
      async tick() {
        n++;
        throw new Error("always");
      },
      auditError() {
        throw new Error("audit sink broken");
      },
    };

    const handle = runAutoScaler(stub, {
      onError: () => {
        throw new Error("handler broken");
      },
    });
    await vi.advanceTimersByTimeAsync(2500);
    handle.stop();
    await handle.done;

    expect(n).toBe(3);
  });

  it("AbortSignal stops the loop and resolves done", async () => {
    const ac = new AbortController();
    let ticks = 0;
    const stub: AutoScalerLike = {
      intervalMs: 1000,
      async tick() {
        ticks++;
      },
    };

    const handle = runAutoScaler(stub, { stopSignal: ac.signal });
    await vi.advanceTimersByTimeAsync(1500);
    expect(ticks).toBe(2); // t=0 and t=1000

    ac.abort();
    await handle.done; // resolves without advancing timers: abort wakes the sleep

    await vi.advanceTimersByTimeAsync(5000);
    expect(ticks).toBe(2);
  });

  it("an already-aborted signal never ticks", async () => {
    const ac = new AbortController();
    ac.abort();
    let ticks = 0;
    const stub: AutoScalerLike = {
      intervalMs: 1000,
      async tick() {
        ticks++;
      },
    };

    const handle = runAutoScaler(stub, { stopSignal: ac.signal });
    await handle.done;
    expect(ticks).toBe(0);
  });

  it("drives a real AutoScaler: failed ticks land in the audit log and scaling continues", async () => {
    const wp = new FakeWoodpeckerClient();
    const ecf = new FakeEcfLeaseClient();
    let first = true;
    const realGet = wp.getQueueInfo.bind(wp);
    wp.getQueueInfo = async () => {
      if (first) {
        first = false;
        throw new Error("wp down");
      }
      return realGet();
    };
    wp.setQueue({ pending: 1, running: 0, waiting_on_deps: 0 });

    const scaler = new AutoScaler({
      woodpecker: wp,
      leases: ecf,
      config: { serverUrl: "https://wp.example.com", agentImage: IMAGE, scaleIntervalMs: 1000 },
      nowMs: () => NOW,
    });

    const handle = runAutoScaler(scaler);
    await vi.advanceTimersByTimeAsync(2500); // ticks at 0 (fails), 1000, 2000
    handle.stop();
    await handle.done;

    const log = scaler.getAuditLog();
    expect(log.length).toBe(3);
    expect(log[0]?.error).toBe("wp down");
    expect(log[0]?.queue).toBeNull();
    expect(log[1]?.error).toBeNull();
    expect(log[1]?.acquired).toHaveLength(1);
    expect(log[1]?.queue).toEqual({ pending: 1, running: 0, waitingOnDeps: 0 });
    // third tick: the acquired lease is listed (Acquiring → booting → busy),
    // deficit 0 → steady state, no further acquires
    expect(log[2]?.acquired).toHaveLength(0);
    expect(ecf.acquireCalls).toHaveLength(1);
  });

  it("a stalled response body terminates within the deadline and the loop proceeds to the next tick (F-E01)", async () => {
    let stalled = true;
    const fetchImpl: FetchLike = async (url, init) => {
      if (stalled) {
        // Headers arrive; the body never does (stalled upstream/proxy).
        return { status: 200, ok: true, text: () => new Promise<string>(() => {}) };
      }
      if (url.endsWith("/api/agents")) {
        return (init?.method ?? "GET") === "POST"
          ? jsonRes({ id: 5, token: "tok-5", name: "ecf-wp-x" })
          : jsonRes([]);
      }
      return jsonRes({ pending: 1, running: 0, waiting_on_deps: 0 });
    };
    const wp = new HttpWoodpeckerClient("https://wp.example.com", "t", fetchImpl, { timeoutMs: 400 });
    const ecf = new FakeEcfLeaseClient();
    const scaler = new AutoScaler({
      woodpecker: wp,
      leases: ecf,
      config: { serverUrl: "https://wp.example.com", agentImage: IMAGE, scaleIntervalMs: 1000 },
      nowMs: () => NOW,
    });

    const handle = runAutoScaler(scaler);
    // t=0: tick hangs on the stalled body until the 400ms deadline fires; the
    // typed timeout is audited. t=1000: body healthy → normal tick proceeds.
    stalled = false;
    await vi.advanceTimersByTimeAsync(2500);
    handle.stop();
    await handle.done;

    const log = scaler.getAuditLog();
    expect(log.length).toBe(3);
    expect(log[0]?.error).toMatch(/timed out after 400ms reading response body/);
    expect(log[0]?.queue).toBeNull();
    expect(log[1]?.error).toBeNull();
    expect(log[1]?.acquired).toHaveLength(1); // the loop survived and scaled
  });
});

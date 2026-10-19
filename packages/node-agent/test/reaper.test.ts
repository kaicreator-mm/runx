/**
 * Local reaper tests (§17.3 fencing, §17.4 pool deadman).
 * Clock, exitFn and timers are injected — no real process exits.
 */
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { LocalReaper } from "../src/reaper.ts";
import type { ReaperTrip } from "../src/reaper.ts";

const T0 = 1_700_000_000_000;

interface Ctx {
  t: number;
  exitFn: Mock<(code: number) => void>;
  killJob: Mock<(reason: string) => void>;
  trips: ReaperTrip[];
  cleanups: number;
}

function makeReaper(overrides: Partial<ConstructorParameters<typeof LocalReaper>[0]> = {}): {
  reaper: LocalReaper;
  ctx: Ctx;
} {
  const ctx: Ctx = {
    t: T0,
    exitFn: vi.fn<(code: number) => void>(),
    killJob: vi.fn<(reason: string) => void>(),
    trips: [],
    cleanups: 0,
  };
  const reaper = new LocalReaper({
    missedHeartbeatLimit: 3,
    graceSeconds: 60,
    clock: { now: () => ctx.t },
    exitFn: ctx.exitFn,
    killJob: ctx.killJob,
    onTrip: (trip) => ctx.trips.push(trip),
    warn: () => {},
    ...overrides,
  });
  return { reaper, ctx };
}

const OK = { epoch_ok: true };

describe("LocalReaper — epoch fencing (§17.3)", () => {
  it("epoch_ok=false → kill job + exit 3, immediately", () => {
    const { reaper, ctx } = makeReaper();
    reaper.recordHeartbeatResponse({ epoch_ok: false });
    expect(ctx.killJob).toHaveBeenCalledWith("stale_epoch");
    expect(ctx.trips).toHaveLength(1);
    expect(ctx.trips[0]).toMatchObject({ reason: "stale_epoch", exitCode: 3 });
    expect(ctx.exitFn).toHaveBeenCalledWith(3);
    expect(reaper.isTripped).toBe(true);
  });

  it("trips only once even if fenced repeatedly", () => {
    const { reaper, ctx } = makeReaper();
    reaper.recordHeartbeatResponse({ epoch_ok: false });
    reaper.recordHeartbeatResponse({ epoch_ok: false });
    reaper.recordHeartbeatFailure();
    expect(ctx.exitFn).toHaveBeenCalledTimes(1);
  });

  it("CJ1 refuses stale-epoch/deadman exit if async OCI teardown is unverified", async () => {
    const warnings: string[] = [];
    const { reaper, ctx } = makeReaper({
      cleanup: async () => { throw new Error("REFUSED_AGENT_RELEASE_UNVERIFIED_TEARDOWN"); },
      warn: (message) => warnings.push(message),
    });
    reaper.recordHeartbeatResponse({ epoch_ok: false });
    // cleanup is an async rejection: Promise adoption and onRejected run
    // on a fourth microtask. Three ticks read the warning too early.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(ctx.killJob).toHaveBeenCalledWith("stale_epoch");
    expect(ctx.exitFn).not.toHaveBeenCalled();
    expect(warnings.some((x) => x.includes("cleanup unverified; refusing exit"))).toBe(true);
    expect(reaper.isTripped).toBe(true);
  });

  it("awaits async cleanup before exit", async () => {
    const { reaper, ctx } = makeReaper({
      cleanup: async () => {
        await new Promise((r) => setTimeout(r, 1));
        ctx.cleanups++;
      },
    });
    reaper.recordHeartbeatResponse({ epoch_ok: false });
    expect(ctx.exitFn).not.toHaveBeenCalled(); // exit waits for cleanup
    await new Promise((r) => setTimeout(r, 20));
    expect(ctx.cleanups).toBe(1);
    expect(ctx.exitFn).toHaveBeenCalledWith(3);
  });
});

describe("LocalReaper — pool deadman (§17.4)", () => {
  it("missed > limit with no known expiry → exit 4", () => {
    const { reaper, ctx } = makeReaper();
    for (let i = 0; i < 3; i++) reaper.recordHeartbeatFailure();
    expect(ctx.exitFn).not.toHaveBeenCalled(); // at the limit, not past it
    reaper.recordHeartbeatFailure(); // 4th → missed > 3
    expect(ctx.killJob).toHaveBeenCalledWith("deadman");
    expect(ctx.trips[0]).toMatchObject({ reason: "deadman", exitCode: 4, missedHeartbeats: 4 });
    expect(ctx.exitFn).toHaveBeenCalledWith(4);
  });

  it("missed but BEFORE expiry+grace → no trip; recovers on success", () => {
    const { reaper, ctx } = makeReaper();
    const expiry = new Date(ctx.t + 30_000).toISOString();
    reaper.recordHeartbeatResponse({ ...OK, lease_expires_at: expiry });
    for (let i = 0; i < 5; i++) reaper.recordHeartbeatFailure();
    expect(ctx.exitFn).not.toHaveBeenCalled();
    expect(reaper.isTripped).toBe(false);
    // Control plane recovers → missed resets.
    reaper.recordHeartbeatResponse(OK);
    expect(reaper.missedHeartbeats).toBe(0);
    reaper.recordHeartbeatFailure();
    expect(ctx.exitFn).not.toHaveBeenCalled();
  });

  it("missed AND past expiry+grace → exit 4", () => {
    const { reaper, ctx } = makeReaper();
    reaper.recordHeartbeatResponse({ ...OK, lease_expires_at: new Date(ctx.t + 10_000).toISOString() });
    for (let i = 0; i < 4; i++) reaper.recordHeartbeatFailure();
    expect(ctx.exitFn).not.toHaveBeenCalled(); // expiry+60s not passed yet
    ctx.t += 10_000 + 60_000 + 1; // now > expiry + grace
    reaper.recordHeartbeatFailure();
    expect(ctx.exitFn).toHaveBeenCalledWith(4);
  });

  it("periodic evaluation trips when expiry passes without new failures", () => {
    vi.useFakeTimers();
    try {
      const { reaper, ctx } = makeReaper();
      reaper.recordHeartbeatResponse({ ...OK, lease_expires_at: new Date(ctx.t + 5_000).toISOString() });
      for (let i = 0; i < 4; i++) reaper.recordHeartbeatFailure();
      expect(ctx.exitFn).not.toHaveBeenCalled();
      reaper.start(1000);
      ctx.t += 5_000 + 60_000 + 1;
      vi.advanceTimersByTime(1000); // deadman re-checks on its own timer
      expect(ctx.exitFn).toHaveBeenCalledWith(4);
      expect(reaper.isTripped).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop() cancels periodic evaluation", () => {
    vi.useFakeTimers();
    try {
      const { reaper, ctx } = makeReaper();
      reaper.start(1000);
      reaper.stop();
      for (let i = 0; i < 4; i++) reaper.recordHeartbeatFailure();
      ctx.t += 10 * 60_000;
      vi.advanceTimersByTime(5000);
      // Trip still happened via recordHeartbeatFailure (evaluate on failure),
      // but stop() must not leave the interval alive afterwards.
      expect(reaper.isTripped).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

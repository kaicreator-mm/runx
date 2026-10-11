import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentStatusEvent } from "@ecf/contracts";
import { AgentLoop } from "../src/agent.ts";
import { LocalReaper } from "../src/reaper.ts";
import { JobRunner } from "../src/runner.ts";
import type { ContainerRuntime, RunOptions, RunResult, RuntimeRefInput } from "../src/runtime.ts";
import {
  FakeControlPlaneClient,
  MemStorage,
  makeAssignment,
  makeConfig,
  makeResponse,
} from "./helpers.ts";

/**
 * Adopted R002 regression oracle from runx #25 / Fresh Independent review #27.
 *
 * The first test was seeded by V001 under an `it.fails` quarantine because the
 * pre-E002 code invoked the runtime twice for the same immutable assignment
 * when Preparing is delayed and heartbeat delivery repeats. E002/#42 added the
 * JobRunner admission ledger (`src/runner.ts`), so the invariant now holds and
 * the quarantine is lifted: this is a normal regression test from here on.
 */

class CountingRuntime implements ContainerRuntime {
  materializeCount = 0;
  runCount = 0;
  readonly jobIds: string[] = [];

  async materialize(_ref: RuntimeRefInput): Promise<{ cacheHit: boolean }> {
    this.materializeCount += 1;
    return { cacheHit: true };
  }

  async run(opts: RunOptions): Promise<RunResult> {
    this.runCount += 1;
    this.jobIds.push(opts.jobId ?? "?");
    return { exitCode: 0, timedOut: false };
  }

  async cleanup(): Promise<void> {}
}

class DelayedPreparingClient extends FakeControlPlaneClient {
  preparingAttempts = 0;
  private preparingReleased = false;
  private releasePreparingGate: (() => void) | null = null;
  private readonly preparingGate = new Promise<void>((resolve) => {
    this.releasePreparingGate = resolve;
  });

  override async sendStatus(event: AgentStatusEvent): Promise<void> {
    if (event.phase === "Preparing" && !this.preparingReleased) {
      this.preparingAttempts += 1;
      await this.preparingGate;
    }
    await super.sendStatus(event);
  }

  releasePreparing(): void {
    this.preparingReleased = true;
    this.releasePreparingGate?.();
  }
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 8; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  }
}

/**
 * Hang guard only. The drain after Preparing does real filesystem I/O (scratch
 * mkdir, artifact readdir, scratch rm) that fake timers cannot control, so the
 * former 1000-macrotask budget measured host I/O latency, not product behavior
 * (idle runs used ~130–370 turns; under parallel `pnpm test` load all 1000 ran
 * out in ~180 ms). The bound is monotonic real time (`performance` is not
 * faked) and stays below the 30 s testTimeout so a real hang still reports
 * this message; passing runs exit as soon as `cond()` holds.
 */
const DRIVE_DEADLINE_MS = 10_000;

async function driveUntil(cond: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + DRIVE_DEADLINE_MS;
  while (!cond() && performance.now() < deadline) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  }
  if (!cond()) throw new Error(`condition not reached within ${DRIVE_DEADLINE_MS} ms: ${what}`);
}

interface RedeliveryObservation {
  harnessError: boolean;
  runCount: number;
  jobIds: string[];
  completedCount: number;
  heartbeatCount: number;
  preparingAttempts: number;
}

async function observeDelayedPreparingRedelivery(): Promise<RedeliveryObservation> {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "ecf-r002-regression-"));
  const client = new DelayedPreparingClient();
  const runtime = new CountingRuntime();
  const config = makeConfig({
    work_dir: workDir,
    heartbeat_interval_seconds: 5,
    heartbeat_jitter_seconds: 0,
  });
  const runner = new JobRunner(client, runtime, new MemStorage(), null, config, { warn: () => {} });
  const reaper = new LocalReaper({
    missedHeartbeatLimit: 6,
    clock: { now: () => Date.now() },
    exitFn: () => {},
    warn: () => {},
    setIntervalFn: () => 0 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => {},
  });
  const loop = new AgentLoop(client, runner, reaper, config, {
    random: () => 0,
    resources: () => ({ cpu_free: 4, memory_free_gib: 8, disk_free_gib: 20 }),
    exitFn: () => {},
    warn: () => {},
  });

  const assignment = makeAssignment({
    assignment_id: "asg-r002-immutable",
    job_id: "job-r002",
    job_attempt: 1,
    lease_id: config.lease_id ?? undefined,
    epoch: config.epoch,
  });
  client.script.push(
    makeResponse({ assignment }),
    makeResponse({ assignment }),
    makeResponse({ assignment: null }),
  );

  let harnessError = false;
  try {
    await loop.start();
    await settle();

    if (client.preparingAttempts !== 1 || !runner.busy || runtime.runCount !== 0) {
      harnessError = true;
    } else {
      // Heartbeat continues while Preparing remains ambiguous. A correct E002
      // implementation may reject this duplicate before it enters JobRunner;
      // therefore this regression does not assert the current queuedCount=1.
      await vi.advanceTimersByTimeAsync(5000);
      await settle();
      if (client.heartbeats.length < 2) harnessError = true;

      client.releasePreparing();
      await driveUntil(
        () => !runner.busy && client.statuses.some((s) => s.phase === "Completed"),
        "runner reaches terminal phase and drains",
      );
    }
  } catch {
    // An infrastructure/fixture failure must NOT be accepted as the expected
    // R002 product failure. Returning harnessError makes the `it.fails` body
    // pass below, so Vitest reports an unexpected pass and fails the suite.
    harnessError = true;
  } finally {
    client.releasePreparing();
    await loop.stop().catch(() => undefined);
  }

  return {
    harnessError,
    runCount: runtime.runCount,
    jobIds: [...runtime.jobIds],
    completedCount: client.statuses.filter((s) => s.phase === "Completed").length,
    heartbeatCount: client.heartbeats.length,
    preparingAttempts: client.preparingAttempts,
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("R002 adopted assignment-redelivery regression (#25/#27)", () => {
  it("one immutable assignment must not invoke the runtime twice (E002/#42 un-quarantined)", async () => {
    const observed = await observeDelayedPreparingRedelivery();

    // A broken fixture must never count as a product PASS.
    expect(observed.harnessError).toBe(false);

    expect(observed.heartbeatCount).toBeGreaterThanOrEqual(2);
    expect(observed.preparingAttempts).toBe(1);
    expect(observed.runCount).toBe(1);
    expect(observed.jobIds).toEqual(["job-r002"]);
    expect(observed.completedCount).toBe(1);
  });

  it("transport failure before assignment delivery does not execute work", async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), "ecf-r002-before-delivery-"));
    const client = new FakeControlPlaneClient();
    const runtime = new CountingRuntime();
    const config = makeConfig({
      work_dir: workDir,
      heartbeat_interval_seconds: 5,
      heartbeat_jitter_seconds: 0,
    });
    const runner = new JobRunner(client, runtime, new MemStorage(), null, config, { warn: () => {} });
    const reaper = new LocalReaper({
      missedHeartbeatLimit: 6,
      clock: { now: () => Date.now() },
      exitFn: () => {},
      warn: () => {},
      setIntervalFn: () => 0 as unknown as ReturnType<typeof setInterval>,
      clearIntervalFn: () => {},
    });
    const loop = new AgentLoop(client, runner, reaper, config, {
      random: () => 0,
      resources: () => ({ cpu_free: 4, memory_free_gib: 8, disk_free_gib: 20 }),
      exitFn: () => {},
      warn: () => {},
    });

    client.heartbeatFailures = 1;
    client.script.push(
      makeResponse({
        assignment: makeAssignment({ assignment_id: "asg-after-retry", job_id: "job-after-retry" }),
      }),
    );

    try {
      await loop.start();
      await settle();
      expect(runtime.runCount).toBe(0);

      await vi.advanceTimersByTimeAsync(5000);
      await driveUntil(
        () => !runner.busy && client.statuses.some((s) => s.phase === "Completed"),
        "single assignment after transport retry executes and completes",
      );
      expect(runtime.runCount).toBe(1);
      expect(runtime.jobIds).toEqual(["job-after-retry"]);
    } finally {
      await loop.stop().catch(() => undefined);
    }
  });
});

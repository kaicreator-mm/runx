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
 * Research-only E2 fixture for runx Issue #25.
 *
 * This file intentionally does NOT patch production behavior. It composes the
 * real AgentLoop + JobRunner queue and injects the same immutable assignment on
 * two successive successful heartbeat responses while the first Preparing
 * status call is blocked. The control-plane half of this condition is already
 * covered by packages/control-plane/test/gateway.test.ts, which proves that an
 * assignment is redelivered with the same assignment_id while Job=Acquiring.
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

/**
 * Real JobRunner performs real fs I/O (mkdir scratch/workdir). Under fake
 * timers, microtask-only pumping cannot complete those threadpool operations,
 * so the fixture fakes only the scheduling timers (setTimeout/setInterval),
 * keeps setImmediate real, and drives bounded real macrotask turns so fs
 * completions can run. driveUntil polls a condition across those turns instead
 * of relying on a fixed flush count (which is timing-fragile).
 */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 8; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  }
}

async function driveUntil(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1000 && !cond(); i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(cond(), `condition not reached within macrotask budget: ${what}`).toBe(true);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Issue #25 E2 assignment-redelivery counterexample", () => {
  it("executes the same immutable assignment twice when Preparing is delayed and heartbeat redelivers it", async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), "ecf-r002-redelivery-"));
    const client = new DelayedPreparingClient();
    const runtime = new CountingRuntime();
    const config = makeConfig({
      work_dir: workDir,
      heartbeat_interval_seconds: 5,
      heartbeat_jitter_seconds: 0,
    });
    const runner = new JobRunner(client, runtime, new MemStorage(), null, config, {
      warn: () => {},
    });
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

    // Simulate the control plane returning the same immutable assignment on
    // consecutive heartbeats while it still considers the Job Acquiring.
    client.script.push(
      makeResponse({ assignment }),
      makeResponse({ assignment }),
      makeResponse({ assignment: null }),
    );

    await loop.start();
    await settle();

    // The first assignment reached JobRunner, but Preparing is deliberately
    // ambiguous/delayed, so the runtime has not started yet.
    expect(client.preparingAttempts).toBe(1);
    expect(runner.busy).toBe(true);
    expect(runtime.runCount).toBe(0);

    // Heartbeats continue while JobRunner is blocked in Preparing. The second
    // response redelivers the exact same assignment identity. AgentLoop has no
    // assignment-id dedupe and JobRunner queues every received assignment.
    await vi.advanceTimersByTimeAsync(5000);
    await settle();
    expect(client.heartbeats.length).toBeGreaterThanOrEqual(2);
    expect(runner.queuedCount).toBe(1);

    // Release the first Preparing call. If the delivery protocol were safe for
    // one immutable assignment identity, the underlying runtime mutation count
    // would remain one. Current behavior is intentionally asserted as observed
    // counterexample evidence: the queued duplicate runs after the first one.
    client.releasePreparing();
    await driveUntil(
      () => runtime.runCount === 2 && client.statuses.filter((s) => s.phase === "Completed").length === 2,
      "queued duplicate executes and both assignments complete",
    );

    expect(runtime.runCount).toBe(2);
    expect(runtime.jobIds).toEqual(["job-r002", "job-r002"]);
    expect(client.statuses.filter((s) => s.phase === "Completed")).toHaveLength(2);

    await loop.stop();
  });

  it("does not execute when a heartbeat transport failure occurs before any assignment response is received", async () => {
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
    client.script.push(makeResponse({ assignment: makeAssignment({ assignment_id: "asg-after-retry", job_id: "job-after-retry" }) }));

    await loop.start();
    await settle();
    expect(runtime.runCount).toBe(0);

    await vi.advanceTimersByTimeAsync(5000);
    await driveUntil(
      () => runtime.runCount === 1 && client.statuses.some((s) => s.phase === "Completed"),
      "single assignment after transport retry executes exactly once and completes",
    );
    expect(runtime.runCount).toBe(1);

    await loop.stop();
  });
});

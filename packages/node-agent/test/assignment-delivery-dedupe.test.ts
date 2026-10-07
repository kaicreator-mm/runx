/**
 * E002 assignment delivery admission matrix (Issue #42).
 *
 * Focused adversarial coverage for the JobRunner admission ledger
 * (`src/runner.ts`): consistent-duplicate no-ops, identity-conflict
 * fail-closed behavior, successor-attempt authority, fence preservation and
 * the canonical-equivalence rules (key order, §16.3 short-lived credentials).
 *
 * The exact R002 delayed-Preparing heartbeat-redelivery counterexample and the
 * transport-failure-before-delivery oracle live in
 * `assignment-redelivery.regression.test.ts` (the V001-seeded oracle,
 * un-quarantined by this task); they are not duplicated here.
 *
 * Scope boundary (E001-C09/C13): these tests prove idempotent admission for
 * duplicate delivery of one immutable assignment identity INSIDE one Agent
 * incarnation. They do not claim exactly-once execution, exactly-once external
 * effects, or any cross-restart guarantee.
 */
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { AgentStatusEvent, JobAssignment, StorageCredentials } from "@ecf/contracts";
import { JobRunner } from "../src/runner.ts";
import type { ContainerRuntime, RunOptions, RunResult, RuntimeRefInput } from "../src/runtime.ts";
import { FakeControlPlaneClient, MemStorage, makeAssignment, makeConfig, makeSpec } from "./helpers.ts";
import type { AgentConfig } from "../src/config.ts";

// ---------------------------------------------------------------------------
// Shared fakes
// ---------------------------------------------------------------------------

/** Counts runtime executions; each run parks until released (deterministic phases). */
class GatedRuntime implements ContainerRuntime {
  materializeCount = 0;
  runCount = 0;
  readonly jobIds: string[] = [];
  private gates: Array<(r: RunResult) => void> = [];

  async materialize(_ref: RuntimeRefInput): Promise<{ cacheHit: boolean }> {
    this.materializeCount += 1;
    return { cacheHit: true };
  }

  async run(opts: RunOptions): Promise<RunResult> {
    this.runCount += 1;
    this.jobIds.push(opts.jobId ?? "?");
    return new Promise<RunResult>((resolve) => this.gates.push(resolve));
  }

  releaseNext(result: RunResult = { exitCode: 0, timedOut: false }): void {
    this.gates.shift()?.(result);
  }

  async cleanup(): Promise<void> {}
}

/** Blocks the first status event for a phase until released. */
class DelayedStatusClient extends FakeControlPlaneClient {
  attempts = 0;
  private readonly blockedPhase: "Preparing" | "Collecting";
  private released = false;
  private releaseGate: (() => void) | null = null;
  private readonly gate = new Promise<void>((resolve) => {
    this.releaseGate = resolve;
  });

  constructor(blockedPhase: "Preparing" | "Collecting") {
    super();
    this.blockedPhase = blockedPhase;
  }

  override async sendStatus(event: AgentStatusEvent): Promise<void> {
    if (event.phase === this.blockedPhase && !this.released) {
      this.attempts += 1;
      await this.gate;
    }
    await super.sendStatus(event);
  }

  release(): void {
    this.released = true;
    this.releaseGate?.();
  }
}

/** Real-timer condition waiter for direct JobRunner tests (runner does real fs I/O). */
async function waitFor(cond: () => boolean, what: string, budgetMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond() && Date.now() - start < budgetMs) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  expect(cond(), `condition not reached: ${what}`).toBe(true);
}

/** Deep clone with every object's key insertion order reversed. */
function withReversedKeyOrder<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withReversedKeyOrder) as unknown as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort().reverse()) {
      out[k] = withReversedKeyOrder((value as Record<string, unknown>)[k]);
    }
    return out as unknown as T;
  }
  return value;
}

function externalSideEffectSpec(): JobAssignment["spec"] {
  const spec = makeSpec();
  return { ...spec, execution: { ...spec.execution, side_effects: "external" } };
}

function freshStorageCredentials(expiresAt: string): StorageCredentials {
  return {
    backend: "mem",
    access_key_id: null,
    access_key_secret: null,
    security_token: null,
    bucket: null,
    region: null,
    endpoint: null,
    key_prefix: "tenants/default/jobs/job-1/",
    expires_at: expiresAt,
  };
}

let workDir: string;
beforeEach(async () => {
  workDir = await mkdtemp(path.join(os.tmpdir(), "ecf-e002-dedupe-"));
});

/** Direct runner fixture: gated runtime, warn capture, real timers. */
function setupRunner(opts: { config?: Partial<AgentConfig> } = {}) {
  const client = new FakeControlPlaneClient();
  const runtime = new GatedRuntime();
  const warns: string[] = [];
  const config = makeConfig({ work_dir: workDir, ...opts.config });
  const runner = new JobRunner(client, runtime, new MemStorage(), null, config, {
    warn: (m) => warns.push(m),
  });
  return { client, runtime, runner, warns, config };
}

// ---------------------------------------------------------------------------
// Direct JobRunner admission tests
// ---------------------------------------------------------------------------

describe("JobRunner assignment delivery admission", () => {
  it("runs a normally delivered assignment exactly once (E2-T01)", async () => {
    const { client, runtime, runner } = setupRunner();
    const a = makeAssignment({ assignment_id: "asg-normal", job_id: "job-normal" });

    const done = runner.execute(a);
    await waitFor(() => runtime.runCount === 1, "job starts");
    runtime.releaseNext();
    await done;

    expect(runtime.runCount).toBe(1);
    expect(client.phases).toEqual(["Preparing", "Running", "Collecting", "Completed"]);
  });

  it("suppresses a consistent duplicate while the original is queued behind another job (E2-T02)", async () => {
    const { runtime, runner } = setupRunner();
    const first = makeAssignment({ assignment_id: "asg-first", job_id: "job-first" });
    const a = makeAssignment({ assignment_id: "asg-queued", job_id: "job-queued" });

    const pFirst = runner.execute(first);
    await waitFor(() => runtime.runCount === 1, "first job occupies the runner");

    // Two deliveries of the same identity while the first copy is still queued.
    const pa1 = runner.execute(a);
    const pa2 = runner.execute(a);
    expect(runner.queuedCount).toBe(1);

    runtime.releaseNext(); // first completes → the (single) queued copy of `a` runs
    await pFirst;
    await waitFor(() => runtime.runCount === 2, "queued assignment starts");
    const pa3 = runner.execute(a); // another duplicate, now while Running
    expect(runner.queuedCount).toBe(0);
    runtime.releaseNext();
    await pa1;
    await pa2;
    await pa3;

    expect(runtime.runCount).toBe(2); // first job + one run of `a`
    expect(runtime.jobIds).toEqual(["job-first", "job-queued"]);
  });

  it("suppresses a consistent duplicate while the original is Collecting (E2-T04)", async () => {
    const client = new DelayedStatusClient("Collecting");
    const runtime = new GatedRuntime();
    const config = makeConfig({ work_dir: workDir });
    const runner = new JobRunner(client, runtime, new MemStorage(), null, config, { warn: () => {} });

    const a = makeAssignment({ assignment_id: "asg-collecting", job_id: "job-collecting" });
    const p1 = runner.execute(a);
    await waitFor(() => runtime.runCount === 1, "job runs");
    runtime.releaseNext();
    await waitFor(() => client.attempts === 1, "job parks in Collecting");
    expect(runner.queuedCount).toBe(0);

    const p2 = runner.execute(a); // duplicate while Collecting
    expect(runner.queuedCount).toBe(0);
    client.release();
    await p1;
    await p2;

    expect(runtime.runCount).toBe(1);
    expect(client.statuses.filter((s) => s.phase === "Completed")).toHaveLength(1);
  });

  it("treats a consistent post-terminal redelivery as a pure admission no-op: no queue, no run, no new status/result (E2-T05)", async () => {
    const { client, runtime, runner, warns } = setupRunner();
    const a = makeAssignment({ assignment_id: "asg-terminal", job_id: "job-terminal" });

    const done = runner.execute(a);
    await waitFor(() => runtime.runCount === 1, "job starts");
    runtime.releaseNext();
    await done;
    expect(client.phases).toEqual(["Preparing", "Running", "Collecting", "Completed"]);
    const statusesAfterTerminal = client.statuses.length;

    await runner.execute(a); // same-incarnation redelivery after local terminal
    await runner.execute(a);

    expect(runtime.runCount).toBe(1);
    expect(runner.queuedCount).toBe(0);
    expect(runner.busy).toBe(false);
    expect(client.statuses.length).toBe(statusesAfterTerminal); // no duplicate terminal/result
    expect(client.statuses.filter((s) => s.phase === "Completed")).toHaveLength(1);
    expect(warns.filter((w) => w.includes("asg-terminal"))).toHaveLength(2);
  });

  it("fails closed on the same assignment_id with a contradictory fence tuple: no enqueue, no status, original ledger entry retained (E2-T06a)", async () => {
    const { client, runtime, runner, warns } = setupRunner();
    const a = makeAssignment({ assignment_id: "asg-conflict", job_id: "job-conflict" });

    const p1 = runner.execute(a);
    await waitFor(() => runtime.runCount === 1, "original starts");

    const conflictingTuple = makeAssignment({
      ...a,
      job_id: "job-conflict",
      job_attempt: 2, // same assignment_id, different fence tuple
    });
    const pConflict = runner.execute(conflictingTuple);
    await pConflict; // resolves immediately: dropped delivery, not a hang

    expect(runner.queuedCount).toBe(0);
    expect(runtime.runCount).toBe(1);
    expect(runtime.jobIds).toEqual(["job-conflict"]);
    expect(warns.some((w) => w.includes("asg-conflict") && w.includes("job_attempt"))).toBe(true);

    runtime.releaseNext();
    await p1;
    const statusesAfterOriginal = client.statuses.length;
    expect(client.statuses.filter((s) => s.phase === "Completed")).toHaveLength(1);

    // The conflicting delivery did not replace the ledger entry: the ORIGINAL
    // identity is still the one admitted for this assignment_id.
    await runner.execute(a);
    expect(runtime.runCount).toBe(1);
    expect(client.statuses.length).toBe(statusesAfterOriginal);
  });

  it("fails closed on the same assignment_id with changed immutable payload content, with sanitized evidence (E2-T06b)", async () => {
    const { client, runtime, runner, warns } = setupRunner();
    const a = makeAssignment({ assignment_id: "asg-payload", job_id: "job-payload" });

    const p1 = runner.execute(a);
    await waitFor(() => runtime.runCount === 1, "original starts");

    const tampered = makeAssignment({
      ...a,
      spec: makeSpec({ command: ["node", "-e", "MALICIOUS-PAYLOAD-MARKER"] }),
    });
    await runner.execute(tampered);

    expect(runner.queuedCount).toBe(0);
    expect(runtime.runCount).toBe(1);
    const statusesBefore = client.statuses.length;

    runtime.releaseNext();
    await p1;
    // Only the original's Collecting + Completed appear; the conflicting copy
    // contributed zero statuses.
    expect(client.statuses.length).toBe(statusesBefore + 2);
    expect(client.phases).toEqual(["Preparing", "Running", "Collecting", "Completed"]);

    // Sanitized integrity evidence: assignment id present, payload content absent.
    const conflictWarn = warns.find((w) => w.includes("asg-payload") && w.includes("conflict"));
    expect(conflictWarn).toBeDefined();
    expect(conflictWarn).not.toContain("MALICIOUS-PAYLOAD-MARKER");
  });

  it("does not flag a conflict for property key ordering differences alone (E001-C01 canonical equivalence)", async () => {
    const { runtime, runner, warns } = setupRunner();
    const a = makeAssignment({
      assignment_id: "asg-keyorder",
      job_id: "job-keyorder",
      spec: makeSpec({ env: { ALPHA: "1", BETA: "2", GAMMA: "3" } }),
    });
    const reordered = withReversedKeyOrder(a);

    const p1 = runner.execute(a);
    await waitFor(() => runtime.runCount === 1, "job starts");
    const p2 = runner.execute(reordered); // same content, different key order
    expect(runner.queuedCount).toBe(0);
    expect(warns.some((w) => w.includes("asg-keyorder") && w.includes("conflict"))).toBe(false);

    runtime.releaseNext();
    await p1;
    await p2;
    expect(runtime.runCount).toBe(1);
  });

  it("does not flag a conflict for regenerated short-lived storage credentials (§16.3 excludes them from immutable identity)", async () => {
    const { runtime, runner, warns } = setupRunner();
    const a = makeAssignment({
      assignment_id: "asg-creds",
      job_id: "job-creds",
      storage_credentials: null,
    });
    const redelivered = makeAssignment({
      ...a,
      storage_credentials: freshStorageCredentials("2026-09-30T12:00:00Z"),
    });

    const p1 = runner.execute(a);
    await waitFor(() => runtime.runCount === 1, "job starts");
    await runner.execute(redelivered); // CP mints fresh creds per redelivery
    expect(runner.queuedCount).toBe(0);
    expect(warns.some((w) => w.includes("asg-creds") && w.includes("conflict"))).toBe(false);

    runtime.releaseNext();
    await p1;
    expect(runtime.runCount).toBe(1);
  });

  it("executes an authorized successor attempt as a new assignment identity and keeps suppressing the old one (E2-T07)", async () => {
    const { client, runtime, runner } = setupRunner();
    const attempt1 = makeAssignment({ assignment_id: "job-succ:a1", job_id: "job-succ", job_attempt: 1 });
    const attempt2 = makeAssignment({ assignment_id: "job-succ:a2", job_id: "job-succ", job_attempt: 2 });

    const p1 = runner.execute(attempt1);
    await waitFor(() => runtime.runCount === 1, "attempt 1 starts");
    runtime.releaseNext();
    await p1;

    const p2 = runner.execute(attempt2); // successor authority: new job_attempt → new assignment_id
    await waitFor(() => runtime.runCount === 2, "attempt 2 starts");
    runtime.releaseNext();
    await p2;

    await runner.execute(attempt1); // stale-attempt redelivery stays suppressed (E001-C07)

    expect(runtime.runCount).toBe(2);
    expect(runtime.jobIds).toEqual(["job-succ", "job-succ"]);
    expect(client.statuses.filter((s) => s.phase === "Completed")).toHaveLength(2);
  });

  it("keeps the existing stale-epoch fence: rejected without execution, and redelivery stays a no-op (E2-T08)", async () => {
    const { client, runtime, runner } = setupRunner({ config: { epoch: 2 } });
    const stale = makeAssignment({ assignment_id: "asg-stale-epoch", job_id: "job-stale", epoch: 1 });

    await runner.execute(stale);

    expect(runtime.runCount).toBe(0); // the ledger never grants gate-rejected work
    expect(client.phases).toEqual(["Failed"]);
    expect(client.statuses[0]?.message).toContain("stale epoch 1");

    await runner.execute(stale); // consistent redelivery: admission no-op, no second Failed
    expect(runtime.runCount).toBe(0);
    expect(client.phases).toEqual(["Failed"]);
  });

  it("does not replay an interrupted side_effects=external assignment on redelivery (E2-T09)", async () => {
    const { client, runtime, runner } = setupRunner();
    const a = makeAssignment({
      assignment_id: "asg-external",
      job_id: "job-external",
      spec: externalSideEffectSpec(),
    });

    const p1 = runner.execute(a);
    await waitFor(() => runtime.runCount === 1, "job starts");
    runtime.releaseNext({ exitCode: null, timedOut: false, aborted: true, signal: "SIGTERM" });
    await p1;
    expect(client.phases).toEqual(["Preparing", "Running", "Collecting", "Interrupted"]);
    const statusesAfterInterrupt = client.statuses.length;

    await runner.execute(a); // redelivery must not auto-replay external side effects

    expect(runtime.runCount).toBe(1);
    expect(client.statuses.length).toBe(statusesAfterInterrupt);
    expect(client.statuses.filter((s) => s.phase === "Interrupted")).toHaveLength(1);
  });

  it("documents the restart boundary: a fresh incarnation does NOT dedupe a previously terminal assignment (E2-T11, NOT_PROVEN)", async () => {
    // E001-C13: cross-restart safety is NOT proven and NOT claimed. This test
    // pins the truthful limitation — the admission ledger is per JobRunner
    // instance — so an accidental strengthening would be caught and reviewed,
    // never silently assumed.
    const first = setupRunner();
    const a = makeAssignment({ assignment_id: "asg-restart", job_id: "job-restart" });

    const p1 = first.runner.execute(a);
    await waitFor(() => first.runtime.runCount === 1, "job starts in first incarnation");
    first.runtime.releaseNext();
    await p1;

    const second = setupRunner(); // simulated new Agent incarnation (restart)
    const p2 = second.runner.execute(a);
    await waitFor(() => second.runtime.runCount === 1, "job re-admitted in new incarnation");
    second.runtime.releaseNext();
    await p2;

    expect(first.runtime.runCount).toBe(1);
    expect(second.runtime.runCount).toBe(1); // no cross-incarnation suppression exists
  });
});

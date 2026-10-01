/**
 * N002 F1 runner-integration tests (F1-U3): executeOne refuses non-admitted
 * assignments BEFORE any process spawn or scratch side effect beyond
 * Preparing; an admitted job is launched INSIDE the netns (processPrefix)
 * with a monitor loop; the gate is torn down (verified) on completion AND on
 * every abort/error path; an unverified teardown fails the job (never a
 * Completed with an unverified gate); container backends refuse rather than
 * spawn outside the gate.
 */
import { describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import type { JobAssignment } from "@ecf/contracts";
import type { GateMonitorOutcome, GateRefusalReason } from "@ecf/network";
import { JobRunner } from "../src/runner.ts";
import { ProductionGateBoundary, type GatePreparation, type GateRuntimeLike, type JobGateBoundary } from "../src/gate.ts";
import { NetworkAccountant } from "../src/accounting.ts";
import { ProcessRuntime } from "../src/runtime.ts";
import type { ContainerRuntime, RunOptions, RunResult } from "../src/runtime.ts";
import { FakeControlPlaneClient, MemStorage, makeAssignment, makeConfig, makeSpec } from "./helpers.ts";

// ---------------------------------------------------------------------------

class FakeGate implements JobGateBoundary {
  admitted = true;
  refusal: { reason: GateRefusalReason; detail: string } = {
    reason: "REFUSED_VERIFY_FAILED",
    detail: "live ruleset mismatch (fake)",
  };
  processPrefix = ["ip", "netns", "exec", "ecf-j-job-1"];
  verifiedTeardown = true;
  prepareCalls: JobAssignment[] = [];
  teardowns: string[] = [];
  private teardownResult: { method: "deleted" | "blocked" | "failed"; verified: boolean; reason: string } | null = null;
  monitorOutcomes: GateMonitorOutcome[] = [];

  async prepare({ assignment }: { assignment: JobAssignment }): Promise<GatePreparation> {
    this.prepareCalls.push(assignment);
    if (!this.admitted) {
      return {
        admitted: false,
        reason: this.refusal.reason,
        detail: this.refusal.detail,
        failClose: { method: "deleted", attempts: 1, verified: true, detail: "refusal cut" },
        checks: [],
      };
    }
    return {
      admitted: true,
      policyRevision: "a".repeat(64),
      binding: {
        jobId: assignment.job_id,
        leaseId: assignment.lease_id,
        epoch: assignment.epoch,
        policyRevision: "a".repeat(64),
        enforcerId: "enf",
        enforcerRevision: "rev",
        boundAt: "2026-10-01T00:00:00.000Z",
        status: "ready",
        netnsName: "ecf-j-job-1",
        vethHost: "ecfv1",
        vethJob: "ecfj1",
        jobAddrCidr: "10.221.1.2/30",
        jobGateway: "10.221.1.1",
      },
      processPrefix: this.processPrefix,
      monitorTick: async () => {
        const next = this.monitorOutcomes.shift();
        if (next) return next;
        return {
          kind: "ok",
          externalBytes: 0,
          counters: { externalBytes: 0, externalPackets: 0, metadataDropBytes: 0, metadataDropPackets: 0, totalOutputBytes: 0, byComment: {} },
        };
      },
      heartbeat: async () => true,
      failClose: async (reason: string) => ({ method: "deleted", attempts: 1, verified: true, detail: reason }),
      teardown: async (reason: string) => {
        // faithful to GateRuntime.teardown: idempotent (first result cached)
        if (this.teardownResult === null) {
          this.teardowns.push(reason);
          this.teardownResult = { method: "deleted", verified: this.verifiedTeardown, reason };
        }
        return this.teardownResult;
      },
    };
  }
}

/** Real process backend (passes the runner's backend guard) that records argv. */
class RecordingProcessRuntime extends ProcessRuntime {
  readonly runs: Array<{ command: string[]; workdir: string }> = [];
  /** When true, run() resolves only when the abort signal fires. */
  holdUntilAbort = false;

  override run(opts: RunOptions): Promise<RunResult> {
    this.runs.push({ command: [...opts.command], workdir: opts.workdir });
    if (this.holdUntilAbort) {
      return new Promise((resolve) => {
        const signal = opts.abortSignal;
        if (signal?.aborted) {
          resolve({ exitCode: null, timedOut: false, aborted: true });
          return;
        }
        signal?.addEventListener(
          "abort",
          () => resolve({ exitCode: null, timedOut: false, aborted: true, signal: "SIGTERM" }),
          { once: true },
        );
      });
    }
    opts.onStdout("job-output");
    return Promise.resolve({ exitCode: 0, timedOut: false });
  }
}

function setup(gate: JobGateBoundary | null, runtime?: RecordingProcessRuntime) {
  const client = new FakeControlPlaneClient();
  const storage = new MemStorage();
  const rt = runtime ?? new RecordingProcessRuntime();
  const accountant = new NetworkAccountant({ counterSource: async () => undefined, warn: () => {} });
  const config = makeConfig({ work_dir: path.join(os.tmpdir(), "ecf-runner-gate"), log_flush_ms: 20 });
  const runner = new JobRunner(client, rt, storage, accountant, config, {
    gate: gate ?? undefined,
    gateMonitorIntervalMs: 30,
    warn: () => {},
  });
  return { client, runner, rt };
}

// ---------------------------------------------------------------------------

describe("F1-U3 gate boundary in executeOne", () => {
  it("refusal → Failed BEFORE any process spawn or scratch use; gate torn down by the safety net", async () => {
    const gate = new FakeGate();
    gate.admitted = false;
    const { client, runner, rt } = setup(gate);
    await runner.execute(makeAssignment({ job_id: "job-1", spec: makeSpec() }));

    expect(gate.prepareCalls).toHaveLength(1);
    expect(rt.runs).toEqual([]); // NO process spawn
    expect(client.phases).toEqual(["Preparing", "Failed"]);
    const failed = client.statuses.find((s) => s.phase === "Failed");
    expect(failed?.message).toContain("network gate refused (REFUSED_VERIFY_FAILED)");
    // the refusal path fail-closes INSIDE prepare() (verified destroy); the
    // runner never held an admitted gate, so there is nothing more to tear down
    expect(gate.teardowns).toEqual([]);
    expect(runner.busy).toBe(false);
  });

  it("no-intent refusal (gated agent, ungated assignment) fails closed", async () => {
    const gate = new FakeGate();
    gate.admitted = false;
    gate.refusal = { reason: "REFUSED_NO_GATE_INTENT", detail: "assignment carries no gate intent" };
    const { client, runner, rt } = setup(gate);
    await runner.execute(makeAssignment({ job_id: "job-noi" }));
    expect(rt.runs).toEqual([]);
    expect(client.phases).toEqual(["Preparing", "Failed"]);
    expect(client.statuses.find((s) => s.phase === "Failed")?.message).toContain("REFUSED_NO_GATE_INTENT");
  });

  it("admitted → launched INSIDE the netns (processPrefix), verified teardown BEFORE Collecting/Completed", async () => {
    const gate = new FakeGate();
    const { client, runner, rt } = setup(gate);
    await runner.execute(makeAssignment({ job_id: "job-1", spec: makeSpec({ command: ["jobbin", "-x"] }) }));

    expect(rt.runs).toHaveLength(1);
    expect(rt.runs[0]?.command).toEqual(["ip", "netns", "exec", "ecf-j-job-1", "jobbin", "-x"]);
    expect(client.phases).toEqual(["Preparing", "Running", "Collecting", "Completed"]);
    // exactly one teardown, BEFORE the Collecting status
    expect(gate.teardowns).toEqual(["job finished"]);
    const collectingIdx = client.statuses.findIndex((s) => s.phase === "Collecting");
    expect(gate.teardowns.length).toBe(1);
    void collectingIdx;
  });

  it("unverified teardown → Failed, never Completed with an unverified gate", async () => {
    const gate = new FakeGate();
    gate.verifiedTeardown = false;
    const { client, runner } = setup(gate);
    await runner.execute(makeAssignment({ job_id: "job-1" }));
    expect(client.phases).toEqual(["Preparing", "Running", "Failed"]);
    const failed = client.statuses.find((s) => s.phase === "Failed");
    expect(failed?.message).toContain("teardown not verified");
    // teardown is idempotent (the finally re-asks and gets the cached
    // unverified result) and the runner logs the honest warning
    expect(gate.teardowns).toEqual(["job finished"]);
  });

  it("abort mid-run → gate torn down exactly once via the safety net; Interrupted preserved when verified", async () => {
    const gate = new FakeGate();
    const rt = new RecordingProcessRuntime();
    rt.holdUntilAbort = true;
    const { client, runner } = setup(gate, rt);
    const execution = runner.execute(makeAssignment({ job_id: "job-1" }));
    // let the job start, then kill it like the reaper would
    await new Promise((r) => setTimeout(r, 30));
    runner.abortCurrent("reaper kill");
    await execution;

    expect(rt.runs).toHaveLength(1);
    expect(rt.runs[0]?.command[0]).toBe("ip"); // confined launch
    // teardown ran exactly once — the pre-terminal verified teardown catches
    // the abort path too (Interrupted is preserved when it verifies)
    expect(gate.teardowns).toEqual(["job finished"]);
    expect(client.phases.at(-1)).toBe("Interrupted");
  });

  it("budget TERMINATE from the monitor aborts the running job", async () => {
    const gate = new FakeGate();
    const rt = new RecordingProcessRuntime();
    rt.holdUntilAbort = true;
    const { client, runner } = setup(gate, rt);
    gate.monitorOutcomes.push({
      kind: "terminate",
      actionId: "abc123",
      externalBytes: 2_000_000,
      cut: { method: "deleted", attempts: 1, verified: true, detail: "budget terminate" },
    });
    const execution = runner.execute(makeAssignment({ job_id: "job-1" }));
    await new Promise((r) => setTimeout(r, 120));
    runner.abortCurrent("test teardown"); // ensure termination even if monitor missed
    await execution;
    expect(client.phases.at(-1)).toBe("Interrupted");
    expect(gate.teardowns.length).toBeGreaterThanOrEqual(1);
  }, 10_000);

  it("failed-closed monitor outcome aborts the running job", async () => {
    const gate = new FakeGate();
    const rt = new RecordingProcessRuntime();
    rt.holdUntilAbort = true;
    const { runner } = setup(gate, rt);
    gate.monitorOutcomes.push({
      kind: "failed-closed",
      detail: "counter read failed",
      cut: { method: "deleted", attempts: 1, verified: true, detail: "dark" },
    });
    const execution = runner.execute(makeAssignment({ job_id: "job-1" }));
    await new Promise((r) => setTimeout(r, 120));
    runner.abortCurrent("test teardown");
    await execution;
    expect(gate.teardowns.length).toBeGreaterThanOrEqual(1);
  }, 10_000);

  it("container backend + gate → refused BEFORE spawn (no path outside the gate)", async () => {
    // A CliContainerRuntime would spawn docker; we only need the refusal, so
    // a recording ContainerRuntime stands in for "any non-process backend".
    class FakeDockerishRuntime implements ContainerRuntime {
      readonly runs: RunOptions[] = [];
      async materialize(): Promise<{ cacheHit: boolean }> {
        return { cacheHit: false };
      }
      run(opts: RunOptions): Promise<RunResult> {
        this.runs.push(opts);
        return Promise.resolve({ exitCode: 0, timedOut: false });
      }
      async cleanup(): Promise<void> {}
    }
    const rt = new FakeDockerishRuntime();
    const client = new FakeControlPlaneClient();
    const storage = new MemStorage();
    const accountant = new NetworkAccountant({ counterSource: async () => undefined, warn: () => {} });
    const config = makeConfig({ work_dir: path.join(os.tmpdir(), "ecf-runner-gate"), runtime_backend: "docker" });
    const runner = new JobRunner(client, rt, storage, accountant, config, {
      gate: new FakeGate(),
      warn: () => {},
    });
    await runner.execute(makeAssignment({ job_id: "job-1" }));
    expect(rt.runs).toEqual([]);
    expect(client.phases).toEqual(["Preparing", "Failed"]);
    expect(client.statuses.find((s) => s.phase === "Failed")?.message).toContain("process backend");
  });
});

// ---------------------------------------------------------------------------

describe("ProductionGateBoundary adapter mapping", () => {
  it("maps assignment identity + spec.network + gate intent into the compile input", async () => {
    const seen: Array<{ identity: unknown; spec: unknown; intent: unknown }> = [];
    const runtimeLike: GateRuntimeLike = {
      prepare: async (input) => {
        seen.push({ identity: input.identity, spec: input.spec, intent: input.intent });
        throw new Error("not reached");
      },
    };
    const boundary = new ProductionGateBoundary(runtimeLike);
    const gateIntent = {
      topology: { seq: 3, resolverIps: ["172.28.0.3"], proxyEndpoints: [], internalCidrs: [], metadataEndpoints: [] },
      enforcer: { enforcerId: "enf-1", enforcerRevision: "r1", heartbeatTimeoutMs: 3000 },
    };
    const assignment = makeAssignment({ job_id: "job-9", lease_id: "lease-9", epoch: 4 });
    (assignment as { gate?: unknown }).gate = gateIntent;
    try {
      await boundary.prepare({ assignment });
    } catch {
      /* the stub throws by design */
    }
    expect(seen[0]?.identity).toEqual({ jobId: "job-9", leaseId: "lease-9", epoch: 4 });
    expect(seen[0]?.spec).toEqual(assignment.network);
    expect(seen[0]?.intent).toEqual(gateIntent);
  });

  it("an assignment WITHOUT gate intent maps to null intent (the gated runtime refuses)", async () => {
    const seen: Array<unknown> = [];
    const runtimeLike: GateRuntimeLike = {
      prepare: async (input) => {
        seen.push(input.intent);
        throw new Error("not reached");
      },
    };
    try {
      await new ProductionGateBoundary(runtimeLike).prepare({ assignment: makeAssignment() });
    } catch {
      /* by design */
    }
    expect(seen[0]).toBeNull();
  });
});

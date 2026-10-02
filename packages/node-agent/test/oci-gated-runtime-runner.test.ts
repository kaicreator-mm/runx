/**
 * NET001 A1 lane runner-integration tests (N13/N14): through the real
 * JobRunner with a structural fake adapter. N13: absent/unsupported
 * capability refuses typed BEFORE Running with zero processes. N14: on the
 * lane the legacy runtime AND the legacy gate are never touched (zero calls)
 * and there is no fallback path. The legacy lifecycle semantics (statuses,
 * verified teardown before terminal, abort mapping, env scrubbing) hold
 * identically on the lane.
 */
import { describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import type { JobAssignment } from "@ecf/contracts";
import type { AdmittedGate } from "@ecf/network";
import { JobRunner } from "../src/runner.ts";
import type { JobGateBoundary } from "../src/gate.ts";
import type {
  GatedOciSupportVerdict,
  OciGatedLaneRuntime,
  OciGatedLaunchPolicy,
  OciGatedPrepared,
  OciGatedPrepareRequest,
  OciGatedTeardownResult,
  RevisionBackedJobLane,
  RevisionBackedJobResolution,
} from "../src/oci-gated-runtime.ts";
import { NetworkAccountant } from "../src/accounting.ts";
import type { ContainerRuntime, RunResult } from "../src/runtime.ts";
import { FakeControlPlaneClient, MemStorage, makeAssignment, makeConfig, makeSpec, DIGEST } from "./helpers.ts";

// ---------------------------------------------------------------------------

const REPO = "registry.example/ecf/job";

function resolutionFor(a: JobAssignment): RevisionBackedJobResolution {
  return {
    consumer: { consumer_kind: "job", job_id: a.job_id, lease_id: a.lease_id, epoch: a.epoch },
    revision: { revision_id: "rev-1", repository: REPO, manifest_digest: DIGEST },
  };
}

function gateStub(): AdmittedGate {
  return {
    admitted: true,
    policyRevision: "a".repeat(64),
    binding: {
      jobId: "job-1",
      leaseId: "lease-1",
      epoch: 1,
      policyRevision: "a".repeat(64),
      enforcerId: "enf",
      enforcerRevision: "rev",
      boundAt: "2026-10-02T00:00:00.000Z",
      status: "ready",
      netnsName: "ecf-j-job-1",
      vethHost: "ecfv1",
      vethJob: "ecfj1",
      jobAddrCidr: "10.221.1.2/30",
      jobGateway: "10.221.1.1",
    },
    processPrefix: ["nsenter", "-t", "4321", "-n"],
    monitorTick: async () => ({
      kind: "ok",
      externalBytes: 0,
      counters: { externalBytes: 0, externalPackets: 0, metadataDropBytes: 0, metadataDropPackets: 0, totalOutputBytes: 0, byComment: {} },
    }),
    heartbeat: async () => true,
    failClose: async () => ({ method: "deleted", attempts: 1, verified: true, detail: "stub" }),
    teardown: async (reason: string) => ({ method: "deleted", verified: true, reason }),
  };
}

class FakeLane implements OciGatedLaneRuntime {
  support: GatedOciSupportVerdict = { supported: true };
  readonly prepareCalls: OciGatedPrepareRequest[] = [];
  readonly launchCalls: OciGatedLaunchPolicy[] = [];
  readonly teardownReasons: string[] = [];
  teardownResult: OciGatedTeardownResult = {
    workloadAbsent: true,
    gate: { method: "deleted", verified: true, reason: "" },
    holderAbsent: true,
    verified: true,
  };
  holdUntilAbort = false;
  /** Observed client phases at first teardown (ordering assertion seam). */
  phasesAtFirstTeardown: string[] | null = null;
  /** Mirrors the real adapter: the first teardown result is cached. */
  private cachedTeardown: OciGatedTeardownResult | null = null;

  supports(_r: RevisionBackedJobResolution): GatedOciSupportVerdict {
    return this.support;
  }

  prepare(req: OciGatedPrepareRequest): Promise<OciGatedPrepared> {
    this.prepareCalls.push(req);
    return Promise.resolve({
      owner: req.owner,
      target: { holderContainerId: "cid-holder", namespacePid: 4321, namespaceInode: 4026539999, owner: req.owner },
      holderName: "ecfn1h-x",
      workloadName: "ecfn1w-x",
      workspaceRoot: req.workspace,
      imageRef: `${req.resolution.revision.repository}@${req.resolution.revision.manifest_digest}`,
      imageId: `sha256:${"e".repeat(64)}`,
      cacheHit: true,
      gate: gateStub(),
    });
  }

  launch(_prepared: OciGatedPrepared, policy: OciGatedLaunchPolicy): Promise<RunResult> {
    this.launchCalls.push(policy);
    if (this.holdUntilAbort) {
      return new Promise((resolve) => {
        const signal = policy.abortSignal;
        if (signal?.aborted) {
          resolve({ exitCode: null, timedOut: false, aborted: true });
          return;
        }
        signal?.addEventListener("abort", () => resolve({ exitCode: null, timedOut: false, aborted: true, signal: "SIGTERM" }), { once: true });
      });
    }
    policy.onStdout("lane-output");
    return Promise.resolve({ exitCode: 0, timedOut: false });
  }

  teardown(_prepared: OciGatedPrepared, reason: string): Promise<OciGatedTeardownResult> {
    if (this.cachedTeardown !== null) return Promise.resolve(this.cachedTeardown);
    if (this.teardownReasons.length === 0) this.phasesAtFirstTeardown = this.observePhases?.() ?? null;
    this.teardownReasons.push(reason);
    this.cachedTeardown = { ...this.teardownResult, gate: { ...this.teardownResult.gate, reason } };
    return Promise.resolve(this.cachedTeardown);
  }

  observePhases: (() => string[]) | null = null;
}

/** Legacy backend spy: any call on the lane is a test failure. */
class LegacyRuntimeSpy implements ContainerRuntime {
  readonly calls: string[] = [];
  async materialize(): Promise<{ cacheHit: boolean }> {
    this.calls.push("materialize");
    return { cacheHit: true };
  }
  run(): Promise<RunResult> {
    this.calls.push("run");
    return Promise.resolve({ exitCode: 0, timedOut: false });
  }
  async cleanup(): Promise<void> {
    this.calls.push("cleanup");
  }
}

class LegacyGateSpy implements JobGateBoundary {
  prepareCalls = 0;
  prepare(): Promise<never> {
    this.prepareCalls += 1;
    throw new Error("legacy gate must never run on the A1 lane");
  }
}

function setup(opts: { lane?: RevisionBackedJobLane | null; ociGated?: OciGatedLaneRuntime | null } = {}) {
  const client = new FakeControlPlaneClient();
  const storage = new MemStorage();
  const rt = new LegacyRuntimeSpy();
  const gate = new LegacyGateSpy();
  const accountant = new NetworkAccountant({ counterSource: async () => undefined, warn: () => {} });
  const config = makeConfig({ work_dir: path.join(os.tmpdir(), "ecf-runner-net001"), log_flush_ms: 20 });
  const runner = new JobRunner(client, rt, storage, accountant, config, {
    gate,
    gateMonitorIntervalMs: 30,
    warn: () => {},
    ...(opts.lane !== undefined ? { revisionLane: opts.lane } : {}),
    ...(opts.ociGated !== undefined ? { ociGated: opts.ociGated } : {}),
  });
  return { client, storage, runner, rt, gate };
}

const laneOf = (fn: (a: JobAssignment) => RevisionBackedJobResolution | null): RevisionBackedJobLane => ({ resolve: fn });

// ---------------------------------------------------------------------------

describe("NET001-N13 missing capability ⇒ typed refusal before RUNNING, zero processes", () => {
  it("ociGated absent: REFUSED_GATED_OCI_CAPABILITY_ABSENT, zero adapter/legacy/gate activity", async () => {
    const { client, runner, rt, gate } = setup({ lane: laneOf((a) => resolutionFor(a)), ociGated: null });
    await runner.execute(makeAssignment());
    expect(client.phases).toEqual(["Preparing", "Failed"]);
    expect(client.statuses.find((s) => s.phase === "Failed")?.message).toContain("REFUSED_GATED_OCI_CAPABILITY_ABSENT");
    expect(rt.calls).toEqual([]);
    expect(gate.prepareCalls).toBe(0);
    expect(client.phases).not.toContain("Running");
  });

  it("supports() false: REFUSED_GATED_OCI_CAPABILITY_UNSUPPORTED, adapter prepare never reached", async () => {
    const lane = new FakeLane();
    lane.support = { supported: false, reason: "revision platform linux/arm64 does not match host capability linux/amd64" };
    const { client, runner, rt, gate } = setup({ lane: laneOf((a) => resolutionFor(a)), ociGated: lane });
    await runner.execute(makeAssignment());
    expect(client.phases).toEqual(["Preparing", "Failed"]);
    expect(client.statuses.find((s) => s.phase === "Failed")?.message).toContain("REFUSED_GATED_OCI_CAPABILITY_UNSUPPORTED");
    expect(lane.prepareCalls).toEqual([]);
    expect(rt.calls).toEqual([]);
    expect(gate.prepareCalls).toBe(0);
  });

  it("no lane resolver at all: the legacy path runs unchanged (branch inertness)", async () => {
    const { client, runner, rt, gate } = setup({});
    await runner.execute(makeAssignment());
    // the legacy gate boundary ran (and refused — the spy throws), proving the
    // branch never fired without a resolver
    expect(gate.prepareCalls).toBe(1);
    expect(rt.calls).toContain("cleanup");
    expect(client.phases).toEqual(["Preparing", "Failed"]);
  });
});

describe("NET001-N14 on the lane the legacy runtime+gate are never touched", () => {
  it("happy path: full lifecycle through the adapter, legacy spies at zero, env scrubbed, teardown before Collecting", async () => {
    const lane = new FakeLane();
    const { client, runner, rt, gate } = setup({ lane: laneOf((a) => resolutionFor(a)), ociGated: lane });
    lane.observePhases = () => client.phases;
    await runner.execute(
      makeAssignment({
        spec: makeSpec({
          env: { PLAIN: "z", ECF_API_TOKEN: "must-never-reach-the-lane" },
        }),
      }),
    );
    expect(client.phases).toEqual(["Preparing", "Running", "Collecting", "Completed"]);
    // N14: zero legacy activity on the lane
    expect(rt.calls).toEqual([]);
    expect(gate.prepareCalls).toBe(0);
    // the lane executed the RT001 projection identity verbatim
    expect(lane.prepareCalls[0]?.resolution.revision.manifest_digest).toBe(DIGEST);
    expect(lane.prepareCalls[0]?.intent).toBeNull(); // no gate intent on the fixture assignment
    // K5: the credential-shaped key was scrubbed before the lane saw the env
    const env = lane.launchCalls[0]?.env ?? {};
    expect(env.ECF_API_TOKEN).toBeUndefined();
    expect(env.PLAIN).toBe("z");
    expect(env.ECF_ARTIFACT_DIR).toBe("/workspace/ecf-artifacts");
    // verified teardown happened BEFORE Collecting
    expect(lane.teardownReasons).toEqual(["job finished"]);
    expect(lane.phasesAtFirstTeardown).toEqual(["Preparing", "Running"]);
    expect(client.logText()).toContain("lane-output");
  });

  it("unverified adapter teardown ⇒ Failed, never Completed (the legacy rule, unchanged)", async () => {
    const lane = new FakeLane();
    lane.teardownResult = {
      workloadAbsent: true,
      gate: { method: "failed", verified: false, reason: "job finished" },
      holderAbsent: true,
      verified: false,
    };
    const { client, runner } = setup({ lane: laneOf((a) => resolutionFor(a)), ociGated: lane });
    await runner.execute(makeAssignment());
    expect(client.phases).toEqual(["Preparing", "Running", "Failed"]);
    expect(client.statuses.find((s) => s.phase === "Failed")?.message).toContain("teardown not verified");
  });

  it("abort mid-launch ⇒ Interrupted + the teardown safety net ran", async () => {
    const lane = new FakeLane();
    lane.holdUntilAbort = true;
    const { client, runner } = setup({ lane: laneOf((a) => resolutionFor(a)), ociGated: lane });
    const execution = runner.execute(makeAssignment());
    await new Promise((r) => setTimeout(r, 60));
    runner.abortCurrent("reaper kill");
    await execution;
    expect(client.phases.at(-1)).toBe("Interrupted");
    expect(lane.teardownReasons.length).toBeGreaterThanOrEqual(1);
  });

  it("lane resolver returning null falls through to the legacy path", async () => {
    const { client, runner, rt, gate } = setup({ lane: laneOf(() => null), ociGated: new FakeLane() });
    await runner.execute(makeAssignment());
    expect(gate.prepareCalls).toBe(1); // legacy gate boundary ran
    expect(rt.calls).toContain("cleanup"); // legacy runtime cleanup ran
    expect(client.phases).toContain("Preparing");
  });
});

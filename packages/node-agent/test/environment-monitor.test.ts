/**
 * T08 F-D02 regressions: gated Environment executions run through the SAME
 * ExecutionSupervisor lifecycle services as the Job lane and get
 * Job-equivalent budget/counter/heartbeat monitoring with fail-closed
 * failures — a monitor error, a budget TERMINATE or a failed-closed outcome
 * aborts the in-flight workload and yields an AMBIGUOUS result (never
 * TERMINAL), after a verified true-idle teardown.
 *
 * Also covers F-D04's environment half: drain/abort of in-flight work.
 */
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EnvironmentCapabilityDescriptorSchema,
  NetworkSpecSchema,
} from "@ecf/contracts";
import type { AdmittedGate, GateMonitorOutcome } from "@ecf/network";
import type { GatedOciSupportVerdict, OciGatedLaunchPolicy, OciGatedPrepareRequest, OciGatedPrepared, OciGatedTeardownResult, RevisionBackedJobResolution } from "../src/oci-gated-runtime.ts";
import type { RunResult } from "../src/runtime.ts";
import { ExecutionSupervisor } from "../src/supervisor/index.ts";
import { EnvironmentRunner, ownerWorkspacePath } from "../src/environment-runner.ts";
import type { EnvironmentAgentTransport, EnvironmentOciRuntime } from "../src/environment-runner.ts";
import type {
  EnvironmentAgentCommand,
  EnvironmentAgentPollRequest,
  EnvironmentAgentResult,
  EnvironmentAgentResultAck,
  EnvironmentExecuteCommand,
} from "../../contracts/src/environment-command.ts";

const DIGEST = `sha256:${"c".repeat(64)}` as const;
const NETWORK = NetworkSpecSchema.parse({});
const OWNER = {
  env_id: "env-node-1",
  generation: 1,
  owner_id: "owner-node-1",
  allocation: { kind: "fixed_pool" as const, allocation_id: "alloc-node-1" },
};

/** A complete fake AdmittedGate — the monitored shape every real gate has. */
class FakeAdmittedGate {
  monitorOutcomes: GateMonitorOutcome[] = [];
  tickErrors: Error[] = [];
  monitorTickCalls = 0;
  heartbeatCalls = 0;
  readonly binding = {
    jobId: "environment:env-node-1:execution-run-env003",
    leaseId: "environment-fixed:alloc-node-1",
    epoch: 1,
    policyRevision: "b".repeat(64),
    enforcerId: "enf",
    enforcerRevision: "rev",
    boundAt: "2026-10-01T00:00:00.000Z",
    status: "ready" as const,
    netnsName: "ecf-env-1",
    vethHost: "ecfv-env-1",
    vethJob: "ecfj-env-1",
    jobAddrCidr: "10.221.9.2/30",
    jobGateway: "10.221.9.1",
  };

  monitorTick(): Promise<GateMonitorOutcome> {
    this.monitorTickCalls += 1;
    const err = this.tickErrors.shift();
    if (err != null) return Promise.reject(err);
    const next = this.monitorOutcomes.shift();
    if (next != null) return Promise.resolve(next);
    return Promise.resolve({
      kind: "ok",
      externalBytes: 0,
      counters: { externalBytes: 0, externalPackets: 0, metadataDropBytes: 0, metadataDropPackets: 0, totalOutputBytes: 0, byComment: {} },
    });
  }
  heartbeat(): Promise<boolean> {
    this.heartbeatCalls += 1;
    return Promise.resolve(true);
  }
  failClose(reason: string) {
    return Promise.resolve({ method: "deleted" as const, attempts: 1, verified: true, detail: reason });
  }
  teardown(reason: string) {
    this.teardownReasons.push(reason);
    return Promise.resolve({ method: "deleted" as const, verified: true, reason });
  }
  teardownReasons: string[] = [];
}

class MonitoredFakeOci implements EnvironmentOciRuntime {
  gate = new FakeAdmittedGate();
  /** When true, launch resolves only when the abort signal fires. */
  holdUntilAbort = false;
  abortedLaunch = false;
  launchCalls = 0;
  prepareCalls = 0;
  teardownCalls = 0;
  teardownDone = false;

  capabilityDescriptor() {
    return EnvironmentCapabilityDescriptorSchema.parse({
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: "1",
      tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft" }],
    });
  }
  supports(_resolution: RevisionBackedJobResolution): GatedOciSupportVerdict {
    return { supported: true };
  }
  async prepare(req: OciGatedPrepareRequest): Promise<OciGatedPrepared> {
    this.prepareCalls += 1;
    return {
      owner: req.owner,
      target: { holderContainerId: "holder-env003", namespacePid: 1234, namespaceInode: 5678, owner: req.owner },
      holderName: "holder-env003",
      workloadName: "workload-env003",
      workloadContainerId: "workload-id-env003",
      workspaceRoot: req.workspace,
      imageRef: `${req.resolution.revision.repository}@${req.resolution.revision.manifest_digest}`,
      imageId: "sha256:image-env003",
      cacheHit: false,
      gate: this.gate as unknown as AdmittedGate,
    };
  }
  async launch(_prepared: OciGatedPrepared, policy: OciGatedLaunchPolicy): Promise<RunResult> {
    this.launchCalls += 1;
    if (this.holdUntilAbort) {
      return await new Promise<RunResult>((resolve) => {
        const signal = policy.abortSignal;
        if (signal?.aborted) {
          this.abortedLaunch = true;
          resolve({ exitCode: null, timedOut: false, aborted: true });
          return;
        }
        signal?.addEventListener(
          "abort",
          () => {
            this.abortedLaunch = true;
            resolve({ exitCode: null, timedOut: false, aborted: true, signal: "SIGTERM" });
          },
          { once: true },
        );
      });
    }
    policy.onStdout("hello-env003\n");
    return { exitCode: 0, timedOut: false };
  }
  async teardown(_prepared: OciGatedPrepared, _reason: string): Promise<OciGatedTeardownResult> {
    this.teardownCalls += 1;
    this.teardownDone = true;
    return { workloadAbsent: true, holderAbsent: true, gate: { verified: true } as OciGatedTeardownResult["gate"], verified: true };
  }
}

class QueueTransport implements EnvironmentAgentTransport {
  readonly results: EnvironmentAgentResult[] = [];
  private readonly queue: EnvironmentAgentCommand[];
  constructor(queue: EnvironmentAgentCommand[]) {
    this.queue = [...queue];
  }
  async poll(_request: EnvironmentAgentPollRequest): Promise<EnvironmentAgentCommand | null> {
    return this.queue.shift() ?? null;
  }
  async result(result: EnvironmentAgentResult): Promise<EnvironmentAgentResultAck> {
    this.results.push(result);
    return { ack: true, disposition: "accepted", reason: null };
  }
}

function executeCommand(incarnation: string): EnvironmentExecuteCommand {
  return {
    command_kind: "execute",
    command_id: `execute-${incarnation}`,
    ...OWNER,
    agent_incarnation_id: incarnation,
    op_id: "op-execute-env003",
    execution_id: "execution-run-env003",
    required_capability: {
      protocol: "runx-environment" as const,
      protocol_version: "1" as const,
      workspace_contract_version: "1",
      checkpoint_contract_version: "0.4.0-chk001-r1" as const,
      platform: "linux/amd64",
      network_enforcer: "n001-netns-nft" as const,
      oci_runtime: "net001-gated-oci" as const,
    },
    revision: {
      revision_id: "revision-env003",
      repository: "registry.example.test/env003",
      manifest_digest: DIGEST,
      platform: "linux/amd64",
      source: { kind: "prebuilt" },
    },
    network: NETWORK,
    gate: {
      topology: { seq: 11, resolverIps: ["10.0.0.2"], proxyEndpoints: [], internalCidrs: [], metadataEndpoints: [] },
      enforcer: { enforcerId: "env003-enforcer", enforcerRevision: "n001-r1", heartbeatTimeoutMs: 3000 },
    },
    execution: {
      command: ["/bin/sh", "-lc", "printf env003"],
      timeout_seconds: 30,
      side_effects: "none",
      env: {},
      workdir: null,
    },
  };
}

async function makeRunner(oci: MonitoredFakeOci, extra: { supervisor?: ExecutionSupervisor } = {}): Promise<{
  runner: EnvironmentRunner;
  transport: QueueTransport;
  cleanup: () => Promise<void>;
}> {
  const workspaceBase = await mkdtemp(path.join(tmpdir(), "ecf-env-mon-"));
  // execute() asserts the owner Workspace Root is current — pre-create it.
  await mkdir(ownerWorkspacePath(workspaceBase, OWNER), { recursive: true });
  const command = executeCommand("inc-1");
  const transport = new QueueTransport([command]);
  const runner = new EnvironmentRunner({
    agentId: "agent-env",
    agentEpoch: 1,
    incarnationId: "inc-1",
    transport,
    oci,
    storage: {
      scheme: "mem",
      async put(key, data) {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array();
        return { size_bytes: bytes.byteLength };
      },
      async getBytes() {
        return undefined;
      },
      async head() {
        return undefined;
      },
      async delete() {},
      async list() {
        return [];
      },
      async getSignedUrl() {
        return undefined;
      },
    },
    workspaceBase,
    pollIntervalMs: 60_000,
    ...(extra.supervisor != null ? { supervisor: extra.supervisor } : {}),
  });
  return {
    runner,
    transport,
    cleanup: async () => {
      await rm(workspaceBase, { recursive: true, force: true });
    },
  };
}

describe("gated Environment monitoring (F-D02, fail-closed negatives)", () => {
  it("monitor tick error aborts the in-flight workload and yields AMBIGUOUS after verified teardown", async () => {
    const oci = new MonitoredFakeOci();
    oci.holdUntilAbort = true;
    oci.gate.tickErrors.push(new Error("nft counters unreadable (fake)"));
    const { runner, transport, cleanup } = await makeRunner(oci, { supervisor: new ExecutionSupervisor({ monitorIntervalMs: 20, warn: () => {} }) });
    try {
    const promise = runner.runOnce();
    await new Promise((r) => setTimeout(r, 100));
    await promise;
    expect(oci.launchCalls).toBe(1);
    expect(oci.abortedLaunch).toBe(true);
    // terminal verified teardown + the idempotent safety-net re-ask after the
    // fail-closed terminal refusal (the real adapter caches the first result).
    expect(oci.teardownCalls).toBe(2);
    const submitted = transport.results[0] as Extract<EnvironmentAgentResult, { command_kind: "execute"; status: "AMBIGUOUS" }> | undefined;
    expect(submitted?.status).toBe("AMBIGUOUS");
    expect(submitted?.reason).toContain("failed closed");
    expect(submitted?.idle).toEqual({ owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true });
    expect(transport.results).toHaveLength(1);
    } finally {
      await cleanup();
    }
  }, 10_000);

  it("budget TERMINATE from the monitor aborts the workload, fail-closed AMBIGUOUS", async () => {
    const oci = new MonitoredFakeOci();
    oci.holdUntilAbort = true;
    oci.gate.monitorOutcomes.push({
      kind: "terminate",
      actionId: "term-1",
      externalBytes: 5_000_000,
      cut: { method: "deleted", attempts: 1, verified: true, detail: "budget terminate" },
    });
    const { runner, transport, cleanup } = await makeRunner(oci, { supervisor: new ExecutionSupervisor({ monitorIntervalMs: 20, warn: () => {} }) });
    try {
      await runner.runOnce();
      expect(oci.abortedLaunch).toBe(true);
      const submitted = transport.results[0] as Extract<EnvironmentAgentResult, { command_kind: "execute"; status: "AMBIGUOUS" }> | undefined;
      expect(submitted?.status).toBe("AMBIGUOUS");
      expect(submitted?.reason).toContain("budget terminate");
    } finally {
      await cleanup();
    }
  }, 10_000);

  it("an executed Environment command is monitored at all (monitor ticked during launch)", async () => {
    const oci = new MonitoredFakeOci();
    oci.holdUntilAbort = true;
    const { runner, cleanup } = await makeRunner(oci, { supervisor: new ExecutionSupervisor({ monitorIntervalMs: 15, warn: () => {} }) });
    try {
      const promise = runner.runOnce();
      await new Promise((r) => setTimeout(r, 80));
      await runner.abortAndDrain("test end");
      await promise;
      expect(oci.gate.monitorTickCalls).toBeGreaterThanOrEqual(1);
    } finally {
      await cleanup();
    }
  }, 10_000);
});

describe("Environment drain/abort (F-D04)", () => {
  it("abortAndDrain aborts the in-flight launch and resolves only after the true-idle teardown", async () => {
    const oci = new MonitoredFakeOci();
    oci.holdUntilAbort = true;
    const { runner, transport, cleanup } = await makeRunner(oci);
    try {
    const promise = runner.runOnce();
    await new Promise((r) => setTimeout(r, 60));
    expect(oci.launchCalls).toBe(1);
    const drained = runner.abortAndDrain("control-plane release");
    await drained;
    await promise;
    expect(oci.abortedLaunch).toBe(true);
    expect(oci.teardownDone).toBe(true);
    const result = transport.results[0] as Extract<EnvironmentAgentResult, { command_kind: "execute"; status: "AMBIGUOUS" }> | undefined;
    expect(result?.status).toBe("AMBIGUOUS");
    expect(result?.reason).toContain("aborted");
    expect(result?.idle).toEqual({ owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true });
    } finally {
      await cleanup();
    }
  }, 10_000);
});

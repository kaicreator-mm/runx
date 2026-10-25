import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  EnvironmentCapabilityDescriptorSchema,
  NetworkSpecSchema,
} from "@ecf/contracts";
import type { StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import type {
  GatedOciSupportVerdict,
  OciGatedLaunchPolicy,
  OciGatedPrepareRequest,
  OciGatedPrepared,
  OciGatedTeardownResult,
  RevisionBackedJobResolution,
} from "../src/oci-gated-runtime.ts";
import type { RunResult } from "../src/runtime.ts";
import type { V06AgentRunningProof } from "../src/v06-service-running-evidence.ts";
import {
  EnvironmentRunner,
  decodeWorkspaceTar,
  environmentCapabilityFromOci,
  ownerWorkspacePath,
} from "../src/environment-runner.ts";
import type {
  EnvironmentAgentTransport,
  EnvironmentOciRuntime,
} from "../src/environment-runner.ts";
import type {
  EnvironmentAgentCommand,
  EnvironmentAgentPollRequest,
  EnvironmentAgentResult,
  EnvironmentAgentResultAck,
  EnvironmentExecuteCommand,
  EnvironmentPrepareCommand,
} from "../../contracts/src/environment-command.ts";

const DIGEST = `sha256:${"b".repeat(64)}` as const;
const NETWORK = NetworkSpecSchema.parse({});
const GATE = {
  topology: {
    seq: 11,
    resolverIps: ["10.0.0.2"],
    proxyEndpoints: [],
    internalCidrs: [],
    metadataEndpoints: [],
  },
  enforcer: {
    enforcerId: "env003-enforcer",
    enforcerRevision: "n001-r1",
    heartbeatTimeoutMs: 3000,
  },
};
const OWNER = {
  env_id: "env-node-1",
  generation: 1,
  owner_id: "owner-node-1",
  allocation: { kind: "fixed_pool" as const, allocation_id: "alloc-node-1" },
};

class MemoryStorage implements StorageBackend {
  readonly scheme = "mem" as const;
  readonly objects = new Map<string, Uint8Array>();
  deletes = 0;

  async put(key: string, data: Uint8Array | AsyncIterable<Uint8Array>): Promise<StorageObjectMeta> {
    let bytes: Uint8Array;
    if (data instanceof Uint8Array) bytes = data;
    else {
      const chunks: Uint8Array[] = [];
      for await (const chunk of data) chunks.push(chunk);
      bytes = Buffer.concat(chunks);
    }
    this.objects.set(key, bytes);
    return { size_bytes: bytes.byteLength };
  }
  async getBytes(key: string): Promise<Uint8Array | undefined> { return this.objects.get(key); }
  async head(key: string): Promise<StorageObjectMeta | undefined> {
    const bytes = this.objects.get(key);
    return bytes == null ? undefined : { size_bytes: bytes.byteLength };
  }
  async delete(key: string): Promise<void> { this.deletes += 1; this.objects.delete(key); }
  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
  async getSignedUrl(): Promise<string | undefined> { return undefined; }
}

class QueueTransport implements EnvironmentAgentTransport {
  readonly requests: EnvironmentAgentPollRequest[] = [];
  readonly results: EnvironmentAgentResult[] = [];
  private readonly queue: EnvironmentAgentCommand[];
  constructor(commands: EnvironmentAgentCommand[]) { this.queue = [...commands]; }
  async poll(request: EnvironmentAgentPollRequest): Promise<EnvironmentAgentCommand | null> {
    this.requests.push(request);
    return this.queue.shift() ?? null;
  }
  async result(result: EnvironmentAgentResult): Promise<EnvironmentAgentResultAck> {
    this.results.push(result);
    return { ack: true, disposition: "accepted", reason: null };
  }
}

/**
 * T08 F-D02: every real admitted gate carries the monitoring surface
 * (monitorTick/heartbeat/failClose/teardown) — the fake models the complete
 * monitored shape because gated Environment executions are now monitored
 * fail-closed through the shared ExecutionSupervisor.
 */
class FakeAdmittedGate {
  monitorTick(): Promise<{
    kind: "ok";
    externalBytes: number;
    counters: {
      externalBytes: number;
      externalPackets: number;
      metadataDropBytes: number;
      metadataDropPackets: number;
      totalOutputBytes: number;
      byComment: Record<string, number>;
    };
  }> {
    return Promise.resolve({
      kind: "ok",
      externalBytes: 0,
      counters: { externalBytes: 0, externalPackets: 0, metadataDropBytes: 0, metadataDropPackets: 0, totalOutputBytes: 0, byComment: {} },
    });
  }
  heartbeat(): Promise<boolean> {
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

class FakeOci implements EnvironmentOciRuntime {
  prepareCalls: OciGatedPrepareRequest[] = [];
  launchCalls = 0;
  lastPolicy: OciGatedLaunchPolicy | null = null;
  teardownCalls = 0;
  teardownState = { workloadAbsent: true, holderAbsent: true, gateVerified: true, verified: true };
  readonly gate = new FakeAdmittedGate();

  capabilityDescriptor() {
    return EnvironmentCapabilityDescriptorSchema.parse({
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: "1",
      tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft" }],
    });
  }
  supports(_resolution: RevisionBackedJobResolution): GatedOciSupportVerdict { return { supported: true }; }
  async prepare(req: OciGatedPrepareRequest): Promise<OciGatedPrepared> {
    this.prepareCalls.push(req);
    return {
      owner: req.owner,
      target: {
        holderContainerId: "holder-env003",
        namespacePid: 1234,
        namespaceInode: 5678,
        owner: req.owner,
      },
      holderName: "holder-env003",
      workloadName: "workload-env003",
      workloadContainerId: "workload-id-env003",
      workspaceRoot: req.workspace,
      imageRef: `${req.resolution.revision.repository}@${req.resolution.revision.manifest_digest}`,
      imageId: "sha256:image-env003",
      cacheHit: false,
      gate: this.gate as unknown as OciGatedPrepared["gate"],
    };
  }
  async launch(_prepared: OciGatedPrepared, policy: OciGatedLaunchPolicy): Promise<RunResult> {
    this.lastPolicy = policy;
    this.launchCalls += 1;
    policy.onStdout("hello-env003\n");
    policy.onStderr("warn-env003\n");
    return { exitCode: 0, timedOut: false };
  }
  async teardown(_prepared: OciGatedPrepared, _reason: string): Promise<OciGatedTeardownResult> {
    this.teardownCalls += 1;
    return {
      workloadAbsent: this.teardownState.workloadAbsent,
      holderAbsent: this.teardownState.holderAbsent,
      gate: { verified: this.teardownState.gateVerified } as OciGatedTeardownResult["gate"],
      verified: this.teardownState.verified,
    };
  }
}

function requirement() {
  return {
    protocol: "runx-environment" as const,
    protocol_version: "1" as const,
    workspace_contract_version: "1",
    checkpoint_contract_version: "0.4.0-chk001-r1" as const,
    platform: "linux/amd64",
    network_enforcer: "n001-netns-nft" as const,
    oci_runtime: "net001-gated-oci" as const,
  };
}

function revision(source: EnvironmentPrepareCommand["revision"]["source"]): EnvironmentPrepareCommand["revision"] {
  return {
    revision_id: "revision-env003",
    repository: "registry.example.test/env003",
    manifest_digest: DIGEST,
    platform: "linux/amd64",
    source,
  };
}

function prepareCommand(
  incarnation: string,
  source: EnvironmentPrepareCommand["revision"]["source"] = { kind: "prebuilt" },
): EnvironmentPrepareCommand {
  return {
    command_kind: "prepare",
    command_id: `prepare-${incarnation}`,
    ...OWNER,
    agent_incarnation_id: incarnation,
    op_id: "op-create-env003",
    execution_id: "execution-prepare-env003",
    required_capability: requirement(),
    revision: revision(source),
    network: NETWORK,
    gate: GATE,
    node_id: "node-env003",
    enforcer_id: "env003-enforcer",
  };
}

function executeCommand(incarnation: string): EnvironmentExecuteCommand {
  return {
    command_kind: "execute",
    command_id: `execute-${incarnation}`,
    ...OWNER,
    agent_incarnation_id: incarnation,
    op_id: "op-execute-env003",
    execution_id: "execution-run-env003",
    required_capability: requirement(),
    revision: revision({ kind: "prebuilt" }),
    network: NETWORK,
    gate: GATE,
    execution: {
      command: ["/bin/sh", "-lc", "printf env003"],
      timeout_seconds: 30,
      side_effects: "none",
      env: { HELLO: "ENV003" },
      workdir: null,
    },
  };
}

function tarField(block: Buffer, offset: number, length: number, value: string): void {
  block.write(value, offset, Math.min(length, Buffer.byteLength(value)), "ascii");
}
function tarOctal(block: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0").slice(-(length - 1));
  tarField(block, offset, length, `${text}\0`);
}
function tarMember(input: { name: string; type?: string; data?: Uint8Array; mode?: number; link?: string }): Uint8Array {
  const data = input.data ?? new Uint8Array();
  const block = Buffer.alloc(512);
  tarField(block, 0, 100, input.name);
  tarOctal(block, 100, 8, input.mode ?? 0o644);
  tarOctal(block, 108, 8, 0);
  tarOctal(block, 116, 8, 0);
  tarOctal(block, 124, 12, data.byteLength);
  tarOctal(block, 136, 12, 0);
  block.fill(0x20, 148, 156);
  tarField(block, 156, 1, input.type ?? "0");
  if (input.link != null) tarField(block, 157, 100, input.link);
  tarField(block, 257, 6, "ustar\0");
  tarField(block, 263, 2, "00");
  let checksum = 0;
  for (const byte of block) checksum += byte;
  tarField(block, 148, 8, `${checksum.toString(8).padStart(6, "0").slice(-6)}\0 `);
  const padding = Buffer.alloc(Math.ceil(data.byteLength / 512) * 512);
  Buffer.from(data).copy(padding);
  return Buffer.concat([block, padding]);
}
function tarArchive(...members: Uint8Array[]): Uint8Array {
  return Buffer.concat([...members.map((member) => Buffer.from(member)), Buffer.alloc(1024)]);
}

async function withRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(path.join(tmpdir(), "runx-env003-"));
  try { return await fn(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

describe("ENV003 EnvironmentRunner workspace", () => {
  it("ENV003-K6-PREBUILT: prebuilt prepare creates empty owner workspace and proves enforcer readiness without workload launch", async () => {
    await withRoot(async (root) => {
      const storage = new MemoryStorage();
      const oci = new FakeOci();
      const command = prepareCommand("inc-prebuilt");
      const transport = new QueueTransport([command]);
      const runner = new EnvironmentRunner({
        agentId: "agent-node-env003", agentEpoch: 9, incarnationId: "inc-prebuilt",
        transport, oci, storage, workspaceBase: root,
      });
      await runner.runOnce();
      expect(transport.results[0]?.status).toBe("TERMINAL");
      expect(await readdir(ownerWorkspacePath(root, command))).toEqual([]);
      expect(oci.prepareCalls).toHaveLength(1);
      expect(oci.prepareCalls[0]?.intent).toEqual(GATE);
      expect(oci.launchCalls).toBe(0);
      expect(oci.teardownCalls).toBe(1);
    });
  });

  it("ENV003-K6-VALID DC-K6-hook: dockerfile seed verifies hash, validates CHK001 layout, writes below workspace and never executes content", async () => {
    await withRoot(async (root) => {
      const marker = path.join(root, "must-not-exist");
      const script = Buffer.from(`#!/bin/sh\ntouch ${marker}\n`, "utf8");
      const archive = tarArchive(
        tarMember({ name: "src/", type: "5", mode: 0o755 }),
        tarMember({ name: "src/value.txt", data: Buffer.from("safe-data", "utf8") }),
        tarMember({ name: "entrypoint.sh", data: script, mode: 0o755 }),
      );
      const storage = new MemoryStorage();
      storage.objects.set("contexts/env003.tar", archive);
      const digest = createHash("sha256").update(archive).digest("hex");
      const command = prepareCommand("inc-seed", {
        kind: "dockerfile", context_ref: "contexts/env003.tar", context_hash: `sha256:${digest}`,
      });
      const oci = new FakeOci();
      const transport = new QueueTransport([command]);
      const runner = new EnvironmentRunner({
        agentId: "agent-node-env003", agentEpoch: 9, incarnationId: "inc-seed",
        transport, oci, storage, workspaceBase: root,
      });
      await runner.runOnce();
      const workspace = ownerWorkspacePath(root, command);
      expect(await readFile(path.join(workspace, "src", "value.txt"), "utf8")).toBe("safe-data");
      expect(await readFile(path.join(workspace, "entrypoint.sh"), "utf8")).toContain("must-not-exist");
      await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      expect(transport.results[0]?.status).toBe("TERMINAL");
      expect(oci.launchCalls).toBe(0);
    });
  });

  it("ENV003-K6-ABSOLUTE/TRAVERSAL/SYMLINK/SPECIAL and DC variants reject before materialization", () => {
    const cases: Array<[string, Uint8Array]> = [
      ["absolute", tarArchive(tarMember({ name: "/escape", data: Buffer.from("x") }))],
      ["traversal", tarArchive(tarMember({ name: "../escape", data: Buffer.from("x") }))],
      ["symlink", tarArchive(tarMember({ name: "link", type: "2", link: "../../escape" }))],
      ["special", tarArchive(tarMember({ name: "device", type: "3" }))],
    ];
    for (const [name, archive] of cases) expect(() => decodeWorkspaceTar(archive), name).toThrow();
  });

  it("ENV003-K6 hash mismatch fails closed, performs zero OCI prepare, and removes new workspace", async () => {
    await withRoot(async (root) => {
      const archive = tarArchive(tarMember({ name: "value.txt", data: Buffer.from("x") }));
      const storage = new MemoryStorage();
      storage.objects.set("contexts/bad.tar", archive);
      const command = prepareCommand("inc-bad-hash", {
        kind: "dockerfile", context_ref: "contexts/bad.tar", context_hash: `sha256:${"0".repeat(64)}`,
      });
      const oci = new FakeOci();
      const transport = new QueueTransport([command]);
      const runner = new EnvironmentRunner({
        agentId: "agent-node-env003", agentEpoch: 9, incarnationId: "inc-bad-hash",
        transport, oci, storage, workspaceBase: root,
      });
      await runner.runOnce();
      expect(transport.results[0]?.status).toBe("AMBIGUOUS");
      expect(oci.prepareCalls).toHaveLength(0);
      await expect(stat(ownerWorkspacePath(root, command))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});

describe("CJ6 signed ENV003 Service proof delivery from OCI launch policy", () => {
  it("never launches a Service if no authenticated Service proof sender is available", async () => {
    await withRoot(async (root) => {
      const cmd = {
        ...executeCommand("inc-svc-no-proof"),
        v06_service_id: "svc-one",
        allocation: { kind: "lease" as const, lease_id: "lease-one", epoch: 9 },
      };
      const transport = new QueueTransport([cmd]);
      const oci = new FakeOci();
      const runner = new EnvironmentRunner({
        agentId: "agent-node-env003", agentEpoch: 9,
        incarnationId: "inc-svc-no-proof", transport, oci,
        storage: new MemoryStorage(), workspaceBase: root,
      });
      await runner.runOnce();
      expect(oci.prepareCalls).toHaveLength(0);
      expect(oci.launchCalls).toBe(0);
      expect(transport.results[0]?.status).toBe("AMBIGUOUS");
    });
  });

  it("binds exactly server-minted Service/Execution/Lease identity to gated OCI observer", async () => {
    await withRoot(async (root) => {
      class ServiceTransport extends QueueTransport {
        readonly proofs: V06AgentRunningProof[] = [];
        async publishV06ServiceRunning(proof: V06AgentRunningProof): Promise<void> {
          this.proofs.push(proof);
        }
      }
      const allocation = { kind: "lease" as const, lease_id: "lease-current", epoch: 9 };
      const prepare = { ...prepareCommand("inc-svc-run"), allocation };
      const execute = {
        ...executeCommand("inc-svc-run"), allocation, v06_service_id: "svc-current",
      };
      const transport = new ServiceTransport([prepare, execute]);
      const oci = new FakeOci();
      const runner = new EnvironmentRunner({
        agentId: "agent-node-env003", agentEpoch: 9,
        incarnationId: "inc-svc-run", transport, oci,
        storage: new MemoryStorage(), workspaceBase: root,
      });
      await runner.runOnce();
      await runner.runOnce();
      const signed = oci.lastPolicy?.v06ServiceRunning;
      expect(signed).toMatchObject({
        service_id: "svc-current",
        execution_id: execute.execution_id,
        lease_id: "lease-current",
        epoch: 9, agent_incarnation_id: "inc-svc-run",
      });
      if (signed == null) throw new Error("verified Service publisher missing");
      const observed: V06AgentRunningProof = {
        service_id: "svc-current", env_id: execute.env_id,
        execution_id: execute.execution_id, owner_id: execute.owner_id,
        generation: execute.generation, lease_id: "lease-current",
        epoch: 9, agent_incarnation_id: "inc-svc-run",
        workload_container_id: "workload-current",
        enforcer_id: "nft-current", checked_at: "2026-10-15T12:00:00Z",
        live_container_and_gate_verified: true,
      };
      await signed.publishVerified(observed);
      expect(transport.proofs).toEqual([observed]);
    });
  });
});

describe("ENV003 EnvironmentRunner gated execution", () => {
  it("ENV003-K3-CHILD/K3-CONTAINER/K3-GATE DC-K3-terminal K4-RELEASE: terminal only after verified teardown; workspace persists", async () => {
    await withRoot(async (root) => {
      const storage = new MemoryStorage();
      const oci = new FakeOci();
      const prepare = prepareCommand("inc-execute");
      const execute = executeCommand("inc-execute");
      const transport = new QueueTransport([prepare, execute]);
      const runner = new EnvironmentRunner({
        agentId: "agent-node-env003", agentEpoch: 9, incarnationId: "inc-execute",
        transport, oci, storage, workspaceBase: root,
      });
      await runner.runOnce();
      await runner.runOnce();
      const result = transport.results[1];
      if (result?.command_kind !== "execute" || result.status !== "TERMINAL") throw new Error("terminal execute result missing");
      expect(result.idle).toEqual({ owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true });
      expect(oci.prepareCalls).toHaveLength(2);
      expect(oci.prepareCalls[1]?.intent).toEqual(GATE);
      expect(oci.launchCalls).toBe(1);
      expect(oci.teardownCalls).toBe(2);
      expect((await stat(ownerWorkspacePath(root, prepare))).isDirectory()).toBe(true);
      expect(storage.deletes).toBe(0);
      expect(Buffer.from(storage.objects.get(result.outcome.stdout_ref!) ?? []).toString("utf8")).toContain("hello-env003");
    });
  });

  it("ENV003-DC-K3-child/container/gate: any missing true-idle fact yields AMBIGUOUS, never TERMINAL", async () => {
    const variants = [
      { workloadAbsent: false, holderAbsent: true, gateVerified: true, verified: false },
      { workloadAbsent: true, holderAbsent: false, gateVerified: true, verified: false },
      { workloadAbsent: true, holderAbsent: true, gateVerified: false, verified: false },
    ];
    for (const variant of variants) {
      await withRoot(async (root) => {
        const storage = new MemoryStorage();
        const oci = new FakeOci();
        const prepare = prepareCommand("inc-idle");
        const execute = executeCommand("inc-idle");
        const transport = new QueueTransport([prepare, execute]);
        const runner = new EnvironmentRunner({
          agentId: "agent-node-env003", agentEpoch: 9, incarnationId: "inc-idle",
          transport, oci, storage, workspaceBase: root,
        });
        await runner.runOnce();
        oci.teardownState = variant;
        await runner.runOnce();
        expect(transport.results[1]?.status).toBe("AMBIGUOUS");
      });
    }
  });

  it("ENV003-P4 ENV003-F07: redelivered command never executes twice and the submitted result is never auto-resubmitted", async () => {
    await withRoot(async (root) => {
      const storage = new MemoryStorage();
      const oci = new FakeOci();
      const prepare = prepareCommand("inc-dedupe");
      const execute = executeCommand("inc-dedupe");
      const transport = new QueueTransport([prepare, execute, execute]);
      const warnings: string[] = [];
      const runner = new EnvironmentRunner({
        agentId: "agent-node-env003", agentEpoch: 9, incarnationId: "inc-dedupe",
        transport, oci, storage, workspaceBase: root,
        warn: (message) => warnings.push(message),
      });
      await runner.runOnce();
      await runner.runOnce(); // executes once and submits the terminal result
      await runner.runOnce(); // control-plane redelivery → duplicate-delivery observation only
      expect(oci.launchCalls).toBe(1);
      expect(transport.results.filter((result) => result.command_id === execute.command_id)).toHaveLength(1);
      expect(runner.listDuplicateDeliveries().map((entry) => entry.command_id)).toEqual([execute.command_id]);
      expect(warnings.some((message) => message.includes("duplicate-delivery"))).toBe(true);
      // the completed cache answers only the explicit idempotency query
      expect(runner.submittedResult(execute.command_id)?.status).toBe("TERMINAL");
      expect(runner.submittedResult(prepare.command_id)?.status).toBe("TERMINAL");
      expect(runner.submittedResult("command-never-seen")).toBeNull();
    });
  });

  it("ENV003-DC-K2-tuple: runner refuses command outside advertised tuple before OCI prepare", async () => {
    await withRoot(async (root) => {
      const storage = new MemoryStorage();
      const oci = new FakeOci();
      const command = prepareCommand("inc-capability");
      command.required_capability = { ...command.required_capability, platform: "linux/arm64" };
      const transport = new QueueTransport([command]);
      const capability = environmentCapabilityFromOci(oci);
      const runner = new EnvironmentRunner({
        agentId: "agent-node-env003", agentEpoch: 9, incarnationId: "inc-capability",
        transport, oci, storage, workspaceBase: root, capability,
      });
      await expect(runner.runOnce()).rejects.toThrow("unadvertised capability tuple");
      expect(oci.prepareCalls).toHaveLength(0);
    });
  });
});

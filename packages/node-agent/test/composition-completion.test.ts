/**
 * Composition-Completion (#220) — node-side seam tests (§3c per seam):
 *
 *  - G2: `composeAgentMainPorts` composes the CHK002 put authority (the
 *    @ecf/storage CheckpointObjectTransport owner surface) ONLY when the
 *    deployment designates ECF_CHECKPOINT_STORAGE_DIR; absent ⇒ the exact
 *    `checkpoint_put_authority_unavailable` disabled surface is preserved.
 *  - G4: the revision lookup rides the CP's agent-facing read — typed 404 ⇒
 *    absent (undefined), other failures are typed errors.
 *  - G5: the NodeCheckpointCommandBridge routes bridged commands by kind to
 *    the OWNER runner handlers and submits the typed outcome; an owner
 *    refusal rides the outcome (never a hang, never a swallow).
 */
import { describe, expect, it } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EcfError, CHK001_CONTRACT_VERSION, NetworkSpecSchema } from "@ecf/contracts";
import { EnvironmentPrepareCommandSchema } from "../../contracts/src/environment-command.ts";
import type { RuntimeRevisionRecord, StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import { CheckpointObjectTransport } from "@ecf/storage";
import { EnvironmentRunner, ownerWorkspacePath } from "../src/environment-runner.ts";
import type { EnvironmentAgentTransport, BridgedCheckpointCommand } from "../src/environment-runner.ts";
import { NodeCheckpointCommandBridge } from "../src/checkpoint-bridge.ts";
import {
  CHECKPOINT_PUT_AUTHORITY_UNAVAILABLE,
  composeAgentMainPorts,
  createAgentRuntimeRevisionLookup,
  wireEnvironmentRunnerHandlers,
} from "../src/main.ts";

function memStorage(): StorageBackend {
  const objects = new Map<string, Uint8Array>();
  return {
    scheme: "mem",
    async put(key, data) {
      const bytes = data instanceof Uint8Array ? data : new Uint8Array();
      objects.set(key, bytes);
      return {
        size_bytes: bytes.byteLength,
        sha256: "0".repeat(64),
        content_type: undefined,
        last_modified: new Date().toISOString(),
      } satisfies StorageObjectMeta;
    },
    async getBytes(key) {
      return objects.get(key);
    },
    async head(key) {
      const bytes = objects.get(key);
      return bytes == null ? undefined : { size_bytes: bytes.byteLength };
    },
    async delete(key) {
      objects.delete(key);
    },
    async list() {
      return [...objects.keys()].sort();
    },
    async getSignedUrl() {
      return undefined;
    },
  };
}

const CP = "http://127.0.0.1:9999";
const TOKEN = "agent-token-value";

describe("Composition-Completion G2 — the checkpoint put authority self-wiring (§3c)", () => {
  it("COMPG-G2-neg: ECF_CHECKPOINT_STORAGE_DIR absent ⇒ no self-wired put authority; the exact disabled reason surface is preserved", () => {
    const ports = composeAgentMainPorts({}, { controlPlaneUrl: CP, agentToken: TOKEN });
    expect(ports.checkpointPut).toBeUndefined();
    // The exact reason still surfaces through the owner wiring helper.
    const warnings: string[] = [];
    const disabled = wireEnvironmentRunnerHandlersStub({ warnings, checkpointPut: ports.checkpointPut });
    expect(disabled).toContain(CHECKPOINT_PUT_AUTHORITY_UNAVAILABLE);
    expect(warnings.join("\n")).toContain(CHECKPOINT_PUT_AUTHORITY_UNAVAILABLE);
  });

  it("COMPG-G2-pos: ECF_CHECKPOINT_STORAGE_DIR present ⇒ the owner CheckpointObjectTransport composes over the designated root", () => {
    const ports = composeAgentMainPorts(
      { ECF_CHECKPOINT_STORAGE_DIR: "C:/tmp/compg-checkpoints" },
      { controlPlaneUrl: CP, agentToken: TOKEN },
    );
    expect(ports.checkpointPut).toBeInstanceOf(CheckpointObjectTransport);
    // Configured ⇒ the wiring registers the handler (zero disabled reasons
    // for this seam).
    const disabled = wireEnvironmentRunnerHandlersStub({ warnings: () => undefined, checkpointPut: ports.checkpointPut });
    expect(disabled).not.toContain(CHECKPOINT_PUT_AUTHORITY_UNAVAILABLE);
  });
});

/** wireEnvironmentRunnerHandlers against a stopped structural runner (no loops). */
function wireEnvironmentRunnerHandlersStub(opts: {
  warnings: string[] | (() => void);
  checkpointPut?: unknown;
}): string[] {
  const runner = makeRunner();
  const warnings = opts.warnings;
  const warn: (message: string) => void = Array.isArray(warnings)
    ? (message) => {
        warnings.push(message);
      }
    : warnings;
  return wireEnvironmentRunnerHandlers(runner, {
    storage: memStorage(),
    stagingParent: "C:/tmp/compg-staging",
    ...(opts.checkpointPut != null ? { checkpointPut: opts.checkpointPut as never } : {}),
    warn,
  });
}

describe("Composition-Completion G4 — the agent revision lookup (§3c)", () => {
  const record = {
    contract_version: "0.4.0-rt001-r1",
    revision_id: "runtime-compg-1",
    tenant: "tenant-a",
    visibility: "tenant",
    source_kind: "prebuilt",
    source_id: null,
    build_id: null,
    prebuilt_index: "compg",
    platform: "linux/amd64",
    repository: "registry.test/ns/compg",
    manifest_digest: `sha256:${"1".repeat(64)}`,
    manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
    config_image_id: null,
    requirements: { kernel_min: null, libc: "musl" },
    provenance_ref: null,
    evidence_ref: null,
    created_at: "2026-10-06T00:00:00Z",
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: "2026-10-06T00:00:00Z" },
    build_token: null,
    input_fingerprint: null,
    error: null,
  } as const;

  it("COMPG-G4-pos: a 200 read parses the durable record verbatim", async () => {
    const lookup = createAgentRuntimeRevisionLookup({
      controlPlaneUrl: `${CP}/`,
      agentToken: TOKEN,
      fetchFn: (async (url: unknown, init?: unknown) => {
        expect(String(url)).toBe(`${CP}/v1/agent/runtime-revisions/runtime-compg-1`);
        expect((init as { headers: Record<string, string> }).headers.authorization).toBe(`Bearer ${TOKEN}`);
        return jsonResponse(200, { revision: record });
      }) as unknown as typeof fetch,
    });
    await expect(lookup("runtime-compg-1")).resolves.toMatchObject({
      revision_id: "runtime-compg-1",
      requirements: { libc: "musl" },
    } satisfies Partial<RuntimeRevisionRecord>);
  });

  it("COMPG-G4-neg: a typed 404 maps to absent (undefined); any other failure is a typed error — never a fabricated record", async () => {
    const absent = createAgentRuntimeRevisionLookup({
      controlPlaneUrl: CP,
      agentToken: TOKEN,
      fetchFn: (() => jsonResponse(404, {})) as unknown as typeof fetch,
    });
    await expect(absent("runtime-gone")).resolves.toBeUndefined();
    const broken = createAgentRuntimeRevisionLookup({
      controlPlaneUrl: CP,
      agentToken: TOKEN,
      fetchFn: (() => jsonResponse(500, {})) as unknown as typeof fetch,
    });
    await expect(broken("runtime-compg-1")).rejects.toBeInstanceOf(EcfError);
  });
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

// ---------------------------------------------------------------------------
// G5 — the node bridge loop.
// ---------------------------------------------------------------------------

function makeRunner(): EnvironmentRunner {
  const transport: EnvironmentAgentTransport = {
    async poll() {
      return null;
    },
    async result() {
      return { ack: true, disposition: "accepted", reason: null };
    },
  };
  const oci = {
    capabilityDescriptor() {
      return {
        protocol: "runx-environment",
        protocol_version: "1",
        workspace_contract_version: "1",
        tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft" }],
      };
    },
    supports() {
      return { supported: true };
    },
    async prepare() {
      throw new Error("not used in bridge tests");
    },
    async teardown() {
      throw new Error("not used in bridge tests");
    },
  } as unknown as ConstructorParameters<typeof EnvironmentRunner>[0]["oci"];
  const runner = new EnvironmentRunner({
    agentId: "agent-compg-node",
    agentEpoch: 1,
    transport,
    oci,
    storage: memStorage(),
    workspaceBase: "environments-bridge-test",
    pollIntervalMs: 3_600_000,
    warn: () => undefined,
  });
  runner.stop();
  return runner;
}

interface BridgeTransportLog {
  polled: unknown[];
  submitted: Array<{ command_id: string; agent_incarnation_id: string; outcome: unknown }>;
}

function bridgeTransport(
  commands: BridgedCheckpointCommand[],
  log: BridgeTransportLog,
): EnvironmentAgentTransport & { checkpointPoll: NonNullable<EnvironmentAgentTransport["checkpointPoll"]>; checkpointResult: NonNullable<EnvironmentAgentTransport["checkpointResult"]> } {
  return {
    async poll() {
      return null;
    },
    async result() {
      return { ack: true, disposition: "accepted", reason: null };
    },
    async checkpointPoll(request) {
      log.polled.push(request);
      return commands.shift() ?? null;
    },
    async checkpointResult(submitted) {
      log.submitted.push(submitted);
      return { ack: true, disposition: "accepted", reason: null };
    },
  };
}

const SAVE_COMMAND = {
  command_kind: "checkpoint_save_capture",
  command_id: "envcmd-save-compg1",
  tenant: "tenant-a",
  env_id: "env-compg-1",
  generation: 1,
  owner_id: "owner-compg-1",
  agent_incarnation_id: "env-inc-bridge",
  op_id: "op-compg-1",
  operation_token: "tok-compg-1",
  checkpoint_id: "chk-compg-1",
  checkpoint_revision: 1,
  allocation: { kind: "fixed_pool", allocation_id: "pool-compg-1" },
  storage: { op_prefix: "checkpoints/tenants/tenant-a/ops/op-compg-1/chk-compg-1/" },
  limits: { max_entries: 1000, max_file_bytes: 1024 * 1024, max_total_file_bytes: 4 * 1024 * 1024 },
} as const;

const RESTORE_COMMAND = {
  command_kind: "checkpoint_restore_install",
  command_id: "envcmd-restore-compg1",
  tenant: "tenant-a",
  env_id: "env-compg-1",
  generation: 2,
  owner_id: "owner-compg-2",
  agent_incarnation_id: "env-inc-bridge",
  op_id: "op-compg-2",
  operation_token: "tok-compg-2",
  allocation: { kind: "fixed_pool", allocation_id: "pool-compg-2" },
  checkpoint_id: "chk-compg-1",
  checkpoint_revision: 1,
  descriptor: {
    contract_version: "0.4.0-chk001-r1",
    checkpoint_id: "chk-compg-1",
    tenant: "tenant-a",
    env_id: "env-compg-1",
    checkpoint_revision: 1,
    workspace_contract_version: "0.4.0-workspace-r1",
    runtime: { revision_id: "runtime-compg-1", platform: "linux/amd64", manifest_digest: `sha256:${"1".repeat(64)}` },
    archive: { sha256: "a".repeat(64), size_bytes: 128, object_ref: { storage_key: "k/a" } },
    manifest: { sha256: "b".repeat(64), size_bytes: 64, entry_count: 1, object_ref: { storage_key: "k/m" } },
    produced_by: { op_id: "op-compg-1", owner_id: "owner-compg-1", generation: 1, state_version: 3 },
    committed_at: "2026-10-06T00:00:00Z",
  },
  request: {
    tenant: "tenant-a",
    env_id: "env-compg-1",
    current_ref: { checkpoint_id: "chk-compg-1", checkpoint_revision: 1 },
    workspace_contract_version: "0.4.0-workspace-r1",
    runtime_revision_id: "runtime-compg-1",
    runtime_platform: "linux/amd64",
    runtime_manifest_digest: `sha256:${"1".repeat(64)}`,
  },
  runtime_limits: { max_entries: 1000, max_file_bytes: 1024 * 1024, max_total_file_bytes: 4 * 1024 * 1024 },
} as const;

describe("Composition-Completion G5 — the node checkpoint bridge loop", () => {
  it("COMPG-G5-node: a delivered save command routes to the owner save handler and submits its typed outcome", async () => {
    const runner = makeRunner();
    const log: BridgeTransportLog = { polled: [], submitted: [] };
    const transport = bridgeTransport([{ ...SAVE_COMMAND } as BridgedCheckpointCommand], log);
    // G2 positive precondition: the put authority is registered so the owner
    // handler is live (the capture itself fails typed on the fixture-less
    // workspace — the routing and the typed outcome submission are the oracle).
    runner.registerCheckpointSaveCaptureHandler({
      put: {
        async putCheckpointObjects() {
          throw new EcfError("internal", "bridge test put authority never persists");
        },
      },
    });
    const bridge = new NodeCheckpointCommandBridge({ runner, transport, warn: () => undefined });
    await bridge.runOnce();
    expect(log.polled).toHaveLength(1);
    expect(log.polled[0]).toMatchObject({ agent_id: "agent-compg-node", agent_incarnation_id: runner.incarnationId });
    expect(log.submitted).toHaveLength(1);
    // The command's incarnation differs from the runner's incarnation: the
    // OWNER stale-fence refusal rides the submitted outcome verbatim.
    expect(log.submitted[0]).toMatchObject({
      command_id: "envcmd-save-compg1",
      agent_incarnation_id: runner.incarnationId,
    });
    expect((log.submitted[0]?.outcome as { disposition?: string }).disposition).toBe("STALE_FENCE");
  });

  it("COMPG-G5-node: a delivered restore command routes to the owner restore handler; an unregistered capability submits the typed refusal", async () => {
    const runner = makeRunner();
    const log: BridgeTransportLog = { polled: [], submitted: [] };
    const transport = bridgeTransport([{ ...RESTORE_COMMAND } as unknown as BridgedCheckpointCommand], log);
    // No restore handler registered (the G4 port absent at wiring time): the
    // owner handler throws typed; the bridge submits the refusal — never hangs.
    const bridge = new NodeCheckpointCommandBridge({ runner, transport, warn: () => undefined });
    await bridge.runOnce();
    expect(log.submitted).toHaveLength(1);
    expect(log.submitted[0]?.command_id).toBe("envcmd-restore-compg1");
    expect(log.submitted[0]?.outcome).toMatchObject({
      status: "RESTORE_INSTALL_REFUSED",
      reason: expect.stringContaining("no checkpoint restore install handler is registered"),
    });
  });

  it("COMPG-G5-node: an idle poll (null command) submits nothing; a transport without the bridge surface is inert", async () => {
    const runner = makeRunner();
    const log: BridgeTransportLog = { polled: [], submitted: [] };
    const bridge = new NodeCheckpointCommandBridge({
      runner,
      transport: bridgeTransport([], log),
      warn: () => undefined,
    });
    await bridge.runOnce();
    expect(log.polled).toHaveLength(1);
    expect(log.submitted).toHaveLength(0);

    const warnings: string[] = [];
    const inert = new NodeCheckpointCommandBridge({
      runner,
      transport: { async poll() { return null; }, async result() { return { ack: true, disposition: "accepted", reason: null }; } },
      warn: (m) => warnings.push(m),
    });
    inert.start();
    expect(warnings.join("\n")).toContain("transport carries no bridge surface");
    inert.stop();
  });

  it("COMPG-G5-node: the poll carries the runner's advertised capability (the ENV003 negotiation shape)", async () => {
    const runner = makeRunner();
    const log: BridgeTransportLog = { polled: [], submitted: [] };
    const bridge = new NodeCheckpointCommandBridge({
      runner,
      transport: bridgeTransport([], log),
      warn: () => undefined,
    });
    await bridge.runOnce();
    expect(log.polled[0]).toMatchObject({
      capability: {
        protocol: "runx-environment",
        tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
      },
    });
  });
});

// ---------------------------------------------------------------------------
// R2 (#220, v0.4-COMP-G1-R2) — the RESUME resume-prepare environment command
// over the node bridge: same loop, same routes, routed by command_kind to the
// OWNER prepare semantics (revision materialization + fresh owner root +
// gated-OCI verification + true-idle proof). §3c both directions.
// ---------------------------------------------------------------------------

const PREPARE_DIGEST = `sha256:${"1".repeat(64)}`;

const PREPARE_COMMAND_BASE = {
  command_kind: "prepare",
  command_id: "envcmd-resprep-compg1",
  env_id: "env-compg-1",
  generation: 2,
  owner_id: "owner-compg-2",
  agent_incarnation_id: "env-inc-bridge",
  op_id: "op-compg-resume-1",
  execution_id: "execution-compg-prep-1",
  allocation: { kind: "fixed_pool", allocation_id: "pool-compg-2" },
  required_capability: {
    protocol: "runx-environment",
    protocol_version: "1",
    workspace_contract_version: "1",
    checkpoint_contract_version: CHK001_CONTRACT_VERSION,
    platform: "linux/amd64",
    network_enforcer: "n001-netns-nft",
    oci_runtime: "net001-gated-oci",
  },
  revision: {
    revision_id: "runtime-compg-1",
    repository: "registry.test/ns/compg",
    manifest_digest: PREPARE_DIGEST,
    platform: "linux/amd64",
    source: { kind: "prebuilt" },
  },
  network: NetworkSpecSchema.parse({}),
  gate: {
    topology: {
      seq: 11,
      resolverIps: ["10.0.0.2"],
      proxyEndpoints: [],
      internalCidrs: [],
      metadataEndpoints: [],
    },
    enforcer: { enforcerId: "env003-enforcer", enforcerRevision: "n001-r1", heartbeatTimeoutMs: 3000 },
  },
  node_id: "node-compg-1",
  enforcer_id: "env003-enforcer",
} as const;

/** A prepare-capable OCI fake recording the prepare requests (verified teardown). */
function prepareOci(seen: Array<Record<string, unknown>>) {
  return {
    capabilityDescriptor() {
      return {
        protocol: "runx-environment",
        protocol_version: "1",
        workspace_contract_version: "1",
        tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft" }],
      };
    },
    supports() {
      return { supported: true };
    },
    async prepare(req: Record<string, unknown>) {
      seen.push(req);
      return {
        owner: req.owner,
        target: { holderContainerId: "holder-compg-r2", namespacePid: 1234, namespaceInode: 5678, owner: req.owner },
        holderName: "holder-compg-r2",
        workloadName: "workload-compg-r2",
        workloadContainerId: "workload-compg-r2",
        workspaceRoot: req.workspace,
        imageRef: `${"registry.test/ns/compg"}@${PREPARE_DIGEST}`,
        imageId: "sha256:image-compg-r2",
        cacheHit: false,
        gate: {},
      };
    },
    async teardown() {
      return { workloadAbsent: true, holderAbsent: true, gate: { verified: true }, verified: true };
    },
  } as unknown as ConstructorParameters<typeof EnvironmentRunner>[0]["oci"];
}

describe("Composition-Completion R2 — the resume-prepare command over the node bridge", () => {
  it("COMPG-R2-node-pos: a delivered resume-prepare command routes to the owner prepare handler and submits the typed TERMINAL result with the exact ENV003 facts", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "runx-compg-r2-"));
    try {
      const seen: Array<Record<string, unknown>> = [];
      const log: BridgeTransportLog = { polled: [], submitted: [] };
      const queue: BridgedCheckpointCommand[] = [];
      const transport = bridgeTransport(queue, log);
      const runner = new EnvironmentRunner({
        agentId: "agent-compg-node",
        agentEpoch: 1,
        transport,
        oci: prepareOci(seen),
        storage: memStorage(),
        workspaceBase: root,
        pollIntervalMs: 3_600_000,
        warn: () => undefined,
      });
      runner.stop();
      const command = EnvironmentPrepareCommandSchema.parse({
        ...PREPARE_COMMAND_BASE,
        agent_incarnation_id: runner.incarnationId,
      });
      queue.push(command);
      const bridge = new NodeCheckpointCommandBridge({ runner, transport, warn: () => undefined });
      await bridge.runOnce();
      // The owner prepare semantics ran: the fresh owner Workspace Root exists,
      // the gated-OCI prepare received exactly it + the command's gate intent.
      const workspace = ownerWorkspacePath(root, command);
      expect(await readdir(workspace)).toEqual([]);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.workspace).toBe(workspace);
      expect(seen[0]?.intent).toEqual(PREPARE_COMMAND_BASE.gate);
      // The typed TERMINAL result rode the outcome with the exact facts.
      expect(log.submitted).toHaveLength(1);
      expect(log.submitted[0]?.command_id).toBe("envcmd-resprep-compg1");
      expect(log.submitted[0]?.agent_incarnation_id).toBe(runner.incarnationId);
      expect(log.submitted[0]?.outcome).toMatchObject({
        command_kind: "prepare",
        command_id: "envcmd-resprep-compg1",
        status: "TERMINAL",
        idle: { owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true },
        prepare: {
          node_id: "node-compg-1",
          materialization_id: "sha256:image-compg-r2",
          actual_digest: PREPARE_DIGEST,
          workspace_instance: expect.stringContaining("workspace-"),
          capability_id: runner.capability.capability_id,
          enforcer_id: "env003-enforcer",
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("COMPG-R2-node-neg: a prepare command bound to a foreign incarnation submits the typed AMBIGUOUS refusal — never a hang, never a swallow", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "runx-compg-r2-"));
    try {
      const seen: Array<Record<string, unknown>> = [];
      const log: BridgeTransportLog = { polled: [], submitted: [] };
      const queue: BridgedCheckpointCommand[] = [];
      const transport = bridgeTransport(queue, log);
      const runner = new EnvironmentRunner({
        agentId: "agent-compg-node",
        agentEpoch: 1,
        transport,
        oci: prepareOci(seen),
        storage: memStorage(),
        workspaceBase: root,
        pollIntervalMs: 3_600_000,
        warn: () => undefined,
      });
      runner.stop();
      // The command is bound to a DIFFERENT incarnation than this runner's.
      queue.push(EnvironmentPrepareCommandSchema.parse({ ...PREPARE_COMMAND_BASE }));
      const bridge = new NodeCheckpointCommandBridge({ runner, transport, warn: () => undefined });
      await bridge.runOnce();
      // The OWNER refusal rides the submitted outcome verbatim (the ENV003
      // AMBIGUOUS prepare result shape echoing the command fence); zero OCI
      // prepare side effects.
      expect(log.submitted).toHaveLength(1);
      expect(log.submitted[0]?.outcome).toMatchObject({
        command_kind: "prepare",
        command_id: "envcmd-resprep-compg1",
        status: "AMBIGUOUS",
        reason: expect.stringContaining("different agent incarnation"),
      });
      expect(seen).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

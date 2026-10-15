import { describe, expect, it } from "vitest";
import {
  AllocationRefSchema,
  HeartbeatResponseSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeRevisionRecordSchema,
  sha256Hex,
} from "@ecf/contracts";
import type { RuntimeRevisionRecord, Timestamp } from "@ecf/contracts";
import type {
  AllocationManager,
  EnvironmentAcquireInput,
  EnvironmentAcquireResult,
} from "../src/allocation.ts";
import { EnvironmentService, EnvironmentServiceError } from "../src/environments.ts";
import type { EnvironmentCreateResult } from "../src/environments.ts";
import type { RuntimeRevisionService, TrustedRuntimePrincipal } from "../src/runtime-revisions.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { EnvironmentFence, Store } from "../src/store/sqlite.ts";
import {
  EnvironmentAgentCapabilitySchema,
  EnvironmentAgentCommandSchema,
  EnvironmentAgentResultSchema,
} from "../../contracts/src/environment-command.ts";
import type {
  EnvironmentAgentCommand,
  EnvironmentAgentResult,
} from "../../contracts/src/environment-command.ts";
import { EnvironmentAgentRegistry } from "../src/environment-agent-registry.ts";
import { makeSpec } from "./fakes.ts";

const TENANT = "tenant-env003";
const REVISION_ID = "runtime-env003";
const NOW: Timestamp = "2026-10-03T10:00:00Z";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"a".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const AGENT_ID = "agent-env003";
const NODE_ID = "node-env003";
const EPOCH = 7;
const INCARNATION = "inc-env003-1";
const SPEC = makeSpec();
const WORKSPACE = { root: "/workspace", contract_version: "1" };
const GATE = {
  resolverIps: ["10.0.0.2"],
  proxyEndpoints: [],
  internalCidrs: ["10.0.0.0/8"],
  metadataEndpoints: [],
  enforcerId: "env003-enforcer",
  enforcerRevision: "n001-r1",
  heartbeatTimeoutMs: 3000,
};

const CAPABILITY = EnvironmentAgentCapabilitySchema.parse({
  capability_id: "cap-env003",
  protocol: "runx-environment",
  protocol_version: "1",
  workspace_contract_version: "1",
  checkpoint_contract_version: "0.4.0-chk001-r1",
  tuples: [{
    platform: "linux/amd64",
    network_enforcer: "n001-netns-nft",
    oci_runtime: "net001-gated-oci",
  }],
});

const TOKEN = { agent_id: AGENT_ID, lease_id: "", epoch: EPOCH };

function principal(): TrustedRuntimePrincipal {
  return { tenant: TENANT, isAdmin: false };
}

function readyRevision(): RuntimeRevisionRecord {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: REVISION_ID,
    tenant: TENANT,
    visibility: "tenant",
    source_kind: "prebuilt",
    source_id: null,
    build_id: null,
    prebuilt_index: `registry.example.test/${REVISION_ID}@${DIGEST}`,
    platform: "linux/amd64",
    repository: `registry.example.test/${REVISION_ID}`,
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    config_image_id: null,
    requirements: { kernel_min: null, libc: null },
    provenance_ref: null,
    evidence_ref: "verify/env003-ready.json",
    created_at: NOW,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: NOW },
    build_token: null,
    input_fingerprint: null,
    error: null,
  });
}

function runtimePort(store: SqliteStore): RuntimeRevisionService {
  return {
    getRevision(trusted: TrustedRuntimePrincipal, revisionId: string): RuntimeRevisionRecord | undefined {
      const revision = store.getRevision(revisionId);
      if (revision == null) return undefined;
      if (!trusted.isAdmin && trusted.tenant !== revision.tenant) return undefined;
      return revision;
    },
  } as unknown as RuntimeRevisionService;
}

class FixedAllocator {
  private readonly store: SqliteStore;
  constructor(store: SqliteStore) {
    this.store = store;
  }

  async acquireEnvironment(input: EnvironmentAcquireInput): Promise<EnvironmentAcquireResult> {
    const allocationId = `alloc-${sha256Hex(`${input.consumer.env_id}:${input.effectKey}`).slice(0, 24)}`;
    this.store.claimAllocationIntent({
      allocation_id: allocationId,
      consumer_kind: "environment",
      consumer_id: input.consumer.env_id,
      generation: input.consumer.generation,
      owner_id: input.consumer.owner_id,
      acquire_effect_key: input.effectKey,
      input_hash: sha256Hex(JSON.stringify(input.requirement)),
      resource_kind: null,
      node_id: null,
      cpu: null,
      memory_gib: null,
      lease_id: null,
      lease_epoch: null,
      state: "intent",
      release_effect_key: null,
      release_outcome: null,
      last_error: null,
      created_at: NOW,
      updated_at: NOW,
    });
    const live = this.store.updateAllocation(allocationId, {
      resource_kind: "fixed_pool",
      node_id: NODE_ID,
      cpu: input.requirement.cpu,
      memory_gib: input.requirement.memory_gib,
      state: "live",
      last_error: null,
    }, NOW);
    if (live == null) throw new Error("allocation disappeared");
    return { status: "allocated", allocation: live };
  }
}

interface Fixture {
  store: SqliteStore;
  service: EnvironmentService;
  registry: EnvironmentAgentRegistry;
}

function fixture(storeView?: (store: SqliteStore) => Store): Fixture {
  const store = new SqliteStore(":memory:");
  store.insertPrebuiltReady(readyRevision());
  store.upsertAgent({
    agent_id: AGENT_ID,
    lease_id: NODE_ID,
    epoch: EPOCH,
    token_hash: null,
    last_seen: NOW,
    state: "idle",
    idle_since: NOW,
  });
  const allocator = new FixedAllocator(store);
  const service = new EnvironmentService({
    store,
    revisions: runtimePort(store),
    allocations: allocator as unknown as AllocationManager,
    now: () => NOW,
  });
  const registry = new EnvironmentAgentRegistry({
    store: storeView?.(store) ?? store,
    environments: service,
    gate: GATE,
    now: () => NOW,
  });
  return { store, service, registry };
}

function createFence(created: EnvironmentCreateResult): EnvironmentFence {
  if (created.operationToken == null) throw new Error("new CREATE must carry operation token");
  return {
    envId: created.environment.env_id,
    opId: created.operation.op_id,
    operationToken: created.operationToken,
    generation: created.environment.generation,
    ownerId: null,
    stateVersion: created.environment.state_version,
  };
}

async function createAllocated(f: Fixture, requestKey = "env003-create"): Promise<EnvironmentCreateResult> {
  const created = await f.service.create(
    principal(),
    REVISION_ID,
    WORKSPACE,
    SPEC.compute,
    SPEC.network,
    requestKey,
  );
  if (created.allocation?.status !== "allocated") throw new Error("fixture requires fixed allocation");
  return created;
}

function fixedRef(created: EnvironmentCreateResult) {
  if (created.allocation?.status !== "allocated") throw new Error("fixture requires fixed allocation");
  return { kind: "fixed_pool" as const, allocation_id: created.allocation.allocation.allocation_id };
}

function liveFixedRef(f: Fixture, envId: string, generation: number) {
  const live = f.store.findLiveAllocation("environment", envId, generation);
  if (live == null) throw new Error("live allocation missing");
  return { kind: "fixed_pool" as const, allocation_id: live.allocation_id };
}

function prepareResult(command: Extract<EnvironmentAgentCommand, { command_kind: "prepare" }>): EnvironmentAgentResult {
  return EnvironmentAgentResultSchema.parse({
    command_kind: "prepare",
    command_id: command.command_id,
    env_id: command.env_id,
    generation: command.generation,
    owner_id: command.owner_id,
    agent_incarnation_id: command.agent_incarnation_id,
    op_id: command.op_id,
    execution_id: command.execution_id,
    allocation: command.allocation,
    status: "TERMINAL",
    idle: {
      owned_descendants_reaped: true,
      owned_container_reaped: true,
      gate_torn_down: true,
    },
    prepare: {
      node_id: command.node_id,
      materialization_id: "image-env003",
      actual_digest: command.revision.manifest_digest,
      workspace_instance: "workspace-env003",
      capability_id: CAPABILITY.capability_id,
      enforcer_id: command.enforcer_id,
    },
  });
}

async function makeReady(f: Fixture): Promise<EnvironmentCreateResult> {
  const created = await createAllocated(f);
  f.registry.queuePrepare({
    principal: principal(),
    fence: createFence(created),
    ownerId: created.ownerId,
    allocation: fixedRef(created),
  });
  const command = await f.registry.poll({
    agent_id: AGENT_ID,
    agent_incarnation_id: INCARNATION,
    capability: CAPABILITY,
  }, TOKEN);
  if (command?.command_kind !== "prepare") throw new Error("prepare command missing");
  expect(f.registry.handleResult(prepareResult(command), TOKEN).disposition).toBe("accepted");
  return created;
}

async function makeExecute(f: Fixture): Promise<{
  command: Extract<EnvironmentAgentCommand, { command_kind: "execute" }>;
  fence: EnvironmentFence;
}> {
  await makeReady(f);
  const ready = f.store.listEnvironments(TENANT, 100)[0];
  if (ready == null || ready.current_owner_id == null) throw new Error("READY Environment missing");
  const claim = f.service.claimOperation(
    principal(),
    ready.env_id,
    "EXECUTE",
    "env003-execute",
    "env003-execute-input",
    ready.state_version,
  );
  if (claim.operationToken == null || claim.environment.current_owner_id == null) {
    throw new Error("new EXECUTE must carry owner/token");
  }
  const fence: EnvironmentFence = {
    envId: claim.environment.env_id,
    opId: claim.operation.op_id,
    operationToken: claim.operationToken,
    generation: claim.environment.generation,
    ownerId: claim.environment.current_owner_id,
    stateVersion: claim.environment.state_version,
  };
  f.registry.queueExecute({
    principal: principal(),
    fence,
    allocation: liveFixedRef(f, fence.envId, fence.generation),
    spec: SPEC.execution,
  });
  const command = await f.registry.poll({
    agent_id: AGENT_ID,
    agent_incarnation_id: INCARNATION,
    capability: CAPABILITY,
  }, TOKEN);
  if (command?.command_kind !== "execute") throw new Error("execute command missing");
  return { command, fence };
}

function executionResult(
  command: Extract<EnvironmentAgentCommand, { command_kind: "execute" }>,
): EnvironmentAgentResult {
  return EnvironmentAgentResultSchema.parse({
    command_kind: "execute",
    command_id: command.command_id,
    env_id: command.env_id,
    generation: command.generation,
    owner_id: command.owner_id,
    agent_incarnation_id: command.agent_incarnation_id,
    op_id: command.op_id,
    execution_id: command.execution_id,
    allocation: command.allocation,
    status: "TERMINAL",
    idle: {
      owned_descendants_reaped: true,
      owned_container_reaped: true,
      gate_torn_down: true,
    },
    outcome: { exit_code: 0, stdout_ref: "env/out", stderr_ref: "env/err" },
  });
}

describe("CJ6 Service command ID is immutable server-issued ENV003 metadata", () => {
  it("preserves Service ID on the exact current command and rejects a different ID on replay", async () => {
    const f = fixture();
    try {
      await makeReady(f);
      const env = f.store.listEnvironments(TENANT, 100)[0];
      if (env == null || env.current_owner_id == null) throw new Error("no owner");
      const claimed = f.service.claimOperation(
        principal(), env.env_id, "EXECUTE", "v06-service-op", "v06-fingerprint", env.state_version,
      );
      const operationToken = claimed.operationToken;
      if (operationToken == null) throw new Error("claim unavailable");
      const ownerId = claimed.environment.current_owner_id;
      if (ownerId == null) throw new Error("claimed owner unavailable");
      const fence: EnvironmentFence = {
        envId: claimed.environment.env_id, opId: claimed.operation.op_id,
        operationToken, generation: claimed.environment.generation,
        ownerId,
        stateVersion: claimed.environment.state_version,
      };
      const allocation = liveFixedRef(f, fence.envId, fence.generation);
      const args = { principal: principal(), fence, allocation, spec: SPEC.execution };
      f.registry.queueExecute({ ...args, v06ServiceId: "svc-exact" });
      expect(() => f.registry.queueExecute({
        ...args, v06ServiceId: "svc-foreign",
      })).toThrow();
      const command = await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN);
      if (command?.command_kind !== "execute") throw new Error("execute missing");
      expect(command.v06_service_id).toBe("svc-exact");
      expect(EnvironmentAgentCommandSchema.parse(command)).toEqual(command);
      // A normal ENV003 execution without service provenance has no Service ID.
    } finally { f.store.close(); }
  });
});

describe("ENV003 EnvironmentAgentRegistry", () => {
  it("ENV003-P1 ENV003-P2 ENV003-K1 ENV003-K2 ENV003-K4: exact fixed-pool fence prepares and executes without releasing allocation", async () => {
    const f = fixture();
    try {
      const created = await makeReady(f);
      const ready = f.store.listEnvironments(TENANT, 100)[0];
      if (ready == null) throw new Error("READY Environment missing");
      expect(ready.state).toBe("READY");
      expect(ready.current_owner_id).toBe(created.ownerId);
      expect(f.store.findLiveAllocation("environment", ready.env_id, ready.generation)?.state).toBe("live");

      const claim = f.service.claimOperation(
        principal(), ready.env_id, "EXECUTE", "exec-positive", "hash-positive", ready.state_version,
      );
      if (claim.operationToken == null || claim.environment.current_owner_id == null) throw new Error("missing fence");
      const fence: EnvironmentFence = {
        envId: ready.env_id,
        opId: claim.operation.op_id,
        operationToken: claim.operationToken,
        generation: ready.generation,
        ownerId: claim.environment.current_owner_id,
        stateVersion: claim.environment.state_version,
      };
      const allocation = liveFixedRef(f, fence.envId, fence.generation);
      f.registry.queueExecute({ principal: principal(), fence, allocation, spec: SPEC.execution });
      const command = await f.registry.poll({ agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY }, TOKEN);
      if (command?.command_kind !== "execute") throw new Error("missing execute command");
      expect(command.allocation).toEqual(allocation);
      expect(command.allocation).not.toHaveProperty("epoch");
      expect(command.gate.enforcer.enforcerId).toBe(GATE.enforcerId);

      const result = executionResult(command);
      expect(f.registry.handleResult(result, TOKEN)).toEqual({ ack: true, disposition: "accepted", reason: null });
      expect(f.registry.handleResult(result, TOKEN)).toEqual({ ack: true, disposition: "duplicate", reason: null });
      expect(f.store.findLiveAllocation("environment", ready.env_id, ready.generation)?.state).toBe("live");
      expect(f.store.listEnvironmentHistory(ready.env_id, 100).executions[0]?.status).toBe("TERMINAL");
    } finally {
      f.store.close();
    }
  });

  it("ENV003-N1 N2 N3 N4 N5 and DC-K1 variants: every full-envelope mismatch rejects with zero execution mutation", async () => {
    const f = fixture();
    try {
      const { command } = await makeExecute(f);
      const base = executionResult(command) as Extract<EnvironmentAgentResult, { command_kind: "execute" }>;
      const variants: EnvironmentAgentResult[] = [
        { ...base, generation: base.generation + 1 },
        { ...base, owner_id: "owner-stale" },
        { ...base, agent_incarnation_id: "inc-stale" },
        { ...base, op_id: "op-stale" },
        { ...base, execution_id: "execution-stale" },
        { ...base, allocation: { kind: "fixed_pool", allocation_id: "alloc-stale" } },
      ];
      for (const variant of variants) {
        expect(f.registry.handleResult(variant, TOKEN).disposition).toBe("stale");
      }
      expect(f.store.listEnvironmentHistory(command.env_id, 100).executions[0]?.status).toBe("ACCEPTED");
      expect(f.registry.handleResult(base, TOKEN).disposition).toBe("accepted");
    } finally {
      f.store.close();
    }
  });

  it("ENV003-N6 DC-K2 protocol/workspace/tuple: insufficient capability gets no command and no owner mutation", async () => {
    const f = fixture();
    try {
      const created = await createAllocated(f);
      f.registry.queuePrepare({
        principal: principal(), fence: createFence(created), ownerId: created.ownerId, allocation: fixedRef(created),
      });
      const incompatible = EnvironmentAgentCapabilitySchema.parse({
        ...CAPABILITY,
        capability_id: "cap-wrong-platform",
        tuples: [{ platform: "linux/arm64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
      });
      const command = await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: incompatible,
      }, TOKEN);
      expect(command).toBeNull();
      expect(f.store.getEnvironment(created.environment.env_id)?.state).toBe("CREATING");
      expect(f.store.listEnvironmentHistory(created.environment.env_id, 100).executions).toHaveLength(0);
    } finally {
      f.store.close();
    }
  });

  it("ENV003-P2 P3 DC-K1-lease: frozen AllocationRef has fixed-pool allocation_id only and lease requires exact epoch", () => {
    expect(AllocationRefSchema.parse({ kind: "fixed_pool", allocation_id: "alloc-1", epoch: 99 })).toEqual({
      kind: "fixed_pool", allocation_id: "alloc-1",
    });
    expect(AllocationRefSchema.safeParse({ kind: "lease", lease_id: "lease-1" }).success).toBe(false);
    expect(AllocationRefSchema.parse({ kind: "lease", lease_id: "lease-1", epoch: 4 })).toEqual({
      kind: "lease", lease_id: "lease-1", epoch: 4,
    });
  });

  it("ENV003-TR-01 P3-OBS-1 ENV003-F07: transitional read is bounded evidence; the conflicted command is retired, never redelivered", async () => {
    let transitional = false;
    const f = fixture((store) => new Proxy(store as Store, {
      get(target, prop, receiver) {
        if (prop === "getEnvironment") {
          return (envId: string) => {
            const environment = store.getEnvironment(envId);
            return transitional && environment != null ? { ...environment, state: "SAVING" as const } : environment;
          };
        }
        const value = Reflect.get(target, prop, receiver) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(store) : value;
      },
    }) as Store);
    try {
      const { command } = await makeExecute(f);
      transitional = true;
      const ack = f.registry.handleResult(executionResult(command), TOKEN);
      expect(ack.disposition).toBe("conflict");
      expect(f.registry.listEvidence().some((entry) => entry.reason.includes("transitional/non-ready"))).toBe(true);
      expect(f.store.listEnvironmentHistory(command.env_id, 100).executions[0]?.status).toBe("ACCEPTED");
      expect(f.store.findLiveAllocation("environment", command.env_id, command.generation)?.state).toBe("live");
      // R1 F1 repair (AC1d): a second poll by the same agent + same incarnation
      // must not redeliver the conflicted command.
      expect(await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN)).toBeNull();
      // AC1e: a late duplicate result is bounded stale evidence, not a second
      // chance to mutate; durable execution/allocation stay untouched.
      expect(f.registry.handleResult(executionResult(command), TOKEN).disposition).toBe("stale");
      expect(f.store.listEnvironmentHistory(command.env_id, 100).executions[0]?.status).toBe("ACCEPTED");
      expect(f.store.findLiveAllocation("environment", command.env_id, command.generation)?.state).toBe("live");
    } finally {
      f.store.close();
    }
  });

  it("ENV003-TR-02 ENV003-F07: ENV002 transaction conflict after preflight wins, is retained, and the command is retired", async () => {
    const f = fixture();
    try {
      const { command } = await makeExecute(f);
      const original = f.service.recordExecutionOutcome.bind(f.service);
      f.service.recordExecutionOutcome = ((..._args: Parameters<EnvironmentService["recordExecutionOutcome"]>) => {
        throw new EnvironmentServiceError("conflict", "simulated transition won durable transaction");
      }) as EnvironmentService["recordExecutionOutcome"];
      const ack = f.registry.handleResult(executionResult(command), TOKEN);
      f.service.recordExecutionOutcome = original;
      expect(ack.disposition).toBe("conflict");
      expect(f.registry.listEvidence().some((entry) => entry.kind === "transition-race")).toBe(true);
      expect(f.store.listEnvironmentHistory(command.env_id, 100).executions[0]?.status).toBe("ACCEPTED");
      // R1 F1 repair (AC1d): the transition-race loser must not be redelivered
      // to the same agent incarnation on the next poll.
      expect(await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN)).toBeNull();
      expect(f.registry.handleResult(executionResult(command), TOKEN).disposition).toBe("stale");
      expect(f.store.listEnvironmentHistory(command.env_id, 100).executions[0]?.status).toBe("ACCEPTED");
    } finally {
      f.store.close();
    }
  });

  it("ENV003-F07 AC2: delivery-implicating stale retires the delivery; the retired command is never returned again", async () => {
    const f = fixture();
    try {
      const created = await createAllocated(f);
      f.registry.queuePrepare({
        principal: principal(), fence: createFence(created), ownerId: created.ownerId, allocation: fixedRef(created),
      });
      const command = await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN);
      if (command?.command_kind !== "prepare") throw new Error("prepare command missing");
      // While authority is current, redelivery to the same agent + incarnation
      // stays idempotent (transport-level loss recovery).
      expect(await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN)).toEqual(command);
      const genuine = prepareResult(command);
      if (genuine.command_kind !== "prepare" || genuine.status !== "TERMINAL") {
        throw new Error("prepare fixture did not produce a TERMINAL prepare result");
      }
      const forged = EnvironmentAgentResultSchema.parse({
        ...genuine,
        prepare: { ...genuine.prepare, node_id: "node-forged" },
      });
      expect(f.registry.handleResult(forged, TOKEN).disposition).toBe("stale");
      expect(await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN)).toBeNull();
      expect(f.registry.handleResult(genuine, TOKEN).disposition).toBe("stale");
      expect(f.store.getEnvironment(created.environment.env_id)?.state).toBe("CREATING");
      expect(f.registry.listEvidence().filter((entry) => entry.command_id === command.command_id)).toHaveLength(2);
    } finally {
      f.store.close();
    }
  });

  it("ENV003-F07 AC2: redelivery requires current authority; a delivery whose authority moved is retired without replay", async () => {
    const f = fixture();
    try {
      const { command } = await makeExecute(f);
      expect(await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN)).toEqual(command);
      const live = f.store.findLiveAllocation("environment", command.env_id, command.generation);
      if (live == null) throw new Error("live allocation missing");
      f.store.updateAllocation(live.allocation_id, { state: "released" }, NOW);
      expect(await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN)).toBeNull();
      expect(f.registry.listEvidence().some((entry) =>
        entry.kind === "dispatch-refused" && entry.command_id === command.command_id,
      )).toBe(true);
      expect(f.registry.handleResult(executionResult(command), TOKEN).disposition).toBe("stale");
      expect(f.store.listEnvironmentHistory(command.env_id, 100).executions[0]?.status).toBe("ACCEPTED");
    } finally {
      f.store.close();
    }
  });

  it("ENV003-K5 DC-K5-old-incarnation: new incarnation revokes old execution, records ambiguity, never replays", async () => {
    const f = fixture();
    try {
      const { command } = await makeExecute(f);
      const next = await f.registry.poll({
        agent_id: AGENT_ID,
        agent_incarnation_id: "inc-env003-2",
        capability: CAPABILITY,
      }, TOKEN);
      expect(next).toBeNull();
      expect(f.store.listEnvironmentHistory(command.env_id, 100).executions[0]?.status).toBe("AMBIGUOUS");
      expect(f.registry.handleResult(executionResult(command), TOKEN).disposition).toBe("stale");
      expect(f.registry.listEvidence().some((entry) => entry.kind === "incarnation-revoked")).toBe(true);
      expect(f.store.findLiveAllocation("environment", command.env_id, command.generation)?.state).toBe("live");
    } finally {
      f.store.close();
    }
  });

  // -------------------------------------------------------------------------
  // #227 (v0.4-ENV003-RVK1): incarnation revoke during the PREPARE window.
  // Authority: the ENV002 frozen state machine has exactly one durable exit
  // from CREATING — commitEnvironmentReady under the still-active CREATE op
  // (sqlite.ts READY-commit CAS requires state='CREATING' + the active op;
  // advanceEnvironmentOperation performs no CREATING state transition; ENV001
  // admits no operation kind for an existing CREATING environment) — so a
  // typed terminal failure would seal the Environment in CREATING forever
  // (READY commit requires the active op). The prescribed convergence is
  // RE-QUEUE to the successor incarnation (K5: the prior command is
  // tombstoned, never replayed; K1: the fresh command re-binds under
  // re-verified current authority).
  // -------------------------------------------------------------------------

  it("#227 AC-RVK-1: revoke during the prepare window re-queues to the successor; the Environment converges READY, never stranded CREATING", async () => {
    const f = fixture();
    try {
      const created = await createAllocated(f);
      f.registry.queuePrepare({
        principal: principal(), fence: createFence(created), ownerId: created.ownerId, allocation: fixedRef(created),
      });
      const first = await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN);
      if (first?.command_kind !== "prepare") throw new Error("prepare command missing");

      // The revoke lands mid-window: the successor incarnation of the SAME
      // owner agent polls. Bounded convergence — the SAME poll that observes
      // the revoke returns the re-queued FRESH prepare command.
      const successorPoll = await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: "inc-env003-2", capability: CAPABILITY,
      }, TOKEN);
      if (successorPoll?.command_kind !== "prepare") {
        throw new Error(`successor poll did not receive the re-queued prepare command: ${JSON.stringify(successorPoll)}`);
      }
      expect(successorPoll.command_id).not.toBe(first.command_id);
      expect(successorPoll.agent_incarnation_id).toBe("inc-env003-2");
      expect(successorPoll.op_id).toBe(first.op_id);
      expect(successorPoll.execution_id).toBe(first.execution_id);

      // The re-queue itself mutates no durable authority: still CREATING under
      // the same active CREATE op with the live allocation (P3-OBS-1: the
      // revoke frees nothing and terminalizes nothing).
      const mid = f.store.getEnvironment(created.environment.env_id);
      expect(mid?.state).toBe("CREATING");
      expect(mid?.active_operation_id).toBe(created.operation.op_id);
      expect(f.store.findLiveAllocation("environment", created.environment.env_id, created.environment.generation)?.state).toBe("live");
      expect(f.registry.listEvidence().some((entry) =>
        entry.kind === "incarnation-revoked" && entry.command_id === first.command_id,
      )).toBe(true);

      // The successor completes the prepare through the UNCHANGED ENV002
      // authority: CREATING -> READY, CREATE op COMPLETED (the only durable
      // exit from CREATING).
      expect(f.registry.handleResult(prepareResult(successorPoll), TOKEN).disposition).toBe("accepted");
      const env = f.store.getEnvironment(created.environment.env_id);
      expect(env?.state).toBe("READY");
      expect(env?.current_owner_id).toBe(created.ownerId);
      expect(f.store.getEnvironmentOperation(created.operation.op_id)?.phase).toBe("COMPLETED");
      expect(f.store.getEnvironmentOwner(created.ownerId)?.agent_incarnation_id).toBe("inc-env003-2");
    } finally {
      f.store.close();
    }
  });

  it("#227 AC-RVK-2: the stale intent cannot double-execute — the revoked command/result stay inert and the revoked incarnation cannot reattach", async () => {
    const f = fixture();
    try {
      const created = await createAllocated(f);
      f.registry.queuePrepare({
        principal: principal(), fence: createFence(created), ownerId: created.ownerId, allocation: fixedRef(created),
      });
      const first = await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN);
      if (first?.command_kind !== "prepare") throw new Error("prepare command missing");
      const successorPoll = await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: "inc-env003-2", capability: CAPABILITY,
      }, TOKEN);
      if (successorPoll?.command_kind !== "prepare") throw new Error("re-queued prepare command missing");

      // A late result from the revoked incarnation is typed stale evidence
      // with zero mutation — even before the successor completes.
      expect(f.registry.handleResult(prepareResult(first), TOKEN)).toEqual({
        ack: true, disposition: "stale", reason: "agent incarnation is stale",
      });
      expect(f.store.getEnvironment(created.environment.env_id)?.state).toBe("CREATING");

      // A re-poll by the revoked incarnation can neither revoke the
      // successor's delivery (K5 no-reattach is monotonic) nor receive any
      // command for this intent.
      expect(await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN)).toBeNull();
      expect(f.registry.listEvidence().some((entry) => entry.command_id === successorPoll.command_id)).toBe(false);
      // The successor still holds its delivery: redelivery to it is idempotent.
      expect(await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: "inc-env003-2", capability: CAPABILITY,
      }, TOKEN)).toEqual(successorPoll);

      // Successor completes; the revoked incarnation's post-completion result
      // stays inert — no second mutation, no double execution.
      expect(f.registry.handleResult(prepareResult(successorPoll), TOKEN).disposition).toBe("accepted");
      const ready = f.store.getEnvironment(created.environment.env_id);
      expect(ready?.state).toBe("READY");
      const versionAfterReady = ready?.state_version;
      expect(f.registry.handleResult(prepareResult(first), TOKEN).disposition).toBe("stale");
      expect(f.registry.handleResult(prepareResult(successorPoll), TOKEN).disposition).toBe("duplicate");
      const after = f.store.getEnvironment(created.environment.env_id);
      expect(after?.state).toBe("READY");
      expect(after?.state_version).toBe(versionAfterReady);
      expect(f.store.getEnvironmentOperation(created.operation.op_id)?.phase).toBe("COMPLETED");
    } finally {
      f.store.close();
    }
  });

  it("#227 AC-RVK-2: normal (non-revoked) prepare/execute flows are unchanged — same-incarnation redelivery and completion behave exactly as before", async () => {
    const f = fixture();
    try {
      const created = await makeReady(f);
      const ready = f.store.listEnvironments(TENANT, 100)[0];
      if (ready == null || ready.current_owner_id == null) throw new Error("READY Environment missing");
      expect(ready.state).toBe("READY");
      expect(ready.current_owner_id).toBe(created.ownerId);
      // A second environment goes through the normal prepare flow while the
      // first is already READY: no cross-intent interference from the
      // re-queue bookkeeping.
      const created2 = await createAllocated(f, "env003-create-2");
      f.registry.queuePrepare({
        principal: principal(), fence: createFence(created2), ownerId: created2.ownerId, allocation: fixedRef(created2),
      });
      const poll1 = await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN);
      if (poll1?.command_kind !== "prepare") throw new Error("second prepare command missing");
      expect(await f.registry.poll({
        agent_id: AGENT_ID, agent_incarnation_id: INCARNATION, capability: CAPABILITY,
      }, TOKEN)).toEqual(poll1);
      expect(f.registry.handleResult(prepareResult(poll1), TOKEN).disposition).toBe("accepted");
      expect(f.store.getEnvironment(created2.environment.env_id)?.state).toBe("READY");
    } finally {
      f.store.close();
    }
  });

  it("ENV003-P5 TRANSPORT-03 DC-K2-legacy: legacy HeartbeatResponse has no Environment command field", () => {
    const parsed = HeartbeatResponseSchema.parse({
      ack: true,
      epoch_ok: true,
      server_time: NOW,
      lease_expires_at: null,
      assignment: null,
      directives: [],
      environment_command: { should_not_be_part_of_legacy_wire: true },
    });
    expect(parsed).not.toHaveProperty("environment_command");
  });
});

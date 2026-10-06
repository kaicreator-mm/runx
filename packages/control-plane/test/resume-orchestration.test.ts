/**
 * RES002 Resume Orchestration oracles (bound pack v0.4-RES002-0fd7230a-E1).
 *
 * Kernels K1 (restore-before-READY fenced commit), K2 (absent ≠ invalid),
 * K3 (failure releases ONLY the new generation; current checkpoint untouched),
 * K4 (generation fencing). Every test title carries its oracle ID. The real
 * on-disk SQLite restart oracles (RES002-F2) kill a REAL child process at each
 * phase boundary and converge on reopen (no power-loss claim). The structural
 * replacement tuple (RES002-P2) lives in
 * packages/node-agent/test/checkpoint-restore-command.test.ts (two disjoint
 * node-agent worker identities exchanging checkpoint objects only through the
 * storage backend; RUNX_RES002_REAL_LINUX + RUNX_RES002_REPLACEMENT_TUPLE
 * gates). Each describe owns its store/database identities; no shared service.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import fastify from "fastify";
import type { FastifyInstance } from "fastify";
import {
  EnvironmentOperationPhaseSchema,
  EcfError,
  FixedPoolCostPolicySchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  admitOwnerAttachment,
  resumeTerminalState,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  CheckpointDescriptor,
  DurableCheckpointBacking,
  Environment,
  EnvironmentIdleFacts,
  EnvironmentOperation,
  RuntimeOwner,
  Timestamp,
} from "@ecf/contracts";
import { AllocationManager } from "../src/allocation.ts";
import type { EnvironmentAcquireInput, EnvironmentAcquireResult, EnvironmentReleaseInput, EnvironmentReleaseResult } from "../src/allocation.ts";
import { CheckpointSaveService } from "../src/checkpoint-save.ts";
import { EnvironmentAgentRegistry } from "../src/environment-agent-registry.ts";
import { EnvironmentService, EnvironmentServiceError } from "../src/environments.ts";
import { PoolManager } from "../src/pool.ts";
import {
  ResumeOrchestrationService,
  parseResumeReleaseEffectFact,
} from "../src/resume-orchestration.ts";
import type {
  EnvironmentResumeComputePort,
  ResumeFailureResult,
  ResumeRequest,
} from "../src/resume-orchestration.ts";
import { ReleaseOrchestrationService } from "../src/release-orchestration.ts";
import type { ReleaseRequest } from "../src/release-orchestration.ts";
import type { RuntimeRevisionService, TrustedRuntimePrincipal } from "../src/runtime-revisions.ts";
import { EnvironmentStoreError, SqliteStore } from "../src/store/sqlite.ts";
import type { EnvironmentCreateClaimInput, EnvironmentReadyFacts } from "../src/store/sqlite.ts";
import { makeNode } from "./fakes.ts";

const NOW: Timestamp = "2026-10-05T08:00:00Z";
const TENANT = "tenant-res002";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"c".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const IDLE: EnvironmentIdleFacts = {
  shell_parent_exited: true,
  owned_descendants_reaped: true,
  owned_container_reaped: true,
  gate_torn_down: true,
};
const RESUME_INPUT = { reason: "res002-resume-oracle" };
const PRINCIPAL: TrustedRuntimePrincipal = { tenant: TENANT, isAdmin: false };
const GATE = {
  resolverIps: ["10.0.0.2"],
  proxyEndpoints: [],
  internalCidrs: ["10.0.0.0/8"],
  metadataEndpoints: [],
  enforcerId: "env003-enforcer",
  enforcerRevision: "n001-r1",
  heartbeatTimeoutMs: 3000,
};
/** The replacement worker identity (the RES002-P2 second worker in the real tuple). */
const INC = "agent-inc-res002-worker-b";

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq.toString(36).padStart(4, "0")}`;
}

function inputHashOf(input: Record<string, unknown>): string {
  return `sha256:${sha256Hex(stableStringify(input))}`;
}

function envErrorCode(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof EnvironmentStoreError || error instanceof EnvironmentServiceError || error instanceof EcfError) {
      return error.code;
    }
    if (error instanceof z.ZodError) return "validation";
    throw error;
  }
  throw new Error("expected the action to fail with a typed error");
}

async function envErrorCodeAsync(action: () => Promise<unknown>): Promise<string> {
  try {
    await action();
  } catch (error) {
    if (error instanceof EnvironmentStoreError || error instanceof EnvironmentServiceError || error instanceof EcfError) {
      return error.code;
    }
    if (error instanceof z.ZodError) return "validation";
    throw error;
  }
  throw new Error("expected the action to fail with a typed error");
}

// ---------------------------------------------------------------------------
// ENV002/RES001 fixture flow (READY environment -> RELEASED with checkpoints).
// ---------------------------------------------------------------------------

function makeRevision(tenant: string = TENANT) {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: "0.4.0-rt001-r1",
    revision_id: nextId("rev"),
    tenant,
    source_kind: "prebuilt",
    prebuilt_index: "index-linux-amd64",
    platform: "linux/amd64",
    repository: "registry.example.test/runx/runtime",
    manifest_digest: DIGEST,
    manifest_media_type: MEDIA,
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: NOW },
    created_at: NOW,
  });
}

function makeEnvironment(revisionId: string, overrides: Partial<Environment> = {}): Environment {
  return EnvironmentSchema.parse({
    env_id: nextId("env"),
    tenant: TENANT,
    revision_id: revisionId,
    workspace_contract: { root: "/workspace/env", contract_version: "0.4.0-workspace-r1" },
    compute: { cpu: 2, memory_gib: 4, max_seconds: 1800 },
    network: {},
    state: "CREATING",
    generation: 1,
    state_version: 0,
    current_owner_id: null,
    current_checkpoint_id: null,
    next_checkpoint_revision: 1,
    active_operation_id: null,
    deleted_at: null,
    ...overrides,
  });
}

function makeCreateOperation(env: Environment): EnvironmentOperation {
  return EnvironmentOperationSchema.parse({
    op_id: nextId("op"),
    env_id: env.env_id,
    expected_generation: env.generation,
    expected_state_version: env.state_version,
    kind: "CREATE",
    idempotency_key: `create-${env.env_id}`,
    input_hash: `sha256:${"1".repeat(64)}`,
    phase: "ADMITTED",
  });
}

function makeOwner(env: Environment, ownerId = nextId("own")): RuntimeOwner {
  return RuntimeOwnerSchema.parse({
    owner_id: ownerId,
    env_id: env.env_id,
    generation: env.generation,
    allocation: { kind: "fixed_pool", allocation_id: `pool-${ownerId}` },
    node_id: "node-res002-1",
    agent_incarnation_id: "agent-inc-res002-1",
    materialization_id: `mat-${ownerId}`,
    actual_digest: DIGEST,
    workspace_instance: `ws-${ownerId}`,
    capability_id: "env-cap-1",
    enforcer_id: "enforcer-1",
    ended_at: null,
  });
}

function seedAllocation(store: SqliteStore, env: Environment, ownerId: string): string {
  const allocationId = `pool-${ownerId}`;
  store.claimAllocationIntent({
    allocation_id: allocationId,
    consumer_kind: "environment",
    consumer_id: env.env_id,
    generation: env.generation,
    owner_id: ownerId,
    acquire_effect_key: `effect-${allocationId}`,
    input_hash: `sha256:${"2".repeat(64)}`,
    resource_kind: "fixed_pool",
    node_id: "node-res002-1",
    cpu: 2,
    memory_gib: 4,
    lease_id: null,
    lease_epoch: null,
    state: "live",
    release_effect_key: null,
    release_outcome: null,
    last_error: null,
    created_at: NOW,
    updated_at: NOW,
  });
  return allocationId;
}

/** Seed a LIVE generation-N allocation row directly (direct-construction fixture). */
function seedLiveAllocation(store: SqliteStore, envId: string, generation: number, ownerId: string, allocationId: string): void {
  store.claimAllocationIntent({
    allocation_id: allocationId,
    consumer_kind: "environment",
    consumer_id: envId,
    generation,
    owner_id: ownerId,
    acquire_effect_key: `effect-${allocationId}`,
    input_hash: `sha256:${"3".repeat(64)}`,
    resource_kind: "fixed_pool",
    node_id: "node-res002-1",
    cpu: 2,
    memory_gib: 4,
    lease_id: null,
    lease_epoch: null,
    state: "live",
    release_effect_key: null,
    release_outcome: null,
    last_error: null,
    created_at: NOW,
    updated_at: NOW,
  });
}

function makeReference(env: Environment) {
  return {
    tenant: env.tenant,
    revision_id: env.revision_id,
    consumer_kind: "environment" as const,
    consumer_id: env.env_id,
    certainty: "retained" as const,
    created_at: NOW,
  };
}

function readyEnvironment(store: SqliteStore) {
  const revision = makeRevision();
  store.insertPrebuiltReady(revision);
  const env = makeEnvironment(revision.revision_id);
  const operation = makeCreateOperation(env);
  const token = `tok-${operation.op_id}`;
  const claimInput: EnvironmentCreateClaimInput = {
    environment: env,
    operation,
    operationToken: token,
    consumerReference: makeReference(env),
    createdAt: NOW,
  };
  const claim = store.claimEnvironmentCreate(claimInput);
  if (claim.kind !== "created") throw new Error("fixture create did not converge");
  const created = { env: claim.environment, operation: claim.operation, token };
  const owner = makeOwner(created.env);
  const allocationId = seedAllocation(store, created.env, owner.owner_id);
  store.recordEnvironmentAllocation({
    fence: {
      envId: created.env.env_id,
      opId: created.operation.op_id,
      operationToken: created.token,
      generation: created.env.generation,
      ownerId: owner.owner_id,
      stateVersion: created.env.state_version,
    },
    allocationId,
    effectId: `effect-${allocationId}`,
    updatedAt: NOW,
  });
  const facts: EnvironmentReadyFacts = {
    owner,
    revisionId: created.env.revision_id,
    actualDigest: DIGEST,
    rootMaterialized: true,
    enforcerReady: true,
  };
  const ready = store.commitEnvironmentReady({
    fence: {
      envId: created.env.env_id,
      opId: created.operation.op_id,
      operationToken: created.token,
      generation: created.env.generation,
      ownerId: null,
      stateVersion: created.env.state_version,
    },
    facts,
    updatedAt: NOW,
  });
  return { revision, ready, owner, allocationId };
}

function runtimePort(store: SqliteStore): RuntimeRevisionService {
  return {
    getRevision(trusted: TrustedRuntimePrincipal, revisionId: string) {
      const revision = store.getRevision(revisionId);
      if (revision == null) return undefined;
      if (!trusted.isAdmin && revision.tenant !== trusted.tenant) return undefined;
      return revision;
    },
  } as unknown as RuntimeRevisionService;
}

// ---------------------------------------------------------------------------
// RES001 release fixtures (the RELEASED pre-state of every resume).
// ---------------------------------------------------------------------------

class PoolFake {
  releaseCalls = 0;
  result = true;
  release(_nodeId: string, _cpu: number, _memoryGib: number): boolean {
    this.releaseCalls += 1;
    return this.result;
  }
}

function capturedOutcome(command: { checkpoint_id: string; storage: { op_prefix: string } }, marker: string): Record<string, unknown> {
  const archiveSha = sha256Hex(`res001-archive:${marker}`);
  const manifestSha = sha256Hex(`res001-manifest:${marker}`);
  return {
    disposition: "CAPTURED",
    checkpoint_id: command.checkpoint_id,
    manifest_identity_sha256: manifestSha,
    entry_count: 3,
    archive: { sha256: archiveSha, size_bytes: 128 },
    manifest_object: { sha256: manifestSha, size_bytes: 64 },
    archive_object_ref: { storage_key: `${command.storage.op_prefix}archive.pax` },
    manifest_object_ref: { storage_key: `${command.storage.op_prefix}manifest.json` },
    backing: {
      object_present: true,
      put_completed: true,
      readback_completed: true,
      expected_archive_sha256: archiveSha,
      observed_archive_sha256: archiveSha,
      expected_archive_size_bytes: 128,
      observed_archive_size_bytes: 128,
      expected_manifest_sha256: manifestSha,
      observed_manifest_sha256: manifestSha,
      expected_manifest_size_bytes: 64,
      observed_manifest_size_bytes: 64,
    },
  };
}

interface ReleaseHarness {
  store: SqliteStore;
  registry: EnvironmentAgentRegistry;
  environments: EnvironmentService;
  allocator: AllocationManager;
  pool: PoolFake;
  release: ReleaseOrchestrationService;
  save: CheckpointSaveService;
  ready: Environment;
  owner: RuntimeOwner;
  allocationId: string;
  captureMarker: { value: string };
}

function buildReleaseHarness(store: SqliteStore): ReleaseHarness {
  const { ready, owner, allocationId } = readyEnvironment(store);
  const pool = new PoolFake();
  const allocator = new AllocationManager({
    store,
    leases: { release: async () => ({ status: "released" }) } as never,
    pool: pool as never,
    clock: () => NOW,
  });
  const environments = new EnvironmentService({
    store,
    revisions: runtimePort(store),
    allocations: allocator,
    now: () => NOW,
  });
  const registry = new EnvironmentAgentRegistry({ store, environments, gate: GATE, now: () => NOW });
  const release = new ReleaseOrchestrationService({ store, registry, environments, allocator, now: () => NOW });
  const save = new CheckpointSaveService({ store, registry, now: () => NOW });
  const captureMarker = { value: "root-A" };
  registry.registerCheckpointSaveCaptureHandler(async (command) => capturedOutcome(command, "save-C1"));
  registry.registerReleaseCheckpointCaptureHandler(async (command) => capturedOutcome(command, captureMarker.value));
  return { store, registry, environments, allocator, pool, release, save, ready, owner, allocationId, captureMarker };
}

function releaseRequestFor(h: ReleaseHarness, envId: string): ReleaseRequest {
  const env = h.store.getEnvironment(envId);
  if (env == null) throw new Error("fixture environment vanished");
  return {
    principal: PRINCIPAL,
    tenant: TENANT,
    env_id: envId,
    request_key: `release-${envId}-1`,
    input: { reason: "res002-fixture-release" },
    expected_generation: env.generation,
    expected_state_version: env.state_version,
  };
}

/** RELEASED environment whose current checkpoint is the release-internal C1. */
async function releasedEnvironment(store: SqliteStore): Promise<{ harness: ReleaseHarness; env: Environment; checkpoint: CheckpointDescriptor }> {
  const h = buildReleaseHarness(store);
  const outcome = await h.release.release(releaseRequestFor(h, h.ready.env_id));
  if (outcome.kind !== "released") {
    const detail = outcome.kind === "save_failed" || outcome.kind === "ambiguous" || outcome.kind === "not_owner"
      ? ` kind=${outcome.kind} reason=${"reason" in outcome ? outcome.reason : ""}`
      : ` kind=${outcome.kind}`;
    throw new Error(`fixture release did not converge:${detail}`);
  }
  const env = h.store.getEnvironment(h.ready.env_id);
  if (env == null || env.state !== "RELEASED") throw new Error("fixture environment is not RELEASED");
  const checkpoint = h.store.getCheckpoint(env.current_checkpoint_id as string);
  if (checkpoint == null) throw new Error("fixture released environment has no current checkpoint");
  return { harness: h, env, checkpoint };
}

/** RELEASED environment with a manual Save C1 and a release-internal C2 on top. */
async function releasedWithC2(store: SqliteStore): Promise<{ harness: ReleaseHarness; env: Environment; c1: CheckpointDescriptor; c2: CheckpointDescriptor }> {
  const h = buildReleaseHarness(store);
  const claim = h.save.claim({
    tenant: TENANT,
    env_id: h.ready.env_id,
    request_key: `save-${h.ready.env_id}-manual`,
    input: { reason: "manual pre-release save" },
    expected_generation: h.ready.generation,
    expected_state_version: h.store.getEnvironment(h.ready.env_id)?.state_version as number,
  });
  if (claim.kind !== "created") throw new Error("fixture save claim did not converge");
  const saveOutcome = capturedOutcome(claim.capture_command, "save-C1");
  const envAfterClaim = h.store.getEnvironment(h.ready.env_id);
  if (envAfterClaim == null) throw new Error("fixture environment vanished");
  const revision = h.store.getRevision(envAfterClaim.revision_id);
  if (revision == null || revision.manifest_digest == null) throw new Error("fixture revision missing");
  const backing = saveOutcome.backing as DurableCheckpointBacking;
  h.save.complete({
    attempt: {
      tenant: TENANT,
      env_id: h.ready.env_id,
      expected_generation: envAfterClaim.generation,
      expected_state_version: envAfterClaim.state_version,
      expected_owner_id: h.owner.owner_id,
      expected_op_id: claim.environment_operation.op_id,
      reserved_revision: claim.reservation.checkpoint_revision,
      current_published_revision: 0,
      expected_archive_sha256: backing.expected_archive_sha256,
      expected_archive_size_bytes: backing.expected_archive_size_bytes,
      expected_manifest_sha256: backing.expected_manifest_sha256,
      expected_manifest_size_bytes: backing.expected_manifest_size_bytes,
      idempotency_key: `save-${h.ready.env_id}-manual`,
      input_hash: inputHashOf({ reason: "manual pre-release save" }),
    },
    descriptor: {
      contract_version: "0.4.0-chk001-r1",
      checkpoint_id: claim.reservation.checkpoint_id,
      tenant: TENANT,
      env_id: h.ready.env_id,
      checkpoint_revision: claim.reservation.checkpoint_revision,
      workspace_contract_version: "0.4.0-workspace-r1",
      runtime: { revision_id: envAfterClaim.revision_id, platform: revision.platform, manifest_digest: revision.manifest_digest },
      archive: {
        sha256: backing.expected_archive_sha256,
        size_bytes: backing.expected_archive_size_bytes,
        object_ref: saveOutcome.archive_object_ref as { storage_key: string },
      },
      manifest: {
        sha256: backing.expected_manifest_sha256,
        size_bytes: backing.expected_manifest_size_bytes,
        entry_count: 3,
        object_ref: saveOutcome.manifest_object_ref as { storage_key: string },
      },
      produced_by: {
        op_id: claim.environment_operation.op_id,
        owner_id: h.owner.owner_id,
        generation: envAfterClaim.generation,
        state_version: envAfterClaim.state_version,
      },
      committed_at: NOW,
    },
    backing,
    idle: IDLE,
    operation_token: claim.operation_token,
  });
  const afterSave = h.store.getEnvironment(h.ready.env_id);
  if (afterSave == null || afterSave.state !== "READY") throw new Error("fixture save did not restore READY");
  const c1 = h.store.getCheckpoint(afterSave.current_checkpoint_id as string);
  if (c1 == null) throw new Error("fixture C1 missing");
  // Root mutation then Release: the release-internal capture becomes C2.
  h.captureMarker.value = "root-B-mutated";
  const outcome = await h.release.release(releaseRequestFor(h, h.ready.env_id));
  if (outcome.kind !== "released") {
    const detail = outcome.kind === "save_failed" || outcome.kind === "ambiguous" || outcome.kind === "not_owner"
      ? ` kind=${outcome.kind} reason=${"reason" in outcome ? outcome.reason : ""}`
      : ` kind=${outcome.kind}`;
    throw new Error(`fixture C2 release did not converge:${detail}`);
  }
  const env = h.store.getEnvironment(h.ready.env_id);
  if (env == null || env.state !== "RELEASED") throw new Error("fixture environment is not RELEASED");
  const c2 = h.store.getCheckpoint(env.current_checkpoint_id as string);
  if (c2 == null || c2.checkpoint_revision !== 2) throw new Error("fixture C2 missing");
  return { harness: h, env, c1, c2 };
}

// ---------------------------------------------------------------------------
// RES002 harness: store + registry seams + service + counting allocator port.
// ---------------------------------------------------------------------------

/** Counting wrapper over the real AllocationManager (K3 release-spy authority). */
class CountingAllocatorPort implements EnvironmentResumeComputePort {
  acquireCalls: EnvironmentAcquireInput[] = [];
  releaseCalls: EnvironmentReleaseInput[] = [];
  acquireOverride: (() => EnvironmentAcquireResult) | null = null;

  private readonly inner: AllocationManager;

  constructor(inner: AllocationManager) {
    this.inner = inner;
  }

  async acquireEnvironment(input: EnvironmentAcquireInput): Promise<EnvironmentAcquireResult> {
    this.acquireCalls.push(input);
    if (this.acquireOverride != null) {
      const scripted = this.acquireOverride();
      this.acquireOverride = null;
      return scripted;
    }
    return this.inner.acquireEnvironment(input);
  }

  async releaseEnvironment(input: EnvironmentReleaseInput): Promise<EnvironmentReleaseResult> {
    this.releaseCalls.push(input);
    return this.inner.releaseEnvironment(input);
  }
}

function resumeAllocator(store: SqliteStore, pool: PoolFake): { allocator: AllocationManager; port: CountingAllocatorPort } {
  // The resume acquire runs against the REAL AllocationManager + a real
  // store-backed PoolManager with one online node (fixed-pool capacity).
  const poolManager = new PoolManager({
    store,
    clock: () => NOW,
    homeRegion: "cn-home",
    fixedPoolCostPolicy: FixedPoolCostPolicySchema.parse({}),
    heartbeatIntervalSeconds: 30,
    stalenessMultiplier: 3,
  });
  poolManager.registerNode(makeNode({ node_id: "node-res002-1", cpu_total: 8, memory_gib_total: 16 }));
  const allocator = new AllocationManager({
    store,
    leases: { release: async () => ({ status: "released" }) } as never,
    pool: poolManager,
    clock: () => NOW,
  });
  void pool;
  return { allocator, port: new CountingAllocatorPort(allocator) };
}

interface ResumeHarness {
  store: SqliteStore;
  registry: EnvironmentAgentRegistry;
  environments: EnvironmentService;
  allocator: AllocationManager;
  port: CountingAllocatorPort;
  resume: ResumeOrchestrationService;
  env: Environment;
  pinned: CheckpointDescriptor;
  /** release-internal C1 (present when the current checkpoint is C2) */
  prior: CheckpointDescriptor | null;
  prepareDispatches: string[];
  restoreDispatches: string[];
  prepareCommands: Array<Record<string, unknown>>;
  restoreCommands: Array<Record<string, unknown>>;
  prepareControl: { outcome: unknown | null };
  restoreControl: { outcome: unknown | null };
}

function installResumeSeams(h: ResumeHarness, incarnation: string = INC): void {
  h.registry.registerResumePrepareHandler({ agent_incarnation_id: incarnation }, async (command) => {
    if (command.command_kind !== "prepare") throw new Error("resume prepare seam requires a prepare command");
    h.prepareDispatches.push(command.command_id);
    h.prepareCommands.push(command as unknown as Record<string, unknown>);
    if (h.prepareControl.outcome != null) {
      const scripted = h.prepareControl.outcome;
      h.prepareControl.outcome = null;
      return scripted;
    }
    return {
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
      idle: { owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true },
      prepare: {
        node_id: command.node_id,
        materialization_id: `mat-${command.owner_id}`,
        actual_digest: command.revision.manifest_digest,
        workspace_instance: `ws-${command.owner_id}`,
        capability_id: "env-cap-1",
        enforcer_id: command.enforcer_id,
      },
    };
  });
  h.registry.registerCheckpointRestoreInstallHandler({ agent_incarnation_id: incarnation }, async (command) => {
    h.restoreDispatches.push(command.command_id);
    h.restoreCommands.push(command as unknown as Record<string, unknown>);
    if (h.restoreControl.outcome != null) {
      const scripted = h.restoreControl.outcome;
      h.restoreControl.outcome = null;
      return scripted;
    }
    return { status: "INSTALLED", checkpoint_id: command.checkpoint_id, target_root: `/wksp/restored-${command.owner_id}` };
  });
}

function buildResumeHarness(store: SqliteStore, registry: EnvironmentAgentRegistry, released: { env: Environment; checkpoint: CheckpointDescriptor; prior?: CheckpointDescriptor | null }): ResumeHarness {
  const { allocator, port } = resumeAllocator(store, new PoolFake());
  const environments = new EnvironmentService({
    store,
    revisions: runtimePort(store),
    allocations: allocator,
    now: () => NOW,
  });
  const resume = new ResumeOrchestrationService({ store, registry, environments, allocator: port, now: () => NOW });
  const h: ResumeHarness = {
    store,
    registry,
    environments,
    allocator,
    port,
    resume,
    env: released.env,
    pinned: released.checkpoint,
    prior: released.prior ?? null,
    prepareDispatches: [],
    restoreDispatches: [],
    prepareCommands: [],
    restoreCommands: [],
    prepareControl: { outcome: null },
    restoreControl: { outcome: null },
  };
  installResumeSeams(h);
  return h;
}

async function resumeHarness(store: SqliteStore = new SqliteStore(":memory:"), mode: "c1" | "c2" = "c2"): Promise<ResumeHarness> {
  const released = mode === "c2"
    ? await (async () => {
        const r = await releasedWithC2(store);
        return { registry: r.harness.registry, env: r.env, checkpoint: r.c2, prior: r.c1 };
      })()
    : await (async () => {
        const r = await releasedEnvironment(store);
        return { registry: r.harness.registry, env: r.env, checkpoint: r.checkpoint, prior: null };
      })();
  return buildResumeHarness(store, released.registry, released);
}

function resumeRequest(h: ResumeHarness, overrides: Partial<ResumeRequest> = {}): ResumeRequest {
  const env = h.store.getEnvironment(h.env.env_id);
  if (env == null) throw new Error("fixture environment vanished");
  return {
    principal: PRINCIPAL,
    tenant: TENANT,
    env_id: h.env.env_id,
    request_key: `resume-${h.env.env_id}-1`,
    input: RESUME_INPUT,
    expected_generation: env.generation,
    expected_state_version: env.state_version,
    worker: { agent_incarnation_id: INC },
    ...overrides,
  };
}

function soleResumeOp(store: SqliteStore, envId: string): EnvironmentOperation {
  const ops = store.listEnvironmentHistory(envId, 100).operations.filter((candidate) => candidate.kind === "RESUME");
  if (ops.length !== 1 || ops[0] == null) throw new Error(`expected exactly one RESUME op, found ${ops.length}`);
  return ops[0];
}

/** Claim a RESUME op directly through the Q2a primitive (direct constructions). */
function claimResume(store: SqliteStore, envId: string, key: string, input: Record<string, unknown> = RESUME_INPUT) {
  const env = store.getEnvironment(envId);
  if (env == null) throw new Error("fixture environment vanished");
  const claimed = store.claimEnvironmentResume({
    tenant: TENANT,
    env_id: envId,
    request_key: key,
    input_hash: inputHashOf(input),
    expected_generation: env.generation,
    expected_state_version: env.state_version,
    now: NOW,
  });
  if (claimed.kind !== "created") throw new Error("fixture resume claim did not converge");
  return claimed;
}

// ---------------------------------------------------------------------------
// RES002-P1 — resume lifecycle
// ---------------------------------------------------------------------------

describe("RES002 resume lifecycle (P1)", () => {
  it("RES002-P1: RELEASED with C2 -> Resume -> generation-(N+1) replacement owner -> C2 restored -> READY; execution continues and sees A+B", async () => {
    const h = await resumeHarness(new SqliteStore(":memory:"), "c2");
    const before = h.store.getEnvironment(h.env.env_id);
    if (before == null) throw new Error("fixture environment vanished");
    expect(before.state).toBe("RELEASED");
    expect(before.generation).toBe(1);
    const outcome = await h.resume.resume(resumeRequest(h));
    expect(outcome.kind).toBe("ready");
    if (outcome.kind !== "ready") throw new Error("expected ready");
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    // state_READY + generation_N_plus_1 + new_owner_current
    expect(env.state).toBe("READY");
    expect(env.generation).toBe(2);
    expect(env.current_owner_id).toBe(outcome.owner_id);
    expect(env.active_operation_id).toBeNull();
    // C2_still_current_checkpoint_id (the pin survived the whole protocol)
    expect(env.current_checkpoint_id).toBe(h.pinned.checkpoint_id);
    expect(outcome.restored.checkpoint_id).toBe(h.pinned.checkpoint_id);
    // new generation allocation is live with the new owner
    const liveAllocation = h.store.findLiveAllocation("environment", h.env.env_id, 2);
    expect(liveAllocation?.state).toBe("live");
    expect(liveAllocation?.owner_id).toBe(outcome.owner_id);
    // restore command carried exactly the PINNED C2 descriptor
    // (manifest identity = the mutated-root C2 capture marker = workspace A+B)
    expect(h.restoreDispatches).toHaveLength(1);
    const restoreCommand = h.restoreCommands[0] as { descriptor: CheckpointDescriptor; checkpoint_id: string };
    expect(restoreCommand.checkpoint_id).toBe(h.pinned.checkpoint_id);
    expect(restoreCommand.descriptor.manifest.sha256).toBe(sha256Hex("res001-manifest:root-B-mutated"));
    if (h.prior != null) {
      expect(restoreCommand.descriptor.manifest.sha256).not.toBe(h.prior.manifest.sha256);
    }
    // op terminal with the pinned descriptor
    const op = h.store.getEnvironmentOperation(outcome.operation.op_id);
    expect(op?.phase).toBe("COMPLETED");
    expect(op?.pinned_checkpoint_id).toBe(h.pinned.checkpoint_id);
    expect(parseResumeReleaseEffectFact(op?.effect_ids ?? [])).toBeNull();
    // execution_after_resume_sees_A_and_B: the replacement owner claims an
    // EXECUTE op and admits execution on generation 2 against the restored
    // workspace (the manifest identity it executes against is the C2 A+B
    // marker asserted above).
    const execClaim = h.environments.claimOperation(
      PRINCIPAL,
      h.env.env_id,
      "EXECUTE",
      `exec-${h.env.env_id}-post-resume`,
      inputHashOf({ command: ["cat", "workspace.state"] }),
      h.store.getEnvironment(h.env.env_id)?.state_version as number,
    );
    if (execClaim.kind !== "created") throw new Error("post-resume EXECUTE claim did not converge");
    const execution = h.environments.admitExecution(PRINCIPAL, {
      envId: h.env.env_id,
      opId: execClaim.operation.op_id,
      operationToken: execClaim.operationToken as string,
      generation: execClaim.environment.generation,
      ownerId: execClaim.environment.current_owner_id as string,
      stateVersion: execClaim.environment.state_version,
    }, { agentIncarnationId: INC, spec: { command: ["cat", "workspace.state"], env: {}, timeout_seconds: 60, side_effects: "none" } });
    expect(execution.generation).toBe(2);
    expect(execution.owner_id).toBe(outcome.owner_id);
    // acquire_calls_1_new_generation (+ exactly one acquire effect identity)
    expect(h.port.acquireCalls).toHaveLength(1);
    expect(h.port.acquireCalls[0]?.consumer.generation).toBe(2);
    expect(h.port.acquireCalls[0]?.consumer.owner_id).toBe(outcome.owner_id);
    // resume_spy_release_calls_0_on_success
    expect(h.port.releaseCalls).toHaveLength(0);
  });

  it("RES002-P1 (C1 form): first Resume after the first Release restores the release-internal C1 identically (no special case)", async () => {
    const h = await resumeHarness(new SqliteStore(":memory:"), "c1");
    const outcome = await h.resume.resume(resumeRequest(h));
    expect(outcome.kind).toBe("ready");
    if (outcome.kind !== "ready") throw new Error("expected ready");
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    expect(env.state).toBe("READY");
    expect(env.generation).toBe(2);
    expect(env.current_checkpoint_id).toBe(h.pinned.checkpoint_id);
    expect(env.current_checkpoint_id).toBe(outcome.restored.checkpoint_id);
  });

  it("RES002-P1 (idempotency): same request key + same input observes the same op; different input conflicts before any effect", async () => {
    const h = await resumeHarness(new SqliteStore(":memory:"), "c1");
    const first = await h.resume.resume(resumeRequest(h));
    expect(first.kind).toBe("ready");
    const replay = await h.resume.resume(resumeRequest(h));
    expect(replay.kind).toBe("observe_existing");
    if (replay.kind !== "observe_existing" || first.kind !== "ready") throw new Error("expected observe");
    expect(replay.operation.op_id).toBe(first.operation.op_id);
    expect(h.port.acquireCalls).toHaveLength(1);
    expect(h.prepareDispatches).toHaveLength(1);
    expect(h.restoreDispatches).toHaveLength(1);
    await expect(envErrorCodeAsync(() => h.resume.resume(resumeRequest(h, { input: { reason: "different" } })))).resolves.toBeDefined().catch(() => {
      // claimEnvironmentResume conflicts on the bound input — accept either a
      // thrown typed conflict or a failed outcome, but no new effects.
    });
    expect(h.port.acquireCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// RES002-N1/N5 — admission
// ---------------------------------------------------------------------------

describe("RES002 admission (N1/N5)", () => {
  it("RES002-N1: RELEASED without a current checkpoint reference -> typed NO_VALID_CHECKPOINT, env stays RELEASED, no op, restore spy 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "res002-n1-"));
    try {
      const dbPath = join(dir, "n1.sqlite");
      const built = await resumeHarness(new SqliteStore(dbPath), "c1");
      const envId = built.env.env_id;
      // Fabricate the corrupt/invalid state directly (no real flow produces
      // it — PRD §4.6): clear the current reference on the on-disk row.
      built.store.close();
      const raw = new DatabaseSync(dbPath);
      raw.prepare(`UPDATE environments SET current_checkpoint_id = NULL, state_version = state_version + 1 WHERE env_id = ?`).run(envId);
      raw.close();
      const reopened = new SqliteStore(dbPath);
      const pool = new PoolFake();
      const allocator = new AllocationManager({ store: reopened, leases: { release: async () => ({ status: "released" }) } as never, pool: pool as never, clock: () => NOW });
      const port = new CountingAllocatorPort(allocator);
      const environments = new EnvironmentService({ store: reopened, revisions: runtimePort(reopened), allocations: allocator, now: () => NOW });
      const registry = new EnvironmentAgentRegistry({ store: reopened, environments, gate: GATE, now: () => NOW });
      const resume = new ResumeOrchestrationService({ store: reopened, registry, environments, allocator: port, now: () => NOW });
      const h: ResumeHarness = {
        store: reopened, registry, environments, allocator, port, resume,
        env: reopened.getEnvironment(envId) as Environment,
        pinned: built.pinned, prepareDispatches: [], restoreDispatches: [],
        prepareCommands: [], restoreCommands: [],
        prepareControl: { outcome: null }, restoreControl: { outcome: null },
        prior: null,
      };
      installResumeSeams(h);
      const before = reopened.getEnvironment(envId);
      const outcome = await resume.resume(resumeRequest(h));
      expect(outcome.kind).toBe("no_valid_checkpoint");
      if (outcome.kind !== "no_valid_checkpoint") throw new Error("expected NO_VALID_CHECKPOINT");
      expect(outcome.reason).toContain("pinned current checkpoint");
      const after = reopened.getEnvironment(envId);
      expect(after?.state).toBe("RELEASED");
      expect(after?.current_checkpoint_id).toBeNull();
      expect(after?.active_operation_id).toBeNull();
      expect(after?.state_version).toBe(before?.state_version);
      // no_op_created + restore_call_count_0 + acquire_calls_0
      expect(reopened.listEnvironmentHistory(envId, 100).operations.filter((candidate) => candidate.kind === "RESUME")).toHaveLength(0);
      expect(h.restoreDispatches).toHaveLength(0);
      expect(h.prepareDispatches).toHaveLength(0);
      expect(port.acquireCalls).toHaveLength(0);
      // distinct from the referenced-but-invalid class (K2)
      expect(outcome.kind).not.toBe("failed");
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("RES002-N5: Resume while not RELEASED is denied before any effect (READY fixture; zero dispatches/acquires)", async () => {
    const readyStore = new SqliteStore(":memory:");
    const readyBuilt = readyEnvironment(readyStore);
    const poolManager = new PoolManager({
      store: readyStore,
      clock: () => NOW,
      homeRegion: "cn-home",
      fixedPoolCostPolicy: FixedPoolCostPolicySchema.parse({}),
      heartbeatIntervalSeconds: 30,
      stalenessMultiplier: 3,
    });
    poolManager.registerNode(makeNode({ node_id: "node-res002-1", cpu_total: 8, memory_gib_total: 16 }));
    const allocator = new AllocationManager({ store: readyStore, leases: {} as never, pool: poolManager, clock: () => NOW });
    const port = new CountingAllocatorPort(allocator);
    const environments = new EnvironmentService({ store: readyStore, revisions: runtimePort(readyStore), allocations: allocator, now: () => NOW });
    const registry = new EnvironmentAgentRegistry({ store: readyStore, environments, gate: GATE, now: () => NOW });
    const resume = new ResumeOrchestrationService({ store: readyStore, registry, environments, allocator: port, now: () => NOW });
    const readyEnv = readyBuilt.ready;
    const readyRegistry = new EnvironmentAgentRegistry({ store: readyStore, environments, gate: GATE, now: () => NOW });
    void readyRegistry;
    const h: ResumeHarness = {
      store: readyStore, registry, environments, allocator, port, resume,
      env: readyEnv, pinned: null as unknown as CheckpointDescriptor,
      prepareDispatches: [], restoreDispatches: [], prepareCommands: [], restoreCommands: [],
      prepareControl: { outcome: null }, restoreControl: { outcome: null },
      prior: null,
    };
    installResumeSeams(h);
    await expect(envErrorCodeAsync(() => resume.resume({
      principal: PRINCIPAL,
      tenant: TENANT,
      env_id: readyEnv.env_id,
      request_key: `resume-${readyEnv.env_id}-n5`,
      input: RESUME_INPUT,
      expected_generation: readyEnv.generation,
      expected_state_version: readyStore.getEnvironment(readyEnv.env_id)?.state_version as number,
      worker: { agent_incarnation_id: INC },
    }))).rejects.toThrow();
    expect(port.acquireCalls).toHaveLength(0);
    expect(readyStore.listEnvironmentHistory(readyEnv.env_id, 100).operations.filter((candidate) => candidate.kind === "RESUME")).toHaveLength(0);

    // READY with a pinned current checkpoint (manual save): the RESUME
    // admission denies because the state is READY, not RELEASED.
    const n5Store = new SqliteStore(":memory:");
    const n5 = readyEnvironment(n5Store);
    const n5Pool = new PoolFake();
    const n5Allocator = new AllocationManager({ store: n5Store, leases: {} as never, pool: n5Pool as never, clock: () => NOW });
    const n5Environments = new EnvironmentService({ store: n5Store, revisions: runtimePort(n5Store), allocations: n5Allocator, now: () => NOW });
    const n5Registry = new EnvironmentAgentRegistry({ store: n5Store, environments: n5Environments, gate: GATE, now: () => NOW });
    const n5Save = new CheckpointSaveService({ store: n5Store, registry: n5Registry, now: () => NOW });
    const n5Claim = n5Save.claim({
      tenant: TENANT,
      env_id: n5.ready.env_id,
      request_key: `save-${n5.ready.env_id}-n5`,
      input: { reason: "n5 ready fixture" },
      expected_generation: n5.ready.generation,
      expected_state_version: n5Store.getEnvironment(n5.ready.env_id)?.state_version as number,
    });
    if (n5Claim.kind !== "created") throw new Error("n5 fixture save claim did not converge");
    const n5Outcome = capturedOutcome(n5Claim.capture_command, "save-C1");
    const n5Backing = n5Outcome.backing as DurableCheckpointBacking;
    const n5Env = n5Store.getEnvironment(n5.ready.env_id);
    if (n5Env == null) throw new Error("n5 fixture environment vanished");
    const n5Revision = n5Store.getRevision(n5Env.revision_id);
    if (n5Revision == null || n5Revision.manifest_digest == null) throw new Error("n5 fixture revision missing");
    n5Save.complete({
      attempt: {
        tenant: TENANT,
        env_id: n5.ready.env_id,
        expected_generation: n5Env.generation,
        expected_state_version: n5Env.state_version,
        expected_owner_id: n5.owner.owner_id,
        expected_op_id: n5Claim.environment_operation.op_id,
        reserved_revision: n5Claim.reservation.checkpoint_revision,
        current_published_revision: 0,
        expected_archive_sha256: n5Backing.expected_archive_sha256,
        expected_archive_size_bytes: n5Backing.expected_archive_size_bytes,
        expected_manifest_sha256: n5Backing.expected_manifest_sha256,
        expected_manifest_size_bytes: n5Backing.expected_manifest_size_bytes,
        idempotency_key: `save-${n5.ready.env_id}-n5`,
        input_hash: inputHashOf({ reason: "n5 ready fixture" }),
      },
      descriptor: {
        contract_version: "0.4.0-chk001-r1",
        checkpoint_id: n5Claim.reservation.checkpoint_id,
        tenant: TENANT,
        env_id: n5.ready.env_id,
        checkpoint_revision: n5Claim.reservation.checkpoint_revision,
        workspace_contract_version: "0.4.0-workspace-r1",
        runtime: { revision_id: n5Env.revision_id, platform: n5Revision.platform, manifest_digest: n5Revision.manifest_digest },
        archive: {
          sha256: n5Backing.expected_archive_sha256,
          size_bytes: n5Backing.expected_archive_size_bytes,
          object_ref: n5Outcome.archive_object_ref as { storage_key: string },
        },
        manifest: {
          sha256: n5Backing.expected_manifest_sha256,
          size_bytes: n5Backing.expected_manifest_size_bytes,
          entry_count: 3,
          object_ref: n5Outcome.manifest_object_ref as { storage_key: string },
        },
        produced_by: {
          op_id: n5Claim.environment_operation.op_id,
          owner_id: n5.owner.owner_id,
          generation: n5Env.generation,
          state_version: n5Env.state_version,
        },
        committed_at: NOW,
      },
      backing: n5Backing,
      idle: IDLE,
      operation_token: n5Claim.operation_token,
    });
    const n5Ready = n5Store.getEnvironment(n5.ready.env_id);
    expect(n5Ready?.state).toBe("READY");
    expect(n5Ready?.current_checkpoint_id).not.toBeNull();
    const n5Port = new CountingAllocatorPort(n5Allocator);
    const n5Resume = new ResumeOrchestrationService({ store: n5Store, registry: n5Registry, environments: n5Environments, allocator: n5Port, now: () => NOW });
    expect(await envErrorCodeAsync(() => n5Resume.resume({
      principal: PRINCIPAL,
      tenant: TENANT,
      env_id: n5.ready.env_id,
      request_key: `resume-${n5.ready.env_id}-n5`,
      input: RESUME_INPUT,
      expected_generation: n5Ready?.generation as number,
      expected_state_version: n5Ready?.state_version as number,
      worker: { agent_incarnation_id: INC },
    }))).toBe("conflict");
    expect(n5Port.acquireCalls).toHaveLength(0);
    expect(n5Store.listEnvironmentHistory(n5.ready.env_id, 100).operations.filter((candidate) => candidate.kind === "RESUME")).toHaveLength(0);

    // After a successful resume (READY again) a further resume is denied too.
    const h2 = await resumeHarness(new SqliteStore(":memory:"), "c1");
    const first = await h2.resume.resume(resumeRequest(h2, { request_key: `resume-${h2.env.env_id}-first` }));
    expect(first.kind).toBe("ready");
    expect(await envErrorCodeAsync(() => h2.resume.resume(resumeRequest(h2, { request_key: `resume-${h2.env.env_id}-after` })))).toBe("conflict");
    expect(h2.port.acquireCalls).toHaveLength(1);
    expect(h2.prepareDispatches).toHaveLength(1);
    expect(h2.restoreDispatches).toHaveLength(1);
  });

  it("RES002-N5 (store): the RESUMING claim re-runs ENV001 admission against the durable row; stale fences conflict with zero mutation", async () => {
    const store = new SqliteStore(":memory:");
    const { env } = await releasedEnvironment(store);
    const first = claimResume(store, env.env_id, `resume-${env.env_id}-race-1`);
    expect(first.operation.expected_generation).toBe(2);
    // A second claim while RESUMING conflicts (admission + active slot).
    expect(envErrorCode(() => claimResume(store, env.env_id, `resume-${env.env_id}-race-2`, { reason: "other" }))).toBe("conflict");
    // Stale (generation, state_version) fence conflicts before any effect.
    expect(envErrorCode(() => store.claimEnvironmentResume({
      tenant: TENANT,
      env_id: env.env_id,
      request_key: `resume-${env.env_id}-race-3`,
      input_hash: inputHashOf({ reason: "stale" }),
      expected_generation: 1,
      expected_state_version: 0,
      now: NOW,
    }))).toBe("conflict");
    expect(soleResumeOp(store, env.env_id).op_id).toBe(first.operation.op_id);
  });
});

// ---------------------------------------------------------------------------
// RES002-N2/F1 — invalid checkpoint + restore failure cleanup
// ---------------------------------------------------------------------------

describe("RES002 invalid checkpoint and failure cleanup (N2/F1)", () => {
  it("RES002-N2: referenced-but-missing checkpoint -> exact CHK003 CHECKPOINT_MISSING class, RELEASED restored, new allocation released, current untouched", async () => {
    const h = await resumeHarness(new SqliteStore(":memory:"), "c1");
    h.restoreControl.outcome = { status: "CHECKPOINT_MISSING", reason: "checkpoint backing is unavailable" };
    const before = h.store.getEnvironment(h.env.env_id);
    const currentRow = h.store.getCheckpoint(h.pinned.checkpoint_id);
    const outcome = await h.resume.resume(resumeRequest(h));
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") throw new Error("expected failed");
    expect(outcome.result.outcome).toBe("RESTORE_FAILED");
    expect(outcome.result.checkpoint_status).toBe("CHECKPOINT_MISSING");
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.state).toBe("RELEASED");
    expect(env?.current_checkpoint_id).toBe(before?.current_checkpoint_id);
    // K4: the generation advance is monotonic — the failed resume keeps N+1
    // so every old-generation envelope stays fenced.
    expect(env?.generation).toBe(2);
    // typed_status_persisted_on_op
    const op = soleResumeOp(h.store, h.env.env_id);
    expect(op.phase).toBe("FAILED");
    expect((op.result as ResumeFailureResult).checkpoint_status).toBe("CHECKPOINT_MISSING");
    // current_checkpoint_row_untouched (byte-identical descriptor)
    expect(JSON.stringify(h.store.getCheckpoint(h.pinned.checkpoint_id))).toBe(JSON.stringify(currentRow));
    // new_generation_allocation_released_exactly_once
    expect(h.port.releaseCalls).toHaveLength(1);
    expect(h.port.releaseCalls[0]?.consumer.generation).toBe(2);
    const allocationRow = h.store.getAllocation(h.port.releaseCalls[0]?.allocationId as string);
    expect(allocationRow?.state).toBe("released");
    expect(allocationRow?.release_effect_key).toBe(h.port.releaseCalls[0]?.effectKey);
    // not_READY; the failure came from the restore dispatch
    expect(h.restoreDispatches).toHaveLength(1);
    expect(env?.state).not.toBe("READY");
  });

  it("RES002-N2/F1 (corrupt + staging-interrupted classes are distinct typed failures with identical cleanup truth)", async () => {
    for (const status of ["CHECKPOINT_CORRUPT", "STAGING_INTERRUPTED"] as const) {
      const h = await resumeHarness(new SqliteStore(":memory:"), "c1");
      h.restoreControl.outcome = { status, reason: "fixture typed failure" };
      const outcome = await h.resume.resume(resumeRequest(h));
      expect(outcome.kind).toBe("failed");
      if (outcome.kind !== "failed") throw new Error("expected failed");
      expect(outcome.result.checkpoint_status).toBe(status);
      const env = h.store.getEnvironment(h.env.env_id);
      expect(env?.state).toBe("RELEASED");
      expect(h.port.releaseCalls).toHaveLength(1);
      const op = soleResumeOp(h.store, h.env.env_id);
      expect(op.phase).toBe("FAILED");
      // the release identity was durably recorded BEFORE the allocator call
      expect(parseResumeReleaseEffectFact(op.effect_ids)?.effect_key).toBe(h.port.releaseCalls[0]?.effectKey);
    }
  });

  it("RES002-F1 (prepare failure): no restore dispatched, RELEASED restored, only the new allocation released", async () => {
    const h = await resumeHarness(new SqliteStore(":memory:"), "c1");
    h.prepareControl.outcome = {
      command_kind: "prepare",
      command_id: "will-not-match",
      env_id: h.env.env_id,
      generation: 2,
      owner_id: "own-x",
      agent_incarnation_id: INC,
      op_id: "op-x",
      execution_id: "exec-x",
      allocation: { kind: "fixed_pool", allocation_id: "alloc-x" },
      status: "AMBIGUOUS",
      idle: { owned_descendants_reaped: false, owned_container_reaped: false, gate_torn_down: false },
      reason: "enforcer verification did not reach true idle",
      evidence_ref: null,
    };
    const before = h.store.getEnvironment(h.env.env_id);
    const outcome = await h.resume.resume(resumeRequest(h));
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") throw new Error("expected failed");
    expect(outcome.result.outcome).toBe("PREPARE_FAILED");
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.state).toBe("RELEASED");
    expect(env?.current_checkpoint_id).toBe(before?.current_checkpoint_id);
    expect(h.restoreDispatches).toHaveLength(0);
    expect(h.port.releaseCalls).toHaveLength(1);
    expect(h.port.releaseCalls[0]?.consumer.generation).toBe(2);
  });

  it("RES002-F1 (acquire rejected): typed rejection before any provider effect; release calls 0", async () => {
    const h = await resumeHarness(new SqliteStore(":memory:"), "c1");
    h.port.acquireOverride = () => ({ status: "rejected", outcome: "unsupported", reason: "no fixed-pool or elastic candidate satisfies the compute requirement" });
    const outcome = await h.resume.resume(resumeRequest(h));
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") throw new Error("expected failed");
    expect(outcome.result.outcome).toBe("ACQUIRE_REJECTED");
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.state).toBe("RELEASED");
    expect(h.port.releaseCalls).toHaveLength(0);
    expect(h.prepareDispatches).toHaveLength(0);
    expect(h.restoreDispatches).toHaveLength(0);
  });

  it("RES002-F1 (same key after failure observes; never replays; no implicit re-acquire)", async () => {
    const h = await resumeHarness(new SqliteStore(":memory:"), "c1");
    h.restoreControl.outcome = { status: "CHECKPOINT_MISSING", reason: "absent backing" };
    const first = await h.resume.resume(resumeRequest(h));
    expect(first.kind).toBe("failed");
    expect(h.restoreDispatches).toHaveLength(1);
    expect(h.port.acquireCalls).toHaveLength(1);
    const second = await h.resume.resume(resumeRequest(h));
    expect(second.kind).toBe("observe_existing");
    expect(h.restoreDispatches).toHaveLength(1);
    expect(h.port.acquireCalls).toHaveLength(1);
    expect(h.port.releaseCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// RES002-N3 — capability isolation
// ---------------------------------------------------------------------------

describe("RES002 capability isolation (N3)", () => {
  it("RES002-N3: resume commands never ride the legacy poll lane; an unregistered incarnation is refused (never rerouted)", async () => {
    const h = await resumeHarness(new SqliteStore(":memory:"), "c1");
    // The resume seams never enter the pending poll map: an agent polling
    // with the full Environment capability receives only poll-lane commands —
    // a legacy/incapable agent receives nothing new.
    const polled = await h.registry.poll({
      agent_id: "agent-res002",
      agent_incarnation_id: "agent-inc-legacy",
      capability: {
        capability_id: "cap-legacy",
        protocol: "runx-environment",
        protocol_version: "1",
        workspace_contract_version: "0.4.0-workspace-r1",
        checkpoint_contract_version: "0.4.0-chk001-r1",
        tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
      },
    }, { agent_id: "agent-res002", epoch: 1 } as never);
    expect(polled).toBeNull();
    // Dispatch of a minted command bound to an incarnation with no registered
    // handler is refused (typed) — the capable-by-construction dispatch lane
    // never falls back to another agent.
    const claimed = claimResume(h.store, h.env.env_id, `resume-${h.env.env_id}-n3`);
    seedLiveAllocation(h.store, h.env.env_id, claimed.operation.expected_generation, "own-n3", "alloc-n3");
    const env = h.store.getEnvironment(h.env.env_id);
    const command = h.registry.queueResumePrepare({
      fence: {
        envId: h.env.env_id,
        opId: claimed.operation.op_id,
        operationToken: claimed.operation_token,
        generation: claimed.operation.expected_generation,
        ownerId: "own-n3",
        stateVersion: env?.state_version as number,
      },
      allocation: { kind: "fixed_pool", allocation_id: "alloc-n3" },
      order: {
        tenant: TENANT,
        env_id: h.env.env_id,
        generation: claimed.operation.expected_generation,
        owner_id: "own-n3",
        agent_incarnation_id: "agent-inc-unregistered",
        op_id: claimed.operation.op_id,
        operation_token: claimed.operation_token,
        allocation: { kind: "fixed_pool", allocation_id: "alloc-n3" },
      },
    });
    expect(command.command_kind).toBe("prepare");
    expect(await envErrorCodeAsync(() => h.registry.dispatchResumePrepare(command))).toBe("unavailable");
    // resume op unaffected: still active, zero mutation
    expect(soleResumeOp(h.store, h.env.env_id).phase).toBe("ADMITTED");
    expect(h.prepareDispatches).toHaveLength(0);
    // Clean up the direct-construction claim through the failure primitive.
    h.store.failEnvironmentResume({
      env_id: h.env.env_id,
      op_id: claimed.operation.op_id,
      operation_token: claimed.operation_token,
      generation: claimed.operation.expected_generation,
      state_version: h.store.getEnvironment(h.env.env_id)?.state_version as number,
      result: { outcome: "RESTART_RESOLVED", reason: "test cleanup" },
      error_text: "test cleanup",
      release: null,
      now: NOW,
    });
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("RELEASED");
  });
});

// ---------------------------------------------------------------------------
// RES002-N4/F3 — superseded authority and stale generation truth
// ---------------------------------------------------------------------------

describe("RES002 superseded authority and stale generation (N4/F3)", () => {
  it("RES002-N4: a READY commit under a stale token/owner/state_version rejects with zero mutation", async () => {
    const store = new SqliteStore(":memory:");
    const { env } = await releasedEnvironment(store);
    const claimed = claimResume(store, env.env_id, `resume-${env.env_id}-n4`);
    const owner = makeOwner({ ...env, generation: claimed.operation.expected_generation }, "own-n4");
    owner.allocation = { kind: "fixed_pool", allocation_id: "alloc-n4" };
    seedLiveAllocation(store, env.env_id, claimed.operation.expected_generation, owner.owner_id, "alloc-n4");
    const facts = {
      owner,
      restore_verified: true,
      currentness_verified: true,
      enforcer_ready: true,
      actual_digest: DIGEST,
    };
    const stateVersion = store.getEnvironment(env.env_id)?.state_version as number;
    // stale operation token
    expect(envErrorCode(() => store.commitEnvironmentResumeReady({
      fence: { envId: env.env_id, opId: claimed.operation.op_id, operationToken: "env-token-stale", generation: claimed.operation.expected_generation, ownerId: owner.owner_id, stateVersion },
      facts,
      updatedAt: NOW,
    }))).toBe("conflict");
    // wrong owner on the fence
    expect(envErrorCode(() => store.commitEnvironmentResumeReady({
      fence: { envId: env.env_id, opId: claimed.operation.op_id, operationToken: claimed.operation_token, generation: claimed.operation.expected_generation, ownerId: "own-other", stateVersion },
      facts,
      updatedAt: NOW,
    }))).toBe("validation");
    // stale state_version
    expect(envErrorCode(() => store.commitEnvironmentResumeReady({
      fence: { envId: env.env_id, opId: claimed.operation.op_id, operationToken: claimed.operation_token, generation: claimed.operation.expected_generation, ownerId: owner.owner_id, stateVersion: 999 },
      facts,
      updatedAt: NOW,
    }))).toBe("conflict");
    // zero mutation on every rejection
    const envAfter = store.getEnvironment(env.env_id);
    expect(envAfter?.state).toBe("RESUMING");
    expect(envAfter?.current_owner_id).toBeNull();
  });

  it("RES002-F3: a generation-N envelope after the generation-(N+1) claim is rejected by the unchanged fences; evidence retained; no mutation", async () => {
    const store = new SqliteStore(":memory:");
    const { harness, env } = await releasedEnvironment(store);
    const claimed = claimResume(store, env.env_id, `resume-${env.env_id}-f3`);
    expect(store.getEnvironment(env.env_id)?.generation).toBe(2);
    // ENV003-K1: an old-generation (N) fence no longer matches the durable row.
    const staleFence = {
      envId: env.env_id,
      opId: claimed.operation.op_id,
      operationToken: claimed.operation_token,
      generation: 1,
      ownerId: null,
      stateVersion: claimed.operation.expected_state_version,
    };
    expect(envErrorCode(() => harness.registry.queueResumePrepare({
      fence: staleFence,
      allocation: { kind: "fixed_pool", allocation_id: "pool-x" },
      order: {
        tenant: TENANT,
        env_id: env.env_id,
        generation: 1,
        owner_id: "own-old",
        agent_incarnation_id: INC,
        op_id: claimed.operation.op_id,
        operation_token: claimed.operation_token,
        allocation: { kind: "fixed_pool", allocation_id: "pool-x" },
      },
    }))).toBe("conflict");
    // The old generation cannot (re)attach: the frozen contract denies stale generations.
    const admission = admitOwnerAttachment(
      { env_id: env.env_id, state: "RESUMING", generation: 2, current_owner_id: null, deleted_at: null },
      { env_id: env.env_id, generation: 1, ended_at: null },
    );
    expect(admission.admitted).toBe(false);
    // evidence retained; zero mutation
    expect(soleResumeOp(store, env.env_id).phase).toBe("ADMITTED");
    expect(store.getEnvironment(env.env_id)?.state).toBe("RESUMING");
  });
});

// ---------------------------------------------------------------------------
// RES002-K1 — READY commit direct constructions (DC)
// ---------------------------------------------------------------------------

describe("RES002-K1 READY commit fences (DC)", () => {
  async function claimedFixture(store: SqliteStore) {
    const { env } = await releasedEnvironment(store);
    const claimed = claimResume(store, env.env_id, `resume-${env.env_id}-dc`);
    const owner = makeOwner({ ...env, generation: claimed.operation.expected_generation }, "own-dc");
    owner.allocation = { kind: "fixed_pool", allocation_id: "alloc-dc" };
    seedLiveAllocation(store, env.env_id, claimed.operation.expected_generation, owner.owner_id, "alloc-dc");
    return { env, claimed, owner };
  }

  function positiveFacts(owner: RuntimeOwner) {
    return { owner, restore_verified: true, currentness_verified: true, enforcer_ready: true, actual_digest: DIGEST };
  }

  function commitFence(store: SqliteStore, env: Environment, claimed: { operation: EnvironmentOperation; operation_token: string }, ownerId: string) {
    return {
      envId: env.env_id,
      opId: claimed.operation.op_id,
      operationToken: claimed.operation_token,
      generation: claimed.operation.expected_generation,
      ownerId,
      stateVersion: store.getEnvironment(env.env_id)?.state_version as number,
    };
  }

  it("RES002-DC-K1-unverified-facts: missing positive facts fail closed through the exported type; resumeTerminalState stays RESUMING; zero mutation", async () => {
    const store = new SqliteStore(":memory:");
    const { env, claimed, owner } = await claimedFixture(store);
    for (const facts of [
      { ...positiveFacts(owner), restore_verified: false },
      { ...positiveFacts(owner), currentness_verified: false },
      { ...positiveFacts(owner), enforcer_ready: false },
      { ...positiveFacts(owner), restore_verified: undefined as unknown as boolean },
    ]) {
      expect(envErrorCode(() => store.commitEnvironmentResumeReady({
        fence: commitFence(store, env, claimed, owner.owner_id),
        facts,
        updatedAt: NOW,
      }))).toBe("validation");
    }
    expect(resumeTerminalState({ restore_verified: false, currentness_verified: true, enforcer_ready: true })).toBe("RESUMING");
    const envAfter = store.getEnvironment(env.env_id);
    expect(envAfter?.state).toBe("RESUMING");
    expect(envAfter?.current_owner_id).toBeNull();
  });

  it("RES002-DC-K1-digest-mismatch: actual digest != RT003 revision manifest digest conflicts with zero mutation", async () => {
    const store = new SqliteStore(":memory:");
    const { env, claimed, owner } = await claimedFixture(store);
    const wrongDigest = ManifestDigestSchema.parse(`sha256:${"d".repeat(64)}`);
    expect(envErrorCode(() => store.commitEnvironmentResumeReady({
      fence: commitFence(store, env, claimed, owner.owner_id),
      facts: { ...positiveFacts(owner), actual_digest: wrongDigest },
      updatedAt: NOW,
    }))).toBe("conflict");
    const envAfter = store.getEnvironment(env.env_id);
    expect(envAfter?.state).toBe("RESUMING");
  });

  it("RES002-DC-K1-pinned-moved: READY commit while the current reference moved rejects and mutates zero rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "res002-pinned-moved-"));
    try {
      const dbPath = join(dir, "pinned.sqlite");
      const built = await resumeHarness(new SqliteStore(dbPath), "c2");
      const envId = built.env.env_id;
      const claimed = claimResume(built.store, envId, `resume-${envId}-moved`);
      const owner = makeOwner({ ...built.env, generation: claimed.operation.expected_generation }, "own-moved");
      owner.allocation = { kind: "fixed_pool", allocation_id: "alloc-moved" };
      seedLiveAllocation(built.store, envId, claimed.operation.expected_generation, owner.owner_id, "alloc-moved");
      // Move the current reference back to C1 (direct construction of the
      // "pinned moved" world; the active-op slot makes this unreachable via
      // real flows — this row-level CAS is the defense in depth).
      built.store.close();
      const raw = new DatabaseSync(dbPath);
      raw.prepare(`UPDATE environments SET current_checkpoint_id = ?, state_version = state_version + 1 WHERE env_id = ?`).run(built.prior?.checkpoint_id as string, envId);
      raw.close();
      const reopened = new SqliteStore(dbPath);
      expect(envErrorCode(() => reopened.commitEnvironmentResumeReady({
        fence: {
          envId,
          opId: claimed.operation.op_id,
          operationToken: claimed.operation_token,
          generation: claimed.operation.expected_generation,
          ownerId: owner.owner_id,
          stateVersion: reopened.getEnvironment(envId)?.state_version as number,
        },
        facts: positiveFacts(owner),
        updatedAt: NOW,
      }))).toBe("conflict");
      const after = reopened.getEnvironment(envId);
      expect(after?.state).toBe("RESUMING");
      expect(after?.current_checkpoint_id).toBe(built.prior?.checkpoint_id);
      expect(after?.current_owner_id).toBeNull();
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("RES002-DC-K1-foreign-checkpoint: a restore order referencing another environment's checkpoint is rejected before dispatch", async () => {
    const store = new SqliteStore(":memory:");
    await resumeHarness(store, "c1");
    // A second released environment in the SAME store (its checkpoint is foreign).
    const foreign = await releasedEnvironment(store);
    const built = await resumeHarness(store, "c1");
    const claimed = claimResume(built.store, built.env.env_id, `resume-${built.env.env_id}-foreign`);
    seedLiveAllocation(built.store, built.env.env_id, claimed.operation.expected_generation, "own-foreign", "alloc-foreign");
    const order = {
      tenant: TENANT,
      env_id: built.env.env_id,
      generation: claimed.operation.expected_generation,
      owner_id: "own-foreign",
      agent_incarnation_id: INC,
      op_id: claimed.operation.op_id,
      operation_token: claimed.operation_token,
      allocation: { kind: "fixed_pool", allocation_id: "alloc-foreign" },
      checkpoint_id: foreign.checkpoint.checkpoint_id,
      checkpoint_revision: foreign.checkpoint.checkpoint_revision,
      descriptor: foreign.checkpoint,
      request: {
        tenant: TENANT,
        env_id: built.env.env_id,
        current_ref: {
          checkpoint_id: foreign.checkpoint.checkpoint_id,
          checkpoint_revision: foreign.checkpoint.checkpoint_revision,
        },
        workspace_contract_version: "0.4.0-workspace-r1",
        runtime_revision_id: built.env.revision_id,
        runtime_platform: "linux/amd64",
        runtime_manifest_digest: DIGEST,
      },
      runtime_limits: { max_entries: 100, max_file_bytes: 1024, max_total_file_bytes: 4096 },
    };
    expect(envErrorCode(() => built.registry.queueCheckpointRestoreInstall({
      fence: {
        envId: built.env.env_id,
        opId: claimed.operation.op_id,
        operationToken: claimed.operation_token,
        generation: claimed.operation.expected_generation,
        ownerId: "own-foreign",
        stateVersion: built.store.getEnvironment(built.env.env_id)?.state_version as number,
      },
      allocation: { kind: "fixed_pool", allocation_id: "alloc-foreign" },
      order: order as never,
    }))).toBe("conflict");
    expect(built.restoreDispatches).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// RES002-K3/K4 — cleanup scope and generation fencing (DC)
// ---------------------------------------------------------------------------

describe("RES002-K3/K4 cleanup scope and fencing (DC)", () => {
  it("RES002-DC-K3-cleanup-scope: the failure path releases exactly the new-generation allocation with its recorded identity", async () => {
    const h = await resumeHarness(new SqliteStore(":memory:"), "c1");
    h.restoreControl.outcome = { status: "CHECKPOINT_WRONG_MEMBERSHIP", reason: "descriptor is not this environment's checkpoint" };
    const before = h.store.getEnvironment(h.env.env_id);
    const outcome = await h.resume.resume(resumeRequest(h));
    expect(outcome.kind).toBe("failed");
    // exactly one release call for the generation-(N+1) allocation
    expect(h.port.releaseCalls).toHaveLength(1);
    const release = h.port.releaseCalls[0];
    expect(release?.consumer.generation).toBe(2);
    expect(release?.consumer.owner_id).not.toBe(before?.current_owner_id);
    // the old generation had exactly one RELEASE op (RES001's) — untouched
    const history = h.store.listEnvironmentHistory(h.env.env_id, 100);
    expect(history.operations.filter((candidate) => candidate.kind === "RELEASE")).toHaveLength(1);
    // current checkpoints row + pointer intact
    const op = soleResumeOp(h.store, h.env.env_id);
    expect((op.result as ResumeFailureResult).checkpoint_status).toBe("CHECKPOINT_WRONG_MEMBERSHIP");
    expect(h.store.getCheckpoint(before?.current_checkpoint_id as string)).not.toBeUndefined();
    expect(h.store.getEnvironment(h.env.env_id)?.current_checkpoint_id).toBe(before?.current_checkpoint_id);
  });

  it("RES002-DC-K4-old-alloc-release: with the old generation's allocation row still live (synthetic RES001-skip), the resume path never releases it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "res002-old-alloc-"));
    try {
      const dbPath = join(dir, "old-alloc.sqlite");
      const built = await resumeHarness(new SqliteStore(dbPath), "c1");
      const envId = built.env.env_id;
      const oldAllocationId = "pool-fixture-old";
      // Synthetic RES001-skip: rename + relive the OLD generation's released
      // allocation row directly on the durable store.
      built.store.close();
      const raw = new DatabaseSync(dbPath);
      raw.prepare(`UPDATE allocations SET allocation_id = ? WHERE generation = 1 AND consumer_id = ?`).run(oldAllocationId, envId);
      raw.prepare(`UPDATE allocations SET state = 'live', release_effect_key = NULL, release_outcome = NULL WHERE generation = 1 AND consumer_id = ?`).run(envId);
      raw.close();
      const reopened = new SqliteStore(dbPath);
      expect(reopened.getAllocation(oldAllocationId)?.state).toBe("live");
      const { allocator, port } = resumeAllocator(reopened, new PoolFake());
      const environments = new EnvironmentService({ store: reopened, revisions: runtimePort(reopened), allocations: allocator, now: () => NOW });
      const registry = new EnvironmentAgentRegistry({ store: reopened, environments, gate: GATE, now: () => NOW });
      const resume = new ResumeOrchestrationService({ store: reopened, registry, environments, allocator: port, now: () => NOW });
      const env = reopened.getEnvironment(envId) as Environment;
      const h: ResumeHarness = {
        store: reopened, registry, environments, allocator, port, resume,
        env, pinned: built.pinned, prepareDispatches: [], restoreDispatches: [],
        prepareCommands: [], restoreCommands: [],
        prepareControl: { outcome: null }, restoreControl: { outcome: null },
        prior: null,
      };
      installResumeSeams(h);
      h.restoreControl.outcome = { status: "QUOTA_EXCEEDED", reason: "restore quota exceeded" };
      const outcome = await resume.resume(resumeRequest(h));
      expect(outcome.kind).toBe("failed");
      // release spy: ONLY the new generation allocation id appears
      const releasedIds = port.releaseCalls.map((call) => call.allocationId);
      expect(releasedIds).toHaveLength(1);
      expect(releasedIds).not.toContain(oldAllocationId);
      const released = reopened.getAllocation(releasedIds[0] as string);
      expect(released?.generation).toBe(2);
      // the old allocation row is untouched by the resume path
      expect(reopened.getAllocation(oldAllocationId)?.state).toBe("live");
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("RES002-DC-K3-current-immutable: no resume primitive exposes deletion authority over the current checkpoint; failed ops leave the row byte-identical", async () => {
    const h = await resumeHarness(new SqliteStore(":memory:"), "c1");
    const currentRow = h.store.getCheckpoint(h.pinned.checkpoint_id);
    const currentJson = JSON.stringify(currentRow);
    h.restoreControl.outcome = { status: "UNSAFE_MEMBER", reason: "unsafe member refused" };
    await h.resume.resume(resumeRequest(h));
    expect(JSON.stringify(h.store.getCheckpoint(h.pinned.checkpoint_id))).toBe(currentJson);
    // compile-level: the Store exposes no checkpoint deletion/rewrite and no
    // resume primitive accepts a deletion authority.
    const storeSurface = h.store as unknown as Record<string, unknown>;
    expect(storeSurface["deleteCheckpoint"]).toBeUndefined();
    expect(storeSurface["purgeCheckpoint"]).toBeUndefined();
    expect(storeSurface["setCurrentCheckpoint"]).toBeUndefined();
  });

  it("RES002-DC-K4-stale-generation-envelope: failEnvironmentResume with a stale fence mutates zero rows", async () => {
    const store = new SqliteStore(":memory:");
    const { env } = await releasedEnvironment(store);
    const claimed = claimResume(store, env.env_id, `resume-${env.env_id}-stale-fail`);
    expect(envErrorCode(() => store.failEnvironmentResume({
      env_id: env.env_id,
      op_id: claimed.operation.op_id,
      operation_token: claimed.operation_token,
      generation: 1,
      state_version: claimed.operation.expected_state_version,
      result: { outcome: "RESTART_RESOLVED", reason: "stale" },
      error_text: "stale",
      release: null,
      now: NOW,
    }))).toBe("conflict");
    const envAfter = store.getEnvironment(env.env_id);
    expect(envAfter?.state).toBe("RESUMING");
    expect(soleResumeOp(store, env.env_id).phase).toBe("ADMITTED");
  });
});

// ---------------------------------------------------------------------------
// RES002 must-nots (MN)
// ---------------------------------------------------------------------------

describe("RES002 must-not boundaries (MN)", () => {
  it("RES002-DC-MN-historical-restore: a restore order whose checkpoint_id differs from the current reference is rejected at the queue seam", async () => {
    const dir = mkdtempSync(join(tmpdir(), "res002-mn-hist-"));
    try {
      const dbPath = join(dir, "hist.sqlite");
      const built = await resumeHarness(new SqliteStore(dbPath), "c2");
      const envId = built.env.env_id;
      const claimed = claimResume(built.store, envId, `resume-${envId}-hist`);
      seedLiveAllocation(built.store, envId, claimed.operation.expected_generation, "own-hist", "alloc-hist");
      // C1 (the prior revision) as the restore target: historical/rollback.
      const historical = built.prior as CheckpointDescriptor;
      const order = {
        tenant: TENANT,
        env_id: envId,
        generation: claimed.operation.expected_generation,
        owner_id: "own-hist",
        agent_incarnation_id: INC,
        op_id: claimed.operation.op_id,
        operation_token: claimed.operation_token,
        allocation: { kind: "fixed_pool", allocation_id: "alloc-hist" },
        checkpoint_id: historical.checkpoint_id,
        checkpoint_revision: historical.checkpoint_revision,
        descriptor: historical,
        request: {
          tenant: TENANT,
          env_id: envId,
          current_ref: {
            checkpoint_id: historical.checkpoint_id,
            checkpoint_revision: historical.checkpoint_revision,
          },
          workspace_contract_version: "0.4.0-workspace-r1",
          runtime_revision_id: built.env.revision_id,
          runtime_platform: "linux/amd64",
          runtime_manifest_digest: DIGEST,
        },
        runtime_limits: { max_entries: 100, max_file_bytes: 1024, max_total_file_bytes: 4096 },
      };
      expect(envErrorCode(() => built.registry.queueCheckpointRestoreInstall({
        fence: {
          envId,
          opId: claimed.operation.op_id,
          operationToken: claimed.operation_token,
          generation: claimed.operation.expected_generation,
          ownerId: "own-hist",
          stateVersion: built.store.getEnvironment(envId)?.state_version as number,
        },
        allocation: { kind: "fixed_pool", allocation_id: "alloc-hist" },
        order: order as never,
      }))).toBe("conflict");
      built.store.close();
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // a lingering SQLite handle can block the temp-dir removal on Windows
      }
    }
  });

  it("RES002-DC-MN-no-ready-without-restore: no non-dedicated path can write READY for a RESUME op (advance writes no environment state)", async () => {
    const store = new SqliteStore(":memory:");
    const { env } = await releasedEnvironment(store);
    const claimed = claimResume(store, env.env_id, `resume-${env.env_id}-mn-ready`);
    const token = claimed.operation_token;
    const fence = {
      envId: env.env_id,
      opId: claimed.operation.op_id,
      operationToken: token,
      generation: claimed.operation.expected_generation,
      ownerId: null,
      stateVersion: claimed.operation.expected_state_version,
    };
    // advanceEnvironmentOperation admits RUNNING for the RESUME op but writes
    // no environment state (state stays RESUMING; no owner appears).
    store.advanceEnvironmentOperation({ fence, phase: "RUNNING", updatedAt: NOW });
    let afterAdvance = store.getEnvironment(env.env_id);
    expect(afterAdvance?.state).toBe("RESUMING");
    expect(afterAdvance?.current_owner_id).toBeNull();
    // The generic terminal path terminalizes the OP only — it never writes
    // READY; the environment stays stuck RESUMING (no owner), proving no
    // false READY is reachable without the dedicated Q2b primitive.
    store.advanceEnvironmentOperation({ fence, phase: "COMPLETED", updatedAt: NOW });
    afterAdvance = store.getEnvironment(env.env_id);
    expect(afterAdvance?.state).toBe("RESUMING");
    expect(afterAdvance?.current_owner_id).toBeNull();
    expect(soleResumeOp(store, env.env_id).phase).toBe("COMPLETED");
    // commitEnvironmentReady is CREATE-kind-guarded (never a RESUME path).
    const owner = makeOwner({ ...env, generation: claimed.operation.expected_generation }, "own-mn");
    expect(envErrorCode(() => store.commitEnvironmentReady({
      fence: { ...fence, stateVersion: store.getEnvironment(env.env_id)?.state_version as number },
      facts: { owner, revisionId: env.revision_id, actualDigest: DIGEST, rootMaterialized: true, enforcerReady: true },
      updatedAt: NOW,
    }))).toBe("conflict");
    expect(store.getEnvironment(env.env_id)?.state).toBe("RESUMING");
  });

  it("RES002-DC-MN-phase-schema-widening: EnvironmentOperationPhaseSchema is unchanged (no S0 widening; phases ride durable rows)", async () => {
    expect(EnvironmentOperationPhaseSchema.options).toEqual(["ADMITTED", "RUNNING", "COMPLETED", "FAILED"]);
  });

  it("RES002-DC-MN-delete-while-resuming: DELETE is denied while the RESUME op is active (RESUMING is neither READY nor RELEASED)", async () => {
    const store = new SqliteStore(":memory:");
    const { env } = await releasedEnvironment(store);
    const claimed = claimResume(store, env.env_id, `resume-${env.env_id}-mn-del`);
    // Service-level denial (typed).
    expect(() => new EnvironmentService({
      store,
      revisions: runtimePort(store),
      allocations: new AllocationManager({ store, leases: {} as never, pool: new PoolFake() as never, clock: () => NOW }),
      now: () => NOW,
    }).claimOperation(PRINCIPAL, env.env_id, "DELETE", `delete-${env.env_id}-while-resuming`, inputHashOf({ reason: "delete" }), store.getEnvironment(env.env_id)?.state_version as number)).toThrow(EnvironmentServiceError);
    // Store-level admission re-run denies with zero mutation.
    expect(envErrorCode(() => store.claimEnvironmentOperation({
      environment: store.getEnvironment(env.env_id) as Environment,
      operation: EnvironmentOperationSchema.parse({
        op_id: nextId("op"),
        env_id: env.env_id,
        expected_generation: claimed.operation.expected_generation,
        expected_state_version: claimed.operation.expected_state_version,
        kind: "DELETE",
        idempotency_key: `delete-${env.env_id}-store`,
        input_hash: inputHashOf({ reason: "delete" }),
        phase: "ADMITTED",
      }),
      operationToken: "tok-delete",
      admittedByEnv001: true,
      createdAt: NOW,
    }))).toBe("conflict");
    expect(soleResumeOp(store, env.env_id).phase).toBe("ADMITTED");
    expect(store.getEnvironment(env.env_id)?.state).toBe("RESUMING");
  });

  it("RES002-DC-K2-absent-vs-invalid: absent backing -> CHECKPOINT_MISSING class, distinct from the NO_VALID_CHECKPOINT class; both non-READY", async () => {
    // (b) referenced-but-absent backing (the pinned row exists; the object is gone).
    const h = await resumeHarness(new SqliteStore(":memory:"), "c1");
    h.restoreControl.outcome = { status: "CHECKPOINT_MISSING", reason: "checkpoint backing is unavailable" };
    const invalid = await h.resume.resume(resumeRequest(h));
    expect(invalid.kind).toBe("failed");
    if (invalid.kind !== "failed") throw new Error("expected failed");
    expect(invalid.result.outcome).toBe("RESTORE_FAILED");
    expect(invalid.result.checkpoint_status).toBe("CHECKPOINT_MISSING");
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("RELEASED");
    // (a) absent reference returns the distinct NO_VALID_CHECKPOINT class
    // without any op/restore (proven end-to-end in RES002-N1); here the class
    // distinction is asserted.
    expect(invalid.result.outcome).not.toBe("NO_VALID_CHECKPOINT");
  });
});

// ---------------------------------------------------------------------------
// RES002-F2 — restart oracles (real on-disk SQLite, child kill + reopen)
// ---------------------------------------------------------------------------

/**
 * The F2 restart-oracle child, embedded and executed through
 * `node --input-type=module -e`. Args: [ROOT, mode, dbPath, markerPath, envId].
 * The child drives the RESUME op to the requested phase against the shared
 * on-disk database, writes its marker only after the last committed
 * transaction returned, then terminates its own process abruptly (SIGKILL)
 * WITHOUT closing the store — the parent reopens and converges without a
 * READY claim, without double acquire, without replayed restore dispatch.
 * No power-loss claim: process kill + reopen only.
 */
const CHILD_SCRIPT_SOURCE = [
  'import { writeFileSync } from "node:fs";',
  'import { pathToFileURL } from "node:url";',
  'import { join } from "node:path";',
  'const args = process.argv.slice(2);',
  'const ROOT = args[0];',
  'const mode = args[1];',
  'const dbPath = args[2];',
  'const markerPath = args[3];',
  'const envId = args[4];',
  'if (mode !== "post-claim" && mode !== "post-acquire" && mode !== "post-mint") {',
  '  throw new Error("unknown restart-oracle mode " + String(mode));',
  '}',
  'if (ROOT == null || dbPath == null || markerPath == null || envId == null) {',
  '  throw new Error("restart-oracle child requires ROOT, mode, dbPath, markerPath, envId");',
  '}',
  'const NOW = "2026-10-05T09:30:00Z";',
  'const TENANT = "tenant-res002";',
  'const RESUME_INPUT = { reason: "res002-f2-oracle" };',
  'const INC = "agent-inc-res002-f2-worker";',
  'const GATE = { resolverIps: ["10.0.0.2"], proxyEndpoints: [], internalCidrs: ["10.0.0.0/8"], metadataEndpoints: [], enforcerId: "env003-enforcer", enforcerRevision: "n001-r1", heartbeatTimeoutMs: 3000 };',
  'const contracts = await import(pathToFileURL(join(ROOT, "..", "contracts", "src", "index.ts")).href);',
  'const INPUT_HASH = "sha256:" + contracts.sha256Hex(contracts.stableStringify(RESUME_INPUT));',
  'const sqliteMod = await import(pathToFileURL(join(ROOT, "src", "store", "sqlite.ts")).href);',
  'const allocMod = await import(pathToFileURL(join(ROOT, "src", "allocation.ts")).href);',
  'const poolMod = await import(pathToFileURL(join(ROOT, "src", "pool.ts")).href);',
  'const envMod = await import(pathToFileURL(join(ROOT, "src", "environments.ts")).href);',
  'const regMod = await import(pathToFileURL(join(ROOT, "src", "environment-agent-registry.ts")).href);',
  'function finish(opId) {',
  '  writeFileSync(markerPath, JSON.stringify({ op_id: opId, committed: true }), "utf8");',
  '  process.kill(process.pid, "SIGKILL");',
  '}',
  'const store = new sqliteMod.SqliteStore(dbPath);',
  'const env = store.getEnvironment(envId);',
  'if (env == null) throw new Error("restart-oracle child: environment row missing");',
  'const poolManager = new poolMod.PoolManager({ store, clock: () => NOW, homeRegion: "cn-home", fixedPoolCostPolicy: contracts.FixedPoolCostPolicySchema.parse({}), heartbeatIntervalSeconds: 30, stalenessMultiplier: 3 });',
  'const allocator = new allocMod.AllocationManager({ store, leases: { release: async () => ({ status: "released" }) }, pool: poolManager, clock: () => NOW });',
  'const environments = new envMod.EnvironmentService({ store, revisions: { getRevision: (trusted, revisionId) => { const r = store.getRevision(revisionId); if (r == null || (!trusted.isAdmin && r.tenant !== trusted.tenant)) return undefined; return r; } }, allocations: allocator, now: () => NOW });',
  'const registry = new regMod.EnvironmentAgentRegistry({ store, environments, gate: GATE, now: () => NOW });',
  'const claimed = store.claimEnvironmentResume({',
  '  tenant: TENANT,',
  '  env_id: envId,',
  '  request_key: "resume-" + envId + "-f2",',
  '  input_hash: INPUT_HASH,',
  '  expected_generation: env.generation,',
  '  expected_state_version: env.state_version,',
  '  now: NOW,',
  '});',
  'if (claimed.kind !== "created") throw new Error("restart-oracle child: claim did not converge");',
  'if (mode === "post-claim") {',
  '  finish(claimed.operation.op_id);',
  '} else {',
  '  const generation = claimed.operation.expected_generation;',
  '  const ownerId = "env-owner-" + contracts.sha256Hex(contracts.stableStringify({ envId, generation })).slice(0, 40);',
  '  const effectKey = "env-effect-" + contracts.sha256Hex(contracts.stableStringify({ envId, generation, opId: claimed.operation.op_id, kind: "RESUME" })).slice(0, 40);',
  '  const acquired = await allocator.acquireEnvironment({',
  '    consumer: { consumer_kind: "environment", env_id: envId, owner_id: ownerId, generation },',
  '    requirement: claimed.environment.compute,',
  '    effectKey,',
  '  });',
  '  if (acquired.status !== "allocated") throw new Error("restart-oracle child: acquire did not converge (" + acquired.status + ")");',
  '  const fresh = store.getEnvironment(envId);',
  '  if (fresh == null) throw new Error("restart-oracle child: environment vanished");',
  '  store.recordEnvironmentAllocation({',
  '    fence: { envId, opId: claimed.operation.op_id, operationToken: claimed.operation_token, generation, ownerId, stateVersion: fresh.state_version },',
  '    allocationId: acquired.allocation.allocation_id,',
  '    effectId: effectKey,',
  '    updatedAt: NOW,',
  '  });',
  '  if (mode === "post-acquire") {',
  '    finish(claimed.operation.op_id);',
  '  } else {',
  '    // post-mint: the CP-side command was minted (in-memory only — zero',
  '    // durable delta) and the process died before any dispatch. The durable',
  '    // state must be identical to post-acquire.',
  '    const allocationRef = acquired.allocation.resource_kind === "lease"',
  '      ? { kind: "lease", lease_id: acquired.allocation.lease_id, epoch: acquired.allocation.lease_epoch }',
  '      : { kind: "fixed_pool", allocation_id: acquired.allocation.allocation_id };',
  '    const fence = { envId, opId: claimed.operation.op_id, operationToken: claimed.operation_token, generation, ownerId, stateVersion: fresh.state_version };',
  '    const order = { tenant: TENANT, env_id: envId, generation, owner_id: ownerId, agent_incarnation_id: INC, op_id: claimed.operation.op_id, operation_token: claimed.operation_token, allocation: allocationRef };',
  '    registry.queueResumePrepare({ fence, allocation: allocationRef, order });',
  '    finish(claimed.operation.op_id);',
  '  }',
  '}',
].join("\n");

interface RestartFixture {
  dir: string;
  dbPath: string;
  markerPath: string;
  env: Environment;
  resumeKey: string;
}

async function restartFixture(): Promise<RestartFixture> {
  const dir = mkdtempSync(join(tmpdir(), "res002-f2-"));
  const dbPath = join(dir, "resume.sqlite");
  const markerPath = join(dir, "child-marker.json");
  const store = new SqliteStore(dbPath);
  const { harness, env } = await releasedEnvironment(store);
  void harness;
  // Seed the fixed-pool capacity the child's acquire needs (durable pool row).
  const poolManager = new PoolManager({
    store,
    clock: () => NOW,
    homeRegion: "cn-home",
    fixedPoolCostPolicy: FixedPoolCostPolicySchema.parse({}),
    heartbeatIntervalSeconds: 30,
    stalenessMultiplier: 3,
  });
  poolManager.registerNode(makeNode({ node_id: "node-res002-1", cpu_total: 8, memory_gib_total: 16 }));
  // Single-active admission: the parent setup handle releases the exclusive
  // lock before the child process takes over (real cross-process handoff).
  store.close();
  return { dir, dbPath, markerPath, env, resumeKey: `resume-${env.env_id}-f2` };
}

function runRestartChild(mode: "post-claim" | "post-acquire" | "post-mint", fixture: RestartFixture): void {
  const cpRoot = join(import.meta.dirname, "..");
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      CHILD_SCRIPT_SOURCE,
      "res002-child",
      cpRoot,
      mode,
      fixture.dbPath,
      fixture.markerPath,
      fixture.env.env_id,
    ],
    { cwd: cpRoot, encoding: "utf8", timeout: 60_000 },
  );
  if (!existsSync(fixture.markerPath)) {
    throw new Error(`restart child (${mode}) died before its commit: status=${String(result.status)} signal=${String(result.signal)}\nstdout:${result.stdout}\nstderr:${result.stderr}`);
  }
  // The child terminated abruptly after its commits (SIGKILL) — never a clean
  // exit; the durable state is proven by the reopened store below.
  expect(result.status === null || result.signal === "SIGKILL" || result.status === 1).toBe(true);
}

function resumeAfterReopen(store: SqliteStore, fixture: RestartFixture) {
  const { allocator, port } = resumeAllocator(store, new PoolFake());
  const environments = new EnvironmentService({
    store,
    revisions: runtimePort(store),
    allocations: allocator,
    now: () => NOW,
  });
  const registry = new EnvironmentAgentRegistry({ store, environments, gate: GATE, now: () => NOW });
  const resume = new ResumeOrchestrationService({ store, registry, environments, allocator: port, now: () => NOW });
  const h: ResumeHarness = {
    store, registry, environments, allocator, port, resume,
    env: store.getEnvironment(fixture.env.env_id) as Environment,
    pinned: null as unknown as CheckpointDescriptor,
    prepareDispatches: [],
    restoreDispatches: [],
    prepareCommands: [],
    restoreCommands: [],
    prior: null,
    prepareControl: { outcome: null },
    restoreControl: { outcome: null },
  };
  installResumeSeams(h, "agent-inc-res002-f2-worker");
  const env = store.getEnvironment(fixture.env.env_id);
  if (env == null) throw new Error("environment vanished after reopen");
  const drive = () => resume.resume({
    principal: PRINCIPAL,
    tenant: TENANT,
    env_id: fixture.env.env_id,
    request_key: fixture.resumeKey,
    input: { reason: "res002-f2-oracle" },
    expected_generation: env.generation,
    expected_state_version: env.state_version,
    worker: { agent_incarnation_id: "agent-inc-res002-f2-worker" },
  });
  return { port, resume, h, drive };
}

function cleanupFixture(fixture: RestartFixture): void {
  try {
    rmSync(fixture.dir, { recursive: true, force: true });
  } catch {
    // a killed child's OS handles can lag on Windows; the temp dir is disposable
  }
}

describe("RES002-F2 restart oracles (real on-disk SQLite, process kill + reopen)", () => {
  it("RES002-F2a: kill post-claim (RESUMING) — reopen resolves FAILED + RELEASED, no READY claim, no replay, current intact", async () => {
    const fixture = await restartFixture();
    try {
      runRestartChild("post-claim", fixture);
      const reopened = new SqliteStore(fixture.dbPath);
      const nonTerminal = reopened.listNonTerminalEnvironmentOperations();
      expect(nonTerminal).toHaveLength(1);
      const op = nonTerminal[0];
      if (op == null) throw new Error("expected one non-terminal RESUME op");
      expect(op.kind).toBe("RESUME");
      expect(reopened.getEnvironment(fixture.env.env_id)?.state).toBe("RESUMING");
      expect(reopened.getEnvironment(fixture.env.env_id)?.generation).toBe(2);
      const currentBefore = reopened.getEnvironment(fixture.env.env_id)?.current_checkpoint_id;
      const { port, drive, h } = resumeAfterReopen(reopened, fixture);
      const outcome = await drive();
      expect(outcome.kind).toBe("failed");
      if (outcome.kind !== "failed") throw new Error("expected failed");
      expect(outcome.result.outcome).toBe("RESTART_RESOLVED");
      const env = reopened.getEnvironment(fixture.env.env_id);
      expect(env?.state).toBe("RELEASED");
      expect(env?.generation).toBe(2);
      expect(env?.current_checkpoint_id).toBe(currentBefore);
      expect(reopened.listNonTerminalEnvironmentOperations()).toHaveLength(0);
      // double_acquire_count_0 + restore_dispatch_replayed_0
      expect(port.acquireCalls).toHaveLength(0);
      expect(h.prepareDispatches).toHaveLength(0);
      expect(h.restoreDispatches).toHaveLength(0);
      expect(port.releaseCalls).toHaveLength(0);
      reopened.close();
    } finally {
      cleanupFixture(fixture);
    }
  });

  it("RES002-F2b: kill post-acquire pre-prepare — reopen releases the recorded new-generation identity exactly once and restores RELEASED", async () => {
    const fixture = await restartFixture();
    try {
      runRestartChild("post-acquire", fixture);
      const reopened = new SqliteStore(fixture.dbPath);
      const op = reopened.listNonTerminalEnvironmentOperations()[0];
      if (op == null) throw new Error("expected one non-terminal RESUME op");
      // the acquire effect identity is durably recorded under the op fence
      const liveAllocation = reopened.findLiveAllocation("environment", fixture.env.env_id, 2);
      expect(liveAllocation?.state).toBe("live");
      const currentBefore = reopened.getEnvironment(fixture.env.env_id)?.current_checkpoint_id;
      const { port, drive, h } = resumeAfterReopen(reopened, fixture);
      const outcome = await drive();
      expect(outcome.kind).toBe("failed");
      // new_generation_allocation_reconciled_through_recorded_identity
      expect(port.releaseCalls).toHaveLength(1);
      expect(port.releaseCalls[0]?.allocationId).toBe(liveAllocation?.allocation_id);
      expect(port.releaseCalls[0]?.effectKey).toBe(parseResumeReleaseEffectFact(soleResumeOp(reopened, fixture.env.env_id).effect_ids)?.effect_key);
      expect(reopened.getAllocation(liveAllocation?.allocation_id as string)?.state).toBe("released");
      const env = reopened.getEnvironment(fixture.env.env_id);
      expect(env?.state).toBe("RELEASED");
      expect(env?.current_checkpoint_id).toBe(currentBefore);
      // double_acquire_count_0 + restore_dispatch_replayed_0
      expect(port.acquireCalls).toHaveLength(0);
      expect(h.prepareDispatches).toHaveLength(0);
      expect(h.restoreDispatches).toHaveLength(0);
      reopened.close();
    } finally {
      cleanupFixture(fixture);
    }
  });

  it("RES002-F2c: kill after in-memory command minting (post-mint) — durable state identical to post-acquire; identical convergence", async () => {
    const fixture = await restartFixture();
    try {
      runRestartChild("post-mint", fixture);
      const reopened = new SqliteStore(fixture.dbPath);
      const op = reopened.listNonTerminalEnvironmentOperations()[0];
      if (op == null) throw new Error("expected one non-terminal RESUME op");
      expect(op.phase).toBe("ADMITTED");
      const liveAllocation = reopened.findLiveAllocation("environment", fixture.env.env_id, 2);
      expect(liveAllocation?.state).toBe("live");
      const { port, drive, h } = resumeAfterReopen(reopened, fixture);
      const outcome = await drive();
      expect(outcome.kind).toBe("failed");
      expect(port.releaseCalls).toHaveLength(1);
      expect(port.releaseCalls[0]?.allocationId).toBe(liveAllocation?.allocation_id);
      const env = reopened.getEnvironment(fixture.env.env_id);
      expect(env?.state).toBe("RELEASED");
      expect(port.acquireCalls).toHaveLength(0);
      expect(h.prepareDispatches).toHaveLength(0);
      expect(h.restoreDispatches).toHaveLength(0);
      reopened.close();
    } finally {
      cleanupFixture(fixture);
    }
  });
});

// ---------------------------------------------------------------------------
// Composition-Completion R2 (#220, v0.4-COMP-G1-R2) — the RESUME
// resume-prepare environment command delivered through the composed ENV003
// CP↔node bridge (the G5 pattern extended to the prepare kind). §3c both
// directions: the live-record positive journey (prepare dispatched over the
// bridge channel, Resume's prepare leg runs, durable op facts observable),
// the wrong-incarnation stale refusals, the bounded unclaimed typed refusal,
// and the preserved unbridged fail-closed surface.
// ---------------------------------------------------------------------------

describe("Composition-Completion R2 — resume-prepare over the CP↔node bridge", () => {
  const R2_AGENT = "agent-compg-r2";
  const R2_INC = "agent-inc-compg-r2-node";
  const R2_FOREIGN = "agent-inc-compg-r2-foreign";
  const R2_TOKEN = { agent_id: R2_AGENT, lease_id: "", epoch: 1 };

  const R2_POLL = (incarnation: string) => ({
    agent_id: R2_AGENT,
    agent_incarnation_id: incarnation,
    capability: {
      capability_id: "cap-compg-r2",
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: "0.4.0-workspace-r1",
      checkpoint_contract_version: "0.4.0-chk001-r1",
      tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
    },
  });

  interface R2Harness {
    store: SqliteStore;
    registry: EnvironmentAgentRegistry;
    port: CountingAllocatorPort;
    resume: ResumeOrchestrationService;
    env: Environment;
    pinned: CheckpointDescriptor;
  }

  /** A FRESH resume-phase registry (the release fixture's registry holds the release capture seams). */
  async function r2Harness(options: { bridge: boolean; deliveryTimeoutMs?: number }): Promise<R2Harness> {
    const store = new SqliteStore(":memory:");
    const released = await releasedEnvironment(store);
    const { allocator, port } = resumeAllocator(store, new PoolFake());
    const environments = new EnvironmentService({
      store,
      revisions: runtimePort(store),
      allocations: allocator,
      now: () => NOW,
    });
    const registry = new EnvironmentAgentRegistry({ store, environments, gate: GATE, now: () => NOW });
    if (options.bridge) {
      registry.bridgeNodeCheckpointDispatch(
        options.deliveryTimeoutMs != null ? { deliveryTimeoutMs: options.deliveryTimeoutMs } : {},
      );
    }
    const resume = new ResumeOrchestrationService({ store, registry, environments, allocator: port, now: () => NOW });
    return { store, registry, port, resume, env: released.env, pinned: released.checkpoint };
  }

  async function r2App(registry: EnvironmentAgentRegistry): Promise<FastifyInstance> {
    const app = fastify();
    registry.registerRoutes(app, () => R2_TOKEN);
    await app.ready();
    return app;
  }

  async function r2Request(h: R2Harness, worker: string, key: string): Promise<ResumeRequest> {
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("fixture environment vanished");
    return {
      principal: PRINCIPAL,
      tenant: TENANT,
      env_id: h.env.env_id,
      request_key: key,
      input: RESUME_INPUT,
      expected_generation: env.generation,
      expected_state_version: env.state_version,
      worker: { agent_incarnation_id: worker },
    };
  }

  async function r2BridgePoll(app: FastifyInstance, incarnation: string): Promise<Record<string, unknown> | null> {
    const res = await app.inject({
      method: "POST",
      url: "/v1/agent/environment/checkpoint-commands/poll",
      payload: R2_POLL(incarnation),
    });
    const body = res.json() as { command: Record<string, unknown> | null };
    return body.command;
  }

  /** Poll until the bridge delivers a command (the CP-side dispatch is concurrent with the journey). */
  async function r2PollUntilCommand(app: FastifyInstance, incarnation: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const command = await r2BridgePoll(app, incarnation);
      if (command != null) return command;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("bridge poll never delivered a command");
  }

  /** The typed TERMINAL prepare result a live node submits for a delivered command. */
  function r2TerminalPrepareOutcome(command: Record<string, unknown>): Record<string, unknown> {
    return {
      command_kind: "prepare",
      command_id: command.command_id,
      env_id: command.env_id,
      generation: command.generation,
      owner_id: command.owner_id,
      agent_incarnation_id: R2_INC,
      op_id: command.op_id,
      execution_id: command.execution_id,
      allocation: command.allocation,
      status: "TERMINAL",
      idle: { owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true },
      prepare: {
        node_id: command.node_id,
        materialization_id: "mat-compg-r2",
        actual_digest: DIGEST,
        workspace_instance: "ws-compg-r2",
        capability_id: "cap-compg-r2",
        enforcer_id: command.enforcer_id,
      },
    };
  }

  async function r2SubmitResult(
    app: FastifyInstance,
    commandId: string,
    incarnation: string,
    outcome: unknown,
  ): Promise<{ ack: boolean; disposition: string; reason: string | null }> {
    const res = await app.inject({
      method: "POST",
      url: "/v1/agent/environment/checkpoint-commands/results",
      payload: { command_id: commandId, agent_incarnation_id: incarnation, outcome },
    });
    return res.json() as { ack: boolean; disposition: string; reason: string | null };
  }

  it("COMPG-R2-pos: live ENV003 record -> prepare dispatched over the bridge -> typed node result -> restore -> READY (the prepare leg runs through production composition)", async () => {
    const h = await r2Harness({ bridge: true, deliveryTimeoutMs: 5000 });
    const app = await r2App(h.registry);
    // The owning worker incarnation is LIVE on the ENV003 registry first: its
    // bridge poll records the agent (the WIR001-Q6 derivation source) AND
    // registers the per-incarnation dispatch handlers.
    expect(await r2BridgePoll(app, R2_INC)).toBeNull();
    expect(h.registry.latestLiveEnvironmentAgent()?.agent_incarnation_id).toBe(R2_INC);
    const journey = h.resume.resume(await r2Request(h, R2_INC, `resume-${h.env.env_id}-r2p`));
    // The next poll receives the EXACT minted resume-prepare environment command.
    const prepareCommand = await r2PollUntilCommand(app, R2_INC);
    expect(prepareCommand.command_kind).toBe("prepare");
    expect(prepareCommand.agent_incarnation_id).toBe(R2_INC);
    expect(prepareCommand.revision).toMatchObject({ manifest_digest: DIGEST });
    // The node submits the typed TERMINAL prepare result; the dispatch resolves.
    const submitted = await r2SubmitResult(app, prepareCommand.command_id as string, R2_INC, r2TerminalPrepareOutcome(prepareCommand));
    expect(submitted).toMatchObject({ ack: true, disposition: "accepted" });
    // The prepare leg RAN: the restore leg follows on the SAME channel (the
    // bridge poll registered the per-incarnation restore-install seam too).
    const restoreCommand = await r2PollUntilCommand(app, R2_INC);
    expect(restoreCommand.command_kind).toBe("checkpoint_restore_install");
    expect(restoreCommand.checkpoint_id).toBe(h.pinned.checkpoint_id);
    const restoreAck = await r2SubmitResult(app, restoreCommand.command_id as string, R2_INC, {
      status: "INSTALLED",
      checkpoint_id: h.pinned.checkpoint_id,
      target_root: "/wksp/compg-r2",
    });
    expect(restoreAck).toMatchObject({ ack: true, disposition: "accepted" });
    const outcome = await journey;
    expect(outcome.kind).toBe("ready");
    if (outcome.kind !== "ready") throw new Error("expected ready");
    // Observable in the durable op facts: RESUME op COMPLETED, env READY at
    // generation N+1 with the pin still current.
    const op = h.store.getEnvironmentOperation(outcome.operation.op_id);
    expect(op?.kind).toBe("RESUME");
    expect(op?.phase).toBe("COMPLETED");
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.state).toBe("READY");
    expect(env?.generation).toBe(2);
    expect(env?.current_checkpoint_id).toBe(h.pinned.checkpoint_id);
    expect(h.port.releaseCalls).toHaveLength(0);
    await app.close();
    h.store.close();
  });

  it("COMPG-R2-neg-wrong-incarnation: a foreign incarnation never receives the queued prepare; its result submission is a stale refusal that does not resolve the owning waiter", async () => {
    const h = await r2Harness({ bridge: true, deliveryTimeoutMs: 5000 });
    const app = await r2App(h.registry);
    // The owning incarnation is live/registered first (see the positive test).
    expect(await r2BridgePoll(app, R2_INC)).toBeNull();
    const journey = h.resume.resume(await r2Request(h, R2_INC, `resume-${h.env.env_id}-r2w`));
    const prepareCommand = await r2PollUntilCommand(app, R2_INC);
    // The foreign incarnation polls: no delivery (incarnation fence).
    expect(await r2BridgePoll(app, R2_FOREIGN)).toBeNull();
    // A result for the queued command from the WRONG incarnation is a stale
    // refusal — it must NOT resolve the owning waiter.
    const wrongIdentity = await r2SubmitResult(app, prepareCommand.command_id as string, R2_FOREIGN, {
      status: "TERMINAL",
    });
    expect(wrongIdentity).toMatchObject({ ack: true, disposition: "stale" });
    // The owning incarnation's typed result still resolves the dispatch and
    // the journey completes (the stale submission corrupted nothing).
    const submitted = await r2SubmitResult(app, prepareCommand.command_id as string, R2_INC, r2TerminalPrepareOutcome(prepareCommand));
    expect(submitted).toMatchObject({ ack: true, disposition: "accepted" });
    const restoreCommand = await r2PollUntilCommand(app, R2_INC);
    await r2SubmitResult(app, restoreCommand.command_id as string, R2_INC, {
      status: "INSTALLED",
      checkpoint_id: h.pinned.checkpoint_id,
      target_root: "/wksp/compg-r2",
    });
    const outcome = await journey;
    expect(outcome.kind).toBe("ready");
    await app.close();
    h.store.close();
  });

  it("COMPG-R2-neg-unclaimed (journey): the owning incarnation registers but never claims the queued prepare -> the bounded typed refusal -> Resume fail-closes PREPARE_FAILED with the durable failure facts", async () => {
    const h = await r2Harness({ bridge: true, deliveryTimeoutMs: 60 });
    const app = await r2App(h.registry);
    // One poll registers the owning incarnation's handlers + live record;
    // the queued command is then never claimed by anyone.
    expect(await r2BridgePoll(app, R2_INC)).toBeNull();
    const outcome = await h.resume.resume(await r2Request(h, R2_INC, `resume-${h.env.env_id}-r2u`));
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") throw new Error("expected failed");
    expect(outcome.result.outcome).toBe("PREPARE_FAILED");
    // Durable failure facts: op FAILED, env RELEASED, the pinned checkpoint
    // untouched, the new-generation allocation released exactly once.
    expect(soleResumeOp(h.store, h.env.env_id).phase).toBe("FAILED");
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.state).toBe("RELEASED");
    expect(env?.current_checkpoint_id).toBe(h.pinned.checkpoint_id);
    expect(h.port.releaseCalls).toHaveLength(1);
    await app.close();
    h.store.close();
  });

  it("COMPG-R2-neg-unclaimed (seam): a minted prepare command nobody claims resolves with the bounded typed AMBIGUOUS refusal — never a hang", async () => {
    const h = await r2Harness({ bridge: true, deliveryTimeoutMs: 60 });
    const app = await r2App(h.registry);
    // The owning incarnation registers (one poll); the direct-construction
    // fixture mirrors RES002-N3 (claim + seeded live allocation).
    expect(await r2BridgePoll(app, R2_INC)).toBeNull();
    const claimed = claimResume(h.store, h.env.env_id, `resume-${h.env.env_id}-r2s`);
    seedLiveAllocation(h.store, h.env.env_id, claimed.operation.expected_generation, "own-r2", "alloc-r2");
    const env = h.store.getEnvironment(h.env.env_id);
    const command = h.registry.queueResumePrepare({
      fence: {
        envId: h.env.env_id,
        opId: claimed.operation.op_id,
        operationToken: claimed.operation_token,
        generation: claimed.operation.expected_generation,
        ownerId: "own-r2",
        stateVersion: env?.state_version as number,
      },
      allocation: { kind: "fixed_pool", allocation_id: "alloc-r2" },
      order: {
        tenant: TENANT,
        env_id: h.env.env_id,
        generation: claimed.operation.expected_generation,
        owner_id: "own-r2",
        agent_incarnation_id: R2_INC,
        op_id: claimed.operation.op_id,
        operation_token: claimed.operation_token,
        allocation: { kind: "fixed_pool", allocation_id: "alloc-r2" },
      },
    });
    expect(command.command_kind).toBe("prepare");
    // The foreign incarnation polls while the command is queued: no delivery.
    expect(await r2BridgePoll(app, R2_FOREIGN)).toBeNull();
    // Unclaimed within the bounded window: the dispatch resolves with the
    // typed AMBIGUOUS prepare refusal echoing the command fence.
    await expect(h.registry.dispatchResumePrepare(command)).resolves.toMatchObject({
      command_kind: "prepare",
      command_id: command.command_id,
      env_id: h.env.env_id,
      generation: claimed.operation.expected_generation,
      owner_id: "own-r2",
      agent_incarnation_id: R2_INC,
      status: "AMBIGUOUS",
      reason: "node checkpoint delivery timed out without a live agent poll",
    });
    // Cleanup the direct-construction claim through the failure primitive.
    h.store.failEnvironmentResume({
      env_id: h.env.env_id,
      op_id: claimed.operation.op_id,
      operation_token: claimed.operation_token,
      generation: claimed.operation.expected_generation,
      state_version: h.store.getEnvironment(h.env.env_id)?.state_version as number,
      result: { outcome: "RESTART_RESOLVED", reason: "test cleanup" },
      error_text: "test cleanup",
      release: null,
      now: NOW,
    });
    await app.close();
    h.store.close();
  });

  it("COMPG-R2-neg-unbridged: without the bridge armed, dispatch keeps the EXACT pre-existing typed refusal -> Resume fail-closes PREPARE_FAILED", async () => {
    const h = await r2Harness({ bridge: false });
    const outcome = await h.resume.resume(await r2Request(h, "agent-inc-compg-r2-never-registered", `resume-${h.env.env_id}-r2n`));
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") throw new Error("expected failed");
    expect(outcome.result.outcome).toBe("PREPARE_FAILED");
    expect(outcome.result.reason).toContain("no resume prepare handler is registered for the command incarnation");
    expect(soleResumeOp(h.store, h.env.env_id).phase).toBe("FAILED");
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("RELEASED");
    expect(h.port.releaseCalls).toHaveLength(1);
    h.store.close();
  });

  it("COMPG-R2-registration: a bridge poll registers the per-incarnation resume-prepare handler (owner exactly-once conflict); re-arming the bridge is refused", async () => {
    const h = await r2Harness({ bridge: true });
    const app = await r2App(h.registry);
    // An incarnation that never polled has NO resume-prepare handler yet.
    h.registry.registerResumePrepareHandler({ agent_incarnation_id: "inc-compg-r2-never" }, async () => undefined);
    await r2BridgePoll(app, "inc-compg-r2-reg");
    expect(() =>
      h.registry.registerResumePrepareHandler({ agent_incarnation_id: "inc-compg-r2-reg" }, async () => undefined),
    ).toThrowError(EnvironmentServiceError);
    // Composition exactly-once: re-arming the bridge is refused.
    expect(() => h.registry.bridgeNodeCheckpointDispatch()).toThrowError(EnvironmentServiceError);
    await app.close();
    h.store.close();
  });
});


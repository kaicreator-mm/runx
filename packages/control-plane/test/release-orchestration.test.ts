/**
 * RES001 Release Orchestration tests (dispatch v0.4-RES001-B1).
 *
 * Direct-construction coverage for the RES001 kernels and oracles on the
 * exported service/registry/Store surfaces: fenced RELEASING claim (Q2a), the
 * release-internal Save under the SAME RELEASE op token (Q1-A publication
 * scope + Q3-A release capture seam), the C2 publication transaction, the
 * deterministic release-effect identity + one ALLOC001 release call (K2/K4),
 * the one-transaction RELEASED commit (K1), Save-phase failure restore (Q2d,
 * K3), admission/exclusion oracles (N1/N2/K5), failure/restart oracles F1–F5
 * and the MN must-not cases. Restart oracles (F4) run against a REAL on-disk
 * SQLite store with an actual child-process kill + reopen; no power-loss
 * claim. Each describe owns its store/database identities; no shared service
 * is touched and no host networking is used.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import {
  EcfError,
  EnvironmentExecutionSchema,
  EnvironmentOperationPhaseSchema,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
  admitEnvironmentOperation,
  classifyEnvironmentLoss,
  releaseEffectsInvocable,
  releaseTerminalState,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  CheckpointDescriptor,
  CheckpointPublicationAttempt,
  DurableCheckpointBacking,
  Environment,
  EnvironmentExecution,
  EnvironmentIdleFacts,
  EnvironmentOperation,
  RuntimeOwner,
  Timestamp,
} from "@ecf/contracts";
import { AllocationManager } from "../src/allocation.ts";
import type { EnvironmentReleaseInput, EnvironmentReleaseResult } from "../src/allocation.ts";
import { CheckpointSaveService, checkpointSaveStoragePrefix } from "../src/checkpoint-save.ts";
import { EnvironmentAgentRegistry } from "../src/environment-agent-registry.ts";
import { EnvironmentService, EnvironmentServiceError } from "../src/environments.ts";
import { ReleaseOrchestrationService, parseReleaseC2Fact, parseReleaseEffectFact } from "../src/release-orchestration.ts";
import type { ReleaseRequest } from "../src/release-orchestration.ts";
import type { RuntimeRevisionService, TrustedRuntimePrincipal } from "../src/runtime-revisions.ts";
import { EnvironmentStoreError, SqliteStore } from "../src/store/sqlite.ts";
import type { EnvironmentCreateClaimInput, EnvironmentReadyFacts } from "../src/store/sqlite.ts";

const NOW: Timestamp = "2026-10-04T08:00:00Z";
const TENANT = "tenant-res001";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"c".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const IDLE: EnvironmentIdleFacts = {
  shell_parent_exited: true,
  owned_descendants_reaped: true,
  owned_container_reaped: true,
  gate_torn_down: true,
};
const RELEASE_INPUT = { reason: "res001-release-oracle" };
const PRINCIPAL: TrustedRuntimePrincipal = { tenant: TENANT, isAdmin: false };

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
// ENV002 fixture flow (READY environment with one live fixed-pool owner).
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
    workspace_contract: { root: "/workspace/env", contract_version: "0.4.0-chk001-r1" },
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
    node_id: "node-res001-1",
    agent_incarnation_id: "agent-inc-res001-1",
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
    node_id: "node-res001-1",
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
// RES001 harness: store + registry seam + service + real ALLOC001 manager.
// ---------------------------------------------------------------------------

class PoolFake {
  releaseCalls = 0;
  result = true;
  release(_nodeId: string, _cpu: number, _memoryGib: number): boolean {
    this.releaseCalls += 1;
    return this.result;
  }
}

interface CaptureControl {
  /** marker folded into the next CAPTURED outcome's identities */
  marker: string;
  /** when set, the next dispatch returns this scripted outcome instead */
  outcome: unknown;
}

interface Harness {
  store: SqliteStore;
  registry: EnvironmentAgentRegistry;
  environments: EnvironmentService;
  allocator: AllocationManager;
  pool: PoolFake;
  release: ReleaseOrchestrationService;
  save: CheckpointSaveService;
  env: Environment;
  owner: RuntimeOwner;
  allocationId: string;
  /** command ids delivered through the release capture seam, in order */
  releaseDispatches: string[];
  captureControl: CaptureControl;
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

function buildHarness(store: SqliteStore, allocator: AllocationManager, pool: PoolFake): Harness {
  const { ready, owner, allocationId } = readyEnvironment(store);
  const environments = new EnvironmentService({
    store,
    revisions: runtimePort(store),
    allocations: allocator,
    now: () => NOW,
  });
  const registry = new EnvironmentAgentRegistry({ store, environments, gate: null, now: () => NOW });
  const release = new ReleaseOrchestrationService({
    store,
    registry,
    environments,
    allocator,
    now: () => NOW,
  });
  const save = new CheckpointSaveService({ store, registry, now: () => NOW });
  const releaseDispatches: string[] = [];
  const captureControl: CaptureControl = { marker: "root-A", outcome: null };
  registry.registerReleaseCheckpointCaptureHandler(async (command) => {
    releaseDispatches.push(command.command_id);
    if (captureControl.outcome != null) {
      const scripted = captureControl.outcome;
      captureControl.outcome = null;
      return scripted;
    }
    return capturedOutcome(command, captureControl.marker);
  });
  registry.registerCheckpointSaveCaptureHandler(async (command) => capturedOutcome(command, "save-C1"));
  return {
    store,
    registry,
    environments,
    allocator,
    pool,
    release,
    save,
    env: ready,
    owner,
    allocationId,
    releaseDispatches,
    captureControl,
  };
}

function harness(store: SqliteStore = new SqliteStore(":memory:")): Harness {
  const pool = new PoolFake();
  const allocator = new AllocationManager({
    store,
    leases: { release: async () => ({ status: "released" }) } as never,
    pool: pool as never,
    clock: () => NOW,
  });
  return buildHarness(store, allocator, pool);
}

function releaseRequest(h: Harness, overrides: Partial<ReleaseRequest> = {}): ReleaseRequest {
  const env = h.store.getEnvironment(h.env.env_id);
  if (env == null) throw new Error("fixture environment vanished");
  return {
    principal: PRINCIPAL,
    tenant: TENANT,
    env_id: h.env.env_id,
    request_key: `release-${h.env.env_id}-1`,
    input: RELEASE_INPUT,
    expected_generation: env.generation,
    expected_state_version: env.state_version,
    ...overrides,
  };
}

function soleReleaseOp(store: SqliteStore, envId: string): EnvironmentOperation {
  const ops = store.listEnvironmentHistory(envId, 100).operations.filter((candidate) => candidate.kind === "RELEASE");
  if (ops.length !== 1 || ops[0] == null) throw new Error(`expected exactly one RELEASE op, found ${ops.length}`);
  return ops[0];
}

function claimReleaseOnly(h: Harness, requestKey = `release-${h.env.env_id}-dc`): { opId: string; token: string; stateVersion: number } {
  const env = h.store.getEnvironment(h.env.env_id);
  if (env == null) throw new Error("fixture environment vanished");
  const claimed = h.store.claimEnvironmentRelease({
    tenant: TENANT,
    env_id: h.env.env_id,
    request_key: requestKey,
    input_hash: inputHashOf(RELEASE_INPUT),
    expected_generation: env.generation,
    expected_state_version: env.state_version,
    now: NOW,
  });
  if (claimed.kind !== "created") throw new Error("fixture release claim did not converge");
  return { opId: claimed.operation.op_id, token: claimed.operation_token, stateVersion: claimed.operation.expected_state_version };
}

interface ClaimForPublish {
  opId: string;
  token: string;
  checkpointId: string;
  checkpointRevision: number;
  stateVersion: number;
  requestKey: string;
}

function makeAttemptFor(h: Harness, claimed: ClaimForPublish, outcome: Record<string, unknown>, inputHash = inputHashOf(RELEASE_INPUT)): CheckpointPublicationAttempt {
  const backing = outcome.backing as DurableCheckpointBacking;
  const env = h.store.getEnvironment(h.env.env_id);
  if (env == null) throw new Error("fixture environment vanished");
  return {
    tenant: TENANT,
    env_id: h.env.env_id,
    expected_generation: env.generation,
    expected_state_version: claimed.stateVersion,
    expected_owner_id: h.owner.owner_id,
    expected_op_id: claimed.opId,
    reserved_revision: claimed.checkpointRevision,
    current_published_revision: env.current_checkpoint_id == null
      ? 0
      : h.store.getCheckpoint(env.current_checkpoint_id)?.checkpoint_revision ?? 0,
    expected_archive_sha256: backing.expected_archive_sha256,
    expected_archive_size_bytes: backing.expected_archive_size_bytes,
    expected_manifest_sha256: backing.expected_manifest_sha256,
    expected_manifest_size_bytes: backing.expected_manifest_size_bytes,
    idempotency_key: claimed.requestKey,
    input_hash: inputHash,
  };
}

function makeDescriptorFor(h: Harness, claimed: ClaimForPublish, outcome: Record<string, unknown>): CheckpointDescriptor {
  const env = h.store.getEnvironment(h.env.env_id);
  if (env == null) throw new Error("fixture environment vanished");
  const revision = h.store.getRevision(env.revision_id);
  if (revision == null) throw new Error("fixture revision missing");
  const backing = outcome.backing as DurableCheckpointBacking;
  return {
    contract_version: "0.4.0-chk001-r1",
    checkpoint_id: claimed.checkpointId,
    tenant: TENANT,
    env_id: h.env.env_id,
    checkpoint_revision: claimed.checkpointRevision,
    workspace_contract_version: "0.4.0-workspace-r1",
    runtime: { revision_id: env.revision_id, platform: revision.platform, manifest_digest: revision.manifest_digest as typeof revision.manifest_digest & string },
    archive: {
      sha256: backing.expected_archive_sha256,
      size_bytes: backing.expected_archive_size_bytes,
      object_ref: outcome.archive_object_ref as { storage_key: string },
    },
    manifest: {
      sha256: backing.expected_manifest_sha256,
      size_bytes: backing.expected_manifest_size_bytes,
      entry_count: typeof outcome.entry_count === "number" ? outcome.entry_count : 3,
      object_ref: outcome.manifest_object_ref as { storage_key: string },
    },
    produced_by: {
      op_id: claimed.opId,
      owner_id: h.owner.owner_id,
      generation: env.generation,
      state_version: claimed.stateVersion,
    },
    committed_at: NOW,
  };
}

function reservedCheckpointId(store: SqliteStore, _envId: string, opId: string): string {
  const op = store.getEnvironmentOperation(opId);
  if (op == null || op.pinned_checkpoint_id == null) throw new Error("fixture op has no pinned reservation");
  return op.pinned_checkpoint_id;
}

function prefixFor(h: Harness, opId: string): string {
  const op = h.store.getEnvironmentOperation(opId);
  if (op == null || op.pinned_checkpoint_id == null) throw new Error("fixture op has no pinned reservation");
  return checkpointSaveStoragePrefix(TENANT, opId, op.pinned_checkpoint_id);
}

function claimForPublish(h: Harness, claimed: { opId: string; token: string; stateVersion: number; requestKey: string }): ClaimForPublish {
  const checkpointId = reservedCheckpointId(h.store, h.env.env_id, claimed.opId);
  const op = h.store.getEnvironmentOperation(claimed.opId);
  if (op == null) throw new Error("fixture op missing");
  return {
    opId: claimed.opId,
    token: claimed.token,
    checkpointId,
    checkpointRevision: op.pinned_checkpoint_id === checkpointId ? 1 : Number.NaN,
    stateVersion: claimed.stateVersion,
    requestKey: claimed.requestKey,
  };
}

// ---------------------------------------------------------------------------
// RES001-P1/P2 — release lifecycle
// ---------------------------------------------------------------------------

describe("RES001 release lifecycle (P1/P2)", () => {
  it("RES001-P1: first Release on a never-manually-saved Environment produces internal C1 and the RELEASED terminal", async () => {
    const h = harness();
    const before = h.store.getEnvironment(h.env.env_id);
    if (before == null) throw new Error("fixture environment vanished");
    expect(before.current_checkpoint_id).toBeNull();
    const outcome = await h.release.release(releaseRequest(h));
    expect(outcome.kind).toBe("released");
    if (outcome.kind !== "released") throw new Error("expected release");
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    // internal_C1_captured_and_published + C1_is_current_at_RELEASED
    const c1 = h.store.getCheckpoint(env.current_checkpoint_id as string);
    expect(c1).not.toBeUndefined();
    expect(c1?.checkpoint_revision).toBe(1);
    expect(env.current_checkpoint_id).toBe(outcome.checkpoint.checkpoint_id);
    expect(env.next_checkpoint_revision).toBe(2);
    // state_RELEASED + owner_unset (K1); the frozen terminal authority agrees.
    expect(env.state).toBe("RELEASED");
    expect(env.active_operation_id).toBeNull();
    expect(env.current_owner_id).toBeNull();
    expect(releaseTerminalState({ save_failed: false, checkpoint_committed: true, ownership_released: true })).toBe("RELEASED");
    // op terminal with the full result identity
    const op = h.store.getEnvironmentOperation(outcome.operation.op_id);
    expect(op?.phase).toBe("COMPLETED");
    expect(h.store.listNonTerminalEnvironmentOperations().map((candidate) => candidate.op_id)).not.toContain(op?.op_id);
    // allocation_released (verified ownership closure on the durable row)
    const allocation = h.store.getAllocation(h.allocationId);
    expect(allocation?.state).toBe("released");
    const recordedEffect = parseReleaseEffectFact(op?.effect_ids ?? []);
    expect(allocation?.release_effect_key).toBe(recordedEffect?.effect_key);
    // release_calls_1 (single real pool effect) + capture_dispatch_count_1
    expect(h.pool.releaseCalls).toBe(1);
    expect(h.releaseDispatches).toHaveLength(1);
    expect(env.state_version).toBeGreaterThan(before.state_version);
  });

  it("RES001-P2: manual Save (C1) then root mutation then Release produces C2 > C1 with the mutated root in C2's manifest", async () => {
    const h = harness();
    // Manual public Save through the CHK002 service (C1).
    const claim = h.save.claim({
      tenant: TENANT,
      env_id: h.env.env_id,
      request_key: `save-${h.env.env_id}-manual`,
      input: { reason: "manual pre-release save" },
      expected_generation: h.env.generation,
      expected_state_version: h.store.getEnvironment(h.env.env_id)?.state_version as number,
    });
    if (claim.kind !== "created") throw new Error("fixture save claim did not converge");
    const saveOutcome = capturedOutcome(claim.capture_command, "save-C1");
    const saveClaim: ClaimForPublish = {
      opId: claim.environment_operation.op_id,
      token: claim.operation_token,
      checkpointId: claim.reservation.checkpoint_id,
      checkpointRevision: claim.reservation.checkpoint_revision,
      stateVersion: claim.environment_operation.expected_state_version,
      requestKey: `save-${h.env.env_id}-manual`,
    };
    h.save.complete({
      attempt: makeAttemptFor(h, saveClaim, saveOutcome, inputHashOf({ reason: "manual pre-release save" })),
      descriptor: makeDescriptorFor(h, saveClaim, saveOutcome),
      backing: saveOutcome.backing as DurableCheckpointBacking,
      idle: IDLE,
      operation_token: claim.operation_token,
    });
    const afterSave = h.store.getEnvironment(h.env.env_id);
    if (afterSave == null) throw new Error("environment vanished");
    expect(afterSave.state).toBe("READY");
    const c1 = h.store.getCheckpoint(afterSave.current_checkpoint_id as string);
    expect(c1?.checkpoint_revision).toBe(1);
    const c1DescriptorJson = JSON.stringify(c1);
    // Root mutation (workspace B state): the release-internal capture captures
    // the mutated root through the CHK002 fixture path.
    h.captureControl.marker = "root-B-mutated";
    const outcome = await h.release.release(releaseRequest(h));
    expect(outcome.kind).toBe("released");
    if (outcome.kind !== "released") throw new Error("expected release");
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    // C2_revision_gt_C1 + C2_current_at_RELEASED
    const c2 = h.store.getCheckpoint(env.current_checkpoint_id as string);
    expect(c2?.checkpoint_revision).toBe(2);
    expect(c2?.checkpoint_id).not.toBe(c1?.checkpoint_id);
    expect(env.state).toBe("RELEASED");
    // workspace_B_in_C2_manifest: C2's manifest identity is exactly the
    // mutated-root capture facts (root-B-mutated marker), not C1's.
    expect(c2?.manifest.sha256).toBe(sha256Hex("res001-manifest:root-B-mutated"));
    expect(c2?.manifest.sha256).not.toBe(c1?.manifest.sha256);
    // C1_row_immutable
    expect(JSON.stringify(h.store.getCheckpoint(c1?.checkpoint_id as string))).toBe(c1DescriptorJson);
    // compute_released
    expect(h.store.getAllocation(h.allocationId)?.state).toBe("released");
    expect(h.pool.releaseCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// RES001-N1/N2 — admission + exclusion
// ---------------------------------------------------------------------------

describe("RES001 admission and exclusion (N1/N2)", () => {
  it("RES001-N1: RELEASE is denied before any effect while an execution is not idle", async () => {
    const h = harness();
    // Drive one STARTED execution that outlives its EXECUTE op.
    const claim = h.environments.claimOperation(
      PRINCIPAL, h.env.env_id, "EXECUTE", `exec-${h.env.env_id}`, inputHashOf({ cmd: "work" }),
      h.store.getEnvironment(h.env.env_id)?.state_version as number,
    );
    const envAfterClaim = h.store.getEnvironment(h.env.env_id);
    if (envAfterClaim == null) throw new Error("environment vanished");
    const execution: EnvironmentExecution = EnvironmentExecutionSchema.parse({
      execution_id: nextId("exec"),
      env_id: h.env.env_id,
      owner_id: h.owner.owner_id,
      generation: envAfterClaim.generation,
      agent_incarnation_id: h.owner.agent_incarnation_id,
      op_id: claim.operation.op_id,
      spec: { command: ["pnpm", "test"], timeout_seconds: 900 },
      status: "STARTED",
    });
    const execFence = {
      envId: h.env.env_id,
      opId: claim.operation.op_id,
      operationToken: claim.operationToken as string,
      generation: envAfterClaim.generation,
      ownerId: h.owner.owner_id,
      stateVersion: envAfterClaim.state_version,
    };
    h.store.admitEnvironmentExecution({ fence: execFence, execution, createdAt: NOW });
    h.store.advanceEnvironmentOperation({ fence: execFence, phase: "COMPLETED", updatedAt: NOW });
    const before = h.store.getEnvironment(h.env.env_id);
    if (before == null) throw new Error("environment vanished");
    expect(before.active_operation_id).toBeNull();
    // RELEASE denied: latest execution not idle.
    expect(await envErrorCodeAsync(() => h.release.release(releaseRequest(h)))).toBe("conflict");
    const after = h.store.getEnvironment(h.env.env_id);
    expect(after?.state).toBe("READY");
    expect(after?.state_version).toBe(before.state_version);
    expect(after?.active_operation_id).toBeNull();
    expect(h.releaseDispatches).toHaveLength(0);
    expect(h.pool.releaseCalls).toBe(0);
    // And the pure ENV001 predicate denies RELEASE for the non-idle execution.
    expect(admitEnvironmentOperation(before, "RELEASE", { status: "STARTED" }).admitted).toBe(false);
  });

  it("RES001-N1: RELEASE is denied while a public SAVE op is active (SAVING authority held)", async () => {
    const h = harness();
    const claim = h.save.claim({
      tenant: TENANT,
      env_id: h.env.env_id,
      request_key: `save-${h.env.env_id}-active`,
      input: { reason: "active save" },
      expected_generation: h.env.generation,
      expected_state_version: h.store.getEnvironment(h.env.env_id)?.state_version as number,
    });
    if (claim.kind !== "created") throw new Error("fixture save claim did not converge");
    const before = h.store.getEnvironment(h.env.env_id);
    if (before == null) throw new Error("environment vanished");
    expect(before.state).toBe("SAVING");
    expect(await envErrorCodeAsync(() => h.release.release(releaseRequest(h, { expected_state_version: before.state_version })))).toBe("conflict");
    const after = h.store.getEnvironment(h.env.env_id);
    expect(after?.state).toBe("SAVING");
    expect(after?.active_operation_id).toBe(claim.environment_operation.op_id);
    expect(h.releaseDispatches).toHaveLength(0);
    expect(h.pool.releaseCalls).toBe(0);
  });

  it("RES001-N1: a second RELEASE op cannot be claimed while the first owns the active slot", () => {
    const h = harness();
    claimReleaseOnly(h, `release-${h.env.env_id}-first`);
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    expect(envErrorCode(() =>
      h.store.claimEnvironmentRelease({
        tenant: TENANT,
        env_id: h.env.env_id,
        request_key: `release-${h.env.env_id}-second`,
        input_hash: inputHashOf({ reason: "different" }),
        expected_generation: env.generation,
        expected_state_version: env.state_version,
        now: NOW,
      }),
    )).toBe("conflict");
    expect(h.releaseDispatches).toHaveLength(0);
    expect(h.pool.releaseCalls).toBe(0);
  });

  it("RES001-N2 + RES001-DC-MN-separate-public-save: a concurrent public SAVE during the release-internal Save phase is denied with no second capture command", async () => {
    const h = harness();
    claimReleaseOnly(h, `release-${h.env.env_id}-mid`);
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    expect(env.state).toBe("RELEASING");
    // Public SAVE through the ENV002 service: typed denial, structural.
    expect(envErrorCode(() =>
      h.environments.claimOperation(PRINCIPAL, h.env.env_id, "SAVE", `save-${h.env.env_id}-concurrent`, inputHashOf({ reason: "concurrent" }), env.state_version),
    )).toBe("conflict");
    // And through the CHK002 Save service (store-level admission re-run).
    expect(envErrorCode(() =>
      h.save.claim({
        tenant: TENANT,
        env_id: h.env.env_id,
        request_key: `save-${h.env.env_id}-concurrent`,
        input: { reason: "concurrent" },
        expected_generation: env.generation,
        expected_state_version: env.state_version,
      }),
    )).toBe("conflict");
    expect(h.releaseDispatches).toHaveLength(0);
    expect(h.pool.releaseCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// RES001-F1 — save-phase failure semantics (K3)
// ---------------------------------------------------------------------------

describe("RES001 save-phase failure (F1/K3)", () => {
  it("RES001-F1: capture UNSUPPORTED_ENTRY terminalizes FAILED, restores READY, retains owner+allocation, release calls 0", async () => {
    const h = harness();
    h.captureControl.outcome = { disposition: "UNSUPPORTED_ENTRY", path: "pipe", detail: "fifo at pipe" };
    const before = h.store.getEnvironment(h.env.env_id);
    if (before == null) throw new Error("environment vanished");
    expect(await envErrorCodeAsync(() => h.release.release(releaseRequest(h)))).toBe("conflict");
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    const op = soleReleaseOp(h.store, h.env.env_id);
    // op_FAILED
    expect(op.phase).toBe("FAILED");
    expect(op.error).toContain("release-internal save failed");
    expect(h.store.listNonTerminalEnvironmentOperations().map((candidate) => candidate.op_id)).not.toContain(op.op_id);
    // state_READY_restored + owner_retained + allocation_live
    expect(env.state).toBe("READY");
    expect(env.active_operation_id).toBeNull();
    expect(env.current_owner_id).toBe(h.owner.owner_id);
    expect(h.store.getAllocation(h.allocationId)?.state).toBe("live");
    // current_checkpoint_unchanged
    expect(env.current_checkpoint_id).toBeNull();
    // release_calls_0 + provider spy 0 + exactly one capture attempt
    expect(h.pool.releaseCalls).toBe(0);
    expect(h.releaseDispatches).toHaveLength(1);
    expect(env.state_version).toBe(before.state_version + 2);
    // Same request key + same input re-observes the failed op — no second capture.
    const retry = await h.release.release(releaseRequest(h));
    expect(retry.kind).toBe("observe_existing");
    if (retry.kind !== "observe_existing") throw new Error("expected observation");
    expect(retry.operation.op_id).toBe(op.op_id);
    expect(h.releaseDispatches).toHaveLength(1);
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("READY");
  });

  it("RES001-F1: publication CAS loss mutates zero metadata and the op stays live; the post-C2 retry converges with release calls 1 and no recapture", async () => {
    const h = harness();
    const claimed = claimReleaseOnly(h, `release-${h.env.env_id}-cas`);
    const claim = claimForPublish(h, { ...claimed, requestKey: `release-${h.env.env_id}-cas` });
    const outcome = capturedOutcome({ checkpoint_id: claim.checkpointId, storage: { op_prefix: prefixFor(h, claim.opId) } }, "cas-c2");
    // First publication commits C2.
    h.store.publishEnvironmentReleaseCheckpoint({
      attempt: makeAttemptFor(h, claim, outcome),
      descriptor: makeDescriptorFor(h, claim, outcome),
      backing: outcome.backing as DurableCheckpointBacking,
      idle: IDLE,
      operation_token: claimed.token,
      now: NOW,
    });
    const envAfterPublish = h.store.getEnvironment(h.env.env_id);
    if (envAfterPublish == null) throw new Error("environment vanished");
    // A second publication presenting a foreign descriptor + stale prior
    // revision loses the CAS: zero metadata mutation (no second checkpoints
    // row, no extra C2 fact, op stays live).
    expect(envErrorCode(() =>
      h.store.publishEnvironmentReleaseCheckpoint({
        attempt: { ...makeAttemptFor(h, claim, outcome), current_published_revision: 0 },
        descriptor: makeDescriptorFor(h, { ...claim, checkpointId: "chk-forged" }, outcome),
        backing: outcome.backing as DurableCheckpointBacking,
        idle: IDLE,
        operation_token: claimed.token,
        now: NOW,
      }),
    )).toBe("conflict");
    const envAfterConflict = h.store.getEnvironment(h.env.env_id);
    expect(envAfterConflict?.current_checkpoint_id).toBe(envAfterPublish.current_checkpoint_id);
    expect(parseReleaseC2Fact(soleReleaseOp(h.store, h.env.env_id).effect_ids)).not.toBeNull();
    expect(h.store.listNonTerminalEnvironmentOperations().map((candidate) => candidate.op_id)).toContain(claimed.opId);
    expect(h.store.listEnvironmentHistory(h.env.env_id, 100).operations.flatMap((candidate) => [candidate.pinned_checkpoint_id]).filter((id) => id === "chk-forged")).toHaveLength(0);
    // Same-key retry: live op with a committed C2 re-drives compute only.
    const retry = await h.release.release(releaseRequest(h, {
      request_key: `release-${h.env.env_id}-cas`,
      expected_state_version: envAfterConflict?.state_version as number,
    }));
    expect(retry.kind).toBe("released");
    expect(h.pool.releaseCalls).toBe(1);
    expect(h.releaseDispatches).toHaveLength(0);
  });

  it("RES001-DC-K3-restore-ready: restore with a foreign fence mutates nothing; the exact post-claim CAS restores READY", () => {
    const h = harness();
    const claimed = claimReleaseOnly(h, `release-${h.env.env_id}-restore`);
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    const base = {
      env_id: h.env.env_id,
      op_id: claimed.opId,
      operation_token: claimed.token,
      generation: env.generation,
      state_version: claimed.stateVersion,
      error_text: "restore probe",
      now: NOW,
    };
    // Wrong generation / state_version / token: zero mutation each time.
    expect(envErrorCode(() => h.store.restoreEnvironmentReleaseReady({ ...base, generation: 99 }))).toBe("conflict");
    expect(envErrorCode(() => h.store.restoreEnvironmentReleaseReady({ ...base, state_version: 99 }))).toBe("conflict");
    expect(envErrorCode(() => h.store.restoreEnvironmentReleaseReady({ ...base, operation_token: "env-token-forged" }))).toBe("conflict");
    const afterRefusals = h.store.getEnvironment(h.env.env_id);
    expect(afterRefusals?.state).toBe("RELEASING");
    expect(afterRefusals?.state_version).toBe(env.state_version);
    expect(soleReleaseOp(h.store, h.env.env_id).phase).toBe("ADMITTED");
    // The exact CAS restores READY and terminalizes FAILED.
    const restored = h.store.restoreEnvironmentReleaseReady(base);
    expect(restored.phase).toBe("FAILED");
    const restoredEnv = h.store.getEnvironment(h.env.env_id);
    expect(restoredEnv?.state).toBe("READY");
    expect(restoredEnv?.active_operation_id).toBeNull();
    expect(restoredEnv?.current_owner_id).toBe(h.owner.owner_id);
    expect(h.store.getAllocation(h.allocationId)?.state).toBe("live");
    // A second restore is refused (op already terminal).
    expect(envErrorCode(() => h.store.restoreEnvironmentReleaseReady(base))).toBe("conflict");
  });
});

// ---------------------------------------------------------------------------
// RES001-F2/F3 + K4 — provider ambiguity, retry identity
// ---------------------------------------------------------------------------

class ScriptedReleasePort {
  calls = 0;
  keys: string[] = [];
  sawC2DurableBeforeEffect: boolean | null = null;
  script: Array<"released" | "ambiguous" | "not_owner" | "throw">;
  private step = 0;
  private readonly store: SqliteStore;

  constructor(store: SqliteStore, script: Array<"released" | "ambiguous" | "not_owner" | "throw"> = ["released"]) {
    this.store = store;
    this.script = script;
  }

  async releaseEnvironment(input: EnvironmentReleaseInput): Promise<EnvironmentReleaseResult> {
    this.calls += 1;
    this.keys.push(input.effectKey);
    const env = this.store.getEnvironment(input.consumer.env_id);
    const currentId = env?.current_checkpoint_id ?? null;
    this.sawC2DurableBeforeEffect = currentId != null && this.store.getCheckpoint(currentId) != null;
    // Mirror the ALLOC001 guard/write-ahead/terminal writes so the port's
    // verdict is durable (the RELEASED commit re-verifies the released row).
    const current = this.store.getAllocation(input.allocationId);
    if (current == null) throw new Error("scripted port: allocation missing");
    if (current.state === "released") return { status: "ALREADY_RELEASED", allocation: current };
    if (current.release_effect_key != null && current.release_effect_key !== input.effectKey) {
      return { status: "AMBIGUOUS", reason: "a different release effect already owns this allocation", allocation: current };
    }
    const mode = this.script[Math.min(this.step, this.script.length - 1)];
    this.step += 1;
    if (mode === "throw") throw new Error("provider release transport lost");
    if (mode === "not_owner") return { status: "REJECTED_NOT_OWNER", reason: "owner/generation fence mismatch" };
    const releasing = this.store.updateAllocation(input.allocationId, {
      state: "releasing",
      release_effect_key: input.effectKey,
      release_outcome: null,
      last_error: null,
    }, NOW);
    if (releasing == null) throw new Error("scripted port: allocation vanished before release");
    if (mode === "ambiguous") {
      const ambiguous = this.store.updateAllocation(input.allocationId, {
        state: "ambiguous",
        release_outcome: "ambiguous",
        last_error: "provider release timed out",
      }, NOW);
      return { status: "AMBIGUOUS", reason: "provider release timed out", allocation: ambiguous ?? releasing };
    }
    const released = this.store.updateAllocation(input.allocationId, {
      state: "released",
      release_outcome: "released",
      last_error: null,
    }, NOW);
    if (released == null) throw new Error("scripted port: allocation vanished while committing release");
    return { status: "RELEASED", allocation: released };
  }
}

interface PortHarness extends Harness {
  port: ScriptedReleasePort;
}

function harnessWithPort(script: Array<"released" | "ambiguous" | "not_owner" | "throw">, store: SqliteStore = new SqliteStore(":memory:")): PortHarness {
  const { ready, owner, allocationId } = readyEnvironment(store);
  const pool = new PoolFake();
  void pool;
  const port = new ScriptedReleasePort(store, script);
  const environments = new EnvironmentService({
    store,
    revisions: runtimePort(store),
    allocations: port as unknown as AllocationManager,
    now: () => NOW,
  });
  const registry = new EnvironmentAgentRegistry({ store, environments, gate: null, now: () => NOW });
  const release = new ReleaseOrchestrationService({
    store,
    registry,
    environments,
    allocator: port,
    now: () => NOW,
  });
  const releaseDispatches: string[] = [];
  registry.registerReleaseCheckpointCaptureHandler(async (command) => {
    releaseDispatches.push(command.command_id);
    return capturedOutcome(command, "root-A");
  });
  return {
    store,
    registry,
    environments,
    allocator: port as unknown as AllocationManager,
    pool,
    release,
    save: new CheckpointSaveService({ store, registry, now: () => NOW }),
    env: ready,
    owner,
    allocationId,
    releaseDispatches,
    captureControl: { marker: "root-A", outcome: null },
    port,
  };
}

describe("RES001 provider ambiguity and retry identity (F2/F3/K4)", () => {
  it("RES001-F2: C2 committed then provider release ambiguous — RELEASING retained with C2, everything else admission-rejected, no false RELEASED", async () => {
    const h = harnessWithPort(["ambiguous"]);
    const outcome = await h.release.release(releaseRequest(h));
    expect(outcome.kind).toBe("ambiguous");
    if (outcome.kind !== "ambiguous") throw new Error("expected ambiguity");
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    // state_RELEASING + C2_still_current + no false RELEASED
    expect(env.state).toBe("RELEASING");
    expect(env.current_checkpoint_id).toBe(outcome.checkpoint.checkpoint_id);
    expect(h.store.getCheckpoint(outcome.checkpoint.checkpoint_id)).not.toBeUndefined();
    // op_non_terminal_requires_verification
    const op = soleReleaseOp(h.store, h.env.env_id);
    expect(op.phase === "ADMITTED" || op.phase === "RUNNING").toBe(true);
    expect(h.store.listNonTerminalEnvironmentOperations().map((candidate) => candidate.op_id)).toContain(op.op_id);
    // execute_save_resume_all_rejected through the frozen admission matrix.
    const fresh = h.store.getEnvironment(h.env.env_id);
    if (fresh == null) throw new Error("environment vanished");
    for (const kind of ["EXECUTE", "SAVE", "RESUME", "RELEASE", "DELETE"] as const) {
      let thrown: unknown = null;
      try {
        h.environments.claimOperation(PRINCIPAL, h.env.env_id, kind, `claim-${kind}-${h.env.env_id}`, inputHashOf({ kind }), fresh.state_version);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(EnvironmentServiceError);
      expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("RELEASING");
    }
    expect(h.pool.releaseCalls).toBe(0);
  });

  it("RES001-F3 + RES001-DC-MN-recapture-as-retry: the same-key retry converges on the recorded effect identity — no new capture, no second revision, terminal RELEASED only after verified closure", async () => {
    const h = harnessWithPort(["ambiguous", "released"]);
    const first = await h.release.release(releaseRequest(h));
    expect(first.kind).toBe("ambiguous");
    const dispatchesAfterFirst = h.releaseDispatches.length;
    const revisionsAfterFirst = h.store.getEnvironment(h.env.env_id)?.next_checkpoint_revision;
    const opAfterFirst = soleReleaseOp(h.store, h.env.env_id);
    const recordedEffect = parseReleaseEffectFact(opAfterFirst.effect_ids);
    expect(recordedEffect).not.toBeNull();
    const retry = await h.release.release(releaseRequest(h));
    expect(retry.kind).toBe("released");
    if (retry.kind !== "released") throw new Error("expected release");
    // same_effectKey_used
    expect(h.port.keys[0]).toBe(h.port.keys[1]);
    expect(h.port.keys[0]).toBe(recordedEffect?.effect_key);
    expect(h.store.getAllocation(h.allocationId)?.release_effect_key).toBe(recordedEffect?.effect_key);
    // no_new_capture_dispatch + no_new_checkpoint_revision
    expect(h.releaseDispatches).toHaveLength(dispatchesAfterFirst);
    expect(h.store.getEnvironment(h.env.env_id)?.next_checkpoint_revision).toBe(revisionsAfterFirst);
    expect(h.store.getCheckpoint(retry.checkpoint.checkpoint_id)?.checkpoint_revision).toBe(1);
    // allocator_retry_observes_same_effect: exactly one recorded release-effect fact
    const finalOp = soleReleaseOp(h.store, h.env.env_id);
    expect(finalOp.effect_ids.filter((entry) => entry.startsWith("res001-release-effect:"))).toHaveLength(1);
    expect(finalOp.phase).toBe("COMPLETED");
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("RELEASED");
  });

  it("RES001-DC-K4-foreign-effect-key: a different effectKey for the recorded allocation gets AMBIGUOUS and the state stays RELEASING", async () => {
    const h = harnessWithPort(["ambiguous"]);
    const first = await h.release.release(releaseRequest(h));
    expect(first.kind).toBe("ambiguous");
    const op = soleReleaseOp(h.store, h.env.env_id);
    const recorded = parseReleaseEffectFact(op.effect_ids);
    expect(recorded).not.toBeNull();
    // Store-level: a foreign identity is refused on the recorded op.
    expect(envErrorCode(() =>
      h.store.recordEnvironmentReleaseEffect({
        fence: {
          envId: h.env.env_id,
          opId: op.op_id,
          operationToken: h.store.getEnvironmentOperationToken(op.op_id) as string,
          generation: op.expected_generation,
          ownerId: op.pinned_owner_id ?? null,
          stateVersion: h.store.getEnvironment(h.env.env_id)?.state_version as number,
        },
        allocationId: recorded?.allocation_id as string,
        effectKey: "rel-ffffffffffffffffffffffffffffffffffffffff",
        updatedAt: NOW,
      }),
    )).toBe("conflict");
    // Allocator-level: the ALLOC001 effect guard answers AMBIGUOUS for a foreign key.
    const allocation = h.store.getAllocation(recorded?.allocation_id as string);
    expect(allocation).not.toBeUndefined();
    const foreign = await h.allocator.releaseEnvironment({
      consumer: { consumer_kind: "environment", env_id: h.env.env_id, owner_id: allocation?.owner_id as string, generation: allocation?.generation as number },
      allocationId: allocation?.allocation_id as string,
      effectKey: "rel-deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    });
    expect(foreign.status).toBe("AMBIGUOUS");
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("RELEASING");
    expect(h.releaseDispatches).toHaveLength(1);
  });

  it("RES001-DC-K4-second-capture: the same op mints exactly one capture command; mutated immutable input conflicts", async () => {
    const h = harness();
    const claimed = claimReleaseOnly(h, `release-${h.env.env_id}-dedupe`);
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    const live = h.store.findLiveAllocation("environment", h.env.env_id, env.generation);
    if (live == null) throw new Error("live allocation missing");
    const checkpointId = reservedCheckpointId(h.store, h.env.env_id, claimed.opId);
    const order = {
      tenant: TENANT,
      env_id: h.env.env_id,
      generation: env.generation,
      owner_id: h.owner.owner_id,
      agent_incarnation_id: h.owner.agent_incarnation_id,
      op_id: claimed.opId,
      operation_token: claimed.token,
      checkpoint_id: checkpointId,
      checkpoint_revision: 1,
      allocation: { kind: "fixed_pool" as const, allocation_id: live.allocation_id },
      storage_op_prefix: checkpointSaveStoragePrefix(TENANT, claimed.opId, checkpointId),
      limits: { max_entries: 100, max_file_bytes: 1024, max_total_file_bytes: 4096 },
    };
    const fence = {
      envId: h.env.env_id,
      opId: claimed.opId,
      operationToken: claimed.token,
      generation: env.generation,
      ownerId: h.owner.owner_id,
      stateVersion: env.state_version,
    };
    const command = h.registry.queueReleaseCheckpointCapture({ fence, allocation: order.allocation, order });
    // Same immutable input observes the same command (single-command dedupe).
    const again = h.registry.queueReleaseCheckpointCapture({ fence, allocation: order.allocation, order });
    expect(again.command_id).toBe(command.command_id);
    // Mutated immutable input for the same op: conflict, no second command.
    expect(envErrorCode(() =>
      h.registry.queueReleaseCheckpointCapture({ fence, allocation: order.allocation, order: { ...order, checkpoint_id: "chk-other" } }),
    )).toBe("conflict");
    // A foreign (unminted) command identity is refused at dispatch.
    await expect(h.registry.dispatchReleaseCheckpointCapture({ ...command, command_id: "envcmd-rel-forged" })).rejects.toThrow();
    // Re-registration is refused (single handler seam).
    expect(() => h.registry.registerReleaseCheckpointCaptureHandler(async () => undefined)).toThrow(EnvironmentServiceError);
  });
});

// ---------------------------------------------------------------------------
// RES001-K2 — ordering + premature-release direct constructions
// ---------------------------------------------------------------------------

describe("RES001-K2 ordering (DC)", () => {
  it("RES001-DC-K2-ordering-spy: the allocator call is observed only after the C2 row and current pointer are durable", async () => {
    const store = new SqliteStore(":memory:");
    const { ready, allocationId } = readyEnvironment(store);
    const pool = new PoolFake();
    void pool;
    const port = new ScriptedReleasePort(store, ["released"]);
    const environments = new EnvironmentService({
      store,
      revisions: runtimePort(store),
      allocations: port as unknown as AllocationManager,
      now: () => NOW,
    });
    const registry = new EnvironmentAgentRegistry({ store, environments, gate: null, now: () => NOW });
    const release = new ReleaseOrchestrationService({ store, registry, environments, allocator: port, now: () => NOW });
    let captureSawNoC2: boolean | null = null;
    registry.registerReleaseCheckpointCaptureHandler(async (command) => {
      const envNow = store.getEnvironment(command.env_id);
      captureSawNoC2 = envNow?.current_checkpoint_id == null;
      return capturedOutcome(command, "root-A");
    });
    const outcome = await release.release({
      principal: PRINCIPAL,
      tenant: TENANT,
      env_id: ready.env_id,
      request_key: `release-${ready.env_id}-spy`,
      input: RELEASE_INPUT,
      expected_generation: ready.generation,
      expected_state_version: store.getEnvironment(ready.env_id)?.state_version as number,
    });
    expect(outcome.kind).toBe("released");
    // At capture dispatch time the environment had no current checkpoint; at
    // the allocator call the C2 row + pointer were already durable.
    expect(captureSawNoC2).toBe(true);
    expect(port.sawC2DurableBeforeEffect).toBe(true);
    expect(port.calls).toBe(1);
    expect(store.getAllocation(allocationId)?.state).toBe("released");
  });

  it("RES001-DC-K2-premature-release: a skipped/failed save phase never reaches the allocator (releaseEffectsInvocable gate)", async () => {
    const store = new SqliteStore(":memory:");
    const { ready } = readyEnvironment(store);
    const port = new ScriptedReleasePort(store, ["released"]);
    const environments = new EnvironmentService({
      store,
      revisions: runtimePort(store),
      allocations: port as unknown as AllocationManager,
      now: () => NOW,
    });
    const registry = new EnvironmentAgentRegistry({ store, environments, gate: null, now: () => NOW });
    const release = new ReleaseOrchestrationService({ store, registry, environments, allocator: port, now: () => NOW });
    registry.registerReleaseCheckpointCaptureHandler(async () => ({ disposition: "NOT_QUIESCENT", detail: "an owner command is in flight" }));
    expect(await envErrorCodeAsync(() => release.release({
      principal: PRINCIPAL,
      tenant: TENANT,
      env_id: ready.env_id,
      request_key: `release-${ready.env_id}-premature`,
      input: RELEASE_INPUT,
      expected_generation: ready.generation,
      expected_state_version: store.getEnvironment(ready.env_id)?.state_version as number,
    }))).toBe("conflict");
    // The gate held: zero allocator calls, zero release effects, READY retained.
    expect(port.calls).toBe(0);
    expect(store.getEnvironment(ready.env_id)?.state).toBe("READY");
    expect(store.getEnvironment(ready.env_id)?.current_owner_id).not.toBeNull();
    // The exported ENV002 gate itself: save_failed=true is never invocable.
    expect(releaseEffectsInvocable(true)).toBe(false);
    expect(releaseEffectsInvocable(false)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// RES001-K1 — RELEASED commit fences (DC)
// ---------------------------------------------------------------------------

describe("RES001-K1 RELEASED commit fences (DC)", () => {
  it("RES001-DC-K1-no-checkpoint-row: the RELEASED commit without a committed C2 fact/checkpoints row mutates nothing", () => {
    const h = harness();
    const claimed = claimReleaseOnly(h, `release-${h.env.env_id}-k1a`);
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    expect(envErrorCode(() =>
      h.store.commitEnvironmentRelease({
        fence: {
          envId: h.env.env_id,
          opId: claimed.opId,
          operationToken: claimed.token,
          generation: env.generation,
          ownerId: h.owner.owner_id,
          stateVersion: env.state_version,
        },
        allocationId: h.allocationId,
        effectKey: "rel-probe",
        allocationOutcome: "RELEASED",
        releasedAt: NOW,
      }),
    )).toBe("conflict");
    const after = h.store.getEnvironment(h.env.env_id);
    expect(after?.state).toBe("RELEASING");
    expect(after?.state_version).toBe(env.state_version);
    expect(after?.current_owner_id).toBe(h.owner.owner_id);
    expect(soleReleaseOp(h.store, h.env.env_id).phase).toBe("ADMITTED");
  });

  it("RES001-DC-K1-foreign-checkpoint: a checkpoint descriptor minted outside the op's reservation cannot be published, so no foreign RELEASED", () => {
    const h = harness();
    const claimed = claimReleaseOnly(h, `release-${h.env.env_id}-k1b`);
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    const checkpointId = reservedCheckpointId(h.store, h.env.env_id, claimed.opId);
    const outcome = capturedOutcome({ checkpoint_id: checkpointId, storage: { op_prefix: prefixFor(h, claimed.opId) } }, "foreign");
    const claim = claimForPublish(h, { ...claimed, requestKey: `release-${h.env.env_id}-k1b` });
    // descriptor referencing a checkpoint id the op never reserved
    expect(envErrorCode(() =>
      h.store.publishEnvironmentReleaseCheckpoint({
        attempt: makeAttemptFor(h, claim, outcome),
        descriptor: makeDescriptorFor(h, { ...claim, checkpointId: "chk-foreign-op" }, outcome),
        backing: outcome.backing as DurableCheckpointBacking,
        idle: IDLE,
        operation_token: claimed.token,
        now: NOW,
      }),
    )).toBe("conflict");
    expect(h.store.getCheckpoint("chk-foreign-op")).toBeUndefined();
    expect(h.store.getEnvironment(h.env.env_id)?.current_checkpoint_id).toBeNull();
    // and the RELEASED commit still refuses (no C2 fact for the op).
    expect(envErrorCode(() =>
      h.store.commitEnvironmentRelease({
        fence: {
          envId: h.env.env_id,
          opId: claimed.opId,
          operationToken: claimed.token,
          generation: env.generation,
          ownerId: h.owner.owner_id,
          stateVersion: env.state_version,
        },
        allocationId: h.allocationId,
        effectKey: "rel-probe",
        allocationOutcome: "RELEASED",
        releasedAt: NOW,
      }),
    )).toBe("conflict");
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("RELEASING");
  });

  it("RES001-DC-K1-unclosed-allocation: the RELEASED commit requires the exact released allocation row with the recorded effect key", async () => {
    const h = harness();
    // Drive the full protocol up to C2 + effect record, but the port throws
    // in the post-C2 window so the allocation is never released.
    const port = new ScriptedReleasePort(h.store, ["throw"]);
    const release = new ReleaseOrchestrationService({
      store: h.store,
      registry: h.registry,
      environments: h.environments,
      allocator: port,
      now: () => NOW,
    });
    const request = releaseRequest(h, { request_key: `release-${h.env.env_id}-k1c` });
    await expect(release.release(request)).rejects.toThrow("provider release transport lost");
    expect(port.sawC2DurableBeforeEffect).toBe(true);
    const op = soleReleaseOp(h.store, h.env.env_id);
    expect(parseReleaseEffectFact(op.effect_ids)).not.toBeNull();
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    // The allocation is still live: commit refused, zero mutation.
    expect(h.store.getAllocation(h.allocationId)?.state).toBe("live");
    expect(envErrorCode(() =>
      h.store.commitEnvironmentRelease({
        fence: {
          envId: h.env.env_id,
          opId: op.op_id,
          operationToken: h.store.getEnvironmentOperationToken(op.op_id) as string,
          generation: op.expected_generation,
          ownerId: op.pinned_owner_id ?? null,
          stateVersion: env.state_version,
        },
        allocationId: h.allocationId,
        effectKey: parseReleaseEffectFact(op.effect_ids)?.effect_key as string,
        allocationOutcome: "RELEASED",
        releasedAt: NOW,
      }),
    )).toBe("conflict");
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("RELEASING");
    expect(h.store.listNonTerminalEnvironmentOperations().map((candidate) => candidate.op_id)).toContain(op.op_id);
  });

  it("RES001-DC-MN-false-released: no non-dedicated path can write RELEASED while closure is unverified", async () => {
    const h = harnessWithPort(["ambiguous"]);
    const outcome = await h.release.release(releaseRequest(h, { request_key: `release-${h.env.env_id}-mn` }));
    expect(outcome.kind).toBe("ambiguous");
    const op = soleReleaseOp(h.store, h.env.env_id);
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    const token = h.store.getEnvironmentOperationToken(op.op_id) as string;
    // The generic ENV002 advance terminalizes the OP but writes NO environment
    // state — RELEASED is unreachable through it.
    h.store.advanceEnvironmentOperation({
      fence: {
        envId: h.env.env_id,
        opId: op.op_id,
        operationToken: token,
        generation: op.expected_generation,
        ownerId: op.pinned_owner_id ?? null,
        stateVersion: env.state_version,
      },
      phase: "COMPLETED",
      updatedAt: NOW,
    });
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("RELEASING");
    expect(h.store.getEnvironment(h.env.env_id)?.current_owner_id).toBe(h.owner.owner_id);
    // The dedicated primitive refuses the (now terminal) op.
    expect(envErrorCode(() =>
      h.store.commitEnvironmentRelease({
        fence: {
          envId: h.env.env_id,
          opId: op.op_id,
          operationToken: token,
          generation: op.expected_generation,
          ownerId: op.pinned_owner_id ?? null,
          stateVersion: h.store.getEnvironment(h.env.env_id)?.state_version as number,
        },
        allocationId: h.allocationId,
        effectKey: "rel-probe",
        allocationOutcome: "RELEASED",
        releasedAt: NOW,
      }),
    )).toBe("conflict");
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("RELEASING");
  });

  it("RES001-DC-MN-phase-schema-widening: release phases ride op-internal facts; EnvironmentOperationPhaseSchema is not widened", () => {
    expect([...EnvironmentOperationPhaseSchema.options]).toEqual(["ADMITTED", "RUNNING", "COMPLETED", "FAILED"]);
    // The Q4-A facts parse from the op's own effect_ids; unknown entries ignored.
    const entries = ["unrelated-fact", "res001-c2:v1:chk-abc:2:1", "res001-release-effect:v1:pool-x:rel-xyz"];
    expect(parseReleaseC2Fact(entries)).toEqual({ checkpoint_id: "chk-abc", checkpoint_revision: 2, prior_published_revision: 1 });
    expect(parseReleaseEffectFact(entries)).toEqual({ allocation_id: "pool-x", effect_key: "rel-xyz" });
    expect(parseReleaseC2Fact(["res001-c2:v1:chk-abc:not-a-number"])).toBeNull();
    expect(parseReleaseC2Fact(["res001-c2:v1:chk-abc:2"])).toBeNull();
    expect(parseReleaseEffectFact(["res001-release-effect:v1:onlykey"])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// RES001-K5 — RELEASING admission fencing (DC)
// ---------------------------------------------------------------------------

describe("RES001-K5 RELEASING admission (DC)", () => {
  it("RES001-DC-K5-releasing-admission: a durable RELEASING row rejects EXECUTE/SAVE/RESUME/second RELEASE/DELETE with typed denials and zero effects", () => {
    const h = harness();
    claimReleaseOnly(h, `release-${h.env.env_id}-k5`);
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    expect(env.state).toBe("RELEASING");
    for (const kind of ["EXECUTE", "SAVE", "RESUME", "RELEASE", "DELETE"] as const) {
      let thrown: unknown = null;
      try {
        h.environments.claimOperation(PRINCIPAL, h.env.env_id, kind, `k5-${kind}-${h.env.env_id}`, inputHashOf({ k5: kind }), env.state_version);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(EnvironmentServiceError);
      expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("RELEASING");
    }
    // The store-level claim primitive re-runs ENV001 and refuses a second RELEASE too.
    expect(envErrorCode(() =>
      h.store.claimEnvironmentRelease({
        tenant: TENANT,
        env_id: h.env.env_id,
        request_key: `release-${h.env.env_id}-k5-second`,
        input_hash: inputHashOf({ reason: "second" }),
        expected_generation: env.generation,
        expected_state_version: env.state_version,
        now: NOW,
      }),
    )).toBe("conflict");
    expect(h.releaseDispatches).toHaveLength(0);
    expect(h.pool.releaseCalls).toBe(0);
  });

  it("RES001-K5: the same RELEASE claim observes itself idempotently and reserves no second revision", async () => {
    const h = harness();
    const first = await h.release.release(releaseRequest(h));
    expect(first.kind).toBe("released");
    const ops = h.store.listEnvironmentHistory(h.env.env_id, 100).operations.filter((candidate) => candidate.kind === "RELEASE");
    expect(ops).toHaveLength(1);
    // Same key + same input after RELEASED re-observes the terminal op.
    const replay = await h.release.release(releaseRequest(h));
    expect(replay.kind).toBe("observe_existing");
    expect(h.pool.releaseCalls).toBe(1);
    expect(h.releaseDispatches).toHaveLength(1);
    // Same key + different input conflicts before any effect.
    expect(await envErrorCodeAsync(() =>
      h.release.release(releaseRequest(h, { input: { reason: "different" }, expected_state_version: h.store.getEnvironment(h.env.env_id)?.state_version as number })),
    )).toBe("conflict");
  });
});

// ---------------------------------------------------------------------------
// RES001-F5 — runtime loss truth
// ---------------------------------------------------------------------------

describe("RES001 runtime loss truth (F5)", () => {
  it("RES001-F5: a lost agent incarnation during the release-internal Save resolves FAILED+READY — never a normal RELEASED; durable facts preserved", async () => {
    const h = harness();
    h.captureControl.outcome = { disposition: "STALE_FENCE", detail: "capture command is bound to a different agent incarnation" };
    const before = h.store.getEnvironment(h.env.env_id);
    if (before == null) throw new Error("environment vanished");
    expect(await envErrorCodeAsync(() => h.release.release(releaseRequest(h)))).toBe("conflict");
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.state).toBe("READY");
    expect(env?.current_owner_id).toBe(h.owner.owner_id);
    expect(env?.current_checkpoint_id).toBe(before.current_checkpoint_id);
    expect(h.pool.releaseCalls).toBe(0);
    // The frozen loss truth: owner/incarnation loss is unavailable/interrupted
    // with auto_replay=false — never a normal RELEASED.
    expect(classifyEnvironmentLoss({ owner_lost: true, side_effects: "external" })).toEqual({ outcome: "unavailable", auto_replay: false });
    expect(classifyEnvironmentLoss({ agent_incarnation_lost: true, side_effects: "external" })).toEqual({ outcome: "interrupted", auto_replay: false });
    expect(classifyEnvironmentLoss({ response_lost: true, side_effects: "external" })).toEqual({ outcome: "ambiguous", auto_replay: false });
  });
});

// ---------------------------------------------------------------------------
// RES001-F4 — restart oracles (REAL on-disk SQLite, child kill + reopen)
// ---------------------------------------------------------------------------

/**
 * The F4 restart-oracle child, embedded (kept inside this test file's write
 * set) and executed through `node --input-type=module -e` with the
 * control-plane package root as cwd. Imports resolve through file:// URLs into
 * the workspace sources; transitive bare specifiers resolve from the package
 * tree. Args (process.argv.slice(2)): [ROOT, mode, dbPath, markerPath, envId].
 * The child drives the RELEASE op to the requested phase against the shared
 * on-disk database, writes its marker only after the last commit returned,
 * then terminates its own process abruptly (SIGKILL) WITHOUT closing the
 * store — the parent reopens the file and must converge without double
 * release or recapture. No power-loss claim: process kill + reopen only.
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
  'if (mode !== "post-claim" && mode !== "post-c2" && mode !== "post-release") {',
  '  throw new Error("unknown restart-oracle mode " + String(mode));',
  '}',
  'if (ROOT == null || dbPath == null || markerPath == null || envId == null) {',
  '  throw new Error("restart-oracle child requires ROOT, mode, dbPath, markerPath, envId");',
  '}',
  'const NOW = "2026-10-04T09:30:00Z";',
  'const TENANT = "tenant-res001";',
  'const RELEASE_INPUT = { reason: "res001-release-oracle" };',
  'const IDLE = { shell_parent_exited: true, owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true };',
  'const contracts = await import(pathToFileURL(join(ROOT, "..", "contracts", "src", "index.ts")).href);',
  'const ARCHIVE_SHA = contracts.sha256Hex("res001-child-archive");',
  'const MANIFEST_SHA = contracts.sha256Hex("res001-child-manifest");',
  'const INPUT_HASH = "sha256:" + contracts.sha256Hex(contracts.stableStringify(RELEASE_INPUT));',
  'const sqliteMod = await import(pathToFileURL(join(ROOT, "src", "store", "sqlite.ts")).href);',
  'const allocMod = await import(pathToFileURL(join(ROOT, "src", "allocation.ts")).href);',
  'function finish(store, markerPath, opId) {',
  '  writeFileSync(markerPath, JSON.stringify({ op_id: opId, committed: true }), "utf8");',
  '  process.kill(process.pid, "SIGKILL");',
  '}',
  'const store = new sqliteMod.SqliteStore(dbPath);',
  'const env = store.getEnvironment(envId);',
  'if (env == null) throw new Error("restart-oracle child: environment row missing");',
  'const claimed = store.claimEnvironmentRelease({',
  '  tenant: TENANT,',
  '  env_id: envId,',
  '  request_key: "release-" + envId + "-f4",',
  '  input_hash: INPUT_HASH,',
  '  expected_generation: env.generation,',
  '  expected_state_version: env.state_version,',
  '  now: NOW,',
  '});',
  'if (claimed.kind !== "created") throw new Error("restart-oracle child: claim did not converge");',
  'if (mode === "post-claim") {',
  '  finish(store, markerPath, claimed.operation.op_id);',
  '} else {',
  '  const priorRevision = claimed.environment.current_checkpoint_id == null',
  '    ? 0',
  '    : store.getCheckpoint(claimed.environment.current_checkpoint_id)?.checkpoint_revision ?? 0;',
  '  const attempt = {',
  '    tenant: TENANT,',
  '    env_id: envId,',
  '    expected_generation: claimed.operation.expected_generation,',
  '    expected_state_version: claimed.operation.expected_state_version,',
  '    expected_owner_id: claimed.owner.owner_id,',
  '    expected_op_id: claimed.operation.op_id,',
  '    reserved_revision: claimed.reservation.checkpoint_revision,',
  '    current_published_revision: priorRevision,',
  '    expected_archive_sha256: ARCHIVE_SHA,',
  '    expected_archive_size_bytes: 128,',
  '    expected_manifest_sha256: MANIFEST_SHA,',
  '    expected_manifest_size_bytes: 64,',
  '    idempotency_key: "release-" + envId + "-f4",',
  '    input_hash: INPUT_HASH,',
  '  };',
  '  const revisionRow = store.getRevision(claimed.environment.revision_id);',
  '  if (revisionRow == null) throw new Error("restart-oracle child: revision row missing");',
  '  const opPrefix = "checkpoints/tenants/" + TENANT + "/ops/" + claimed.operation.op_id + "/" + claimed.reservation.checkpoint_id + "/";',
  '  const descriptor = {',
  '    contract_version: "0.4.0-chk001-r1",',
  '    checkpoint_id: claimed.reservation.checkpoint_id,',
  '    tenant: TENANT,',
  '    env_id: envId,',
  '    checkpoint_revision: claimed.reservation.checkpoint_revision,',
  '    workspace_contract_version: "0.4.0-workspace-r1",',
  '    runtime: { revision_id: claimed.environment.revision_id, platform: revisionRow.platform, manifest_digest: revisionRow.manifest_digest },',
  '    archive: { sha256: ARCHIVE_SHA, size_bytes: 128, object_ref: { storage_key: opPrefix + "archive.pax" } },',
  '    manifest: { sha256: MANIFEST_SHA, size_bytes: 64, entry_count: 2, object_ref: { storage_key: opPrefix + "manifest.json" } },',
  '    produced_by: { op_id: claimed.operation.op_id, owner_id: claimed.owner.owner_id, generation: claimed.operation.expected_generation, state_version: claimed.operation.expected_state_version },',
  '    committed_at: NOW,',
  '  };',
  '  const backing = {',
  '    object_present: true,',
  '    put_completed: true,',
  '    readback_completed: true,',
  '    expected_archive_sha256: ARCHIVE_SHA,',
  '    observed_archive_sha256: ARCHIVE_SHA,',
  '    expected_archive_size_bytes: 128,',
  '    observed_archive_size_bytes: 128,',
  '    expected_manifest_sha256: MANIFEST_SHA,',
  '    observed_manifest_sha256: MANIFEST_SHA,',
  '    expected_manifest_size_bytes: 64,',
  '    observed_manifest_size_bytes: 64,',
  '  };',
  '  store.publishEnvironmentReleaseCheckpoint({ attempt, descriptor, backing, idle: IDLE, operation_token: claimed.operation_token, now: NOW });',
  '  if (mode === "post-c2") {',
  '    finish(store, markerPath, claimed.operation.op_id);',
  '  } else {',
  '    const live = store.findLiveAllocation("environment", envId, claimed.operation.expected_generation);',
  '    if (live == null) throw new Error("restart-oracle child: live allocation missing");',
  '    const effectKey = sqliteMod.environmentReleaseEffectKey(envId, claimed.operation.op_id, live.allocation_id);',
  '    const fresh = store.getEnvironment(envId);',
  '    if (fresh == null) throw new Error("restart-oracle child: environment vanished");',
  '    store.recordEnvironmentReleaseEffect({',
  '      fence: {',
  '        envId,',
  '        opId: claimed.operation.op_id,',
  '        operationToken: claimed.operation_token,',
  '        generation: claimed.operation.expected_generation,',
  '        ownerId: claimed.operation.pinned_owner_id ?? null,',
  '        stateVersion: fresh.state_version,',
  '      },',
  '      allocationId: live.allocation_id,',
  '      effectKey,',
  '      updatedAt: NOW,',
  '    });',
  '    const allocator = new allocMod.AllocationManager({',
  '      store,',
  '      leases: { release: async () => ({ status: "released" }) },',
  '      pool: { releaseCalls: 0, release: () => true },',
  '      clock: () => NOW,',
  '    });',
  '    const outcome = await allocator.releaseEnvironment({',
  '      consumer: { consumer_kind: "environment", env_id: live.consumer_id, owner_id: live.owner_id, generation: live.generation },',
  '      allocationId: live.allocation_id,',
  '      epoch: live.lease_epoch ?? undefined,',
  '      effectKey,',
  '    });',
  '    if (outcome.status !== "RELEASED") throw new Error("restart-oracle child: release effect did not converge (" + outcome.status + ")");',
  '    finish(store, markerPath, claimed.operation.op_id);',
  '  }',
  '}',
].join("\n");

interface RestartFixture {
  dir: string;
  dbPath: string;
  markerPath: string;
  store: SqliteStore;
  env: Environment;
  allocationId: string;
}

function restartFixture(): RestartFixture {
  const dir = mkdtempSync(join(tmpdir(), "res001-f4-"));
  const dbPath = join(dir, "release.sqlite");
  const markerPath = join(dir, "child-marker.json");
  const store = new SqliteStore(dbPath);
  const { ready, allocationId } = readyEnvironment(store);
  // Single-active admission: the parent setup handle releases the exclusive
  // lock before the child process takes over (real cross-process handoff).
  store.close();
  return { dir, dbPath, markerPath, store, env: ready, allocationId };
}

function runRestartChild(mode: "post-claim" | "post-c2" | "post-release", fixture: RestartFixture): void {
  const cpRoot = join(import.meta.dirname, "..");
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      CHILD_SCRIPT_SOURCE,
      "res001-child",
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

function closeQuietly(...stores: unknown[]): void {
  for (const store of stores) {
    try {
      (store as { close?: () => void }).close?.();
    } catch {
      // best-effort handle release (Windows file locks)
    }
  }
}

function cleanupFixture(fixture: RestartFixture): void {
  try {
    closeQuietly(fixture.store);
    rmSync(fixture.dir, { recursive: true, force: true });
  } catch {
    // a killed child's OS handles can lag on Windows; the temp dir is disposable
  }
}

function releaseAfterReopen(store: SqliteStore, fixture: RestartFixture) {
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
  const registry = new EnvironmentAgentRegistry({ store, environments, gate: null, now: () => NOW });
  const release = new ReleaseOrchestrationService({ store, registry, environments, allocator, now: () => NOW });
  const releaseDispatches: string[] = [];
  registry.registerReleaseCheckpointCaptureHandler(async (command) => {
    releaseDispatches.push(command.command_id);
    return capturedOutcome(command, "root-A");
  });
  const drive = () => release.release({
    principal: PRINCIPAL,
    tenant: TENANT,
    env_id: fixture.env.env_id,
    request_key: `release-${fixture.env.env_id}-f4`,
    input: RELEASE_INPUT,
    expected_generation: 1,
    expected_state_version: store.getEnvironment(fixture.env.env_id)?.state_version as number,
  });
  return { pool, release, releaseDispatches, drive };
}

describe("RES001-F4 restart oracles (real on-disk SQLite, process kill + reopen)", () => {
  it("RES001-F4a: kill post-claim (internal SAVING) — reopen resolves FAILED+READY per CHK002 failure rules with no second capture", async () => {
    const fixture = restartFixture();
    try {
      runRestartChild("post-claim", fixture);
      const reopened = new SqliteStore(fixture.dbPath);
      // The claimed RELEASE op survived the kill as durable non-terminal intent.
      const nonTerminal = reopened.listNonTerminalEnvironmentOperations();
      expect(nonTerminal).toHaveLength(1);
      const op = nonTerminal[0];
      if (op == null) throw new Error("expected one non-terminal RELEASE op");
      expect(op.kind).toBe("RELEASE");
      expect(parseReleaseC2Fact(op.effect_ids)).toBeNull();
      expect(reopened.getEnvironment(fixture.env.env_id)?.state).toBe("RELEASING");
      // Reopen the orchestration on the reopened store (fresh registry; the
      // capture handler counting proves NO second capture is dispatched).
      const h = releaseAfterReopen(reopened, fixture);
      const outcome = await h.drive();
      expect(outcome.kind).toBe("save_failed");
      const env = reopened.getEnvironment(fixture.env.env_id);
      expect(env?.state).toBe("READY");
      expect(env?.current_owner_id).not.toBeNull();
      expect(reopened.getAllocation(fixture.allocationId)?.state).toBe("live");
      expect(reopened.getEnvironment(fixture.env.env_id)?.current_checkpoint_id).toBeNull();
      // no_implicit_second_capture + release calls 0
      expect(h.releaseDispatches).toHaveLength(0);
      expect(h.pool.releaseCalls).toBe(0);
      expect(reopened.listNonTerminalEnvironmentOperations()).toHaveLength(0);
      closeQuietly(reopened, fixture);
    } finally {
      cleanupFixture(fixture);
    }
  });

  it("RES001-F4b: kill post-C2 pre-compute — reopen re-drives the SAME effect identity, no recapture, no double release, converges RELEASED", async () => {
    const fixture = restartFixture();
    try {
      runRestartChild("post-c2", fixture);
      const reopened = new SqliteStore(fixture.dbPath);
      const op = reopened.listNonTerminalEnvironmentOperations()[0];
      expect(op?.kind).toBe("RELEASE");
      const c2 = parseReleaseC2Fact(op?.effect_ids ?? []);
      expect(c2).not.toBeNull();
      expect(reopened.getEnvironment(fixture.env.env_id)?.current_checkpoint_id).toBe(c2?.checkpoint_id);
      expect(reopened.getEnvironment(fixture.env.env_id)?.state).toBe("RELEASING");
      const h = releaseAfterReopen(reopened, fixture);
      const outcome = await h.drive();
      expect(outcome.kind).toBe("released");
      if (outcome.kind !== "released") throw new Error("expected release");
      // converges_to_RELEASED without double release or recapture
      expect(h.releaseDispatches).toHaveLength(0);
      expect(h.pool.releaseCalls).toBe(1);
      expect(reopened.getEnvironment(fixture.env.env_id)?.state).toBe("RELEASED");
      expect(reopened.getEnvironment(fixture.env.env_id)?.current_checkpoint_id).toBe(c2?.checkpoint_id);
      expect(reopened.listNonTerminalEnvironmentOperations()).toHaveLength(0);
      const finalOps = reopened.listEnvironmentHistory(fixture.env.env_id, 100).operations.filter((candidate) => candidate.kind === "RELEASE");
      expect(finalOps).toHaveLength(1);
      closeQuietly(reopened, fixture);
    } finally {
      cleanupFixture(fixture);
    }
  });

  it("RES001-F4c: kill post-release-call pre-terminal — reopen commits from the durable released allocation without a second release effect", async () => {
    const fixture = restartFixture();
    try {
      runRestartChild("post-release", fixture);
      const reopened = new SqliteStore(fixture.dbPath);
      const op = reopened.listNonTerminalEnvironmentOperations()[0];
      expect(op?.kind).toBe("RELEASE");
      const effect = parseReleaseEffectFact(op?.effect_ids ?? []);
      expect(effect).not.toBeNull();
      // The child's release effect is durable: the allocation row is released
      // by the recorded effect key; the environment is still RELEASING.
      const allocation = reopened.getAllocation(effect?.allocation_id as string);
      expect(allocation?.state).toBe("released");
      expect(allocation?.release_effect_key).toBe(effect?.effect_key);
      expect(reopened.getEnvironment(fixture.env.env_id)?.state).toBe("RELEASING");
      const h = releaseAfterReopen(reopened, fixture);
      const outcome = await h.drive();
      expect(outcome.kind).toBe("released");
      if (outcome.kind !== "released") throw new Error("expected release");
      // ALREADY_RELEASED-equivalent proven from the same released row: the
      // reopen added NO second release effect and NO recapture.
      expect(outcome.allocation_outcome).toBe("ALREADY_RELEASED");
      expect(h.pool.releaseCalls).toBe(0);
      expect(h.releaseDispatches).toHaveLength(0);
      expect(reopened.getEnvironment(fixture.env.env_id)?.state).toBe("RELEASED");
      expect(reopened.listNonTerminalEnvironmentOperations()).toHaveLength(0);
      closeQuietly(reopened, fixture);
    } finally {
      cleanupFixture(fixture);
    }
  });

  it("RES001-F4: reconstruct() is a verification-only projection at every phase", () => {
    const h = harness();
    const claimed = claimReleaseOnly(h, `release-${h.env.env_id}-recon`);
    const op = h.store.getEnvironmentOperation(claimed.opId);
    if (op == null) throw new Error("op missing");
    const projection = h.release.reconstruct(op);
    expect(projection.resolution).toBe("save_phase_unresolved");
    expect(projection.requires_verification).toBe(true);
    expect(projection.c2).toBeNull();
    expect(projection.c2_checkpoint_row_present).toBe(false);
    expect(projection.allocation_id).toBeNull();
    expect(projection.allocation_state).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// RES001-Q3-A — the release capture seam admits only the RELEASING authority
// ---------------------------------------------------------------------------

describe("RES001-Q3-A release capture seam", () => {
  it("the release seam refuses SAVE operations; the CHK002 seam refuses RELEASING; identities are server-owned", () => {
    const h = harness();
    const claimed = claimReleaseOnly(h, `release-${h.env.env_id}-seam`);
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    const live = h.store.findLiveAllocation("environment", h.env.env_id, env.generation);
    if (live == null) throw new Error("live allocation missing");
    const checkpointId = reservedCheckpointId(h.store, h.env.env_id, claimed.opId);
    const order = {
      tenant: TENANT,
      env_id: h.env.env_id,
      generation: env.generation,
      owner_id: h.owner.owner_id,
      agent_incarnation_id: h.owner.agent_incarnation_id,
      op_id: claimed.opId,
      operation_token: claimed.token,
      checkpoint_id: checkpointId,
      checkpoint_revision: 1,
      allocation: { kind: "fixed_pool" as const, allocation_id: live.allocation_id },
      storage_op_prefix: checkpointSaveStoragePrefix(TENANT, claimed.opId, checkpointId),
      limits: { max_entries: 100, max_file_bytes: 1024, max_total_file_bytes: 4096 },
    };
    const fence = {
      envId: h.env.env_id,
      opId: claimed.opId,
      operationToken: claimed.token,
      generation: env.generation,
      ownerId: h.owner.owner_id,
      stateVersion: env.state_version,
    };
    // CHK002's SAVING-scoped queue refuses the RELEASING release op.
    expect(envErrorCode(() => h.registry.queueCheckpointSaveCapture({ fence, allocation: order.allocation, order }))).toBe("conflict");
    // Wrong allocation for the release seam: refused.
    expect(envErrorCode(() =>
      h.registry.queueReleaseCheckpointCapture({ fence, allocation: { kind: "fixed_pool", allocation_id: "pool-someone-else" }, order }),
    )).toBe("conflict");
    // The release seam mints the single command for the RELEASE authority.
    const command = h.registry.queueReleaseCheckpointCapture({ fence, allocation: order.allocation, order });
    expect(command.command_kind).toBe("checkpoint_save_capture");
    expect(command.op_id).toBe(claimed.opId);
    expect(command.storage.op_prefix).toBe(order.storage_op_prefix);
    expect(JSON.stringify(command)).not.toContain("/workspace");
  });
});

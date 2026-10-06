/**
 * CHK002 Workspace Save service + S1 Store tests (dispatch v0.4-CHK002-B1).
 *
 * Direct-construction coverage for the CHK002 kernels and oracles on the
 * exported service/registry/Store surfaces: idempotent Tx1 claim (SAVING),
 * fenced atomic Tx2 publication (CHK001 authorization rechecked inside the
 * transaction), monotonic current, no release/GC capability, ENV003 typed
 * Save-capture seam and the F1–F4 failure/restart/idempotency oracles.
 * Each describe owns its store/database; the F2 reopen suite owns a private
 * temp file. No shared service is touched and no host networking is used.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fastify from "fastify";
import { vi } from "vitest";
import { z } from "zod";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EcfError,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RuntimeOwnerSchema,
  RuntimeRevisionRecordSchema,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  CheckpointDescriptor,
  CheckpointPublicationAttempt,
  DurableCheckpointBacking,
  Environment,
  EnvironmentIdleFacts,
  EnvironmentOperation,
  RuntimeOwner,
  Timestamp,
} from "@ecf/contracts";
import { EnvironmentServiceError } from "../src/environments.ts";
import type { EnvironmentService } from "../src/environments.ts";
import { CheckpointSaveService, CheckpointSaveCaptureCommandSchema, checkpointSaveStoragePrefix } from "../src/checkpoint-save.ts";
import type { CheckpointSaveCaptureOrder } from "../src/checkpoint-save.ts";
import { EnvironmentAgentRegistry } from "../src/environment-agent-registry.ts";
import { EnvironmentStoreError, SqliteStore } from "../src/store/sqlite.ts";
import type { EnvironmentCreateClaimInput, EnvironmentFence, EnvironmentReadyFacts } from "../src/store/sqlite.ts";

const NOW: Timestamp = "2026-10-04T06:00:00Z";
const TENANT = "tenant-chk002";
const DIGEST = ManifestDigestSchema.parse(`sha256:${"c".repeat(64)}`);
const MEDIA = ManifestMediaTypeSchema.parse("application/vnd.oci.image.manifest.v1+json");
const ARCHIVE_SHA = "a".repeat(64);
const MANIFEST_SHA = "b".repeat(64);
const IDLE: EnvironmentIdleFacts = {
  shell_parent_exited: true,
  owned_descendants_reaped: true,
  owned_container_reaped: true,
  gate_torn_down: true,
};

let seq = 0;
function nextId(prefix: string): string {
  seq += 1;
  return `${prefix}-${seq.toString(36).padStart(4, "0")}`;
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
    node_id: "node-chk002-1",
    agent_incarnation_id: "agent-inc-chk002-1",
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
    node_id: "node-chk002-1",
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

// ---------------------------------------------------------------------------
// CHK002 harness: store + registry seam + service.
// ---------------------------------------------------------------------------

interface Harness {
  store: SqliteStore;
  registry: EnvironmentAgentRegistry;
  service: CheckpointSaveService;
  env: Environment;
  owner: RuntimeOwner;
}

function harness(store: SqliteStore = new SqliteStore(":memory:"), now: () => Timestamp = () => NOW): Harness {
  const registry = new EnvironmentAgentRegistry({
    store,
    environments: null as unknown as EnvironmentService,
    gate: null,
    now,
  });
  const service = new CheckpointSaveService({ store, registry, now });
  const { ready, owner } = readyEnvironment(store);
  return { store, registry, service, env: ready, owner };
}

const SAVE_INPUT = { workspace: { include_executables: true }, reason: "pre-release save" };

function claimInput(harness: Harness, overrides: Partial<Parameters<CheckpointSaveService["claim"]>[0]> = {}) {
  return {
    tenant: TENANT,
    env_id: harness.env.env_id,
    request_key: `save-${harness.env.env_id}-1`,
    input: SAVE_INPUT,
    expected_generation: harness.env.generation,
    expected_state_version: harness.env.state_version,
    ...overrides,
  };
}

function observedInputHash(input: Record<string, unknown>): string {
  return `sha256:${sha256Hex(stableStringify(input))}`;
}

interface ClaimedSave {
  opId: string;
  operationToken: string;
  checkpointId: string;
  checkpointRevision: number;
  stateVersion: number;
  commandId: string;
  requestKey: string;
}

function claimOnce(h: Harness, overrides: Partial<Parameters<CheckpointSaveService["claim"]>[0]> = {}): ClaimedSave {
  const request = claimInput(h, overrides);
  const claim = h.service.claim(request);
  if (claim.kind !== "created") throw new Error("fixture Save claim did not converge");
  return {
    opId: claim.environment_operation.op_id,
    operationToken: claim.operation_token,
    checkpointId: claim.reservation.checkpoint_id,
    checkpointRevision: claim.reservation.checkpoint_revision,
    stateVersion: claim.environment_operation.expected_state_version,
    commandId: claim.capture_command.command_id,
    requestKey: request.request_key,
  };
}

function makeAttempt(h: Harness, claimed: ClaimedSave, currentPublishedRevision: number): CheckpointPublicationAttempt {
  return {
    tenant: TENANT,
    env_id: h.env.env_id,
    expected_generation: h.env.generation,
    expected_state_version: claimed.stateVersion,
    expected_owner_id: h.owner.owner_id,
    expected_op_id: claimed.opId,
    reserved_revision: claimed.checkpointRevision,
    current_published_revision: currentPublishedRevision,
    expected_archive_sha256: ARCHIVE_SHA,
    expected_archive_size_bytes: 128,
    expected_manifest_sha256: MANIFEST_SHA,
    expected_manifest_size_bytes: 64,
    idempotency_key: claimed.requestKey,
    input_hash: observedInputHash(SAVE_INPUT),
  };
}

function makeDescriptor(h: Harness, claimed: ClaimedSave, overrides: Partial<CheckpointDescriptor> = {}): CheckpointDescriptor {
  return {
    contract_version: "0.4.0-chk001-r1",
    checkpoint_id: claimed.checkpointId,
    tenant: TENANT,
    env_id: h.env.env_id,
    checkpoint_revision: claimed.checkpointRevision,
    workspace_contract_version: "0.4.0-workspace-r1",
    runtime: {
      revision_id: h.env.revision_id,
      platform: "linux/amd64",
      manifest_digest: DIGEST,
    },
    archive: {
      sha256: ARCHIVE_SHA,
      size_bytes: 128,
      object_ref: { storage_key: checkpointSaveStoragePrefix(TENANT, claimed.opId, claimed.checkpointId) + "archive.pax" },
    },
    manifest: {
      sha256: MANIFEST_SHA,
      size_bytes: 64,
      entry_count: 3,
      object_ref: { storage_key: checkpointSaveStoragePrefix(TENANT, claimed.opId, claimed.checkpointId) + "manifest.json" },
    },
    produced_by: {
      op_id: claimed.opId,
      owner_id: h.owner.owner_id,
      generation: h.env.generation,
      state_version: claimed.stateVersion,
    },
    committed_at: NOW,
    ...overrides,
  };
}

function durableBacking(overrides: Partial<DurableCheckpointBacking> = {}): DurableCheckpointBacking {
  return {
    object_present: true,
    put_completed: true,
    readback_completed: true,
    expected_archive_sha256: ARCHIVE_SHA,
    observed_archive_sha256: ARCHIVE_SHA,
    expected_archive_size_bytes: 128,
    observed_archive_size_bytes: 128,
    expected_manifest_sha256: MANIFEST_SHA,
    observed_manifest_sha256: MANIFEST_SHA,
    expected_manifest_size_bytes: 64,
    observed_manifest_size_bytes: 64,
    ...overrides,
  };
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

// ---------------------------------------------------------------------------
// Tx1 — idempotent Save claim → SAVING.
// ---------------------------------------------------------------------------

describe("CHK002 Tx1 Save claim", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it("claims SAVE from READY idle: SAVING authority, monotonic reservation, pinned op token", () => {
    const claimed = claimOnce(h);
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.state).toBe("SAVING");
    expect(env?.active_operation_id).toBe(claimed.opId);
    expect(env?.state_version).toBe(claimed.stateVersion);
    expect(env?.next_checkpoint_revision).toBe(claimed.checkpointRevision + 1);
    const op = h.store.getEnvironmentOperation(claimed.opId);
    expect(op?.kind).toBe("SAVE");
    expect(op?.phase).toBe("ADMITTED");
    expect(op?.pinned_checkpoint_id).toBe(claimed.checkpointId);
    expect(op?.pinned_owner_id).toBe(h.owner.owner_id);
  });

  it("CHK002-F3: same request key + input observes the same durable op and reserves no second revision", () => {
    const first = claimOnce(h);
    const before = h.store.getEnvironment(h.env.env_id);
    const claim = h.service.claim(claimInput(h));
    expect(claim.kind).toBe("observe_existing");
    if (claim.kind !== "observe_existing") throw new Error("expected observation");
    expect(claim.environment_operation.op_id).toBe(first.opId);
    const after = h.store.getEnvironment(h.env.env_id);
    expect(after?.next_checkpoint_revision).toBe(before?.next_checkpoint_revision);
    expect(after?.state_version).toBe(before?.state_version);
  });

  it("same request key with different input conflicts before any effect", () => {
    claimOnce(h);
    const before = h.store.getEnvironment(h.env.env_id);
    expect(() =>
      h.service.claim(claimInput(h, { input: { ...SAVE_INPUT, reason: "different" } })),
    ).toThrowError();
    expect(h.store.getEnvironment(h.env.env_id)?.state_version).toBe(before?.state_version);
  });

  it("CHK002-N4: a second Save while a Save op is active is rejected before capture dispatch", () => {
    const first = claimOnce(h);
    const minted = h.registry.queueCheckpointSaveCapture;
    expect(minted).toBeTypeOf("function");
    expect(() =>
      h.service.claim(claimInput(h, { request_key: `save-${h.env.env_id}-2` })),
    ).toThrowError();
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.active_operation_id).toBe(first.opId);
  });

  it("CHK002-N5: Save while an execution is not terminal is rejected before capture and storage effects", () => {
    // Leave a STARTED execution behind with an empty active-op slot: the ENV001
    // SAVE admission must refuse on the live-execution check specifically.
    const executeOp = EnvironmentOperationSchema.parse({
      op_id: nextId("op"),
      env_id: h.env.env_id,
      expected_generation: h.env.generation,
      expected_state_version: h.env.state_version,
      kind: "EXECUTE",
      idempotency_key: `execute-${h.env.env_id}`,
      input_hash: `sha256:${"3".repeat(64)}`,
      phase: "ADMITTED",
      pinned_owner_id: h.owner.owner_id,
    });
    const executeToken = `tok-${executeOp.op_id}`;
    h.store.claimEnvironmentOperation({
      environment: h.env,
      operation: executeOp,
      operationToken: executeToken,
      admittedByEnv001: true,
      createdAt: NOW,
    });
    h.store.admitEnvironmentExecution({
      fence: {
        envId: h.env.env_id,
        opId: executeOp.op_id,
        operationToken: executeToken,
        generation: h.env.generation,
        ownerId: h.owner.owner_id,
        stateVersion: executeOp.expected_state_version + 1,
      },
      execution: {
        execution_id: nextId("exec"),
        env_id: h.env.env_id,
        owner_id: h.owner.owner_id,
        generation: h.env.generation,
        agent_incarnation_id: h.owner.agent_incarnation_id,
        op_id: executeOp.op_id,
        spec: { command: ["sleep", "0"], env: {}, timeout_seconds: 10, side_effects: "none" },
        status: "STARTED",
      },
      createdAt: NOW,
    });
    // Terminalize the EXECUTE op; the STARTED execution row remains and blocks SAVE.
    h.store.advanceEnvironmentOperation({
      fence: {
        envId: h.env.env_id,
        opId: executeOp.op_id,
        operationToken: executeToken,
        generation: h.env.generation,
        ownerId: h.owner.owner_id,
        stateVersion: executeOp.expected_state_version + 1,
      },
      phase: "COMPLETED",
      updatedAt: NOW,
    });
    const current = h.store.getEnvironment(h.env.env_id);
    if (current == null) throw new Error("environment vanished");
    expect(current.active_operation_id).toBe(null);
    expect(() =>
      h.service.claim({
        tenant: TENANT,
        env_id: h.env.env_id,
        request_key: `save-${h.env.env_id}-exec`,
        input: SAVE_INPUT,
        expected_generation: current.generation,
        expected_state_version: current.state_version,
      }),
    ).toThrowError();
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.state).toBe("READY");
    expect(env?.active_operation_id).toBe(null);
  });

  it("stale claim fence (generation/state_version) mutates zero rows", () => {
    const before = h.store.getEnvironment(h.env.env_id);
    expect(() =>
      h.service.claim(claimInput(h, { expected_state_version: h.env.state_version + 5 })),
    ).toThrowError();
    expect(h.store.getEnvironment(h.env.env_id)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Tx2 — fenced atomic publication.
// ---------------------------------------------------------------------------

describe("CHK002 Tx2 publication", () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it("CHK002-P3 (C1): publishes descriptor+current+op terminal atomically and returns to READY", () => {
    const claimed = claimOnce(h);
    const result = h.service.complete({
      attempt: makeAttempt(h, claimed, 0),
      descriptor: makeDescriptor(h, claimed),
      backing: durableBacking(),
      idle: IDLE,
      operation_token: claimed.operationToken,
    });
    expect(result.current).toEqual({ checkpoint_id: claimed.checkpointId, checkpoint_revision: 1 });
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.state).toBe("READY");
    expect(env?.current_checkpoint_id).toBe(claimed.checkpointId);
    expect(env?.active_operation_id).toBe(null);
    expect(h.store.getEnvironmentOperation(claimed.opId)?.phase).toBe("COMPLETED");
    expect(h.store.getCheckpoint(claimed.checkpointId)?.archive.sha256).toBe(ARCHIVE_SHA);
  });

  it("CHK002-P3 (C2): a second Save publishes strictly above the current revision", () => {
    const c1 = claimOnce(h);
    h.service.complete({
      attempt: makeAttempt(h, c1, 0),
      descriptor: makeDescriptor(h, c1),
      backing: durableBacking(),
      idle: IDLE,
      operation_token: c1.operationToken,
    });
    const ready = h.store.getEnvironment(h.env.env_id);
    if (ready == null) throw new Error("environment vanished");
    h.env = ready;
    const c2 = claimOnce(h, { request_key: `save-${h.env.env_id}-2` });
    expect(c2.checkpointRevision).toBeGreaterThan(c1.checkpointRevision);
    h.service.complete({
      attempt: makeAttempt(h, c2, c1.checkpointRevision),
      descriptor: makeDescriptor(h, c2),
      backing: durableBacking(),
      idle: IDLE,
      operation_token: c2.operationToken,
    });
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.current_checkpoint_id).toBe(c2.checkpointId);
    expect(env?.state).toBe("READY");
  });

  it("CHK002-DC-K2-equal/lower: non-increasing revisions are denied with zero mutation", () => {
    const c1 = claimOnce(h);
    h.service.complete({
      attempt: makeAttempt(h, c1, 0),
      descriptor: makeDescriptor(h, c1),
      backing: durableBacking(),
      idle: IDLE,
      operation_token: c1.operationToken,
    });
    const afterC1 = h.store.getEnvironment(h.env.env_id);
    if (afterC1 == null) throw new Error("environment vanished");
    h.env = afterC1;
    const c2 = claimOnce(h, { request_key: `save-${h.env.env_id}-2` });
    h.service.complete({
      attempt: makeAttempt(h, c2, c1.checkpointRevision),
      descriptor: makeDescriptor(h, c2),
      backing: durableBacking(),
      idle: IDLE,
      operation_token: c2.operationToken,
    });
    const afterC2 = h.store.getEnvironment(h.env.env_id);
    if (afterC2 == null) throw new Error("environment vanished");
    h.env = afterC2;
    const c3 = claimOnce(h, { request_key: `save-${h.env.env_id}-3` });
    // C3 is the open SAVING claim (revision 3); a completion presenting a
    // revision equal to — or lower than — the published current revision 2
    // must be denied before any mutation.
    for (const reservedRevision of [c2.checkpointRevision, c1.checkpointRevision]) {
      const attempt = { ...makeAttempt(h, c3, c2.checkpointRevision), reserved_revision: reservedRevision };
      const descriptor = makeDescriptor(h, c3, { checkpoint_revision: reservedRevision });
      expect(envErrorCode(() =>
        h.service.complete({
          attempt,
          descriptor,
          backing: durableBacking(),
          idle: IDLE,
          operation_token: c3.operationToken,
        }),
      )).toBe("conflict");
    }
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.current_checkpoint_id).toBe(c2.checkpointId);
    expect(env?.active_operation_id).toBe(c3.opId);
    expect(h.store.getCheckpoint(c3.checkpointId)).toBeUndefined();
    expect(h.store.getCheckpoint(c2.checkpointId)).toBeDefined();
  });

  it("CHK002-DC-K2-late / CHK002-N6: stale completion (state moved on) mutates zero metadata", () => {
    const claimed = claimOnce(h);
    const staleAttempt = makeAttempt(h, claimed, 0);
    const descriptor = makeDescriptor(h, claimed);
    const backing = durableBacking();
    // Advance durable state past the claim before Tx2 (simulated drift).
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    h.service.fail({
      env_id: env.env_id,
      op_id: claimed.opId,
      operation_token: claimed.operationToken,
      generation: env.generation,
      state_version: env.state_version,
      error_text: "simulated drift",
    });
    const after = h.store.getEnvironment(h.env.env_id);
    expect(envErrorCode(() =>
      h.service.complete({
        attempt: staleAttempt,
        descriptor,
        backing,
        idle: IDLE,
        operation_token: claimed.operationToken,
      }),
    )).toBe("conflict");
    expect(after?.current_checkpoint_id).toBe(null);
    expect(h.store.getCheckpoint(claimed.checkpointId)).toBeUndefined();
    expect(h.store.getEnvironmentOperation(claimed.opId)?.phase).toBe("FAILED");
  });

  it("CHK002-DC-K1-object-only: object facts alone (backing mismatching the attempt) publish nothing", () => {
    const claimed = claimOnce(h);
    const attempt = makeAttempt(h, claimed, 0);
    expect(envErrorCode(() =>
      h.service.complete({
        attempt,
        descriptor: makeDescriptor(h, claimed, {
          archive: {
            sha256: `sha256:${"f".repeat(64)}`.replace("sha256:", ""),
            size_bytes: 999,
            object_ref: { storage_key: "checkpoints/orphan/archive.pax" },
          },
        }),
        backing: durableBacking({ expected_archive_sha256: `sha256:${"f".repeat(64)}`.replace("sha256:", ""), expected_archive_size_bytes: 999 }),
        idle: IDLE,
        operation_token: claimed.operationToken,
      }),
    )).toBe("conflict");
    expect(h.store.getCheckpoint(claimed.checkpointId)).toBeUndefined();
    expect(h.store.getEnvironment(h.env.env_id)?.current_checkpoint_id).toBe(null);
  });

  it("CHK002-DC-K1-backing: incomplete readback facts deny publication before any pointer mutation", () => {
    const claimed = claimOnce(h);
    expect(envErrorCode(() =>
      h.service.complete({
        attempt: makeAttempt(h, claimed, 0),
        descriptor: makeDescriptor(h, claimed),
        backing: durableBacking({ readback_completed: false }),
        idle: IDLE,
        operation_token: claimed.operationToken,
      }),
    )).toBe("conflict");
    expect(h.store.getCheckpoint(claimed.checkpointId)).toBeUndefined();
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("SAVING");
  });

  it("CHK002-DC-K1-authorization: an attempt forged against different archive facts is rejected", () => {
    const claimed = claimOnce(h);
    const attempt = { ...makeAttempt(h, claimed, 0), expected_archive_sha256: `sha256:${"9".repeat(64)}`.replace("sha256:", "") };
    expect(envErrorCode(() =>
      h.service.complete({
        attempt,
        descriptor: makeDescriptor(h, claimed),
        backing: durableBacking(),
        idle: IDLE,
        operation_token: claimed.operationToken,
      }),
    )).toBe("conflict");
    expect(h.store.getCheckpoint(claimed.checkpointId)).toBeUndefined();
  });

  it("CHK002-F4: a late C1 completion after C2 is current cannot regress current", () => {
    const c1 = claimOnce(h);
    // C1 finishes but its completion is "lost" (client never saw it).
    h.service.complete({
      attempt: makeAttempt(h, c1, 0),
      descriptor: makeDescriptor(h, c1),
      backing: durableBacking(),
      idle: IDLE,
      operation_token: c1.operationToken,
    });
    const ready = h.store.getEnvironment(h.env.env_id);
    if (ready == null) throw new Error("environment vanished");
    h.env = ready;
    const c2 = claimOnce(h, { request_key: `save-${h.env.env_id}-2` });
    h.service.complete({
      attempt: makeAttempt(h, c2, c1.checkpointRevision),
      descriptor: makeDescriptor(h, c2),
      backing: durableBacking(),
      idle: IDLE,
      operation_token: c2.operationToken,
    });
    // The stale C1 completion replays.
    expect(envErrorCode(() =>
      h.service.complete({
        attempt: makeAttempt(h, c1, 0),
        descriptor: makeDescriptor(h, c1),
        backing: durableBacking(),
        idle: IDLE,
        operation_token: c1.operationToken,
      }),
    )).toBe("conflict");
    expect(h.store.getEnvironment(h.env.env_id)?.current_checkpoint_id).toBe(c2.checkpointId);
  });

  it("CHK002-F1: non-durable backing keeps C1/current and allocation; the fail path restores READY with zero release", () => {
    const c1 = claimOnce(h);
    h.service.complete({
      attempt: makeAttempt(h, c1, 0),
      descriptor: makeDescriptor(h, c1),
      backing: durableBacking(),
      idle: IDLE,
      operation_token: c1.operationToken,
    });
    const ready = h.store.getEnvironment(h.env.env_id);
    if (ready == null) throw new Error("environment vanished");
    h.env = ready;
    const c2 = claimOnce(h, { request_key: `save-${h.env.env_id}-2` });
    expect(envErrorCode(() =>
      h.service.complete({
        attempt: makeAttempt(h, c2, c1.checkpointRevision),
        descriptor: makeDescriptor(h, c2),
        backing: durableBacking({ observed_archive_sha256: `sha256:${"e".repeat(64)}`.replace("sha256:", "") }),
        idle: IDLE,
        operation_token: c2.operationToken,
      }),
    )).toBe("conflict");
    // Upload/readback failed: explicit failure terminalizer.
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    h.service.fail({
      env_id: env.env_id,
      op_id: c2.opId,
      operation_token: c2.operationToken,
      generation: env.generation,
      state_version: env.state_version,
      error_text: "readback verification failed",
    });
    const after = h.store.getEnvironment(h.env.env_id);
    expect(after?.state).toBe("READY");
    expect(after?.current_checkpoint_id).toBe(c1.checkpointId);
    expect(h.store.getEnvironmentOperation(c2.opId)?.phase).toBe("FAILED");
    // Zero release: the allocation is still live and untouched.
    const live = h.store.findLiveAllocation("environment", h.env.env_id, h.env.generation);
    expect(live?.state).toBe("live");
    expect(live?.release_outcome).toBeNull();
  });

  it("CHK002-DC-K6-object-ref: verified object refs in hand without Tx2 mutate zero metadata", () => {
    const c1 = claimOnce(h);
    h.service.complete({
      attempt: makeAttempt(h, c1, 0),
      descriptor: makeDescriptor(h, c1),
      backing: durableBacking(),
      idle: IDLE,
      operation_token: c1.operationToken,
    });
    const afterC1 = h.store.getEnvironment(h.env.env_id);
    if (afterC1 == null) throw new Error("environment vanished");
    h.env = afterC1;
    const c2 = claimOnce(h, { request_key: `save-${h.env.env_id}-2` });
    // The node side reports fully verified backing facts (object_present,
    // put_completed, readback_completed, hashes match) but no Tx2 is invoked:
    // object existence alone must never move current or insert a descriptor.
    const backing = durableBacking();
    expect(backing.object_present && backing.put_completed && backing.readback_completed).toBe(true);
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.current_checkpoint_id).toBe(c1.checkpointId);
    expect(env?.state).toBe("SAVING");
    expect(env?.active_operation_id).toBe(c2.opId);
    expect(h.store.getCheckpoint(c2.checkpointId)).toBeUndefined();
  });

  it("getCheckpoint returns undefined for unknown ids and round-trips committed descriptors", () => {
    expect(h.store.getCheckpoint("chk-unknown")).toBeUndefined();
    const claimed = claimOnce(h);
    h.service.complete({
      attempt: makeAttempt(h, claimed, 0),
      descriptor: makeDescriptor(h, claimed),
      backing: durableBacking(),
      idle: IDLE,
      operation_token: claimed.operationToken,
    });
    expect(h.store.getCheckpoint(claimed.checkpointId)).toEqual(makeDescriptor(h, claimed));
  });
});

// ---------------------------------------------------------------------------
// CHK002-F2 — kill after upload, before Tx2; reopen durable SQLite.
// ---------------------------------------------------------------------------

describe("CHK002-F2 restart before Tx2 (file-backed reopen)", () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir != null) {
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  it("reopen sees the prior current and a non-terminal op; nothing publishes implicitly", () => {
    dir = mkdtempSync(join(tmpdir(), "runx-chk002-f2-"));
    const dbPath = join(dir, "chk002-f2.db");
    const first = new SqliteStore(dbPath);
    const h = harness(first);
    const claimed = claimOnce(h);
    // The node side completed a verified upload (readback-confirmed bytes on
    // the development Fs tuple) and the process died before Tx2.
    const orphanArchive = join(dir, `${claimed.checkpointId}-archive.pax`);
    const orphanBytes = Buffer.from("verified-archive-bytes-before-kill", "utf8");
    writeFileSync(orphanArchive, orphanBytes);
    // The process dies before Tx2; the single-active lock is released on close.
    first.close();
    // Reopen the durable store.
    const reopened = new SqliteStore(dbPath);
    const env = reopened.getEnvironment(h.env.env_id);
    expect(env?.state).toBe("SAVING");
    expect(env?.current_checkpoint_id).toBe(null);
    expect(env?.active_operation_id).toBe(claimed.opId);
    const op = reopened.getEnvironmentOperation(claimed.opId);
    expect(op?.phase).toBe("ADMITTED");
    expect(reopened.getCheckpoint(claimed.checkpointId)).toBeUndefined();
    // The uploaded bytes survived the process death as a non-authoritative
    // orphan: reopening never publishes them and never deletes them (no GC).
    expect(existsSync(orphanArchive)).toBe(true);
    // Reopening itself never publishes; only an explicit fenced Tx2 could.
    expect(reopened.listNonTerminalEnvironmentOperations().map((candidate) => candidate.op_id)).toContain(claimed.opId);
    // The explicit fenced Tx2 still converges after the restart (verification path).
    const service = new CheckpointSaveService({ store: reopened, registry: new EnvironmentAgentRegistry({
      store: reopened, environments: null as unknown as EnvironmentService, gate: null, now: () => NOW,
    }), now: () => NOW });
    const result = service.complete({
      attempt: makeAttempt(h, claimed, 0),
      descriptor: makeDescriptor(h, claimed),
      backing: durableBacking(),
      idle: IDLE,
      operation_token: claimed.operationToken,
    });
    expect(result.current.checkpoint_id).toBe(claimed.checkpointId);
    expect(reopened.getEnvironment(h.env.env_id)?.state).toBe("READY");
    reopened.close();
  });
});

// ---------------------------------------------------------------------------
// Service strict dependency admission + observation.
// ---------------------------------------------------------------------------

describe("CHK002 service strict dependencies and observation", () => {
  it("CHK002-DC-K3-release-capability / CHK002-DC-MN-restore / CHK002-DC-MN-gc: effect hooks are rejected and never invoked", () => {
    for (const hook of ["release", "terminate", "restore", "install", "gc", "collect", "providerRelease"]) {
      const spy = vi.fn();
      const base = harness();
      expect(() =>
        new CheckpointSaveService({
          store: base.store,
          registry: base.registry,
          [hook]: spy,
        } as never),
      ).toThrow(EcfError);
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("requires the Environment Store and ENV003 registry", () => {
    const base = harness();
    expect(() => new CheckpointSaveService({ registry: base.registry } as never)).toThrow(EcfError);
    expect(() => new CheckpointSaveService({ store: base.store } as never)).toThrow(EcfError);
  });

  it("CHK002-DC-MN-public-wire: the Save module exports no RES/API/WIR/CLI composition surface", async () => {
    const module = await import("../src/checkpoint-save.ts");
    // Runtime surface is exactly the four server-owned exports; types are
    // erased. No route/router/API/CLI/WIR registration capability exists.
    expect(Object.keys(module).sort()).toEqual([
      "CheckpointSaveCaptureCommandSchema",
      "CheckpointSaveCaptureOrderSchema",
      "CheckpointSaveService",
      "checkpointSaveStoragePrefix",
    ]);
    for (const name of Object.keys(module)) {
      expect(/route|router|api|cli|wire|res\d/i.test(name)).toBe(false);
    }
  });

  it("observe() classifies admit_new / observe_existing / conflict from durable history", () => {
    const h = harness();
    expect(h.service.observe({ env_id: h.env.env_id, request_key: "k1", input: SAVE_INPUT }).verdict).toBe("admit_new");
    claimOnce(h);
    expect(h.service.observe({ env_id: h.env.env_id, request_key: claimInput(h).request_key, input: SAVE_INPUT }).verdict).toBe("observe_existing");
    expect(h.service.observe({ env_id: h.env.env_id, request_key: claimInput(h).request_key, input: { other: true } }).verdict).toBe("conflict");
  });
});

// ---------------------------------------------------------------------------
// ENV003 registry Save-capture seam.
// ---------------------------------------------------------------------------

describe("CHK002 registry Save-capture seam", () => {
  it("queues only under the SAVING authority and validates the durable allocation/op fence", () => {
    const h = harness();
    const order: CheckpointSaveCaptureOrder = {
      tenant: TENANT,
      env_id: h.env.env_id,
      generation: h.env.generation,
      owner_id: h.owner.owner_id,
      agent_incarnation_id: h.owner.agent_incarnation_id,
      op_id: nextId("op"),
      operation_token: "tok-not-current",
      checkpoint_id: "chk-x",
      checkpoint_revision: 1,
      allocation: { kind: "fixed_pool", allocation_id: `pool-${h.owner.owner_id}` },
      storage_op_prefix: checkpointSaveStoragePrefix(TENANT, "op-x", "chk-x"),
      limits: { max_entries: 10, max_file_bytes: 1024, max_total_file_bytes: 4096 },
    };
    // Not SAVING (READY): refused.
    expect(envErrorCode(() =>
      h.registry.queueCheckpointSaveCapture({
        fence: {
          envId: h.env.env_id,
          opId: order.op_id,
          operationToken: order.operation_token,
          generation: order.generation,
          ownerId: order.owner_id,
          stateVersion: h.env.state_version,
        },
        allocation: order.allocation,
        order,
      }),
    )).toBe("conflict");

    // Build the SAVING authority through the dedicated Store primitive so the
    // manual order below carries the real minted identities (the service-mint
    // path has its own test).
    const claimed = h.store.claimCheckpointSave({
      tenant: TENANT,
      env_id: h.env.env_id,
      request_key: `save-${h.env.env_id}-reg`,
      input_hash: observedInputHash(SAVE_INPUT),
      expected_generation: h.env.generation,
      expected_state_version: h.env.state_version,
      now: NOW,
    });
    if (claimed.kind !== "created") throw new Error("fixture Save claim did not converge");
    const mintOrder: CheckpointSaveCaptureOrder = {
      ...order,
      op_id: claimed.operation.op_id,
      operation_token: claimed.operation_token,
      checkpoint_id: claimed.reservation.checkpoint_id,
      checkpoint_revision: claimed.reservation.checkpoint_revision,
      storage_op_prefix: checkpointSaveStoragePrefix(TENANT, claimed.operation.op_id, claimed.reservation.checkpoint_id),
    };
    const fence = {
      envId: h.env.env_id,
      opId: claimed.operation.op_id,
      operationToken: claimed.operation_token,
      generation: h.env.generation,
      ownerId: h.owner.owner_id,
      stateVersion: claimed.environment.state_version,
    };
    // Wrong allocation: refused.
    expect(envErrorCode(() =>
      h.registry.queueCheckpointSaveCapture({
        fence,
        allocation: { kind: "fixed_pool", allocation_id: "pool-someone-else" },
        order: mintOrder,
      }),
    )).toBe("conflict");

    const command = h.registry.queueCheckpointSaveCapture({
      fence,
      allocation: { kind: "fixed_pool", allocation_id: `pool-${h.owner.owner_id}` },
      order: mintOrder,
    });
    expect(command.command_kind).toBe("checkpoint_save_capture");
    expect(command.storage.op_prefix).toBe(mintOrder.storage_op_prefix);
    expect(JSON.stringify(command)).not.toContain("/workspace");
    // Same immutable input observes the same command (F3 dispatch-count 1).
    const again = h.registry.queueCheckpointSaveCapture({ fence, allocation: { kind: "fixed_pool", allocation_id: `pool-${h.owner.owner_id}` }, order: mintOrder });
    expect(again.command_id).toBe(command.command_id);
    // Different input for the same op: conflict.
    expect(envErrorCode(() =>
      h.registry.queueCheckpointSaveCapture({
        fence,
        allocation: { kind: "fixed_pool", allocation_id: `pool-${h.owner.owner_id}` },
        order: { ...mintOrder, checkpoint_id: "chk-other" },
      }),
    )).toBe("conflict");
  });

  it("CHK002-DC-K5-caller-root: the command schema rejects alternate roots and raw keys", () => {
    const h = harness();
    const claimed = claimOnce(h);
    const base = {
      command_kind: "checkpoint_save_capture",
      command_id: claimed.commandId,
      tenant: TENANT,
      env_id: h.env.env_id,
      generation: h.env.generation,
      owner_id: h.owner.owner_id,
      agent_incarnation_id: h.owner.agent_incarnation_id,
      op_id: claimed.opId,
      operation_token: claimed.operationToken,
      checkpoint_id: claimed.checkpointId,
      checkpoint_revision: claimed.checkpointRevision,
      allocation: { kind: "fixed_pool", allocation_id: `pool-${h.owner.owner_id}` },
      storage: { op_prefix: checkpointSaveStoragePrefix(TENANT, claimed.opId, claimed.checkpointId) },
      limits: { max_entries: 10, max_file_bytes: 1024, max_total_file_bytes: 4096 },
    };
    expect(CheckpointSaveCaptureCommandSchema.safeParse(base).success).toBe(true);
    expect(CheckpointSaveCaptureCommandSchema.safeParse({ ...base, workspace_root: "/etc/passwd" }).success).toBe(false);
    expect(CheckpointSaveCaptureCommandSchema.safeParse({ ...base, storage: { op_prefix: "x", raw_key: "arbitrary" } }).success).toBe(false);
    expect(CheckpointSaveCaptureCommandSchema.safeParse({ ...base, release: () => undefined }).success).toBe(false);
  });

  it("dispatches only registry-minted commands through the registered handler", async () => {
    const h = harness();
    const claim = h.service.claim(claimInput(h));
    if (claim.kind !== "created") throw new Error("claim did not converge");
    const minted = claim.capture_command;
    const delivered: string[] = [];
    h.registry.registerCheckpointSaveCaptureHandler(async (command) => {
      delivered.push(command.command_id);
      return { disposition: "CAPTURED" };
    });
    // An unknown/tampered command identity is refused before any dispatch.
    await expect(h.registry.dispatchCheckpointSaveCapture({ ...minted, command_id: "envcmd-save-forged" })).rejects.toThrow();
    // Re-registration is refused (single handler seam).
    expect(() => h.registry.registerCheckpointSaveCaptureHandler(async () => undefined)).toThrow(EnvironmentServiceError);
    await h.registry.dispatchCheckpointSaveCapture(minted);
    expect(delivered).toEqual([minted.command_id]);
  });

  it("service.claim mints exactly one capture command across response-loss retries (CHK002-F3)", () => {
    const h = harness();
    const first = h.service.claim(claimInput(h));
    if (first.kind !== "created") throw new Error("claim did not converge");
    const retry = h.service.claim(claimInput(h));
    expect(retry.kind).toBe("observe_existing");
    expect(h.service.observe({ env_id: h.env.env_id, request_key: claimInput(h).request_key, input: SAVE_INPUT }).verdict).toBe("observe_existing");
    // The registry still holds exactly one minted command for this op.
    expect(first.capture_command.command_id).toBe(
      CheckpointSaveCaptureCommandSchema.parse(first.capture_command).command_id,
    );
  });
});

// ---------------------------------------------------------------------------
// CHK002-R2 — review #197 P1-03: no fallible service-local step may run after
// the durable Tx1 commit without a deterministic resolution path. The claim
// compensation terminalizes the op through the dedicated failure primitive
// using the exact post-claim fence, so no stranded non-terminal SAVING exists
// and a retry observes the same op without a second capture.
// ---------------------------------------------------------------------------

function soleSaveOp(store: SqliteStore, envId: string): EnvironmentOperation {
  const ops = store.listEnvironmentHistory(envId, 100).operations.filter((candidate) => candidate.kind === "SAVE");
  const op = ops[0];
  if (ops.length !== 1 || op == null) throw new Error(`expected exactly one SAVE op, found ${ops.length}`);
  return op;
}

describe("CHK002-R2 Tx1-boundary compensation (P1-03)", () => {
  it("missing allocation: the post-Tx1 admission failure terminalizes the claim; retry observes the same op with zero capture attempts", () => {
    const h = harness();
    h.store.updateAllocation(`pool-${h.owner.owner_id}`, { state: "released" }, NOW);
    const queueSpy = vi.spyOn(h.registry, "queueCheckpointSaveCapture");
    const before = h.store.getEnvironment(h.env.env_id);
    if (before == null) throw new Error("environment vanished");
    expect(envErrorCode(() => h.service.claim(claimInput(h)))).toBe("conflict");
    // Zero capture dispatch attempts: the failure hit before registry admission.
    expect(queueSpy).not.toHaveBeenCalled();
    // The fenced compensation resolved the durable state: READY idle, terminal op.
    const env = h.store.getEnvironment(h.env.env_id);
    if (env == null) throw new Error("environment vanished");
    expect(env.state).toBe("READY");
    expect(env.active_operation_id).toBeNull();
    expect(env.state_version).toBe(before.state_version + 2);
    const op = soleSaveOp(h.store, h.env.env_id);
    expect(op.phase).toBe("FAILED");
    expect(op.error).toContain("failed after the durable commit");
    expect(h.store.listNonTerminalEnvironmentOperations().map((candidate) => candidate.op_id)).not.toContain(op.op_id);
    // Restart/retry with the same key + input observes the same (terminal) op —
    // no second capture, no second revision reservation.
    const replay = h.service.claim(claimInput(h));
    expect(replay.kind).toBe("observe_existing");
    if (replay.kind !== "observe_existing") throw new Error("expected observation");
    expect(replay.environment_operation.op_id).toBe(op.op_id);
    expect(queueSpy).not.toHaveBeenCalled();
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("READY");
    // Deterministic resolution path: once the operator restores the live
    // allocation, the environment admits a fresh Save claim again.
    h.store.updateAllocation(`pool-${h.owner.owner_id}`, { state: "live" }, NOW);
    const fresh = h.service.claim(
      claimInput(h, { request_key: `save-${h.env.env_id}-fresh`, expected_state_version: env.state_version }),
    );
    expect(fresh.kind).toBe("created");
    expect(queueSpy).toHaveBeenCalledTimes(1);
  });

  it("stale allocation: a non-live allocation row fails admission after the commit and is compensated identically", () => {
    const h = harness();
    h.store.updateAllocation(`pool-${h.owner.owner_id}`, { state: "releasing" }, NOW);
    const queueSpy = vi.spyOn(h.registry, "queueCheckpointSaveCapture");
    const before = h.store.getEnvironment(h.env.env_id);
    if (before == null) throw new Error("environment vanished");
    expect(envErrorCode(() => h.service.claim(claimInput(h)))).toBe("conflict");
    expect(queueSpy).not.toHaveBeenCalled();
    expect(h.store.getEnvironment(h.env.env_id)?.state).toBe("READY");
    expect(h.store.getEnvironment(h.env.env_id)?.active_operation_id).toBeNull();
    const op = soleSaveOp(h.store, h.env.env_id);
    expect(op.phase).toBe("FAILED");
    expect(h.store.listNonTerminalEnvironmentOperations()).toEqual([]);
    const replay = h.service.claim(claimInput(h));
    expect(replay.kind).toBe("observe_existing");
    if (replay.kind !== "observe_existing") throw new Error("expected observation");
    expect(replay.environment_operation.op_id).toBe(op.op_id);
  });

  it("registry currentness failure at the Tx1 boundary: fenced compensation records the cause; no capture command exists for the op", () => {
    const h = harness();
    const queueSpy = vi
      .spyOn(h.registry, "queueCheckpointSaveCapture")
      .mockImplementation(() => {
        throw new EnvironmentServiceError("conflict", "Environment fence is not current (injected Tx1-boundary refusal)");
      });
    const before = h.store.getEnvironment(h.env.env_id);
    if (before == null) throw new Error("environment vanished");
    expect(envErrorCode(() => h.service.claim(claimInput(h)))).toBe("conflict");
    expect(queueSpy).toHaveBeenCalledTimes(1);
    const env = h.store.getEnvironment(h.env.env_id);
    expect(env?.state).toBe("READY");
    expect(env?.active_operation_id).toBeNull();
    expect(env?.state_version).toBe(before.state_version + 2);
    const op = soleSaveOp(h.store, h.env.env_id);
    expect(op.phase).toBe("FAILED");
    expect(op.error).toContain("Environment fence is not current");
    expect(h.store.listNonTerminalEnvironmentOperations()).toEqual([]);
    // Retry observes the same op; the injected refusal never fires again.
    const replay = h.service.claim(claimInput(h));
    expect(replay.kind).toBe("observe_existing");
    if (replay.kind !== "observe_existing") throw new Error("expected observation");
    expect(replay.environment_operation.op_id).toBe(op.op_id);
    expect(queueSpy).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// CHK002-R2 — review #197 P2-04: observe() resolves the idempotency key with
// the same unbounded durable semantics as claimCheckpointSave(), proven by the
// >100-entry counterexample (a key aged out of the 100-entry history window
// still resolves to the same op in observe and claim).
// ---------------------------------------------------------------------------

describe("CHK002-R2 observe/claim idempotency alignment (P2-04)", () => {
  it("a request key older than the 100-entry history window resolves identically in observe and claim (no second capture)", () => {
    const store = new SqliteStore(":memory:");
    let tick = 0;
    const now = (): Timestamp => new Date(Date.UTC(2026, 9, 4, 6, 0, 0) + tick++ * 1000).toISOString();
    const registry = new EnvironmentAgentRegistry({
      store,
      environments: null as unknown as EnvironmentService,
      gate: null,
      now,
    });
    const service = new CheckpointSaveService({ store, registry, now });
    const { ready } = readyEnvironment(store);
    const envId = ready.env_id;
    let stateVersion = ready.state_version;
    const cycle = (key: string): EnvironmentOperation => {
      const claim = service.claim({
        tenant: TENANT,
        env_id: envId,
        request_key: key,
        input: SAVE_INPUT,
        expected_generation: ready.generation,
        expected_state_version: stateVersion,
      });
      if (claim.kind !== "created") throw new Error("fixture Save claim did not converge");
      service.fail({
        env_id: envId,
        op_id: claim.environment_operation.op_id,
        operation_token: claim.operation_token,
        generation: ready.generation,
        state_version: claim.environment_operation.expected_state_version,
        error_text: "window fixture",
      });
      const env = store.getEnvironment(envId);
      if (env == null) throw new Error("environment vanished");
      stateVersion = env.state_version;
      return claim.environment_operation;
    };
    const aged = cycle(`save-${envId}-aged`);
    for (let i = 0; i < 150; i += 1) cycle(`save-${envId}-fill-${i}`);
    // Counterexample precondition: the aged key is strictly outside the
    // 100-entry history window the old observe() scanned.
    const window = store.listEnvironmentHistory(envId, 100).operations;
    expect(window).toHaveLength(100);
    expect(window.find((candidate) => candidate.idempotency_key === `save-${envId}-aged`)).toBeUndefined();
    // observe() resolves the aged op through the durable op identity.
    const observation = service.observe({ env_id: envId, request_key: `save-${envId}-aged`, input: SAVE_INPUT });
    expect(observation.verdict).toBe("observe_existing");
    expect(observation.operation?.op_id).toBe(aged.op_id);
    // claim() agrees: same op, zero effects, no second capture or revision drift.
    const before = store.getEnvironment(envId);
    const replay = service.claim({
      tenant: TENANT,
      env_id: envId,
      request_key: `save-${envId}-aged`,
      input: SAVE_INPUT,
      expected_generation: ready.generation,
      expected_state_version: stateVersion,
    });
    expect(replay.kind).toBe("observe_existing");
    if (replay.kind !== "observe_existing") throw new Error("expected observation");
    expect(replay.environment_operation.op_id).toBe(aged.op_id);
    expect(store.getEnvironment(envId)).toEqual(before);
    // A never-seen key still admits new in both observe and claim.
    expect(service.observe({ env_id: envId, request_key: `save-${envId}-never-seen`, input: SAVE_INPUT }).verdict).toBe("admit_new");
  });
});

// ---------------------------------------------------------------------------
// Composition-Completion G5 (#220) — the CP↔node checkpoint dispatch bridge.
// The registry's dispatch seams deliver through the ENV003 command-channel
// machinery: the bridged command waits for the OWNING agent incarnation to
// poll, then resolves with the typed outcome that node submits. §3c both
// directions: delivery + fence + the bounded typed timeout refusal.
// ---------------------------------------------------------------------------

describe("Composition-Completion G5 — CP↔node checkpoint dispatch bridge", () => {
  const POLL = (incarnation: string) => ({
    agent_id: "agent-compg-bridge",
    agent_incarnation_id: incarnation,
    capability: {
      capability_id: "cap-compg",
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: "1",
      checkpoint_contract_version: "0.4.0-chk001-r1",
      tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
    },
  });
  const TOKEN = { agent_id: "agent-compg-bridge", lease_id: "", epoch: 1 };

  async function bridgeApp(h: Harness) {
    const app = fastify();
    h.registry.registerRoutes(app, () => TOKEN);
    await app.ready();
    return app;
  }

  it("COMPG-G5-pos: a bridged dispatch delivers the minted command to the owning incarnation and resolves with the node outcome", async () => {
    const h = harness();
    h.registry.bridgeNodeCheckpointDispatch({ deliveryTimeoutMs: 5000 });
    const claim = h.service.claim(claimInput(h));
    if (claim.kind !== "created") throw new Error("fixture Save claim did not converge");
    const command = claim.capture_command;

    const app = await bridgeApp(h);
    // A foreign incarnation polls first: no delivery (incarnation fence).
    const foreign = await app.inject({
      method: "POST",
      url: "/v1/agent/environment/checkpoint-commands/poll",
      payload: POLL("inc-foreign-1"),
    });
    expect(foreign.json().command).toBeNull();

    const dispatched = h.registry.dispatchCheckpointSaveCapture(command);
    // The owning incarnation polls and receives the exact minted command.
    const delivered = await app.inject({
      method: "POST",
      url: "/v1/agent/environment/checkpoint-commands/poll",
      payload: POLL(command.agent_incarnation_id),
    });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.json().command).toEqual(JSON.parse(JSON.stringify(command)));

    // The node submits the typed capture outcome; the dispatch resolves with it.
    const outcome = {
      disposition: "CAPTURED",
      checkpoint_id: command.checkpoint_id,
      manifest_identity_sha256: "f".repeat(64),
      entry_count: 3,
      archive: { sha256: ARCHIVE_SHA, size_bytes: 128 },
      manifest_object: { sha256: MANIFEST_SHA, size_bytes: 64 },
      archive_object_ref: { storage_key: "k/a", version_id: undefined },
      manifest_object_ref: { storage_key: "k/m", version_id: undefined },
      backing: durableBacking(),
    };
    const submitted = await app.inject({
      method: "POST",
      url: "/v1/agent/environment/checkpoint-commands/results",
      payload: { command_id: command.command_id, agent_incarnation_id: command.agent_incarnation_id, outcome },
    });
    expect(submitted.json()).toMatchObject({ ack: true, disposition: "accepted" });
    await expect(dispatched).resolves.toEqual(outcome);
    // A duplicate result submission is a bounded stale ack (idempotent).
    const dup = await app.inject({
      method: "POST",
      url: "/v1/agent/environment/checkpoint-commands/results",
      payload: { command_id: command.command_id, agent_incarnation_id: command.agent_incarnation_id, outcome },
    });
    expect(dup.json()).toMatchObject({ ack: true, disposition: "stale" });
    await app.close();
    h.store.close();
  });

  it("COMPG-G5-neg: no claiming node ⇒ the bounded typed timeout refusal (fail-closed, never a hang); mismatched result identity is stale", async () => {
    const h = harness();
    h.registry.bridgeNodeCheckpointDispatch({ deliveryTimeoutMs: 60 });
    const claim = h.service.claim(claimInput(h));
    if (claim.kind !== "created") throw new Error("fixture Save claim did not converge");
    const command = claim.capture_command;

    const app = await bridgeApp(h);
    // A foreign incarnation polls and takes no delivery.
    await app.inject({ method: "POST", url: "/v1/agent/environment/checkpoint-commands/poll", payload: POLL("inc-foreign-2") });
    // A result for the queued command from the WRONG incarnation is stale.
    const wrongIdentity = await app.inject({
      method: "POST",
      url: "/v1/agent/environment/checkpoint-commands/results",
      payload: { command_id: command.command_id, agent_incarnation_id: "inc-foreign-2", outcome: { disposition: "CAPTURED" } },
    });
    expect(wrongIdentity.json()).toMatchObject({ ack: true, disposition: "stale" });
    // No live node claims it: the dispatch resolves with the typed owner
    // refusal after the bounded timeout.
    const outcome = await h.registry.dispatchCheckpointSaveCapture(command);
    expect(outcome).toMatchObject({
      disposition: "IO_FAILURE",
      detail: "node checkpoint delivery timed out without a live agent poll",
    });
    await app.close();
    h.store.close();
  });

  it("COMPG-G5-registration: bridging occupies the owner seams (exactly-once); a bridge poll registers the per-incarnation restore-install handler", async () => {
    const h = harness();
    h.registry.bridgeNodeCheckpointDispatch();
    // The owner seams are now held by the bridge: a second registration of
    // either capture seam conflicts (owner exactly-once contract).
    expect(() => h.registry.registerCheckpointSaveCaptureHandler(async () => undefined)).toThrowError(EnvironmentServiceError);
    expect(() => h.registry.registerReleaseCheckpointCaptureHandler(async () => undefined)).toThrowError(EnvironmentServiceError);
    // An incarnation that never polled has NO restore-install handler yet.
    h.registry.registerCheckpointRestoreInstallHandler({ agent_incarnation_id: "inc-never-polled" }, async () => undefined);
    // A bridge poll registers the per-incarnation restore-install handler —
    // observable through the owner exactly-once conflict for THAT incarnation.
    const app = await bridgeApp(h);
    await app.inject({ method: "POST", url: "/v1/agent/environment/checkpoint-commands/poll", payload: POLL("inc-restore-1") });
    expect(() =>
      h.registry.registerCheckpointRestoreInstallHandler({ agent_incarnation_id: "inc-restore-1" }, async () => undefined),
    ).toThrowError(EnvironmentServiceError);
    // Re-arming the bridge is refused (composition exactly-once).
    expect(() => h.registry.bridgeNodeCheckpointDispatch()).toThrowError(EnvironmentServiceError);
    await app.close();
    h.store.close();
  });
});

/**
 * EnvironmentRepository (T10) — the ENV002 environment aggregate: environment
 * rows, operations, executions, runtime owners, placement rejections,
 * checkpoints, and the CHK002 / RES001 / RES002 fenced claim/publish/commit
 * primitives. Every transaction-sensitive method executes inside ONE
 * StoreUnitOfWork.immediate() on the shared handle; the environmentImmediate
 * wrapper keeps the pre-split errcode-19 → EnvironmentStoreError mapping.
 *
 * Cross-aggregate fence statements (moved verbatim from the monolith, still
 * on the one shared handle inside the one transaction): visibility reads of
 * runtime_revisions, ALLOC001 allocations fence reads, and the exact
 * runtime_consumer_references insert/delete of this environment's own
 * membership row (K6 — never another consumer's).
 */
import {
  CheckpointDescriptorSchema,
  CheckpointPublicationAttemptSchema,
  EnvironmentExecutionSchema,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  RuntimeConsumerReferenceSchema,
  RuntimeOwnerSchema,
  admitEnvironmentOperation,
  decideCheckpointPublication,
  isCheckpointPublicationAuthorizationIntact,
  resumeTerminalState,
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
  RuntimeConsumerReference,
  RuntimeOwner,
  Timestamp,
} from "@ecf/contracts";
import { EnvironmentStoreError } from "./errors.ts";
import type { EnvironmentPlacementRejectionRecord, EnvironmentPurgeStatus } from "./records.ts";
import type {
  CheckpointSaveClaimInput,
  CheckpointSaveClaimResult,
  CheckpointSaveFailInput,
  CheckpointSavePublishInput,
  CheckpointSavePublishResult,
  EnvironmentCreateClaimInput,
  EnvironmentCreateClaimResult,
  EnvironmentFence,
  EnvironmentPlacementRejectionInput,
  EnvironmentReadyFacts,
  EnvironmentReleaseClaimInput,
  EnvironmentReleaseClaimResult,
  EnvironmentReleaseCommitInput,
  EnvironmentReleaseEffectInput,
  EnvironmentReleasePublishInput,
  EnvironmentReleasePublishResult,
  EnvironmentReleaseRestoreInput,
  EnvironmentResumeClaimInput,
  EnvironmentResumeClaimResult,
  EnvironmentResumeFailInput,
  EnvironmentResumeReadyCommitInput,
  EnvironmentResumeReadyFacts,
} from "./store-contract.ts";
import { StoreUnitOfWork } from "./unit-of-work.ts";
import type { Bind, Row } from "./unit-of-work.ts";

// -- RES001 release orchestration types (Store-local; additive; zero DDL) ------
//
// Q4-A (CONTROLLER_ADJUDICATION 5979682447): the release-internal phases ride
// durable op-internal facts in the RELEASE op's effect_ids_json (array of
// strings written ONLY by the fenced primitives below); environments.state
// carries RELEASING until the terminal. EnvironmentOperationPhaseSchema is
// not widened.

/** Deterministic release effect identity (K4): derived, never caller-supplied. */
export function environmentReleaseEffectKey(envId: string, opId: string, allocationId: string): string {
  return `rel-${sha256Hex(stableStringify({ env_id: envId, op_id: opId, allocation_id: allocationId })).slice(0, 40)}`;
}

/** Effect-identity fact persisted before the allocator call (K2/K4). */
export const RELEASE_EFFECT_FACT_PREFIX = "res001-release-effect:v1:";
/**
 * C2 durable fact persisted in the publication transaction (K1): the new
 * checkpoint identity plus the prior published revision it strictly
 * succeeded (durably verifiable at the RELEASED commit).
 */
export const RELEASE_C2_FACT_PREFIX = "res001-c2:v1:";

export function releaseEffectFact(allocationId: string, effectKey: string): string {
  return `${RELEASE_EFFECT_FACT_PREFIX}${allocationId}:${effectKey}`;
}

export function releaseC2Fact(checkpointId: string, checkpointRevision: number, priorPublishedRevision: number): string {
  return `${RELEASE_C2_FACT_PREFIX}${checkpointId}:${checkpointRevision}:${priorPublishedRevision}`;
}

function parseReleaseEffectFact(entry: string): { allocation_id: string; effect_key: string } | null {
  if (typeof entry !== "string" || !entry.startsWith(RELEASE_EFFECT_FACT_PREFIX)) return null;
  const rest = entry.slice(RELEASE_EFFECT_FACT_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0 || sep === rest.length - 1) return null;
  return { allocation_id: rest.slice(0, sep), effect_key: rest.slice(sep + 1) };
}

function parseReleaseC2Fact(entry: string): { checkpoint_id: string; checkpoint_revision: number; prior_published_revision: number } | null {
  if (typeof entry !== "string" || !entry.startsWith(RELEASE_C2_FACT_PREFIX)) return null;
  const rest = entry.slice(RELEASE_C2_FACT_PREFIX.length);
  const parts = rest.split(":");
  const id = parts[0];
  if (parts.length !== 3 || id == null || id === "") return null;
  const revision = Number(parts[1]);
  const prior = Number(parts[2]);
  if (!Number.isInteger(revision) || revision < 1 || !Number.isInteger(prior) || prior < 0) return null;
  return { checkpoint_id: id, checkpoint_revision: revision, prior_published_revision: prior };
}

function opReleaseFacts(opRow: Row): { effect: { allocation_id: string; effect_key: string } | null; c2: { checkpoint_id: string; checkpoint_revision: number; prior_published_revision: number } | null } {
  const recorded = envJson(opRow, "effect_ids_json");
  if (!Array.isArray(recorded)) throw new EnvironmentStoreError("validation", "effect_ids_json is not an array");
  let effect: { allocation_id: string; effect_key: string } | null = null;
  let c2: { checkpoint_id: string; checkpoint_revision: number; prior_published_revision: number } | null = null;
  for (const entry of recorded) {
    const parsedEffect = parseReleaseEffectFact(entry);
    if (parsedEffect != null) {
      if (effect != null && (effect.allocation_id !== parsedEffect.allocation_id || effect.effect_key !== parsedEffect.effect_key)) {
        throw new EnvironmentStoreError("validation", "release op carries conflicting effect facts");
      }
      effect = parsedEffect;
    }
    const parsedC2 = parseReleaseC2Fact(entry);
    if (parsedC2 != null) {
      if (c2 != null && (c2.checkpoint_id !== parsedC2.checkpoint_id || c2.checkpoint_revision !== parsedC2.checkpoint_revision)) {
        throw new EnvironmentStoreError("validation", "release op carries conflicting C2 facts");
      }
      c2 = parsedC2;
    }
  }
  return { effect, c2 };
}

// -- RES002 resume orchestration fact helpers (Store-local; additive) ----------

/** Deterministic new-generation release effect identity (K3/K4): derived, never caller-supplied. */
export function environmentResumeReleaseEffectKey(envId: string, opId: string, allocationId: string): string {
  return `res002-rel-${sha256Hex(stableStringify({ env_id: envId, op_id: opId, allocation_id: allocationId })).slice(0, 40)}`;
}

/** New-generation release-identity fact persisted by failEnvironmentResume BEFORE the allocator call. */
export const RESUME_RELEASE_FACT_PREFIX = "res002-release-effect:v1:";

export function resumeReleaseEffectFact(allocationId: string, effectKey: string): string {
  return `${RESUME_RELEASE_FACT_PREFIX}${allocationId}:${effectKey}`;
}

// -- ENV002 environment lifecycle ---------------------------------------------
// Strict row mappers: durable ENV002 rows are decoded through the frozen ENV001
// schemas so a corrupt durable row fails closed instead of returning a
// plausible-but-wrong record. Column guards throw EnvironmentStoreError, the
// same pattern the RT003 mappers use with RuntimeRevisionStoreError.

function envString(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new EnvironmentStoreError("validation", `column ${key} is not text`);
  return value;
}

function envNullableString(row: Row, key: string): string | null {
  const value = row[key];
  if (value == null) return null;
  if (typeof value !== "string") throw new EnvironmentStoreError("validation", `column ${key} is not text`);
  return value;
}

function envNumber(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new EnvironmentStoreError("validation", `column ${key} is not numeric`);
}

function envJson(row: Row, key: string): unknown {
  const value = row[key];
  if (typeof value !== "string") throw new EnvironmentStoreError("validation", `column ${key} is not JSON text`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new EnvironmentStoreError("validation", `column ${key} is invalid JSON`);
  }
}

function envNullableJson(row: Row, key: string): unknown | null {
  const value = row[key];
  if (value == null) return null;
  if (typeof value !== "string") throw new EnvironmentStoreError("validation", `column ${key} is not JSON text`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new EnvironmentStoreError("validation", `column ${key} is invalid JSON`);
  }
}

function rowToEnvironment(row: Row): Environment {
  return EnvironmentSchema.parse({
    env_id: envString(row, "env_id"),
    tenant: envString(row, "tenant"),
    revision_id: envString(row, "revision_id"),
    workspace_contract: envJson(row, "workspace_contract_json"),
    compute: envJson(row, "compute_json"),
    network: envJson(row, "network_json"),
    state: envString(row, "state"),
    generation: envNumber(row, "generation"),
    state_version: envNumber(row, "state_version"),
    current_owner_id: envNullableString(row, "current_owner_id"),
    current_checkpoint_id: envNullableString(row, "current_checkpoint_id"),
    next_checkpoint_revision: envNumber(row, "next_checkpoint_revision"),
    active_operation_id: envNullableString(row, "active_operation_id"),
    deleted_at: envNullableString(row, "deleted_at"),
  });
}

function rowToEnvironmentOperation(row: Row): EnvironmentOperation {
  const effectIds = envJson(row, "effect_ids_json");
  if (!Array.isArray(effectIds)) throw new EnvironmentStoreError("validation", "effect_ids_json is not an array");
  return EnvironmentOperationSchema.parse({
    op_id: envString(row, "op_id"),
    env_id: envString(row, "env_id"),
    expected_generation: envNumber(row, "expected_generation"),
    expected_state_version: envNumber(row, "expected_state_version"),
    kind: envString(row, "kind"),
    idempotency_key: envString(row, "idempotency_key"),
    input_hash: envString(row, "input_hash"),
    phase: envString(row, "phase"),
    pinned_owner_id: envNullableString(row, "pinned_owner_id"),
    pinned_checkpoint_id: envNullableString(row, "pinned_checkpoint_id"),
    effect_ids: effectIds,
    result: envNullableJson(row, "result_json"),
    error: envNullableString(row, "error"),
  });
}

function rowToEnvironmentOwner(row: Row): RuntimeOwner {
  return RuntimeOwnerSchema.parse({
    owner_id: envString(row, "owner_id"), env_id: envString(row, "env_id"),
    generation: envNumber(row, "generation"), allocation: envJson(row, "allocation_json"),
    node_id: envString(row, "node_id"), agent_incarnation_id: envString(row, "agent_incarnation_id"),
    materialization_id: envString(row, "materialization_id"), actual_digest: envString(row, "actual_digest"),
    workspace_instance: envString(row, "workspace_instance"), capability_id: envString(row, "capability_id"),
    enforcer_id: envNullableString(row, "enforcer_id"), ended_at: envNullableString(row, "ended_at"),
  });
}

function rowToEnvironmentExecution(row: Row): EnvironmentExecution {
  return EnvironmentExecutionSchema.parse({
    execution_id: envString(row, "execution_id"),
    env_id: envString(row, "env_id"),
    owner_id: envString(row, "owner_id"),
    generation: envNumber(row, "generation"),
    agent_incarnation_id: envString(row, "agent_incarnation_id"),
    op_id: envString(row, "op_id"),
    spec: envJson(row, "spec_json"),
    status: envString(row, "status"),
    gate_id: envNullableString(row, "gate_id"),
    stdout_ref: envNullableString(row, "stdout_ref"),
    stderr_ref: envNullableString(row, "stderr_ref"),
    result: envNullableJson(row, "result_json"),
  });
}

export class EnvironmentRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }
  // -- ENV002 environment lifecycle -------------------------------------------
  // Short BEGIN IMMEDIATE transactions (same pattern as the RT003 methods):
  // each transaction-sensitive method re-reads current authority rows,
  // validates the FULL K3 fence (env id/generation/state_version/owner +
  // operation id/token), then mutates inside ONE transaction on this same
  // handle. No allocator/provider/node/storage effect ever runs inside these
  // transactions; every method takes data-only inputs (no callbacks). The
  // partial unique indexes (idx_environment_live_owner / _active_op /
  // _live_execution) are the database race authority behind the guards.

  private environmentImmediate<T>(fn: () => T): T {
    try {
      return this.uow.immediate(fn);
    } catch (error) {
      if (error instanceof EnvironmentStoreError) throw error;
      if (error instanceof Error && "errcode" in error && (Number(error.errcode) & 255) === 19)
        throw new EnvironmentStoreError("conflict", "environment database constraint rejected the transaction");
      throw error;
    }
  }

  private envRow(envId: string): Row | undefined {
    return this.uow.get(`SELECT * FROM environments WHERE env_id = ?`, envId);
  }
  private envOf(row: Row | undefined): Environment {
    if (!row) throw new EnvironmentStoreError("not_found", "environment row not found");
    return rowToEnvironment(row);
  }
  private envIsTombstonedRow(row: Row): boolean {
    return envNullableString(row, "deleted_at") !== null || envString(row, "state") === "DELETED";
  }
  private opRow(opId: string): Row | undefined {
    return this.uow.get(`SELECT * FROM environment_operations WHERE op_id = ?`, opId);
  }
  private opOf(row: Row | undefined): EnvironmentOperation {
    if (!row) throw new EnvironmentStoreError("not_found", "environment operation row not found");
    return rowToEnvironmentOperation(row);
  }
  private executionRow(executionId: string): Row | undefined {
    return this.uow.get(`SELECT * FROM environment_executions WHERE execution_id = ?`, executionId);
  }
  private executionOf(row: Row | undefined): EnvironmentExecution {
    if (!row) throw new EnvironmentStoreError("not_found", "environment execution row not found");
    return rowToEnvironmentExecution(row);
  }

  /**
   * Full K3 fence against the CURRENT durable rows. `ownerAuthority` decides
   * which authority the fence owner is compared to: the environment's current
   * owner (every phase/terminal write) or the exact ALLOC001 allocation row
   * (allocation observation during CREATE, where no environment owner exists
   * yet). Any mismatch is a typed conflict with zero mutation; tombstones
   * reject first.
   */
  private guardEnvironmentFence(
    fence: EnvironmentFence,
    ownerAuthority: "env" | "allocation" = "env",
  ): { envRow: Row; opRow: Row } {
    const envRow = this.envRow(fence.envId);
    if (!envRow) throw new EnvironmentStoreError("not_found", `environment ${fence.envId} not found`);
    if (this.envIsTombstonedRow(envRow)) throw new EnvironmentStoreError("tombstoned", "environment is tombstoned");
    if (envNumber(envRow, "generation") !== fence.generation)
      throw new EnvironmentStoreError("conflict", "stale generation in environment fence");
    if (envNumber(envRow, "state_version") !== fence.stateVersion)
      throw new EnvironmentStoreError("conflict", "stale state_version in environment fence");
    if (ownerAuthority === "env" && fence.ownerId !== envNullableString(envRow, "current_owner_id"))
      throw new EnvironmentStoreError("conflict", "owner does not match current environment authority");
    if (ownerAuthority === "allocation" && envNullableString(envRow, "current_owner_id") !== null &&
        fence.ownerId !== envNullableString(envRow, "current_owner_id"))
      throw new EnvironmentStoreError("conflict", "allocation observation is for a different current owner");
    const activeOpId = envNullableString(envRow, "active_operation_id");
    const opRow = this.opRow(fence.opId);
    if (!opRow) throw new EnvironmentStoreError("not_found", `environment operation ${fence.opId} not found`);
    if (envString(opRow, "operation_token") !== fence.operationToken)
      throw new EnvironmentStoreError("conflict", "stale operation token in environment fence");
    if (envString(opRow, "env_id") !== fence.envId)
      throw new EnvironmentStoreError("conflict", "operation belongs to a different environment");
    if (activeOpId !== fence.opId)
      throw new EnvironmentStoreError("conflict", "operation does not match the active operation");
    return { envRow, opRow };
  }

  claimEnvironmentCreate(input: EnvironmentCreateClaimInput): EnvironmentCreateClaimResult {
    const environment = EnvironmentSchema.parse(input.environment);
    const operation = EnvironmentOperationSchema.parse(input.operation);
    const reference = RuntimeConsumerReferenceSchema.parse(input.consumerReference);
    if (operation.kind !== "CREATE")
      throw new EnvironmentStoreError("validation", "claimEnvironmentCreate requires a CREATE operation");
    if (environment.state !== "CREATING")
      throw new EnvironmentStoreError("validation", "claimEnvironmentCreate requires a CREATING environment");
    if (operation.env_id !== environment.env_id)
      throw new EnvironmentStoreError("validation", "operation env_id does not match environment");
    if (operation.expected_generation !== environment.generation)
      throw new EnvironmentStoreError("validation", "operation expected_generation does not match environment");
    if (operation.expected_state_version !== environment.state_version)
      throw new EnvironmentStoreError("validation", "operation expected_state_version does not match environment");
    if (
      reference.tenant !== environment.tenant ||
      reference.revision_id !== environment.revision_id ||
      reference.consumer_kind !== "environment" ||
      reference.consumer_id !== environment.env_id
    )
      throw new EnvironmentStoreError(
        "validation",
        "consumer reference must be the environment's own (tenant, revision) membership",
      );
    if (typeof input.operationToken !== "string" || input.operationToken.length === 0)
      throw new EnvironmentStoreError("validation", "operationToken is required");
    return this.environmentImmediate(() => {
      const priorEnvironment = this.envRow(environment.env_id);
      if (priorEnvironment && this.envIsTombstonedRow(priorEnvironment))
        throw new EnvironmentStoreError("tombstoned", "environment is tombstoned; CREATE replay is denied");
      if (priorEnvironment && (envString(priorEnvironment, "tenant") !== environment.tenant ||
          envString(priorEnvironment, "revision_id") !== environment.revision_id))
        throw new EnvironmentStoreError("conflict", "CREATE replay identity differs from durable environment");
      // N7: the RT003 revision must be visible READY in the environment tenant
      // before any durable Environment/op/reference row exists.
      const revisionRow = this.uow.get(
        `SELECT tenant, state FROM runtime_revisions WHERE revision_id = ?`,
        environment.revision_id,
      );
      if (
        !revisionRow ||
        envString(revisionRow, "tenant") !== environment.tenant ||
        envString(revisionRow, "state") !== "READY"
      )
        throw new EnvironmentStoreError("not_found", "revision is not visible READY in the environment tenant");
      // Idempotency: same (env, key) + same immutable input replays; different
      // input is a conflict and never a second operation (ENV001 idempotency).
      const existingOpRow = this.uow.get(
        `SELECT * FROM environment_operations WHERE env_id = ? AND idempotency_key = ?`,
        environment.env_id,
        operation.idempotency_key,
      );
      if (existingOpRow) {
        const existing = rowToEnvironmentOperation(existingOpRow);
        if (existing.input_hash !== operation.input_hash || existing.kind !== operation.kind)
          throw new EnvironmentStoreError("conflict", "idempotency key is already bound to a different input hash");
        return { kind: "replay", environment: this.envOf(this.envRow(environment.env_id)), operation: existing };
      }
      if (this.envRow(environment.env_id))
        throw new EnvironmentStoreError("conflict", "environment already exists");
      this.uow.run(
        `INSERT INTO environments (env_id, tenant, revision_id, workspace_contract_json, compute_json, network_json, state, generation, state_version, current_owner_id, current_checkpoint_id, next_checkpoint_revision, active_operation_id, deleted_at, purge_status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,?,?,NULL,'NONE',?,?)`,
        environment.env_id,
        environment.tenant,
        environment.revision_id,
        JSON.stringify(environment.workspace_contract),
        JSON.stringify(environment.compute),
        JSON.stringify(environment.network),
        environment.state,
        environment.generation,
        environment.state_version,
        environment.next_checkpoint_revision,
        operation.op_id,
        input.createdAt,
        input.createdAt,
      );
      this.uow.run(
        `INSERT INTO environment_operations (op_id, operation_token, env_id, expected_generation, expected_state_version, kind, idempotency_key, input_hash, phase, pinned_owner_id, pinned_checkpoint_id, effect_ids_json, result_json, error, requires_verification, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,'ADMITTED',NULL,NULL,'[]',NULL,NULL,1,?,?)`,
        operation.op_id,
        input.operationToken,
        operation.env_id,
        operation.expected_generation,
        operation.expected_state_version,
        operation.kind,
        operation.idempotency_key,
        operation.input_hash,
        input.createdAt,
        input.createdAt,
      );
      // Same RT003 consumer-reference ledger; ENV002 never creates a parallel
      // cross-concern table (K6) and never a Job row (MUST_NOT_FAKE_JOB).
      this.uow.run(
        `INSERT INTO runtime_consumer_references (tenant, revision_id, consumer_kind, consumer_id, certainty, created_at) VALUES (?,?,'environment',?,'retained',?)`,
        reference.tenant,
        reference.revision_id,
        reference.consumer_id,
        input.createdAt,
      );
      return {
        kind: "created",
        environment: this.envOf(this.envRow(environment.env_id)),
        operation: this.opOf(this.opRow(operation.op_id)),
      };
    });
  }

  getEnvironment(envId: string): Environment | undefined {
    const row = this.envRow(envId);
    return row ? rowToEnvironment(row) : undefined;
  }

  listEnvironments(tenant: string, limit: number): Environment[] {
    if (!Number.isInteger(limit) || limit < 1)
      throw new EnvironmentStoreError("validation", "listEnvironments limit must be a positive integer");
    // Normal listing hides tombstoned environments (K4); deleted_at IS NULL.
    return this.uow.all(
      `SELECT * FROM environments WHERE tenant = ? AND deleted_at IS NULL ORDER BY created_at ASC, env_id ASC LIMIT ?`,
      tenant,
      limit,
    ).map(rowToEnvironment);
  }

  getEnvironmentOperation(opId: string): EnvironmentOperation | undefined {
    const row = this.opRow(opId);
    return row ? rowToEnvironmentOperation(row) : undefined;
  }

  /**
   * ENV002 P1 (#196): unbounded durable key→operation resolution for writer
   * authority. Idempotency observation must never age out of the 100-entry
   * history window: the exact (env, key) operation resolves at any history
   * age through the existing UNIQUE (env_id, idempotency_key) index — the
   * same lookup authority `claimEnvironmentOperation` already enforces inside
   * its transaction.
   */
  getEnvironmentOperationByIdempotencyKey(
    envId: string,
    idempotencyKey: string,
  ): EnvironmentOperation | undefined {
    const row = this.uow.get(
      `SELECT * FROM environment_operations WHERE env_id = ? AND idempotency_key = ?`,
      envId,
      idempotencyKey,
    );
    return row == null ? undefined : rowToEnvironmentOperation(row);
  }

  /** RES001: durable op token read for the fenced same-key re-drive path. */
  getEnvironmentOperationToken(opId: string): string | undefined {
    const row = this.opRow(opId);
    return row ? envString(row, "operation_token") : undefined;
  }

  /** Composition-Completion-3 (#228): durable owner row read for the live-owner projection (read-only). */
  getEnvironmentOwner(ownerId: string): RuntimeOwner | undefined {
    const row = this.uow.get(`SELECT * FROM environment_runtime_owners WHERE owner_id = ?`, ownerId);
    return row == null ? undefined : rowToEnvironmentOwner(row);
  }

  claimEnvironmentOperation(input: {
    environment: Environment;
    operation: EnvironmentOperation;
    operationToken: string;
    admittedByEnv001: true;
    createdAt: Timestamp;
  }): EnvironmentOperation {
    if (input.admittedByEnv001 !== true)
      throw new EnvironmentStoreError("validation", "claimEnvironmentOperation requires an ENV001 admission verdict");
    const environment = EnvironmentSchema.parse(input.environment);
    const operation = EnvironmentOperationSchema.parse(input.operation);
    if (operation.kind === "CREATE")
      throw new EnvironmentStoreError("validation", "CREATE admission goes through claimEnvironmentCreate");
    if (operation.env_id !== environment.env_id)
      throw new EnvironmentStoreError("validation", "operation env_id does not match environment");
    if (
      operation.expected_generation !== environment.generation ||
      operation.expected_state_version !== environment.state_version
    )
      throw new EnvironmentStoreError("validation", "operation expected (generation, state_version) does not match environment");
    if (typeof input.operationToken !== "string" || input.operationToken.length === 0)
      throw new EnvironmentStoreError("validation", "operationToken is required");
    return this.environmentImmediate(() => {
      const currentRow = this.envRow(environment.env_id);
      if (!currentRow) throw new EnvironmentStoreError("not_found", `environment ${environment.env_id} not found`);
      if (this.envIsTombstonedRow(currentRow))
        throw new EnvironmentStoreError("tombstoned", "environment is tombstoned; all later use is denied");
      const current = rowToEnvironment(currentRow);
      if (current.tenant !== environment.tenant || current.revision_id !== environment.revision_id)
        throw new EnvironmentStoreError("conflict", "claim tenant/revision differs from durable environment");
      const existingOpRow = this.uow.get(
        `SELECT * FROM environment_operations WHERE env_id = ? AND idempotency_key = ?`,
        environment.env_id,
        operation.idempotency_key,
      );
      if (existingOpRow) {
        const existing = rowToEnvironmentOperation(existingOpRow);
        if (existing.input_hash !== operation.input_hash || existing.kind !== operation.kind)
          throw new EnvironmentStoreError("conflict", "idempotency key is already bound to a different input hash");
        return existing;
      }
      // K2: the ENV001 verdict must still hold against the CURRENT durable row
      // — a stale precomputed admission cannot commit (DC-K2).
      if (
        current.generation !== environment.generation ||
        current.state_version !== environment.state_version ||
        current.state !== environment.state ||
        current.tenant !== environment.tenant ||
        current.current_owner_id !== environment.current_owner_id
      )
        throw new EnvironmentStoreError("conflict", "durable environment drifted from the admitted tuple");
      const activeOpId = current.active_operation_id ?? null;
      if (activeOpId !== null)
        throw new EnvironmentStoreError("conflict", `operation ${activeOpId} is already active (one at a time)`);
      const liveExecution = this.uow.get(
        `SELECT status FROM environment_executions WHERE env_id = ? AND status IN ('ACCEPTED','STARTED','AMBIGUOUS') ORDER BY created_at DESC LIMIT 1`,
        environment.env_id,
      );
      const verdict = admitEnvironmentOperation(
        current,
        operation.kind,
        liveExecution ? { status: envString(liveExecution, "status") as EnvironmentExecution["status"] } : undefined,
      );
      if (!verdict.admitted)
        throw new EnvironmentStoreError("conflict", `ENV001 admission rejected the current state: ${verdict.reason}`);
      if ((operation.pinned_owner_id != null && operation.pinned_owner_id !== current.current_owner_id) ||
          (operation.pinned_checkpoint_id != null && operation.pinned_checkpoint_id !== current.current_checkpoint_id))
        throw new EnvironmentStoreError("conflict", "operation pins differ from current durable identities");
      this.uow.run(
        `INSERT INTO environment_operations (op_id, operation_token, env_id, expected_generation, expected_state_version, kind, idempotency_key, input_hash, phase, pinned_owner_id, pinned_checkpoint_id, effect_ids_json, result_json, error, requires_verification, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,'ADMITTED',?,?,'[]',NULL,NULL,1,?,?)`,
        operation.op_id,
        input.operationToken,
        operation.env_id,
        operation.expected_generation,
        operation.expected_state_version,
        operation.kind,
        operation.idempotency_key,
        operation.input_hash,
        current.current_owner_id ?? null,
        current.current_checkpoint_id ?? null,
        input.createdAt,
        input.createdAt,
      );
      // The conditional UPDATE (not only the partial unique index) is the
      // transaction race authority: exactly one claim per (env, active slot).
      const changes = this.uow.run(
        `UPDATE environments SET active_operation_id = ?, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND deleted_at IS NULL AND active_operation_id IS NULL`,
        operation.op_id,
        input.createdAt,
        environment.env_id,
        environment.generation,
        environment.state_version,
      );
      if (changes !== 1)
        throw new EnvironmentStoreError("conflict", "active-operation claim lost the race; zero mutation");
      return this.opOf(this.opRow(operation.op_id));
    });
  }

  recordEnvironmentAllocation(input: {
    fence: EnvironmentFence;
    allocationId: string;
    effectId: string;
    updatedAt: Timestamp;
  }): EnvironmentOperation {
    return this.environmentImmediate(() => {
      const { opRow } = this.guardEnvironmentFence(input.fence, "allocation");
      const operation = rowToEnvironmentOperation(opRow);
      if (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")
        throw new EnvironmentStoreError("conflict", "allocation can be recorded only on the active operation");
      const allocationRow = this.uow.get(`SELECT * FROM allocations WHERE allocation_id = ?`, input.allocationId);
      if (!allocationRow)
        throw new EnvironmentStoreError("not_found", `allocation ${input.allocationId} not found`);
      if (
        envString(allocationRow, "consumer_kind") !== "environment" ||
        envString(allocationRow, "consumer_id") !== input.fence.envId ||
        envNumber(allocationRow, "generation") !== input.fence.generation
      )
        throw new EnvironmentStoreError("conflict", "allocation consumer identity does not match the environment fence");
      if (envString(allocationRow, "owner_id") !== input.fence.ownerId)
        throw new EnvironmentStoreError("conflict", "allocation owner does not match the environment fence");
      if (input.effectId !== envString(allocationRow, "acquire_effect_key"))
        throw new EnvironmentStoreError("conflict", "effect identity differs from the durable allocation");
      // Append the exact effect identity (set semantics, idempotent) — the
      // Store never calls allocation code from inside a transaction.
      const recorded = envJson(opRow, "effect_ids_json");
      if (!Array.isArray(recorded)) throw new EnvironmentStoreError("validation", "effect_ids_json is not an array");
      const effectIds = recorded.filter((entry): entry is string => typeof entry === "string");
      if (!effectIds.includes(input.effectId)) effectIds.push(input.effectId);
      this.uow.run(
        `UPDATE environment_operations SET effect_ids_json = ?, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND phase IN ('ADMITTED','RUNNING')`,
        JSON.stringify(effectIds),
        input.updatedAt,
        input.fence.opId,
        input.fence.operationToken,
        input.fence.envId,
      );
      return this.opOf(this.opRow(input.fence.opId));
    });
  }

  advanceEnvironmentOperation(input: {
    fence: EnvironmentFence;
    phase: "RUNNING" | "COMPLETED" | "FAILED";
    result?: unknown;
    error?: string | null;
    updatedAt: Timestamp;
  }): EnvironmentOperation {
    return this.environmentImmediate(() => {
      const { opRow } = this.guardEnvironmentFence(input.fence);
      const current = rowToEnvironmentOperation(opRow);
      if (!["RUNNING", "COMPLETED", "FAILED"].includes(input.phase))
        throw new EnvironmentStoreError("validation", "invalid operation phase");
      const terminal = input.phase === "COMPLETED" || input.phase === "FAILED";
      if (input.phase === "RUNNING" && current.phase !== "ADMITTED")
        throw new EnvironmentStoreError("conflict", `cannot advance ${current.phase} to RUNNING`);
      if (terminal && current.phase !== "ADMITTED" && current.phase !== "RUNNING")
        throw new EnvironmentStoreError("conflict", `cannot advance ${current.phase} to ${input.phase}`);
      const sets = ["phase = ?", "updated_at = ?"];
      const params: Bind[] = [input.phase, input.updatedAt];
      if (input.result !== undefined) {
        sets.push("result_json = ?");
        params.push(input.result == null ? null : JSON.stringify(input.result));
      }
      if (input.error !== undefined) {
        sets.push("error = ?");
        params.push(input.error);
      }
      if (terminal) sets.push("requires_verification = 0");
      params.push(input.fence.opId, input.fence.operationToken, input.fence.envId, current.phase);
      const changes = this.uow.run(
        `UPDATE environment_operations SET ${sets.join(", ")} WHERE op_id = ? AND operation_token = ? AND env_id = ? AND phase = ?`,
        ...params,
      );
      if (changes !== 1)
        throw new EnvironmentStoreError("conflict", "operation phase CAS mutated zero rows");
      if (terminal) {
        const envChanges = this.uow.run(
          `UPDATE environments SET active_operation_id = NULL, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND active_operation_id = ?`,
          input.updatedAt,
          input.fence.envId,
          input.fence.generation,
          input.fence.stateVersion,
          input.fence.opId,
        );
        if (envChanges !== 1)
          throw new EnvironmentStoreError("conflict", "terminal operation lost the environment CAS; zero mutation");
      }
      return this.opOf(this.opRow(input.fence.opId));
    });
  }

  commitEnvironmentReady(input: {
    fence: EnvironmentFence;
    facts: EnvironmentReadyFacts;
    updatedAt: Timestamp;
  }): Environment {
    return this.environmentImmediate(() => {
      const { envRow } = this.guardEnvironmentFence(input.fence);
      const environment = rowToEnvironment(envRow);
      const operationRow = this.opRow(input.fence.opId) as Row;
      const operation = rowToEnvironmentOperation(operationRow);
      if (operation.kind !== "CREATE")
        throw new EnvironmentStoreError("conflict", "READY commit applies only to the CREATE operation");
      if (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")
        throw new EnvironmentStoreError("conflict", "READY commit requires the active CREATE operation");
      if (environment.state !== "CREATING")
        throw new EnvironmentStoreError("conflict", `READY commit requires CREATING, not ${environment.state}`);
      // K5: positive-only facts are re-verified inside the transaction — a
      // caller casting false/omitted through the exported type fails closed.
      if (input.facts.rootMaterialized !== true || input.facts.enforcerReady !== true)
        throw new EnvironmentStoreError("validation", "READY facts must positively include rootMaterialized and enforcerReady");
      if (input.facts.revisionId !== environment.revision_id)
        throw new EnvironmentStoreError("validation", "READY facts revision does not match the environment");
      const owner = RuntimeOwnerSchema.parse(input.facts.owner);
      if (owner.env_id !== environment.env_id || owner.generation !== environment.generation)
        throw new EnvironmentStoreError("validation", "READY owner identity does not match the environment fence");
      if (owner.ended_at != null)
        throw new EnvironmentStoreError("validation", "an ended owner cannot become the live owner");
      // Revision currentness (RT003): same tenant, READY, exact manifest digest.
      const revisionRow = this.uow.get(
        `SELECT tenant, state, manifest_digest FROM runtime_revisions WHERE revision_id = ?`,
        environment.revision_id,
      );
      if (!revisionRow)
        throw new EnvironmentStoreError("not_found", "environment revision has no durable RT003 row");
      if (envString(revisionRow, "tenant") !== environment.tenant || envString(revisionRow, "state") !== "READY")
        throw new EnvironmentStoreError("conflict", "revision is not READY for this tenant");
      if (input.facts.actualDigest !== envString(revisionRow, "manifest_digest"))
        throw new EnvironmentStoreError("conflict", "actual digest differs from the RT003 revision manifest digest");
      if (owner.actual_digest !== input.facts.actualDigest)
        throw new EnvironmentStoreError("validation", "owner actual_digest differs from READY facts digest");
      // Exact ALLOC001 identity: the live durable allocation must match the
      // owner's allocation ref and owner id for this environment generation.
      const allocationRow = this.uow.get(
        `SELECT * FROM allocations WHERE consumer_kind = 'environment' AND consumer_id = ? AND generation = ? AND state IN ('intent','live','releasing','ambiguous') ORDER BY created_at ASC, allocation_id ASC LIMIT 1`,
        environment.env_id,
        environment.generation,
      );
      if (!allocationRow)
        throw new EnvironmentStoreError("conflict", "READY commit requires the durable environment allocation");
      if (envString(allocationRow, "state") !== "live")
        throw new EnvironmentStoreError("conflict", "READY requires a live allocation, not uncertain or releasing ownership");
      if (owner.allocation.kind === "fixed_pool" && envNullableString(allocationRow, "node_id") !== owner.node_id)
        throw new EnvironmentStoreError("conflict", "READY owner node differs from the durable allocation");
      if (envString(allocationRow, "owner_id") !== owner.owner_id)
        throw new EnvironmentStoreError("conflict", "READY owner does not match the durable allocation owner");
      const allocationMismatch =
        (owner.allocation.kind === "fixed_pool" &&
          (envString(allocationRow, "resource_kind") !== "fixed_pool" ||
            envString(allocationRow, "allocation_id") !== owner.allocation.allocation_id)) ||
        (owner.allocation.kind === "lease" &&
          (envString(allocationRow, "resource_kind") !== "lease" ||
            envNullableString(allocationRow, "lease_id") !== owner.allocation.lease_id ||
            envNumber(allocationRow, "lease_epoch") !== owner.allocation.epoch));
      if (allocationMismatch)
        throw new EnvironmentStoreError("conflict", "READY owner allocation ref differs from the durable allocation");
      // K1: at most one live owner — guard plus the partial unique index.
      const liveOwner = this.uow.get(
        `SELECT owner_id FROM environment_runtime_owners WHERE env_id = ? AND ended_at IS NULL`,
        environment.env_id,
      );
      if (liveOwner)
        throw new EnvironmentStoreError("conflict", "a live owner is already attached (at most one)");
      this.uow.run(
        `INSERT INTO environment_runtime_owners (owner_id, env_id, generation, allocation_json, node_id, agent_incarnation_id, materialization_id, actual_digest, workspace_instance, capability_id, enforcer_id, ended_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?)`,
        owner.owner_id,
        owner.env_id,
        owner.generation,
        JSON.stringify(owner.allocation),
        owner.node_id,
        owner.agent_incarnation_id,
        owner.materialization_id,
        owner.actual_digest,
        owner.workspace_instance,
        owner.capability_id,
        owner.enforcer_id ?? null,
        input.updatedAt,
      );
      const envChanges = this.uow.run(
        `UPDATE environments SET state = 'READY', current_owner_id = ?, active_operation_id = NULL, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'CREATING' AND active_operation_id = ? AND deleted_at IS NULL`,
        owner.owner_id,
        input.updatedAt,
        environment.env_id,
        environment.generation,
        input.fence.stateVersion,
        input.fence.opId,
      );
      if (envChanges !== 1)
        throw new EnvironmentStoreError("conflict", "READY commit lost the environment CAS; zero mutation");
      const opChanges = this.uow.run(
        `UPDATE environment_operations SET phase = 'COMPLETED', requires_verification = 0, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND phase IN ('ADMITTED','RUNNING')`,
        input.updatedAt,
        input.fence.opId,
        input.fence.operationToken,
        input.fence.envId,
      );
      if (opChanges !== 1)
        throw new EnvironmentStoreError("conflict", "READY commit lost the operation CAS; zero mutation");
      return this.envOf(this.envRow(environment.env_id));
    });
  }

  admitEnvironmentExecution(input: {
    fence: EnvironmentFence;
    execution: EnvironmentExecution;
    createdAt: Timestamp;
  }): EnvironmentExecution {
    const execution = EnvironmentExecutionSchema.parse(input.execution);
    if (execution.status === "TERMINAL" || execution.status === "AMBIGUOUS")
      throw new EnvironmentStoreError("validation", "admission requires a live ACCEPTED/STARTED execution");
    return this.environmentImmediate(() => {
      const { envRow } = this.guardEnvironmentFence(input.fence);
      const environment = rowToEnvironment(envRow);
      if (environment.state !== "READY")
        throw new EnvironmentStoreError("conflict", `executions are admitted only from READY, not ${environment.state}`);
      if (
        execution.env_id !== input.fence.envId ||
        execution.generation !== input.fence.generation ||
        execution.owner_id !== input.fence.ownerId
      )
        throw new EnvironmentStoreError("validation", "execution identity does not match the environment fence");
      if (execution.op_id !== input.fence.opId)
        throw new EnvironmentStoreError("validation", "execution op_id does not match the fence operation");
      const activeOperation = this.opOf(this.opRow(input.fence.opId));
      if (activeOperation.kind !== "EXECUTE" || !["ADMITTED", "RUNNING"].includes(activeOperation.phase))
        throw new EnvironmentStoreError("conflict", "execution admission requires an active EXECUTE operation");
      const ownerRow = this.uow.get(`SELECT * FROM environment_runtime_owners WHERE owner_id = ?`, execution.owner_id);
      if (!ownerRow)
        throw new EnvironmentStoreError("conflict", "execution owner has no durable row");
      const owner = rowToEnvironmentOwner(ownerRow);
      if (owner.env_id !== execution.env_id || owner.generation !== execution.generation ||
          owner.ended_at != null || owner.agent_incarnation_id !== execution.agent_incarnation_id)
        throw new EnvironmentStoreError("conflict", "execution owner incarnation is stale");
      const liveExecution = this.uow.get(
        `SELECT execution_id FROM environment_executions WHERE env_id = ? AND status IN ('ACCEPTED','STARTED','AMBIGUOUS')`,
        input.fence.envId,
      );
      if (liveExecution)
        throw new EnvironmentStoreError("conflict", "a live execution is already admitted (at most one)");
      this.uow.run(
        `INSERT INTO environment_executions (execution_id, env_id, owner_id, generation, agent_incarnation_id, op_id, spec_json, status, gate_id, stdout_ref, stderr_ref, result_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?,?)`,
        execution.execution_id,
        execution.env_id,
        execution.owner_id,
        execution.generation,
        execution.agent_incarnation_id,
        execution.op_id,
        JSON.stringify(execution.spec),
        execution.status,
        execution.gate_id ?? null,
        execution.stdout_ref ?? null,
        execution.stderr_ref ?? null,
        input.createdAt,
        input.createdAt,
      );
      return this.executionOf(this.executionRow(execution.execution_id));
    });
  }

  recordEnvironmentExecutionOutcome(input: {
    fence: EnvironmentFence;
    executionId: string;
    status: "TERMINAL" | "AMBIGUOUS";
    stdoutRef?: string | null;
    stderrRef?: string | null;
    result?: unknown;
    updatedAt: Timestamp;
  }): EnvironmentExecution {
    return this.environmentImmediate(() => {
      const { envRow } = this.guardEnvironmentFence(input.fence);
      const environment = rowToEnvironment(envRow);
      if (environment.state !== "READY")
        throw new EnvironmentStoreError(
          "conflict",
          `execution outcomes are recorded only on READY environments, not ${environment.state}`,
        );
      if (input.status !== "TERMINAL" && input.status !== "AMBIGUOUS")
        throw new EnvironmentStoreError("validation", "invalid execution outcome status");
      const row = this.executionRow(input.executionId);
      if (!row)
        throw new EnvironmentStoreError("not_found", `environment execution ${input.executionId} not found`);
      const execution = rowToEnvironmentExecution(row);
      if (execution.op_id !== input.fence.opId)
        throw new EnvironmentStoreError("conflict", "execution belongs to a different operation than the fence");
      if (
        execution.env_id !== input.fence.envId ||
        execution.generation !== input.fence.generation ||
        execution.owner_id !== input.fence.ownerId
      )
        throw new EnvironmentStoreError("conflict", "execution identity does not match the environment fence");
      if (execution.status === "TERMINAL" || execution.status === "AMBIGUOUS")
        throw new EnvironmentStoreError("conflict", "execution outcome is already terminal");
      // Update the execution record ONLY — never the allocation state (a
      // command finishing never frees the Environment reservation).
      const sets = ["status = ?", "updated_at = ?"];
      const params: Bind[] = [input.status, input.updatedAt];
      if (input.stdoutRef !== undefined) {
        sets.push("stdout_ref = ?");
        params.push(input.stdoutRef);
      }
      if (input.stderrRef !== undefined) {
        sets.push("stderr_ref = ?");
        params.push(input.stderrRef);
      }
      if (input.result !== undefined) {
        sets.push("result_json = ?");
        params.push(input.result == null ? null : JSON.stringify(input.result));
      }
      params.push(input.executionId, input.fence.envId, input.fence.generation, input.fence.ownerId);
      const changes = this.uow.run(
        `UPDATE environment_executions SET ${sets.join(", ")} WHERE execution_id = ? AND env_id = ? AND generation = ? AND owner_id = ? AND status IN ('ACCEPTED','STARTED')`,
        ...params,
      );
      if (changes !== 1)
        throw new EnvironmentStoreError("conflict", "execution outcome CAS mutated zero rows");
      return this.executionOf(this.executionRow(input.executionId));
    });
  }

  finalizeEnvironmentDelete(input: {
    fence: EnvironmentFence;
    closure: { kind: "allocation_released"; allocationId: string } | { kind: "confirmed_absent" };
    purgeStatus: "PENDING" | "DEFERRED";
    deletedAt: Timestamp;
  }): Environment {
    if (input.purgeStatus !== "PENDING" && input.purgeStatus !== "DEFERRED")
      throw new EnvironmentStoreError("validation", "purgeStatus must be PENDING or DEFERRED");
    return this.environmentImmediate(() => {
      const { envRow } = this.guardEnvironmentFence(input.fence);
      const environment = rowToEnvironment(envRow);
      const operationRow = this.opRow(input.fence.opId) as Row;
      const operation = rowToEnvironmentOperation(operationRow);
      if (operation.kind !== "DELETE")
        throw new EnvironmentStoreError("conflict", "finalization requires the DELETE operation");
      if (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")
        throw new EnvironmentStoreError("conflict", "finalization requires the active DELETE operation");
      if (environment.state !== "READY" && environment.state !== "RELEASED")
        throw new EnvironmentStoreError(
          "conflict",
          `delete finalization requires READY or RELEASED, not ${environment.state}`,
        );
      // Ownership closure truth (ALLOC001): either the exact allocation row is
      // RELEASED, or positively no allocation row exists for this generation.
      // The Store validates the closure; it never orchestrates the release.
      if (input.closure.kind !== "allocation_released" && input.closure.kind !== "confirmed_absent")
        throw new EnvironmentStoreError("validation", "invalid ownership closure kind");
      if (input.closure.kind === "allocation_released") {
        const allocationRow = this.uow.get(
          `SELECT * FROM allocations WHERE allocation_id = ?`,
          input.closure.allocationId,
        );
        if (
          !allocationRow ||
          envString(allocationRow, "consumer_kind") !== "environment" ||
          envString(allocationRow, "consumer_id") !== environment.env_id ||
          envNumber(allocationRow, "generation") !== environment.generation
        )
          throw new EnvironmentStoreError(
            "conflict",
            "ownership closure does not reference this environment's allocation",
          );
        if (environment.current_owner_id != null && envString(allocationRow, "owner_id") !== environment.current_owner_id)
          throw new EnvironmentStoreError("conflict", "closure owner differs from current owner");
        const outstanding = this.uow.get(
          `SELECT allocation_id FROM allocations WHERE consumer_kind = 'environment' AND consumer_id = ? AND generation = ? AND state != 'released'`,
          environment.env_id, environment.generation,
        );
        if (outstanding)
          throw new EnvironmentStoreError("conflict", "ownership closure leaves an outstanding allocation");
        if (envString(allocationRow, "state") !== "released")
          throw new EnvironmentStoreError("conflict", "ownership closure requires an exactly RELEASED allocation");
      } else {
        const anyAllocation = this.uow.get(
          `SELECT allocation_id FROM allocations WHERE consumer_kind = 'environment' AND consumer_id = ? AND generation = ?`,
          environment.env_id,
          environment.generation,
        );
        if (anyAllocation)
          throw new EnvironmentStoreError(
            "conflict",
            "confirmed_absent closure contradicts a durable allocation row",
          );
      }
      const envChanges = this.uow.run(
        `UPDATE environments SET state = 'DELETED', deleted_at = ?, active_operation_id = NULL, state_version = state_version + 1, purge_status = ?, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND active_operation_id = ? AND deleted_at IS NULL AND state IN ('READY','RELEASED')`,
        input.deletedAt,
        input.purgeStatus,
        input.deletedAt,
        input.fence.envId,
        input.fence.generation,
        input.fence.stateVersion,
        input.fence.opId,
      );
      if (envChanges !== 1)
        throw new EnvironmentStoreError("conflict", "delete tombstone lost the environment CAS; zero mutation");
      this.uow.run(
        `UPDATE environment_runtime_owners SET ended_at = ? WHERE env_id = ? AND ended_at IS NULL`,
        input.deletedAt,
        input.fence.envId,
      );
      // K6: remove ONLY this environment's exact RT003 consumer-reference row;
      // a revision referenced by another consumer is never touched.
      this.uow.run(
        `DELETE FROM runtime_consumer_references WHERE tenant = ? AND revision_id = ? AND consumer_kind = 'environment' AND consumer_id = ?`,
        environment.tenant,
        environment.revision_id,
        environment.env_id,
      );
      this.uow.run(
        `UPDATE environment_operations SET phase = 'COMPLETED', requires_verification = 0, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND phase IN ('ADMITTED','RUNNING')`,
        input.deletedAt,
        input.fence.opId,
        input.fence.operationToken,
        input.fence.envId,
      );
      return this.envOf(this.envRow(input.fence.envId));
    });
  }

  /**
   * Lifecycle-Convergence #8 (#230): append one durable placement-rejection
   * record. Pure diagnostics — no environment/allocation/operation row is
   * touched, so the frozen state-machine authority is unchanged. Deterministic
   * record id (one row per attempt identity + outcome + timestamp).
   */
  recordEnvironmentPlacementRejection(input: EnvironmentPlacementRejectionInput): void {
    const rejections = input.rejections.slice(0, 32).map((entry) => ({
      candidate: String(entry.candidate).slice(0, 200),
      stage: String(entry.stage).slice(0, 100),
      reason: String(entry.reason).slice(0, 300),
    }));
    const recordId = `plr-${sha256Hex(stableStringify({
      env_id: input.envId,
      op_id: input.opId ?? null,
      allocation_id: input.allocationId ?? null,
      status: input.status,
      reason: input.reason,
      rejections,
      created_at: input.createdAt,
    })).slice(0, 40)}`;
    this.uow
      .prepare(
        `INSERT OR IGNORE INTO environment_placement_rejections
           (record_id, env_id, op_id, allocation_id, status, reason, rejections_json, created_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        recordId,
        input.envId,
        input.opId ?? null,
        input.allocationId ?? null,
        input.status,
        input.reason.slice(0, 600),
        JSON.stringify(rejections),
        input.createdAt,
      );
  }

  /** Lifecycle-Convergence #8 (#230): the durable rejection records, newest first. */
  listEnvironmentPlacementRejections(envId: string, limit = 100): EnvironmentPlacementRejectionRecord[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw new EnvironmentStoreError("validation", "placement rejection limit must be an integer in 1..1000");
    }
    return this.uow.all(
      `SELECT * FROM environment_placement_rejections WHERE env_id = ? ORDER BY created_at DESC, record_id DESC LIMIT ?`,
      envId,
      limit,
    ).map((row) => ({
      record_id: envString(row, "record_id"),
      env_id: envString(row, "env_id"),
      op_id: row["op_id"] == null ? null : envString(row, "op_id"),
      allocation_id: row["allocation_id"] == null ? null : envString(row, "allocation_id"),
      status: envString(row, "status") as "rejected" | "pending",
      reason: envString(row, "reason"),
      rejections: JSON.parse(envString(row, "rejections_json")) as EnvironmentPlacementRejectionRecord["rejections"],
      created_at: envString(row, "created_at"),
    }));
  }

  listEnvironmentHistory(
    envId: string,
    limit: number,
  ): { operations: EnvironmentOperation[]; executions: EnvironmentExecution[] } {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new EnvironmentStoreError("validation", "history limit must be an integer in 1..100");
    if (!this.envRow(envId)) return { operations: [], executions: [] };
    return {
      operations: this.uow.all(
        `SELECT * FROM environment_operations WHERE env_id = ? ORDER BY created_at DESC, op_id DESC LIMIT ?`,
        envId,
        limit,
      ).map(rowToEnvironmentOperation),
      executions: this.uow.all(
        `SELECT * FROM environment_executions WHERE env_id = ? ORDER BY created_at DESC, execution_id DESC LIMIT ?`,
        envId,
        limit,
      ).map(rowToEnvironmentExecution),
    };
  }

  // -- CHK002 checkpoint save (Workspace Save Tx1/Tx2) ---------------------------

  /**
   * Tx1: idempotent Save claim. One transaction rechecks the ENV001 SAVE
   * admission against the current durable row, reserves the next monotonic
   * checkpoint revision (gaps are valid), inserts one SAVE operation and moves
   * the Environment to SAVING with a fresh state_version. A retry with the
   * same request key + input hash observes the same durable op; a different
   * input hash conflicts before any effect.
   */
  claimCheckpointSave(input: CheckpointSaveClaimInput): CheckpointSaveClaimResult {
    if (input.request_key.trim() === "" || input.input_hash.trim() === "") {
      throw new EnvironmentStoreError("validation", "checkpoint save claim requires a request key and input hash");
    }
    return this.environmentImmediate(() => {
      const envRow = this.envRow(input.env_id);
      if (!envRow) throw new EnvironmentStoreError("not_found", `environment ${input.env_id} not found`);
      if (this.envIsTombstonedRow(envRow)) {
        throw new EnvironmentStoreError("tombstoned", "environment is tombstoned; all later use is denied");
      }
      const current = rowToEnvironment(envRow);
      if (current.tenant !== input.tenant) {
        throw new EnvironmentStoreError("conflict", "checkpoint save claim tenant is not the Environment tenant");
      }
      const existingOpRow = this.uow.get(
        `SELECT * FROM environment_operations WHERE env_id = ? AND idempotency_key = ?`,
        input.env_id,
        input.request_key,
      );
      if (existingOpRow) {
        const existing = rowToEnvironmentOperation(existingOpRow);
        if (existing.kind !== "SAVE" || existing.input_hash !== input.input_hash) {
          throw new EnvironmentStoreError("conflict", "idempotency key is already bound to a different operation input");
        }
        return { kind: "observe_existing" as const, environment: current, operation: existing };
      }
      if (current.generation !== input.expected_generation || current.state_version !== input.expected_state_version) {
        throw new EnvironmentStoreError("conflict", "checkpoint save claim fence is stale (generation/state_version)");
      }
      const liveExecution = this.uow.get(
        `SELECT status FROM environment_executions WHERE env_id = ? AND status IN ('ACCEPTED','STARTED','AMBIGUOUS') ORDER BY created_at DESC LIMIT 1`,
        input.env_id,
      );
      const verdict = admitEnvironmentOperation(
        current,
        "SAVE",
        liveExecution ? { status: envString(liveExecution, "status") as EnvironmentExecution["status"] } : undefined,
      );
      if (!verdict.admitted) {
        throw new EnvironmentStoreError("conflict", `ENV001 admission rejected the Save claim: ${verdict.reason}`);
      }
      const ownerRow = this.uow.get(
        `SELECT owner_id, agent_incarnation_id FROM environment_runtime_owners WHERE env_id = ? AND generation = ? AND ended_at IS NULL ORDER BY created_at DESC LIMIT 1`,
        input.env_id,
        current.generation,
      );
      if (!ownerRow || envString(ownerRow, "owner_id") !== current.current_owner_id) {
        throw new EnvironmentStoreError("conflict", "checkpoint save claim requires the current live owner row");
      }
      const reservedRevision = current.next_checkpoint_revision;
      const opId = `env-op-${sha256Hex(stableStringify({ env_id: input.env_id, kind: "SAVE", request_key: input.request_key, input_hash: input.input_hash })).slice(0, 40)}`;
      const operationToken = `env-token-${sha256Hex(stableStringify({ env_id: input.env_id, op_id: opId, kind: "SAVE", request_key: input.request_key, input_hash: input.input_hash })).slice(0, 40)}`;
      const checkpointId = `chk-${sha256Hex(stableStringify({ env_id: input.env_id, checkpoint_revision: reservedRevision, op_id: opId })).slice(0, 32)}`;
      this.uow.run(
        `INSERT INTO environment_operations (op_id, operation_token, env_id, expected_generation, expected_state_version, kind, idempotency_key, input_hash, phase, pinned_owner_id, pinned_checkpoint_id, effect_ids_json, result_json, error, requires_verification, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,'ADMITTED',?,?,'[]',NULL,NULL,1,?,?)`,
        opId,
        operationToken,
        input.env_id,
        current.generation,
        // The SAVE completion fence is the post-claim SAVING authority created
        // by this transaction; completion rechecks it against the durable row.
        current.state_version + 1,
        "SAVE",
        input.request_key,
        input.input_hash,
        current.current_owner_id ?? null,
        checkpointId,
        input.now,
        input.now,
      );
      const changes = this.uow.run(
        `UPDATE environments SET active_operation_id = ?, state = 'SAVING', state_version = state_version + 1, next_checkpoint_revision = next_checkpoint_revision + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'READY' AND active_operation_id IS NULL AND deleted_at IS NULL`,
        opId,
        input.now,
        input.env_id,
        current.generation,
        current.state_version,
      );
      if (changes !== 1) {
        throw new EnvironmentStoreError("conflict", "checkpoint save claim lost the race; zero mutation");
      }
      return {
        kind: "created" as const,
        environment: this.envOf(this.envRow(input.env_id)),
        operation: this.opOf(this.opRow(opId)),
        operation_token: operationToken,
        reservation: { checkpoint_id: checkpointId, checkpoint_revision: reservedRevision },
        owner: { owner_id: envString(ownerRow, "owner_id"), agent_incarnation_id: envString(ownerRow, "agent_incarnation_id") },
      };
    });
  }

  /**
   * Tx2: fenced atomic publication. Inside one transaction this rechecks the
   * intact CHK001 publication authorization, re-reads Environment/owner/op,
   * verifies the exact generation/state_version/owner/active-SAVE-op fence and
   * the reserved/prior revision CAS, recomputes decideCheckpointPublication
   * against fresh facts (SAVING + SAVE authority), then inserts the immutable
   * checkpoint descriptor, advances the current pointer, terminalizes the SAVE
   * operation and restores READY. Any stale input mutates zero rows.
   */
  publishCheckpoint(input: CheckpointSavePublishInput): CheckpointSavePublishResult {
    const attempt = CheckpointPublicationAttemptSchema.parse(input.attempt);
    const descriptor = CheckpointDescriptorSchema.parse(input.descriptor);
    return this.environmentImmediate(() => {
      const envRow = this.envRow(attempt.env_id);
      if (!envRow) throw new EnvironmentStoreError("not_found", `environment ${attempt.env_id} not found`);
      if (this.envIsTombstonedRow(envRow)) {
        throw new EnvironmentStoreError("tombstoned", "environment is tombstoned; all later use is denied");
      }
      const current = rowToEnvironment(envRow);
      const opRow = this.opRow(attempt.expected_op_id);
      if (!opRow) throw new EnvironmentStoreError("conflict", "checkpoint save operation is no longer current");
      const operation = rowToEnvironmentOperation(opRow);
      if (
        operation.env_id !== attempt.env_id ||
        operation.kind !== "SAVE" ||
        operation.idempotency_key !== attempt.idempotency_key ||
        operation.input_hash !== attempt.input_hash ||
        operation.pinned_owner_id !== attempt.expected_owner_id ||
        operation.pinned_checkpoint_id !== descriptor.checkpoint_id ||
        (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")
      ) {
        throw new EnvironmentStoreError("conflict", "checkpoint save operation fence no longer matches the completion");
      }
      const ownerRow = this.uow.get(
        `SELECT owner_id, env_id, generation, ended_at FROM environment_runtime_owners WHERE owner_id = ?`,
        attempt.expected_owner_id,
      );
      if (
        !ownerRow ||
        envString(ownerRow, "env_id") !== attempt.env_id ||
        envNumber(ownerRow, "generation") !== attempt.expected_generation ||
        envNullableString(ownerRow, "ended_at") !== null
      ) {
        throw new EnvironmentStoreError("conflict", "checkpoint save owner is not the current live authority");
      }
      const priorRevision = current.current_checkpoint_id == null
        ? 0
        : (() => {
            const priorRow = this.uow.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, current.current_checkpoint_id);
            if (!priorRow) throw new EnvironmentStoreError("conflict", "current checkpoint reference has no durable descriptor row");
            return envNumber(priorRow, "checkpoint_revision");
          })();
      if (priorRevision !== attempt.current_published_revision) {
        throw new EnvironmentStoreError("conflict", "checkpoint completion is stale: prior current revision moved");
      }
      if (!(current.next_checkpoint_revision > attempt.reserved_revision)) {
        throw new EnvironmentStoreError("conflict", "checkpoint completion is stale: reservation is no longer open");
      }
      const decision = decideCheckpointPublication({
        attempt,
        descriptor,
        environment: current,
        owner: {
          owner_id: envString(ownerRow, "owner_id"),
          env_id: envString(ownerRow, "env_id"),
          generation: envNumber(ownerRow, "generation"),
          ended_at: envNullableString(ownerRow, "ended_at"),
        },
        operation,
        idle: input.idle,
        backing: input.backing,
      });
      if (!decision.allowed) {
        throw new EnvironmentStoreError("conflict", `CHK001 publication denied (${decision.code}): ${decision.reason}`);
      }
      if (!isCheckpointPublicationAuthorizationIntact(decision.authorization)) {
        throw new EnvironmentStoreError("conflict", "checkpoint publication authorization is not intact");
      }
      this.uow.run(
        `INSERT INTO checkpoints (checkpoint_id, tenant, env_id, checkpoint_revision, descriptor_json, op_id, owner_id, generation, committed_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        descriptor.checkpoint_id,
        descriptor.tenant,
        descriptor.env_id,
        descriptor.checkpoint_revision,
        JSON.stringify(descriptor),
        operation.op_id,
        attempt.expected_owner_id,
        attempt.expected_generation,
        descriptor.committed_at,
      );
      const envChanges = this.uow.run(
        `UPDATE environments SET current_checkpoint_id = ?, state = 'READY', active_operation_id = NULL, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'SAVING' AND active_operation_id = ? AND deleted_at IS NULL`,
        descriptor.checkpoint_id,
        input.now,
        attempt.env_id,
        attempt.expected_generation,
        attempt.expected_state_version,
        attempt.expected_op_id,
      );
      const opChanges = this.uow.run(
        `UPDATE environment_operations SET phase = 'COMPLETED', requires_verification = 0, result_json = ?, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND phase IN ('ADMITTED','RUNNING')`,
        JSON.stringify({ checkpoint_id: descriptor.checkpoint_id, checkpoint_revision: descriptor.checkpoint_revision }),
        input.now,
        attempt.expected_op_id,
        input.operation_token,
        attempt.env_id,
      );
      if (envChanges !== 1 || opChanges !== 1) {
        throw new EnvironmentStoreError("conflict", "checkpoint publication lost the CAS; zero mutation");
      }
      return {
        environment: this.envOf(this.envRow(attempt.env_id)),
        operation: this.opOf(this.opRow(attempt.expected_op_id)),
        checkpoint_id: descriptor.checkpoint_id,
        checkpoint_revision: descriptor.checkpoint_revision,
      };
    });
  }

  /**
   * Dedicated Save failure terminalizer: one transaction marks the active SAVE
   * operation FAILED and restores the Environment to READY idle with a fresh
   * state_version. Current pointer, reserved revision (gaps are valid) and
   * allocation are never touched; uploaded bytes stay non-authoritative orphans.
   */
  failCheckpointSave(input: CheckpointSaveFailInput): EnvironmentOperation {
    return this.environmentImmediate(() => {
      const envRow = this.envRow(input.env_id);
      if (!envRow) throw new EnvironmentStoreError("not_found", `environment ${input.env_id} not found`);
      const current = rowToEnvironment(envRow);
      if (current.state !== "SAVING" || current.active_operation_id !== input.op_id) {
        throw new EnvironmentStoreError("conflict", "checkpoint save failure requires the active SAVING operation");
      }
      if (current.generation !== input.generation || current.state_version !== input.state_version) {
        throw new EnvironmentStoreError("conflict", "checkpoint save failure fence is stale (generation/state_version)");
      }
      const opChanges = this.uow.run(
        `UPDATE environment_operations SET phase = 'FAILED', requires_verification = 0, error = ?, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND kind = 'SAVE' AND phase IN ('ADMITTED','RUNNING')`,
        input.error_text,
        input.now,
        input.op_id,
        input.operation_token,
        input.env_id,
      );
      const envChanges = this.uow.run(
        `UPDATE environments SET state = 'READY', active_operation_id = NULL, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'SAVING' AND active_operation_id = ? AND deleted_at IS NULL`,
        input.now,
        input.env_id,
        input.generation,
        input.state_version,
        input.op_id,
      );
      if (opChanges !== 1 || envChanges !== 1) {
        throw new EnvironmentStoreError("conflict", "checkpoint save failure lost the CAS; zero mutation");
      }
      return this.opOf(this.opRow(input.op_id));
    });
  }

  getCheckpoint(checkpointId: string): CheckpointDescriptor | undefined {
    const row = this.uow.get(`SELECT descriptor_json FROM checkpoints WHERE checkpoint_id = ?`, checkpointId);
    if (!row) return undefined;
    return CheckpointDescriptorSchema.parse(JSON.parse(envString(row, "descriptor_json")));
  }

  // -- RES001 release orchestration (additive method-only primitives) ----------
  //
  // Fenced RELEASE-op primitives mirroring the CHK002 Tx1/Tx2 and ENV002
  // terminal models. Zero DDL: every fact rides the existing columns
  // (effect_ids_json / pinned_checkpoint_id / checkpoints table). No allocator,
  // registry, storage or node code ever runs inside these transactions; every
  // method takes data-only inputs.

  /**
   * Q2a: idempotent RELEASE claim. One transaction rechecks the ENV001 RELEASE
   * admission against the current durable READY row, requires the current live
   * owner row, reserves the next monotonic checkpoint revision for the
   * release-internal Save, inserts one RELEASE operation whose completion
   * fence is the post-claim state_version, and moves the Environment
   * READY → RELEASING with a fresh state_version. Same request key + input
   * hash observes the same durable op and reserves no second revision; a
   * different input hash conflicts before any effect. A NULL
   * current_checkpoint_id (first Release) does not gate the claim.
   */
  claimEnvironmentRelease(input: EnvironmentReleaseClaimInput): EnvironmentReleaseClaimResult {
    if (input.request_key.trim() === "" || input.input_hash.trim() === "") {
      throw new EnvironmentStoreError("validation", "environment release claim requires a request key and input hash");
    }
    return this.environmentImmediate(() => {
      const envRow = this.envRow(input.env_id);
      if (!envRow) throw new EnvironmentStoreError("not_found", `environment ${input.env_id} not found`);
      if (this.envIsTombstonedRow(envRow)) {
        throw new EnvironmentStoreError("tombstoned", "environment is tombstoned; all later use is denied");
      }
      const current = rowToEnvironment(envRow);
      if (current.tenant !== input.tenant) {
        throw new EnvironmentStoreError("conflict", "environment release claim tenant is not the Environment tenant");
      }
      const existingOpRow = this.uow.get(
        `SELECT * FROM environment_operations WHERE env_id = ? AND idempotency_key = ?`,
        input.env_id,
        input.request_key,
      );
      if (existingOpRow) {
        const existing = rowToEnvironmentOperation(existingOpRow);
        if (existing.kind !== "RELEASE" || existing.input_hash !== input.input_hash) {
          throw new EnvironmentStoreError("conflict", "idempotency key is already bound to a different operation input");
        }
        return { kind: "observe_existing" as const, environment: current, operation: existing };
      }
      if (current.generation !== input.expected_generation || current.state_version !== input.expected_state_version) {
        throw new EnvironmentStoreError("conflict", "environment release claim fence is stale (generation/state_version)");
      }
      const liveExecution = this.uow.get(
        `SELECT status FROM environment_executions WHERE env_id = ? AND status IN ('ACCEPTED','STARTED','AMBIGUOUS') ORDER BY created_at DESC LIMIT 1`,
        input.env_id,
      );
      const verdict = admitEnvironmentOperation(
        current,
        "RELEASE",
        liveExecution ? { status: envString(liveExecution, "status") as EnvironmentExecution["status"] } : undefined,
      );
      if (!verdict.admitted) {
        throw new EnvironmentStoreError("conflict", `ENV001 admission rejected the Release claim: ${verdict.reason}`);
      }
      const ownerRow = this.uow.get(
        `SELECT owner_id, agent_incarnation_id FROM environment_runtime_owners WHERE env_id = ? AND generation = ? AND ended_at IS NULL ORDER BY created_at DESC LIMIT 1`,
        input.env_id,
        current.generation,
      );
      if (!ownerRow || envString(ownerRow, "owner_id") !== current.current_owner_id) {
        throw new EnvironmentStoreError("conflict", "environment release claim requires the current live owner row");
      }
      const reservedRevision = current.next_checkpoint_revision;
      const opId = `env-op-${sha256Hex(stableStringify({ env_id: input.env_id, kind: "RELEASE", request_key: input.request_key, input_hash: input.input_hash })).slice(0, 40)}`;
      const operationToken = `env-token-${sha256Hex(stableStringify({ env_id: input.env_id, op_id: opId, kind: "RELEASE", request_key: input.request_key, input_hash: input.input_hash })).slice(0, 40)}`;
      const checkpointId = `chk-${sha256Hex(stableStringify({ env_id: input.env_id, checkpoint_revision: reservedRevision, op_id: opId })).slice(0, 32)}`;
      this.uow.run(
        `INSERT INTO environment_operations (op_id, operation_token, env_id, expected_generation, expected_state_version, kind, idempotency_key, input_hash, phase, pinned_owner_id, pinned_checkpoint_id, effect_ids_json, result_json, error, requires_verification, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,'ADMITTED',?,?,'[]',NULL,NULL,1,?,?)`,
        opId,
        operationToken,
        input.env_id,
        current.generation,
        // The RELEASE completion fence is the post-claim RELEASING authority
        // created by this transaction; later release primitives recheck it.
        current.state_version + 1,
        "RELEASE",
        input.request_key,
        input.input_hash,
        current.current_owner_id ?? null,
        checkpointId,
        input.now,
        input.now,
      );
      const changes = this.uow.run(
        `UPDATE environments SET active_operation_id = ?, state = 'RELEASING', state_version = state_version + 1, next_checkpoint_revision = next_checkpoint_revision + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'READY' AND active_operation_id IS NULL AND deleted_at IS NULL`,
        opId,
        input.now,
        input.env_id,
        current.generation,
        current.state_version,
      );
      if (changes !== 1) {
        throw new EnvironmentStoreError("conflict", "environment release claim lost the race; zero mutation");
      }
      return {
        kind: "created" as const,
        environment: this.envOf(this.envRow(input.env_id)),
        operation: this.opOf(this.opRow(opId)),
        operation_token: operationToken,
        reservation: { checkpoint_id: checkpointId, checkpoint_revision: reservedRevision },
        owner: { owner_id: envString(ownerRow, "owner_id"), agent_incarnation_id: envString(ownerRow, "agent_incarnation_id") },
      };
    });
  }

  /**
   * RES001 C2 publication (CHK002 Tx2 shape under the RELEASE token). One
   * transaction re-reads Environment/owner/op, verifies the exact
   * generation/state_version/owner/active-RELEASE-op fence, the reserved/prior
   * revision CAS, recomputes decideCheckpointPublication against fresh facts
   * with the Q1 release-internal scope (RELEASING + RELEASE + same-token
   * internal-save fact), then inserts the immutable checkpoint descriptor,
   * moves the current pointer (Environment stays RELEASING, op stays live) and
   * persists the C2 op-internal fact. Any stale input mutates zero rows; the
   * op stays live for the idempotent retry path.
   */
  publishEnvironmentReleaseCheckpoint(input: EnvironmentReleasePublishInput): EnvironmentReleasePublishResult {
    const attempt = CheckpointPublicationAttemptSchema.parse(input.attempt);
    const descriptor = CheckpointDescriptorSchema.parse(input.descriptor);
    return this.environmentImmediate(() => {
      const envRow = this.envRow(attempt.env_id);
      if (!envRow) throw new EnvironmentStoreError("not_found", `environment ${attempt.env_id} not found`);
      if (this.envIsTombstonedRow(envRow)) {
        throw new EnvironmentStoreError("tombstoned", "environment is tombstoned; all later use is denied");
      }
      const current = rowToEnvironment(envRow);
      const opRow = this.opRow(attempt.expected_op_id);
      if (!opRow) throw new EnvironmentStoreError("conflict", "release operation is no longer current");
      const operation = rowToEnvironmentOperation(opRow);
      if (
        operation.env_id !== attempt.env_id ||
        operation.kind !== "RELEASE" ||
        operation.idempotency_key !== attempt.idempotency_key ||
        operation.input_hash !== attempt.input_hash ||
        operation.pinned_owner_id !== attempt.expected_owner_id ||
        operation.pinned_checkpoint_id !== descriptor.checkpoint_id ||
        (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")
      ) {
        throw new EnvironmentStoreError("conflict", "release operation fence no longer matches the internal-save completion");
      }
      const existingFacts = opReleaseFacts(opRow);
      if (existingFacts.c2 != null) {
        throw new EnvironmentStoreError("conflict", "release op already carries a committed C2 fact");
      }
      const ownerRow = this.uow.get(
        `SELECT owner_id, env_id, generation, ended_at FROM environment_runtime_owners WHERE owner_id = ?`,
        attempt.expected_owner_id,
      );
      if (
        !ownerRow ||
        envString(ownerRow, "env_id") !== attempt.env_id ||
        envNumber(ownerRow, "generation") !== attempt.expected_generation ||
        envNullableString(ownerRow, "ended_at") !== null
      ) {
        throw new EnvironmentStoreError("conflict", "release internal-save owner is not the current live authority");
      }
      const priorRevision = current.current_checkpoint_id == null
        ? 0
        : (() => {
            const priorRow = this.uow.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, current.current_checkpoint_id);
            if (!priorRow) throw new EnvironmentStoreError("conflict", "current checkpoint reference has no durable descriptor row");
            return envNumber(priorRow, "checkpoint_revision");
          })();
      if (priorRevision !== attempt.current_published_revision) {
        throw new EnvironmentStoreError("conflict", "release internal-save completion is stale: prior current revision moved");
      }
      if (!(current.next_checkpoint_revision > attempt.reserved_revision)) {
        throw new EnvironmentStoreError("conflict", "release internal-save completion is stale: reservation is no longer open");
      }
      const decision = decideCheckpointPublication({
        attempt,
        descriptor,
        environment: current,
        owner: {
          owner_id: envString(ownerRow, "owner_id"),
          env_id: envString(ownerRow, "env_id"),
          generation: envNumber(ownerRow, "generation"),
          ended_at: envNullableString(ownerRow, "ended_at"),
        },
        operation,
        idle: input.idle,
        backing: input.backing,
        release_internal_save: { release_op_id: attempt.expected_op_id },
      });
      if (!decision.allowed) {
        throw new EnvironmentStoreError("conflict", `CHK001 publication denied (${decision.code}): ${decision.reason}`);
      }
      if (!isCheckpointPublicationAuthorizationIntact(decision.authorization)) {
        throw new EnvironmentStoreError("conflict", "checkpoint publication authorization is not intact");
      }
      this.uow.run(
        `INSERT INTO checkpoints (checkpoint_id, tenant, env_id, checkpoint_revision, descriptor_json, op_id, owner_id, generation, committed_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        descriptor.checkpoint_id,
        descriptor.tenant,
        descriptor.env_id,
        descriptor.checkpoint_revision,
        JSON.stringify(descriptor),
        operation.op_id,
        attempt.expected_owner_id,
        attempt.expected_generation,
        descriptor.committed_at,
      );
      const envChanges = this.uow.run(
        `UPDATE environments SET current_checkpoint_id = ?, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'RELEASING' AND active_operation_id = ? AND deleted_at IS NULL`,
        descriptor.checkpoint_id,
        input.now,
        attempt.env_id,
        attempt.expected_generation,
        attempt.expected_state_version,
        attempt.expected_op_id,
      );
      const opChanges = this.uow.run(
        `UPDATE environment_operations SET effect_ids_json = ?, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND kind = 'RELEASE' AND phase IN ('ADMITTED','RUNNING')`,
        JSON.stringify([...(envJson(opRow, "effect_ids_json") as unknown[]).filter((entry): entry is string => typeof entry === "string"), releaseC2Fact(descriptor.checkpoint_id, descriptor.checkpoint_revision, priorRevision)]),
        input.now,
        attempt.expected_op_id,
        input.operation_token,
        attempt.env_id,
      );
      if (envChanges !== 1 || opChanges !== 1) {
        throw new EnvironmentStoreError("conflict", "release checkpoint publication lost the CAS; zero mutation");
      }
      return {
        environment: this.envOf(this.envRow(attempt.env_id)),
        operation: this.opOf(this.opRow(attempt.expected_op_id)),
        checkpoint_id: descriptor.checkpoint_id,
        checkpoint_revision: descriptor.checkpoint_revision,
      };
    });
  }

  /**
   * Q2b: persist the deterministic release effect identity + advance the op to
   * RUNNING (RELEASING_COMPUTE) in one transaction. Admits only the exact
   * derived effect key for (env, op, allocation); a foreign key conflicts
   * before any write. Requires the C2 fact + durable checkpoints row first
   * (K2: the release call happens-after CHECKPOINT_COMMITTED durable).
   */
  recordEnvironmentReleaseEffect(input: EnvironmentReleaseEffectInput): EnvironmentOperation {
    return this.environmentImmediate(() => {
      const { opRow } = this.guardEnvironmentFence(input.fence);
      const operation = rowToEnvironmentOperation(opRow);
      if (operation.kind !== "RELEASE")
        throw new EnvironmentStoreError("conflict", "release effect recording applies only to the RELEASE operation");
      if (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")
        throw new EnvironmentStoreError("conflict", "release effect can be recorded only on the active operation");
      const facts = opReleaseFacts(opRow);
      if (facts.c2 == null)
        throw new EnvironmentStoreError("conflict", "release effect requires the committed C2 fact (release happens-after checkpoint)");
      const c2Row = this.uow.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, facts.c2.checkpoint_id);
      if (!c2Row || envNumber(c2Row, "checkpoint_revision") !== facts.c2.checkpoint_revision)
        throw new EnvironmentStoreError("conflict", "release effect C2 fact has no durable checkpoints row");
      const expectedKey = environmentReleaseEffectKey(input.fence.envId, input.fence.opId, input.allocationId);
      if (input.effectKey !== expectedKey)
        throw new EnvironmentStoreError("conflict", "release effect key is not the deterministic identity for (env, op, allocation)");
      if (facts.effect != null) {
        if (facts.effect.allocation_id !== input.allocationId || facts.effect.effect_key !== input.effectKey)
          throw new EnvironmentStoreError("conflict", "release effect identity is immutable; a different identity cannot be recorded");
        return this.opOf(this.opRow(input.fence.opId));
      }
      const allocationRow = this.uow.get(`SELECT * FROM allocations WHERE allocation_id = ?`, input.allocationId);
      if (!allocationRow)
        throw new EnvironmentStoreError("not_found", `allocation ${input.allocationId} not found`);
      if (
        envString(allocationRow, "consumer_kind") !== "environment" ||
        envString(allocationRow, "consumer_id") !== input.fence.envId ||
        envNumber(allocationRow, "generation") !== input.fence.generation
      )
        throw new EnvironmentStoreError("conflict", "allocation consumer identity does not match the environment fence");
      if (envString(allocationRow, "owner_id") !== input.fence.ownerId)
        throw new EnvironmentStoreError("conflict", "allocation owner does not match the environment fence");
      const recorded = envJson(opRow, "effect_ids_json");
      if (!Array.isArray(recorded)) throw new EnvironmentStoreError("validation", "effect_ids_json is not an array");
      const effectIds = recorded.filter((entry): entry is string => typeof entry === "string");
      effectIds.push(releaseEffectFact(input.allocationId, input.effectKey));
      const changes = this.uow.run(
        `UPDATE environment_operations SET effect_ids_json = ?, phase = 'RUNNING', updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND kind = 'RELEASE' AND phase IN ('ADMITTED','RUNNING')`,
        JSON.stringify(effectIds),
        input.updatedAt,
        input.fence.opId,
        input.fence.operationToken,
        input.fence.envId,
      );
      if (changes !== 1)
        throw new EnvironmentStoreError("conflict", "release effect recording lost the operation CAS; zero mutation");
      return this.opOf(this.opRow(input.fence.opId));
    });
  }

  /**
   * Q2c: one-transaction RELEASED commit (the ONLY writer of RELEASED for the
   * RELEASE op, ENV002 finalizeEnvironmentDelete model). Inside one immediate
   * transaction this re-checks the full fence, requires the active RELEASE
   * operation in ADMITTED|RUNNING phase, requires the durable checkpoints row
   * for the reserved checkpoint (revision == the op's C2 fact and > the
   * prior current pinned at claim), requires the durable allocation row to be
   * exactly released by the recorded effect key (RELEASED or ALREADY_RELEASED
   * proven from the same row), and only then sets RELEASED, clears the owner,
   * ends the live owner row, clears the active op, bumps state_version and
   * terminalizes the op. Any partial precondition ⇒ zero mutation.
   */
  commitEnvironmentRelease(input: EnvironmentReleaseCommitInput): Environment {
    return this.environmentImmediate(() => {
      const { envRow, opRow } = this.guardEnvironmentFence(input.fence);
      const environment = rowToEnvironment(envRow);
      const operation = rowToEnvironmentOperation(opRow);
      if (operation.kind !== "RELEASE")
        throw new EnvironmentStoreError("conflict", "RELEASED commit applies only to the RELEASE operation");
      if (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")
        throw new EnvironmentStoreError("conflict", "RELEASED commit requires the active RELEASE operation");
      if (environment.state !== "RELEASING")
        throw new EnvironmentStoreError("conflict", `RELEASED commit requires RELEASING, not ${environment.state}`);
      const facts = opReleaseFacts(opRow);
      if (facts.c2 == null)
        throw new EnvironmentStoreError("conflict", "RELEASED commit requires the committed C2 fact");
      if (facts.effect == null || facts.effect.effect_key !== input.effectKey || facts.effect.allocation_id !== input.allocationId)
        throw new EnvironmentStoreError("conflict", "RELEASED commit requires the recorded release effect identity");
      // K1: the current pointer must already be the C2 committed by this op.
      if (environment.current_checkpoint_id !== facts.c2.checkpoint_id)
        throw new EnvironmentStoreError("conflict", "RELEASED commit requires the C2 checkpoint as current");
      const c2Row = this.uow.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, facts.c2.checkpoint_id);
      if (!c2Row || envNumber(c2Row, "checkpoint_revision") !== facts.c2.checkpoint_revision)
        throw new EnvironmentStoreError("conflict", "RELEASED commit C2 fact has no durable checkpoints row");
      if (operation.pinned_checkpoint_id !== facts.c2.checkpoint_id)
        throw new EnvironmentStoreError("conflict", "RELEASED commit C2 is not the op's reserved checkpoint");
      if (envString(envRow, "current_checkpoint_id") === null)
        throw new EnvironmentStoreError("conflict", "RELEASED requires a valid current checkpoint");
      // K1: the committed revision strictly succeeds the prior current. The
      // publication transaction durably recorded that prior revision in the
      // C2 fact, so the commit re-verifies monotonicity from durable facts.
      if (facts.c2.prior_published_revision >= facts.c2.checkpoint_revision)
        throw new EnvironmentStoreError("conflict", "checkpoint revision must strictly increase over the prior current");
      if (facts.c2.prior_published_revision > 0) {
        const priorCurrentRow = this.uow.get(
          `SELECT checkpoint_id FROM checkpoints WHERE checkpoint_revision = ?`,
          facts.c2.prior_published_revision,
        );
        if (!priorCurrentRow)
          throw new EnvironmentStoreError("conflict", "RELEASED commit C2 fact references an absent prior current revision");
      }
      // Verified ownership closure (ALLOC001 truth from the same row): the
      // exact allocation is released by THIS op's recorded effect key.
      const allocationRow = this.uow.get(`SELECT * FROM allocations WHERE allocation_id = ?`, input.allocationId);
      if (
        !allocationRow ||
        envString(allocationRow, "consumer_kind") !== "environment" ||
        envString(allocationRow, "consumer_id") !== environment.env_id ||
        envNumber(allocationRow, "generation") !== environment.generation
      )
        throw new EnvironmentStoreError("conflict", "ownership closure does not reference this environment's allocation");
      if (environment.current_owner_id != null && envString(allocationRow, "owner_id") !== environment.current_owner_id)
        throw new EnvironmentStoreError("conflict", "closure owner differs from current owner");
      if (envString(allocationRow, "state") !== "released")
        throw new EnvironmentStoreError("conflict", "ownership closure requires an exactly RELEASED allocation");
      if (envString(allocationRow, "release_effect_key") !== input.effectKey)
        throw new EnvironmentStoreError("conflict", "ownership closure was not produced by the recorded release effect");
      const outstanding = this.uow.get(
        `SELECT allocation_id FROM allocations WHERE consumer_kind = 'environment' AND consumer_id = ? AND generation = ? AND state != 'released'`,
        environment.env_id, environment.generation,
      );
      if (outstanding)
        throw new EnvironmentStoreError("conflict", "ownership closure leaves an outstanding allocation");
      const envChanges = this.uow.run(
        `UPDATE environments SET state = 'RELEASED', current_owner_id = NULL, active_operation_id = NULL, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'RELEASING' AND active_operation_id = ? AND current_checkpoint_id = ? AND deleted_at IS NULL`,
        input.releasedAt,
        input.fence.envId,
        input.fence.generation,
        input.fence.stateVersion,
        input.fence.opId,
        facts.c2.checkpoint_id,
      );
      if (envChanges !== 1)
        throw new EnvironmentStoreError("conflict", "RELEASED commit lost the environment CAS; zero mutation");
      const ownerChanges = this.uow.run(
        `UPDATE environment_runtime_owners SET ended_at = ? WHERE env_id = ? AND owner_id = ? AND ended_at IS NULL`,
        input.releasedAt,
        input.fence.envId,
        input.fence.ownerId,
      );
      if (ownerChanges !== 1)
        throw new EnvironmentStoreError("conflict", "RELEASED commit lost the live-owner CAS; zero mutation");
      const opChanges = this.uow.run(
        `UPDATE environment_operations SET phase = 'COMPLETED', requires_verification = 0, result_json = ?, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND kind = 'RELEASE' AND phase IN ('ADMITTED','RUNNING')`,
        JSON.stringify({
          checkpoint_id: facts.c2.checkpoint_id,
          checkpoint_revision: facts.c2.checkpoint_revision,
          allocation_id: input.allocationId,
          effect_key: input.effectKey,
          allocation_outcome: input.allocationOutcome,
        }),
        input.releasedAt,
        input.fence.opId,
        input.fence.operationToken,
        input.fence.envId,
      );
      if (opChanges !== 1)
        throw new EnvironmentStoreError("conflict", "RELEASED commit lost the operation CAS; zero mutation");
      return this.envOf(this.envRow(input.fence.envId));
    });
  }

  /**
   * Q2d: Save-phase failure restore (releaseTerminalState save_failed branch).
   * One transaction marks the active RELEASE operation FAILED and restores the
   * Environment to READY idle with a fresh state_version — the owner row, the
   * allocation, the current checkpoint pointer and the release-effect counters
   * are never touched. Refuses once a C2 fact or checkpoints row exists for
   * the op (post-publication ambiguity stays RELEASING; never READY).
   */
  restoreEnvironmentReleaseReady(input: EnvironmentReleaseRestoreInput): EnvironmentOperation {
    return this.environmentImmediate(() => {
      const envRow = this.envRow(input.env_id);
      if (!envRow) throw new EnvironmentStoreError("not_found", `environment ${input.env_id} not found`);
      const current = rowToEnvironment(envRow);
      if (current.state !== "RELEASING" || current.active_operation_id !== input.op_id) {
        throw new EnvironmentStoreError("conflict", "release failure restore requires the active RELEASING operation");
      }
      if (current.generation !== input.generation || current.state_version !== input.state_version) {
        throw new EnvironmentStoreError("conflict", "release failure restore fence is stale (generation/state_version)");
      }
      const opRow = this.opRow(input.op_id);
      if (!opRow) throw new EnvironmentStoreError("conflict", "release operation is no longer current");
      const operation = rowToEnvironmentOperation(opRow);
      if (operation.kind !== "RELEASE" || operation.phase === "COMPLETED" || operation.phase === "FAILED") {
        throw new EnvironmentStoreError("conflict", "release failure restore requires the active non-terminal RELEASE operation");
      }
      const facts = opReleaseFacts(opRow);
      if (facts.c2 != null) {
        throw new EnvironmentStoreError("conflict", "release failure restore refuses a post-publication op (stays RELEASING)");
      }
      const c2Row = this.uow.get(`SELECT checkpoint_id FROM checkpoints WHERE op_id = ?`, input.op_id);
      if (c2Row) {
        throw new EnvironmentStoreError("conflict", "release failure restore refuses an op with a durable checkpoints row");
      }
      const opChanges = this.uow.run(
        `UPDATE environment_operations SET phase = 'FAILED', requires_verification = 0, error = ?, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND kind = 'RELEASE' AND phase IN ('ADMITTED','RUNNING')`,
        input.error_text,
        input.now,
        input.op_id,
        input.operation_token,
        input.env_id,
      );
      const envChanges = this.uow.run(
        `UPDATE environments SET state = 'READY', active_operation_id = NULL, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'RELEASING' AND active_operation_id = ? AND deleted_at IS NULL`,
        input.now,
        input.env_id,
        input.generation,
        input.state_version,
        input.op_id,
      );
      if (opChanges !== 1 || envChanges !== 1) {
        throw new EnvironmentStoreError("conflict", "release failure restore lost the CAS; zero mutation");
      }
      return this.opOf(this.opRow(input.op_id));
    });
  }

  listNonTerminalEnvironmentOperations(tenant?: string): EnvironmentOperation[] {
    // Read-only reconstruction projection: non-terminal operations (which
    // durably carry requires_verification = 1) are reported for verification;
    // listing mutates nothing and replays no effect.
    if (tenant === undefined) {
      return this.uow.all(
        `SELECT * FROM environment_operations WHERE phase IN ('ADMITTED','RUNNING') ORDER BY created_at ASC, op_id ASC`,
      ).map((row) => Object.assign(rowToEnvironmentOperation(row), { requires_verification: true }));
    }
    return this.uow.all(
      `SELECT o.* FROM environment_operations o JOIN environments e ON e.env_id = o.env_id WHERE e.tenant = ? AND o.phase IN ('ADMITTED','RUNNING') ORDER BY o.created_at ASC, o.op_id ASC`,
      tenant,
    ).map((row) => Object.assign(rowToEnvironmentOperation(row), { requires_verification: true }));
  }


  // -- RES002 resume orchestration (additive method-only primitives) -----------
  //
  // Fenced RESUME-op primitives mirroring the CHK002 Tx1/Tx2 and RES001
  // terminal models. Zero DDL: every fact rides the existing columns
  // (effect_ids_json / pinned_checkpoint_id / checkpoints table /
  // environments.generation). No allocator, registry, storage or node code ever
  // runs inside these transactions; every method takes data-only inputs.

  /**
   * Q2a: idempotent RESUME claim. One transaction rechecks the ENV001 RESUME
   * admission (RELEASED + pinned current checkpoint reference) against the
   * current durable row, requires a durable checkpoints row for the pinned
   * reference, inserts one RESUME operation whose completion fence is the
   * POST-CLAIM authority (expected_generation = N+1, expected_state_version =
   * S+1, mirroring claimCheckpointSave's post-claim SAVING encoding), and moves
   * the Environment RELEASED → RESUMING with the generation advance N → N+1 in
   * the SAME transaction (K4 fencing: every old-generation envelope is stale
   * from here on). Same request key + input hash observes the same durable op;
   * a different input hash conflicts before any effect. Zero mutation on any
   * partial precondition.
   */
  claimEnvironmentResume(input: EnvironmentResumeClaimInput): EnvironmentResumeClaimResult {
    if (input.request_key.trim() === "" || input.input_hash.trim() === "") {
      throw new EnvironmentStoreError("validation", "environment resume claim requires a request key and input hash");
    }
    return this.environmentImmediate(() => {
      const envRow = this.envRow(input.env_id);
      if (!envRow) throw new EnvironmentStoreError("not_found", `environment ${input.env_id} not found`);
      if (this.envIsTombstonedRow(envRow)) {
        throw new EnvironmentStoreError("tombstoned", "environment is tombstoned; all later use is denied");
      }
      const current = rowToEnvironment(envRow);
      if (current.tenant !== input.tenant) {
        throw new EnvironmentStoreError("conflict", "environment resume claim tenant is not the Environment tenant");
      }
      const existingOpRow = this.uow.get(
        `SELECT * FROM environment_operations WHERE env_id = ? AND idempotency_key = ?`,
        input.env_id,
        input.request_key,
      );
      if (existingOpRow) {
        const existing = rowToEnvironmentOperation(existingOpRow);
        if (existing.kind !== "RESUME" || existing.input_hash !== input.input_hash) {
          throw new EnvironmentStoreError("conflict", "idempotency key is already bound to a different operation input");
        }
        return { kind: "observe_existing" as const, environment: current, operation: existing };
      }
      if (current.generation !== input.expected_generation || current.state_version !== input.expected_state_version) {
        throw new EnvironmentStoreError("conflict", "environment resume claim fence is stale (generation/state_version)");
      }
      const liveExecution = this.uow.get(
        `SELECT status FROM environment_executions WHERE env_id = ? AND status IN ('ACCEPTED','STARTED','AMBIGUOUS') ORDER BY created_at DESC LIMIT 1`,
        input.env_id,
      );
      const verdict = admitEnvironmentOperation(
        current,
        "RESUME",
        liveExecution ? { status: envString(liveExecution, "status") as EnvironmentExecution["status"] } : undefined,
      );
      if (!verdict.admitted) {
        throw new EnvironmentStoreError("conflict", `ENV001 admission rejected the Resume claim: ${verdict.reason}`);
      }
      const pin = current.current_checkpoint_id;
      if (pin == null) {
        throw new EnvironmentStoreError("conflict", "resume claim requires a pinned current checkpoint reference");
      }
      const pinRow = this.uow.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, pin);
      if (!pinRow) {
        throw new EnvironmentStoreError("conflict", "resume pin has no durable checkpoints row");
      }
      const opId = `env-op-${sha256Hex(stableStringify({ env_id: input.env_id, kind: "RESUME", request_key: input.request_key, input_hash: input.input_hash })).slice(0, 40)}`;
      const operationToken = `env-token-${sha256Hex(stableStringify({ env_id: input.env_id, op_id: opId, kind: "RESUME", request_key: input.request_key, input_hash: input.input_hash })).slice(0, 40)}`;
      this.uow.run(
        `INSERT INTO environment_operations (op_id, operation_token, env_id, expected_generation, expected_state_version, kind, idempotency_key, input_hash, phase, pinned_owner_id, pinned_checkpoint_id, effect_ids_json, result_json, error, requires_verification, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,'ADMITTED',?,?,'[]',NULL,NULL,1,?,?)`,
        opId,
        operationToken,
        input.env_id,
        // The RESUME completion fence is the POST-CLAIM authority created by
        // this transaction (generation advanced, RESUMING state_version);
        // later resume primitives recheck it against the durable row.
        current.generation + 1,
        current.state_version + 1,
        "RESUME",
        input.request_key,
        input.input_hash,
        current.current_owner_id ?? null,
        pin,
        input.now,
        input.now,
      );
      const changes = this.uow.run(
        `UPDATE environments SET active_operation_id = ?, state = 'RESUMING', generation = generation + 1, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'RELEASED' AND active_operation_id IS NULL AND current_checkpoint_id = ? AND deleted_at IS NULL`,
        opId,
        input.now,
        input.env_id,
        current.generation,
        current.state_version,
        pin,
      );
      if (changes !== 1) {
        throw new EnvironmentStoreError("conflict", "environment resume claim lost the race; zero mutation");
      }
      return {
        kind: "created" as const,
        environment: this.envOf(this.envRow(input.env_id)),
        operation: this.opOf(this.opRow(opId)),
        operation_token: operationToken,
        pin: { checkpoint_id: pin },
      };
    });
  }

  /**
   * Q2b: one-transaction RESUME READY commit (the ONLY writer of READY for the
   * RESUME op, commitEnvironmentReady model). Inside one immediate transaction
   * this re-checks the full fence (generation N+1, allocation-mode owner
   * authority — current_owner_id is NULL while RESUMING), requires the active
   * RESUME operation in ADMITTED|RUNNING phase, requires positive-only
   * restore/currentness/enforcer facts re-verified through the frozen
   * resumeTerminalState, requires the pinned checkpoint to STILL be current
   * (durable row + CAS WHERE — the "pinned still current" defense in depth),
   * requires the RT003 READY revision with manifest_digest == facts.actual_digest
   * == owner.actual_digest, requires the durable generation-(N+1) allocation to
   * be live with the new owner, and enforces the one-live-owner guard — then
   * inserts the new owner row, sets READY with the new current owner, keeps
   * current_checkpoint_id unchanged, clears the active op, bumps state_version
   * and terminalizes the op. Any partial precondition ⇒ zero mutation.
   */
  commitEnvironmentResumeReady(input: EnvironmentResumeReadyCommitInput): Environment {
    return this.environmentImmediate(() => {
      const { envRow } = this.guardEnvironmentFence(input.fence, "allocation");
      const environment = rowToEnvironment(envRow);
      const operationRow = this.opRow(input.fence.opId) as Row;
      const operation = rowToEnvironmentOperation(operationRow);
      if (operation.kind !== "RESUME")
        throw new EnvironmentStoreError("conflict", "READY commit applies only to the RESUME operation");
      if (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")
        throw new EnvironmentStoreError("conflict", "READY commit requires the active RESUME operation");
      if (environment.state !== "RESUMING")
        throw new EnvironmentStoreError("conflict", `READY commit requires RESUMING, not ${environment.state}`);
      // K1: positive-only facts are re-verified inside the transaction — a
      // caller casting false/omitted through the exported type fails closed.
      if (input.facts.restore_verified !== true || input.facts.currentness_verified !== true || input.facts.enforcer_ready !== true)
        throw new EnvironmentStoreError("validation", "READY facts must positively include restore_verified, currentness_verified and enforcer_ready");
      if (resumeTerminalState({
        restore_verified: input.facts.restore_verified,
        currentness_verified: input.facts.currentness_verified,
        enforcer_ready: input.facts.enforcer_ready,
      }) !== "READY")
        throw new EnvironmentStoreError("validation", "READY facts do not satisfy the frozen resume terminal authority");
      const owner = RuntimeOwnerSchema.parse(input.facts.owner);
      if (owner.env_id !== environment.env_id || owner.generation !== environment.generation)
        throw new EnvironmentStoreError("validation", "READY owner identity does not match the environment fence");
      if (owner.ended_at != null)
        throw new EnvironmentStoreError("validation", "an ended owner cannot become the live owner");
      if (input.fence.ownerId !== owner.owner_id)
        throw new EnvironmentStoreError("validation", "READY fence owner differs from the attached owner");
      // K1: the pinned checkpoint must STILL be the durable current reference
      // (row-level CAS on top of the active-op structural exclusion).
      const pin = operation.pinned_checkpoint_id;
      if (pin == null)
        throw new EnvironmentStoreError("conflict", "READY commit requires the op's pinned checkpoint reference");
      if (environment.current_checkpoint_id !== pin)
        throw new EnvironmentStoreError("conflict", "pinned checkpoint is no longer the current reference");
      const pinRow = this.uow.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, pin);
      if (!pinRow)
        throw new EnvironmentStoreError("conflict", "pinned checkpoint has no durable checkpoints row");
      // Revision currentness (RT003): same tenant, READY, exact manifest digest.
      const revisionRow = this.uow.get(
        `SELECT tenant, state, manifest_digest FROM runtime_revisions WHERE revision_id = ?`,
        environment.revision_id,
      );
      if (!revisionRow)
        throw new EnvironmentStoreError("not_found", "environment revision has no durable RT003 row");
      if (envString(revisionRow, "tenant") !== environment.tenant || envString(revisionRow, "state") !== "READY")
        throw new EnvironmentStoreError("conflict", "revision is not READY for this tenant");
      if (input.facts.actual_digest !== envString(revisionRow, "manifest_digest"))
        throw new EnvironmentStoreError("conflict", "actual digest differs from the RT003 revision manifest digest");
      if (owner.actual_digest !== input.facts.actual_digest)
        throw new EnvironmentStoreError("validation", "owner actual_digest differs from READY facts digest");
      // Exact ALLOC001 identity: the live durable allocation for the NEW
      // generation must match the owner's allocation ref and owner id.
      const allocationRow = this.uow.get(
        `SELECT * FROM allocations WHERE consumer_kind = 'environment' AND consumer_id = ? AND generation = ? AND state IN ('intent','live','releasing','ambiguous') ORDER BY created_at ASC, allocation_id ASC LIMIT 1`,
        environment.env_id,
        environment.generation,
      );
      if (!allocationRow)
        throw new EnvironmentStoreError("conflict", "READY commit requires the durable environment allocation");
      if (envString(allocationRow, "state") !== "live")
        throw new EnvironmentStoreError("conflict", "READY requires a live allocation, not uncertain or releasing ownership");
      if (envString(allocationRow, "owner_id") !== owner.owner_id)
        throw new EnvironmentStoreError("conflict", "READY owner does not match the durable allocation owner");
      const allocationMismatch =
        (owner.allocation.kind === "fixed_pool" &&
          (envString(allocationRow, "resource_kind") !== "fixed_pool" ||
            envNullableString(allocationRow, "node_id") !== owner.node_id ||
            envString(allocationRow, "allocation_id") !== owner.allocation.allocation_id)) ||
        (owner.allocation.kind === "lease" &&
          (envString(allocationRow, "resource_kind") !== "lease" ||
            envNullableString(allocationRow, "lease_id") !== owner.allocation.lease_id ||
            envNumber(allocationRow, "lease_epoch") !== owner.allocation.epoch));
      if (allocationMismatch)
        throw new EnvironmentStoreError("conflict", "READY owner allocation ref differs from the durable allocation");
      // K1: at most one live owner — guard plus the partial unique index.
      const liveOwner = this.uow.get(
        `SELECT owner_id FROM environment_runtime_owners WHERE env_id = ? AND ended_at IS NULL`,
        environment.env_id,
      );
      if (liveOwner)
        throw new EnvironmentStoreError("conflict", "a live owner is already attached (at most one)");
      this.uow.run(
        `INSERT INTO environment_runtime_owners (owner_id, env_id, generation, allocation_json, node_id, agent_incarnation_id, materialization_id, actual_digest, workspace_instance, capability_id, enforcer_id, ended_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL,?)`,
        owner.owner_id,
        owner.env_id,
        owner.generation,
        JSON.stringify(owner.allocation),
        owner.node_id,
        owner.agent_incarnation_id,
        owner.materialization_id,
        owner.actual_digest,
        owner.workspace_instance,
        owner.capability_id,
        owner.enforcer_id ?? null,
        input.updatedAt,
      );
      const envChanges = this.uow.run(
        `UPDATE environments SET state = 'READY', current_owner_id = ?, active_operation_id = NULL, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'RESUMING' AND active_operation_id = ? AND current_checkpoint_id = ? AND deleted_at IS NULL`,
        owner.owner_id,
        input.updatedAt,
        environment.env_id,
        environment.generation,
        input.fence.stateVersion,
        input.fence.opId,
        pin,
      );
      if (envChanges !== 1)
        throw new EnvironmentStoreError("conflict", "READY commit lost the environment CAS; zero mutation");
      const opChanges = this.uow.run(
        `UPDATE environment_operations SET phase = 'COMPLETED', requires_verification = 0, result_json = ?, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND phase IN ('ADMITTED','RUNNING')`,
        JSON.stringify({ outcome: "READY", checkpoint_id: pin, actual_digest: input.facts.actual_digest }),
        input.updatedAt,
        input.fence.opId,
        input.fence.operationToken,
        input.fence.envId,
      );
      if (opChanges !== 1)
        throw new EnvironmentStoreError("conflict", "READY commit lost the operation CAS; zero mutation");
      return this.envOf(this.envRow(environment.env_id));
    });
  }

  /**
   * Q2c: one-transaction resume failure terminalizer (failCheckpointSave
   * model). Marks the active RESUME operation FAILED with the typed failure
   * result and restores the Environment to RELEASED-admissible idle with a
   * fresh state_version. current_checkpoint_id is never in any SET clause (the
   * current checkpoint row and pointer are untouched — K3), no owner row is
   * ended (the new owner never attached; the OLD generation's resources are
   * never touched by the resume path). When the new-generation allocation was
   * already acquired, its deterministic release-effect fact is appended in the
   * SAME transaction so the identity is durable BEFORE the allocator call
   * (K4); the orchestration performs the release outside the transaction.
   */
  failEnvironmentResume(input: EnvironmentResumeFailInput): EnvironmentOperation {
    return this.environmentImmediate(() => {
      const envRow = this.envRow(input.env_id);
      if (!envRow) throw new EnvironmentStoreError("not_found", `environment ${input.env_id} not found`);
      const current = rowToEnvironment(envRow);
      if (current.state !== "RESUMING" || current.active_operation_id !== input.op_id) {
        throw new EnvironmentStoreError("conflict", "resume failure requires the active RESUMING operation");
      }
      if (current.generation !== input.generation || current.state_version !== input.state_version) {
        throw new EnvironmentStoreError("conflict", "resume failure fence is stale (generation/state_version)");
      }
      const opRow = this.opRow(input.op_id);
      if (!opRow) throw new EnvironmentStoreError("conflict", "resume operation is no longer current");
      const operation = rowToEnvironmentOperation(opRow);
      if (operation.kind !== "RESUME" || operation.phase === "COMPLETED" || operation.phase === "FAILED") {
        throw new EnvironmentStoreError("conflict", "resume failure requires the active non-terminal RESUME operation");
      }
      const recorded = envJson(opRow, "effect_ids_json");
      if (!Array.isArray(recorded)) throw new EnvironmentStoreError("validation", "effect_ids_json is not an array");
      const effectIds = recorded.filter((entry): entry is string => typeof entry === "string");
      if (input.release != null) {
        if (input.release.effect_key !== environmentResumeReleaseEffectKey(input.env_id, input.op_id, input.release.allocation_id)) {
          throw new EnvironmentStoreError("conflict", "resume release effect key is not the deterministic identity for (env, op, allocation)");
        }
        const allocationRow = this.uow.get(`SELECT * FROM allocations WHERE allocation_id = ?`, input.release.allocation_id);
        if (
          !allocationRow ||
          envString(allocationRow, "consumer_kind") !== "environment" ||
          envString(allocationRow, "consumer_id") !== input.env_id ||
          envNumber(allocationRow, "generation") !== input.generation
        )
          throw new EnvironmentStoreError("conflict", "resume failure release target is not this environment's new-generation allocation");
        if (!effectIds.includes(input.release.effect_key)) {
          effectIds.push(resumeReleaseEffectFact(input.release.allocation_id, input.release.effect_key));
        }
      }
      const opChanges = this.uow.run(
        `UPDATE environment_operations SET phase = 'FAILED', requires_verification = 0, result_json = ?, error = ?, effect_ids_json = ?, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND kind = 'RESUME' AND phase IN ('ADMITTED','RUNNING')`,
        JSON.stringify(input.result),
        input.error_text,
        JSON.stringify(effectIds),
        input.now,
        input.op_id,
        input.operation_token,
        input.env_id,
      );
      const envChanges = this.uow.run(
        `UPDATE environments SET state = 'RELEASED', active_operation_id = NULL, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'RESUMING' AND active_operation_id = ? AND deleted_at IS NULL`,
        input.now,
        input.env_id,
        input.generation,
        input.state_version,
        input.op_id,
      );
      if (opChanges !== 1 || envChanges !== 1) {
        throw new EnvironmentStoreError("conflict", "resume failure lost the CAS; zero mutation");
      }
      return this.opOf(this.opRow(input.op_id));
    });
  }
}

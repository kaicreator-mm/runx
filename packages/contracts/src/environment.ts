/**
 * ENV001 Environment Contract (v0.4 Wave 0; L2 §4 records, §6 allocation,
 * §8 Save/Release/Resume/Delete authority).
 *
 * Durable Environment authority independent of transient compute and bounded
 * command lifetime. Pure records, validators and semantic predicates only:
 * no timers, I/O, Store, provider, network-gate, runner or orchestration code.
 *
 * Boundaries preserved here:
 * - `revision_id` is an opaque id (IdSchema). RT001 owns the runtime revision
 *   projection; ENV001 never imports RT001 types (no stacked code dependency).
 * - Existing Scheduler/Lease/Pool authority is referenced by identity only
 *   (`ComputeLease.lease_id/epoch`, `FixedPoolNode.node_id`); no second
 *   scheduler/lease state machine is declared.
 * - `agent.ts` is read-only: capability descriptors below are new ENV001
 *   schemas; an agent without them is "Environment unsupported", never
 *   "Job unsupported".
 * - Environment carries a checkpoint *reference* and next revision counter
 *   only; checkpoint descriptors belong to CHK001.
 * - Outcome classes are ENV001-local; `ErrorCodeSchema` is not extended.
 */
import { z } from "zod";
import { IdSchema, TimestampSchema, sha256Hex, stableStringify } from "./common.ts";
import type { Id, Timestamp } from "./common.ts";
import { ComputeRequirementSchema } from "./compute.ts";
import type { ComputeRequirement } from "./compute.ts";
import { NetworkSpecSchema } from "./network.ts";
import type { NetworkSpec } from "./network.ts";
import { ExecutionSpecSchema, SideEffectsSchema } from "./job.ts";
import type { ExecutionSpec, SideEffects } from "./job.ts";
import type { ComputeLease } from "./lease.ts";

/** Versioned contract identity declared inside the module (no shared registry). */
export const ENV001_CONTRACT_VERSION = "0.4.0-env001-r1" as const;

/** Outbound agent protocol identity for Environment capability negotiation. */
export const ENV001_PROTOCOL = "runx-environment" as const;
export const ENV001_PROTOCOL_VERSION = "1" as const;

// ---------------------------------------------------------------------------
// ENV001-local outcome classes (denied / conflict / unsupported / unavailable
// / ambiguous / terminal_error). Deliberately NOT an extension of
// ErrorCodeSchema: Environment denial semantics are contract authority here.
// ---------------------------------------------------------------------------

export const ENV001OutcomeSchema = z.enum([
  "denied",
  "conflict",
  "unsupported",
  "unavailable",
  "ambiguous",
  "terminal_error",
]);
export type ENV001Outcome = z.infer<typeof ENV001OutcomeSchema>;

/** Typed safe rejection: every non-admission carries a distinct outcome class. */
export type EnvironmentAdmission =
  | { admitted: true }
  | { admitted: false; outcome: ENV001Outcome; reason: string };

function deny(outcome: ENV001Outcome, reason: string): EnvironmentAdmission {
  return { admitted: false, outcome, reason };
}

// ---------------------------------------------------------------------------
// Allocation identity: fixed-pool reservation or lease_id+epoch (L2 §4, §6).
// References existing authority; redefines no transitions or tokens.
// ---------------------------------------------------------------------------

export const AllocationRefSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("fixed_pool"),
    /** Durable Environment reservation identity in the fixed pool. */
    allocation_id: z.string().min(1),
  }),
  z.object({
    kind: z.literal("lease"),
    /** Identity binding to ComputeLease.lease_id/epoch (fencing token, §17.3). */
    lease_id: z.string().min(1),
    epoch: z.number().int().min(1),
  }),
]);
export type AllocationRef = z.infer<typeof AllocationRefSchema>;

export const LeaseFenceRefSchema: z.ZodType<Pick<ComputeLease, "lease_id" | "epoch">> = z.object({
  lease_id: z.string().min(1),
  epoch: z.number().int().min(1),
});
export type LeaseFenceRef = z.infer<typeof LeaseFenceRefSchema>;

// ---------------------------------------------------------------------------
// Environment record (L2 §4 Environment row).
// ---------------------------------------------------------------------------

export const EnvironmentStateSchema = z.enum([
  "CREATING",
  "READY",
  "SAVING",
  "RELEASING",
  "RESUMING",
  "DELETING",
  "RELEASED",
  "DELETED",
]);
export type EnvironmentState = z.infer<typeof EnvironmentStateSchema>;

export const EnvironmentSchema = z.object({
  env_id: IdSchema,
  tenant: z.string().default("default"),
  /** Opaque runtime revision identity; the RT001 projection binds later. */
  revision_id: IdSchema,
  /** Declared workspace contract/root (one POSIX root; CHK001 owns descriptors). */
  workspace_contract: z.object({
    root: z.string().min(1),
    contract_version: z.string().min(1),
  }),
  compute: ComputeRequirementSchema,
  network: NetworkSpecSchema.prefault({}),
  state: EnvironmentStateSchema.default("CREATING"),
  /** Owner generation; bumped on every replacement (Resume starts fresh). */
  generation: z.number().int().min(1),
  /** Durable CAS counter; admission pins expected (generation, state_version). */
  state_version: z.number().int().nonnegative(),
  current_owner_id: IdSchema.nullish(),
  /** Opaque checkpoint reference only; checkpoint schemas belong to CHK001. */
  current_checkpoint_id: IdSchema.nullish(),
  /** Monotonic counter for the next published checkpoint revision (gaps allowed). */
  next_checkpoint_revision: z.number().int().min(1).default(1),
  active_operation_id: IdSchema.nullish(),
  deleted_at: TimestampSchema.nullish(),
});
export type Environment = z.infer<typeof EnvironmentSchema>;

// ---------------------------------------------------------------------------
// RuntimeOwner / allocation attachment (L2 §4).
// ---------------------------------------------------------------------------

export const RuntimeOwnerSchema = z.object({
  owner_id: IdSchema,
  env_id: IdSchema,
  generation: z.number().int().min(1),
  allocation: AllocationRefSchema,
  /** FixedPoolNode.node_id identity. */
  node_id: z.string().min(1),
  agent_incarnation_id: z.string().min(1),
  /** Exact image materialization instance for this owner. */
  materialization_id: z.string().min(1),
  /** Digest actually materialized (repository@manifest_digest). */
  actual_digest: z.string().min(1),
  /** Owner-local workspace instance identity. */
  workspace_instance: z.string().min(1),
  /** Agent capability identity that served this owner. */
  capability_id: z.string().min(1),
  /** Current network enforcer identity for the selected tuple. */
  enforcer_id: z.string().nullish(),
  /** Set only by exact ownership release (Release) or Delete closure. */
  ended_at: TimestampSchema.nullish(),
});
export type RuntimeOwner = z.infer<typeof RuntimeOwnerSchema>;

// ---------------------------------------------------------------------------
// EnvironmentOperation (L2 §4): kind, phase, idempotency, pinned identities.
// ---------------------------------------------------------------------------

export const EnvironmentOperationKindSchema = z.enum([
  "CREATE",
  "EXECUTE",
  "SAVE",
  "RELEASE",
  "RESUME",
  "DELETE",
]);
export type EnvironmentOperationKind = z.infer<typeof EnvironmentOperationKindSchema>;

export const EnvironmentOperationPhaseSchema = z.enum(["ADMITTED", "RUNNING", "COMPLETED", "FAILED"]);
export type EnvironmentOperationPhase = z.infer<typeof EnvironmentOperationPhaseSchema>;

/** An operation is active until it reaches a terminal phase (P0: one at a time). */
export function isEnvironmentOperationActive(
  op: Pick<EnvironmentOperation, "phase">,
): boolean {
  return op.phase === "ADMITTED" || op.phase === "RUNNING";
}

export const EnvironmentOperationSchema = z.object({
  op_id: IdSchema,
  env_id: IdSchema,
  /** Admission pins both; completion re-checks them (stale CAS cannot publish). */
  expected_generation: z.number().int().min(1),
  expected_state_version: z.number().int().nonnegative(),
  kind: EnvironmentOperationKindSchema,
  idempotency_key: z.string().min(1),
  /** Immutable input hash (sha256 over stableStringify of the request input). */
  input_hash: z.string().min(1),
  phase: EnvironmentOperationPhaseSchema.default("ADMITTED"),
  pinned_owner_id: IdSchema.nullish(),
  /** Resume/Save pin the checkpoint reference at operation start. */
  pinned_checkpoint_id: IdSchema.nullish(),
  /** Recorded deterministic effect identities (e.g. exact lease/pool detach). */
  effect_ids: z.array(z.string()).default([]),
  result: z.unknown().nullish(),
  error: z.string().nullish(),
});
export type EnvironmentOperation = z.infer<typeof EnvironmentOperationSchema>;

/** Immutable input hash for an operation request (deterministic canonical JSON). */
export function environmentOperationInputHash(input: unknown): string {
  return sha256Hex(stableStringify(input));
}

export type EnvironmentIdempotencyVerdict =
  | { kind: "admit_new" }
  | { kind: "observe_existing"; op: EnvironmentOperation }
  | { kind: "conflict"; existing: EnvironmentOperation };

/**
 * Same key + same immutable input observes the same operation; same key +
 * different input is a conflict and never a second op (L2 §4, §8).
 */
export function resolveEnvironmentIdempotency(
  existing: EnvironmentOperation | undefined,
  request: { idempotency_key: string; input_hash: string },
): EnvironmentIdempotencyVerdict {
  if (existing == null) return { kind: "admit_new" };
  if (existing.idempotency_key === request.idempotency_key && existing.input_hash === request.input_hash) {
    return { kind: "observe_existing", op: existing };
  }
  return { kind: "conflict", existing };
}

// ---------------------------------------------------------------------------
// Execution record (L2 §4). Execution-terminal is distinct from
// allocation-terminal: a command finishing never frees the Environment
// reservation (ENV001-F01).
// ---------------------------------------------------------------------------

export const EnvironmentExecutionStatusSchema = z.enum(["ACCEPTED", "STARTED", "TERMINAL", "AMBIGUOUS"]);
export type EnvironmentExecutionStatus = z.infer<typeof EnvironmentExecutionStatusSchema>;

export const EnvironmentExecutionSchema = z.object({
  execution_id: IdSchema,
  env_id: IdSchema,
  owner_id: IdSchema,
  generation: z.number().int().min(1),
  agent_incarnation_id: z.string().min(1),
  op_id: IdSchema,
  /** Immutable argv/env/workdir/side_effects, reused from the Job ExecutionSpec. */
  spec: ExecutionSpecSchema,
  status: EnvironmentExecutionStatusSchema.default("ACCEPTED"),
  /** Network gate identity installed for this execution. */
  gate_id: z.string().nullish(),
  /** Private output refs (object keys), never inline output bytes. */
  stdout_ref: z.string().nullish(),
  stderr_ref: z.string().nullish(),
  result: z.unknown().nullish(),
});
export type EnvironmentExecution = z.infer<typeof EnvironmentExecutionSchema>;

/** Execution-terminal (TERMINAL or truthfully AMBIGUOUS) — not allocation state. */
export function isExecutionTerminal(
  execution: Pick<EnvironmentExecution, "status">,
): boolean {
  return execution.status === "TERMINAL" || execution.status === "AMBIGUOUS";
}

/** Allocation-terminal is a separate predicate: only exact owner end frees the
 *  Environment allocation; command terminal never does (ENV001-F01). */
export function isAllocationTerminal(owner: Pick<RuntimeOwner, "ended_at">): boolean {
  return owner.ended_at != null;
}

// ---------------------------------------------------------------------------
// True quiescence (ENV001-F02): the shell parent exiting is NOT idle. Idle
// requires owned descendants reaped, the owned container reaped and verified
// gate teardown facts.
// ---------------------------------------------------------------------------

export const EnvironmentIdleFactsSchema = z.object({
  shell_parent_exited: z.boolean(),
  owned_descendants_reaped: z.boolean(),
  owned_container_reaped: z.boolean(),
  gate_torn_down: z.boolean(),
});
export type EnvironmentIdleFacts = z.infer<typeof EnvironmentIdleFactsSchema>;

export function isEnvironmentIdle(facts: EnvironmentIdleFacts): boolean {
  return facts.owned_descendants_reaped && facts.owned_container_reaped && facts.gate_torn_down;
}

/** An execution blocks idle unless it is terminal (AMBIGUOUS is not reaped). */
export function isExecutionIdle(execution: Pick<EnvironmentExecution, "status"> | undefined): boolean {
  return execution == null || execution.status === "TERMINAL";
}

// ---------------------------------------------------------------------------
// Typed allocation consumer (L2 §6): Job or Environment discriminated union
// delegating to existing scheduler authority — a port/type, never a fake
// forever-Job row.
// ---------------------------------------------------------------------------

export const AllocationConsumerSchema = z.discriminatedUnion("consumer_kind", [
  z.object({
    consumer_kind: z.literal("job"),
    job_id: IdSchema,
    lease_id: z.string().min(1),
    epoch: z.number().int().min(1),
  }),
  z.object({
    consumer_kind: z.literal("environment"),
    /** References env/owner identity — never a Job row. */
    env_id: IdSchema,
    owner_id: IdSchema,
    generation: z.number().int().min(1),
    allocation: AllocationRefSchema,
  }),
]);
export type AllocationConsumer = z.infer<typeof AllocationConsumerSchema>;
export type EnvironmentAllocationConsumer = Extract<AllocationConsumer, { consumer_kind: "environment" }>;

// ---------------------------------------------------------------------------
// Agent capability descriptor and negotiation (L2 §6, migration §11). New
// ENV001 wire schema alongside the read-only legacy agent protocol; wiring
// into heartbeat/assignment transport belongs to ENV003/NET001/WIR001.
// ---------------------------------------------------------------------------

export const EnvironmentCapabilityTupleSchema = z.object({
  platform: z.string().min(1),
  network_enforcer: z.string().min(1),
});
export type EnvironmentCapabilityTuple = z.infer<typeof EnvironmentCapabilityTupleSchema>;

export const EnvironmentCapabilityDescriptorSchema = z.object({
  protocol: z.literal(ENV001_PROTOCOL),
  protocol_version: z.string().min(1),
  workspace_contract_version: z.string().min(1),
  tuples: z.array(EnvironmentCapabilityTupleSchema).min(1),
});
export type EnvironmentCapabilityDescriptor = z.infer<typeof EnvironmentCapabilityDescriptorSchema>;

export interface EnvironmentCapabilityRequest {
  workspace_contract_version: string;
  platform: string;
  network_enforcer: string;
}

export type EnvironmentCapabilityVerdict =
  | { supported: true }
  | { supported: false; outcome: "unsupported"; reason: string };

/**
 * Environment capability negotiation. A legacy agent (no descriptor) is
 * rejected for Environment work; the legacy Job flow stays accepted
 * (see negotiateAgentWorkload).
 */
export function negotiateEnvironmentCapability(
  descriptor: EnvironmentCapabilityDescriptor | undefined,
  request: EnvironmentCapabilityRequest,
): EnvironmentCapabilityVerdict {
  if (descriptor == null) {
    return { supported: false, outcome: "unsupported", reason: "legacy agent declares no Environment capability" };
  }
  if (descriptor.protocol !== ENV001_PROTOCOL) {
    return { supported: false, outcome: "unsupported", reason: `unexpected protocol ${descriptor.protocol}` };
  }
  if (descriptor.protocol_version !== ENV001_PROTOCOL_VERSION) {
    return { supported: false, outcome: "unsupported", reason: `unsupported protocol version ${descriptor.protocol_version}` };
  }
  if (descriptor.workspace_contract_version !== request.workspace_contract_version) {
    return { supported: false, outcome: "unsupported", reason: `workspace contract ${descriptor.workspace_contract_version} does not satisfy ${request.workspace_contract_version}` };
  }
  const tuple = descriptor.tuples.find(
    (t) => t.platform === request.platform && t.network_enforcer === request.network_enforcer,
  );
  if (tuple == null) {
    return {
      supported: false,
      outcome: "unsupported",
      reason: `no supported tuple for ${request.platform} with enforcer ${request.network_enforcer}`,
    };
  }
  return { supported: true };
}

export interface EnvironmentWorkloadNegotiation {
  /** The legacy Job flow is never rejected by Environment capability facts. */
  job: { accepted: true };
  environment: EnvironmentCapabilityVerdict;
}

/** Absence of an Environment capability means "Environment unsupported",
 *  never "Job unsupported" (ENV001-P07). */
export function negotiateAgentWorkload(
  descriptor: EnvironmentCapabilityDescriptor | undefined,
  request: EnvironmentCapabilityRequest,
): EnvironmentWorkloadNegotiation {
  return {
    job: { accepted: true },
    environment: negotiateEnvironmentCapability(descriptor, request),
  };
}

// ---------------------------------------------------------------------------
// Command/result envelopes and current-authority fencing (L2 §4: ALL fields
// must match current authority, not only the lease epoch).
// ---------------------------------------------------------------------------

export const EnvironmentCommandEnvelopeSchema = z.object({
  envelope: z.literal("environment-command"),
  env_id: IdSchema,
  generation: z.number().int().min(1),
  owner_id: IdSchema,
  agent_incarnation_id: z.string().min(1),
  op_id: IdSchema,
  execution_id: IdSchema,
  lease: LeaseFenceRefSchema.nullish(),
  command: ExecutionSpecSchema,
});
export type EnvironmentCommandEnvelope = z.infer<typeof EnvironmentCommandEnvelopeSchema>;

export const EnvironmentResultEnvelopeSchema = z.object({
  envelope: z.literal("environment-result"),
  env_id: IdSchema,
  generation: z.number().int().min(1),
  owner_id: IdSchema,
  agent_incarnation_id: z.string().min(1),
  op_id: IdSchema,
  execution_id: IdSchema,
  lease: LeaseFenceRefSchema.nullish(),
  status: EnvironmentExecutionStatusSchema,
  exit_code: z.number().int().nullish(),
  message: z.string().nullish(),
});
export type EnvironmentResultEnvelope = z.infer<typeof EnvironmentResultEnvelopeSchema>;

/** The fencing fields common to command and result envelopes. */
export interface EnvironmentFenceFields {
  env_id: Id;
  generation: number;
  owner_id: Id;
  agent_incarnation_id: string;
  op_id: Id;
  execution_id: Id;
  lease: LeaseFenceRef | null;
}

export function commandFenceFields(envelope: EnvironmentCommandEnvelope): EnvironmentFenceFields {
  return { ...envelope, lease: envelope.lease ?? null };
}

export function resultFenceFields(envelope: EnvironmentResultEnvelope): EnvironmentFenceFields {
  return { ...envelope, lease: envelope.lease ?? null };
}

/** The current authority a fence is checked against. */
export interface EnvironmentCurrentAuthority {
  env_id: Id;
  state: EnvironmentState;
  generation: number;
  state_version: number;
  deleted_at: Timestamp | null;
  owner_id: Id | null;
  agent_incarnation_id: string | null;
  active_operation_id: Id | null;
  active_execution_id: Id | null;
  lease: LeaseFenceRef | null;
}

/** Derive the fence authority from an Environment, its live owner and the
 *  not-yet-terminal execution, if any. */
export function environmentAuthority(
  env: Environment,
  owner?: Pick<RuntimeOwner, "owner_id" | "agent_incarnation_id" | "allocation" | "ended_at">,
  execution?: Pick<EnvironmentExecution, "execution_id" | "status">,
): EnvironmentCurrentAuthority {
  const live = owner != null && owner.ended_at == null ? owner : undefined;
  return {
    env_id: env.env_id,
    state: env.state,
    generation: env.generation,
    state_version: env.state_version,
    deleted_at: env.deleted_at ?? null,
    owner_id: live?.owner_id ?? null,
    agent_incarnation_id: live?.agent_incarnation_id ?? null,
    active_operation_id: env.active_operation_id ?? null,
    active_execution_id:
      execution != null && !isExecutionTerminal(execution) ? execution.execution_id : null,
    lease:
      live != null && live.allocation.kind === "lease"
        ? { lease_id: live.allocation.lease_id, epoch: live.allocation.epoch }
        : null,
  };
}

export type EnvironmentFenceVerdict = { ok: true } | { ok: false; outcome: "denied"; reason: string };

/**
 * Current-authority fencing: env, generation, owner, agent incarnation, op id,
 * execution id and lease (identity + epoch, when the owner holds one) must ALL
 * match. Epoch-only fencing is insufficient (L2 §4); a stale replacement
 * result cannot mutate state (ENV001-F03). Tombstones deny everything (N08).
 */
export function checkEnvironmentFence(
  authority: EnvironmentCurrentAuthority,
  fields: EnvironmentFenceFields,
): EnvironmentFenceVerdict {
  if (authority.deleted_at != null || authority.state === "DELETED") {
    return { ok: false, outcome: "denied", reason: "environment is tombstoned" };
  }
  if (fields.env_id !== authority.env_id) {
    return { ok: false, outcome: "denied", reason: "env_id does not match current authority" };
  }
  if (fields.generation !== authority.generation) {
    return { ok: false, outcome: "denied", reason: "stale generation" };
  }
  if (fields.owner_id !== authority.owner_id) {
    return { ok: false, outcome: "denied", reason: "owner does not match current authority" };
  }
  if (fields.agent_incarnation_id !== authority.agent_incarnation_id) {
    return { ok: false, outcome: "denied", reason: "agent incarnation does not match current authority" };
  }
  if (authority.active_operation_id == null || fields.op_id !== authority.active_operation_id) {
    return { ok: false, outcome: "denied", reason: "op does not match the active operation" };
  }
  if (authority.active_execution_id == null || fields.execution_id !== authority.active_execution_id) {
    return { ok: false, outcome: "denied", reason: "execution does not match the active execution" };
  }
  if ((authority.lease == null) !== (fields.lease == null)) {
    return { ok: false, outcome: "denied", reason: "lease presence does not match current authority" };
  }
  if (authority.lease != null && fields.lease != null) {
    if (fields.lease.lease_id !== authority.lease.lease_id) {
      return { ok: false, outcome: "denied", reason: "lease identity does not match current authority" };
    }
    if (fields.lease.epoch !== authority.lease.epoch) {
      return { ok: false, outcome: "denied", reason: "stale lease epoch" };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Ownership admission (N01): at most one live owner; identity survives
// replacement — a new owner attaches only after the previous one ended.
// ---------------------------------------------------------------------------

export function admitOwnerAttachment(
  env: Pick<Environment, "env_id" | "state" | "generation" | "current_owner_id" | "deleted_at">,
  candidate: Pick<RuntimeOwner, "env_id" | "generation" | "ended_at">,
): EnvironmentAdmission {
  if (env.deleted_at != null || env.state === "DELETED") {
    return deny("denied", "environment is tombstoned");
  }
  if (candidate.env_id !== env.env_id) {
    return deny("denied", "owner env_id does not match environment");
  }
  if (candidate.ended_at != null) {
    return deny("denied", "an ended owner cannot (re)attach");
  }
  if (candidate.generation < env.generation) {
    return deny("denied", "owner generation is stale");
  }
  if (env.current_owner_id != null) {
    return deny("conflict", "a live owner is already attached (at most one)");
  }
  return { admitted: true };
}

// ---------------------------------------------------------------------------
// Lifecycle operation admission (L2 §8; Task Pack §ENV001 admission matrix).
// Pure predicates over Environment state + operation facts.
// ---------------------------------------------------------------------------

/**
 * Admission matrix (origin state/action):
 * - Create (no env): admitted; fresh generation + allocation.
 * - Execute: READY, live owner, no active op, no not-yet-terminal execution.
 * - Save: READY, current owner, idle (execution terminal) — never while running.
 * - Release: READY, idle; owns an internal Save phase under the same token.
 * - Resume: RELEASED with a pinned current checkpoint reference.
 * - Delete: idle READY or RELEASED; conflicting live ops are rejected first.
 * - Tombstone denies everything; an active operation denies every second op;
 *   transient states (CREATING/SAVING/RELEASING/RESUMING/DELETING) deny Execute.
 */
export function admitEnvironmentOperation(
  env: Environment | undefined,
  kind: EnvironmentOperationKind,
  execution?: Pick<EnvironmentExecution, "status">,
): EnvironmentAdmission {
  if (env == null) {
    return kind === "CREATE"
      ? { admitted: true }
      : deny("denied", "environment does not exist");
  }
  if (env.deleted_at != null || env.state === "DELETED") {
    return deny("denied", "environment is tombstoned; all later use is denied");
  }
  if (env.active_operation_id != null) {
    return deny("conflict", `operation ${env.active_operation_id} is already active (P0: one at a time)`);
  }
  switch (kind) {
    case "CREATE":
      return deny("conflict", "environment already exists");
    case "EXECUTE": {
      if (env.state !== "READY") {
        return deny("denied", `execute is admitted only from READY idle, not from ${env.state}`);
      }
      if (env.current_owner_id == null) {
        return deny("unavailable", "no current owner");
      }
      if (execution != null && !isExecutionIdle(execution)) {
        if (execution.status === "AMBIGUOUS") {
          return deny("ambiguous", "previous command outcome is unresolved; quiescence is not proven (never replay authority)");
        }
        return deny("conflict", "a command is already active (P0: one command at a time)");
      }
      return { admitted: true };
    }
    case "SAVE": {
      if (env.state !== "READY") {
        return deny("denied", `save requires READY idle, not ${env.state}`);
      }
      if (env.current_owner_id == null) {
        return deny("unavailable", "no current owner");
      }
      if (!isExecutionIdle(execution)) {
        return deny("denied", "save refused while an execution is not idle");
      }
      return { admitted: true };
    }
    case "RELEASE": {
      if (env.state !== "READY") {
        return deny("denied", `release starts only from READY idle, not from ${env.state}`);
      }
      if (!isExecutionIdle(execution)) {
        return deny("denied", "release refused while an execution is not idle");
      }
      return { admitted: true };
    }
    case "RESUME": {
      if (env.state !== "RELEASED") {
        return deny("denied", `resume starts only from RELEASED, not from ${env.state}`);
      }
      if (env.current_checkpoint_id == null) {
        return deny("denied", "resume requires a pinned current checkpoint reference");
      }
      return { admitted: true };
    }
    case "DELETE": {
      if (env.state !== "READY" && env.state !== "RELEASED") {
        return deny("denied", `delete is admitted only from idle READY or RELEASED, not from ${env.state}`);
      }
      if (!isExecutionIdle(execution)) {
        return deny("denied", "delete refused while an execution is not idle");
      }
      return { admitted: true };
    }
  }
}

/** Create completes only after owner/image/root/enforcer verification (P02). */
export function createTerminalState(input: {
  owner_verified: boolean;
  image_verified: boolean;
  root_verified: boolean;
  enforcer_ready: boolean;
}): "CREATING" | "READY" {
  return input.owner_verified && input.image_verified && input.root_verified && input.enforcer_ready
    ? "READY"
    : "CREATING";
}

/** Failed Save retains the owner, the prior current checkpoint, and calls no
 *  release effect (F05): release effects are invocable only after a committed
 *  Save inside the Release's own token. */
export function releaseEffectsInvocable(saveFailed: boolean): boolean {
  return !saveFailed;
}

/**
 * Release terminal authority (L2 §8 Release protocol): committed checkpoint +
 * verified exact ownership release -> RELEASED; committed checkpoint with
 * uncertain release effect stays non-terminal RELEASING (F06); failed Save
 * returns to READY with the owner retained (F05).
 */
export function releaseTerminalState(input: {
  save_failed: boolean;
  checkpoint_committed: boolean;
  ownership_released: boolean;
}): "READY" | "RELEASING" | "RELEASED" {
  if (input.save_failed) return "READY";
  if (input.checkpoint_committed && input.ownership_released) return "RELEASED";
  return "RELEASING";
}

/**
 * Resume never reaches READY before verified restore plus currentness/enforcer
 * facts (F07); anything less stays non-terminal RESUMING.
 */
export function resumeTerminalState(input: {
  restore_verified: boolean;
  currentness_verified: boolean;
  enforcer_ready: boolean;
}): "RESUMING" | "READY" {
  return input.restore_verified && input.currentness_verified && input.enforcer_ready ? "READY" : "RESUMING";
}

// ---------------------------------------------------------------------------
// Loss / interruption truth (L2 §8 failure model; ENV001-F04). Loss is
// unavailable/interrupted/ambiguous — never a normal RELEASED, and never
// replay authority for an ambiguous side-effect command.
// ---------------------------------------------------------------------------

export const EnvironmentLossClassSchema = z.enum(["unavailable", "interrupted", "ambiguous"]);
export type EnvironmentLossClass = z.infer<typeof EnvironmentLossClassSchema>;

export interface EnvironmentLossInput {
  owner_lost?: boolean;
  agent_incarnation_lost?: boolean;
  response_lost?: boolean;
  side_effects: SideEffects;
}

export interface EnvironmentLossVerdict {
  outcome: EnvironmentLossClass;
  /** Always false for Environment commands: no automatic replay (frozen). */
  auto_replay: false;
}

export function classifyEnvironmentLoss(input: EnvironmentLossInput): EnvironmentLossVerdict {
  if (input.owner_lost) return { outcome: "unavailable", auto_replay: false };
  if (input.agent_incarnation_lost) return { outcome: "interrupted", auto_replay: false };
  return { outcome: "ambiguous", auto_replay: false };
}

/** External-side-effect commands are never automatically replayed because a
 *  response was lost (L2 §8); elapsed/timeout input alone cannot admit a
 *  concurrent operation or command replay (F08). */
export function canAutoReplayEnvironmentCommand(): boolean {
  return false;
}

/** Elapsed or timed-out requests never authorize a new concurrent writer. */
export function timeoutAdmitsConcurrentWriter(): boolean {
  return false;
}

// ---------------------------------------------------------------------------
// Domain service and allocation ports (interfaces only; owners: CP domain
// services ENV002+, scheduler allocation adaptation ALLOC001).
// ---------------------------------------------------------------------------

export interface EnvironmentAdmissionContext {
  env: Environment | undefined;
  kind: EnvironmentOperationKind;
  execution?: Pick<EnvironmentExecution, "status">;
}

export interface EnvironmentDomainServicePort {
  /** Sole durable operation admission authority (L2 §8). */
  admit(context: EnvironmentAdmissionContext): EnvironmentAdmission;
}

export interface EnvironmentAllocationPort {
  /** Delegates compute acquisition to the existing scheduler/LeaseManager
   *  authority (L2 §6); never a fake forever-Job row. */
  allocate(consumer: EnvironmentAllocationConsumer, requirement: ComputeRequirement): unknown;
  /** Exact owned release under the recorded deterministic effect identity. */
  release(consumer: EnvironmentAllocationConsumer, effectId: string): unknown;
}

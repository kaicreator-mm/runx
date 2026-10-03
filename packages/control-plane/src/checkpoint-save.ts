/**
 * CHK002 Workspace Save service (control plane).
 *
 * Coordinates the CHK002 seams only: one dedicated Tx1 Store primitive
 * (idempotent Save claim → SAVING + monotonic revision reservation), one
 * typed Save-capture command through the ENV003 EnvironmentAgentRegistry
 * seam, and one dedicated Tx2 Store primitive (fenced atomic publication:
 * CHK001 authorization recheck inside the metadata transaction + checkpoint
 * insert + current pointer + SAVE terminalization). Save never releases
 * compute: no allocator/provider/restore/GC dependency is admitted here.
 * Public API/CLI/RES composition is out of scope (RES001/RES002/API002/WIR001).
 */
import { z } from "zod";
import {
  CheckpointDescriptorSchema,
  CheckpointPublicationAttemptSchema,
  DurableCheckpointBackingSchema,
  EcfError,
  EnvironmentIdleFactsSchema,
  IdSchema,
  WorkspaceManifestLimitsSchema,
  AllocationRefSchema,
  resolveCheckpointSaveIdempotency,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  AllocationRef,
  CheckpointDescriptor,
  CheckpointPublicationAttempt,
  CurrentCheckpointRef,
  DurableCheckpointBacking,
  EnvironmentIdleFacts,
  EnvironmentOperation,
  ImmutableObjectRef,
  Timestamp,
  WorkspaceManifestLimits,
} from "@ecf/contracts";
import type { Store } from "./store/sqlite.ts";
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";

/**
 * Server-owned op-scoped object prefix. Shape-identical to the @ecf/storage
 * transport's internal derivation; the node-side put authority must return
 * keys under exactly this prefix, otherwise the completion is a stale fence.
 */
export function checkpointSaveStoragePrefix(tenant: string, opId: string, checkpointId: string): string {
  const part = (value: string, name: string): string => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(value) || value.length > 200) {
      throw new EcfError("validation", `checkpoint identity ${name} is not a bounded server-owned identity`);
    }
    return value;
  };
  return `checkpoints/tenants/${part(tenant, "tenant")}/ops/${part(opId, "op_id")}/${part(checkpointId, "checkpoint_id")}/`;
}

/** Typed Save-capture order: server-owned facts only, strict keys. */
export const CheckpointSaveCaptureOrderSchema = z
  .object({
    tenant: z.string().min(1),
    env_id: IdSchema,
    generation: z.number().int().min(1),
    owner_id: IdSchema,
    agent_incarnation_id: z.string().min(1),
    op_id: IdSchema,
    operation_token: z.string().min(1),
    checkpoint_id: IdSchema,
    checkpoint_revision: z.number().int().min(1),
    allocation: AllocationRefSchema,
    storage_op_prefix: z.string().min(1),
    limits: WorkspaceManifestLimitsSchema,
  })
  .strict();
export type CheckpointSaveCaptureOrder = z.infer<typeof CheckpointSaveCaptureOrderSchema>;

/** Typed checkpoint_save_capture command: no workspace root, no raw caller key. */
export const CheckpointSaveCaptureCommandSchema = z
  .object({
    command_kind: z.literal("checkpoint_save_capture"),
    command_id: IdSchema,
    tenant: z.string().min(1),
    env_id: IdSchema,
    generation: z.number().int().min(1),
    owner_id: IdSchema,
    agent_incarnation_id: z.string().min(1),
    op_id: IdSchema,
    operation_token: z.string().min(1),
    checkpoint_id: IdSchema,
    checkpoint_revision: z.number().int().min(1),
    allocation: AllocationRefSchema,
    storage: z.object({ op_prefix: z.string().min(1) }).strict(),
    limits: WorkspaceManifestLimitsSchema,
  })
  .strict();
export type CheckpointSaveCaptureCommand = z.infer<typeof CheckpointSaveCaptureCommandSchema>;

/** Checkpoint transport/reference authority (structural; @ecf/storage-compatible). */
export interface CheckpointSaveTransportAuthority {
  putCheckpointObjects(input: {
    tenant: string;
    op_id: string;
    checkpoint_id: string;
    archive_bytes: Uint8Array;
    manifest_bytes: Uint8Array;
  }): Promise<{
    archive_object_ref: ImmutableObjectRef;
    manifest_object_ref: ImmutableObjectRef;
    archive_key: string;
    manifest_key: string;
    backing: DurableCheckpointBacking;
  }>;
}

const SERVICE_DEPS_KEYS: readonly string[] = ["store", "registry", "now", "limits"];

export interface CheckpointSaveServiceDeps {
  store: Store;
  registry: EnvironmentAgentRegistry;
  now?: () => Timestamp;
  limits?: WorkspaceManifestLimits;
}

export interface CheckpointSaveClaimRequest {
  tenant: string;
  env_id: string;
  request_key: string;
  input: Record<string, unknown>;
  expected_generation: number;
  expected_state_version: number;
}

export type CheckpointSaveClaim =
  | {
      kind: "created";
      environment_operation: EnvironmentOperation;
      operation_token: string;
      reservation: { checkpoint_id: string; checkpoint_revision: number };
      capture_command: CheckpointSaveCaptureCommand;
      environment_state_after: string;
    }
  | { kind: "observe_existing"; environment_operation: EnvironmentOperation };

export interface CheckpointSaveCompletionInput {
  attempt: CheckpointPublicationAttempt;
  descriptor: CheckpointDescriptor;
  backing: DurableCheckpointBacking;
  idle: EnvironmentIdleFacts;
  operation_token: string;
}

export interface CheckpointSaveObservation {
  verdict: "admit_new" | "observe_existing" | "conflict";
  operation: EnvironmentOperation | null;
}

export class CheckpointSaveService {
  private readonly store: Store;
  private readonly registry: EnvironmentAgentRegistry;
  private readonly now: () => Timestamp;
  private readonly limits: WorkspaceManifestLimits;

  constructor(deps: CheckpointSaveServiceDeps) {
    // CHK002-DC-K3/MN: strict dependency admission — a deps object carrying a
    // release/terminate/provider/restore/GC effect hook is rejected outright.
    for (const key of Object.keys(deps)) {
      if (!SERVICE_DEPS_KEYS.includes(key)) {
        throw new EcfError("validation", `checkpoint save service rejects unsupported dependency key ${JSON.stringify(key)}`);
      }
    }
    if (deps.store == null || deps.registry == null) {
      throw new EcfError("validation", "checkpoint save service requires the Environment Store and ENV003 command registry");
    }
    this.store = deps.store;
    this.registry = deps.registry;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.limits = deps.limits == null
      ? { max_entries: 100_000, max_file_bytes: 16 * 1024 ** 3, max_total_file_bytes: 64 * 1024 ** 3 }
      : WorkspaceManifestLimitsSchema.parse(deps.limits);
  }

  /**
   * Tx1 claim + single Save-capture dispatch. Same request key + same input
   * observes the same durable op and never re-dispatches capture; same key
   * + different input conflicts before any effect.
   */
  claim(request: CheckpointSaveClaimRequest): CheckpointSaveClaim {
    const inputHash = `sha256:${sha256Hex(stableStringify(request.input))}`;
    const claimed = this.store.claimCheckpointSave({
      tenant: request.tenant,
      env_id: request.env_id,
      request_key: request.request_key,
      input_hash: inputHash,
      expected_generation: request.expected_generation,
      expected_state_version: request.expected_state_version,
      now: this.now(),
    });
    if (claimed.kind === "observe_existing") {
      return { kind: "observe_existing", environment_operation: claimed.operation };
    }
    const allocation = this.requireCurrentAllocation(request.env_id, request.expected_generation);
    const order = CheckpointSaveCaptureOrderSchema.parse({
      tenant: request.tenant,
      env_id: request.env_id,
      generation: request.expected_generation,
      owner_id: claimed.owner.owner_id,
      agent_incarnation_id: claimed.owner.agent_incarnation_id,
      op_id: claimed.operation.op_id,
      operation_token: claimed.operation_token,
      checkpoint_id: claimed.reservation.checkpoint_id,
      checkpoint_revision: claimed.reservation.checkpoint_revision,
      allocation,
      storage_op_prefix: checkpointSaveStoragePrefix(request.tenant, claimed.operation.op_id, claimed.reservation.checkpoint_id),
      limits: this.limits,
    });
    const captureCommand = this.registry.queueCheckpointSaveCapture({
      fence: {
        envId: request.env_id,
        opId: claimed.operation.op_id,
        operationToken: claimed.operation_token,
        generation: request.expected_generation,
        ownerId: claimed.owner.owner_id,
        stateVersion: claimed.environment.state_version,
      },
      allocation,
      order,
    });
    return {
      kind: "created",
      environment_operation: claimed.operation,
      operation_token: claimed.operation_token,
      reservation: claimed.reservation,
      capture_command: captureCommand,
      environment_state_after: claimed.environment.state,
    };
  }

  /**
   * Tx2 completion: validates the authenticated completion shapes and
   * delegates the CHK001 publication decision + atomic mutation to the
   * dedicated Store primitive (decision recomputed inside the transaction).
   */
  complete(input: CheckpointSaveCompletionInput): {
    environment_operation: EnvironmentOperation;
    current: CurrentCheckpointRef;
  } {
    const attempt = CheckpointPublicationAttemptSchema.parse(input.attempt);
    const descriptor = CheckpointDescriptorSchema.parse(input.descriptor);
    const backing = DurableCheckpointBackingSchema.parse(input.backing);
    const idle = EnvironmentIdleFactsSchema.parse(input.idle);
    if (descriptor.produced_by.op_id !== attempt.expected_op_id) {
      throw new EcfError("validation", "checkpoint descriptor was not produced by the claimed Save operation");
    }
    const published = this.store.publishCheckpoint({
      attempt,
      descriptor,
      backing,
      idle,
      operation_token: input.operation_token,
      now: this.now(),
    });
    return {
      environment_operation: published.operation,
      current: { checkpoint_id: published.checkpoint_id, checkpoint_revision: published.checkpoint_revision },
    };
  }

  /** Dedicated Save failure terminalizer; restores READY idle, retains current. */
  fail(input: {
    env_id: string;
    op_id: string;
    operation_token: string;
    generation: number;
    state_version: number;
    error_text: string;
  }): EnvironmentOperation {
    return this.store.failCheckpointSave({ ...input, now: this.now() });
  }

  /** Durable op-history observation; never re-dispatches or recaptures. */
  observe(request: Pick<CheckpointSaveClaimRequest, "env_id" | "request_key" | "input">): CheckpointSaveObservation {
    const inputHash = `sha256:${sha256Hex(stableStringify(request.input))}`;
    const history = this.store.listEnvironmentHistory(request.env_id, 100);
    const existing = history.operations.find((candidate) => candidate.idempotency_key === request.request_key);
    const verdict = resolveCheckpointSaveIdempotency(
      existing == null
        ? undefined
        : { idempotency_key: existing.idempotency_key, input_hash: existing.input_hash, checkpoint_id: existing.pinned_checkpoint_id ?? null },
      { idempotency_key: request.request_key, input_hash: inputHash },
    );
    if (verdict.kind === "admit_new") return { verdict: "admit_new", operation: null };
    if (verdict.kind === "conflict") return { verdict: "conflict", operation: existing ?? null };
    return { verdict: "observe_existing", operation: existing ?? null };
  }

  private requireCurrentAllocation(envId: string, generation: number): AllocationRef {
    const live = this.store.findLiveAllocation("environment", envId, generation);
    if (live == null || live.state !== "live") {
      throw new EcfError("conflict", "checkpoint save requires the current live Environment allocation");
    }
    if (live.resource_kind === "fixed_pool") {
      return { kind: "fixed_pool", allocation_id: live.allocation_id };
    }
    if (live.resource_kind === "lease" && live.lease_id != null && live.lease_epoch != null) {
      return { kind: "lease", lease_id: live.lease_id, epoch: live.lease_epoch };
    }
    throw new EcfError("conflict", "current Environment allocation has no representable AllocationRef");
  }
}

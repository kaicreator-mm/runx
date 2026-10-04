/**
 * RES001 Release Orchestration service (control plane).
 *
 * Drives the RELEASE protocol end-to-end: fenced RELEASING claim (Q2a), the
 * release-internal Save under the SAME RELEASE op token (Q1-A publication
 * scope + Q3-A release capture seam, CHK002 node handler reused unchanged),
 * the CHECKPOINT_COMMITTED(C2) publication transaction, the RELEASING_COMPUTE
 * effect-identity record (Q2b) followed by exactly one ALLOC001
 * releaseEnvironment call for the exact recorded allocation/owner/epoch, and
 * the one-transaction RELEASED commit (Q2c). Save-phase failures restore READY
 * with the owner retained (Q2d, K3); post-C2 ambiguity stays RELEASING with C2
 * and retries reuse the recorded effect identity only (K4). No second public
 * Save, no recapture-as-retry, no destructive Release-without-Save, no false
 * RELEASED (never from AMBIGUOUS / REJECTED_NOT_OWNER / runtime loss).
 * All state writes delegate to the fenced Store primitives; this service
 * performs no SQL.
 */
import {
  CHK001_CONTRACT_VERSION,
  CheckpointDescriptorSchema,
  CheckpointPublicationAttemptSchema,
  DurableCheckpointBackingSchema,
  EcfError,
  WORKSPACE_CONTRACT_VERSION,
  WorkspaceManifestLimitsSchema,
  releaseEffectsInvocable,
  releaseTerminalState,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  CheckpointDescriptor,
  CheckpointPublicationAttempt,
  CurrentCheckpointRef,
  DurableCheckpointBacking,
  Environment,
  EnvironmentIdleFacts,
  EnvironmentOperation,
  Timestamp,
  WorkspaceManifestLimits,
} from "@ecf/contracts";
import { checkpointSaveStoragePrefix } from "./checkpoint-save.ts";
import type { CheckpointSaveCaptureCommand, CheckpointSaveCaptureOrder } from "./checkpoint-save.ts";
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";
import { EnvironmentServiceError } from "./environments.ts";
import type { EnvironmentService } from "./environments.ts";
import type { TrustedRuntimePrincipal } from "./runtime-revisions.ts";
import { environmentReleaseEffectKey, RELEASE_C2_FACT_PREFIX, RELEASE_EFFECT_FACT_PREFIX } from "./store/sqlite.ts";
import type { EnvironmentFence, Store } from "./store/sqlite.ts";
import type { EnvironmentReleaseInput, EnvironmentReleaseResult } from "./allocation.ts";

/** Release op-id derivation — mirrors the Q2a claim primitive exactly. */
function releaseOperationId(envId: string, requestKey: string, inputHash: string): string {
  return `env-op-${sha256Hex(stableStringify({ env_id: envId, kind: "RELEASE", request_key: requestKey, input_hash: inputHash })).slice(0, 40)}`;
}

export interface ReleaseEffectFact {
  allocation_id: string;
  effect_key: string;
}

export interface ReleaseC2Fact {
  checkpoint_id: string;
  checkpoint_revision: number;
  prior_published_revision: number;
}

/** Parse the Q4-A op-internal effect-identity fact (defensive; unknown entries ignored). */
export function parseReleaseEffectFact(entries: readonly string[]): ReleaseEffectFact | null {
  let found: ReleaseEffectFact | null = null;
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry.startsWith(RELEASE_EFFECT_FACT_PREFIX)) continue;
    const rest = entry.slice(RELEASE_EFFECT_FACT_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep <= 0 || sep === rest.length - 1) continue;
    const parsed = { allocation_id: rest.slice(0, sep), effect_key: rest.slice(sep + 1) };
    if (found != null && (found.allocation_id !== parsed.allocation_id || found.effect_key !== parsed.effect_key)) {
      throw new EcfError("validation", "release op carries conflicting effect facts");
    }
    found = parsed;
  }
  return found;
}

/** Parse the Q4-A op-internal C2 fact (defensive; unknown entries ignored). */
export function parseReleaseC2Fact(entries: readonly string[]): ReleaseC2Fact | null {
  let found: ReleaseC2Fact | null = null;
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry.startsWith(RELEASE_C2_FACT_PREFIX)) continue;
    const rest = entry.slice(RELEASE_C2_FACT_PREFIX.length);
    const parts = rest.split(":");
    const id = parts[0];
    if (parts.length !== 3 || id == null || id === "") continue;
    const revision = Number(parts[1]);
    const prior = Number(parts[2]);
    if (!Number.isInteger(revision) || revision < 1 || !Number.isInteger(prior) || prior < 0) continue;
    const parsed = { checkpoint_id: id, checkpoint_revision: revision, prior_published_revision: prior };
    if (found != null && (found.checkpoint_id !== parsed.checkpoint_id || found.checkpoint_revision !== parsed.checkpoint_revision)) {
      throw new EcfError("validation", "release op carries conflicting C2 facts");
    }
    found = parsed;
  }
  return found;
}

/** The allocator capability RES001 composes — exactly the AllocationManager.releaseEnvironment shape. */
export interface EnvironmentReleaseComputePort {
  releaseEnvironment(input: EnvironmentReleaseInput): Promise<EnvironmentReleaseResult>;
}

const SERVICE_DEPS_KEYS: readonly string[] = ["store", "registry", "environments", "allocator", "now", "limits"];

export interface ReleaseOrchestrationDeps {
  store: Store;
  registry: EnvironmentAgentRegistry;
  environments: EnvironmentService;
  allocator: EnvironmentReleaseComputePort;
  now?: () => Timestamp;
  limits?: WorkspaceManifestLimits;
}

export interface ReleaseRequest {
  principal: TrustedRuntimePrincipal;
  tenant: string;
  env_id: string;
  request_key: string;
  input: Record<string, unknown>;
  expected_generation: number;
  expected_state_version: number;
}

export type ReleaseOutcome =
  | {
      kind: "released";
      environment: Environment;
      operation: EnvironmentOperation;
      checkpoint: CurrentCheckpointRef;
      allocation_outcome: "RELEASED" | "ALREADY_RELEASED";
    }
  | { kind: "save_failed"; operation: EnvironmentOperation; reason: string }
  | { kind: "ambiguous"; operation: EnvironmentOperation; checkpoint: CurrentCheckpointRef; reason: string }
  | { kind: "not_owner"; operation: EnvironmentOperation; reason: string }
  | { kind: "observe_existing"; operation: EnvironmentOperation };

export interface ReleaseReconstruction {
  op_id: string;
  env_id: string;
  phase: EnvironmentOperation["phase"];
  requires_verification: boolean;
  resolution: "terminal" | "save_phase_unresolved" | "post_c2_compute";
  c2: ReleaseC2Fact | null;
  effect: ReleaseEffectFact | null;
  c2_checkpoint_row_present: boolean;
  allocation_id: string | null;
  allocation_state: string | null;
  allocation_release_effect_key: string | null;
}

interface CapturedSave {
  attempt: CheckpointPublicationAttempt;
  descriptor: CheckpointDescriptor;
  backing: DurableCheckpointBacking;
  allocationId: string;
}

interface ClaimedRelease {
  kind: "created";
  environment: Environment;
  operation: EnvironmentOperation;
  operation_token: string;
  reservation: { checkpoint_id: string; checkpoint_revision: number };
  owner: { owner_id: string; agent_incarnation_id: string };
}

const CAPTURED_IDLE_FACTS: EnvironmentIdleFacts = Object.freeze({
  // The CHK002 node handler returns CAPTURED only after the incarnation fence,
  // true quiescence (no command in flight) and the current-Workspace-Root
  // check all held, and the put/readback verification completed.
  shell_parent_exited: true,
  owned_descendants_reaped: true,
  owned_container_reaped: true,
  gate_torn_down: true,
});

export class ReleaseOrchestrationService {
  private readonly store: Store;
  private readonly registry: EnvironmentAgentRegistry;
  private readonly environments: EnvironmentService;
  private readonly allocator: EnvironmentReleaseComputePort;
  private readonly now: () => Timestamp;
  private readonly limits: WorkspaceManifestLimits;

  constructor(deps: ReleaseOrchestrationDeps) {
    // RES001-DC (strict dependency admission, CheckpointSaveService model): a
    // deps object carrying any capability beyond the bound set is rejected.
    for (const key of Object.keys(deps)) {
      if (!SERVICE_DEPS_KEYS.includes(key)) {
        throw new EcfError("validation", `release orchestration rejects unsupported dependency key ${JSON.stringify(key)}`);
      }
    }
    if (deps.store == null || deps.registry == null || deps.environments == null || deps.allocator == null) {
      throw new EcfError("validation", "release orchestration requires the Store, ENV003 registry, EnvironmentService and the ALLOC001 release port");
    }
    if (typeof deps.allocator.releaseEnvironment !== "function") {
      throw new EcfError("validation", "release orchestration allocator port must expose exactly releaseEnvironment");
    }
    this.store = deps.store;
    this.registry = deps.registry;
    this.environments = deps.environments;
    this.allocator = deps.allocator;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.limits = deps.limits == null
      ? { max_entries: 100_000, max_file_bytes: 16 * 1024 ** 3, max_total_file_bytes: 64 * 1024 ** 3 }
      : WorkspaceManifestLimitsSchema.parse(deps.limits);
  }

  /**
   * Protocol steps 1–5 (EXECUTION_CONTRACT §2). Same request key + same input
   * observes the same durable op at every phase; same key + different input
   * conflicts before any effect.
   */
  async release(request: ReleaseRequest): Promise<ReleaseOutcome> {
    const inputHash = `sha256:${sha256Hex(stableStringify(request.input))}`;
    // Tenant authorization through the ENV002 service surface (hides
    // tombstoned and cross-tenant environments before any claim).
    const visible = this.environments.get(request.principal, request.env_id);
    if (visible == null) {
      throw new EnvironmentServiceError("not_found", `environment ${request.env_id} is not visible to this principal`);
    }
    // Observe-before-claim via the content-derived durable op id (CHK002 R2
    // P2-04 pattern): same key + input observes the same op at any history age.
    const existing = this.store.getEnvironmentOperation(releaseOperationId(request.env_id, request.request_key, inputHash));
    if (existing != null && existing.kind === "RELEASE") {
      return this.driveExisting(existing);
    }
    // Step 1: fenced RELEASING claim (Q2a). The claim re-runs ENV001 admission
    // and re-checks idempotency against the current durable rows.
    const claimed = this.store.claimEnvironmentRelease({
      tenant: request.tenant,
      env_id: request.env_id,
      request_key: request.request_key,
      input_hash: inputHash,
      expected_generation: request.expected_generation,
      expected_state_version: request.expected_state_version,
      now: this.now(),
    });
    if (claimed.kind === "observe_existing") {
      return this.driveExisting(claimed.operation);
    }
    // Steps 2–3: internal Save under the SAME RELEASE op token, then C2.
    let published = false;
    try {
      const captured = await this.dispatchInternalSaveCapture(claimed, request, inputHash);
      const c2 = this.publishC2(claimed, captured);
      published = true;
      // Steps 4–5: RELEASING_COMPUTE + RELEASED terminal.
      return await this.computeAndCommit(claimed.operation, c2, captured.allocationId);
    } catch (error) {
      if (!published) {
        // Pre-C2 failure: whole-op compensation (K3) — FAILED + READY with
        // owner/allocation/current retained; release calls stay 0. The
        // dedicated restore primitive refuses any post-publication op, so a
        // racing C2 can never be rolled back through this path.
        this.compensateClaimedRelease(claimed, error);
      }
      throw error;
    }
  }

  /**
   * Restart reconstruction projection (F4): verification only — no writer
   * authority, no automatic replay of node commands, no release effect.
   */
  reconstruct(op: EnvironmentOperation): ReleaseReconstruction {
    if (op.kind !== "RELEASE") {
      throw new EcfError("validation", "reconstruction applies only to RELEASE operations");
    }
    const c2 = parseReleaseC2Fact(op.effect_ids);
    const effect = parseReleaseEffectFact(op.effect_ids);
    const c2RowPresent = c2 != null && this.store.getCheckpoint(c2.checkpoint_id) != null;
    const allocationRow = effect != null ? this.store.getAllocation(effect.allocation_id) : undefined;
    const resolution: ReleaseReconstruction["resolution"] =
      op.phase === "COMPLETED" || op.phase === "FAILED"
        ? "terminal"
        : c2 == null
          ? "save_phase_unresolved"
          : "post_c2_compute";
    // The frozen ENV002 terminal authority re-stated (never evaluates to a
    // false RELEASED here: ownership_released is reported only from the
    // durable allocation row).
    releaseTerminalState({
      save_failed: op.phase === "FAILED",
      checkpoint_committed: c2RowPresent,
      ownership_released: allocationRow?.state === "released" && allocationRow.release_effect_key === effect?.effect_key,
    });
    return {
      op_id: op.op_id,
      env_id: op.env_id,
      phase: op.phase,
      requires_verification: op.phase === "ADMITTED" || op.phase === "RUNNING",
      resolution,
      c2,
      effect,
      c2_checkpoint_row_present: c2RowPresent,
      allocation_id: allocationRow?.allocation_id ?? null,
      allocation_state: allocationRow?.state ?? null,
      allocation_release_effect_key: allocationRow?.release_effect_key ?? null,
    };
  }

  /**
   * Same-key re-drive of an observed op (idempotent retry / restart
   * convergence). Terminal ops only observe. A live op without a C2 fact is
   * in the unresolved internal-SAVING phase and resolves per the CHK002
   * failure rules: FAILED via Q2d, READY retained, zero release calls, no
   * implicit second capture under a stale token. A live op with a C2 fact
   * re-drives RELEASING_COMPUTE with the recorded effect identity only.
   */
  private async driveExisting(op: EnvironmentOperation): Promise<ReleaseOutcome> {
    if (op.kind !== "RELEASE") {
      throw new EcfError("validation", "release re-drive applies only to RELEASE operations");
    }
    if (op.phase === "COMPLETED" || op.phase === "FAILED") {
      return { kind: "observe_existing", operation: op };
    }
    const c2 = parseReleaseC2Fact(op.effect_ids);
    // K2/K3 exported gate: release effects are invocable only after the
    // internal Save committed. A missing C2 fact fails the gate and the
    // allocator is never reached.
    if (!releaseEffectsInvocable(c2 == null)) {
      const restored = this.store.restoreEnvironmentReleaseReady({
        env_id: op.env_id,
        op_id: op.op_id,
        operation_token: this.requireOperationToken(op.op_id),
        generation: op.expected_generation,
        state_version: op.expected_state_version,
        error_text: "release-internal save phase did not commit; resolved per CHK002 failure rules (no recapture, no release)",
        now: this.now(),
      });
      return { kind: "save_failed", operation: restored, reason: "internal save phase unresolved (no committed C2)" };
    }
    const c2Ref: CurrentCheckpointRef = { checkpoint_id: c2!.checkpoint_id, checkpoint_revision: c2!.checkpoint_revision };
    const effect = parseReleaseEffectFact(op.effect_ids);
    const allocationId = effect?.allocation_id ?? this.requireLiveAllocationId(op);
    const effectKey = effect?.effect_key
      ?? environmentReleaseEffectKey(op.env_id, op.op_id, allocationId);
    return this.computeFrom(op, c2Ref, allocationId, effectKey);
  }

  /** Steps 2–3 for a freshly claimed op: single capture dispatch + C2 publish. */
  private async dispatchInternalSaveCapture(
    claimed: ClaimedRelease,
    request: ReleaseRequest,
    inputHash: string,
  ): Promise<CapturedSave> {
    const allocationId = this.requireLiveAllocationId(claimed.operation);
    const allocation = this.requireAllocationRef(allocationId);
    const order: CheckpointSaveCaptureOrder = {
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
    };
    const fence: EnvironmentFence = {
      envId: request.env_id,
      opId: claimed.operation.op_id,
      operationToken: claimed.operation_token,
      generation: request.expected_generation,
      ownerId: claimed.owner.owner_id,
      stateVersion: claimed.environment.state_version,
    };
    // Q3-A seam: exactly one minted command per RELEASE op; same immutable
    // input observes the same command, mutated input conflicts.
    const command = this.registry.queueReleaseCheckpointCapture({ fence, allocation, order });
    const raw = await this.registry.dispatchReleaseCheckpointCapture(command);
    return this.capturedSaveFrom(claimed, request, inputHash, allocationId, raw);
  }

  private capturedSaveFrom(
    claimed: ClaimedRelease,
    request: ReleaseRequest,
    inputHash: string,
    allocationId: string,
    raw: unknown,
  ): CapturedSave {
    const outcome = (raw ?? {}) as {
      disposition?: unknown;
      entry_count?: unknown;
      archive_object_ref?: unknown;
      manifest_object_ref?: unknown;
      backing?: unknown;
    };
    if (outcome.disposition !== "CAPTURED") {
      const detail = typeof outcome.disposition === "string" ? outcome.disposition : "no capture outcome";
      throw new EcfError("conflict", `release-internal capture did not succeed: ${detail}`);
    }
    const backing = DurableCheckpointBackingSchema.parse(outcome.backing);
    const entryCount = typeof outcome.entry_count === "number" && Number.isInteger(outcome.entry_count) && outcome.entry_count >= 0
      ? outcome.entry_count
      : -1;
    if (entryCount < 0) {
      throw new EcfError("validation", "captured release-internal save outcome carries no bounded entry count");
    }
    const archiveSha = backing.expected_archive_sha256;
    const manifestSha = backing.expected_manifest_sha256;
    const attempt = CheckpointPublicationAttemptSchema.parse({
      tenant: request.tenant,
      env_id: request.env_id,
      expected_generation: claimed.operation.expected_generation,
      expected_state_version: claimed.operation.expected_state_version,
      expected_owner_id: claimed.owner.owner_id,
      expected_op_id: claimed.operation.op_id,
      reserved_revision: claimed.reservation.checkpoint_revision,
      current_published_revision: this.currentPublishedRevision(claimed.environment.current_checkpoint_id),
      expected_archive_sha256: archiveSha,
      expected_archive_size_bytes: backing.expected_archive_size_bytes,
      expected_manifest_sha256: manifestSha,
      expected_manifest_size_bytes: backing.expected_manifest_size_bytes,
      idempotency_key: request.request_key,
      input_hash: inputHash,
    });
    const revision = this.store.getRevision(claimed.environment.revision_id);
    if (revision == null) {
      throw new EcfError("conflict", "release-internal save requires the environment's durable RT003 revision");
    }
    const descriptor = CheckpointDescriptorSchema.parse({
      contract_version: CHK001_CONTRACT_VERSION,
      checkpoint_id: claimed.reservation.checkpoint_id,
      tenant: request.tenant,
      env_id: request.env_id,
      checkpoint_revision: claimed.reservation.checkpoint_revision,
      workspace_contract_version: WORKSPACE_CONTRACT_VERSION,
      runtime: {
        revision_id: claimed.environment.revision_id,
        platform: revision.platform,
        manifest_digest: revision.manifest_digest,
      },
      archive: {
        sha256: archiveSha,
        size_bytes: backing.expected_archive_size_bytes,
        object_ref: outcome.archive_object_ref,
      },
      manifest: {
        sha256: manifestSha,
        size_bytes: backing.expected_manifest_size_bytes,
        entry_count: entryCount,
        object_ref: outcome.manifest_object_ref,
      },
      produced_by: {
        op_id: claimed.operation.op_id,
        owner_id: claimed.owner.owner_id,
        generation: claimed.operation.expected_generation,
        state_version: claimed.operation.expected_state_version,
      },
      committed_at: this.now(),
    });
    return { attempt, descriptor, backing, allocationId };
  }

  /** Step 3: the release-scoped C2 publication transaction (Q1-A scope). */
  private publishC2(claimed: ClaimedRelease, captured: CapturedSave): CurrentCheckpointRef {
    const published = this.store.publishEnvironmentReleaseCheckpoint({
      attempt: captured.attempt,
      descriptor: captured.descriptor,
      backing: captured.backing,
      idle: CAPTURED_IDLE_FACTS,
      operation_token: claimed.operation_token,
      now: this.now(),
    });
    return { checkpoint_id: published.checkpoint_id, checkpoint_revision: published.checkpoint_revision };
  }

  /**
   * Steps 4–5 for a freshly claimed op: persist the effect identity, call the
   * allocator once, commit RELEASED (or surface AMBIGUOUS/REJECTED_NOT_OWNER).
   */
  private async computeAndCommit(
    operation: EnvironmentOperation,
    c2: CurrentCheckpointRef,
    allocationId: string,
  ): Promise<ReleaseOutcome> {
    const effectKey = environmentReleaseEffectKey(operation.env_id, operation.op_id, allocationId);
    return this.computeFrom(operation, c2, allocationId, effectKey);
  }

  /**
   * RELEASING_COMPUTE + RELEASED terminal, shared by the fresh path and the
   * same-key re-drive (K4: the effect identity is deterministic from
   * (env_id, op_id, allocation_id) and is persisted BEFORE the allocator call).
   */
  private async computeFrom(
    operation: EnvironmentOperation,
    c2: CurrentCheckpointRef,
    allocationId: string,
    effectKey: string,
  ): Promise<ReleaseOutcome> {
    const envId = operation.env_id;
    const token = this.requireOperationToken(operation.op_id);
    const envBefore = this.requireEnvironment(envId);
    const recordFence: EnvironmentFence = {
      envId,
      opId: operation.op_id,
      operationToken: token,
      generation: operation.expected_generation,
      ownerId: operation.pinned_owner_id ?? null,
      stateVersion: envBefore.state_version,
    };
    // K2: the effect identity is durably recorded before the release call.
    this.store.recordEnvironmentReleaseEffect({
      fence: recordFence,
      allocationId,
      effectKey,
      updatedAt: this.now(),
    });
    // Exactly one release call per drive, for the exact durable allocation
    // identities — never caller-supplied (contract §2.4).
    const allocation = this.store.getAllocation(allocationId);
    if (allocation == null) {
      throw new EcfError("conflict", `recorded release allocation ${allocationId} vanished before the release call`);
    }
    const result = await this.allocator.releaseEnvironment({
      consumer: {
        consumer_kind: "environment",
        env_id: allocation.consumer_id,
        owner_id: allocation.owner_id,
        generation: allocation.generation,
      },
      allocationId,
      epoch: allocation.lease_epoch ?? undefined,
      effectKey,
    });
    if (result.status === "AMBIGUOUS") {
      // Stay RELEASING with C2 current; the recorded effect is retained; the
      // same-key retry converges on the same effect identity (K4).
      return {
        kind: "ambiguous",
        operation: this.requireOperation(operation.op_id),
        checkpoint: c2,
        reason: result.reason,
      };
    }
    if (result.status === "REJECTED_NOT_OWNER") {
      // Implementation/fence defect surfaced as evidence; state stays
      // RELEASING, never RELEASED; routed to review (contract §2.4).
      return {
        kind: "not_owner",
        operation: this.requireOperation(operation.op_id),
        reason: result.reason,
      };
    }
    // RELEASED | ALREADY_RELEASED: verified ownership closure + one-transaction
    // RELEASED commit (K1). The commit re-verifies the released allocation row
    // and its release_effect_key inside the transaction.
    const envAfterRelease = this.requireEnvironment(envId);
    const committed = this.store.commitEnvironmentRelease({
      fence: {
        envId,
        opId: operation.op_id,
        operationToken: token,
        generation: operation.expected_generation,
        ownerId: operation.pinned_owner_id ?? null,
        stateVersion: envAfterRelease.state_version,
      },
      allocationId,
      effectKey,
      allocationOutcome: result.status,
      releasedAt: this.now(),
    });
    return {
      kind: "released",
      environment: committed,
      operation: this.requireOperation(operation.op_id),
      checkpoint: c2,
      allocation_outcome: result.status,
    };
  }

  /** Best-effort whole-op compensation for pre-C2 failures (K3, Q2d). */
  private compensateClaimedRelease(claimed: ClaimedRelease, cause: unknown): void {
    const detail = (cause instanceof Error ? cause.message : String(cause)).replace(/[\r\n\t]+/g, " ").slice(0, 300);
    try {
      this.store.restoreEnvironmentReleaseReady({
        env_id: claimed.environment.env_id,
        op_id: claimed.operation.op_id,
        operation_token: claimed.operation_token,
        generation: claimed.operation.expected_generation,
        state_version: claimed.operation.expected_state_version,
        error_text: `release-internal save failed after the durable claim: ${detail}`,
        now: this.now(),
      });
    } catch {
      // The fence stays durably reconstructible from the RELEASE op row for
      // restart resolution; never mask the primary cause.
    }
  }

  private requireEnvironment(envId: string): Environment {
    const env = this.store.getEnvironment(envId);
    if (env == null) throw new EcfError("conflict", `environment ${envId} is not visible`);
    return env;
  }

  private requireOperation(opId: string): EnvironmentOperation {
    const op = this.store.getEnvironmentOperation(opId);
    if (op == null) throw new EcfError("conflict", `release operation ${opId} is not visible`);
    return op;
  }

  private requireOperationToken(opId: string): string {
    const token = this.store.getEnvironmentOperationToken(opId);
    if (token == null) throw new EcfError("conflict", `release operation ${opId} has no durable token`);
    return token;
  }

  private requireLiveAllocationId(op: EnvironmentOperation): string {
    const live = this.store.findLiveAllocation("environment", op.env_id, op.expected_generation);
    if (live == null) {
      throw new EcfError("conflict", "release requires the current live Environment allocation");
    }
    return live.allocation_id;
  }

  private requireAllocationRef(allocationId: string): CheckpointSaveCaptureOrder["allocation"] {
    const record = this.store.getAllocation(allocationId);
    if (record == null) throw new EcfError("conflict", `allocation ${allocationId} is not durable`);
    if (record.resource_kind === "fixed_pool") return { kind: "fixed_pool", allocation_id: record.allocation_id };
    if (record.resource_kind === "lease" && record.lease_id != null && record.lease_epoch != null) {
      return { kind: "lease", lease_id: record.lease_id, epoch: record.lease_epoch };
    }
    throw new EcfError("conflict", "current Environment allocation has no representable AllocationRef");
  }

  private currentPublishedRevision(currentCheckpointId: string | null | undefined): number {
    if (currentCheckpointId == null) return 0;
    const prior = this.store.getCheckpoint(currentCheckpointId);
    if (prior == null) {
      throw new EcfError("conflict", "current checkpoint reference has no durable descriptor row");
    }
    return prior.checkpoint_revision;
  }
}

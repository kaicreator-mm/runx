/**
 * RES002 Resume Orchestration service (control plane).
 *
 * Drives the RESUME protocol end-to-end: the Q1-A pre-claim absence check
 * (typed NO_VALID_CHECKPOINT, zero durable op), the fenced RESUMING claim with
 * the generation advance N -> N+1 (Q2a), the fresh generation-(N+1) owner
 * acquired through ALLOC001 with a deterministic acquire effect key (ENV002
 * create-owner pattern) and recorded under the RESUME op fence, the ENV003
 * exact-revision prepare for the new owner (Q3-A resume prepare seam, unchanged
 * ENV003 dispatch semantics), the CHK003 restore of the PINNED current
 * checkpoint into the fresh owner root through the SEC1-narrowed
 * createCheckpointRestorer chain only (Q3-A restore-install seam; typed
 * statuses persist verbatim, Q5), and the one-transaction fenced READY commit
 * (Q2b: pinned still current ∧ token ∧ generation ∧ verified facts). Any
 * failure after the claim (Q2c) terminalizes the op FAILED with the typed
 * result, restores RELEASED and releases ONLY the new-generation allocation
 * through its recorded identity — the current checkpoint row/pointer is never
 * deleted or modified and the OLD generation's resources are never touched
 * (K3). Old generations stay fenced by the frozen ENV003-K1 fence (K4). No
 * replay of node commands, no implicit re-acquire, no READY without verified
 * restore/currentness/enforcer facts, no historical/rollback restore. All
 * state writes delegate to the fenced Store primitives; this service performs
 * no SQL.
 */
import { z } from "zod";
import {
  AllocationRefSchema,
  CheckpointDescriptorSchema,
  CheckpointRestoreRequestSchema,
  EcfError,
  EnvironmentAgentResultSchema,
  IdSchema,
  RuntimeOwnerSchema,
  WorkspaceManifestLimitsSchema,
  resumeTerminalState,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  AllocationRef,
  CheckpointDescriptor,
  Environment,
  EnvironmentOperation,
  Timestamp,
  WorkspaceManifestLimits,
} from "@ecf/contracts";
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";
import { EnvironmentServiceError } from "./environments.ts";
import type { EnvironmentService } from "./environments.ts";
import type { TrustedRuntimePrincipal } from "./runtime-revisions.ts";
import {
  environmentResumeReleaseEffectKey,
  RESUME_RELEASE_FACT_PREFIX,
} from "./store/sqlite.ts";
import type {
  EnvironmentFence,
  EnvironmentResumeReleaseTarget,
  Store,
} from "./store/sqlite.ts";
import type { EnvironmentAcquireInput, EnvironmentAcquireResult, EnvironmentReleaseInput, EnvironmentReleaseResult } from "./allocation.ts";

/** Resume op-id derivation — mirrors the Q2a claim primitive exactly. */
function resumeOperationId(envId: string, requestKey: string, inputHash: string): string {
  return `env-op-${sha256Hex(stableStringify({ env_id: envId, kind: "RESUME", request_key: requestKey, input_hash: inputHash })).slice(0, 40)}`;
}

// ---------------------------------------------------------------------------
// Q3-A typed resume seams (CP side of the node-local mirror in
// @ecf/node-agent/checkpoint-restore-command.ts). Server-owned identities
// only — never a workspace root path, a raw caller storage key, or a node
// callback. The command schemas are strict; the node-local mirror parses the
// identical shape (checkpoint-capture.ts precedent).
// ---------------------------------------------------------------------------

/** Typed resume-prepare order: create-owner input shape, strict keys. */
export const ResumePrepareOrderSchema = z
  .object({
    tenant: z.string().min(1),
    env_id: IdSchema,
    generation: z.number().int().min(1),
    owner_id: IdSchema,
    agent_incarnation_id: z.string().min(1),
    op_id: IdSchema,
    operation_token: z.string().min(1),
    allocation: AllocationRefSchema,
  })
  .strict();
export type ResumePrepareOrder = z.infer<typeof ResumePrepareOrderSchema>;

/** Typed restore-install order: the PINNED descriptor + typed restore request. */
export const CheckpointRestoreInstallOrderSchema = z
  .object({
    tenant: z.string().min(1),
    env_id: IdSchema,
    generation: z.number().int().min(1),
    owner_id: IdSchema,
    agent_incarnation_id: z.string().min(1),
    op_id: IdSchema,
    operation_token: z.string().min(1),
    allocation: AllocationRefSchema,
    checkpoint_id: IdSchema,
    checkpoint_revision: z.number().int().min(1),
    descriptor: CheckpointDescriptorSchema,
    request: CheckpointRestoreRequestSchema,
    runtime_limits: WorkspaceManifestLimitsSchema,
  })
  .strict();
export type CheckpointRestoreInstallOrder = z.infer<typeof CheckpointRestoreInstallOrderSchema>;

/** Typed checkpoint_restore_install command: no workspace root, no raw caller key. */
export const CheckpointRestoreInstallCommandSchema = z
  .object({
    command_kind: z.literal("checkpoint_restore_install"),
    command_id: IdSchema,
    tenant: z.string().min(1),
    env_id: IdSchema,
    generation: z.number().int().min(1),
    owner_id: IdSchema,
    agent_incarnation_id: z.string().min(1),
    op_id: IdSchema,
    operation_token: z.string().min(1),
    allocation: AllocationRefSchema,
    checkpoint_id: IdSchema,
    checkpoint_revision: z.number().int().min(1),
    descriptor: CheckpointDescriptorSchema,
    request: CheckpointRestoreRequestSchema,
    runtime_limits: WorkspaceManifestLimitsSchema,
  })
  .strict();
export type CheckpointRestoreInstallCommand = z.infer<typeof CheckpointRestoreInstallCommandSchema>;

/**
 * Q5 typed failure outcome (Q4-A pack-local result object). `checkpoint_status`
 * carries the exact CHK003 CheckpointRestoreStatus verbatim when the restore
 * failed; absence (NO_VALID_CHECKPOINT) and invalidity are distinct classes.
 */
export const RESUME_FAILURE_OUTCOMES = [
  "NO_VALID_CHECKPOINT",
  "ACQUIRE_REJECTED",
  "PREPARE_FAILED",
  "RESTORE_FAILED",
  "COMMIT_CONFLICT",
  "DISPATCH_REFUSED",
  "RESTART_RESOLVED",
] as const;
export type ResumeFailureOutcome = (typeof RESUME_FAILURE_OUTCOMES)[number];

export interface ResumeFailureResult {
  outcome: ResumeFailureOutcome;
  reason: string;
  /** Exact CHK003 status class (verbatim) when outcome is RESTORE_FAILED. */
  checkpoint_status?: string;
}

/** Parse the Q4-A op-internal new-generation release fact (defensive). */
export function parseResumeReleaseEffectFact(entries: readonly string[]): EnvironmentResumeReleaseTarget | null {
  let found: EnvironmentResumeReleaseTarget | null = null;
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry.startsWith(RESUME_RELEASE_FACT_PREFIX)) continue;
    const rest = entry.slice(RESUME_RELEASE_FACT_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep <= 0 || sep === rest.length - 1) continue;
    const parsed = { allocation_id: rest.slice(0, sep), effect_key: rest.slice(sep + 1) };
    if (found != null && (found.allocation_id !== parsed.allocation_id || found.effect_key !== parsed.effect_key)) {
      throw new EcfError("validation", "resume op carries conflicting release facts");
    }
    found = parsed;
  }
  return found;
}

/** The allocator capability RES002 composes — exactly acquireEnvironment/releaseEnvironment. */
export interface EnvironmentResumeComputePort {
  acquireEnvironment(input: EnvironmentAcquireInput): Promise<EnvironmentAcquireResult>;
  releaseEnvironment(input: EnvironmentReleaseInput): Promise<EnvironmentReleaseResult>;
}

const SERVICE_DEPS_KEYS: readonly string[] = ["store", "registry", "environments", "allocator", "now", "limits"];

export interface ResumeOrchestrationDeps {
  store: Store;
  registry: EnvironmentAgentRegistry;
  environments: EnvironmentService;
  allocator: EnvironmentResumeComputePort;
  now?: () => Timestamp;
  limits?: WorkspaceManifestLimits;
}

export interface ResumeRequest {
  principal: TrustedRuntimePrincipal;
  tenant: string;
  env_id: string;
  request_key: string;
  input: Record<string, unknown>;
  expected_generation: number;
  expected_state_version: number;
  /** Composition-resolved identity of the NEW (replacement) worker (Q6/WIR001). */
  worker: { agent_incarnation_id: string };
}

export type ResumeOutcome =
  | {
      kind: "ready";
      environment: Environment;
      operation: EnvironmentOperation;
      owner_id: string;
      restored: { checkpoint_id: string; checkpoint_revision: number; target_root: string };
    }
  | { kind: "no_valid_checkpoint"; reason: string }
  | { kind: "failed"; operation: EnvironmentOperation; result: ResumeFailureResult }
  | { kind: "ambiguous"; operation: EnvironmentOperation; reason: string }
  | { kind: "observe_existing"; operation: EnvironmentOperation };

export interface ResumeReconstruction {
  op_id: string;
  env_id: string;
  phase: EnvironmentOperation["phase"];
  requires_verification: boolean;
  resolution: "terminal" | "interrupted_pre_acquire" | "interrupted_post_acquire";
  pinned_checkpoint_id: string | null;
  pinned_checkpoint_row_present: boolean;
  new_generation_allocation_id: string | null;
  new_generation_allocation_state: string | null;
  release: EnvironmentResumeReleaseTarget | null;
}

interface ClaimedResume {
  kind: "created";
  environment: Environment;
  operation: EnvironmentOperation;
  operation_token: string;
  pin: { checkpoint_id: string };
}

interface AcquiredAllocation {
  allocationId: string;
  ref: AllocationRef;
  ownerId: string;
}

function boundedReason(value: unknown): string {
  const text = value instanceof Error ? value.message : String(value);
  return text.replace(/[\r\n\t]+/g, " ").slice(0, 600);
}

function allocationRefOf(record: {
  resource_kind: string | null;
  allocation_id: string;
  lease_id: string | null;
  lease_epoch: number | null;
}): AllocationRef {
  if (record.resource_kind === "fixed_pool") return { kind: "fixed_pool", allocation_id: record.allocation_id };
  if (record.resource_kind === "lease" && record.lease_id != null && record.lease_epoch != null) {
    return { kind: "lease", lease_id: record.lease_id, epoch: record.lease_epoch };
  }
  throw new EcfError("conflict", "resume allocation has no representable AllocationRef");
}

export class ResumeOrchestrationService {
  private readonly store: Store;
  private readonly registry: EnvironmentAgentRegistry;
  private readonly environments: EnvironmentService;
  private readonly allocator: EnvironmentResumeComputePort;
  private readonly now: () => Timestamp;
  private readonly limits: WorkspaceManifestLimits;

  constructor(deps: ResumeOrchestrationDeps) {
    // RES002-DC (strict dependency admission, CheckpointSaveService model): a
    // deps object carrying any capability beyond the bound set is rejected.
    for (const key of Object.keys(deps)) {
      if (!SERVICE_DEPS_KEYS.includes(key)) {
        throw new EcfError("validation", `resume orchestration rejects unsupported dependency key ${JSON.stringify(key)}`);
      }
    }
    if (deps.store == null || deps.registry == null || deps.environments == null || deps.allocator == null) {
      throw new EcfError("validation", "resume orchestration requires the Store, ENV003 registry, EnvironmentService and the ALLOC001 acquire/release port");
    }
    if (typeof deps.allocator.acquireEnvironment !== "function" || typeof deps.allocator.releaseEnvironment !== "function") {
      throw new EcfError("validation", "resume orchestration allocator port must expose exactly acquireEnvironment and releaseEnvironment");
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
   * Protocol steps 1–7 (EXECUTION_CONTRACT §2). Same request key + same input
   * observes the same durable op at every phase; same key + different input
   * conflicts before any effect. A live observed op resolves per the failure
   * rules (no node-command replay, no READY claim from reconstruction).
   */
  async resume(request: ResumeRequest): Promise<ResumeOutcome> {
    const inputHash = `sha256:${sha256Hex(stableStringify(request.input))}`;
    // Tenant authorization through the ENV002 service surface (hides
    // tombstoned and cross-tenant environments before any claim).
    const visible = this.environments.get(request.principal, request.env_id);
    if (visible == null) {
      throw new EnvironmentServiceError("not_found", `environment ${request.env_id} is not visible to this principal`);
    }
    // Q1-A: absence is detected BEFORE any claim — typed NO_VALID_CHECKPOINT,
    // no durable op, environment stays RELEASED, restore is never reached.
    if (visible.current_checkpoint_id == null) {
      return {
        kind: "no_valid_checkpoint",
        reason: "resume requires a pinned current checkpoint reference; a RELEASED environment without one is an invalid/corrupt state (PRD §4.6)",
      };
    }
    // Observe-before-claim via the content-derived durable op id (CHK002 R2
    // P2-04 pattern): same key + input observes the same op at any history age.
    const existing = this.store.getEnvironmentOperation(resumeOperationId(request.env_id, request.request_key, inputHash));
    if (existing != null && existing.kind === "RESUME") {
      return this.driveExisting(existing);
    }
    // Step 2: fenced RESUMING claim with the generation advance (Q2a). The
    // claim re-runs ENV001 admission and re-checks idempotency against the
    // current durable rows.
    const claimed = this.store.claimEnvironmentResume({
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
    return this.driveClaimed(claimed, request);
  }

  /** Steps 3–7 for a freshly claimed op (phase-classified failure mapping). */
  private async driveClaimed(claimed: ClaimedResume, request: ResumeRequest): Promise<ResumeOutcome> {
    const envId = request.env_id;
    const opId = claimed.operation.op_id;
    const token = claimed.operation_token;
    const generation = claimed.operation.expected_generation;
    const stateVersion = claimed.operation.expected_state_version;
    const fence: EnvironmentFence = {
      envId,
      opId,
      operationToken: token,
      generation,
      ownerId: null,
      stateVersion,
    };
    // Step 3 preparation: the PINNED descriptor + the RT003 READY record.
    const descriptor = this.store.getCheckpoint(claimed.pin.checkpoint_id);
    if (descriptor == null) {
      return this.failClaimedResume(claimed, null, {
        outcome: "NO_VALID_CHECKPOINT",
        reason: "pinned checkpoint reference has no durable descriptor row",
      });
    }
    const revision = this.store.getRevision(claimed.environment.revision_id);
    const revisionDigest = revision?.manifest_digest;
    if (revision == null || revision.state !== "READY" || revisionDigest == null) {
      return this.failClaimedResume(claimed, null, {
        outcome: "PREPARE_FAILED",
        reason: "environment revision is not a current READY RT003 authority",
      });
    }
    // Step 3: fresh generation-(N+1) owner + deterministic acquire effect key
    // (ENV002 create-owner pattern); ALLOC001 idempotency converges retries.
    const ownerId = this.stableId("env-owner", { envId, generation });
    const acquireEffectKey = this.stableId("env-effect", { envId, generation, opId, kind: "RESUME" });
    const acquired = await this.allocator.acquireEnvironment({
      consumer: { consumer_kind: "environment", env_id: envId, owner_id: ownerId, generation },
      requirement: claimed.environment.compute,
      effectKey: acquireEffectKey,
    });
    if (acquired.status === "rejected") {
      return this.failClaimedResume(claimed, null, {
        outcome: "ACQUIRE_REJECTED",
        reason: `allocator rejected the new-generation acquire: ${acquired.reason}`,
      });
    }
    if (acquired.status === "pending") {
      // Unresolved, reconstructable through the recorded allocation identity;
      // never READY, no prepare dispatch (ALLOC001 AMBIGUOUS boundary).
      return {
        kind: "ambiguous",
        operation: this.requireOperation(opId),
        reason: "new-generation allocation is pending; reconcile through the recorded allocation identity",
      };
    }
    const allocationId = acquired.allocation.allocation_id;
    let ref: AllocationRef;
    try {
      ref = allocationRefOf(acquired.allocation);
    } catch (error) {
      return this.failClaimedResume(claimed, allocationId, {
        outcome: "ACQUIRE_REJECTED",
        reason: boundedReason(error),
      });
    }
    try {
      // Durable allocation identity under the RESUME op fence (frozen generic
      // primitive, allocation-mode authority — current_owner_id is NULL).
      this.store.recordEnvironmentAllocation({
        fence: { ...fence, ownerId },
        allocationId,
        effectId: acquireEffectKey,
        updatedAt: this.now(),
      });
    } catch (error) {
      return this.failClaimedResume(claimed, allocationId, {
        outcome: "ACQUIRE_REJECTED",
        reason: boundedReason(error),
      });
    }
    // Step 4: ENV003 typed prepare for the NEW owner through the Q3 seam.
    let prepared: Awaited<ReturnType<ResumeOrchestrationService["prepareNewOwner"]>>;
    try {
      prepared = await this.prepareNewOwner(claimed, request, { ...fence, ownerId }, ownerId, ref, revisionDigest);
    } catch (error) {
      return this.failClaimedResume(claimed, allocationId, {
        outcome: "PREPARE_FAILED",
        reason: boundedReason(error),
      });
    }
    // Step 5: CHK003 restore of the PINNED descriptor into the fresh owner
    // root (SEC1-narrowed createCheckpointRestorer chain only).
    let restored: { checkpoint_id: string; target_root: string };
    try {
      restored = await this.restorePinnedCheckpoint(claimed, request, { ...fence, ownerId }, ownerId, ref, descriptor, revision.platform, revisionDigest);
    } catch (error) {
      return this.failClaimedResume(claimed, allocationId, this.classifyRestoreFailure(error));
    }
    try {
      // Step 6: verify + one-transaction READY commit (Q2b).
      const envNow = this.requireEnvironment(envId);
      const owner = RuntimeOwnerSchema.parse({
        owner_id: ownerId,
        env_id: envId,
        generation,
        allocation: ref,
        node_id: prepared.facts.node_id,
        agent_incarnation_id: prepared.agentIncarnationId,
        materialization_id: prepared.facts.materialization_id,
        actual_digest: prepared.facts.actual_digest,
        workspace_instance: prepared.facts.workspace_instance,
        capability_id: prepared.facts.capability_id,
        enforcer_id: prepared.facts.enforcer_id,
        ended_at: null,
      });
      const committed = this.store.commitEnvironmentResumeReady({
        fence: { ...fence, ownerId, stateVersion: envNow.state_version },
        facts: {
          owner,
          restore_verified: true,
          currentness_verified: restored.checkpoint_id === descriptor.checkpoint_id,
          enforcer_ready: true,
          actual_digest: prepared.facts.actual_digest,
        },
        updatedAt: this.now(),
      });
      return {
        kind: "ready",
        environment: committed,
        operation: this.requireOperation(opId),
        owner_id: ownerId,
        restored: {
          checkpoint_id: descriptor.checkpoint_id,
          checkpoint_revision: descriptor.checkpoint_revision,
          target_root: restored.target_root,
        },
      };
    } catch (error) {
      return this.failClaimedResume(claimed, allocationId, {
        outcome: "COMMIT_CONFLICT",
        reason: boundedReason(error),
      });
    }
  }

  /** Step 4: mint + dispatch the resume prepare; verify the result fence. */
  private async prepareNewOwner(
    claimed: ClaimedResume,
    request: ResumeRequest,
    fence: EnvironmentFence,
    ownerId: string,
    ref: AllocationRef,
    revisionDigest: string,
  ): Promise<{ agentIncarnationId: string; facts: { node_id: string; materialization_id: string; actual_digest: string; workspace_instance: string; capability_id: string; enforcer_id: string } }> {
    const order = ResumePrepareOrderSchema.parse({
      tenant: request.tenant,
      env_id: request.env_id,
      generation: claimed.operation.expected_generation,
      owner_id: ownerId,
      agent_incarnation_id: request.worker.agent_incarnation_id,
      op_id: claimed.operation.op_id,
      operation_token: claimed.operation_token,
      allocation: ref,
    });
    // Q3-A seam: exactly one minted command per RESUME op; same immutable
    // input observes the same command, mutated input conflicts.
    const command = this.registry.queueResumePrepare({ fence, allocation: ref, order });
    const raw = await this.registry.dispatchResumePrepare(command);
    const result = EnvironmentAgentResultSchema.parse(raw);
    if (
      result.command_kind !== "prepare" ||
      result.status !== "TERMINAL" ||
      result.command_id !== command.command_id ||
      result.env_id !== fence.envId ||
      result.generation !== fence.generation ||
      result.owner_id !== ownerId ||
      result.op_id !== fence.opId
    ) {
      throw new EcfError("conflict", "resume prepare result fence/digest does not match the minted command");
    }
    if (result.prepare.actual_digest !== revisionDigest) {
      throw new EcfError("conflict", "resume prepare materialized digest does not match the RT003 projection");
    }
    return { agentIncarnationId: result.agent_incarnation_id, facts: result.prepare };
  }

  /** Step 5: mint + dispatch the restore-install; typed outcomes return verbatim. */
  private async restorePinnedCheckpoint(
    claimed: ClaimedResume,
    request: ResumeRequest,
    fence: EnvironmentFence,
    ownerId: string,
    ref: AllocationRef,
    descriptor: CheckpointDescriptor,
    revisionPlatform: string,
    revisionDigest: string,
  ): Promise<{ checkpoint_id: string; target_root: string }> {
    const env = this.requireEnvironment(request.env_id);
    const restoreRequest = CheckpointRestoreRequestSchema.parse({
      tenant: request.tenant,
      env_id: request.env_id,
      // RES002 never restores with a null ref (Q1-A detected absence earlier;
      // DC-K2-null-ref-never-restored).
      current_ref: {
        checkpoint_id: descriptor.checkpoint_id,
        checkpoint_revision: descriptor.checkpoint_revision,
      },
      workspace_contract_version: env.workspace_contract.contract_version,
      runtime_revision_id: env.revision_id,
      runtime_platform: revisionPlatform,
      runtime_manifest_digest: revisionDigest,
    });
    const order = CheckpointRestoreInstallOrderSchema.parse({
      tenant: request.tenant,
      env_id: request.env_id,
      generation: claimed.operation.expected_generation,
      owner_id: ownerId,
      agent_incarnation_id: request.worker.agent_incarnation_id,
      op_id: claimed.operation.op_id,
      operation_token: claimed.operation_token,
      allocation: ref,
      checkpoint_id: descriptor.checkpoint_id,
      checkpoint_revision: descriptor.checkpoint_revision,
      descriptor,
      request: restoreRequest,
      runtime_limits: this.limits,
    });
    const command = this.registry.queueCheckpointRestoreInstall({ fence, allocation: ref, order });
    const raw = await this.registry.dispatchCheckpointRestoreInstall(command);
    const outcome = (raw ?? {}) as {
      status?: unknown;
      checkpoint_id?: unknown;
      target_root?: unknown;
      reason?: unknown;
    };
    if (outcome.status === "INSTALLED") {
      if (outcome.checkpoint_id !== descriptor.checkpoint_id || typeof outcome.target_root !== "string" || outcome.target_root === "") {
        throw new EcfError("conflict", "restore INSTALLED outcome carries a foreign checkpoint identity");
      }
      return {
        checkpoint_id: outcome.checkpoint_id,
        target_root: outcome.target_root,
      };
    }
    if (outcome.status === "RESTORE_INSTALL_REFUSED") {
      throw new EcfError("conflict", `restore install refused at the node seam: ${String(outcome.reason ?? "no reason")}`);
    }
    // Every CHK003 failure class is preserved verbatim (Q5): the typed status
    // rides the durable op result through the failure path.
    const error = new EcfError(
      "conflict",
      `checkpoint restore did not install: ${String(outcome.status ?? "no outcome")}`,
    );
    (error as EcfError & { checkpoint_status?: string }).checkpoint_status =
      typeof outcome.status === "string" ? outcome.status : "UNKNOWN";
    throw error;
  }

  /** Q5 classification: typed CHK003 statuses verbatim; other restore-phase
   *  exceptions are dispatch/refusal class (integrity, routing, refusal). */
  private classifyRestoreFailure(error: unknown): ResumeFailureResult {
    const reason = boundedReason(error);
    const status = (error as (EcfError & { checkpoint_status?: string }) | null)?.checkpoint_status;
    if (typeof status === "string" && status !== "") {
      return { outcome: "RESTORE_FAILED", checkpoint_status: status, reason };
    }
    return { outcome: "DISPATCH_REFUSED", reason };
  }

  /**
   * Q2c failure path (K3): one fenced failure terminalization (op FAILED with
   * the typed result, env RELEASED, current checkpoint untouched, the
   * new-generation release identity durably recorded BEFORE the allocator
   * call), then exactly one releaseEnvironment call for the NEW-generation
   * allocation through its recorded identity. The old generation is never
   * touched by the resume path.
   */
  private async failClaimedResume(
    claimed: ClaimedResume,
    acquiredAllocationId: string | null,
    result: ResumeFailureResult,
  ): Promise<ResumeOutcome> {
    const envId = claimed.environment.env_id;
    const opId = claimed.operation.op_id;
    let release: EnvironmentResumeReleaseTarget | null = null;
    if (acquiredAllocationId != null) {
      const record = this.store.getAllocation(acquiredAllocationId);
      if (record != null && record.state === "live" && record.generation === claimed.operation.expected_generation) {
        release = {
          allocation_id: record.allocation_id,
          effect_key: environmentResumeReleaseEffectKey(envId, opId, record.allocation_id),
        };
      }
    }
    let operation: EnvironmentOperation;
    try {
      const envNow = this.requireEnvironment(envId);
      operation = this.store.failEnvironmentResume({
        env_id: envId,
        op_id: opId,
        operation_token: claimed.operation_token,
        generation: claimed.operation.expected_generation,
        state_version: envNow.state_version,
        result: result as unknown as Record<string, unknown>,
        error_text: result.reason.slice(0, 600),
        release,
        now: this.now(),
      });
    } catch (secondaryError) {
      // The fence stays durably reconstructible from the RESUME op row for
      // restart resolution; never mask the primary cause.
      throw secondaryError;
    }
    if (release != null) {
      const record = this.store.getAllocation(release.allocation_id);
      if (record != null) {
        try {
          await this.allocator.releaseEnvironment({
            consumer: {
              consumer_kind: "environment",
              env_id: record.consumer_id,
              owner_id: record.owner_id,
              generation: record.generation,
            },
            allocationId: record.allocation_id,
            epoch: record.lease_epoch ?? undefined,
            effectKey: release.effect_key,
          });
        } catch (releaseError) {
          // The allocation row stays durably reconstructible (AMBIGUOUS /
          // intent); the op is already terminal. Evidence only.
          void releaseError;
        }
      }
    }
    return { kind: "failed", operation, result };
  }

  /**
   * Same-key re-drive of an observed op (idempotent retry / restart
   * convergence). Terminal ops only observe. A live op resolves per the
   * failure rules (K3/F2): op FAILED, RELEASED restored, the new-generation
   * allocation released through its durable identity — never a READY claim
   * from reconstruction, never a replayed prepare/restore dispatch.
   */
  private async driveExisting(op: EnvironmentOperation): Promise<ResumeOutcome> {
    if (op.kind !== "RESUME") {
      throw new EcfError("validation", "resume re-drive applies only to RESUME operations");
    }
    if (op.phase === "COMPLETED" || op.phase === "FAILED") {
      return { kind: "observe_existing", operation: op };
    }
    const envNow = this.requireEnvironment(op.env_id);
    const token = this.requireOperationToken(op.op_id);
    const liveAllocation = this.store.findLiveAllocation("environment", op.env_id, op.expected_generation);
    const release: EnvironmentResumeReleaseTarget | null = liveAllocation == null
      ? null
      : {
          allocation_id: liveAllocation.allocation_id,
          effect_key: environmentResumeReleaseEffectKey(op.env_id, op.op_id, liveAllocation.allocation_id),
        };
    const operation = this.store.failEnvironmentResume({
      env_id: op.env_id,
      op_id: op.op_id,
      operation_token: token,
      generation: op.expected_generation,
      state_version: envNow.state_version,
      result: {
        outcome: "RESTART_RESOLVED",
        reason: "interrupted resume resolved per the failure rules (no replay, no READY claim from reconstruction)",
      } satisfies ResumeFailureResult as unknown as Record<string, unknown>,
      error_text: "resume op was interrupted before terminalization; resolved per the failure rules",
      release,
      now: this.now(),
    });
    if (release != null && liveAllocation != null) {
      try {
        await this.allocator.releaseEnvironment({
          consumer: {
            consumer_kind: "environment",
            env_id: liveAllocation.consumer_id,
            owner_id: liveAllocation.owner_id,
            generation: liveAllocation.generation,
          },
          allocationId: liveAllocation.allocation_id,
          epoch: liveAllocation.lease_epoch ?? undefined,
          effectKey: release.effect_key,
        });
      } catch {
        // Evidence only: the durable allocation row stays reconstructible.
      }
    }
    return {
      kind: "failed",
      operation,
      result: {
        outcome: "RESTART_RESOLVED",
        reason: "interrupted resume resolved per the failure rules (no replay, no READY claim from reconstruction)",
      },
    };
  }

  /**
   * Restart reconstruction projection (F2): verification only — no writer
   * authority, no READY claim, no replay of node commands, no release effect.
   * Phase facts are the durable rows themselves (Q4-A): the op row, the
   * acquire effect key in effect_ids (recorded by the frozen generic
   * recordEnvironmentAllocation), the durable allocation row and the pinned
   * checkpoints row.
   */
  reconstruct(op: EnvironmentOperation): ResumeReconstruction {
    if (op.kind !== "RESUME") {
      throw new EcfError("validation", "reconstruction applies only to RESUME operations");
    }
    const release = parseResumeReleaseEffectFact(op.effect_ids);
    const allocationRow = this.store.findLiveAllocation("environment", op.env_id, op.expected_generation) ?? null;
    const recordedRow = release != null ? this.store.getAllocation(release.allocation_id) : undefined;
    const pinnedRowPresent = op.pinned_checkpoint_id != null && this.store.getCheckpoint(op.pinned_checkpoint_id) != null;
    const resolution: ResumeReconstruction["resolution"] =
      op.phase === "COMPLETED" || op.phase === "FAILED"
        ? "terminal"
        : release == null && allocationRow == null
          ? "interrupted_pre_acquire"
          : "interrupted_post_acquire";
    // The frozen ENV002 op-phase authority re-stated: an interrupted resume
    // without verified restore/currentness/enforcer facts is never READY.
    resumeTerminalState({ restore_verified: false, currentness_verified: false, enforcer_ready: false });
    return {
      op_id: op.op_id,
      env_id: op.env_id,
      phase: op.phase,
      requires_verification: op.phase === "ADMITTED" || op.phase === "RUNNING",
      resolution,
      pinned_checkpoint_id: op.pinned_checkpoint_id ?? null,
      pinned_checkpoint_row_present: pinnedRowPresent,
      new_generation_allocation_id: allocationRow?.allocation_id ?? recordedRow?.allocation_id ?? null,
      new_generation_allocation_state: allocationRow?.state ?? recordedRow?.state ?? null,
      release,
    };
  }

  private stableId(prefix: string, value: unknown): string {
    return `${prefix}-${sha256Hex(stableStringify(value)).slice(0, 40)}`;
  }

  private requireEnvironment(envId: string): Environment {
    const env = this.store.getEnvironment(envId);
    if (env == null) throw new EcfError("conflict", `environment ${envId} is not visible`);
    return env;
  }

  private requireOperation(opId: string): EnvironmentOperation {
    const op = this.store.getEnvironmentOperation(opId);
    if (op == null) throw new EcfError("conflict", `resume operation ${opId} is not visible`);
    return op;
  }

  private requireOperationToken(opId: string): string {
    const token = this.store.getEnvironmentOperationToken(opId);
    if (token == null) throw new EcfError("conflict", `resume operation ${opId} has no durable token`);
    return token;
  }
}

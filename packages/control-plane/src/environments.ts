/**
 * ENV002 Environment lifecycle service.
 *
 * This module is deliberately orchestration-thin:
 * - ENV001 owns lifecycle schemas/admission.
 * - RT003 owns RuntimeRevision visibility/currentness.
 * - ALLOC001 owns allocation effects.
 * - Store owns durable transactions, CAS fences and tombstone/reference truth.
 *
 * No provider/node/gateway/checkpoint/Release/Resume orchestration belongs here.
 */
import {
  EnvironmentExecutionSchema,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  RuntimeConsumerReferenceSchema,
  RuntimeOwnerSchema,
  admitEnvironmentOperation,
  environmentOperationInputHash,
  nowIso,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  ComputeRequirement,
  Environment,
  EnvironmentExecution,
  EnvironmentOperation,
  EnvironmentOperationKind,
  ExecutionSpec,
  NetworkSpec,
  RuntimeOwner,
  Timestamp,
} from "@ecf/contracts";
import type {
  AllocationManager,
  EnvironmentAcquireResult,
  EnvironmentElasticMaterial,
} from "./allocation.ts";
import type {
  RuntimeRevisionService,
  TrustedRuntimePrincipal,
} from "./runtime-revisions.ts";
import {
  EnvironmentStoreError,
} from "./store/sqlite.ts";
import type {
  EnvironmentFence,
  EnvironmentReadyFacts,
  Store,
} from "./store/sqlite.ts";

export type EnvironmentServiceErrorCode =
  | "validation"
  | "conflict"
  | "not_found"
  | "not_visible"
  | "unavailable"
  | "ambiguous"
  | "tombstoned";

export class EnvironmentServiceError extends Error {
  readonly code: EnvironmentServiceErrorCode;

  constructor(code: EnvironmentServiceErrorCode, message: string) {
    super(message);
    this.name = "EnvironmentServiceError";
    this.code = code;
  }
}

export interface EnvironmentServiceDeps {
  store: Store;
  revisions: RuntimeRevisionService;
  allocations: AllocationManager;
  now?: () => Timestamp;
  /**
   * Test/controlled identity overrides. An override used in an idempotent path
   * must itself return the same value for the same logical request.
   */
  environmentId?: () => string;
  operationId?: () => string;
  operationToken?: () => string;
  ownerId?: () => string;
  executionId?: () => string;
}

export interface EnvironmentCreateResult {
  kind: "created" | "replay";
  environment: Environment;
  operation: EnvironmentOperation;
  /**
   * A replay is observation-only. The service deliberately does not re-grant a
   * writer token after observing an already-durable CREATE.
   */
  operationToken: string | null;
  ownerId: string;
  effectId: string;
  /**
   * Null on replay. A rejected allocation result is returned as observed truth;
   * the service never retries an allocation effect automatically.
   */
  allocation: EnvironmentAcquireResult | null;
}

export interface EnvironmentOperationClaimResult {
  kind: "created" | "replay";
  environment: Environment;
  operation: EnvironmentOperation;
  /** Null on replay: reconstruction/observation does not grant writer authority. */
  operationToken: string | null;
}

export interface EnvironmentExecutionAdmissionInput {
  agentIncarnationId: string;
  spec: ExecutionSpec;
  gateId?: string | null;
  status?: "ACCEPTED" | "STARTED";
}

export interface EnvironmentExecutionOutcomeInput {
  status: "TERMINAL" | "AMBIGUOUS";
  stdoutRef?: string | null;
  stderrRef?: string | null;
  result?: unknown;
}

function stableId(prefix: string, value: unknown): string {
  return `${prefix}-${sha256Hex(stableStringify(value)).slice(0, 40)}`;
}

function isTombstoned(environment: Environment): boolean {
  return environment.state === "DELETED" || environment.deleted_at != null;
}

function requireNonEmpty(value: string, name: string): string {
  if (value.trim() === "") {
    throw new EnvironmentServiceError("validation", `${name} must not be empty`);
  }
  return value;
}

function mapStoreError(error: unknown): never {
  if (error instanceof EnvironmentStoreError) {
    const code: EnvironmentServiceErrorCode =
      error.code === "incompatible_schema"
        ? "validation"
        : error.code;
    throw new EnvironmentServiceError(code, error.message);
  }
  throw error;
}

function admissionError(
  verdict: Exclude<ReturnType<typeof admitEnvironmentOperation>, { admitted: true }>,
): never {
  const code: EnvironmentServiceErrorCode =
    verdict.outcome === "conflict"
      ? "conflict"
      : verdict.outcome === "unavailable"
        ? "unavailable"
        : verdict.outcome === "ambiguous"
          ? "ambiguous"
          : "validation";
  throw new EnvironmentServiceError(code, verdict.reason);
}

export class EnvironmentService {
  private readonly store: Store;
  private readonly revisions: RuntimeRevisionService;
  private readonly allocations: AllocationManager;
  private readonly clock: () => Timestamp;
  private readonly environmentIdFactory: (() => string) | undefined;
  private readonly operationIdFactory: (() => string) | undefined;
  private readonly operationTokenFactory: (() => string) | undefined;
  private readonly ownerIdFactory: (() => string) | undefined;
  private readonly executionIdFactory: (() => string) | undefined;

  constructor(deps: EnvironmentServiceDeps) {
    this.store = deps.store;
    this.revisions = deps.revisions;
    this.allocations = deps.allocations;
    this.clock = deps.now ?? nowIso;
    this.environmentIdFactory = deps.environmentId;
    this.operationIdFactory = deps.operationId;
    this.operationTokenFactory = deps.operationToken;
    this.ownerIdFactory = deps.ownerId;
    this.executionIdFactory = deps.executionId;
  }

  /**
   * ENV002-P1 / Create.
   *
   * The durable claim (Environment + CREATE + RT003 consumer reference) commits
   * before ALLOC001 is invoked. The allocator call is therefore outside the
   * SQLite transaction. A replay returns durable truth and performs no effect.
   */
  async create(
    principal: TrustedRuntimePrincipal,
    revisionId: string,
    workspaceContract: Environment["workspace_contract"],
    compute: ComputeRequirement,
    network: NetworkSpec,
    requestKey: string,
    elastic?: EnvironmentElasticMaterial,
  ): Promise<EnvironmentCreateResult> {
    requireNonEmpty(revisionId, "revisionId");
    requireNonEmpty(requestKey, "requestKey");

    const revision = this.revisions.getRevision(principal, revisionId);
    if (
      revision == null ||
      revision.tenant !== principal.tenant ||
      revision.state !== "READY" ||
      revision.manifest_digest == null
    ) {
      throw new EnvironmentServiceError(
        "not_visible",
        "runtime revision is not a visible READY revision in the trusted tenant",
      );
    }

    const inputHash = environmentOperationInputHash({
      revision_id: revisionId,
      workspace_contract: workspaceContract,
      compute,
      network,
    });
    // env identity intentionally keys tenant + requestKey (not inputHash): the
    // same key with different immutable input must collide and fail closed.
    const envId =
      this.environmentIdFactory?.() ??
      stableId("env", { tenant: principal.tenant, requestKey });
    const opId =
      this.operationIdFactory?.() ??
      stableId("env-op", {
        envId,
        kind: "CREATE",
        requestKey,
        inputHash,
      });
    const operationToken =
      this.operationTokenFactory?.() ??
      stableId("env-token", {
        envId,
        opId,
        kind: "CREATE",
        requestKey,
        inputHash,
      });
    const ownerId =
      this.ownerIdFactory?.() ??
      stableId("env-owner", { envId, generation: 1 });
    const effectId = stableId("env-effect", {
      envId,
      generation: 1,
      opId,
      kind: "CREATE",
    });
    const createdAt = this.clock();

    const environment = EnvironmentSchema.parse({
      env_id: envId,
      tenant: principal.tenant,
      revision_id: revisionId,
      workspace_contract: workspaceContract,
      compute,
      network,
      state: "CREATING",
      generation: 1,
      state_version: 0,
      current_owner_id: null,
      current_checkpoint_id: null,
      next_checkpoint_revision: 1,
      active_operation_id: null,
      deleted_at: null,
    });
    const operation = EnvironmentOperationSchema.parse({
      op_id: opId,
      env_id: envId,
      expected_generation: environment.generation,
      expected_state_version: environment.state_version,
      kind: "CREATE",
      idempotency_key: requestKey,
      input_hash: inputHash,
      phase: "ADMITTED",
      pinned_owner_id: null,
      pinned_checkpoint_id: null,
      effect_ids: [],
      result: null,
      error: null,
    });
    const consumerReference = RuntimeConsumerReferenceSchema.parse({
      tenant: principal.tenant,
      revision_id: revisionId,
      consumer_kind: "environment",
      consumer_id: envId,
    });

    let claim;
    try {
      claim = this.store.claimEnvironmentCreate({
        environment,
        operation,
        operationToken,
        consumerReference,
        createdAt,
      });
    } catch (error) {
      mapStoreError(error);
    }

    if (claim.kind === "replay") {
      // MUST_NOT_REPLAY_EFFECT: observing a durable CREATE never invokes
      // ALLOC001 and never grants a fresh writer token.
      return {
        kind: "replay",
        environment: claim.environment,
        operation: claim.operation,
        operationToken: null,
        ownerId,
        effectId,
        allocation: null,
      };
    }

    // External effect boundary: claimEnvironmentCreate returned/committed before
    // this line. No callback/provider work occurs in the Store transaction.
    const allocation = await this.allocations.acquireEnvironment({
      consumer: {
        consumer_kind: "environment",
        env_id: claim.environment.env_id,
        owner_id: ownerId,
        generation: claim.environment.generation,
      },
      requirement: claim.environment.compute,
      effectKey: effectId,
      elastic,
    });

    let durableOperation = claim.operation;
    if (allocation.status === "allocated" || allocation.status === "pending") {
      try {
        durableOperation = this.store.recordEnvironmentAllocation({
          fence: {
            envId: claim.environment.env_id,
            opId: claim.operation.op_id,
            operationToken,
            generation: claim.environment.generation,
            // B1 Store uses ALLOC001 owner authority during CREATE before the
            // Environment has a current RuntimeOwner.
            ownerId,
            stateVersion: claim.environment.state_version,
          },
          allocationId: allocation.allocation.allocation_id,
          effectId,
          updatedAt: this.clock(),
        });
      } catch (error) {
        // The allocation/effect identity is already durable in ALLOC001. Do not
        // retry the effect here; surface the fencing failure for reconciliation.
        mapStoreError(error);
      }
      if (allocation.status === "pending") {
        // Lifecycle-Convergence #8 (#230): a pending placement outcome carries
        // its typed reason durably too (the bare-intent pending — "durable
        // allocation intent has no committed resource identity" — is exactly
        // the R3 stranding residue; the record makes it observable per env).
        this.store.recordEnvironmentPlacementRejection({
          envId: claim.environment.env_id,
          opId: claim.operation.op_id,
          allocationId: allocation.allocation.allocation_id,
          status: "pending",
          reason: allocation.reason,
          rejections: allocation.placement?.rejections ?? [],
          createdAt: this.clock(),
        });
      }
    } else if (allocation.status === "rejected") {
      // Lifecycle-Convergence #8 (#230): a rejected placement is durably
      // recorded per environment (append-only diagnostics — the INT001 R3
      // CREATE stranding was undiagnosable because the rejection evidence
      // lived only in this response). No state rows are touched: the
      // environment stays CREATING under its ADMITTED CREATE op exactly as
      // before.
      this.store.recordEnvironmentPlacementRejection({
        envId: claim.environment.env_id,
        opId: claim.operation.op_id,
        allocationId: null,
        status: "rejected",
        reason: allocation.reason,
        rejections: allocation.placement?.rejections ?? [],
        createdAt: this.clock(),
      });
    }

    return {
      kind: "created",
      environment: claim.environment,
      operation: durableOperation,
      operationToken,
      ownerId,
      effectId,
      allocation,
    };
  }

  /** Normal read hides tombstones and never exposes another tenant. */
  get(
    principal: TrustedRuntimePrincipal,
    envId: string,
  ): Environment | undefined {
    requireNonEmpty(envId, "envId");
    const environment = this.store.getEnvironment(envId);
    if (environment == null) return undefined;
    if (!principal.isAdmin && environment.tenant !== principal.tenant) return undefined;
    if (isTombstoned(environment)) return undefined;
    return environment;
  }

  /** Normal list is tenant-scoped and hard-bounded. Store also hides tombstones. */
  list(
    principal: TrustedRuntimePrincipal,
    limit = 100,
  ): Environment[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new EnvironmentServiceError(
        "validation",
        "environment list limit must be an integer in 1..100",
      );
    }
    try {
      return this.store.listEnvironments(principal.tenant, limit);
    } catch (error) {
      mapStoreError(error);
    }
  }

  /**
   * Claim a non-CREATE operation. The exact ENV001 predicate is evaluated at
   * service ingress; Store re-runs it against current durable state.
   */
  claimOperation(
    principal: TrustedRuntimePrincipal,
    envId: string,
    kind: Exclude<EnvironmentOperationKind, "CREATE">,
    requestKey: string,
    inputHash: string,
    expectedStateVersion: number,
  ): EnvironmentOperationClaimResult {
    requireNonEmpty(requestKey, "requestKey");
    requireNonEmpty(inputHash, "inputHash");
    const environment = this.requireEnvironment(principal, envId);

    // Observe existing idempotency before admission through the UNBOUNDED
    // durable key lookup (ENV002 P1, #196 — same root class as CHK002 P2-04):
    // a key older than the 100-entry history window must still resolve to its
    // durable operation. Same key + same input replays with no writer token
    // and no new effect; a different immutable input fails before any effect.
    // This permits same-key/same-input observation even while that operation
    // currently owns the active slot.
    let prior;
    try {
      prior = this.store.getEnvironmentOperationByIdempotencyKey(
        envId,
        requestKey,
      );
    } catch (error) {
      mapStoreError(error);
    }
    if (prior != null) {
      if (prior.kind !== kind || prior.input_hash !== inputHash) {
        throw new EnvironmentServiceError(
          "conflict",
          "idempotency key is already bound to a different operation input",
        );
      }
      return {
        kind: "replay",
        environment,
        operation: prior,
        operationToken: null,
      };
    }

    if (environment.state_version !== expectedStateVersion) {
      throw new EnvironmentServiceError(
        "conflict",
        "expectedStateVersion is stale",
      );
    }

    // The bounded history scan is retained solely for the ENV001
    // latest-execution admission observation: the newest execution is by
    // definition inside the first history page, so the window bound is never
    // load-bearing for idempotency resolution (display/listing paths keep the
    // window too).
    let history;
    try {
      history = this.store.listEnvironmentHistory(envId, 100);
    } catch (error) {
      mapStoreError(error);
    }
    const latestExecution = history.executions[0];
    const admission = admitEnvironmentOperation(
      environment,
      kind,
      latestExecution == null
        ? undefined
        : { status: latestExecution.status },
    );
    if (!admission.admitted) admissionError(admission);

    const opId =
      this.operationIdFactory?.() ??
      stableId("env-op", {
        envId,
        kind,
        requestKey,
        inputHash,
      });
    const operationToken =
      this.operationTokenFactory?.() ??
      stableId("env-token", {
        envId,
        opId,
        kind,
        requestKey,
        inputHash,
      });
    const operation = EnvironmentOperationSchema.parse({
      op_id: opId,
      env_id: envId,
      expected_generation: environment.generation,
      expected_state_version: environment.state_version,
      kind,
      idempotency_key: requestKey,
      input_hash: inputHash,
      phase: "ADMITTED",
      pinned_owner_id: environment.current_owner_id ?? null,
      pinned_checkpoint_id: environment.current_checkpoint_id ?? null,
      effect_ids: [],
      result: null,
      error: null,
    });

    let claimed;
    try {
      claimed = this.store.claimEnvironmentOperation({
        environment,
        operation,
        operationToken,
        admittedByEnv001: true,
        createdAt: this.clock(),
      });
    } catch (error) {
      mapStoreError(error);
    }

    const current = this.store.getEnvironment(envId);
    if (current == null) {
      throw new EnvironmentServiceError(
        "not_found",
        "environment disappeared after operation claim",
      );
    }
    return {
      kind: claimed.op_id === operation.op_id ? "created" : "replay",
      environment: current,
      operation: claimed,
      operationToken:
        claimed.op_id === operation.op_id ? operationToken : null,
    };
  }

  advancePhase(
    principal: TrustedRuntimePrincipal,
    fence: EnvironmentFence,
  ): EnvironmentOperation {
    this.requireEnvironment(principal, fence.envId);
    try {
      return this.store.advanceEnvironmentOperation({
        fence,
        phase: "RUNNING",
        updatedAt: this.clock(),
      });
    } catch (error) {
      mapStoreError(error);
    }
  }

  completeOperation(
    principal: TrustedRuntimePrincipal,
    fence: EnvironmentFence,
    phase: "COMPLETED" | "FAILED",
    result?: unknown,
    errorText?: string | null,
  ): EnvironmentOperation {
    this.requireEnvironment(principal, fence.envId);
    try {
      return this.store.advanceEnvironmentOperation({
        fence,
        phase,
        result,
        error: errorText,
        updatedAt: this.clock(),
      });
    } catch (error) {
      mapStoreError(error);
    }
  }

  commitReady(
    principal: TrustedRuntimePrincipal,
    fence: EnvironmentFence,
    facts: EnvironmentReadyFacts,
  ): Environment {
    const environment = this.requireEnvironment(principal, fence.envId);
    if (
      facts.rootMaterialized !== true ||
      facts.enforcerReady !== true
    ) {
      throw new EnvironmentServiceError(
        "validation",
        "READY requires positive root-materialized and enforcer-ready facts",
      );
    }
    const owner = RuntimeOwnerSchema.parse(facts.owner);
    if (
      owner.env_id !== environment.env_id ||
      owner.generation !== environment.generation
    ) {
      throw new EnvironmentServiceError(
        "validation",
        "READY owner does not match the environment generation",
      );
    }
    const revision = this.revisions.getRevision(
      principal,
      facts.revisionId,
    );
    if (
      revision == null ||
      revision.tenant !== environment.tenant ||
      revision.state !== "READY" ||
      revision.manifest_digest == null
    ) {
      throw new EnvironmentServiceError(
        "not_visible",
        "READY revision is not current/visible for the environment tenant",
      );
    }
    if (
      facts.revisionId !== environment.revision_id ||
      facts.actualDigest !== revision.manifest_digest ||
      owner.actual_digest !== facts.actualDigest
    ) {
      throw new EnvironmentServiceError(
        "conflict",
        "READY digest/revision facts do not match RT003 authority",
      );
    }

    try {
      return this.store.commitEnvironmentReady({
        fence,
        facts: {
          ...facts,
          owner,
        },
        updatedAt: this.clock(),
      });
    } catch (error) {
      mapStoreError(error);
    }
  }

  admitExecution(
    principal: TrustedRuntimePrincipal,
    fence: EnvironmentFence,
    input: EnvironmentExecutionAdmissionInput,
  ): EnvironmentExecution {
    this.requireEnvironment(principal, fence.envId);
    if (fence.ownerId == null) {
      throw new EnvironmentServiceError(
        "validation",
        "execution admission requires a current owner",
      );
    }
    requireNonEmpty(input.agentIncarnationId, "agentIncarnationId");
    const executionId =
      this.executionIdFactory?.() ??
      stableId("env-exec", {
        envId: fence.envId,
        opId: fence.opId,
        generation: fence.generation,
        ownerId: fence.ownerId,
        spec: input.spec,
      });
    const execution = EnvironmentExecutionSchema.parse({
      execution_id: executionId,
      env_id: fence.envId,
      owner_id: fence.ownerId,
      generation: fence.generation,
      agent_incarnation_id: input.agentIncarnationId,
      op_id: fence.opId,
      spec: input.spec,
      status: input.status ?? "ACCEPTED",
      gate_id: input.gateId ?? null,
      stdout_ref: null,
      stderr_ref: null,
      result: null,
    });
    try {
      return this.store.admitEnvironmentExecution({
        fence,
        execution,
        createdAt: this.clock(),
      });
    } catch (error) {
      mapStoreError(error);
    }
  }

  recordExecutionOutcome(
    principal: TrustedRuntimePrincipal,
    fence: EnvironmentFence,
    executionId: string,
    input: EnvironmentExecutionOutcomeInput,
  ): EnvironmentExecution {
    this.requireEnvironment(principal, fence.envId);
    requireNonEmpty(executionId, "executionId");
    try {
      return this.store.recordEnvironmentExecutionOutcome({
        fence,
        executionId,
        status: input.status,
        stdoutRef: input.stdoutRef,
        stderrRef: input.stderrRef,
        result: input.result,
        updatedAt: this.clock(),
      });
    } catch (error) {
      mapStoreError(error);
    }
  }

  listHistory(
    principal: TrustedRuntimePrincipal,
    envId: string,
    limit = 100,
  ): {
    operations: EnvironmentOperation[];
    executions: EnvironmentExecution[];
  } {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new EnvironmentServiceError(
        "validation",
        "history limit must be an integer in 1..100",
      );
    }
    const environment = this.store.getEnvironment(envId);
    if (environment == null) {
      throw new EnvironmentServiceError("not_found", "environment not found");
    }
    if (!principal.isAdmin && environment.tenant !== principal.tenant) {
      throw new EnvironmentServiceError(
        "not_visible",
        "environment is not visible",
      );
    }
    if (isTombstoned(environment) && !principal.isAdmin) {
      throw new EnvironmentServiceError(
        "not_found",
        "environment is not visible",
      );
    }
    try {
      return this.store.listEnvironmentHistory(envId, limit);
    } catch (error) {
      mapStoreError(error);
    }
  }

  finalizeDelete(
    principal: TrustedRuntimePrincipal,
    fence: EnvironmentFence,
    closure:
      | { kind: "allocation_released"; allocationId: string }
      | { kind: "confirmed_absent" },
    purgeStatus: "PENDING" | "DEFERRED",
  ): Environment {
    this.requireEnvironment(principal, fence.envId);
    const operation = this.store.getEnvironmentOperation(fence.opId);
    if (operation == null || operation.kind !== "DELETE") {
      throw new EnvironmentServiceError(
        "conflict",
        "delete finalization requires the active DELETE operation",
      );
    }
    try {
      return this.store.finalizeEnvironmentDelete({
        fence,
        closure,
        purgeStatus,
        deletedAt: this.clock(),
      });
    } catch (error) {
      mapStoreError(error);
    }
  }

  /**
   * Restart projection only. It performs one Store read and never invokes
   * allocation/provider/node/storage work or grants a writer token.
   */
  reconstructNonTerminalOperations(
    principal: TrustedRuntimePrincipal,
  ): EnvironmentOperation[] {
    return this.store.listNonTerminalEnvironmentOperations(
      principal.isAdmin ? undefined : principal.tenant,
    );
  }

  private requireEnvironment(
    principal: TrustedRuntimePrincipal,
    envId: string,
  ): Environment {
    requireNonEmpty(envId, "envId");
    const environment = this.store.getEnvironment(envId);
    if (environment == null) {
      throw new EnvironmentServiceError("not_found", "environment not found");
    }
    if (!principal.isAdmin && environment.tenant !== principal.tenant) {
      throw new EnvironmentServiceError(
        "not_visible",
        "environment is not visible",
      );
    }
    if (isTombstoned(environment)) {
      throw new EnvironmentServiceError(
        "tombstoned",
        "environment is tombstoned",
      );
    }
    return environment;
  }
}

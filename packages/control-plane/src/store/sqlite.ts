/**
 * SqliteStore — persistence for the control plane (node:sqlite DatabaseSync,
 * no native modules). Typed DAO over the DDL in schema.ts; state-transition
 * guards live in the service layer, not here.
 */
import { DatabaseSync } from "node:sqlite";
import {
  EcfError,
  JobSpecSchema,
  NodeImageRevisionSchema,
  V06SshAccessGrantSchema,
  acceptedJobIntentFingerprint,
  archFromPlatform,
  canonicalJobFromRevisionIntent,
  newId,
} from "@ecf/contracts";
import type { V06SshAccessGrant } from "@ecf/contracts";
import type {
  AcquireResult,
  AgentState,
  ComputeLease,
  CostBreakdown,
  FixedPoolNode,
  Job,
  JobSpec,
  JobState,
  LeaseState,
  LogEntry,
  NetworkUsage,
  NodeImageRevision,
  PlacementDecision,
  PlacementEvidence,
  Timestamp,
} from "@ecf/contracts";
import { canonicalNodeImageJson } from "../config.ts";
import { SCHEMA_SQL } from "./schema.ts";
import { STORE_MIGRATIONS, STORE_SCHEMA_VERSION_HEAD, assertStoreMigrationRegistry } from "./migrations.ts";
// -- RT003 runtime revisions -------------------------------------------------
import {
  BuildRequestSchema,
  BuildSourceSchema,
  RuntimeConsumerReferenceSchema,
  RuntimeRevisionRecordSchema,
  AcceptedJobIntentSchema,
  isPublicationReady,
  isReadyMutationAllowed,
} from "@ecf/contracts";
import type {
  BuildRequest,
  BuildSource,
  JobFromRevisionFingerprint,
  JobFromRevisionRequest,
  RuntimeConsumerReference,
  RuntimeRevisionRecord,
} from "@ecf/contracts";
// -- ENV002 environment lifecycle ---------------------------------------------
// Frozen ENV001 records are the only Environment authority; the Store below
// persists and guards them. Timestamp (first import block) and
// RuntimeConsumerReference / RuntimeConsumerReferenceSchema (RT003 block) are
// already imported above and are deliberately NOT re-imported here.
import {
  EnvironmentExecutionSchema,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  RuntimeOwnerSchema,
  admitEnvironmentOperation,
  resumeTerminalState,
} from "@ecf/contracts";
import type {
  Environment,
  EnvironmentExecution,
  EnvironmentOperation,
  RuntimeOwner,
} from "@ecf/contracts";
// -- T-002 reuse catalog ------------------------------------------------------
// Lifecycle/transitions and catalog record shapes are owned by the service
// module (single definition); the store below is the database authority that
// enforces them (CAS transitions, verified-only publication, fenced epochs).
import { REUSE_CATALOG_STATES, REUSE_CATALOG_TRANSITION_OUTCOMES, REUSE_CATALOG_TRANSITIONS } from "../reuse-catalog.ts";
import type {
  ReuseCatalogPublicationRecord,
  ReuseCatalogPublicationOutcome,
  ReuseCatalogRecord,
  ReuseCatalogState,
} from "../reuse-catalog.ts";
// -- CHK002 checkpoint save (Workspace Save Tx1/Tx2) ---------------------------
import {
  CheckpointDescriptorSchema,
  CheckpointPublicationAttemptSchema,
  decideCheckpointPublication,
  isCheckpointPublicationAuthorizationIntact,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  CheckpointDescriptor,
  CheckpointPublicationAttempt,
  DurableCheckpointBacking,
  EnvironmentIdleFacts,
} from "@ecf/contracts";

// ---------------------------------------------------------------------------
// Record shapes (contracts types + store-only bookkeeping columns)
// ---------------------------------------------------------------------------

/** Job row: contracts Job plus the scheduler's requeue-backoff marker. */
export type JobRecord = Job & { not_before: Timestamp | null };

/** Lease row: contracts ComputeLease plus TTL/deployment/purpose bookkeeping. */
export type LeaseRecord = ComputeLease & { ttl_seconds: number; deployment: string; purpose: string };

/** ALLOC001 durable Environment allocation truth (Generic Jobs keep existing rows). */
export type AllocationState = "intent" | "live" | "releasing" | "released" | "ambiguous";
export type AllocationResourceKind = "fixed_pool" | "lease";

export interface AllocationRecord {
  allocation_id: string;
  consumer_kind: "environment";
  consumer_id: string;
  generation: number;
  owner_id: string;
  acquire_effect_key: string;
  input_hash: string;
  resource_kind: AllocationResourceKind | null;
  node_id: string | null;
  cpu: number | null;
  memory_gib: number | null;
  lease_id: string | null;
  lease_epoch: number | null;
  state: AllocationState;
  release_effect_key: string | null;
  release_outcome: string | null;
  last_error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface AgentRecord {
  agent_id: string;
  lease_id: string | null;
  epoch: number;
  token_hash: string | null;
  last_seen: Timestamp;
  state: AgentState;
  /** Last heartbeat-reported idle signal (contracts HeartbeatRequest.idle_since). */
  idle_since?: string | null;
}

export interface ArtifactRecord {
  id: string;
  job_id: string;
  kind: string;
  uri: string;
  size_bytes: number | null;
  sha256: string | null;
  content_type: string | null;
  created_at: Timestamp;
}

export interface NetworkUsageRecord {
  job_id: string | null;
  lease_id: string;
  external_bytes: number;
  internal_bytes: number;
  estimated_cost: number;
  updated_at: Timestamp;
}

export interface CatalogRecord {
  id: string;
  fetched_at: Timestamp;
  payload: unknown;
}

export interface AssignmentRecord {
  lease_id: string;
  job_id: string;
  issued_at: Timestamp;
  delivered: boolean;
}

/** Woodpecker agent-lease extras (§14): launcher job/node link + bootstrap. */
export interface WoodpeckerLeaseRow {
  lease_id: string;
  agent_name: string;
  job_id: string | null;
  node_id: string | null;
  cpu: number;
  memory_gib: number;
  /** Persisted bootstrap JSON (parsed; shaped by the woodpecker module). */
  bootstrap: unknown;
  created_at: Timestamp;
}

/**
 * D002 (#35): durable NodeImage registry state. `initialized` is driven by the
 * singleton state row — an intentionally empty registry is still initialized,
 * so changed config can never re-seed it.
 */
export interface NodeImageRegistrySnapshot {
  initialized: boolean;
  revisions: NodeImageRevision[];
  activeRevisionId: string | null;
}

/**
 * D001 (#34): durable break-glass SSH ownership record. One row per break-glass
 * operation lifecycle (operation_id is deterministic over deployment/provider/
 * lease/instance + generation). `allocation_id`/`public_ip` stay null until the
 * provider resource is observed; 'released' is the only terminal state.
 */
export type BreakGlassState = "requested" | "allocated" | "associated" | "releasing" | "released" | "error";

export interface BreakGlassRecord {
  operation_id: string;
  deployment: string;
  provider: string;
  region: string;
  lease_id: string;
  instance_id: string;
  ssh_port: number;
  source_cidr: string;
  /** Deterministic provider-side ownership identity (e.g. the EIP name), observed or derived. */
  provider_identity: string | null;
  allocation_id: string | null;
  public_ip: string | null;
  ownership_source: "ecf_allocated";
  state: BreakGlassState;
  last_error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

/** Provider-observed allocation identity to persist as soon as it is observed. */
export interface BreakGlassObservedAllocation {
  allocationId?: string | null;
  publicIp?: string | null;
  providerIdentity?: string | null;
}

/**
 * N002 F1: durable per-job network enforcement binding (N001 §4). The record
 * mirrors @ecf/network's NetworkEnforcementBinding plus bookkeeping; status
 * uses the SAME frozen BindingStatus values. Lifecycle: written ahead of
 * assignment delivery as 'installing'; the worker-half Running status drives
 * 'ready' (admission passed node-side); job terminal → 'stale' (released) or
 * 'failed'; lease release / epoch bump force every live binding of the lease
 * 'stale'. 'stale' and 'failed' are non-recoverable except stale → failed.
 */
export type EnforcementBindingStatus = "installing" | "ready" | "stale" | "unavailable" | "failed";

export interface EnforcementBindingRecord {
  job_id: string;
  lease_id: string;
  epoch: number;
  policy_revision: string;
  enforcer_id: string;
  enforcer_revision: string;
  netns_name: string;
  veth_host: string;
  veth_job: string;
  job_addr_cidr: string;
  job_gateway: string;
  status: EnforcementBindingStatus;
  last_reason: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface EvidencePatch {
  acquire_result?: AcquireResult | null;
  lease_id?: string | null;
  runtime_cache_hit?: boolean | null;
  usage?: NetworkUsage | null;
  cost?: CostBreakdown | null;
  outcome_state?: string | null;
  updated_at?: Timestamp;
}

export interface JobFilter {
  state?: JobState | readonly JobState[];
  tenant?: string;
}

export interface LeaseFilter {
  state?: LeaseState;
  states?: readonly LeaseState[];
  tenant?: string;
  purpose?: string;
}

// -- RT003 runtime revisions -------------------------------------------------
// RT003 store-local operation lifecycle (persistence-internal; the RT001
// BuildOperationPhase contract is NOT extended) and the typed inputs/outputs of
// the atomic claim/transition/READY-commit/reference methods below.

export type RuntimeBuildOperationState =
  | "REQUESTED"
  | "BUILDING"
  | "VERIFYING"
  | "READY"
  | "FAILED"
  | "PUBLICATION_AMBIGUOUS";

export interface RuntimeBuildOperationRecord {
  operation_id: string;
  tenant: string;
  request_key: string;
  input_hash: string;
  operation_token: string;
  state: RuntimeBuildOperationState;
  source_id: string;
  request: BuildRequest;
  backend_result: unknown | null;
  error: string | null;
  private_evidence_ref: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ClaimRuntimeBuildOperationInput {
  operationId: string;
  tenant: string;
  requestKey: string;
  inputHash: string;
  operationToken: string;
  source: BuildSource;
  request: BuildRequest;
  createdAt: Timestamp;
}

export type ClaimRuntimeBuildOperationResult =
  | { kind: "created"; operation: RuntimeBuildOperationRecord }
  | { kind: "replay"; operation: RuntimeBuildOperationRecord };

export interface GuardedRuntimeOperationTransition {
  operationId: string;
  tenant: string;
  inputHash: string;
  operationToken: string;
  from: RuntimeBuildOperationState;
  to: RuntimeBuildOperationState;
  backendResult?: unknown | null;
  error?: string | null;
  privateEvidenceRef?: string | null;
  updatedAt: Timestamp;
}

export interface RuntimeReadyCommitInput {
  operationId: string;
  tenant: string;
  inputHash: string;
  operationToken: string;
  revision: RuntimeRevisionRecord;
  updatedAt: Timestamp;
}

export type RuntimeReferenceCertainty = "retained" | "uncertain";

export interface RuntimeReferenceFact {
  reference: RuntimeConsumerReference;
  certainty: RuntimeReferenceCertainty;
}

// -- K01 (#274): successor Job-from-Revision atomic binding (L2 §8 A03) -------
//
// Typed single-owner admission over ONE BEGIN IMMEDIATE: the store re-reads
// and re-verifies the tenant-scoped Revision (columns + record_json, READY,
// complete verified publication, supported platform), constructs the ordinary
// Queued Job with runtime from the stored immutable digest, and commits
// Job + unique binding + one protective consumer reference atomically. The
// fingerprint is recomputed from the persisted JobSpec and the Revision — a
// caller-supplied fingerprint is never authority.

/** Typed conflict classes of the atomic successor admission (fail-closed). */
export type JobWithReferenceClaimConflictCode =
  /** Foreign or guessed revision: existence-hiding denial (no leak). */
  | "not_visible"
  /** Not READY / incomplete publication / READY column-vs-record drift / unsupported platform. */
  | "invalid_revision"
  /** Same-key durable Job without a successor binding: legacy history is never silently bound. */
  | "unbound_existing"
  /** Same idempotency key with a different canonical accepted intent (or different bound revision). */
  | "conflict"
  /** Durable lifecycle inconsistency (corrupt binding/reference/spec): conservative retain. */
  | "unknown_state";

/** Read-only exact identity of the K01 durable Job↔Revision binding. */
export interface JobRevisionBindingIdentity {
  tenant: string;
  job_id: string;
  revision_id: string;
  idempotency_key: string;
}

export interface JobWithReferenceClaimInput {
  /** Verified principal tenant from the authenticated adapter — never caller-asserted in the request body. */
  tenant: string;
  /** C01 typed accepted request (contract-parsed upstream; reprojected here from the frozen building blocks). */
  request: JobFromRevisionRequest;
  createdAt: Timestamp;
}

export type JobWithReferenceClaimResult =
  | {
      kind: "created";
      job: JobRecord;
      reference: RuntimeReferenceFact;
      /** Recomputed from the persisted JobSpec + Revision inside the admission transaction. */
      fingerprint: JobFromRevisionFingerprint;
    }
  | {
      kind: "replay";
      job: JobRecord;
      reference: RuntimeReferenceFact;
      fingerprint: JobFromRevisionFingerprint;
    }
  | { kind: "conflict"; code: JobWithReferenceClaimConflictCode; message: string };

export class RuntimeRevisionStoreError extends Error {
  readonly code:
    | "conflict"
    | "not_found"
    | "invalid"
    // K01 (#274) L2 §9 D-REF-01: typed successor-reference release denial —
    // no CP-owned durable retention proof exists in this version, so every
    // release attempt on a bound successor reference fails closed.
    | "reference_release_not_qualified";

  constructor(code: RuntimeRevisionStoreError["code"], message: string) {
    super(message);
    this.name = "RuntimeRevisionStoreError";
    this.code = code;
  }
}

// -- ENV002 environment lifecycle ---------------------------------------------
// Typed inputs/outputs of the atomic environment claim/CAS/READY/delete
// methods. EnvironmentReadyFacts is intentionally positive-only: callers
// cannot represent rootMaterialized:false or enforcerReady:false as a
// successful READY input.

export interface EnvironmentCreateClaimInput {
  environment: Environment;
  operation: EnvironmentOperation;
  operationToken: string;
  consumerReference: RuntimeConsumerReference;
  createdAt: Timestamp;
}
export type EnvironmentCreateClaimResult =
  | { kind: "created"; environment: Environment; operation: EnvironmentOperation }
  | { kind: "replay"; environment: Environment; operation: EnvironmentOperation };

export interface EnvironmentFence {
  envId: string;
  opId: string;
  operationToken: string;
  generation: number;
  ownerId: string | null;
  stateVersion: number;
}

export interface EnvironmentReadyFacts {
  owner: RuntimeOwner;
  revisionId: string;
  actualDigest: string;
  rootMaterialized: true;
  enforcerReady: true;
}

export type EnvironmentPurgeStatus = "NONE" | "PENDING" | "DEFERRED";
export class EnvironmentStoreError extends Error {
  readonly code: "validation" | "conflict" | "not_found" | "tombstoned" | "incompatible_schema";

  constructor(code: EnvironmentStoreError["code"], message: string) {
    super(message);
    this.name = "EnvironmentStoreError";
    this.code = code;
  }
}

// -- T-002 reuse catalog ------------------------------------------------------
// Typed inputs/outputs of the fenced catalog primitives. The store is the
// database authority: one row per identity fingerprint, canonical_json
// equality on collision, epoch+token fenced CAS transitions, and publication
// gated on the verified flag — writers bypassing the service layer fail closed
// exactly the same way.

export class ReuseCatalogStoreError extends Error {
  readonly code: "validation" | "conflict" | "not_found" | "invalid_state" | "fence";

  constructor(code: ReuseCatalogStoreError["code"], message: string) {
    super(message);
    this.name = "ReuseCatalogStoreError";
    this.code = code;
  }
}

export interface ReuseCatalogTransitionPatch {
  verified?: boolean;
  verification?: unknown | null;
  body_ref?: string | null;
  size_bytes?: number | null;
  rejection_code?: string | null;
  reason?: string | null;
  evicted_bytes?: number | null;
  eviction_reason?: string | null;
}

export interface ReuseCatalogTransitionInput {
  fingerprint: string;
  from: ReuseCatalogState;
  to: ReuseCatalogState;
  publicationEpoch: number;
  stagingToken: string | null;
  patch?: ReuseCatalogTransitionPatch;
  updatedAt: Timestamp;
}

export interface ClaimReuseCatalogPublicationInput {
  /** Fully populated record; must be state FETCHING with epoch 1. */
  record: ReuseCatalogRecord;
  stagingToken: string;
  now: Timestamp;
}

export type ClaimReuseCatalogPublicationResult =
  | { kind: "created"; record: ReuseCatalogRecord }
  | { kind: "replayed"; record: ReuseCatalogRecord }
  | { kind: "readmitted"; record: ReuseCatalogRecord };

/** The persistence port; SqliteStore is the only MVP implementation. */
export interface Store {
  close(): void;

  insertJob(job: JobRecord): void;
  getJob(jobId: string): JobRecord | undefined;
  getJobByIdempotencyKey(tenant: string, idempotencyKey: string): JobRecord | undefined;
  listJobs(filter?: JobFilter): JobRecord[];
  listJobsByLease(leaseId: string): JobRecord[];
  updateJob(jobId: string, patch: Partial<JobRecord>, updatedAt?: Timestamp): JobRecord | undefined;

  insertLease(lease: LeaseRecord): void;
  getLease(leaseId: string): LeaseRecord | undefined;
  listLeases(filter?: LeaseFilter): LeaseRecord[];
  updateLease(leaseId: string, patch: Partial<LeaseRecord>, updatedAt?: Timestamp): LeaseRecord | undefined;
  /**
   * Live lease for an idempotent acquire replay (§17.1/AC8): states that the
   * Woodpecker scaler counts as capacity (Requested→Active). Dead states
   * (Released/Failed/Lost/…) are ignored so a retry acquires a fresh lease.
   */
  findLiveLeaseByIdempotencyKey(idempotencyKey: string, purpose: string): LeaseRecord | undefined;

  /** INSERT OR IGNORE by (job_id, seq) — duplicates/out-of-order safe. */
  insertLog(entry: LogEntry): boolean;
  listLogs(jobId: string, afterSeq?: number): LogEntry[];

  insertArtifact(artifact: ArtifactRecord): boolean;
  listArtifacts(jobId: string): ArtifactRecord[];

  insertEvidence(decision: PlacementDecision): void;
  updateEvidence(decisionId: string, patch: EvidencePatch): void;
  getEvidence(decisionId: string): PlacementEvidence | undefined;
  listEvidenceForJob(jobId: string): PlacementEvidence[];

  upsertPoolNode(node: FixedPoolNode, at: Timestamp): void;
  getPoolNode(nodeId: string): FixedPoolNode | undefined;
  listPoolNodes(): FixedPoolNode[];
  /** Atomic allocate: succeeds only when the online node has enough free capacity. */
  allocatePoolCapacity(nodeId: string, cpu: number, memoryGib: number, at: Timestamp): boolean;
  /** Atomic release with clamping at zero. */
  releasePoolCapacity(nodeId: string, cpu: number, memoryGib: number, at: Timestamp): boolean;

  // -- ALLOC001 durable Environment ownership ---------------------------------
  claimAllocationIntent(record: AllocationRecord): AllocationRecord;
  getAllocation(allocationId: string): AllocationRecord | undefined;
  findLiveAllocation(consumerKind: "environment", consumerId: string, generation: number): AllocationRecord | undefined;
  findAllocationByAcquireEffect(
    consumerKind: "environment",
    consumerId: string,
    generation: number,
    acquireEffectKey: string,
  ): AllocationRecord | undefined;
  updateAllocation(
    allocationId: string,
    patch: Partial<AllocationRecord>,
    updatedAt?: Timestamp,
  ): AllocationRecord | undefined;
  listLiveAllocations(consumerKind?: "environment"): AllocationRecord[];

  upsertAgent(agent: AgentRecord): void;
  getAgent(agentId: string): AgentRecord | undefined;
  listAgents(): AgentRecord[];
  /** The dedicated agent bound to a lease, if one ever heartbeated (§14 idle signal). */
  findAgentByLease(leaseId: string): AgentRecord | undefined;

  upsertNetworkUsage(usage: NetworkUsageRecord): void;
  getNetworkUsageByLease(leaseId: string): NetworkUsageRecord | undefined;
  getNetworkUsageByJob(jobId: string): NetworkUsageRecord | undefined;

  insertCatalog(entry: CatalogRecord): void;
  getLatestCatalog(): CatalogRecord | undefined;

  insertAssignment(assignment: AssignmentRecord): void;
  /** Next deliverable assignment: undelivered, or delivered-but-still-Acquiring (agent restart). */
  nextAssignment(leaseKey: string): AssignmentRecord | undefined;
  /** Assignment rows for one job (pool jobs key the row by node id). */
  findAssignmentsForJob(jobId: string): AssignmentRecord[];
  markAssignmentDelivered(leaseKey: string, jobId: string): void;
  deleteAssignmentsForJob(jobId: string): void;
  listAssignments(leaseKey?: string): AssignmentRecord[];

  insertWoodpeckerLease(row: WoodpeckerLeaseRow): void;
  getWoodpeckerLease(leaseId: string): WoodpeckerLeaseRow | undefined;
  listWoodpeckerLeases(): WoodpeckerLeaseRow[];

  // -- node image registry (D002) ---------------------------------------------
  // SQLite is the mutable runtime authority; config only seeds once.
  /** Durable snapshot; throws (fail closed) on corrupt durable state. */
  getNodeImageRegistrySnapshot(): NodeImageRegistrySnapshot;
  /**
   * One-time bootstrap seed for an uninitialized durable registry. If the
   * singleton state row already exists, durable state is returned unchanged
   * (stale config must never roll back runtime authority).
   */
  seedNodeImageRegistry(
    revisions: readonly NodeImageRevision[],
    activeRevisionId: string | null,
    at: Timestamp,
  ): NodeImageRegistrySnapshot;
  /**
   * Durable register: same id + semantically identical payload is idempotent;
   * same id + different payload is a conflict; with activate=true the target
   * row exists by construction and active state updates in the same
   * transaction.
   */
  registerNodeImageRevision(revision: NodeImageRevision, activate: boolean, at: Timestamp): NodeImageRegistrySnapshot;

  // -- break-glass SSH ownership (D001) ----------------------------------------
  /**
   * Durable write-ahead break-glass intent. Idempotent when an identical row
   * already exists (retry of the same lifecycle); conflicting content under the
   * same operation id fails closed (conflict).
   */
  createBreakGlassIntent(record: BreakGlassRecord): void;
  /**
   * Atomic single-live-operation claim for one break-glass target (D001 review
   * P1-06): inside one IMMEDIATE transaction, return the existing live record
   * (any state != 'released') — failing closed when its region drifted — or
   * mint the next deterministic generation as a fresh 'requested' intent. Two
   * racing openers therefore converge on the SAME operation identity and can
   * never allocate two EIPs for one target.
   */
  claimBreakGlassOperation(input: {
    deployment: string;
    provider: string;
    leaseId: string;
    instanceId: string;
    region: string;
    sshPort: number;
    sourceCidr: string;
    /** Deterministic operation id for generation N (see breakGlassOperationId). */
    operationIdForGeneration: (generation: number) => string;
    createdAt: Timestamp;
  }): BreakGlassRecord;
  getBreakGlassByOperation(operationId: string): BreakGlassRecord | undefined;
  /**
   * Newest nonterminal (state != 'released') record for one break-glass target
   * (deployment + provider + lease + instance) — the resume/reconcile handle
   * after a process restart.
   */
  findLiveBreakGlassByTarget(
    deployment: string,
    provider: string,
    leaseId: string,
    instanceId: string,
  ): BreakGlassRecord | undefined;
  /** Every record ever written for one target — the generation counter for fresh lifecycles. */
  listBreakGlassByTarget(deployment: string, provider: string, leaseId: string, instanceId: string): BreakGlassRecord[];
  /**
   * Persist a provider-observed allocation identity. Monotonic ownership
   * boundary (D001 review P1-04): a bound allocation id or provider identity
   * can never be cleared or rebound to a different value — only observed
   * (null → value) or re-observed identically. Null observations are no-ops
   * against an already-bound field, so an "instance now has a public IP"
   * result can never erase a previously proven ECF allocation.
   */
  updateBreakGlassObservedAllocation(
    operationId: string,
    observed: BreakGlassObservedAllocation,
    at?: Timestamp,
  ): BreakGlassRecord;
  /**
   * Compare-and-set state transition (D001 review P1-06). 'released' is
   * terminal (only released → released is idempotently accepted); a record in
   * 'releasing' (close in flight) may not be driven back to an open state —
   * a raced open must fail closed instead of overrunning the close.
   */
  updateBreakGlassState(
    operationId: string,
    state: BreakGlassState,
    lastError?: string | null,
    at?: Timestamp,
  ): BreakGlassRecord;
  /**
   * The ONE explicitly authorized terminal transition (D001 review P1-04/
   * P1-06): a close committed 'released' while a raced open was still
   * allocating, and that open then observed a real allocation identity. The
   * record is reactivated to nonterminal 'error' carrying the allocation
   * evidence so reconciliation can release it — the alternative is an
   * invisible orphan EIP behind a terminal record.
   */
  reactivateBreakGlassAfterRacedRelease(
    operationId: string,
    observed: { allocationId: string; providerIdentity?: string | null; publicIp?: string | null },
    reason: string,
    at?: Timestamp,
  ): BreakGlassRecord;
  /** All records that still need resume/reconcile/close retry. */
  listNonterminalBreakGlass(): BreakGlassRecord[];

  // -- enforcement bindings (N002 F1) -----------------------------------------
  /**
   * Write-ahead binding intent (status 'installing') and idempotent re-writes:
   * an identical record under the same execution identity is a no-op; ANY
   * drift (policy_revision, enforcer identity, gate addresses) under the same
   * (job_id, lease_id, epoch) is a conflict — fail closed. A second LIVE
   * binding for the same job is rejected by the partial unique index.
   */
  upsertEnforcementBinding(record: EnforcementBindingRecord): void;
  getEnforcementBinding(jobId: string, leaseId: string, epoch: number): EnforcementBindingRecord | undefined;
  /** The live (installing/ready) binding for one job, if any. */
  findLiveEnforcementBinding(jobId: string): EnforcementBindingRecord | undefined;
  /** Live bindings for a lease — the watchdog/lease-release sweep set. */
  listLiveEnforcementBindings(leaseId: string): EnforcementBindingRecord[];
  /**
   * Compare-and-set status transition. Allowed: installing→ready|failed|
   * unavailable; ready→stale|failed; unavailable→failed; stale→failed;
   * failed→failed (idempotent). Everything else is a conflict (fail closed).
   */
  transitionEnforcementBinding(
    jobId: string,
    leaseId: string,
    epoch: number,
    status: EnforcementBindingStatus,
    reason?: string | null,
    at?: Timestamp,
  ): EnforcementBindingRecord;
  /** Lease-lifecycle tie: every live binding of a released lease goes stale. */
  markLeaseEnforcementBindingsStale(leaseId: string, reason: string, at?: Timestamp): number;

  // -- RT003 runtime revisions -------------------------------------------------
  // Atomic build-operation claim/currentness, READY commit and consumer
  // reference mutations. Transaction-sensitive paths run in one BEGIN
  // IMMEDIATE transaction here so K1/K3/K6 cannot be split across
  // service-level multi-call races.

  claimBuildOperation(input: ClaimRuntimeBuildOperationInput): ClaimRuntimeBuildOperationResult;
  transitionBuildOperation(input: GuardedRuntimeOperationTransition): RuntimeBuildOperationRecord;
  getBuildOperation(operationId: string): RuntimeBuildOperationRecord | undefined;
  listRecoverableBuildOperations(): RuntimeBuildOperationRecord[];

  commitReady(input: RuntimeReadyCommitInput): RuntimeRevisionRecord;
  insertPrebuiltReady(revision: RuntimeRevisionRecord): RuntimeRevisionRecord;
  getRevision(revisionId: string): RuntimeRevisionRecord | undefined;
  listRevisions(tenant?: string): RuntimeRevisionRecord[];
  /** OCI admission lookup: index-backed, includes foreign tenants for collision detection. */
  findOciRevisions(repository: string, manifestDigest: string): RuntimeRevisionRecord[];
  replaceRevision(revision: RuntimeRevisionRecord): RuntimeRevisionRecord;

  /**
   * K01 (#274) L2 §8 A03 — atomic successor Job admission: re-verified READY
   * Revision + Job row + unique (tenant,job_id)/(tenant,idempotency_key)
   * binding + one `retained` protective reference in ONE BEGIN IMMEDIATE.
   * Replay never redispatches (created=false, no twin); any changed canonical
   * intent under the same key is a typed conflict; a same-key legacy Job
   * without a binding is `unbound_existing`. Rollback leaves none of the three
   * records even for injected failure between inserts. There is no release
   * counterpart in this version (L2 §9 D-REF-01: release DISABLED).
   */
  /** Read-only K01 binding lookup used by assignment currentness projection. */
  getJobRevisionBinding(tenant: string, jobId: string): JobRevisionBindingIdentity | undefined;
  claimJobWithReference(input: JobWithReferenceClaimInput): JobWithReferenceClaimResult;

  addConsumerReference(
    reference: RuntimeConsumerReference,
    certainty: RuntimeReferenceCertainty,
    createdAt: Timestamp,
  ): RuntimeReferenceFact;
  removeConsumerReference(reference: RuntimeConsumerReference): boolean;
  listConsumerReferences(tenant: string, revisionId: string): RuntimeReferenceFact[];

  // -- ENV002 environment lifecycle ------------------------------------------
  claimEnvironmentCreate(input: EnvironmentCreateClaimInput): EnvironmentCreateClaimResult;
  getEnvironment(envId: string): Environment | undefined;
  listEnvironments(tenant: string, limit: number): Environment[];
  getEnvironmentOperation(opId: string): EnvironmentOperation | undefined;
  /** RES001: durable op token read for the fenced same-key re-drive path. */
  getEnvironmentOperationToken(opId: string): string | undefined;
  /**
   * Composition-Completion-3 (#228): durable RuntimeOwner row read (by owner
   * id) — the authority source the API002 gateway's live-owner projection
   * names. Additive method-only read primitive (zero DDL, zero decision
   * logic): the exact row `admitEnvironmentExecution` already guards against,
   * exposed read-only so the composition derives environment-view owner facts
   * ONLY from the durable owner store row (never caller input).
   */
  getEnvironmentOwner(ownerId: string): RuntimeOwner | undefined;
  claimEnvironmentOperation(input: {
    environment: Environment;
    operation: EnvironmentOperation;
    operationToken: string;
    admittedByEnv001: true;
    createdAt: Timestamp;
  }): EnvironmentOperation;
  recordEnvironmentAllocation(input: {
    fence: EnvironmentFence;
    allocationId: string;
    effectId: string;
    updatedAt: Timestamp;
  }): EnvironmentOperation;
  advanceEnvironmentOperation(input: {
    fence: EnvironmentFence;
    phase: "RUNNING" | "COMPLETED" | "FAILED";
    result?: unknown;
    error?: string | null;
    updatedAt: Timestamp;
  }): EnvironmentOperation;
  commitEnvironmentReady(input: {
    fence: EnvironmentFence;
    facts: EnvironmentReadyFacts;
    updatedAt: Timestamp;
  }): Environment;
  admitEnvironmentExecution(input: {
    fence: EnvironmentFence;
    execution: EnvironmentExecution;
    createdAt: Timestamp;
  }): EnvironmentExecution;
  recordEnvironmentExecutionOutcome(input: {
    fence: EnvironmentFence;
    executionId: string;
    status: "TERMINAL" | "AMBIGUOUS";
    stdoutRef?: string | null;
    stderrRef?: string | null;
    result?: unknown;
    updatedAt: Timestamp;
  }): EnvironmentExecution;
  finalizeEnvironmentDelete(input: {
    fence: EnvironmentFence;
    closure: { kind: "allocation_released"; allocationId: string } | { kind: "confirmed_absent" };
    purgeStatus: "PENDING" | "DEFERRED";
    deletedAt: Timestamp;
  }): Environment;
  // -- Lifecycle-Convergence #8 (#230): durable placement-rejection records.
  // Append-only diagnostics for rejected/pending Environment placement
  // attempts; no state-machine authority (phase/state rows are never touched).
  recordEnvironmentPlacementRejection(input: EnvironmentPlacementRejectionInput): void;
  listEnvironmentPlacementRejections(envId: string, limit?: number): EnvironmentPlacementRejectionRecord[];
  listEnvironmentHistory(envId: string, limit: number): {
    operations: EnvironmentOperation[];
    executions: EnvironmentExecution[];
  };
  // -- ENV002 P1 (#196): unbounded durable idempotency resolution for writer
  // authority. Additive method-only primitive; zero DDL (the
  // UNIQUE (env_id, idempotency_key) index already exists). The 100-entry
  // history window stays on display/listing paths and the latest-execution
  // admission observation only; key resolution must never age out.
  getEnvironmentOperationByIdempotencyKey(
    envId: string,
    idempotencyKey: string,
  ): EnvironmentOperation | undefined;
  // -- CHK002 checkpoint save (Workspace Save Tx1/Tx2) -------------------------
  claimCheckpointSave(input: CheckpointSaveClaimInput): CheckpointSaveClaimResult;
  publishCheckpoint(input: CheckpointSavePublishInput): CheckpointSavePublishResult;
  failCheckpointSave(input: CheckpointSaveFailInput): EnvironmentOperation;
  getCheckpoint(checkpointId: string): CheckpointDescriptor | undefined;
  // -- RES001 release orchestration (additive method-only primitives; zero DDL)
  claimEnvironmentRelease(input: EnvironmentReleaseClaimInput): EnvironmentReleaseClaimResult;
  publishEnvironmentReleaseCheckpoint(input: EnvironmentReleasePublishInput): EnvironmentReleasePublishResult;
  recordEnvironmentReleaseEffect(input: EnvironmentReleaseEffectInput): EnvironmentOperation;
  commitEnvironmentRelease(input: EnvironmentReleaseCommitInput): Environment;
  restoreEnvironmentReleaseReady(input: EnvironmentReleaseRestoreInput): EnvironmentOperation;
  // -- RES002 resume orchestration (additive method-only primitives; zero DDL)
  claimEnvironmentResume(input: EnvironmentResumeClaimInput): EnvironmentResumeClaimResult;
  commitEnvironmentResumeReady(input: EnvironmentResumeReadyCommitInput): Environment;
  failEnvironmentResume(input: EnvironmentResumeFailInput): EnvironmentOperation;
  listNonTerminalEnvironmentOperations(tenant?: string): EnvironmentOperation[];

  // -- T-002 reuse catalog ----------------------------------------------------
  // Atomic, fenced catalog primitives (database authority). Lifecycle policy
  // lives in src/reuse-catalog.ts; these methods enforce the invariants at the
  // database so writers bypassing the service fail closed: one row per
  // identity fingerprint (canonical_json equality on collision), epoch+token
  // fenced CAS transitions over REUSE_CATALOG_TRANSITIONS, and AVAILABLE only
  // for verified rows with a confirmed body reference.

  /**
   * Atomic publication claim inside one IMMEDIATE transaction: created when
   * the identity is absent, replayed for the owning token's idempotent retry,
   * readmitted after EVICTED under a fresh monotonic epoch; any other
   * collision (canonical drift, terminal state, live foreign publication) is
   * a bounded conflict.
   */
  claimReuseCatalogPublication(input: ClaimReuseCatalogPublicationInput): ClaimReuseCatalogPublicationResult;
  getReuseCatalogRecord(fingerprint: string): ReuseCatalogRecord | undefined;
  /**
   * Compare-and-set lifecycle transition, fenced by (from, epoch, token) and
   * guarded by REUSE_CATALOG_TRANSITIONS. AVAILABLE additionally requires the
   * row to be verified and the patch to carry the confirmed body reference.
   */
  transitionReuseCatalog(input: ReuseCatalogTransitionInput): ReuseCatalogRecord;
  /** Non-terminal rows (FETCHING/STAGING/VERIFIED/EVICTING): crash-recovery surface, never serve-able. */
  listUnfinishedReuseCatalog(): ReuseCatalogRecord[];
  /** Publication attempts for one identity, oldest epoch first. */
  listReuseCatalogPublications(fingerprint: string): ReuseCatalogPublicationRecord[];
}

// -- CHK002 checkpoint save types (Store-local; no new contracts file) --------

export interface CheckpointSaveClaimInput {
  tenant: string;
  env_id: string;
  request_key: string;
  input_hash: string;
  expected_generation: number;
  expected_state_version: number;
  now: Timestamp;
}

export interface CheckpointSaveReservation {
  checkpoint_id: string;
  checkpoint_revision: number;
}

export interface CheckpointSaveOwnerFacts {
  owner_id: string;
  agent_incarnation_id: string;
}

export type CheckpointSaveClaimResult =
  | {
      kind: "created";
      environment: Environment;
      operation: EnvironmentOperation;
      operation_token: string;
      reservation: CheckpointSaveReservation;
      owner: CheckpointSaveOwnerFacts;
    }
  | { kind: "observe_existing"; environment: Environment; operation: EnvironmentOperation };

export interface CheckpointSavePublishInput {
  attempt: CheckpointPublicationAttempt;
  descriptor: CheckpointDescriptor;
  backing: DurableCheckpointBacking;
  idle: EnvironmentIdleFacts;
  operation_token: string;
  now: Timestamp;
}

export interface CheckpointSavePublishResult {
  environment: Environment;
  operation: EnvironmentOperation;
  checkpoint_id: string;
  checkpoint_revision: number;
}

export interface CheckpointSaveFailInput {
  env_id: string;
  op_id: string;
  operation_token: string;
  generation: number;
  state_version: number;
  error_text: string;
  now: Timestamp;
}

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

export interface EnvironmentReleaseClaimInput {
  tenant: string;
  env_id: string;
  request_key: string;
  input_hash: string;
  expected_generation: number;
  expected_state_version: number;
  now: Timestamp;
}

export interface EnvironmentReleaseReservation {
  checkpoint_id: string;
  checkpoint_revision: number;
}

export interface EnvironmentReleaseOwnerFacts {
  owner_id: string;
  agent_incarnation_id: string;
}

export type EnvironmentReleaseClaimResult =
  | {
      kind: "created";
      environment: Environment;
      operation: EnvironmentOperation;
      operation_token: string;
      reservation: EnvironmentReleaseReservation;
      owner: EnvironmentReleaseOwnerFacts;
    }
  | { kind: "observe_existing"; environment: Environment; operation: EnvironmentOperation };

export interface EnvironmentReleasePublishInput {
  attempt: CheckpointPublicationAttempt;
  descriptor: CheckpointDescriptor;
  backing: DurableCheckpointBacking;
  idle: EnvironmentIdleFacts;
  operation_token: string;
  now: Timestamp;
}

export interface EnvironmentReleasePublishResult {
  environment: Environment;
  operation: EnvironmentOperation;
  checkpoint_id: string;
  checkpoint_revision: number;
}

export interface EnvironmentReleaseEffectInput {
  fence: EnvironmentFence;
  allocationId: string;
  effectKey: string;
  updatedAt: Timestamp;
}

export interface EnvironmentReleaseCommitInput {
  fence: EnvironmentFence;
  allocationId: string;
  effectKey: string;
  allocationOutcome: "RELEASED" | "ALREADY_RELEASED";
  releasedAt: Timestamp;
}

export interface EnvironmentReleaseRestoreInput {
  env_id: string;
  op_id: string;
  operation_token: string;
  generation: number;
  state_version: number;
  error_text: string;
  now: Timestamp;
}

// -- RES002 resume orchestration types (Store-local; additive; zero DDL) -------
//
// Q4-A (CONTROLLER_ADJUDICATION 5982909894): resume-internal phases ride
// durable rows only — environments.state carries RESUMING, the op row carries
// pinned_checkpoint_id, effect_ids_json gains the ALLOC001 acquire effect key
// through the frozen generic recordEnvironmentAllocation, and the new-generation
// release-effect fact is appended by failEnvironmentResume BEFORE the allocator
// call. result_json is written only by the Q2 primitives at the terminal.
// EnvironmentOperationPhaseSchema is not widened.

export interface EnvironmentResumeClaimInput {
  tenant: string;
  env_id: string;
  request_key: string;
  input_hash: string;
  expected_generation: number;
  expected_state_version: number;
  now: Timestamp;
}

export interface EnvironmentResumePin {
  checkpoint_id: string;
}

export type EnvironmentResumeClaimResult =
  | {
      kind: "created";
      /** Post-claim environment: state RESUMING, generation advanced to N+1. */
      environment: Environment;
      operation: EnvironmentOperation;
      operation_token: string;
      pin: EnvironmentResumePin;
    }
  | { kind: "observe_existing"; environment: Environment; operation: EnvironmentOperation };

/** Q2b facts: positive-only; the transaction re-verifies every one of them. */
export interface EnvironmentResumeReadyFacts {
  owner: RuntimeOwner;
  restore_verified: boolean;
  currentness_verified: boolean;
  enforcer_ready: boolean;
  actual_digest: string;
}

export interface EnvironmentResumeReadyCommitInput {
  fence: EnvironmentFence;
  facts: EnvironmentResumeReadyFacts;
  updatedAt: Timestamp;
}

/** The new-generation allocation identity released on the failure path. */
export interface EnvironmentResumeReleaseTarget {
  allocation_id: string;
  effect_key: string;
}

export interface EnvironmentResumeFailInput {
  env_id: string;
  op_id: string;
  operation_token: string;
  generation: number;
  state_version: number;
  /** Q4-A/Q5 typed failure result persisted verbatim as the op result. */
  result: Record<string, unknown>;
  error_text: string;
  /** Null when the failure happened before the new-generation acquire. */
  release: EnvironmentResumeReleaseTarget | null;
  now: Timestamp;
}

// -- Lifecycle-Convergence #8 (#230): durable placement-rejection records ------

export interface EnvironmentPlacementRejectionInput {
  envId: string;
  opId: string | null;
  allocationId: string | null;
  status: "rejected" | "pending";
  reason: string;
  rejections: ReadonlyArray<{ candidate: string; stage: string; reason: string }>;
  createdAt: Timestamp;
}

export interface EnvironmentPlacementRejectionRecord {
  record_id: string;
  env_id: string;
  op_id: string | null;
  allocation_id: string | null;
  status: "rejected" | "pending";
  reason: string;
  rejections: { candidate: string; stage: string; reason: string }[];
  created_at: string;
}

// ---------------------------------------------------------------------------
// Row decoding helpers
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>;
type Bind = string | number | null;

function str(row: Row, col: string): string {
  const v = row[col];
  if (typeof v !== "string") throw new EcfError("internal", `column ${col} is not a string`);
  return v;
}

function strOrNull(row: Row, col: string): string | null {
  const v = row[col];
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") throw new EcfError("internal", `column ${col} is not a string`);
  return v;
}

function num(row: Row, col: string): number {
  const v = row[col];
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  throw new EcfError("internal", `column ${col} is not a number`);
}

function numOrNull(row: Row, col: string): number | null {
  const v = row[col];
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  throw new EcfError("internal", `column ${col} is not a number`);
}

function bool(row: Row, col: string): boolean {
  return num(row, col) !== 0;
}

function jsonOrNull<T>(row: Row, col: string): T | null {
  const v = row[col];
  if (v === null || v === undefined) return null;
  return JSON.parse(String(v)) as T;
}

function json<T>(row: Row, col: string): T {
  const v = jsonOrNull<T>(row, col);
  if (v === null) throw new EcfError("internal", `column ${col} is null`);
  return v;
}

function b(v: boolean | undefined | null): Bind {
  return v == null ? 0 : v ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Row → domain mapping
// ---------------------------------------------------------------------------

function rowToJob(row: Row): JobRecord {
  return {
    job_id: str(row, "id"),
    spec: json<JobRecord["spec"]>(row, "spec_json"),
    state: str(row, "state") as JobState,
    attempt: num(row, "attempt"),
    lease_id: strOrNull(row, "lease_id"),
    placement_id: strOrNull(row, "placement_id"),
    cancel_requested: bool(row, "cancel_requested"),
    created_at: str(row, "created_at"),
    updated_at: str(row, "updated_at"),
    queued_at: strOrNull(row, "queued_at"),
    started_at: strOrNull(row, "started_at"),
    finished_at: strOrNull(row, "finished_at"),
    result: jsonOrNull<JobRecord["result"]>(row, "result_json"),
    last_error: strOrNull(row, "last_error"),
    not_before: strOrNull(row, "not_before"),
  };
}

function rowToLease(row: Row): LeaseRecord {
  return {
    lease_id: str(row, "lease_id"),
    tenant: str(row, "tenant"),
    epoch: num(row, "epoch"),
    provider: str(row, "provider"),
    account: str(row, "account"),
    resource_class: str(row, "resource_class") as LeaseRecord["resource_class"],
    resource_id: strOrNull(row, "resource_id"),
    region: strOrNull(row, "region"),
    zone: strOrNull(row, "zone"),
    failure_domain: null,
    isolation: str(row, "isolation") as LeaseRecord["isolation"],
    enforcement: str(row, "enforcement") as LeaseRecord["enforcement"],
    billing: str(row, "billing") as LeaseRecord["billing"],
    expires_at: str(row, "expires_at"),
    idle_until: strOrNull(row, "idle_until"),
    interruptible: bool(row, "interruptible"),
    idempotency_key: str(row, "idempotency_key"),
    node_image: jsonOrNull<LeaseRecord["node_image"]>(row, "node_image_json"),
    offer: jsonOrNull<LeaseRecord["offer"]>(row, "offer_json"),
    state: str(row, "state") as LeaseState,
    created_at: str(row, "created_at"),
    updated_at: str(row, "updated_at"),
    last_error: strOrNull(row, "last_error"),
    ttl_seconds: num(row, "ttl_seconds"),
    deployment: str(row, "deployment"),
    purpose: str(row, "purpose"),
  };
}

function rowToAllocation(row: Row): AllocationRecord {
  return {
    allocation_id: str(row, "allocation_id"),
    consumer_kind: str(row, "consumer_kind") as "environment",
    consumer_id: str(row, "consumer_id"),
    generation: num(row, "generation"),
    owner_id: str(row, "owner_id"),
    acquire_effect_key: str(row, "acquire_effect_key"),
    input_hash: str(row, "input_hash"),
    resource_kind: strOrNull(row, "resource_kind") as AllocationResourceKind | null,
    node_id: strOrNull(row, "node_id"),
    cpu: numOrNull(row, "cpu"),
    memory_gib: numOrNull(row, "memory_gib"),
    lease_id: strOrNull(row, "lease_id"),
    lease_epoch: numOrNull(row, "lease_epoch"),
    state: str(row, "state") as AllocationState,
    release_effect_key: strOrNull(row, "release_effect_key"),
    release_outcome: strOrNull(row, "release_outcome"),
    last_error: strOrNull(row, "last_error"),
    created_at: str(row, "created_at"),
    updated_at: str(row, "updated_at"),
  };
}

function rowToLog(row: Row): LogEntry {
  return {
    job_id: str(row, "job_id"),
    seq: num(row, "seq"),
    stream: str(row, "stream") as LogEntry["stream"],
    text: str(row, "text"),
    at: str(row, "at"),
  };
}
function rowToArtifact(row: Row): ArtifactRecord {
  return {
    id: str(row, "id"),
    job_id: str(row, "job_id"),
    kind: str(row, "kind"),
    uri: str(row, "uri"),
    size_bytes: numOrNull(row, "size_bytes"),
    sha256: strOrNull(row, "sha256"),
    content_type: strOrNull(row, "content_type"),
    created_at: str(row, "created_at"),
  };
}
function rowToEvidence(row: Row): PlacementEvidence {
  return {
    decision: json<PlacementDecision>(row, "payload_json"),
    acquire_result: jsonOrNull<AcquireResult>(row, "acquire_result_json"),
    lease_id: strOrNull(row, "lease_id"),
    runtime_cache_hit:
      row["runtime_cache_hit"] === null || row["runtime_cache_hit"] === undefined
        ? null
        : num(row, "runtime_cache_hit") !== 0,
    actual_network_usage: jsonOrNull<NetworkUsage>(row, "usage_json"),
    actual_cost: jsonOrNull<CostBreakdown>(row, "cost_json"),
    outcome_state: strOrNull(row, "outcome_state"),
    updated_at: strOrNull(row, "updated_at"),
  };
}
function rowToAgent(row: Row): AgentRecord {
  return {
    agent_id: str(row, "agent_id"),
    lease_id: strOrNull(row, "lease_id"),
    epoch: num(row, "epoch"),
    token_hash: strOrNull(row, "token_hash"),
    last_seen: str(row, "last_seen"),
    state: str(row, "state") as AgentState,
    idle_since: strOrNull(row, "idle_since"),
  };
}
function rowToWoodpeckerLease(row: Row): WoodpeckerLeaseRow {
  return {
    lease_id: str(row, "lease_id"),
    agent_name: str(row, "agent_name"),
    job_id: strOrNull(row, "job_id"),
    node_id: strOrNull(row, "node_id"),
    cpu: num(row, "cpu"),
    memory_gib: num(row, "memory_gib"),
    bootstrap: json<unknown>(row, "bootstrap_json"),
    created_at: str(row, "created_at"),
  };
}
function rowToNetworkUsage(row: Row): NetworkUsageRecord {
  return {
    job_id: strOrNull(row, "job_id"),
    lease_id: str(row, "lease_id"),
    external_bytes: num(row, "external_bytes"),
    internal_bytes: num(row, "internal_bytes"),
    estimated_cost: num(row, "estimated_cost"),
    updated_at: str(row, "updated_at"),
  };
}
function rowToAssignment(row: Row): AssignmentRecord {
  return {
    lease_id: str(row, "lease_id"),
    job_id: str(row, "job_id"),
    issued_at: str(row, "issued_at"),
    delivered: bool(row, "delivered"),
  };
}

/** Payload is stored schema-parsed, so reading re-applies defaults deterministically. */
function rowToNodeImageRevision(row: Row): NodeImageRevision {
  return NodeImageRevisionSchema.parse(json<Record<string, unknown>>(row, "payload_json"));
}
function rowToBreakGlass(row: Row): BreakGlassRecord {
  return {
    operation_id: str(row, "operation_id"),
    deployment: str(row, "deployment"),
    provider: str(row, "provider"),
    region: str(row, "region"),
    lease_id: str(row, "lease_id"),
    instance_id: str(row, "instance_id"),
    ssh_port: num(row, "ssh_port"),
    source_cidr: str(row, "source_cidr"),
    provider_identity: strOrNull(row, "provider_identity"),
    allocation_id: strOrNull(row, "allocation_id"),
    public_ip: strOrNull(row, "public_ip"),
    ownership_source: str(row, "ownership_source") as BreakGlassRecord["ownership_source"],
    state: str(row, "state") as BreakGlassState,
    last_error: strOrNull(row, "last_error"),
    created_at: str(row, "created_at"),
    updated_at: str(row, "updated_at"),
  };
}
function rowToEnforcementBinding(row: Row): EnforcementBindingRecord {
  return {
    job_id: str(row, "job_id"),
    lease_id: str(row, "lease_id"),
    epoch: num(row, "epoch"),
    policy_revision: str(row, "policy_revision"),
    enforcer_id: str(row, "enforcer_id"),
    enforcer_revision: str(row, "enforcer_revision"),
    netns_name: str(row, "netns_name"),
    veth_host: str(row, "veth_host"),
    veth_job: str(row, "veth_job"),
    job_addr_cidr: str(row, "job_addr_cidr"),
    job_gateway: str(row, "job_gateway"),
    status: str(row, "status") as EnforcementBindingStatus,
    last_reason: strOrNull(row, "last_reason"),
    created_at: str(row, "created_at"),
    updated_at: str(row, "updated_at"),
  };
}

// -- RT003 runtime revisions -------------------------------------------------
// Row mappers and READY-identity guards for the runtime_build_* /
// runtime_revisions / runtime_consumer_references tables.

function asString(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new RuntimeRevisionStoreError("invalid", `column ${key} is not text`);
  return value;
}

function asNullableString(row: Row, key: string): string | null {
  const value = row[key];
  if (value == null) return null;
  if (typeof value !== "string") throw new RuntimeRevisionStoreError("invalid", `column ${key} is not text`);
  return value;
}

function parseJson(value: unknown, label: string): unknown {
  if (typeof value !== "string") throw new RuntimeRevisionStoreError("invalid", `${label} is not JSON text`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new RuntimeRevisionStoreError("invalid", `${label} is invalid JSON`);
  }
}

function rowToOperation(row: Row): RuntimeBuildOperationRecord {
  const backend = row["backend_result_json"];
  return {
    operation_id: asString(row, "operation_id"),
    tenant: asString(row, "tenant"),
    request_key: asString(row, "request_key"),
    input_hash: asString(row, "input_hash"),
    operation_token: asString(row, "operation_token"),
    state: asString(row, "state") as RuntimeBuildOperationState,
    source_id: asString(row, "source_id"),
    request: BuildRequestSchema.parse(parseJson(row["request_json"], "request_json")),
    backend_result: backend == null ? null : parseJson(backend, "backend_result_json"),
    error: asNullableString(row, "error"),
    private_evidence_ref: asNullableString(row, "private_evidence_ref"),
    created_at: asString(row, "created_at"),
    updated_at: asString(row, "updated_at"),
  };
}

function rowToRevision(row: Row): RuntimeRevisionRecord {
  return RuntimeRevisionRecordSchema.parse(parseJson(row["record_json"], "record_json"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSuccessfulBackendResult(value: unknown): value is Record<string, unknown> & {
  kind: "SUCCEEDED_PUBLISHED";
  repository: string;
  manifest_digest: string;
  manifest_media_type: string;
  platform: string;
  input_fingerprint: string;
} {
  return (
    isRecord(value) &&
    value["kind"] === "SUCCEEDED_PUBLISHED" &&
    typeof value["repository"] === "string" &&
    typeof value["manifest_digest"] === "string" &&
    typeof value["manifest_media_type"] === "string" &&
    typeof value["platform"] === "string" &&
    typeof value["input_fingerprint"] === "string"
  );
}

function assertReadyIdentityMatchesOperation(
  operation: RuntimeBuildOperationRecord,
  revision: RuntimeRevisionRecord,
): void {
  if (revision.state !== "READY" || !isPublicationReady(revision)) {
    throw new RuntimeRevisionStoreError("invalid", "READY commit requires complete independently-verified READY revision");
  }
  if (
    revision.tenant !== operation.tenant ||
    revision.build_token !== operation.operation_token ||
    revision.input_fingerprint !== operation.input_hash
  ) {
    throw new RuntimeRevisionStoreError("conflict", "READY revision currentness does not match operation token/input/tenant");
  }
  if (
    revision.source_kind !== "dockerfile" ||
    revision.source_id !== operation.source_id ||
    revision.build_id !== operation.operation_id ||
    revision.prebuilt_index != null
  ) {
    throw new RuntimeRevisionStoreError("invalid", "dockerfile READY revision source identity does not match build operation");
  }
  const backend = operation.backend_result;
  if (!isSuccessfulBackendResult(backend)) {
    throw new RuntimeRevisionStoreError("invalid", "READY commit requires a successful persisted backend result");
  }
  if (
    revision.repository !== backend.repository ||
    revision.manifest_digest !== backend.manifest_digest ||
    revision.manifest_media_type !== backend.manifest_media_type ||
    revision.platform !== backend.platform ||
    operation.input_hash !== backend.input_fingerprint
  ) {
    throw new RuntimeRevisionStoreError("conflict", "READY revision identity differs from persisted backend publication facts");
  }
}

function sameReadyIdentity(current: RuntimeRevisionRecord, next: RuntimeRevisionRecord): boolean {
  return (
    isReadyMutationAllowed(current, next) &&
    current.source_kind === next.source_kind &&
    current.source_id === next.source_id &&
    current.build_id === next.build_id &&
    current.prebuilt_index === next.prebuilt_index
  );
}

// ---------------------------------------------------------------------------
// Single-active admission (D003)
// ---------------------------------------------------------------------------

/**
 * Startup classification for the file-backed single-active admission failure.
 * `single-active / database busy` means another process most likely owns the
 * exclusive lock; it is distinct from path/permission/corruption errors, which
 * surface as the original `node:sqlite` errors (errcode 14/26/8 etc.).
 */
export class SqliteSingleActiveError extends Error {
  readonly sqliteErrcode: number;
  readonly dbPath: string;
  constructor(dbPath: string, sqliteErrcode: number, message: string) {
    super(message);
    this.name = "SqliteSingleActiveError";
    this.dbPath = dbPath;
    this.sqliteErrcode = sqliteErrcode;
  }
}

/** Bounded startup wait for the exclusive lock before failing closed (ms). */
const SINGLE_ACTIVE_BUSY_TIMEOUT_MS = 2_000;

/**
 * File-backed single-active admission (v0.3 topology: one active Control Plane
 * per local database — explicitly NOT HA/multi-active).
 *
 * Evidence from the #67 disposable host probe (non-binding, verified by tests):
 * `PRAGMA main.locking_mode=EXCLUSIVE` alone acquires no lock and a plain read
 * only holds SHARED, so admission must FORCE a real exclusive transaction on
 * this same long-lived handle. An empty `BEGIN EXCLUSIVE; COMMIT` can falsely
 * succeed on a read-only database, so the forcing transaction also proves real
 * main-DB write capability with a uniquely named probe table that is rolled
 * back — no permanent schema pollution. In EXCLUSIVE locking mode the acquired
 * lock is retained for the connection lifetime (released by `close()`), so
 * admission here covers the whole store lifetime, before `SCHEMA_SQL`.
 */
function acquireSingleActiveLock(db: DatabaseSync, path: string): void {
  db.exec(`PRAGMA busy_timeout = ${SINGLE_ACTIVE_BUSY_TIMEOUT_MS};`);
  db.exec("PRAGMA main.locking_mode = EXCLUSIVE;");
  // Self-check must be schema-qualified: an unqualified readback misreports
  // `normal` after a qualified set.
  const mode = db.prepare("PRAGMA main.locking_mode").get() as { locking_mode?: unknown };
  if (String(mode?.locking_mode).toLowerCase() !== "exclusive")
    throw new Error(`single-active admission failed: could not select exclusive locking mode for ${path}`);
  const probe = `ecf_d003_single_active_probe_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  try {
    db.exec("BEGIN EXCLUSIVE;");
    try {
      // Real main-schema write (NOT temp): proves this database is writable,
      // catching read-only files an empty forcing transaction would miss.
      db.exec(`CREATE TABLE main."${probe}" (probe INTEGER);`);
    } finally {
      // Reversible: DDL is transactional in SQLite, so rollback leaves no
      // permanent D003 table or migration. The exclusive lock acquired by the
      // transaction is retained for the connection lifetime in EXCLUSIVE mode.
      db.exec("ROLLBACK;");
    }
  } catch (err) {
    const errcode = Number((err as { errcode?: unknown }).errcode ?? -1);
    if (errcode === 5 || errcode === 6)
      throw new SqliteSingleActiveError(
        path,
        errcode,
        `single-active / database busy (SQLite errcode ${errcode}): ${path} is already owned by another active control plane process; refusing to start a second instance. Stop the other instance or use a different database path.`,
      );
    throw err;
  }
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

// -- T-002 reuse catalog ------------------------------------------------------
// Strict row mappers for reuse_catalog / reuse_catalog_publications: corrupt
// durable catalog rows throw ReuseCatalogStoreError (fail closed) instead of
// returning a plausible-but-wrong record. Catalog corruption degrades to a
// miss at the service boundary — never to a fabricated serve-able record.

function reuseString(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new ReuseCatalogStoreError("validation", `column ${key} is not text`);
  return value;
}

function reuseNullableString(row: Row, key: string): string | null {
  const value = row[key];
  if (value == null) return null;
  if (typeof value !== "string") throw new ReuseCatalogStoreError("validation", `column ${key} is not text`);
  return value;
}

function reuseNumber(row: Row, key: string): number {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new ReuseCatalogStoreError("validation", `column ${key} is not numeric`);
}

function reuseNullableNumber(row: Row, key: string): number | null {
  const value = row[key];
  if (value == null) return null;
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  throw new ReuseCatalogStoreError("validation", `column ${key} is not numeric`);
}

function reuseJson(row: Row, key: string): unknown {
  const value = row[key];
  if (typeof value !== "string") throw new ReuseCatalogStoreError("validation", `column ${key} is not JSON text`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new ReuseCatalogStoreError("validation", `column ${key} is invalid JSON`);
  }
}

function reuseNullableJson(row: Row, key: string): unknown | null {
  const value = row[key];
  if (value == null) return null;
  return reuseJson(row, key);
}

function rowToReuseCatalog(row: Row): ReuseCatalogRecord {
  const state = reuseString(row, "state");
  if (!(REUSE_CATALOG_STATES as readonly string[]).includes(state)) {
    throw new ReuseCatalogStoreError("validation", `unknown reuse catalog state ${state}`);
  }
  return {
    fingerprint: reuseString(row, "fingerprint"),
    canonical_json: reuseString(row, "canonical_json"),
    ecosystem: reuseString(row, "ecosystem"),
    object_kind: reuseString(row, "object_kind"),
    sharing_scope: reuseString(row, "sharing_scope") as ReuseCatalogRecord["sharing_scope"],
    tenant_id: reuseNullableString(row, "tenant_id"),
    authority_id: reuseString(row, "authority_id"),
    size_bytes: reuseNullableNumber(row, "size_bytes"),
    state: state as ReuseCatalogState,
    verified: reuseNumber(row, "verified") !== 0,
    verification: reuseNullableJson(row, "verification_json"),
    admission: reuseNullableJson(row, "admission_json"),
    body_ref: reuseNullableString(row, "body_ref"),
    publication_epoch: reuseNumber(row, "publication_epoch"),
    staging_token: reuseNullableString(row, "staging_token"),
    rejection_code: reuseNullableString(row, "rejection_code"),
    reason: reuseNullableString(row, "reason"),
    evicted_bytes: reuseNullableNumber(row, "evicted_bytes"),
    eviction_reason: reuseNullableString(row, "eviction_reason") as ReuseCatalogRecord["eviction_reason"],
    created_at: reuseString(row, "created_at"),
    updated_at: reuseString(row, "updated_at"),
    available_at: reuseNullableString(row, "available_at"),
  };
}

function rowToReuseCatalogPublication(row: Row): ReuseCatalogPublicationRecord {
  return {
    fingerprint: reuseString(row, "fingerprint"),
    publication_epoch: reuseNumber(row, "publication_epoch"),
    staging_token: reuseString(row, "staging_token"),
    outcome: reuseString(row, "outcome") as ReuseCatalogPublicationOutcome,
    created_at: reuseString(row, "created_at"),
    updated_at: reuseString(row, "updated_at"),
  };
}

// -- Store schema compatibility (single PRAGMA user_version authority) --------
// WIR001 (Q1 Option A): the compatibility gate is now driven by the ordered
// registry in store/migrations.ts. One gate in the existing startup path:
// refuse databases persisted by a NEWER binary, migrate supported
// older/unversioned databases additively inside one transaction, and never
// lower user_version or drop unknown state. The post-helper
// `this.db.exec(SCHEMA_SQL)` stays idempotent.

/**
 * Single schema-version authority — the migration-registry head
 * (store/migrations.ts). The ENV002-era name is kept as the compatibility
 * alias; semantics unchanged (one PRAGMA user_version authority).
 */
export const ENV002_SCHEMA_VERSION = STORE_SCHEMA_VERSION_HEAD;

export class IncompatibleStoreSchemaError extends Error {
  readonly persistedVersion: number;
  readonly supportedVersion: number;
  constructor(persistedVersion: number, supportedVersion: number) {
    super(`control-plane schema ${persistedVersion} is newer than supported ${supportedVersion}`);
    this.name = "IncompatibleStoreSchemaError";
    this.persistedVersion = persistedVersion;
    this.supportedVersion = supportedVersion;
  }
}

function prepareCompatibleSchema(db: DatabaseSync): void {
  // Exactly-once / monotonic registry self-check runs at startup
  // (WIR001-DC-MN-MIG-1): a corrupt registry is a typed startup error,
  // never a silent reorder.
  assertStoreMigrationRegistry();
  const row = db.prepare("PRAGMA user_version").get() as Record<string, unknown> | undefined;
  const persisted = Number(row?.["user_version"] ?? 0);
  if (!Number.isInteger(persisted) || persisted < 0) throw new IncompatibleStoreSchemaError(persisted, STORE_SCHEMA_VERSION_HEAD);
  if (persisted > STORE_SCHEMA_VERSION_HEAD) throw new IncompatibleStoreSchemaError(persisted, STORE_SCHEMA_VERSION_HEAD);
  if (persisted === STORE_SCHEMA_VERSION_HEAD) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const migration of STORE_MIGRATIONS) {
      if (migration.version <= persisted) continue;
      migration.up(db);
    }
    db.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION_HEAD}`);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original */ }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

// -- v0.6 K01 bounded product projections ----------------------------------
export type V06ProductKind =
  | "workspace_binding" | "network_profile" | "image_qualification"
  | "application_revision" | "service" | "exposure" | "effect_receipt";

export interface V06ProductRecord {
  effective_tenant: string;
  record_kind: V06ProductKind;
  record_id: string;
  revision: number;
  state: string;
  payload: unknown;
  create_request_key: string;
  create_input_hash: string;
  created_at: string;
  updated_at: string;
}

const V06_KINDS: readonly string[] = [
  "workspace_binding", "network_profile", "image_qualification",
  "application_revision", "service", "exposure", "effect_receipt",
];
function v06RecordKey(value: string, name: string): string {
  if (typeof value !== "string" || value.trim() !== value ||
      value.length < 1 || value.length > 256) {
    throw new EcfError("validation", `invalid v0.6 ${name}`);
  }
  return value;
}
/** v0.6 K01 never persists raw auth material. Actual secret resolution stays
 * behind the CP secret owner; this is a defense-in-depth storage boundary, not
 * a credential vault or a replacement for domain-specific DTO validation. */
function assertV06OpaqueSecrets(value: unknown): void {
  const stack: unknown[] = [value];
  const visited = new WeakSet<object>();
  let count = 0;
  while (stack.length > 0) {
    if (++count > 4096) throw new EcfError("validation", "v0.6 record payload too complex");
    const current = stack.pop();
    if (typeof current === "string") {
      if (/\b(?:Bearer|Basic)\s+\S+|\b(?:AKID|LTAI)[A-Za-z0-9]{8,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/i.test(current)) {
        throw new EcfError("validation", "v0.6 record includes inline credential material");
      }
      continue;
    }
    if (current == null || typeof current !== "object") continue;
    if (visited.has(current)) throw new EcfError("validation", "v0.6 record payload cannot contain shared/cyclic object state");
    visited.add(current);
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const [key, part] of Object.entries(current)) {
      if (/(?:secret|password|passwd|credential|api.?key|access.?key|private.?key|auth.?token|bearer)/i.test(key) &&
          !/(?:_ref|Ref|_id|Id)$/.test(key)) {
        throw new EcfError("validation", "v0.6 record requires an opaque secret reference");
      }
      stack.push(part);
    }
  }
}

function v06RecordFromRow(row: Row): V06ProductRecord {
  return {
    effective_tenant: String(row["effective_tenant"]),
    record_kind: String(row["record_kind"]) as V06ProductKind,
    record_id: String(row["record_id"]),
    revision: Number(row["revision"]),
    state: String(row["state"]),
    payload: JSON.parse(String(row["payload_json"])) as unknown,
    create_request_key: String(row["create_request_key"]),
    create_input_hash: String(row["create_input_hash"]),
    created_at: String(row["created_at"]),
    updated_at: String(row["updated_at"]),
  };
}

export class SqliteStore implements Store {
  private readonly db: DatabaseSync;
  constructor(path: string = ":memory:") {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA foreign_keys = ON;");
      // v0.3 single-active boundary: file-backed stores must acquire the
      // process-lifetime exclusive lock before any schema/readiness work.
      // `:memory:` has no cross-process meaning and is not affected.
      if (path !== ":memory:") acquireSingleActiveLock(this.db, path);
      prepareCompatibleSchema(this.db);
      this.db.exec(SCHEMA_SQL);
    } catch (err) {
      // Fail closed without leaking the DB handle (D002 makes construction-time
      // schema/state reads part of startup; a leaked handle would also keep the
      // exclusive file lock held on Windows).
      this.db.close();
      throw err;
    }
  }
  close(): void {
    this.db.close();
  }
  private run(sql: string, ...params: Bind[]): number {
    return Number(this.db.prepare(sql).run(...params).changes);
  }
  private get(sql: string, ...params: Bind[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  private all(sql: string, ...params: Bind[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  // -- v0.6 K01: bounded product projections (not a second lifecycle owner) --
  getV06ProductRecord(input: {
    effective_tenant: string; record_kind: V06ProductKind; record_id: string;
  }): V06ProductRecord | undefined {
    v06RecordKey(input.effective_tenant, "tenant");
    v06RecordKey(input.record_id, "record id");
    if (!V06_KINDS.includes(input.record_kind)) throw new EcfError("validation", "unsupported v0.6 record kind");
    const row = this.get(
      "SELECT * FROM v06_product_records WHERE effective_tenant=? AND record_kind=? AND record_id=?",
      input.effective_tenant, input.record_kind, input.record_id,
    );
    return row == null ? undefined : v06RecordFromRow(row);
  }

  /** Idempotent insert. A replay with different key/body is a conflict, not a write. */
  createV06ProductRecord(input: Omit<V06ProductRecord, "revision" | "create_input_hash">): V06ProductRecord {
    v06RecordKey(input.create_request_key, "request key");
    v06RecordKey(input.state, "state");
    v06RecordKey(input.created_at, "created time");
    v06RecordKey(input.updated_at, "updated time");
    const selector = {
      effective_tenant: input.effective_tenant,
      record_kind: input.record_kind,
      record_id: input.record_id,
    };
    // Calls the same scoped selector as reads: no global/foreign tenant scan.
    this.getV06ProductRecord(selector);
    assertV06OpaqueSecrets(input.payload);
    const payloadJson = stableStringify(input.payload);
    const createInputHash = sha256Hex(stableStringify({
      kind: input.record_kind, record_id: input.record_id,
      state: input.state, payload: input.payload,
    }));
    const changed = this.run(
      `INSERT INTO v06_product_records
        (effective_tenant,record_kind,record_id,revision,state,payload_json,
         create_request_key,create_input_hash,created_at,updated_at)
       VALUES (?,?,?,1,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      input.effective_tenant, input.record_kind, input.record_id, input.state,
      payloadJson, input.create_request_key, createInputHash, input.created_at, input.updated_at,
    );
    const actual = this.getV06ProductRecord(selector);
    if (actual == null) throw new EcfError("conflict", "v0.6 request key already belongs to another record");
    if (changed === 0 && (actual.create_request_key !== input.create_request_key ||
        actual.create_input_hash !== createInputHash)) {
      throw new EcfError("conflict", "v0.6 record idempotency conflict");
    }
    return actual;
  }

  /** Optimistic one-writer CAS. The domain owner checks Lease/epoch/policy
   * BEFORE invoking this projection mutation and records ambiguous effects
   * separately; a SQLite change never proves an external side effect. */
  compareAndSwapV06ProductRecord(input: {
    effective_tenant: string; record_kind: V06ProductKind; record_id: string;
    expected_revision: number; next_state: string; next_payload: unknown; updated_at: string;
  }): V06ProductRecord {
    const selector = {
      effective_tenant: input.effective_tenant,
      record_kind: input.record_kind,
      record_id: input.record_id,
    };
    this.getV06ProductRecord(selector);
    if (!Number.isSafeInteger(input.expected_revision) || input.expected_revision < 1) {
      throw new EcfError("validation", "invalid expected v0.6 revision");
    }
    v06RecordKey(input.next_state, "state");
    v06RecordKey(input.updated_at, "updated time");
    assertV06OpaqueSecrets(input.next_payload);
    const changed = this.run(
      `UPDATE v06_product_records SET revision=revision+1,state=?,payload_json=?,updated_at=?
       WHERE effective_tenant=? AND record_kind=? AND record_id=? AND revision=?`,
      input.next_state, stableStringify(input.next_payload), input.updated_at,
      input.effective_tenant, input.record_kind, input.record_id, input.expected_revision,
    );
    if (changed !== 1) throw new EcfError("conflict", "v0.6 record revision conflict");
    const updated = this.getV06ProductRecord(selector);
    if (updated == null) throw new EcfError("internal", "v0.6 record disappeared after CAS");
    return updated;
  }

  // -- SSH S1: durable, one-target Gateway access grants (no private keys) --
  getV06SshAccessGrant(grantId: string): V06SshAccessGrant | undefined {
    v06RecordKey(grantId, "SSH grant id");
    const row = this.get(
      "SELECT * FROM v06_ssh_access_grants WHERE grant_id=?", grantId,
    );
    if (row == null) return undefined;
    try {
      const grant = V06SshAccessGrantSchema.parse(JSON.parse(String(row["payload_json"])));
      if (grant.grant_id !== grantId ||
          grant.effective_tenant !== row["effective_tenant"] ||
          grant.deployment_id !== row["deployment_id"] ||
          grant.gateway_id !== row["gateway_id"] ||
          grant.client_gateway_key_fingerprint !== row["client_gateway_key_fingerprint"] ||
          grant.state !== row["state"] || grant.revision !== row["revision"]) {
        throw new Error("SSH grant projection metadata does not match");
      }
      return grant;
    } catch { throw new EcfError("internal", "durable SSH grant is invalid"); }
  }

  /** The SSH daemon may look up only its exact authenticated Gateway key. */
  getActiveV06SshAccessGrantByGatewayKey(input: {
    gateway_id: string; client_gateway_key_fingerprint: string;
  }): V06SshAccessGrant | undefined {
    v06RecordKey(input.gateway_id, "SSH Gateway id");
    v06RecordKey(input.client_gateway_key_fingerprint, "SSH key fingerprint");
    const row = this.get(
      "SELECT grant_id FROM v06_ssh_access_grants WHERE gateway_id=? AND client_gateway_key_fingerprint=? AND state='ACTIVE'",
      input.gateway_id, input.client_gateway_key_fingerprint,
    );
    return row == null ? undefined : this.getV06SshAccessGrant(String(row["grant_id"]));
  }

  /** Exact replay is idempotent; another active grant for same Gateway key conflicts. */
  createV06SshAccessGrant(raw: V06SshAccessGrant): V06SshAccessGrant {
    const grant = V06SshAccessGrantSchema.parse(raw);
    if (grant.state !== "ACTIVE" || grant.revision !== 1) {
      throw new EcfError("validation", "SSH grant creation must be ACTIVE revision 1");
    }
    const payload = stableStringify(grant);
    this.run(
      "INSERT INTO v06_ssh_access_grants (grant_id,effective_tenant,deployment_id,gateway_id,client_gateway_key_fingerprint,state,revision,payload_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
      grant.grant_id, grant.effective_tenant, grant.deployment_id,
      grant.gateway_id, grant.client_gateway_key_fingerprint, grant.state,
      grant.revision, payload, grant.issued_at, grant.issued_at,
    );
    const existing = this.getV06SshAccessGrant(grant.grant_id);
    if (existing == null || stableStringify(existing) !== payload) {
      throw new EcfError("conflict", "SSH grant id/key already in use");
    }
    return existing;
  }

  /** Monotonic terminal CAS; old/parallel mutation can never reopen a grant. */
  transitionV06SshAccessGrant(input: {
    grant_id: string; expected_revision: number;
    terminal_state: "REVOKED" | "EXPIRED"; updated_at: string;
  }): V06SshAccessGrant {
    if (!Number.isSafeInteger(input.expected_revision) || input.expected_revision < 1 ||
        !Number.isFinite(Date.parse(input.updated_at))) {
      throw new EcfError("validation", "invalid SSH grant CAS metadata");
    }
    const current = this.getV06SshAccessGrant(input.grant_id);
    if (current == null || current.state !== "ACTIVE" ||
        current.revision !== input.expected_revision) {
      throw new EcfError("conflict", "SSH grant is not current/ACTIVE");
    }
    const next = V06SshAccessGrantSchema.parse({
      ...current, state: input.terminal_state, revision: current.revision + 1,
    });
    const changed = this.run(
      "UPDATE v06_ssh_access_grants SET state=?,revision=?,payload_json=?,updated_at=? WHERE grant_id=? AND state='ACTIVE' AND revision=?",
      next.state, next.revision, stableStringify(next), input.updated_at,
      input.grant_id, input.expected_revision,
    );
    if (changed !== 1) throw new EcfError("conflict", "SSH grant CAS failed");
    return next;
  }

  // -- jobs -----------------------------------------------------------------

  insertJob(job: JobRecord): void {
    this.run(
      `INSERT INTO jobs (id, tenant, idempotency_key, state, attempt, lease_id, placement_id, cancel_requested, spec_json, result_json, created_at, updated_at, queued_at, started_at, finished_at, last_error, not_before) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      job.job_id,
      job.spec.job.tenant,
      job.spec.job.idempotency_key,
      job.state,
      job.attempt,
      job.lease_id ?? null,
      job.placement_id ?? null,
      b(job.cancel_requested),
      JSON.stringify(job.spec),
      job.result == null ? null : JSON.stringify(job.result),
      job.created_at,
      job.updated_at,
      job.queued_at ?? null,
      job.started_at ?? null,
      job.finished_at ?? null,
      job.last_error ?? null,
      job.not_before ?? null,
    );
  }
  getJob(jobId: string): JobRecord | undefined {
    const row = this.get(`SELECT * FROM jobs WHERE id = ?`, jobId);
    return row ? rowToJob(row) : undefined;
  }
  getJobByIdempotencyKey(tenant: string, idempotencyKey: string): JobRecord | undefined {
    const row = this.get(`SELECT * FROM jobs WHERE tenant = ? AND idempotency_key = ?`, tenant, idempotencyKey);
    return row ? rowToJob(row) : undefined;
  }
  listJobs(filter: JobFilter = {}): JobRecord[] {
    const where: string[] = [];
    const params: Bind[] = [];
    if (filter.state !== undefined) {
      const states = Array.isArray(filter.state) ? filter.state : [filter.state];
      where.push(`state IN (${states.map(() => "?").join(",")})`);
      params.push(...states);
    }
    if (filter.tenant !== undefined) {
      where.push(`tenant = ?`);
      params.push(filter.tenant);
    }
    return this.all(
      `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, id ASC`,
      ...params,
    ).map(rowToJob);
  }
  listJobsByLease(leaseId: string): JobRecord[] {
    return this.all(`SELECT * FROM jobs WHERE lease_id = ? ORDER BY created_at ASC, id ASC`, leaseId).map(rowToJob);
  }
  updateJob(jobId: string, patch: Partial<JobRecord>, updatedAt?: Timestamp): JobRecord | undefined {
    const sets: string[] = [];
    const params: Bind[] = [];
    const setStr = (col: string, v: string | null | undefined) => {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        params.push(v);
      }
    };
    const setNum = (col: string, v: number | null | undefined) => {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        params.push(v);
      }
    };
    if (patch.state !== undefined) setStr("state", patch.state);
    if (patch.attempt !== undefined) setNum("attempt", patch.attempt);
    if (patch.lease_id !== undefined) setStr("lease_id", patch.lease_id);
    if (patch.placement_id !== undefined) setStr("placement_id", patch.placement_id);
    if (patch.cancel_requested !== undefined) setNum("cancel_requested", patch.cancel_requested ? 1 : 0);
    if (patch.spec !== undefined) setStr("spec_json", JSON.stringify(patch.spec));
    if (patch.result !== undefined) setStr("result_json", patch.result == null ? null : JSON.stringify(patch.result));
    if (patch.queued_at !== undefined) setStr("queued_at", patch.queued_at);
    if (patch.started_at !== undefined) setStr("started_at", patch.started_at);
    if (patch.finished_at !== undefined) setStr("finished_at", patch.finished_at);
    if (patch.last_error !== undefined) setStr("last_error", patch.last_error);
    if (patch.not_before !== undefined) setStr("not_before", patch.not_before);
    setStr("updated_at", updatedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    params.push(jobId);
    const changes = this.run(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`, ...params);
    return changes > 0 ? this.getJob(jobId) : undefined;
  }

  // -- leases ---------------------------------------------------------------

  insertLease(lease: LeaseRecord): void {
    this.run(
      `INSERT INTO leases (lease_id, tenant, epoch, provider, account, resource_class, resource_id, region, zone, isolation, enforcement, billing, state, expires_at, idle_until, interruptible, idempotency_key, ttl_seconds, node_image_json, offer_json, created_at, updated_at, last_error, deployment, purpose) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      lease.lease_id,
      lease.tenant,
      lease.epoch,
      lease.provider,
      lease.account,
      lease.resource_class,
      lease.resource_id ?? null,
      lease.region ?? null,
      lease.zone ?? null,
      lease.isolation,
      lease.enforcement,
      lease.billing,
      lease.state,
      lease.expires_at,
      lease.idle_until ?? null,
      b(lease.interruptible),
      lease.idempotency_key,
      lease.ttl_seconds,
      lease.node_image == null ? null : JSON.stringify(lease.node_image),
      lease.offer == null ? null : JSON.stringify(lease.offer),
      lease.created_at,
      lease.updated_at,
      lease.last_error ?? null,
      lease.deployment,
      lease.purpose,
    );
  }
  getLease(leaseId: string): LeaseRecord | undefined {
    const row = this.get(`SELECT * FROM leases WHERE lease_id = ?`, leaseId);
    return row ? rowToLease(row) : undefined;
  }
  listLeases(filter: LeaseFilter = {}): LeaseRecord[] {
    const where: string[] = [];
    const params: Bind[] = [];
    const states = filter.states ?? (filter.state ? [filter.state] : undefined);
    if (states !== undefined) {
      where.push(`state IN (${states.map(() => "?").join(",")})`);
      params.push(...states);
    }
    if (filter.tenant !== undefined) {
      where.push(`tenant = ?`);
      params.push(filter.tenant);
    }
    if (filter.purpose !== undefined) {
      where.push(`purpose = ?`);
      params.push(filter.purpose);
    }
    return this.all(
      `SELECT * FROM leases ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, lease_id ASC`,
      ...params,
    ).map(rowToLease);
  }
  findLiveLeaseByIdempotencyKey(idempotencyKey: string, purpose: string): LeaseRecord | undefined {
    const row = this.get(
      `SELECT * FROM leases WHERE idempotency_key = ? AND purpose = ? AND state IN ('Requested','Acquiring','Bound','Active') ORDER BY created_at ASC, lease_id ASC LIMIT 1`,
      idempotencyKey,
      purpose,
    );
    return row ? rowToLease(row) : undefined;
  }
  updateLease(leaseId: string, patch: Partial<LeaseRecord>, updatedAt?: Timestamp): LeaseRecord | undefined {
    const sets: string[] = [];
    const params: Bind[] = [];
    const setStr = (col: string, v: string | null | undefined) => {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        params.push(v);
      }
    };
    const setNum = (col: string, v: number | null | undefined) => {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        params.push(v);
      }
    };
    if (patch.epoch !== undefined) setNum("epoch", patch.epoch);
    if (patch.provider !== undefined) setStr("provider", patch.provider);
    if (patch.account !== undefined) setStr("account", patch.account);
    if (patch.resource_class !== undefined) setStr("resource_class", patch.resource_class);
    if (patch.resource_id !== undefined) setStr("resource_id", patch.resource_id);
    if (patch.region !== undefined) setStr("region", patch.region);
    if (patch.zone !== undefined) setStr("zone", patch.zone);
    if (patch.isolation !== undefined) setStr("isolation", patch.isolation);
    if (patch.enforcement !== undefined) setStr("enforcement", patch.enforcement);
    if (patch.billing !== undefined) setStr("billing", patch.billing);
    if (patch.state !== undefined) setStr("state", patch.state);
    if (patch.expires_at !== undefined) setStr("expires_at", patch.expires_at);
    if (patch.idle_until !== undefined) setStr("idle_until", patch.idle_until);
    if (patch.interruptible !== undefined) setNum("interruptible", patch.interruptible ? 1 : 0);
    if (patch.idempotency_key !== undefined) setStr("idempotency_key", patch.idempotency_key);
    if (patch.ttl_seconds !== undefined) setNum("ttl_seconds", patch.ttl_seconds);
    if (patch.node_image !== undefined)
      setStr("node_image_json", patch.node_image == null ? null : JSON.stringify(patch.node_image));
    if (patch.offer !== undefined) setStr("offer_json", patch.offer == null ? null : JSON.stringify(patch.offer));
    if (patch.last_error !== undefined) setStr("last_error", patch.last_error);
    if (patch.deployment !== undefined) setStr("deployment", patch.deployment);
    if (patch.purpose !== undefined) setStr("purpose", patch.purpose);
    setStr("updated_at", updatedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    params.push(leaseId);
    const changes = this.run(`UPDATE leases SET ${sets.join(", ")} WHERE lease_id = ?`, ...params);
    return changes > 0 ? this.getLease(leaseId) : undefined;
  }

  // -- logs -----------------------------------------------------------------
  // -- ALLOC001 allocations ---------------------------------------------------
  claimAllocationIntent(record: AllocationRecord): AllocationRecord {
    this.run(
      `INSERT OR IGNORE INTO allocations (allocation_id, consumer_kind, consumer_id, generation, owner_id, acquire_effect_key, input_hash, resource_kind, node_id, cpu, memory_gib, lease_id, lease_epoch, state, release_effect_key, release_outcome, last_error, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      record.allocation_id,
      record.consumer_kind,
      record.consumer_id,
      record.generation,
      record.owner_id,
      record.acquire_effect_key,
      record.input_hash,
      record.resource_kind,
      record.node_id,
      record.cpu,
      record.memory_gib,
      record.lease_id,
      record.lease_epoch,
      record.state,
      record.release_effect_key,
      record.release_outcome,
      record.last_error,
      record.created_at,
      record.updated_at,
    );
    const byEffect = this.findAllocationByAcquireEffect(
      record.consumer_kind,
      record.consumer_id,
      record.generation,
      record.acquire_effect_key,
    );
    if (byEffect) {
      if (byEffect.input_hash !== record.input_hash || byEffect.owner_id !== record.owner_id)
        throw new EcfError(
          "conflict",
          `allocation effect ${record.acquire_effect_key} already exists with different immutable input`,
        );
      return byEffect;
    }
    const live = this.findLiveAllocation(record.consumer_kind, record.consumer_id, record.generation);
    if (live)
      throw new EcfError(
        "conflict",
        `live allocation ${live.allocation_id} already owns ${record.consumer_id} generation ${record.generation}`,
      );
    throw new EcfError(
      "internal",
      `allocation intent insert failed without a discoverable conflicting row: ${record.allocation_id}`,
    );
  }
  getAllocation(allocationId: string): AllocationRecord | undefined {
    const row = this.get(`SELECT * FROM allocations WHERE allocation_id = ?`, allocationId);
    return row ? rowToAllocation(row) : undefined;
  }
  findLiveAllocation(
    consumerKind: "environment",
    consumerId: string,
    generation: number,
  ): AllocationRecord | undefined {
    const row = this.get(
      `SELECT * FROM allocations WHERE consumer_kind = ? AND consumer_id = ? AND generation = ? AND state IN ('intent','live','releasing','ambiguous') ORDER BY created_at ASC, allocation_id ASC LIMIT 1`,
      consumerKind,
      consumerId,
      generation,
    );
    return row ? rowToAllocation(row) : undefined;
  }
  findAllocationByAcquireEffect(
    consumerKind: "environment",
    consumerId: string,
    generation: number,
    acquireEffectKey: string,
  ): AllocationRecord | undefined {
    const row = this.get(
      `SELECT * FROM allocations WHERE consumer_kind = ? AND consumer_id = ? AND generation = ? AND acquire_effect_key = ? LIMIT 1`,
      consumerKind,
      consumerId,
      generation,
      acquireEffectKey,
    );
    return row ? rowToAllocation(row) : undefined;
  }
  updateAllocation(
    allocationId: string,
    patch: Partial<AllocationRecord>,
    updatedAt?: Timestamp,
  ): AllocationRecord | undefined {
    const sets: string[] = [];
    const params: Bind[] = [];
    const setStr = (col: string, v: string | null | undefined) => {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        params.push(v);
      }
    };
    const setNum = (col: string, v: number | null | undefined) => {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        params.push(v);
      }
    };
    if (patch.owner_id !== undefined) setStr("owner_id", patch.owner_id);
    if (patch.resource_kind !== undefined) setStr("resource_kind", patch.resource_kind);
    if (patch.node_id !== undefined) setStr("node_id", patch.node_id);
    if (patch.cpu !== undefined) setNum("cpu", patch.cpu);
    if (patch.memory_gib !== undefined) setNum("memory_gib", patch.memory_gib);
    if (patch.lease_id !== undefined) setStr("lease_id", patch.lease_id);
    if (patch.lease_epoch !== undefined) setNum("lease_epoch", patch.lease_epoch);
    if (patch.state !== undefined) setStr("state", patch.state);
    if (patch.release_effect_key !== undefined) setStr("release_effect_key", patch.release_effect_key);
    if (patch.release_outcome !== undefined) setStr("release_outcome", patch.release_outcome);
    if (patch.last_error !== undefined) setStr("last_error", patch.last_error);
    setStr("updated_at", updatedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    params.push(allocationId);
    const changes = this.run(`UPDATE allocations SET ${sets.join(", ")} WHERE allocation_id = ?`, ...params);
    return changes > 0 ? this.getAllocation(allocationId) : undefined;
  }
  listLiveAllocations(consumerKind?: "environment"): AllocationRecord[] {
    if (consumerKind)
      return this.all(
        `SELECT * FROM allocations WHERE consumer_kind = ? AND state IN ('intent','live','releasing','ambiguous') ORDER BY created_at ASC, allocation_id ASC`,
        consumerKind,
      ).map(rowToAllocation);
    return this.all(
      `SELECT * FROM allocations WHERE state IN ('intent','live','releasing','ambiguous') ORDER BY created_at ASC, allocation_id ASC`,
    ).map(rowToAllocation);
  }

  // -- artifacts --------------------------------------------------------------
  insertLog(entry: LogEntry): boolean {
    return (
      this.run(
        `INSERT OR IGNORE INTO jobs_logs (job_id, seq, stream, text, at) VALUES (?,?,?,?,?)`,
        entry.job_id,
        entry.seq,
        entry.stream,
        entry.text,
        entry.at,
      ) > 0
    );
  }
  listLogs(jobId: string, afterSeq?: number): LogEntry[] {
    return afterSeq === undefined
      ? this.all(`SELECT * FROM jobs_logs WHERE job_id = ? ORDER BY seq ASC`, jobId).map(rowToLog)
      : this.all(`SELECT * FROM jobs_logs WHERE job_id = ? AND seq > ? ORDER BY seq ASC`, jobId, afterSeq).map(
          rowToLog,
        );
  }
  insertArtifact(artifact: ArtifactRecord): boolean {
    return (
      this.run(
        `INSERT OR IGNORE INTO artifacts (id, job_id, kind, uri, size_bytes, sha256, content_type, created_at) VALUES (?,?,?,?,?,?,?,?)`,
        artifact.id,
        artifact.job_id,
        artifact.kind,
        artifact.uri,
        artifact.size_bytes,
        artifact.sha256,
        artifact.content_type,
        artifact.created_at,
      ) > 0
    );
  }
  listArtifacts(jobId: string): ArtifactRecord[] {
    return this.all(`SELECT * FROM artifacts WHERE job_id = ? ORDER BY created_at ASC, id ASC`, jobId).map(
      rowToArtifact,
    );
  }

  // -- evidence ---------------------------------------------------------------

  insertEvidence(decision: PlacementDecision): void {
    this.run(
      `INSERT OR REPLACE INTO evidence (decision_id, job_id, payload_json, acquire_result_json, lease_id, runtime_cache_hit, usage_json, cost_json, outcome_state, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      decision.decision_id,
      decision.job_id,
      JSON.stringify(decision),
      null,
      null,
      null,
      null,
      null,
      null,
      decision.at,
    );
  }
  updateEvidence(decisionId: string, patch: EvidencePatch): void {
    const sets: string[] = [];
    const params: Bind[] = [];
    if (patch.acquire_result !== undefined) {
      sets.push("acquire_result_json = ?");
      params.push(patch.acquire_result == null ? null : JSON.stringify(patch.acquire_result));
    }
    if (patch.lease_id !== undefined) {
      sets.push("lease_id = ?");
      params.push(patch.lease_id);
    }
    if (patch.runtime_cache_hit !== undefined) {
      sets.push("runtime_cache_hit = ?");
      params.push(patch.runtime_cache_hit == null ? null : patch.runtime_cache_hit ? 1 : 0);
    }
    if (patch.usage !== undefined) {
      sets.push("usage_json = ?");
      params.push(patch.usage == null ? null : JSON.stringify(patch.usage));
    }
    if (patch.cost !== undefined) {
      sets.push("cost_json = ?");
      params.push(patch.cost == null ? null : JSON.stringify(patch.cost));
    }
    if (patch.outcome_state !== undefined) {
      sets.push("outcome_state = ?");
      params.push(patch.outcome_state);
    }
    sets.push("updated_at = ?");
    params.push(patch.updated_at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    params.push(decisionId);
    this.run(`UPDATE evidence SET ${sets.join(", ")} WHERE decision_id = ?`, ...params);
  }
  getEvidence(decisionId: string): PlacementEvidence | undefined {
    const row = this.get(`SELECT * FROM evidence WHERE decision_id = ?`, decisionId);
    return row ? rowToEvidence(row) : undefined;
  }
  listEvidenceForJob(jobId: string): PlacementEvidence[] {
    return this.all(
      `SELECT * FROM evidence WHERE job_id = ? ORDER BY json_extract(payload_json, '$.at') ASC, decision_id ASC`,
      jobId,
    ).map(rowToEvidence);
  }

  // -- pool nodes ---------------------------------------------------------------

  upsertPoolNode(node: FixedPoolNode, at: Timestamp): void {
    this.run(
      `INSERT INTO pool_nodes (node_id, payload_json, updated_at) VALUES (?,?,?) ON CONFLICT(node_id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`,
      node.node_id,
      JSON.stringify(node),
      at,
    );
  }
  getPoolNode(nodeId: string): FixedPoolNode | undefined {
    const row = this.get(`SELECT payload_json FROM pool_nodes WHERE node_id = ?`, nodeId);
    return row ? json<FixedPoolNode>(row, "payload_json") : undefined;
  }
  listPoolNodes(): FixedPoolNode[] {
    return this.all(`SELECT payload_json FROM pool_nodes ORDER BY node_id ASC`).map((row) =>
      json<FixedPoolNode>(row, "payload_json"),
    );
  }
  allocatePoolCapacity(nodeId: string, cpu: number, memoryGib: number, at: Timestamp): boolean {
    // Atomic capacity check + increment (§8.1): the WHERE clause re-reads the
    // JSON ledger, so concurrent allocators can never oversubscribe the node.
    return (
      this.run(
        `UPDATE pool_nodes SET payload_json = json_set(payload_json, '$.cpu_allocated', CAST(json_extract(payload_json,'$.cpu_allocated') + ? AS INTEGER), '$.memory_gib_allocated', json_extract(payload_json,'$.memory_gib_allocated') + ?), updated_at = ? WHERE node_id = ? AND json_extract(payload_json,'$.status') = 'online' AND (json_extract(payload_json,'$.cpu_total') - json_extract(payload_json,'$.cpu_allocated')) >= ? AND (json_extract(payload_json,'$.memory_gib_total') - json_extract(payload_json,'$.memory_gib_allocated')) >= ?`,
        cpu,
        memoryGib,
        at,
        nodeId,
        cpu,
        memoryGib,
      ) > 0
    );
  }
  releasePoolCapacity(nodeId: string, cpu: number, memoryGib: number, at: Timestamp): boolean {
    return (
      this.run(
        `UPDATE pool_nodes SET payload_json = json_set(payload_json, '$.cpu_allocated', MAX(CAST(json_extract(payload_json,'$.cpu_allocated') - ? AS INTEGER), 0), '$.memory_gib_allocated', MAX(json_extract(payload_json,'$.memory_gib_allocated') - ?, 0)), updated_at = ? WHERE node_id = ?`,
        cpu,
        memoryGib,
        at,
        nodeId,
      ) > 0
    );
  }

  // -- agents -------------------------------------------------------------------

  upsertAgent(agent: AgentRecord): void {
    this.run(
      `INSERT INTO agents (agent_id, lease_id, epoch, token_hash, last_seen, state, idle_since) VALUES (?,?,?,?,?,?,?) ON CONFLICT(agent_id) DO UPDATE SET lease_id = excluded.lease_id, epoch = excluded.epoch, token_hash = COALESCE(excluded.token_hash, agents.token_hash), last_seen = excluded.last_seen, state = excluded.state, idle_since = excluded.idle_since`,
      agent.agent_id,
      agent.lease_id,
      agent.epoch,
      agent.token_hash,
      agent.last_seen,
      agent.state,
      agent.idle_since ?? null,
    );
  }
  getAgent(agentId: string): AgentRecord | undefined {
    const row = this.get(`SELECT * FROM agents WHERE agent_id = ?`, agentId);
    return row ? rowToAgent(row) : undefined;
  }
  listAgents(): AgentRecord[] {
    return this.all(`SELECT * FROM agents ORDER BY agent_id ASC`).map(rowToAgent);
  }
  findAgentByLease(leaseId: string): AgentRecord | undefined {
    const row = this.get(`SELECT * FROM agents WHERE lease_id = ? ORDER BY last_seen DESC LIMIT 1`, leaseId);
    return row ? rowToAgent(row) : undefined;
  }

  // -- network usage -----------------------------------------------------------

  upsertNetworkUsage(usage: NetworkUsageRecord): void {
    this.run(
      `INSERT INTO network_usage (job_id, lease_id, external_bytes, internal_bytes, estimated_cost, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(lease_id) DO UPDATE SET job_id = COALESCE(excluded.job_id, network_usage.job_id), external_bytes = excluded.external_bytes, internal_bytes = excluded.internal_bytes, estimated_cost = excluded.estimated_cost, updated_at = excluded.updated_at`,
      usage.job_id,
      usage.lease_id,
      usage.external_bytes,
      usage.internal_bytes,
      usage.estimated_cost,
      usage.updated_at,
    );
  }
  getNetworkUsageByLease(leaseId: string): NetworkUsageRecord | undefined {
    const row = this.get(`SELECT * FROM network_usage WHERE lease_id = ?`, leaseId);
    return row ? rowToNetworkUsage(row) : undefined;
  }
  getNetworkUsageByJob(jobId: string): NetworkUsageRecord | undefined {
    const row = this.get(`SELECT * FROM network_usage WHERE job_id = ? ORDER BY updated_at DESC LIMIT 1`, jobId);
    return row ? rowToNetworkUsage(row) : undefined;
  }

  // -- catalog -------------------------------------------------------------------

  insertCatalog(entry: CatalogRecord): void {
    this.run(
      `INSERT INTO catalog (id, fetched_at, payload_json) VALUES (?,?,?)`,
      entry.id,
      entry.fetched_at,
      JSON.stringify(entry.payload),
    );
  }
  getLatestCatalog(): CatalogRecord | undefined {
    const row = this.get(`SELECT * FROM catalog ORDER BY fetched_at DESC, rowid DESC LIMIT 1`);
    return row
      ? { id: str(row, "id"), fetched_at: str(row, "fetched_at"), payload: json<unknown>(row, "payload_json") }
      : undefined;
  }

  // -- assignments -----------------------------------------------------------------

  insertAssignment(assignment: AssignmentRecord): void {
    this.run(
      `INSERT OR IGNORE INTO assignments (lease_id, job_id, issued_at, delivered) VALUES (?,?,?,?)`,
      assignment.lease_id,
      assignment.job_id,
      assignment.issued_at,
      b(assignment.delivered),
    );
  }
  nextAssignment(leaseKey: string): AssignmentRecord | undefined {
    // Deliver undelivered assignments first; redeliver a delivered one only
    // while its job is still Acquiring (agent restarted before acking).
    const row = this.get(
      `SELECT a.lease_id, a.job_id, a.issued_at, a.delivered FROM assignments a JOIN jobs j ON j.id = a.job_id WHERE a.lease_id = ? AND (a.delivered = 0 OR j.state = 'Acquiring') AND j.state NOT IN ('Completed','Failed','Interrupted','Cancelled') AND j.cancel_requested = 0 ORDER BY a.delivered ASC, a.issued_at ASC LIMIT 1`,
      leaseKey,
    );
    return row ? rowToAssignment(row) : undefined;
  }
  markAssignmentDelivered(leaseKey: string, jobId: string): void {
    this.run(`UPDATE assignments SET delivered = 1 WHERE lease_id = ? AND job_id = ?`, leaseKey, jobId);
  }
  deleteAssignmentsForJob(jobId: string): void {
    this.run(`DELETE FROM assignments WHERE job_id = ?`, jobId);
  }
  findAssignmentsForJob(jobId: string): AssignmentRecord[] {
    return this.all(`SELECT * FROM assignments WHERE job_id = ? ORDER BY issued_at ASC`, jobId).map(rowToAssignment);
  }
  listAssignments(leaseKey?: string): AssignmentRecord[] {
    return leaseKey === undefined
      ? this.all(`SELECT * FROM assignments ORDER BY issued_at ASC`).map(rowToAssignment)
      : this.all(`SELECT * FROM assignments WHERE lease_id = ? ORDER BY issued_at ASC`, leaseKey).map(rowToAssignment);
  }

  // -- woodpecker agent leases (§14) -------------------------------------------

  insertWoodpeckerLease(row: WoodpeckerLeaseRow): void {
    this.run(
      `INSERT INTO woodpecker_leases (lease_id, agent_name, job_id, node_id, cpu, memory_gib, bootstrap_json, created_at) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(lease_id) DO UPDATE SET agent_name = excluded.agent_name, job_id = excluded.job_id, node_id = excluded.node_id, cpu = excluded.cpu, memory_gib = excluded.memory_gib, bootstrap_json = excluded.bootstrap_json`,
      row.lease_id,
      row.agent_name,
      row.job_id,
      row.node_id,
      row.cpu,
      row.memory_gib,
      JSON.stringify(row.bootstrap),
      row.created_at,
    );
  }
  getWoodpeckerLease(leaseId: string): WoodpeckerLeaseRow | undefined {
    const row = this.get(`SELECT * FROM woodpecker_leases WHERE lease_id = ?`, leaseId);
    return row ? rowToWoodpeckerLease(row) : undefined;
  }
  listWoodpeckerLeases(): WoodpeckerLeaseRow[] {
    return this.all(`SELECT * FROM woodpecker_leases ORDER BY created_at ASC, lease_id ASC`).map(rowToWoodpeckerLease);
  }

  // -- node image registry (D002) ---------------------------------------------

  private nodeImageStateRow(): Row | undefined {
    return this.get(`SELECT * FROM node_image_registry_state WHERE singleton = 1`);
  }
  private insertNodeImageRevisionRow(revision: NodeImageRevision): void {
    this.run(
      `INSERT INTO node_image_revisions (revision_id, payload_json, created_at) VALUES (?,?,?)`,
      revision.revision_id,
      JSON.stringify(revision),
      revision.created_at,
    );
  }

  /**
   * Durable snapshot + corruption guard (D002):
   *   state absent + revisions > 0  => corrupt (fail closed)
   *   state present + active unknown => corrupt (fail closed; never "newest")
   */
  private durableNodeImageSnapshot(): NodeImageRegistrySnapshot {
    const state = this.nodeImageStateRow();
    const revisions = this.all(`SELECT * FROM node_image_revisions ORDER BY created_at DESC, revision_id ASC`).map(
      rowToNodeImageRevision,
    );
    if (!state) {
      if (revisions.length > 0)
        throw new EcfError(
          "internal",
          "node image registry durable state is corrupt: revision rows exist without the singleton initialization marker",
        );
      return { initialized: false, revisions: [], activeRevisionId: null };
    }
    const active = strOrNull(state, "active_revision_id");
    if (active !== null && !revisions.some((r) => r.revision_id === active))
      throw new EcfError(
        "internal",
        `node image registry durable state is corrupt: active revision ${active} has no durable revision row`,
      );
    return { initialized: true, revisions, activeRevisionId: active };
  }
  getNodeImageRegistrySnapshot(): NodeImageRegistrySnapshot {
    return this.durableNodeImageSnapshot();
  }
  seedNodeImageRegistry(
    revisions: readonly NodeImageRevision[],
    activeRevisionId: string | null,
    at: Timestamp,
  ): NodeImageRegistrySnapshot {
    this.db.exec("BEGIN");
    try {
      const state = this.nodeImageStateRow();
      if (state) {
        // Already-initialized durable authority: config must not rewrite it.
        this.db.exec("COMMIT");
        return this.durableNodeImageSnapshot();
      }
      if (this.all(`SELECT revision_id FROM node_image_revisions`).length > 0)
        throw new EcfError(
          "internal",
          "node image registry durable state is corrupt: revision rows exist without the singleton initialization marker",
        );
      const byId = new Map<string, NodeImageRevision>();
      for (const revision of revisions) {
        const parsed = NodeImageRevisionSchema.parse(revision);
        const seen = byId.get(parsed.revision_id);
        if (seen && canonicalNodeImageJson(seen) !== canonicalNodeImageJson(parsed))
          throw new EcfError(
            "conflict",
            `node image seed contains conflicting payloads for revision ${parsed.revision_id}`,
          );
        if (!seen) byId.set(parsed.revision_id, parsed);
      }
      if (activeRevisionId !== null && !byId.has(activeRevisionId))
        throw new EcfError(
          "validation",
          `active node image revision ${activeRevisionId} is not among the seeded revisions`,
        );
      for (const parsed of byId.values()) this.insertNodeImageRevisionRow(parsed);
      this.run(
        `INSERT INTO node_image_registry_state (singleton, active_revision_id, initialized_at, updated_at) VALUES (1,?,?,?)`,
        activeRevisionId,
        at,
        at,
      );
      this.db.exec("COMMIT");
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
    return this.durableNodeImageSnapshot();
  }
  registerNodeImageRevision(revision: NodeImageRevision, activate: boolean, at: Timestamp): NodeImageRegistrySnapshot {
    const parsed = NodeImageRevisionSchema.parse(revision);
    this.db.exec("BEGIN");
    try {
      if (!this.nodeImageStateRow())
        throw new EcfError(
          "internal",
          "node image registry is not initialized; seed from config before runtime registration",
        );
      const existingRow = this.get(
        `SELECT payload_json FROM node_image_revisions WHERE revision_id = ?`,
        parsed.revision_id,
      );
      if (existingRow) {
        const existing = rowToNodeImageRevision(existingRow);
        if (canonicalNodeImageJson(existing) !== canonicalNodeImageJson(parsed))
          throw new EcfError(
            "conflict",
            `node image revision ${parsed.revision_id} is already registered with different content`,
          );
      } else this.insertNodeImageRevisionRow(parsed);
      if (activate)
        this.run(
          `UPDATE node_image_registry_state SET active_revision_id = ?, updated_at = ? WHERE singleton = 1`,
          parsed.revision_id,
          at,
        );
      this.db.exec("COMMIT");
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
    return this.durableNodeImageSnapshot();
  }

  /**
   * Standalone durable activation (D002). Not part of the Store port — current
   * product code only activates via seed or register+activate — but the
   * invariant applies: the target revision must already have a durable row.
   */
  activateNodeImageRevision(revisionId: string, at: Timestamp): NodeImageRegistrySnapshot {
    this.db.exec("BEGIN");
    try {
      if (!this.nodeImageStateRow()) throw new EcfError("internal", "node image registry is not initialized");
      if (!this.get(`SELECT revision_id FROM node_image_revisions WHERE revision_id = ?`, revisionId))
        throw new EcfError("not_found", `cannot activate unknown node image revision ${revisionId}`);
      this.run(
        `UPDATE node_image_registry_state SET active_revision_id = ?, updated_at = ? WHERE singleton = 1`,
        revisionId,
        at,
      );
      this.db.exec("COMMIT");
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
    return this.durableNodeImageSnapshot();
  }
  private rollbackQuietly(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      /* already ended */
      // Transaction already ended (e.g. the error aborted it); nothing to undo.
    }
  }

  // -- break-glass SSH ownership (D001) ---------------------------------------

  createBreakGlassIntent(record: BreakGlassRecord): void {
    const existing = this.getBreakGlassByOperation(record.operation_id);
    if (existing) {
      // Identity columns must match byte-for-byte; any drift is a rebind attempt.
      const same =
        existing.deployment === record.deployment &&
        existing.provider === record.provider &&
        existing.region === record.region &&
        existing.lease_id === record.lease_id &&
        existing.instance_id === record.instance_id &&
        existing.ssh_port === record.ssh_port &&
        existing.source_cidr === record.source_cidr;
      if (!same)
        throw new EcfError(
          "conflict",
          `break-glass operation ${record.operation_id} already exists with different content (D001 fail-closed)`,
        );
      return;
    }
    this.insertBreakGlassRow(record);
  }
  private insertBreakGlassRow(record: BreakGlassRecord): void {
    this.run(
      `INSERT INTO breakglass_ssh (operation_id, deployment, provider, region, lease_id, instance_id, ssh_port, source_cidr, provider_identity, allocation_id, public_ip, ownership_source, state, last_error, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      record.operation_id,
      record.deployment,
      record.provider,
      record.region,
      record.lease_id,
      record.instance_id,
      record.ssh_port,
      record.source_cidr,
      record.provider_identity ?? null,
      record.allocation_id ?? null,
      record.public_ip ?? null,
      record.ownership_source,
      record.state,
      record.last_error ?? null,
      record.created_at,
      record.updated_at,
    );
  }
  claimBreakGlassOperation(input: {
    deployment: string;
    provider: string;
    leaseId: string;
    instanceId: string;
    region: string;
    sshPort: number;
    sourceCidr: string;
    operationIdForGeneration: (generation: number) => string;
    createdAt: Timestamp;
  }): BreakGlassRecord {
    // BEGIN IMMEDIATE takes the write lock up front, so find-live + generation
    // read + intent insert is one atomic step even across processes sharing
    // the SQLite file — two racing openers converge on one record (P1-06).
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const live = this.findLiveBreakGlassByTarget(input.deployment, input.provider, input.leaseId, input.instanceId);
      if (live) {
        if (live.region !== input.region)
          throw new EcfError(
            "conflict",
            `break-glass 目标 ${input.instanceId} 的持久化记录绑定 region ${live.region}，拒绝以 ${input.region} 重开/漂移（D001 fail-closed）`,
          );
        // #77: source CIDR is part of the durable open intent just like region.
        // A retry/resume may reuse the same operation only when the requested
        // network exposure is byte-for-byte identical; fail before provider I/O.
        if (live.source_cidr !== input.sourceCidr)
          throw new EcfError(
            "conflict",
            `break-glass 目标 ${input.instanceId} 的持久化记录绑定 source_cidr ${live.source_cidr}，拒绝以 ${input.sourceCidr} 重开/漂移（D001 fail-closed）`,
          );
        this.db.exec("COMMIT");
        return live;
      }
      const generation =
        this.listBreakGlassByTarget(input.deployment, input.provider, input.leaseId, input.instanceId).length + 1;
      const record: BreakGlassRecord = {
        operation_id: input.operationIdForGeneration(generation),
        deployment: input.deployment,
        provider: input.provider,
        region: input.region,
        lease_id: input.leaseId,
        instance_id: input.instanceId,
        ssh_port: input.sshPort,
        source_cidr: input.sourceCidr,
        provider_identity: null,
        allocation_id: null,
        public_ip: null,
        ownership_source: "ecf_allocated",
        state: "requested",
        last_error: null,
        created_at: input.createdAt,
        updated_at: input.createdAt,
      };
      const existing = this.getBreakGlassByOperation(record.operation_id);
      if (existing) {
        if (existing.state === "released")
          throw new EcfError(
            "conflict",
            `break-glass operation ${record.operation_id} already exists in terminal state; refusing to reuse the identity (D001 fail-closed)`,
          );
        this.db.exec("COMMIT");
        return existing;
      }
      this.insertBreakGlassRow(record);
      this.db.exec("COMMIT");
      return record;
    } catch (err) {
      this.rollbackQuietly();
      throw err;
    }
  }
  getBreakGlassByOperation(operationId: string): BreakGlassRecord | undefined {
    const row = this.get(`SELECT * FROM breakglass_ssh WHERE operation_id = ?`, operationId);
    return row ? rowToBreakGlass(row) : undefined;
  }
  findLiveBreakGlassByTarget(
    deployment: string,
    provider: string,
    leaseId: string,
    instanceId: string,
  ): BreakGlassRecord | undefined {
    const row = this.get(
      `SELECT * FROM breakglass_ssh WHERE deployment = ? AND provider = ? AND lease_id = ? AND instance_id = ? AND state != 'released' ORDER BY created_at DESC, operation_id DESC LIMIT 1`,
      deployment,
      provider,
      leaseId,
      instanceId,
    );
    return row ? rowToBreakGlass(row) : undefined;
  }
  listBreakGlassByTarget(
    deployment: string,
    provider: string,
    leaseId: string,
    instanceId: string,
  ): BreakGlassRecord[] {
    return this.all(
      `SELECT * FROM breakglass_ssh WHERE deployment = ? AND provider = ? AND lease_id = ? AND instance_id = ? ORDER BY created_at ASC, operation_id ASC`,
      deployment,
      provider,
      leaseId,
      instanceId,
    ).map(rowToBreakGlass);
  }
  updateBreakGlassObservedAllocation(
    operationId: string,
    observed: BreakGlassObservedAllocation,
    at?: Timestamp,
  ): BreakGlassRecord {
    const current = this.getBreakGlassByOperation(operationId);
    if (!current) throw new EcfError("not_found", `break-glass operation ${operationId} has no durable record`);
    if (
      observed.allocationId != null &&
      current.allocation_id != null &&
      current.allocation_id !== observed.allocationId
    )
      throw new EcfError(
        "conflict",
        `break-glass operation ${operationId} is bound to allocation ${current.allocation_id}; refusing to rebind to ${observed.allocationId}`,
      );
    if (
      observed.providerIdentity != null &&
      current.provider_identity != null &&
      current.provider_identity !== observed.providerIdentity
    )
      throw new EcfError(
        "conflict",
        `break-glass operation ${operationId} is bound to provider identity ${current.provider_identity}; refusing to rebind to ${observed.providerIdentity}`,
      );
    const sets: string[] = [];
    const params: Bind[] = [];
    if (observed.allocationId != null) {
      sets.push("allocation_id = ?");
      params.push(observed.allocationId);
    }
    if (observed.publicIp != null) {
      sets.push("public_ip = ?");
      params.push(observed.publicIp);
    }
    if (observed.providerIdentity != null) {
      sets.push("provider_identity = ?");
      params.push(observed.providerIdentity);
    }
    if (sets.length === 0) return current;
    sets.push("updated_at = ?");
    params.push(at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    params.push(operationId);
    this.run(`UPDATE breakglass_ssh SET ${sets.join(", ")} WHERE operation_id = ?`, ...params);
    return this.getBreakGlassByOperation(operationId) as BreakGlassRecord;
  }
  updateBreakGlassState(
    operationId: string,
    state: BreakGlassState,
    lastError?: string | null,
    at?: Timestamp,
  ): BreakGlassRecord {
    // Compare-and-set (D001 review P1-06): 'released' is terminal (only the
    // idempotent released → released re-set is accepted) and a 'releasing'
    // record (close in flight) may not be driven back into an open state — a
    // raced open must fail closed instead of overrunning the close.
    const changes = this.run(
      `UPDATE breakglass_ssh SET state = ?, last_error = ?, updated_at = ? WHERE operation_id = ? AND (state = ? OR (state != 'released' AND NOT (state = 'releasing' AND ? NOT IN ('releasing', 'released', 'error'))))`,
      state,
      lastError !== undefined ? lastError : null,
      at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      operationId,
      state,
      state,
    );
    if (changes === 0) {
      const current = this.getBreakGlassByOperation(operationId);
      if (!current) throw new EcfError("not_found", `break-glass operation ${operationId} has no durable record`);
      if (current.state === "released")
        throw new EcfError(
          "conflict",
          `break-glass operation ${operationId} is terminal 'released'; refusing transition to '${state}' (D001 fail-closed)`,
        );
      if (current.state === "releasing")
        throw new EcfError(
          "conflict",
          `break-glass operation ${operationId} is 'releasing' (close in flight); refusing open-side transition to '${state}' (D001 fail-closed)`,
        );
      throw new EcfError("internal", `break-glass state transition ${current.state} -> ${state} was rejected`);
    }
    return this.getBreakGlassByOperation(operationId) as BreakGlassRecord;
  }
  reactivateBreakGlassAfterRacedRelease(
    operationId: string,
    observed: { allocationId: string; providerIdentity?: string | null; publicIp?: string | null },
    reason: string,
    at?: Timestamp,
  ): BreakGlassRecord {
    const current = this.getBreakGlassByOperation(operationId);
    if (!current) throw new EcfError("not_found", `break-glass operation ${operationId} has no durable record`);
    if (current.state !== "released")
      throw new EcfError(
        "conflict",
        `break-glass operation ${operationId} is '${current.state}', not terminal 'released'; raced-release reactivation does not apply`,
      );
    if (current.allocation_id != null && current.allocation_id !== observed.allocationId)
      throw new EcfError(
        "conflict",
        `break-glass operation ${operationId} is bound to allocation ${current.allocation_id}; refusing to rebind to ${observed.allocationId}`,
      );
    const ts = at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    this.run(
      `UPDATE breakglass_ssh SET state = 'error', allocation_id = ?, public_ip = COALESCE(?, public_ip), provider_identity = COALESCE(?, provider_identity), last_error = ?, updated_at = ? WHERE operation_id = ?`,
      observed.allocationId,
      observed.publicIp ?? null,
      observed.providerIdentity ?? null,
      reason,
      ts,
      operationId,
    );
    return this.getBreakGlassByOperation(operationId) as BreakGlassRecord;
  }
  listNonterminalBreakGlass(): BreakGlassRecord[] {
    return this.all(
      `SELECT * FROM breakglass_ssh WHERE state != 'released' ORDER BY created_at ASC, operation_id ASC`,
    ).map(rowToBreakGlass);
  }

  // -- enforcement bindings (N002 F1) -----------------------------------------

  private insertEnforcementBindingRow(record: EnforcementBindingRecord): void {
    this.run(
      `INSERT INTO enforcement_bindings (job_id, lease_id, epoch, policy_revision, enforcer_id, enforcer_revision, netns_name, veth_host, veth_job, job_addr_cidr, job_gateway, status, last_reason, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      record.job_id,
      record.lease_id,
      record.epoch,
      record.policy_revision,
      record.enforcer_id,
      record.enforcer_revision,
      record.netns_name,
      record.veth_host,
      record.veth_job,
      record.job_addr_cidr,
      record.job_gateway,
      record.status,
      record.last_reason,
      record.created_at,
      record.updated_at,
    );
  }
  upsertEnforcementBinding(record: EnforcementBindingRecord): void {
    const existing = this.getEnforcementBinding(record.job_id, record.lease_id, record.epoch);
    if (existing) {
      // Identity columns must match byte-for-byte; any drift is a rebind of an
      // existing gate to different enforcement content — fail closed.
      const same =
        existing.policy_revision === record.policy_revision &&
        existing.enforcer_id === record.enforcer_id &&
        existing.enforcer_revision === record.enforcer_revision &&
        existing.netns_name === record.netns_name &&
        existing.veth_host === record.veth_host &&
        existing.veth_job === record.veth_job &&
        existing.job_addr_cidr === record.job_addr_cidr &&
        existing.job_gateway === record.job_gateway;
      if (!same)
        throw new EcfError(
          "conflict",
          `enforcement binding ${record.job_id}/${record.lease_id}/${record.epoch} already exists with different enforcement content (N002 fail-closed)`,
        );
      if (existing.status === record.status) return;
      this.transitionEnforcementBinding(
        record.job_id,
        record.lease_id,
        record.epoch,
        record.status,
        record.last_reason,
        record.updated_at,
      );
      return;
    }
    this.insertEnforcementBindingRow(record);
  }
  getEnforcementBinding(jobId: string, leaseId: string, epoch: number): EnforcementBindingRecord | undefined {
    const row = this.get(
      `SELECT * FROM enforcement_bindings WHERE job_id = ? AND lease_id = ? AND epoch = ?`,
      jobId,
      leaseId,
      epoch,
    );
    return row ? rowToEnforcementBinding(row) : undefined;
  }
  findLiveEnforcementBinding(jobId: string): EnforcementBindingRecord | undefined {
    const row = this.get(
      `SELECT * FROM enforcement_bindings WHERE job_id = ? AND status IN ('installing','ready') ORDER BY epoch DESC LIMIT 1`,
      jobId,
    );
    return row ? rowToEnforcementBinding(row) : undefined;
  }
  listLiveEnforcementBindings(leaseId: string): EnforcementBindingRecord[] {
    return this.all(
      `SELECT * FROM enforcement_bindings WHERE lease_id = ? AND status IN ('installing','ready') ORDER BY job_id ASC, epoch ASC`,
      leaseId,
    ).map(rowToEnforcementBinding);
  }
  transitionEnforcementBinding(
    jobId: string,
    leaseId: string,
    epoch: number,
    status: EnforcementBindingStatus,
    reason?: string | null,
    at?: Timestamp,
  ): EnforcementBindingRecord {
    const ALLOWED: Record<EnforcementBindingStatus, readonly EnforcementBindingStatus[]> = {
      installing: ["ready", "failed", "unavailable"],
      ready: ["stale", "failed"],
      unavailable: ["failed"],
      stale: ["failed"],
      failed: ["failed"],
    };
    const current = this.getEnforcementBinding(jobId, leaseId, epoch);
    if (!current) throw new EcfError("not_found", `no enforcement binding for ${jobId}/${leaseId}/${epoch}`);
    if (current.status === status) {
      // idempotent re-set — but still record WHY (reconciliation evidence)
      if (reason != null)
        this.run(
          `UPDATE enforcement_bindings SET last_reason = ?, updated_at = ? WHERE job_id = ? AND lease_id = ? AND epoch = ?`,
          reason,
          at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
          jobId,
          leaseId,
          epoch,
        );
      return this.getEnforcementBinding(jobId, leaseId, epoch) as EnforcementBindingRecord;
    }
    if (!ALLOWED[current.status].includes(status))
      throw new EcfError(
        "conflict",
        `enforcement binding ${jobId}/${leaseId}/${epoch}: illegal transition ${current.status} -> ${status} (N002 fail-closed)`,
      );
    const ts = at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    this.run(
      `UPDATE enforcement_bindings SET status = ?, last_reason = COALESCE(?, last_reason), updated_at = ? WHERE job_id = ? AND lease_id = ? AND epoch = ?`,
      status,
      reason ?? null,
      ts,
      jobId,
      leaseId,
      epoch,
    );
    return this.getEnforcementBinding(jobId, leaseId, epoch) as EnforcementBindingRecord;
  }
  markLeaseEnforcementBindingsStale(leaseId: string, reason: string, at?: Timestamp): number {
    const ts = at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const live = this.listLiveEnforcementBindings(leaseId);
    for (const binding of live) {
      // ready → stale; installing (never admitted) → failed is NOT legal from
      // installing... installing → failed IS legal. Use the CAS per record.
      const target = binding.status === "ready" ? "stale" : "failed";
      this.run(
        `UPDATE enforcement_bindings SET status = ?, last_reason = ?, updated_at = ? WHERE job_id = ? AND lease_id = ? AND epoch = ?`,
        target,
        reason,
        ts,
        binding.job_id,
        leaseId,
        binding.epoch,
      );
    }
    return live.length;
  }

  // -- RT003 runtime revisions -------------------------------------------------
  // Short BEGIN IMMEDIATE transactions (same pattern as the break-glass claim):
  // each transaction-sensitive method re-reads current facts, guards them, and
  // mutates inside ONE transaction on this same Store handle. No external
  // backend/registry I/O ever happens inside these transactions.

  private immediate<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.rollbackQuietly();
      throw error;
    }
  }

  claimBuildOperation(input: ClaimRuntimeBuildOperationInput): ClaimRuntimeBuildOperationResult {
    const source = BuildSourceSchema.parse(input.source);
    const request = BuildRequestSchema.parse(input.request);
    if (source.tenant !== input.tenant || request.source.tenant !== input.tenant || request.source.source_id !== source.source_id) {
      throw new RuntimeRevisionStoreError("invalid", "claim tenant/source/request identity mismatch");
    }
    return this.immediate(() => {
      const existingRow = this.get(
        `SELECT * FROM runtime_build_operations WHERE tenant = ? AND request_key = ?`,
        input.tenant,
        input.requestKey,
      );
      if (existingRow) {
        const existing = rowToOperation(existingRow);
        if (existing.input_hash !== input.inputHash) {
          throw new RuntimeRevisionStoreError("conflict", "request key is already bound to a different immutable input hash");
        }
        return { kind: "replay", operation: existing };
      }

      const sourceJson = JSON.stringify(source);
      const sourceRow = this.get(
        `SELECT source_json FROM runtime_build_sources WHERE tenant = ? AND source_id = ?`,
        input.tenant,
        source.source_id,
      );
      if (sourceRow) {
        if (asString(sourceRow, "source_json") !== sourceJson) {
          throw new RuntimeRevisionStoreError("conflict", "source id is already bound to different immutable source facts");
        }
      } else {
        this.run(
          `INSERT INTO runtime_build_sources (tenant, source_id, source_json, created_at) VALUES (?,?,?,?)`,
          input.tenant,
          source.source_id,
          sourceJson,
          input.createdAt,
        );
      }

      this.run(
        `INSERT INTO runtime_build_operations (operation_id, tenant, request_key, input_hash, operation_token, state, source_id, request_json, backend_result_json, error, private_evidence_ref, created_at, updated_at) VALUES (?,?,?,?,?,'REQUESTED',?,?,NULL,NULL,NULL,?,?)`,
        input.operationId,
        input.tenant,
        input.requestKey,
        input.inputHash,
        input.operationToken,
        source.source_id,
        JSON.stringify(request),
        input.createdAt,
        input.createdAt,
      );
      const created = this.getBuildOperation(input.operationId);
      if (!created) throw new RuntimeRevisionStoreError("invalid", "build operation insert was not observable");
      return { kind: "created", operation: created };
    });
  }

  transitionBuildOperation(input: GuardedRuntimeOperationTransition): RuntimeBuildOperationRecord {
    return this.immediate(() => {
      const row = this.get(`SELECT * FROM runtime_build_operations WHERE operation_id = ?`, input.operationId);
      if (!row) throw new RuntimeRevisionStoreError("not_found", `build operation ${input.operationId} not found`);
      const current = rowToOperation(row);
      if (
        current.tenant !== input.tenant ||
        current.input_hash !== input.inputHash ||
        current.operation_token !== input.operationToken ||
        current.state !== input.from
      ) {
        throw new RuntimeRevisionStoreError("conflict", "stale build operation token/input/tenant/state");
      }

      const sets = ["state = ?", "updated_at = ?"];
      const params: Bind[] = [input.to, input.updatedAt];
      if (input.backendResult !== undefined) {
        sets.push("backend_result_json = ?");
        params.push(input.backendResult == null ? null : JSON.stringify(input.backendResult));
      }
      if (input.error !== undefined) {
        sets.push("error = ?");
        params.push(input.error);
      }
      if (input.privateEvidenceRef !== undefined) {
        sets.push("private_evidence_ref = ?");
        params.push(input.privateEvidenceRef);
      }
      params.push(input.operationId, input.tenant, input.inputHash, input.operationToken, input.from);
      const changes = this.run(
        `UPDATE runtime_build_operations SET ${sets.join(", ")} WHERE operation_id = ? AND tenant = ? AND input_hash = ? AND operation_token = ? AND state = ?`,
        ...params,
      );
      if (changes !== 1) throw new RuntimeRevisionStoreError("conflict", "guarded operation transition mutated zero rows");
      const updated = this.getBuildOperation(input.operationId);
      if (!updated) throw new RuntimeRevisionStoreError("invalid", "updated build operation disappeared");
      return updated;
    });
  }

  getBuildOperation(operationId: string): RuntimeBuildOperationRecord | undefined {
    const row = this.get(`SELECT * FROM runtime_build_operations WHERE operation_id = ?`, operationId);
    return row ? rowToOperation(row) : undefined;
  }

  listRecoverableBuildOperations(): RuntimeBuildOperationRecord[] {
    return this.all(
      `SELECT * FROM runtime_build_operations WHERE state IN ('REQUESTED','BUILDING','VERIFYING','PUBLICATION_AMBIGUOUS') ORDER BY created_at ASC, operation_id ASC`,
    ).map(rowToOperation);
  }

  commitReady(input: RuntimeReadyCommitInput): RuntimeRevisionRecord {
    const revision = RuntimeRevisionRecordSchema.parse(input.revision);
    return this.immediate(() => {
      const row = this.get(`SELECT * FROM runtime_build_operations WHERE operation_id = ?`, input.operationId);
      if (!row) throw new RuntimeRevisionStoreError("not_found", `build operation ${input.operationId} not found`);
      const operation = rowToOperation(row);
      if (
        operation.tenant !== input.tenant ||
        operation.input_hash !== input.inputHash ||
        operation.operation_token !== input.operationToken ||
        operation.state !== "VERIFYING"
      ) {
        throw new RuntimeRevisionStoreError("conflict", "stale READY completion performs no mutation");
      }
      assertReadyIdentityMatchesOperation(operation, revision);

      this.run(
        `INSERT INTO runtime_revisions (revision_id, tenant, state, source_kind, source_id, build_id, prebuilt_index, repository, manifest_digest, platform, record_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        revision.revision_id,
        revision.tenant,
        revision.state,
        revision.source_kind,
        revision.source_id ?? null,
        revision.build_id ?? null,
        revision.prebuilt_index ?? null,
        revision.repository as string,
        revision.manifest_digest as string,
        revision.platform,
        JSON.stringify(revision),
        revision.created_at,
      );
      const changes = this.run(
        `UPDATE runtime_build_operations SET state = 'READY', error = NULL, updated_at = ? WHERE operation_id = ? AND tenant = ? AND input_hash = ? AND operation_token = ? AND state = 'VERIFYING'`,
        input.updatedAt,
        input.operationId,
        input.tenant,
        input.inputHash,
        input.operationToken,
      );
      if (changes !== 1) throw new RuntimeRevisionStoreError("conflict", "READY terminal transition mutated zero rows");
      return revision;
    });
  }

  insertPrebuiltReady(input: RuntimeRevisionRecord): RuntimeRevisionRecord {
    const revision = RuntimeRevisionRecordSchema.parse(input);
    if (
      revision.state !== "READY" ||
      revision.source_kind !== "prebuilt" ||
      revision.build_id != null ||
      revision.prebuilt_index == null ||
      !isPublicationReady(revision)
    ) {
      throw new RuntimeRevisionStoreError("invalid", "prebuilt insertion requires verified READY prebuilt identity");
    }
    return this.immediate(() => {
      this.run(
        `INSERT INTO runtime_revisions (revision_id, tenant, state, source_kind, source_id, build_id, prebuilt_index, repository, manifest_digest, platform, record_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        revision.revision_id,
        revision.tenant,
        revision.state,
        revision.source_kind,
        revision.source_id ?? null,
        null,
        revision.prebuilt_index ?? null,
        revision.repository as string,
        revision.manifest_digest as string,
        revision.platform,
        JSON.stringify(revision),
        revision.created_at,
      );
      return revision;
    });
  }

  getRevision(revisionId: string): RuntimeRevisionRecord | undefined {
    const row = this.get(`SELECT record_json FROM runtime_revisions WHERE revision_id = ?`, revisionId);
    return row ? rowToRevision(row) : undefined;
  }

  listRevisions(tenant?: string): RuntimeRevisionRecord[] {
    const rows = tenant == null
      ? this.all(`SELECT record_json FROM runtime_revisions ORDER BY created_at ASC, revision_id ASC`)
      : this.all(
          `SELECT record_json FROM runtime_revisions WHERE tenant = ? ORDER BY created_at ASC, revision_id ASC`,
          tenant,
        );
    return rows.map(rowToRevision);
  }

  findOciRevisions(repository: string, manifestDigest: string): RuntimeRevisionRecord[] {
    return this.all(
      `SELECT record_json FROM runtime_revisions WHERE source_kind = 'dockerfile' AND repository = ? AND manifest_digest = ? ORDER BY created_at ASC, revision_id ASC`,
      repository, manifestDigest,
    ).map(rowToRevision);
  }

  replaceRevision(input: RuntimeRevisionRecord): RuntimeRevisionRecord {
    const next = RuntimeRevisionRecordSchema.parse(input);
    return this.immediate(() => {
      const row = this.get(`SELECT record_json FROM runtime_revisions WHERE revision_id = ?`, next.revision_id);
      if (!row) throw new RuntimeRevisionStoreError("not_found", `revision ${next.revision_id} not found`);
      const current = rowToRevision(row);
      if (!sameReadyIdentity(current, next)) {
        throw new RuntimeRevisionStoreError("conflict", "READY repository/digest/platform/source identity is append-only");
      }
      this.run(
        `UPDATE runtime_revisions SET record_json = ? WHERE revision_id = ?`,
        JSON.stringify(next),
        next.revision_id,
      );
      return next;
    });
  }

  addConsumerReference(
    input: RuntimeConsumerReference,
    certainty: RuntimeReferenceCertainty,
    createdAt: Timestamp,
  ): RuntimeReferenceFact {
    const reference = RuntimeConsumerReferenceSchema.parse(input);
    if (certainty !== "retained" && certainty !== "uncertain") {
      throw new RuntimeRevisionStoreError("invalid", "consumer reference certainty must be retained or uncertain");
    }
    return this.immediate(() => {
      const revision = this.getRevision(reference.revision_id);
      if (!revision || revision.tenant !== reference.tenant) {
        throw new RuntimeRevisionStoreError("not_found", "revision not visible in reference tenant");
      }
      this.run(
        `INSERT INTO runtime_consumer_references (tenant, revision_id, consumer_kind, consumer_id, certainty, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(tenant, revision_id, consumer_kind, consumer_id) DO UPDATE SET certainty = CASE WHEN excluded.certainty = 'uncertain' THEN 'uncertain' ELSE runtime_consumer_references.certainty END`,
        reference.tenant,
        reference.revision_id,
        reference.consumer_kind,
        reference.consumer_id,
        certainty,
        createdAt,
      );
      const fact = this.listConsumerReferences(reference.tenant, reference.revision_id).find(
        (item) =>
          item.reference.consumer_kind === reference.consumer_kind && item.reference.consumer_id === reference.consumer_id,
      );
      if (!fact) throw new RuntimeRevisionStoreError("invalid", "consumer reference insert was not observable");
      return fact;
    });
  }

  removeConsumerReference(input: RuntimeConsumerReference): boolean {
    const reference = RuntimeConsumerReferenceSchema.parse(input);
    return this.immediate(() => {
      if (reference.consumer_kind === "job") {
        // K01 L2 §9 D-REF-01: successor reference release is DISABLED until an
        // independently tested CP-owned durable evidence producer exists. No
        // Job.state, lease absence, caller-supplied proof string, wall time or
        // UI assertion qualifies; the block is unconditional and sticky — zero
        // deletion, zero purge-eligibility change. Legacy (unbound) job-kind
        // references keep the pre-K01 behavior.
        const bound = this.get(
          `SELECT job_id FROM job_revision_bindings WHERE tenant = ? AND job_id = ?`,
          reference.tenant,
          reference.consumer_id,
        );
        if (bound) {
          throw new RuntimeRevisionStoreError(
            "reference_release_not_qualified",
            "successor job reference release is disabled: no CP-owned durable retention proof exists in this version",
          );
        }
      }
      return (
        this.run(
          `DELETE FROM runtime_consumer_references WHERE tenant = ? AND revision_id = ? AND consumer_kind = ? AND consumer_id = ?`,
          reference.tenant,
          reference.revision_id,
          reference.consumer_kind,
          reference.consumer_id,
        ) > 0
      );
    });
  }

  listConsumerReferences(tenant: string, revisionId: string): RuntimeReferenceFact[] {
    return this.all(
      `SELECT tenant, revision_id, consumer_kind, consumer_id, certainty FROM runtime_consumer_references WHERE tenant = ? AND revision_id = ? ORDER BY consumer_kind ASC, consumer_id ASC`,
      tenant,
      revisionId,
    ).map((row) => ({
      reference: RuntimeConsumerReferenceSchema.parse({
        tenant: asString(row, "tenant"),
        revision_id: asString(row, "revision_id"),
        consumer_kind: asString(row, "consumer_kind"),
        consumer_id: asString(row, "consumer_id"),
      }),
      certainty: asString(row, "certainty") as RuntimeReferenceCertainty,
    }));
  }

  // -- K01 (#274): successor Job-from-Revision atomic binding (L2 §8 A03) ------
  //
  // Single owner of successor admission. All verification happens inside ONE
  // BEGIN IMMEDIATE on this handle: Revision columns AND record_json must
  // agree, then Job + unique binding + one retained reference commit together.
  // Injected failure between inserts (or any UNIQUE/FK rejection) rolls the
  // whole transaction back — zero partial records, zero side effects.

  /**
   * Recomputes the canonical accepted-intent fingerprint from persisted bytes
   * (stored revision id + spec_json). Never trusts a caller-supplied digest.
   */
  private admittedIntentFingerprint(revisionId: string, specJson: string): JobFromRevisionFingerprint {
    const spec = JSON.parse(specJson) as JobSpec;
    return acceptedJobIntentFingerprint(
      AcceptedJobIntentSchema.parse({
        revision_id: revisionId,
        compute: spec.compute,
        execution: spec.execution,
        network: spec.network,
        storage: spec.storage,
      }),
    );
  }

  private jobReferenceFact(tenant: string, revisionId: string, jobId: string): RuntimeReferenceFact | undefined {
    return this.listConsumerReferences(tenant, revisionId).find(
      (item) => item.reference.consumer_kind === "job" && item.reference.consumer_id === jobId,
    );
  }

  getJobRevisionBinding(tenant: string, jobId: string): JobRevisionBindingIdentity | undefined {
    const row = this.get(
      `SELECT tenant, job_id, revision_id, idempotency_key FROM job_revision_bindings WHERE tenant = ? AND job_id = ?`,
      tenant,
      jobId,
    );
    if (!row) return undefined;
    return {
      tenant: asString(row, "tenant"),
      job_id: asString(row, "job_id"),
      revision_id: asString(row, "revision_id"),
      idempotency_key: asString(row, "idempotency_key"),
    };
  }

  claimJobWithReference(input: JobWithReferenceClaimInput): JobWithReferenceClaimResult {
    const tenant = input.tenant;
    const request = input.request;
    if (typeof tenant !== "string" || tenant.length === 0) {
      return { kind: "conflict", code: "conflict", message: "verified principal tenant is required" };
    }
    // Reproject the accepted workload through the frozen C01 building blocks
    // (defaults filled, canonical projection). Typed drift throws zod errors
    // here — upstream contract parsing is still re-verified, never trusted.
    const canonical = canonicalJobFromRevisionIntent(request);
    const revisionId = request.revision_id;
    const key = request.idempotency_key;
    return this.immediate(() => {
      // 1. Authoritative Revision re-read inside the transaction (columns AND
      //    record_json must agree; foreign/guessed revisions are existence-
      //    hidden before any mutation).
      const row = this.get(
        `SELECT revision_id, tenant, state, repository, manifest_digest, platform, record_json FROM runtime_revisions WHERE revision_id = ?`,
        revisionId,
      );
      if (!row || asString(row, "tenant") !== tenant) {
        return {
          kind: "conflict",
          code: "not_visible",
          message: "revision is not visible in the verified principal tenant",
        };
      }
      if (asString(row, "state") !== "READY") {
        return { kind: "conflict", code: "invalid_revision", message: "revision column state is not READY" };
      }
      const record = rowToRevision(row);
      // F280-02 (#280): the row's SQL primary key and the record_json primary
      // identity must be the SAME revision. A READY row whose JSON asserts a
      // different well-formed identity is a forged row/JSON boundary — deny
      // before any admission work, with zero side effects.
      if (asString(row, "revision_id") !== revisionId || record.revision_id !== revisionId) {
        return {
          kind: "conflict",
          code: "invalid_revision",
          message: "revision row primary key disagrees with record_json primary identity",
        };
      }
      if (record.tenant !== tenant) {
        return { kind: "conflict", code: "not_visible", message: "revision record tenant differs from the principal tenant" };
      }
      if (record.state !== "READY" || !isPublicationReady(record)) {
        return {
          kind: "conflict",
          code: "invalid_revision",
          message: "revision record_json is not a complete verified READY publication",
        };
      }
      const colRepo = asString(row, "repository");
      const colDigest = asString(row, "manifest_digest");
      const colPlatform = asString(row, "platform");
      if (record.repository !== colRepo || record.manifest_digest !== colDigest || record.platform !== colPlatform) {
        return {
          kind: "conflict",
          code: "invalid_revision",
          message: "READY state-vs-JSON drift: record_json disagrees with the immutable columns",
        };
      }
      if (archFromPlatform(colPlatform) === undefined) {
        return { kind: "conflict", code: "invalid_revision", message: `unsupported revision platform ${colPlatform}` };
      }

      // 2. Canonical accepted-intent fingerprint over the reprojected request.
      const requestFingerprint = acceptedJobIntentFingerprint(canonical);

      // 3. Idempotency resolution under the same write lock: replay never
      //    redispatches, conflicts never create twins or references. The
      //    binding table's UNIQUE(tenant, idempotency_key) is the durable
      //    authority: a job row whose tenant/key columns drifted away from its
      //    binding must NOT fall through to a twin admission (F280-01, #280).
      const binding = this.get(
        `SELECT * FROM job_revision_bindings WHERE tenant = ? AND idempotency_key = ?`,
        tenant,
        key,
      );
      if (binding) {
        const existingId = asString(binding, "job_id");
        const existingRow = this.get(`SELECT * FROM jobs WHERE id = ?`, existingId);
        if (!existingRow) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "binding references a job row that no longer exists",
          };
        }
        if (asString(binding, "tenant") !== tenant || asString(binding, "idempotency_key") !== key) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted binding identity drifted from the requested tenant/idempotency key",
          };
        }
        if (asString(existingRow, "tenant") !== tenant || asString(existingRow, "idempotency_key") !== key) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor job identity drifted from the requested tenant/idempotency key",
          };
        }
        if (asString(binding, "revision_id") !== revisionId) {
          return {
            kind: "conflict",
            code: "conflict",
            message: "same idempotency key is durably bound to a different revision",
          };
        }
        // F280-01 (#280): the persisted spec is mutable via Store.updateJob, so
        // replay must re-verify the immutable projection inside the lock: the
        // spec runtime must equal the CURRENT verified Revision publication
        // bytes, and the spec job identity must equal the requested durable
        // identity. Any drift is a typed unknown_state with zero new rows.
        const specJson = asString(existingRow, "spec_json");
        let persistedSpec: JobSpec;
        try {
          persistedSpec = JSON.parse(specJson) as JobSpec;
        } catch {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor job spec is not recoverable JSON",
          };
        }
        const persistedRuntime = (persistedSpec as { runtime?: { image?: unknown; digest?: unknown } }).runtime;
        if (persistedRuntime?.image !== colRepo || persistedRuntime?.digest !== colDigest) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor job runtime drifted from the verified READY revision publication",
          };
        }
        const persistedJobIdentity = (persistedSpec as { job?: { tenant?: unknown; idempotency_key?: unknown; source?: unknown } }).job;
        if (
          persistedJobIdentity?.tenant !== tenant ||
          persistedJobIdentity?.idempotency_key !== key ||
          persistedJobIdentity?.source !== "revision"
        ) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor job spec identity drifted from the accepted durable identity",
          };
        }
        let storedFingerprint: JobFromRevisionFingerprint;
        try {
          storedFingerprint = this.admittedIntentFingerprint(revisionId, specJson);
        } catch {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor job spec does not recover into the canonical accepted intent",
          };
        }
        if (asString(binding, "fingerprint") !== storedFingerprint) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted binding fingerprint does not match the persisted job spec",
          };
        }
        if (storedFingerprint !== requestFingerprint) {
          return {
            kind: "conflict",
            code: "conflict",
            message: "same idempotency key with a different canonical accepted intent",
          };
        }
        const fact = this.jobReferenceFact(tenant, revisionId, existingId);
        if (!fact) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "bound successor job is missing its committed protective reference",
          };
        }
        return { kind: "replay", job: rowToJob(existingRow), reference: fact, fingerprint: requestFingerprint };
      }

      // No binding for this (tenant, key): a job row here is either true legacy
      // history (never silently bound — unbound_existing) or a bound successor
      // whose binding identity drifted away from the job (typed unknown_state;
      // never rebound, never a twin admission).
      const legacyRow = this.get(`SELECT * FROM jobs WHERE tenant = ? AND idempotency_key = ?`, tenant, key);
      if (legacyRow) {
        const driftedBinding = this.get(
          `SELECT job_id FROM job_revision_bindings WHERE tenant = ? AND job_id = ?`,
          tenant,
          asString(legacyRow, "id"),
        );
        if (driftedBinding) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor binding identity drifted from the bound job; history is never rebound",
          };
        }
        return {
          kind: "conflict",
          code: "unbound_existing",
          message: "existing job for this idempotency key has no successor binding; legacy history is never silently bound",
        };
      }

      // 4. New admission: ordinary Queued Job with runtime derived from the
      //    stored immutable publication, Job + binding + reference committed
      //    atomically. Post-insert the binding fingerprint is recomputed from
      //    the persisted spec bytes; any disagreement rolls everything back.
      const spec = JobSpecSchema.parse({
        job: { idempotency_key: key, tenant, source: "revision" },
        compute: canonical.compute,
        runtime: { image: colRepo, digest: colDigest },
        storage: canonical.storage,
        network: canonical.network,
        execution: canonical.execution,
      });
      const now = input.createdAt;
      const job: JobRecord = {
        job_id: newId("job"),
        spec,
        state: "Queued",
        attempt: 1,
        lease_id: null,
        placement_id: null,
        cancel_requested: false,
        created_at: now,
        updated_at: now,
        queued_at: now,
        started_at: null,
        finished_at: null,
        result: null,
        last_error: null,
        not_before: null,
      };
      this.insertJob(job);
      this.run(
        `INSERT INTO job_revision_bindings (tenant, job_id, revision_id, idempotency_key, fingerprint, created_at) VALUES (?,?,?,?,?,?)`,
        tenant,
        job.job_id,
        revisionId,
        key,
        requestFingerprint,
        now,
      );
      this.run(
        `INSERT INTO runtime_consumer_references (tenant, revision_id, consumer_kind, consumer_id, certainty, created_at) VALUES (?,?,'job',?,'retained',?)`,
        tenant,
        revisionId,
        job.job_id,
        now,
      );
      const fact = this.jobReferenceFact(tenant, revisionId, job.job_id);
      if (!fact) {
        throw new RuntimeRevisionStoreError("invalid", "committed reference was not observable inside the transaction");
      }
      const persistedRow = this.get(`SELECT spec_json FROM jobs WHERE id = ?`, job.job_id);
      if (!persistedRow) {
        throw new RuntimeRevisionStoreError("invalid", "committed job was not observable inside the transaction");
      }
      const committedFingerprint = this.admittedIntentFingerprint(revisionId, asString(persistedRow, "spec_json"));
      if (committedFingerprint !== requestFingerprint) {
        throw new RuntimeRevisionStoreError(
          "invalid",
          "persisted job spec does not reproduce the canonical accepted fingerprint; rolling back the admission",
        );
      }
      return { kind: "created", job, reference: fact, fingerprint: committedFingerprint };
    });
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
      return this.immediate(fn);
    } catch (error) {
      if (error instanceof EnvironmentStoreError) throw error;
      if (error instanceof Error && "errcode" in error && (Number(error.errcode) & 255) === 19)
        throw new EnvironmentStoreError("conflict", "environment database constraint rejected the transaction");
      throw error;
    }
  }

  private envRow(envId: string): Row | undefined {
    return this.get(`SELECT * FROM environments WHERE env_id = ?`, envId);
  }
  private envOf(row: Row | undefined): Environment {
    if (!row) throw new EnvironmentStoreError("not_found", "environment row not found");
    return rowToEnvironment(row);
  }
  private envIsTombstonedRow(row: Row): boolean {
    return envNullableString(row, "deleted_at") !== null || envString(row, "state") === "DELETED";
  }
  private opRow(opId: string): Row | undefined {
    return this.get(`SELECT * FROM environment_operations WHERE op_id = ?`, opId);
  }
  private opOf(row: Row | undefined): EnvironmentOperation {
    if (!row) throw new EnvironmentStoreError("not_found", "environment operation row not found");
    return rowToEnvironmentOperation(row);
  }
  private executionRow(executionId: string): Row | undefined {
    return this.get(`SELECT * FROM environment_executions WHERE execution_id = ?`, executionId);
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
      const revisionRow = this.get(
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
      const existingOpRow = this.get(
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
      this.run(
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
      this.run(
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
      this.run(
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
    return this.all(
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
    const row = this.get(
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
    const row = this.get(`SELECT * FROM environment_runtime_owners WHERE owner_id = ?`, ownerId);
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
      const existingOpRow = this.get(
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
      const liveExecution = this.get(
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
      this.run(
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
      const changes = this.run(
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
      const allocationRow = this.get(`SELECT * FROM allocations WHERE allocation_id = ?`, input.allocationId);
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
      this.run(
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
      const changes = this.run(
        `UPDATE environment_operations SET ${sets.join(", ")} WHERE op_id = ? AND operation_token = ? AND env_id = ? AND phase = ?`,
        ...params,
      );
      if (changes !== 1)
        throw new EnvironmentStoreError("conflict", "operation phase CAS mutated zero rows");
      if (terminal) {
        const envChanges = this.run(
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
      const revisionRow = this.get(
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
      const allocationRow = this.get(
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
      const liveOwner = this.get(
        `SELECT owner_id FROM environment_runtime_owners WHERE env_id = ? AND ended_at IS NULL`,
        environment.env_id,
      );
      if (liveOwner)
        throw new EnvironmentStoreError("conflict", "a live owner is already attached (at most one)");
      this.run(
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
      const envChanges = this.run(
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
      const opChanges = this.run(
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
      const ownerRow = this.get(`SELECT * FROM environment_runtime_owners WHERE owner_id = ?`, execution.owner_id);
      if (!ownerRow)
        throw new EnvironmentStoreError("conflict", "execution owner has no durable row");
      const owner = rowToEnvironmentOwner(ownerRow);
      if (owner.env_id !== execution.env_id || owner.generation !== execution.generation ||
          owner.ended_at != null || owner.agent_incarnation_id !== execution.agent_incarnation_id)
        throw new EnvironmentStoreError("conflict", "execution owner incarnation is stale");
      const liveExecution = this.get(
        `SELECT execution_id FROM environment_executions WHERE env_id = ? AND status IN ('ACCEPTED','STARTED','AMBIGUOUS')`,
        input.fence.envId,
      );
      if (liveExecution)
        throw new EnvironmentStoreError("conflict", "a live execution is already admitted (at most one)");
      this.run(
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
      const changes = this.run(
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
        const allocationRow = this.get(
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
        const outstanding = this.get(
          `SELECT allocation_id FROM allocations WHERE consumer_kind = 'environment' AND consumer_id = ? AND generation = ? AND state != 'released'`,
          environment.env_id, environment.generation,
        );
        if (outstanding)
          throw new EnvironmentStoreError("conflict", "ownership closure leaves an outstanding allocation");
        if (envString(allocationRow, "state") !== "released")
          throw new EnvironmentStoreError("conflict", "ownership closure requires an exactly RELEASED allocation");
      } else {
        const anyAllocation = this.get(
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
      const envChanges = this.run(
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
      this.run(
        `UPDATE environment_runtime_owners SET ended_at = ? WHERE env_id = ? AND ended_at IS NULL`,
        input.deletedAt,
        input.fence.envId,
      );
      // K6: remove ONLY this environment's exact RT003 consumer-reference row;
      // a revision referenced by another consumer is never touched.
      this.run(
        `DELETE FROM runtime_consumer_references WHERE tenant = ? AND revision_id = ? AND consumer_kind = 'environment' AND consumer_id = ?`,
        environment.tenant,
        environment.revision_id,
        environment.env_id,
      );
      this.run(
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
    this.db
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
    return this.all(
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
      operations: this.all(
        `SELECT * FROM environment_operations WHERE env_id = ? ORDER BY created_at DESC, op_id DESC LIMIT ?`,
        envId,
        limit,
      ).map(rowToEnvironmentOperation),
      executions: this.all(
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
      const existingOpRow = this.get(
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
      const liveExecution = this.get(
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
      const ownerRow = this.get(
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
      this.run(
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
      const changes = this.run(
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
      const ownerRow = this.get(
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
            const priorRow = this.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, current.current_checkpoint_id);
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
      this.run(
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
      const envChanges = this.run(
        `UPDATE environments SET current_checkpoint_id = ?, state = 'READY', active_operation_id = NULL, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'SAVING' AND active_operation_id = ? AND deleted_at IS NULL`,
        descriptor.checkpoint_id,
        input.now,
        attempt.env_id,
        attempt.expected_generation,
        attempt.expected_state_version,
        attempt.expected_op_id,
      );
      const opChanges = this.run(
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
      const opChanges = this.run(
        `UPDATE environment_operations SET phase = 'FAILED', requires_verification = 0, error = ?, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND kind = 'SAVE' AND phase IN ('ADMITTED','RUNNING')`,
        input.error_text,
        input.now,
        input.op_id,
        input.operation_token,
        input.env_id,
      );
      const envChanges = this.run(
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
    const row = this.get(`SELECT descriptor_json FROM checkpoints WHERE checkpoint_id = ?`, checkpointId);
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
      const existingOpRow = this.get(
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
      const liveExecution = this.get(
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
      const ownerRow = this.get(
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
      this.run(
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
      const changes = this.run(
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
      const ownerRow = this.get(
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
            const priorRow = this.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, current.current_checkpoint_id);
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
      this.run(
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
      const envChanges = this.run(
        `UPDATE environments SET current_checkpoint_id = ?, state_version = state_version + 1, updated_at = ? WHERE env_id = ? AND generation = ? AND state_version = ? AND state = 'RELEASING' AND active_operation_id = ? AND deleted_at IS NULL`,
        descriptor.checkpoint_id,
        input.now,
        attempt.env_id,
        attempt.expected_generation,
        attempt.expected_state_version,
        attempt.expected_op_id,
      );
      const opChanges = this.run(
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
      const c2Row = this.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, facts.c2.checkpoint_id);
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
      const allocationRow = this.get(`SELECT * FROM allocations WHERE allocation_id = ?`, input.allocationId);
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
      const changes = this.run(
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
      const c2Row = this.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, facts.c2.checkpoint_id);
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
        const priorCurrentRow = this.get(
          `SELECT checkpoint_id FROM checkpoints WHERE checkpoint_revision = ?`,
          facts.c2.prior_published_revision,
        );
        if (!priorCurrentRow)
          throw new EnvironmentStoreError("conflict", "RELEASED commit C2 fact references an absent prior current revision");
      }
      // Verified ownership closure (ALLOC001 truth from the same row): the
      // exact allocation is released by THIS op's recorded effect key.
      const allocationRow = this.get(`SELECT * FROM allocations WHERE allocation_id = ?`, input.allocationId);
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
      const outstanding = this.get(
        `SELECT allocation_id FROM allocations WHERE consumer_kind = 'environment' AND consumer_id = ? AND generation = ? AND state != 'released'`,
        environment.env_id, environment.generation,
      );
      if (outstanding)
        throw new EnvironmentStoreError("conflict", "ownership closure leaves an outstanding allocation");
      const envChanges = this.run(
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
      const ownerChanges = this.run(
        `UPDATE environment_runtime_owners SET ended_at = ? WHERE env_id = ? AND owner_id = ? AND ended_at IS NULL`,
        input.releasedAt,
        input.fence.envId,
        input.fence.ownerId,
      );
      if (ownerChanges !== 1)
        throw new EnvironmentStoreError("conflict", "RELEASED commit lost the live-owner CAS; zero mutation");
      const opChanges = this.run(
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
      const c2Row = this.get(`SELECT checkpoint_id FROM checkpoints WHERE op_id = ?`, input.op_id);
      if (c2Row) {
        throw new EnvironmentStoreError("conflict", "release failure restore refuses an op with a durable checkpoints row");
      }
      const opChanges = this.run(
        `UPDATE environment_operations SET phase = 'FAILED', requires_verification = 0, error = ?, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND kind = 'RELEASE' AND phase IN ('ADMITTED','RUNNING')`,
        input.error_text,
        input.now,
        input.op_id,
        input.operation_token,
        input.env_id,
      );
      const envChanges = this.run(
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
      return this.all(
        `SELECT * FROM environment_operations WHERE phase IN ('ADMITTED','RUNNING') ORDER BY created_at ASC, op_id ASC`,
      ).map((row) => Object.assign(rowToEnvironmentOperation(row), { requires_verification: true }));
    }
    return this.all(
      `SELECT o.* FROM environment_operations o JOIN environments e ON e.env_id = o.env_id WHERE e.tenant = ? AND o.phase IN ('ADMITTED','RUNNING') ORDER BY o.created_at ASC, o.op_id ASC`,
      tenant,
    ).map((row) => Object.assign(rowToEnvironmentOperation(row), { requires_verification: true }));
  }

  // -- T-002 reuse catalog ----------------------------------------------------
  // Short BEGIN IMMEDIATE transactions (same pattern as the RT003/build-op and
  // break-glass claim paths): each transaction-sensitive method re-reads the
  // current row, guards it, and mutates inside ONE transaction so the
  // publication fence cannot be split across racing calls.

  private insertReuseCatalogPublicationRow(
    fingerprint: string,
    publicationEpoch: number,
    stagingToken: string,
    outcome: ReuseCatalogPublicationOutcome,
    at: Timestamp,
  ): void {
    this.run(
      `INSERT OR IGNORE INTO reuse_catalog_publications (fingerprint, publication_epoch, staging_token, outcome, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
      fingerprint,
      publicationEpoch,
      stagingToken,
      outcome,
      at,
      at,
    );
  }

  claimReuseCatalogPublication(input: ClaimReuseCatalogPublicationInput): ClaimReuseCatalogPublicationResult {
    const record = input.record;
    if (record.state !== "FETCHING" || record.publication_epoch !== 1) {
      throw new ReuseCatalogStoreError("validation", "publication claim requires a FETCHING record at epoch 1");
    }
    if (
      typeof input.stagingToken !== "string" ||
      input.stagingToken.length < 1 ||
      input.stagingToken.length > 128 ||
      record.staging_token !== input.stagingToken
    ) {
      throw new ReuseCatalogStoreError("validation", "publication claim requires a matching bounded staging token");
    }
    return this.immediate(() => {
      const row = this.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, record.fingerprint);
      if (!row) {
        this.run(
          `INSERT INTO reuse_catalog (fingerprint, canonical_json, ecosystem, object_kind, sharing_scope, tenant_id, authority_id, size_bytes, state, verified, verification_json, admission_json, body_ref, publication_epoch, staging_token, rejection_code, reason, evicted_bytes, eviction_reason, created_at, updated_at, available_at) VALUES (?,?,?,?,?,?,?,?,?,0,NULL,?,NULL,1,?,NULL,NULL,NULL,NULL,?,?,NULL)`,
          record.fingerprint,
          record.canonical_json,
          record.ecosystem,
          record.object_kind,
          record.sharing_scope,
          record.tenant_id,
          record.authority_id,
          record.size_bytes,
          record.state,
          record.admission == null ? null : JSON.stringify(record.admission),
          input.stagingToken,
          record.created_at,
          input.now,
        );
        this.insertReuseCatalogPublicationRow(record.fingerprint, 1, input.stagingToken, "open", input.now);
        const created = this.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, record.fingerprint);
        return { kind: "created", record: rowToReuseCatalog(created as Row) };
      }
      const current = rowToReuseCatalog(row);
      if (current.canonical_json !== record.canonical_json) {
        throw new ReuseCatalogStoreError(
          "conflict",
          `reuse catalog fingerprint ${record.fingerprint} already exists with a different canonical identity`,
        );
      }
      if (current.state === "REJECTED" || current.state === "QUARANTINED") {
        throw new ReuseCatalogStoreError(
          "invalid_state",
          `reuse catalog identity is terminally ${current.state}; re-admission requires policy action`,
        );
      }
      if (current.staging_token === input.stagingToken) {
        return { kind: "replayed", record: current };
      }
      if (current.state === "EVICTED") {
        const nextEpoch = current.publication_epoch + 1;
        const changes = this.run(
          `UPDATE reuse_catalog SET state = 'FETCHING', verified = 0, verification_json = NULL, body_ref = NULL, publication_epoch = ?, staging_token = ?, rejection_code = NULL, reason = NULL, evicted_bytes = NULL, eviction_reason = NULL, available_at = NULL, updated_at = ? WHERE fingerprint = ? AND state = 'EVICTED' AND publication_epoch = ?`,
          nextEpoch,
          input.stagingToken,
          input.now,
          record.fingerprint,
          current.publication_epoch,
        );
        if (changes !== 1) {
          throw new ReuseCatalogStoreError("fence", "re-admission lost the eviction-state CAS; zero mutation");
        }
        this.insertReuseCatalogPublicationRow(record.fingerprint, nextEpoch, input.stagingToken, "open", input.now);
        const readmitted = this.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, record.fingerprint);
        return { kind: "readmitted", record: rowToReuseCatalog(readmitted as Row) };
      }
      throw new ReuseCatalogStoreError(
        "conflict",
        `a live publication (state ${current.state}, epoch ${current.publication_epoch}) already owns this reuse catalog identity`,
      );
    });
  }

  getReuseCatalogRecord(fingerprint: string): ReuseCatalogRecord | undefined {
    const row = this.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, fingerprint);
    return row ? rowToReuseCatalog(row) : undefined;
  }

  transitionReuseCatalog(input: ReuseCatalogTransitionInput): ReuseCatalogRecord {
    const allowedTo = REUSE_CATALOG_TRANSITIONS[input.from];
    if (allowedTo == null || !allowedTo.includes(input.to)) {
      throw new ReuseCatalogStoreError(
        "invalid_state",
        `reuse catalog transition ${input.from} → ${input.to} is not a legal lifecycle edge`,
      );
    }
    return this.immediate(() => {
      const row = this.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, input.fingerprint);
      if (!row) throw new ReuseCatalogStoreError("not_found", `reuse catalog identity ${input.fingerprint} is absent`);
      const current = rowToReuseCatalog(row);
      if (current.state !== input.from) {
        throw new ReuseCatalogStoreError(
          "invalid_state",
          `reuse catalog row is ${current.state}, not the required ${input.from}`,
        );
      }
      if (current.publication_epoch !== input.publicationEpoch) {
        throw new ReuseCatalogStoreError(
          "fence",
          `publication epoch ${input.publicationEpoch} does not own this identity (current ${current.publication_epoch})`,
        );
      }
      if ((current.staging_token ?? null) !== (input.stagingToken ?? null)) {
        throw new ReuseCatalogStoreError("fence", "staging token does not own this publication");
      }
      const patch = input.patch ?? {};
      let verified = current.verified;
      if (patch.verified !== undefined) verified = patch.verified;
      let bodyRef: string | null = current.body_ref;
      if (patch.body_ref !== undefined) bodyRef = patch.body_ref;
      const verificationJson =
        patch.verification !== undefined
          ? patch.verification == null
            ? null
            : JSON.stringify(patch.verification)
          : current.verification == null
            ? null
            : JSON.stringify(current.verification);
      const wantsAvailable = input.to === "AVAILABLE";
      if (wantsAvailable && (!verified || bodyRef == null)) {
        throw new ReuseCatalogStoreError(
          "validation",
          "publication to AVAILABLE requires a verified row and a confirmed body reference (fail closed)",
        );
      }
      const changes = this.run(
        `UPDATE reuse_catalog SET state = ?, verified = ?, verification_json = ?, body_ref = ?, size_bytes = COALESCE(?, size_bytes), rejection_code = ?, reason = ?, evicted_bytes = COALESCE(?, evicted_bytes), eviction_reason = COALESCE(?, eviction_reason), available_at = ?, updated_at = ? WHERE fingerprint = ? AND state = ? AND publication_epoch = ? AND staging_token IS ?${wantsAvailable ? " AND verified = 1" : ""}`,
        input.to,
        b(verified),
        verificationJson,
        bodyRef,
        patch.size_bytes ?? null,
        patch.rejection_code !== undefined ? patch.rejection_code : current.rejection_code,
        patch.reason !== undefined ? patch.reason : current.reason,
        patch.evicted_bytes ?? null,
        patch.eviction_reason ?? null,
        wantsAvailable ? input.updatedAt : current.available_at,
        input.updatedAt,
        input.fingerprint,
        input.from,
        input.publicationEpoch,
        input.stagingToken ?? null,
      );
      if (changes !== 1) {
        throw new ReuseCatalogStoreError("fence", "transition lost the epoch/token CAS; zero mutation");
      }
      const outcome = REUSE_CATALOG_TRANSITION_OUTCOMES[input.to];
      if (outcome) {
        this.run(
          `UPDATE reuse_catalog_publications SET outcome = ?, updated_at = ? WHERE fingerprint = ? AND publication_epoch = ?`,
          outcome,
          input.updatedAt,
          input.fingerprint,
          input.publicationEpoch,
        );
      }
      const updated = this.get(`SELECT * FROM reuse_catalog WHERE fingerprint = ?`, input.fingerprint);
      return rowToReuseCatalog(updated as Row);
    });
  }

  listUnfinishedReuseCatalog(): ReuseCatalogRecord[] {
    return this.all(
      `SELECT * FROM reuse_catalog WHERE state IN ('FETCHING','STAGING','VERIFIED','EVICTING') ORDER BY created_at ASC, fingerprint ASC`,
    ).map(rowToReuseCatalog);
  }

  listReuseCatalogPublications(fingerprint: string): ReuseCatalogPublicationRecord[] {
    return this.all(
      `SELECT * FROM reuse_catalog_publications WHERE fingerprint = ? ORDER BY publication_epoch ASC`,
      fingerprint,
    ).map(rowToReuseCatalogPublication);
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
      const existingOpRow = this.get(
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
      const liveExecution = this.get(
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
      const pinRow = this.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, pin);
      if (!pinRow) {
        throw new EnvironmentStoreError("conflict", "resume pin has no durable checkpoints row");
      }
      const opId = `env-op-${sha256Hex(stableStringify({ env_id: input.env_id, kind: "RESUME", request_key: input.request_key, input_hash: input.input_hash })).slice(0, 40)}`;
      const operationToken = `env-token-${sha256Hex(stableStringify({ env_id: input.env_id, op_id: opId, kind: "RESUME", request_key: input.request_key, input_hash: input.input_hash })).slice(0, 40)}`;
      this.run(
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
      const changes = this.run(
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
      const pinRow = this.get(`SELECT checkpoint_revision FROM checkpoints WHERE checkpoint_id = ?`, pin);
      if (!pinRow)
        throw new EnvironmentStoreError("conflict", "pinned checkpoint has no durable checkpoints row");
      // Revision currentness (RT003): same tenant, READY, exact manifest digest.
      const revisionRow = this.get(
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
      const allocationRow = this.get(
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
      const liveOwner = this.get(
        `SELECT owner_id FROM environment_runtime_owners WHERE env_id = ? AND ended_at IS NULL`,
        environment.env_id,
      );
      if (liveOwner)
        throw new EnvironmentStoreError("conflict", "a live owner is already attached (at most one)");
      this.run(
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
      const envChanges = this.run(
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
      const opChanges = this.run(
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
        const allocationRow = this.get(`SELECT * FROM allocations WHERE allocation_id = ?`, input.release.allocation_id);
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
      const opChanges = this.run(
        `UPDATE environment_operations SET phase = 'FAILED', requires_verification = 0, result_json = ?, error = ?, effect_ids_json = ?, updated_at = ? WHERE op_id = ? AND operation_token = ? AND env_id = ? AND kind = 'RESUME' AND phase IN ('ADMITTED','RUNNING')`,
        JSON.stringify(input.result),
        input.error_text,
        JSON.stringify(effectIds),
        input.now,
        input.op_id,
        input.operation_token,
        input.env_id,
      );
      const envChanges = this.run(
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

/**
 * Store contract (CQ03A extraction from sqlite.ts): the Store
 * persistence port plus the typed operation inputs/outputs, filters,
 * patches, fences and facts of its atomic claim/CAS/commit methods.
 * Pure type declarations — runtime behaviour (SQL, CAS, locks,
 * transactions) stays in sqlite.ts.
 */
import type {
  AcquireResult,
  BuildRequest,
  BuildSource,
  CheckpointDescriptor,
  CheckpointPublicationAttempt,
  CostBreakdown,
  DurableCheckpointBacking,
  Environment,
  EnvironmentExecution,
  EnvironmentIdleFacts,
  EnvironmentOperation,
  FixedPoolNode,
  JobFromRevisionFingerprint,
  JobFromRevisionRequest,
  JobState,
  LeaseState,
  LogEntry,
  NetworkUsage,
  NodeImageRevision,
  PlacementDecision,
  PlacementEvidence,
  RuntimeConsumerReference,
  RuntimeOwner,
  RuntimeRevisionRecord,
  Timestamp,
} from "@ecf/contracts";
import type {
  AgentRecord,
  AllocationRecord,
  ArtifactRecord,
  AssignmentRecord,
  BreakGlassObservedAllocation,
  BreakGlassRecord,
  BreakGlassState,
  CatalogRecord,
  EnforcementBindingRecord,
  EnforcementBindingStatus,
  EnvironmentPlacementRejectionRecord,
  JobRecord,
  LeaseRecord,
  NetworkUsageRecord,
  NodeImageRegistrySnapshot,
  ResourceOperationKind,
  ResourceOperationRecord,
  ResourceOperationStatus,
  RuntimeBuildOperationRecord,
  RuntimeBuildOperationState,
  WoodpeckerLeaseRow,
} from "./records.ts";
// T11 (#614): neutral reuse-catalog types resolve from the dedicated leaf —
// store-contract stays a pure-type module with no runtime edge to the
// service module (cycle-break, F0 same single definitions).
import type {
  ReuseCatalogPublicationRecord,
  ReuseCatalogRecord,
  ReuseCatalogState,
} from "./reuse-catalog-types.ts";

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

/**
 * B02 (#647): stable keyset page over leases. Every read is bounded (SQL LIMIT
 * is unconditional — the full history is never returned in one call); readers
 * continue from `next_cursor` until `has_more` is false. Order is stable
 * (created_at ASC, lease_id ASC), identical to the unfiltered listing.
 */
export interface LeasePage {
  items: LeaseRecord[];
  /** Opaque keyset cursor for the next page; null when the set is exhausted. */
  next_cursor: string | null;
  /** True when at least one more row matches beyond this page. */
  has_more: boolean;
}

export interface LeasePageQuery {
  filter?: LeaseFilter;
  /** Rows per page (clamped to the store-agreed ceiling when omitted/oversized). */
  limit?: number;
  cursor?: string | null;
}

/** One paged audit entry over terminal woodpecker leases (hot table ∪ archive). */
export interface LeaseHistoryEntry {
  lease: LeaseRecord;
  /** woodpecker side-table value; frozen into the archive row at GC time. */
  agent_name: string | null;
  /** Set once the row went through retention GC; null while still in the hot table. */
  archived_at: string | null;
}

export interface LeaseHistoryPage {
  items: LeaseHistoryEntry[];
  next_cursor: string | null;
  has_more: boolean;
}

export interface LeaseHistoryQuery {
  purpose?: string;
  limit?: number;
  cursor?: string | null;
}

/** Retention GC input: archive + delete contracts-terminal rows in ONE transaction. */
export interface LeaseTerminalArchiveInput {
  purpose: string;
  /** Only rows with updated_at <= this ISO cutoff are eligible (retention window). */
  olderThanUpdatedAt: string;
  /** Upper bound on rows archived+deleted per run (bounded work per call). */
  maxRows: number;
  archivedAt: string;
}

export interface LeaseTerminalArchiveResult {
  /** Rows moved to lease_terminal_archive and deleted from the hot table. */
  archived: number;
}


// -- M03 resource-operation journal (#657) ------------------------------------
// Typed claim/transition/readback over ONE journal table. Claim identity is
// tenant+request_key with an immutable canonical input fingerprint (replay of
// the same fingerprint returns the existing row; the same key with a different
// fingerprint is a typed conflict). Transitions are guarded
// (token+fingerprint+from-status CAS) against a frozen legal-transition set;
// OUTCOME_UNKNOWN is the typed terminal-uncertain status whose rows stay
// recoverable alongside PENDING/RUNNING. The journal never controls Cloud
// acquisition.

export interface ClaimResourceOperationInput {
  opId: string;
  tenant: string;
  requestKey: string;
  kind: ResourceOperationKind;
  inputFingerprint: string;
  operationToken: string;
  /** Canonical kind-specific journal input (stored as JSON verbatim). */
  input: unknown;
  createdAt: Timestamp;
}

export type ClaimResourceOperationResult =
  | { kind: "created"; operation: ResourceOperationRecord }
  | { kind: "replay"; operation: ResourceOperationRecord };

export interface ResourceOperationTransitionInput {
  opId: string;
  tenant: string;
  inputFingerprint: string;
  operationToken: string;
  from: ResourceOperationStatus;
  to: ResourceOperationStatus;
  output?: unknown | null;
  error?: string | null;
  updatedAt: Timestamp;
}

/** Guarded same-state metadata report for a running provider operation. */
export interface ResourceOperationOutputUpdateInput {
  opId: string;
  tenant: string;
  inputFingerprint: string;
  operationToken: string;
  expectedStatus: "RUNNING";
  /** Additive JSON object; existing keys may only be replayed identically. */
  output: Record<string, unknown>;
  updatedAt: Timestamp;
}

/** Bounded journal listing (kind/status/tenant filters; clamped limit). */
export interface ResourceOperationListQuery {
  tenant?: string;
  kind?: ResourceOperationKind;
  status?: ResourceOperationStatus;
  limit?: number;
}

/**
 * M03 atomic READY publication: the NodeImageRevision register (existing
 * node_image_revisions registry, canonical-content idempotent, optional
 * activation) and the journal's guarded terminal SUCCEEDED transition commit
 * in ONE StoreUnitOfWork transaction — a crash leaves neither a published
 * revision behind a non-terminal journal row nor a terminal row without its
 * published revision.
 */
export interface ImageReadyPublicationInput {
  opId: string;
  tenant: string;
  inputFingerprint: string;
  operationToken: string;
  from: ResourceOperationStatus;
  revision: NodeImageRevision;
  activate: boolean;
  updatedAt: Timestamp;
}

export interface ImageReadyPublicationResult {
  operation: ResourceOperationRecord;
  snapshot: NodeImageRegistrySnapshot;
}

/**
 * A03-ready success publication for the already-reserved agent_task journal kind.
 * The pointer identifies a separately persisted immutable task result, never
 * a live ZCode SQLite session or untrusted provider response body.
 * Caller must have independently verified the canonical Worker lease/epoch
 * and the result bytes before this Store-only atomic commit.
 */
export interface AgentTaskResultPointer {
  task_id: string;
  result_ref: string;
  result_sha256: string;
  result_bytes: number;
}

export interface AgentTaskSuccessPublicationInput {
  opId: string;
  tenant: string;
  inputFingerprint: string;
  operationToken: string;
  from: "RUNNING" | "OUTCOME_UNKNOWN";
  result: AgentTaskResultPointer;
  updatedAt: Timestamp;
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


// -- T-002 reuse catalog ------------------------------------------------------
// Typed inputs/outputs of the fenced catalog primitives. The store is the
// database authority: one row per identity fingerprint, canonical_json
// equality on collision, epoch+token fenced CAS transitions, and publication
// gated on the verified flag — writers bypassing the service layer fail closed
// exactly the same way.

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
  /**
   * B02 (#647): bounded stable keyset page (same ordering/filters as listLeases).
   * The autoscaler hot path pages through this instead of listLeases so a 100k
   * terminal-row backlog can never inflate a single read.
   */
  listLeasesPage(query?: LeasePageQuery): LeasePage;
  /**
   * B02 (#647): paged audit cursor over TERMINAL woodpecker leases — hot rows
   * still awaiting retention GC plus everything already in the archive — one
   * continuous (created_at, lease_id) stream. Live states are never returned.
   */
  listLeaseHistoryPage(query?: LeaseHistoryQuery): LeaseHistoryPage;
  /**
   * B02 (#647) retention GC: in ONE transaction, copy contracts-terminal
   * (Released) rows of `purpose` older than the cutoff into the archive and
   * delete them from the hot table (at most maxRows rows). Live/idempotency/
   * acquiring rows and the agent mapping of live leases are never touched;
   * rows that can still transition (Failed/Lost/…) stay until they settle.
   */
  archiveTerminalLeases(input: LeaseTerminalArchiveInput): LeaseTerminalArchiveResult;
  updateLease(leaseId: string, patch: Partial<LeaseRecord>, updatedAt?: Timestamp): LeaseRecord | undefined;
  /**
   * Live lease for an idempotent acquire replay (§17.1/AC8): states that the
   * Woodpecker scaler counts as capacity (Requested→Active). Dead states
   * (Released/Failed/Lost/…) are ignored so a retry acquires a fresh lease.
   */
  findLiveLeaseByIdempotencyKey(idempotencyKey: string, purpose: string): LeaseRecord | undefined;

  /** INSERT OR IGNORE by (job_id, seq) — duplicates/out-of-order safe. */
  insertLog(entry: LogEntry): boolean;
  /**
   * Bounded log page (T06 F-G02), ascending stable seq order: entries with
   * seq > afterSeq (all when omitted), capped at `limit` (LOG_LIST_DEFAULT_LIMIT
   * when omitted, clamped to LOG_LIST_MAX_LIMIT). Never returns the full
   * history in one call — readers continue from the last seq they received.
   */
  listLogs(jobId: string, afterSeq?: number, limit?: number): LogEntry[];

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
  /**
   * B02 (#647): agent_name for exactly the requested lease ids — bounded
   * hot-path lookup instead of loading the whole (unbounded) side table.
   */
  getAgentNamesByLease(leaseIds: readonly string[]): Map<string, string>;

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

  // -- M03 resource-operation journal (#657) -----------------------------------
  // One journal for image_build (and the reserved agent_task kind): claim by
  // tenant+request_key with an immutable canonical input fingerprint, guarded
  // typed transitions, bounded readback/recovery, and the atomic image READY
  // publication. The journal never controls Cloud acquisition.

  claimResourceOperation(input: ClaimResourceOperationInput): ClaimResourceOperationResult;
  getResourceOperation(opId: string): ResourceOperationRecord | undefined;
  getResourceOperationByRequestKey(tenant: string, requestKey: string): ResourceOperationRecord | undefined;
  transitionResourceOperation(input: ResourceOperationTransitionInput): ResourceOperationRecord;
  updateResourceOperationOutput(input: ResourceOperationOutputUpdateInput): ResourceOperationRecord;
  listResourceOperations(query?: ResourceOperationListQuery): ResourceOperationRecord[];
  /** Recoverable (non-terminal) journal rows: PENDING/RUNNING/OUTCOME_UNKNOWN. */
  listRecoverableResourceOperations(kind?: ResourceOperationKind): ResourceOperationRecord[];
  publishImageReadyOperation(input: ImageReadyPublicationInput): ImageReadyPublicationResult;
  /** One atomic agent_task result pointer + terminal SUCCEEDED CAS; no new table. */
  publishAgentTaskSuccess(input: AgentTaskSuccessPublicationInput): ResourceOperationRecord;

  commitReady(input: RuntimeReadyCommitInput): RuntimeRevisionRecord;
  insertPrebuiltReady(revision: RuntimeRevisionRecord): RuntimeRevisionRecord;
  getRevision(revisionId: string): RuntimeRevisionRecord | undefined;
  listRevisions(tenant?: string): RuntimeRevisionRecord[];
  /** CQ04: all-tenant/all-state OCI identity candidates from canonical record_json, bounded at 2. */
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
  // lives in src/reuse-catalog.ts (vocabulary/types: store/reuse-catalog-types.ts);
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

/**
 * Store record & data shapes (CQ03A extraction from sqlite.ts):
 * row/record types plus store-only bookkeeping columns. Pure type
 * declarations — no runtime code, no row codecs (those stay in
 * sqlite.ts with the SqliteStore implementation).
 */
import type {
  AgentState,
  BuildRequest,
  ComputeLease,
  Job,
  NodeImageRevision,
  Timestamp,
  WorkerLaunchPlan,
} from "@ecf/contracts";

/** Job row: contracts Job plus the scheduler's requeue-backoff marker. */
export type JobRecord = Job & { not_before: Timestamp | null };

/** Lease row: contracts ComputeLease plus durable trusted Cell-plan bookkeeping. */
export type LeaseRecord = ComputeLease & {
  ttl_seconds: number;
  deployment: string;
  purpose: string;
  cell_id?: string | null;
  cell_config_revision?: string | null;
  worker_launch_plan_revision?: string | null;
  worker_launch_plan_digest?: string | null;
  worker_launch_plan?: WorkerLaunchPlan | null;
};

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


export type EnvironmentPurgeStatus = "NONE" | "PENDING" | "DEFERRED";

// -- M03 resource-operation journal (#657) -----------------------------------
// One CP Store journal for image build create/status/list (and the reserved
// agent_task kind a later bounded task reuses). The journal records typed
// operations only — it never controls Cloud acquisition; lease/allocation
// authority stays in the existing tables and RT003's runtime_build_operations
// is untouched.

export type ResourceOperationKind = "image_build" | "agent_task";

/**
 * Typed journal statuses. PENDING/RUNNING/OUTCOME_UNKNOWN are the recoverable
 * (non-terminal) set — restart readback returns them for replay/resume;
 * OUTCOME_UNKNOWN marks a terminal-uncertain completion window (the driver
 * could not prove success or failure) and can resolve to SUCCEEDED or FAILED
 * by a guarded re-check, never silently.
 */
export type ResourceOperationStatus =
  | "PENDING"
  | "RUNNING"
  | "OUTCOME_UNKNOWN"
  | "SUCCEEDED"
  | "FAILED";

export interface ResourceOperationRecord {
  op_id: string;
  tenant: string;
  request_key: string;
  kind: ResourceOperationKind;
  /** sha256 over the canonical (key-sorted) input JSON — immutable per key. */
  input_fingerprint: string;
  operation_token: string;
  status: ResourceOperationStatus;
  /** Kind-specific canonical journal input (stored as JSON, decode is opaque). */
  input: unknown;
  /** Kind-specific terminal output (e.g. the published NodeImageRevision). */
  output: unknown | null;
  error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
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

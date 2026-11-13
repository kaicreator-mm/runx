/**
 * CQ03B: stateless Store row/primitive decoders moved verbatim from sqlite.ts.
 * Fail-closed error/null/JSON handling remains unchanged; no DatabaseSync,
 * SQL, CAS, transaction or migration authority exists in this module.
 * This module NEVER imports sqlite.ts (acyclic import graph).
 */
import {
  EcfError,
  NodeImageRevisionSchema,
  BuildRequestSchema,
  RuntimeRevisionRecordSchema,
  WorkerLaunchPlanSchema,
  specHash,
} from "@ecf/contracts";
import type {
  AcquireResult, AgentState, CostBreakdown, JobState, LeaseState, LogEntry,
  NetworkUsage, NodeImageRevision, PlacementDecision, PlacementEvidence,
  RuntimeRevisionRecord,
  WorkerLaunchPlan,
} from "@ecf/contracts";
import type {
  AgentRecord, AllocationRecord, AllocationResourceKind, AllocationState, ArtifactRecord,
  AssignmentRecord, BreakGlassRecord, BreakGlassState, EnforcementBindingRecord,
  EnforcementBindingStatus, JobRecord, LeaseRecord, NetworkUsageRecord,
  ResourceOperationKind, ResourceOperationRecord, ResourceOperationStatus,
  RuntimeBuildOperationRecord, RuntimeBuildOperationState, WoodpeckerLeaseRow,
} from "./records.ts";
import { RuntimeRevisionStoreError } from "./errors.ts";
type Row = Record<string, unknown>;

function freezeLeasePlan<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const nested of Object.values(value as unknown as Record<string, unknown>)) {
      freezeLeasePlan(nested);
    }
    Object.freeze(value);
  }
  return value;
}
export function str(row: Row, col: string): string {
  const v = row[col];
  if (typeof v !== "string") throw new EcfError("internal", `column ${col} is not a string`);
  return v;
}

export function strOrNull(row: Row, col: string): string | null {
  const v = row[col];
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") throw new EcfError("internal", `column ${col} is not a string`);
  return v;
}

export function num(row: Row, col: string): number {
  const v = row[col];
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  throw new EcfError("internal", `column ${col} is not a number`);
}

export function numOrNull(row: Row, col: string): number | null {
  const v = row[col];
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  throw new EcfError("internal", `column ${col} is not a number`);
}

export function bool(row: Row, col: string): boolean {
  return num(row, col) !== 0;
}

export function jsonOrNull<T>(row: Row, col: string): T | null {
  const v = row[col];
  if (v === null || v === undefined) return null;
  return JSON.parse(String(v)) as T;
}

export function json<T>(row: Row, col: string): T {
  const v = jsonOrNull<T>(row, col);
  if (v === null) throw new EcfError("internal", `column ${col} is null`);
  return v;
}


export function rowToJob(row: Row): JobRecord {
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

export function rowToLease(row: Row): LeaseRecord {
  const leaseId = str(row, "lease_id");
  const provider = str(row, "provider");
  const resourceClass = str(row, "resource_class") as LeaseRecord["resource_class"];
  const region = strOrNull(row, "region");
  const zone = strOrNull(row, "zone");
  const cellId = strOrNull(row, "cell_id");
  const cellConfigRevision = strOrNull(row, "cell_config_revision");
  const planRevision = strOrNull(row, "worker_launch_plan_revision");
  const planDigest = strOrNull(row, "worker_launch_plan_digest");
  let rawPlan: unknown;
  try {
    rawPlan = jsonOrNull<unknown>(row, "worker_launch_plan_json");
  } catch {
    throw new EcfError("internal", "lease WorkerLaunchPlan snapshot JSON is corrupt");
  }
  const metadata = [cellConfigRevision, planRevision, planDigest];
  let workerLaunchPlan: WorkerLaunchPlan | null = null;
  if (cellId == null) {
    if (metadata.some((value) => value != null) || rawPlan != null) {
      throw new EcfError("internal", "legacy no-Cell lease contains partial Cell launch-plan metadata");
    }
  } else {
    if (metadata.some((value) => value == null || value === "") || rawPlan == null) {
      throw new EcfError("internal", "Cell lease is missing its durable WorkerLaunchPlan snapshot metadata");
    }
    try {
      workerLaunchPlan = freezeLeasePlan(WorkerLaunchPlanSchema.parse(rawPlan));
    } catch {
      throw new EcfError("internal", "Cell lease WorkerLaunchPlan snapshot violates its schema");
    }
    const { planRevision: embeddedRevision, ...content } = workerLaunchPlan;
    if (workerLaunchPlan.leaseId !== leaseId ||
        workerLaunchPlan.cellId !== cellId ||
        (resourceClass !== "fixed_pool" && workerLaunchPlan.backend !== provider) ||
        workerLaunchPlan.topology.region !== region ||
        (workerLaunchPlan.topology.zone ?? null) !== zone ||
        workerLaunchPlan.configRevision !== cellConfigRevision ||
        embeddedRevision !== planRevision ||
        planDigest !== planRevision ||
        specHash(content) !== planDigest) {
      throw new EcfError("internal", "Cell lease WorkerLaunchPlan identity, revision or integrity digest mismatch");
    }
  }
  return {
    lease_id: leaseId,
    tenant: str(row, "tenant"),
    epoch: num(row, "epoch"),
    provider,
    account: str(row, "account"),
    resource_class: resourceClass,
    resource_id: strOrNull(row, "resource_id"),
    region,
    zone,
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
    cell_id: cellId,
    cell_config_revision: cellConfigRevision,
    worker_launch_plan_revision: planRevision,
    worker_launch_plan_digest: planDigest,
    worker_launch_plan: workerLaunchPlan,
  };
}

export function rowToAllocation(row: Row): AllocationRecord {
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

export function rowToLog(row: Row): LogEntry {
  return {
    job_id: str(row, "job_id"),
    seq: num(row, "seq"),
    stream: str(row, "stream") as LogEntry["stream"],
    text: str(row, "text"),
    at: str(row, "at"),
  };
}
export function rowToArtifact(row: Row): ArtifactRecord {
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
export function rowToEvidence(row: Row): PlacementEvidence {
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
export function rowToAgent(row: Row): AgentRecord {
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
export function rowToWoodpeckerLease(row: Row): WoodpeckerLeaseRow {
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
export function rowToNetworkUsage(row: Row): NetworkUsageRecord {
  return {
    job_id: strOrNull(row, "job_id"),
    lease_id: str(row, "lease_id"),
    external_bytes: num(row, "external_bytes"),
    internal_bytes: num(row, "internal_bytes"),
    estimated_cost: num(row, "estimated_cost"),
    updated_at: str(row, "updated_at"),
  };
}
export function rowToAssignment(row: Row): AssignmentRecord {
  return {
    lease_id: str(row, "lease_id"),
    job_id: str(row, "job_id"),
    issued_at: str(row, "issued_at"),
    delivered: bool(row, "delivered"),
  };
}

/** Payload is stored schema-parsed, so reading re-applies defaults deterministically. */
export function rowToNodeImageRevision(row: Row): NodeImageRevision {
  return NodeImageRevisionSchema.parse(json<Record<string, unknown>>(row, "payload_json"));
}
export function rowToBreakGlass(row: Row): BreakGlassRecord {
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
export function rowToEnforcementBinding(row: Row): EnforcementBindingRecord {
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


export function asString(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new RuntimeRevisionStoreError("invalid", `column ${key} is not text`);
  return value;
}

export function asNullableString(row: Row, key: string): string | null {
  const value = row[key];
  if (value == null) return null;
  if (typeof value !== "string") throw new RuntimeRevisionStoreError("invalid", `column ${key} is not text`);
  return value;
}

export function parseJson(value: unknown, label: string): unknown {
  if (typeof value !== "string") throw new RuntimeRevisionStoreError("invalid", `${label} is not JSON text`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new RuntimeRevisionStoreError("invalid", `${label} is invalid JSON`);
  }
}

export function rowToOperation(row: Row): RuntimeBuildOperationRecord {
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

export function rowToRevision(row: Row): RuntimeRevisionRecord {
  return RuntimeRevisionRecordSchema.parse(parseJson(row["record_json"], "record_json"));
}

/** M03 (#657): journal row decode — input/output stay opaque JSON payloads. */
export function rowToResourceOperation(row: Row): ResourceOperationRecord {
  return {
    op_id: str(row, "op_id"),
    tenant: str(row, "tenant"),
    request_key: str(row, "request_key"),
    kind: str(row, "kind") as ResourceOperationKind,
    input_fingerprint: str(row, "input_fingerprint"),
    operation_token: str(row, "operation_token"),
    status: str(row, "status") as ResourceOperationStatus,
    input: json<unknown>(row, "input_json"),
    output: jsonOrNull<unknown>(row, "output_json"),
    error: strOrNull(row, "error"),
    created_at: str(row, "created_at"),
    updated_at: str(row, "updated_at"),
  };
}


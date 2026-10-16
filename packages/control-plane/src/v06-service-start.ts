/**
 * v0.6 E01 — one Service START intent on the EXISTING ENV003 Environment
 * EXECUTE channel. Never create another scheduler, execution id or launcher.
 *
 * ENV003 queueExecute is only QUEUED, never proof that the agent started.
 * ENV003 binds the actual execution ID at authenticated agent poll and
 * only emits command results after true-idle/terminal. Until a separate,
 * authenticated running/health proof is present, Service is NOT READY.
 */
import type { AllocationRef, ExecutionSpec } from "@ecf/contracts";
import type { TrustedRuntimePrincipal } from "./runtime-revisions.ts";
import { V06ServiceSchema } from "../../contracts/src/v06-service.ts";
import type { V06Service } from "../../contracts/src/v06-service.ts";
import type { EnvironmentFence, SqliteStore, Store } from "./store/sqlite.ts";
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";

export interface V06ServiceStartOwner {
  ready: boolean; env_id: string; owner_id: string; generation: number;
  lease_id: string; epoch: number; agent_incarnation_id: string;
  existing_active_execution: boolean;
  stop_in_progress: boolean;
}
export interface V06ServiceStartPorts {
  /** Authoritative CP Store owner/Lease view, not an app-supplied identity. */
  observeReadyOwner: (envId: string) => Promise<V06ServiceStartOwner | null>;
}
export type V06ServiceStartDisposition =
  | { state: "QUEUED"; intent_id: string }
  | { state: "BLOCKED" | "AMBIGUOUS"; reason: string };

/** Production read-side adapter: queries actual ENV002/Store rows and rejects
 * fixed pool/unknown Lease until the Service's required Lease+epoch is known.
 */
export function createV06StoreServiceStartPorts(
  store: Pick<Store, "getEnvironment" | "getEnvironmentOwner" | "listEnvironmentHistory">,
  principal: TrustedRuntimePrincipal,
): V06ServiceStartPorts {
  return {
    async observeReadyOwner(envId) {
      const env = store.getEnvironment(envId);
      if (env == null || env.tenant !== principal.tenant || env.state !== "READY" ||
          env.current_owner_id == null) return null;
      const owner = store.getEnvironmentOwner(env.current_owner_id);
      if (owner == null || owner.ended_at != null ||
          owner.env_id !== env.env_id || owner.generation !== env.generation ||
          owner.allocation.kind !== "lease") return null;
      const history = store.listEnvironmentHistory(envId, 100);
      const active = history.executions.some(e => e.status !== "TERMINAL");
      const otherOperation = env.active_operation_id != null &&
        history.operations.some(op => op.op_id === env.active_operation_id && op.kind !== "EXECUTE");
      return {
        ready: true, env_id: env.env_id, owner_id: owner.owner_id,
        generation: owner.generation,
        lease_id: owner.allocation.lease_id, epoch: owner.allocation.epoch,
        agent_incarnation_id: owner.agent_incarnation_id,
        existing_active_execution: active,
        stop_in_progress: otherOperation,
      };
    },
  };
}

export async function startV06ExistingEnvironmentService(input: {
  service: V06Service;
  tenant: string;
  principal: TrustedRuntimePrincipal;
  /** ENV002 already claimed this exact EXECUTE op. The registry validates it. */
  fence: EnvironmentFence;
  allocation: AllocationRef;
  execution_spec: ExecutionSpec;
  expected_lease_id: string;
  expected_epoch: number;
  control_key: string;
  now: () => string;
}, deps: {
  registry: Pick<EnvironmentAgentRegistry, "queueExecute">;
  store: Pick<SqliteStore, "createV06ProductRecord" | "compareAndSwapV06ProductRecord">;
  ports: V06ServiceStartPorts;
}): Promise<V06ServiceStartDisposition> {
  const s = V06ServiceSchema.parse(input.service);
  if (s.desired_state !== "RUNNING" || s.execution_id != null ||
      s.observed_health !== "UNKNOWN" || s.environment_id !== input.fence.envId ||
      input.tenant !== input.principal.tenant || input.fence.ownerId == null ||
      input.allocation.kind !== "lease" ||
      input.allocation.lease_id !== input.expected_lease_id ||
      input.allocation.epoch !== input.expected_epoch) {
    return { state: "BLOCKED", reason: "Service is not eligible for existing EXECUTE admission" };
  }
  const owner = await deps.ports.observeReadyOwner(s.environment_id);
  if (owner == null || !owner.ready || owner.existing_active_execution ||
      owner.stop_in_progress !== false ||
      owner.env_id !== s.environment_id || owner.owner_id !== input.fence.ownerId ||
      owner.generation !== input.fence.generation ||
      owner.lease_id !== input.expected_lease_id ||
      owner.epoch !== input.expected_epoch ||
      owner.agent_incarnation_id.length === 0) {
    return { state: "BLOCKED", reason: "READY Environment owner, Lease, or idle status unavailable" };
  }
  const selector = {
    effective_tenant: input.tenant,
    record_kind: "effect_receipt" as const,
    record_id: `service-start:${s.service_id}`,
  };
  const payload = {
    service_id: s.service_id, environment_id: s.environment_id,
    owner_id: owner.owner_id, generation: owner.generation,
    lease_id: owner.lease_id, epoch: owner.epoch,
    agent_incarnation_id: owner.agent_incarnation_id,
    control_key: input.control_key, oci_runtime_revision_ref: s.oci_runtime_revision_ref,
  };
  let record: ReturnType<typeof deps.store.createV06ProductRecord>;
  try {
    record = deps.store.createV06ProductRecord({
      ...selector, state: "ADMITTED", payload, create_request_key: input.control_key,
      created_at: input.now(), updated_at: input.now(),
    });
  } catch {
    return { state: "BLOCKED", reason: "Service start key or owner conflict" };
  }
  if (record.revision !== 1 || record.state !== "ADMITTED") {
    return { state: "AMBIGUOUS", reason: "prior start requires currentness reconciliation" };
  }
  try {
    deps.store.compareAndSwapV06ProductRecord({
      ...selector, expected_revision: 1, next_state: "CLAIMED",
      next_payload: payload, updated_at: input.now(),
    });
  } catch {
    return { state: "AMBIGUOUS", reason: "concurrent Service start already claimed" };
  }
  try {
    // ENV003 is the sole execution-ID and agent delivery authority.
    // DO NOT call EnvironmentService.admitExecution here: ENV003.bindDelivery
    // does so at agent poll, with status ACCEPTED, after strong owner checks.
    const intentId = deps.registry.queueExecute({
      principal: input.principal, fence: input.fence,
      allocation: input.allocation, spec: input.execution_spec,
      v06ServiceId: s.service_id,
    });
    // Persist the actual Service read model, never a second execution ID.
    // Authenticated Agent running evidence may only transition this exact
    // QUEUED Service; missing/journal-only state is never ingress-ready.
    deps.store.createV06ProductRecord({
      effective_tenant: input.tenant, record_kind: "service",
      record_id: s.service_id, state: "QUEUED", payload: s,
      create_request_key: input.control_key,
      created_at: input.now(), updated_at: input.now(),
    });
    deps.store.compareAndSwapV06ProductRecord({
      ...selector, expected_revision: 2, next_state: "QUEUED",
      next_payload: { ...payload, intent_id: intentId }, updated_at: input.now(),
    });
    // QUEUED ≠ STARTED ≠ Service health/route readiness.
    return { state: "QUEUED", intent_id: intentId };
  } catch {
    // The node may already have picked up the intent or the queue may have
    // survived an interrupted outcome. Never auto-submit a second EXECUTE.
    return { state: "AMBIGUOUS", reason: "existing ENV003 queue outcome uncertain after durable claim" };
  }
}

/** Separate positive Agent RUNNING evidence required; queue delivery and
 * ENV002 ACCEPTED are never enough to make a Service externally READY.
 */
export function admitV06ServiceRunningEvidence(input: {
  service: V06Service;
  observed_execution_id: string;
  observed_owner_id: string;
  observed_generation: number;
  observed_lease_id: string;
  observed_epoch: number;
  observed_agent_incarnation_id: string;
  live_container_and_gate_verified: boolean;
  agent_evidence_current: boolean;
}): boolean {
  const s = input.service;
  return s.desired_state === "RUNNING" && s.observed_health === "READY" &&
    s.execution_id != null && s.execution_id === input.observed_execution_id &&
    s.owner_id === input.observed_owner_id &&
    s.generation === input.observed_generation &&
    s.admitted_owner_lease_id === input.observed_lease_id &&
    s.admitted_owner_epoch === input.observed_epoch &&
    s.agent_incarnation_id === input.observed_agent_incarnation_id &&
    input.live_container_and_gate_verified && input.agent_evidence_current;
}

/** Release owner must consume this alongside actual ENV002/CHK002 idle facts.
 * Pure predicate by itself does NOT publish or release any allocation.
 */
export function admitV06ServiceSaveOrRelease(input: {
  service: V06Service;
  execution_status: "STARTED" | "TERMINAL" | "AMBIGUOUS";
  owned_descendants_reaped: boolean;
  owned_container_reaped: boolean;
  gate_torn_down: boolean;
  exact_current_owner: boolean;
}): boolean {
  return input.service.observed_health === "STOPPED" &&
    input.execution_status === "TERMINAL" && input.exact_current_owner &&
    input.owned_descendants_reaped && input.owned_container_reaped && input.gate_torn_down;
}

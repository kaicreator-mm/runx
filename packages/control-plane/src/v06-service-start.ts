/**
 * v0.6 E01 follow-on — start one long-running Service on an existing READY
 * Environment EXECUTE owner. Does NOT allocate/schedule/launch a new runtime.
 *
 * STARTED is an accepted active command, not terminal health or true idle.
 * A durable K01 claim stops retries from causing a second process on
 * uncertain agent acknowledgment. Save/Release remains fenced until proven
 * exact execution teardown and true idle.
 */
import type { ExecutionSpec } from "@ecf/contracts";
import type { TrustedRuntimePrincipal } from "./runtime-revisions.ts";
import { V06ServiceSchema } from "../../contracts/src/v06-service.ts";
import type { V06Service } from "../../contracts/src/v06-service.ts";
import type { EnvironmentFence, SqliteStore } from "./store/sqlite.ts";
import type { EnvironmentService } from "./environments.ts";

export interface V06ServiceStartOwner {
  ready: boolean;
  env_id: string;
  owner_id: string;
  generation: number;
  lease_id: string;
  epoch: number;
  agent_incarnation_id: string;
  existing_active_execution: boolean;
  stop_in_progress: boolean;
}
export interface V06ServiceStartPorts {
  observeReadyOwner: (envId: string) => Promise<V06ServiceStartOwner | null>;
  dispatchExistingExecute: (input: {
    execution_id: string; env_id: string; owner_id: string; generation: number;
    agent_incarnation_id: string; lease_id: string; epoch: number;
  }) => Promise<"STARTED" | "AMBIGUOUS" | "UNAVAILABLE">;
}
export type V06ServiceStartDisposition =
  | { state: "STARTED"; execution_id: string }
  | { state: "BLOCKED" | "AMBIGUOUS"; reason: string };

export async function startV06ExistingEnvironmentService(input: {
  service: V06Service;
  tenant: string;
  principal: TrustedRuntimePrincipal;
  fence: EnvironmentFence;
  execution_spec: ExecutionSpec;
  expected_lease_id: string;
  expected_epoch: number;
  control_key: string;
  now: () => string;
}, deps: {
  environments: Pick<EnvironmentService, "admitExecution">;
  store: Pick<SqliteStore, "createV06ProductRecord" | "compareAndSwapV06ProductRecord">;
  ports: V06ServiceStartPorts;
}): Promise<V06ServiceStartDisposition> {
  const s = V06ServiceSchema.parse(input.service);
  if (s.desired_state !== "RUNNING" || s.execution_id != null ||
      s.observed_health !== "UNKNOWN" || s.environment_id !== input.fence.envId ||
      input.tenant !== input.principal.tenant || input.fence.ownerId == null) {
    return { state: "BLOCKED", reason: "service is not eligible for one fresh EXECUTE" };
  }
  const owner = await deps.ports.observeReadyOwner(s.environment_id);
  if (owner == null || !owner.ready || owner.existing_active_execution || owner.stop_in_progress !== false ||
      owner.env_id !== s.environment_id || owner.owner_id !== input.fence.ownerId ||
      owner.generation !== input.fence.generation ||
      owner.lease_id !== input.expected_lease_id ||
      owner.epoch !== input.expected_epoch ||
      owner.agent_incarnation_id.length === 0) {
    return { state: "BLOCKED", reason: "READY Environment current owner unavailable or busy" };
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
  // The K01 record pins exact owner and request before any agent effect.
  let record: ReturnType<typeof deps.store.createV06ProductRecord>;
  try {
    record = deps.store.createV06ProductRecord({
      ...selector, state: "ADMITTED", payload, create_request_key: input.control_key,
      created_at: input.now(), updated_at: input.now(),
    });
  } catch {
    return { state: "BLOCKED", reason: "service start key or owner conflict" };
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
    return { state: "AMBIGUOUS", reason: "another owner has claimed execution" };
  }
  try {
    // ENV002 is the sole durable EXECUTE identity. STARTED is nonterminal.
    const execution = deps.environments.admitExecution(input.principal, input.fence, {
      agentIncarnationId: owner.agent_incarnation_id,
      spec: input.execution_spec, status: "STARTED",
    });
    const dispatch = await deps.ports.dispatchExistingExecute({
      execution_id: execution.execution_id, env_id: s.environment_id,
      owner_id: owner.owner_id, generation: owner.generation,
      agent_incarnation_id: owner.agent_incarnation_id,
      lease_id: owner.lease_id, epoch: owner.epoch,
    });
    const nextState = dispatch === "STARTED" ? "STARTED" : "AMBIGUOUS";
    deps.store.compareAndSwapV06ProductRecord({
      ...selector, expected_revision: 2, next_state: nextState,
      next_payload: { ...payload, execution_id: execution.execution_id },
      updated_at: input.now(),
    });
    return dispatch === "STARTED"
      ? { state: "STARTED", execution_id: execution.execution_id }
      : { state: "AMBIGUOUS", reason: "existing agent EXECUTE outcome not proven" };
  } catch {
    // External EXECUTE may have started. Do not resubmit the command or
    // free/save an Environment without exact teardown + idle proof.
    return { state: "AMBIGUOUS", reason: "execution outcome after durable claim uncertain" };
  }
}

/** Existing Save/Release owner must consume these facts, not just STOP ack. */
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

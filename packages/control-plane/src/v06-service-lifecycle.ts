/**
 * E01 — actual Service state bridge for the existing ENV003 authenticated
 * command channel and RES001 Release owner. No new scheduler or allocator.
 *
 * Caller MUST be existing agent-token-verifying ENV003 ingress, not HTTP/MCP
 * request JSON. X01 must register that ingress/route. The evidence is still
 * checked against current Store/Lease/agent-incarnation at time of receipt.
 */
import { z } from "zod";
import { V06ServiceSchema } from "../../contracts/src/v06-service.ts";
import type { V06Service } from "../../contracts/src/v06-service.ts";
import type { AgentTokenPayload } from "@ecf/contracts";
import type { Store, SqliteStore } from "./store/sqlite.ts";
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";
import type { ReleaseOrchestrationService, ReleaseRequest, ReleaseOutcome } from "./release-orchestration.ts";
import { admitV06ServiceRunningEvidence, admitV06ServiceSaveOrRelease } from "./v06-service-start.ts";
import { stopV06ServiceOnce } from "./v06-service-control.ts";
import type { V06ServiceControlPorts, V06StopDisposition } from "./v06-service-control.ts";
import type { V06ServiceExecutionControl } from "../../contracts/src/v06-service.ts";

/** Authenticated ENV003 wire payload; no caller-supplied extra authority. */
export const V06RunningEvidenceSchema = z.object({
  service_id: z.string().min(1).max(128),
  env_id: z.string().min(1).max(128),
  execution_id: z.string().min(1).max(128),
  owner_id: z.string().min(1).max(128),
  generation: z.number().int().positive(),
  lease_id: z.string().min(1).max(128),
  epoch: z.number().int().positive(),
  agent_incarnation_id: z.string().min(1).max(128),
  workload_container_id: z.string().min(1).max(256),
  enforcer_id: z.string().min(1).max(128),
  checked_at: z.string().datetime({ offset: true }),
  live_container_and_gate_verified: z.literal(true),
}).strict();

export interface V06RunningEvidence {
  service_id: string; env_id: string; execution_id: string;
  owner_id: string; generation: number; lease_id: string; epoch: number;
  agent_incarnation_id: string; workload_container_id: string;
  enforcer_id: string; checked_at: string;
  live_container_and_gate_verified: true;
}
type StoreRead = Pick<Store,
  "getEnvironment" | "getEnvironmentOwner" | "listEnvironmentHistory">;
type ProductStore = Pick<SqliteStore,
  "getV06ProductRecord" | "compareAndSwapV06ProductRecord">;

/** A positive Agent report only marks READY after exact currentness proof.
 * No publication if Service is STOPPING, no active ENV003 execution, or an
 * agent token with a different lease/epoch/incarnation.
 */
export function acceptV06AuthenticatedServiceRunning(input: {
  proof: V06RunningEvidence;
  token: AgentTokenPayload;
  tenant: string;
  now: () => string;
}, deps: {
  store: StoreRead & ProductStore;
  registry: Pick<EnvironmentAgentRegistry, "listLiveEnvironmentAgents">;
}): { state: "READY"; revision: number } | { state: "DENIED"; reason: string } {
  const p = input.proof;
  const nowMs = Date.parse(input.now()), proofMs = Date.parse(p.checked_at);
  if (!Number.isFinite(proofMs) || !Number.isFinite(nowMs) ||
      Math.abs(nowMs-proofMs) > 15_000 || p.live_container_and_gate_verified !== true ||
      input.token.lease_id !== p.lease_id || input.token.epoch !== p.epoch) {
    return { state: "DENIED", reason: "authenticated recent Agent proof unavailable" };
  }
  const env = deps.store.getEnvironment(p.env_id);
  if (env == null || env.tenant !== input.tenant || env.state !== "READY" ||
      env.current_owner_id !== p.owner_id || env.generation !== p.generation) {
    return { state: "DENIED", reason: "Environment stale or foreign" };
  }
  const owner = deps.store.getEnvironmentOwner(p.owner_id);
  if (owner == null || owner.ended_at != null ||
      owner.agent_incarnation_id !== p.agent_incarnation_id ||
      owner.env_id !== p.env_id || owner.generation !== p.generation ||
      owner.node_id !== input.token.agent_id ||
      owner.allocation.kind !== "lease" ||
      owner.allocation.lease_id !== p.lease_id ||
      owner.allocation.epoch !== p.epoch ||
      owner.enforcer_id !== p.enforcer_id) {
    return { state: "DENIED", reason: "Lease, incumbent Agent or enforcer stale" };
  }
  if (!deps.registry.listLiveEnvironmentAgents().some(a =>
    a.agent_id === input.token.agent_id && a.agent_incarnation_id === p.agent_incarnation_id)) {
    return { state: "DENIED", reason: "agent incarnation not authenticated as live" };
  }
  const active = deps.store.listEnvironmentHistory(p.env_id, 100).executions
    .find(e => e.execution_id === p.execution_id &&
      (e.status === "ACCEPTED" || e.status === "STARTED") &&
      e.owner_id === p.owner_id && e.generation === p.generation &&
      e.agent_incarnation_id === p.agent_incarnation_id);
  if (active == null) return { state: "DENIED", reason: "no active ENV003 EXECUTE" };
  // #536 intent binding: an ENV003 execution id alone is not Service
  // authority — any other EXECUTE on this Environment may be STARTED. The
  // Service START paths persist a durable receipt identifying exactly the
  // queued ENV003 intent (`execute:<op_id>`); match the initial admission
  // receipt and the per-replacement-Lease re-admission receipt, and require
  // the receipt's exact owner/lease/epoch/incarnation to be current.
  const intentId = `execute:${active.op_id}`;
  const receipts = [
    `service-start:${p.service_id}`,
    `service-start:${p.service_id}:${p.lease_id}`,
  ];
  const bound = receipts.some(record_id => {
    const receipt = deps.store.getV06ProductRecord({
      effective_tenant: input.tenant, record_kind: "effect_receipt", record_id,
    });
    if (receipt?.state !== "QUEUED" || receipt.payload == null ||
        typeof receipt.payload !== "object" || Array.isArray(receipt.payload)) return false;
    const r = receipt.payload as Record<string, unknown>;
    return r.service_id === p.service_id &&
      r.environment_id === p.env_id &&
      r.intent_id === intentId &&
      r.owner_id === p.owner_id && r.generation === p.generation &&
      r.lease_id === p.lease_id && r.epoch === p.epoch &&
      r.agent_incarnation_id === p.agent_incarnation_id;
  });
  if (!bound) return { state: "DENIED", reason: "ENV003 EXECUTE is not bound to this Service START intent" };
  const selector = { effective_tenant: input.tenant, record_kind: "service" as const, record_id: p.service_id };
  const prior = deps.store.getV06ProductRecord(selector);
  if (prior == null || prior.state !== "QUEUED") {
    return { state: "DENIED", reason: "Service not awaiting authenticated running evidence" };
  }
  const parsed = V06ServiceSchema.safeParse(prior.payload);
  if (!parsed.success || parsed.data.service_id !== p.service_id ||
      parsed.data.environment_id !== p.env_id ||
      parsed.data.desired_state !== "RUNNING" || parsed.data.execution_id != null) {
    return { state: "DENIED", reason: "Service projection no longer matches" };
  }
  const ready: V06Service = {
    ...parsed.data, observed_health: "READY",
    execution_id: p.execution_id, owner_id: p.owner_id, generation: p.generation,
    admitted_owner_lease_id: p.lease_id, admitted_owner_epoch: p.epoch,
    agent_incarnation_id: p.agent_incarnation_id,
  };
  if (!admitV06ServiceRunningEvidence({
    service: ready, observed_execution_id: p.execution_id,
    observed_owner_id: p.owner_id, observed_generation: p.generation,
    observed_lease_id: p.lease_id, observed_epoch: p.epoch,
    observed_agent_incarnation_id: p.agent_incarnation_id,
    live_container_and_gate_verified: true, agent_evidence_current: true,
  })) return { state: "DENIED", reason: "running evidence is inconsistent" };
  try {
    const saved = deps.store.compareAndSwapV06ProductRecord({
      ...selector, expected_revision: prior.revision,
      next_state: "READY", next_payload: ready, updated_at: input.now(),
    });
    return { state: "READY", revision: saved.revision };
  } catch {
    return { state: "DENIED", reason: "concurrent Service transition" };
  }
}

/** Bridge to actual existing RES001 release (Save Tx1/Tx2 + exact allocator
 * release). Requires Store-owned latest true-idle ENV003 proof; no caller may
 * substitute arbitrary idle booleans or invoke Release merely from STOP ack.
 */
export async function releaseV06StoppedService(input: {
  service_id: string; tenant: string;
  request: ReleaseRequest;
  stop_control_key: string;
}, deps: {
  store: StoreRead & ProductStore;
  release: Pick<ReleaseOrchestrationService, "release">;
}): Promise<
  | { state: "BLOCKED"; reason: string }
  | { state: "RELEASE_ATTEMPTED"; result: ReleaseOutcome }
> {
  const selector = { effective_tenant: input.tenant, record_kind: "service" as const, record_id: input.service_id };
  const rec = deps.store.getV06ProductRecord(selector);
  const svc = rec == null ? null : V06ServiceSchema.safeParse(rec.payload);
  if (rec == null || svc == null || !svc.success ||
      svc.data.service_id !== input.service_id ||
      svc.data.environment_id !== input.request.env_id ||
      input.request.tenant !== input.tenant ||
      input.request.principal.tenant !== input.tenant ||
      svc.data.execution_id == null || svc.data.owner_id == null ||
      rec.state !== "STOPPED" || svc.data.observed_health !== "STOPPED") {
    return { state: "BLOCKED", reason: "Service not verified stopped/current" };
  }
  const stop = deps.store.getV06ProductRecord({
    effective_tenant: input.tenant, record_kind: "effect_receipt",
    record_id: `service-stop:${input.stop_control_key}`,
  });
  const stopData = stop?.payload;
  if (stop?.state !== "STOPPED" || stopData == null ||
      typeof stopData !== "object" ||
      (stopData as Record<string, unknown>).service_id !== svc.data.service_id ||
      (stopData as Record<string, unknown>).execution_id !== svc.data.execution_id) {
    return { state: "BLOCKED", reason: "no durable exact Service STOP receipt" };
  }
  const env = deps.store.getEnvironment(svc.data.environment_id);
  const owner = deps.store.getEnvironmentOwner(svc.data.owner_id);
  if (env == null || owner == null || env.tenant !== input.tenant ||
      env.state !== "READY" || env.current_owner_id !== svc.data.owner_id ||
      env.generation !== svc.data.generation ||
      owner.ended_at != null || owner.owner_id !== svc.data.owner_id ||
      owner.agent_incarnation_id !== svc.data.agent_incarnation_id ||
      owner.allocation.kind !== "lease" ||
      owner.allocation.lease_id !== svc.data.admitted_owner_lease_id ||
      owner.allocation.epoch !== svc.data.admitted_owner_epoch ||
      env.generation !== input.request.expected_generation ||
      env.state_version !== input.request.expected_state_version) {
    return { state: "BLOCKED", reason: "release owner/Lease/current state drift" };
  }
  const exact = deps.store.listEnvironmentHistory(env.env_id, 100).executions
    .find(e => e.execution_id === svc.data.execution_id &&
      e.owner_id === owner.owner_id && e.generation === env.generation &&
      e.agent_incarnation_id === owner.agent_incarnation_id);
  const output = exact?.result;
  const idle = output != null && typeof output === "object"
    ? (output as Record<string, unknown>).idle : null;
  const facts = idle != null && typeof idle === "object"
    ? idle as Record<string, unknown> : {};
  if (exact == null || !admitV06ServiceSaveOrRelease({
    service: svc.data,
    execution_status: exact.status === "TERMINAL" ? "TERMINAL"
      : exact.status === "AMBIGUOUS" ? "AMBIGUOUS" : "STARTED",
    owned_descendants_reaped: facts.owned_descendants_reaped === true,
    owned_container_reaped: facts.owned_container_reaped === true,
    gate_torn_down: facts.gate_torn_down === true,
    exact_current_owner: true,
  })) return { state: "BLOCKED", reason: "ENV003 exact true-idle teardown unavailable" };
  // Only this already-audited RES001 service may perform Save + Release.
  return { state: "RELEASE_ATTEMPTED", result: await deps.release.release(input.request) };
}

/** Publish STOPPED only after exact ingress revocation, agent teardown and
 * durable existing STOP receipt. Unknown remains AMBIGUOUS, not idle.
 */
export async function stopAndPersistV06Service(input: {
  service: V06Service;
  control: V06ServiceExecutionControl;
  tenant: string; now: () => string;
}, deps: {
  store: ProductStore & Pick<SqliteStore, "createV06ProductRecord">;
  ports: V06ServiceControlPorts;
}): Promise<V06StopDisposition> {
  const selector = {
    effective_tenant: input.tenant,
    record_kind: "service" as const,
    record_id: input.service.service_id,
  };
  const prior = deps.store.getV06ProductRecord(selector);
  const parsed = prior == null ? null : V06ServiceSchema.safeParse(prior.payload);
  if (prior == null || parsed == null || !parsed.success ||
      prior.state !== "READY" ||
      parsed.data.execution_id !== input.control.execution_id ||
      parsed.data.owner_id !== input.control.owner_id ||
      parsed.data.generation !== input.control.generation ||
      parsed.data.admitted_owner_lease_id !== input.control.lease_id ||
      parsed.data.admitted_owner_epoch !== input.control.epoch ||
      parsed.data.agent_incarnation_id !== input.control.agent_incarnation_id) {
    return { state: "BLOCKED", reason: "Service not current for exact stop" };
  }
  const result = await stopV06ServiceOnce({
    service: parsed.data, control: input.control,
    effective_tenant: input.tenant, now: input.now,
  }, deps.ports, deps.store);
  if (result.state !== "STOPPED") return result;
  try {
    deps.store.compareAndSwapV06ProductRecord({
      ...selector, expected_revision: prior.revision,
      next_state: "STOPPED",
      next_payload: { ...parsed.data, desired_state: "STOPPED", observed_health: "STOPPED" },
      updated_at: input.now(),
    });
  } catch {
    return { state: "AMBIGUOUS", reason: "STOP confirmed but Service status CAS ambiguous" };
  }
  return result;
}

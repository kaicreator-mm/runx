/**
 * CJ6 B1b: a QUEUED Service must NEVER become READY merely because
 * ENV003 accepted/queued an EXECUTE. Requires an authenticated live Agent
 * observation + current CP Environment/Lease owner and persisted CAS.
 *
 * This is a composable publisher port only. It does not mint evidence, replace
 * ENV003 result auth or imply the production Agent reports RUNNING today.
 */
import { V06ServiceSchema } from "../../contracts/src/v06-service.ts";
import type { V06Service } from "../../contracts/src/v06-service.ts";
import type { SqliteStore } from "./store/sqlite.ts";
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";

interface Identity {
  service_id: string;
  env_id: string;
  execution_id: string;
  owner_id: string;
  generation: number;
  lease_id: string;
  epoch: number;
  agent_incarnation_id: string;
}
interface VerifiedAgentRunning extends Identity {
  actual_manifest_digest: string;
  /** Observed via authenticated Agent channel and verified Docker Inspect. */
  workload_container_running: true;
  /** Actual enforcing gate readback for the same owner/namespace. */
  gate_enforcing: true;
  observed_at: string;
}
export type V06ServiceReadyPublisherDisposition =
  | { state: "PUBLISHED"; service_id: string; execution_id: string }
  | { state: "NOT_READY"; reason: string }
  | { state: "AMBIGUOUS"; reason: string };

export function createV06ServiceRunningPublisher(deps: {
  store: Pick<SqliteStore,
    "getV06ProductRecord" | "compareAndSwapV06ProductRecord" |
    "getEnvironment" | "getEnvironmentOwner" | "listEnvironmentHistory">;
  registry: Pick<EnvironmentAgentRegistry, "listLiveEnvironmentAgents">;
  /** Only an authenticated ENV003 agent evidence bridge may implement this. */
  readVerifiedAgentRunning: (identity: Identity) => Promise<VerifiedAgentRunning | null>;
  now: () => string;
}) {
  return async (input: { effective_tenant: string; service_id: string }): Promise<V06ServiceReadyPublisherDisposition> => {
    const selector = {
      effective_tenant: input.effective_tenant, record_kind: "service" as const,
      record_id: input.service_id,
    };
    const record = deps.store.getV06ProductRecord(selector);
    if (record == null || record.state !== "QUEUED") {
      return { state: "NOT_READY", reason: "no admitted queued Service" };
    }
    const parsed = V06ServiceSchema.safeParse(record.payload);
    if (!parsed.success || parsed.data.service_id !== input.service_id ||
        parsed.data.desired_state !== "RUNNING" || parsed.data.observed_health !== "UNKNOWN" ||
        parsed.data.execution_id != null) {
      return { state: "NOT_READY", reason: "Service record is not a queued running intent" };
    }
    const s = parsed.data;
    const observe = () => {
      const env = deps.store.getEnvironment(s.environment_id);
      if (env == null || env.tenant !== input.effective_tenant || env.state !== "READY" ||
          env.revision_id !== s.oci_runtime_revision_ref || env.current_owner_id == null) return null;
      const owner = deps.store.getEnvironmentOwner(env.current_owner_id);
      if (owner == null || owner.ended_at != null || owner.env_id !== env.env_id ||
          owner.generation !== env.generation || owner.allocation.kind !== "lease") return null;
      const history = deps.store.listEnvironmentHistory(env.env_id, 100);
      const running = history.executions.filter(e => e.status === "STARTED" &&
        e.owner_id === owner.owner_id && e.generation === owner.generation &&
        e.agent_incarnation_id === owner.agent_incarnation_id);
      if (running.length !== 1) return null;
      const alive = deps.registry.listLiveEnvironmentAgents().some(agent =>
        agent.agent_id === owner.node_id &&
        agent.agent_incarnation_id === owner.agent_incarnation_id);
      if (!alive) return null;
      return {
        service_id: s.service_id, env_id: s.environment_id,
        execution_id: running[0]!.execution_id, owner_id: owner.owner_id,
        generation: owner.generation, lease_id: owner.allocation.lease_id,
        epoch: owner.allocation.epoch, agent_incarnation_id: owner.agent_incarnation_id,
        actual_manifest_digest: owner.actual_digest,
      };
    };
    let expected: ReturnType<typeof observe>;
    try { expected = observe(); }
    catch { return { state: "NOT_READY", reason: "authoritative CP read unavailable" }; }
    if (expected == null) {
      return { state: "NOT_READY", reason: "no current running ENV003 execution owner" };
    }
    let agent: VerifiedAgentRunning | null;
    try { agent = await deps.readVerifiedAgentRunning(expected); }
    catch { return { state: "NOT_READY", reason: "authenticated Agent evidence unavailable" }; }
    const observedAt = agent == null ? NaN : Date.parse(agent.observed_at);
    const nowAt = Date.parse(deps.now());
    if (agent == null || agent.workload_container_running !== true || agent.gate_enforcing !== true ||
        agent.actual_manifest_digest !== expected.actual_manifest_digest ||
        !Number.isFinite(observedAt) || !Number.isFinite(nowAt) ||
        observedAt > nowAt || nowAt - observedAt > 15_000) {
      return { state: "NOT_READY", reason: "qualified runtime running proof missing" };
    }
    for (const key of ["service_id","env_id","execution_id","owner_id","generation",
                       "lease_id","epoch","agent_incarnation_id"] as const) {
      if (agent[key] !== expected[key]) {
        return { state: "NOT_READY", reason: "Agent observation has stale owner identity" };
      }
    }
    // Exact live-owner recheck after the awaited Agent call; K01 CAS fences
    // concurrent Service STOP/route projection. G01 per-request ingress check
    // is still mandatory to detect owner drift after publication.
    let fresh: ReturnType<typeof observe>;
    try { fresh = observe(); }
    catch { return { state: "NOT_READY", reason: "CP recheck unavailable" }; }
    if (fresh == null) return { state: "NOT_READY", reason: "owner changed before publication" };
    for (const key of ["service_id","env_id","execution_id","owner_id","generation",
                       "lease_id","epoch","agent_incarnation_id","actual_manifest_digest"] as const) {
      if (fresh[key] !== expected[key]) return { state: "NOT_READY", reason: "owner changed before publication" };
    }
    const ready: V06Service = V06ServiceSchema.parse({
      ...s, execution_id: expected.execution_id, owner_id: expected.owner_id,
      generation: expected.generation, admitted_owner_lease_id: expected.lease_id,
      admitted_owner_epoch: expected.epoch, agent_incarnation_id: expected.agent_incarnation_id,
      observed_health: "READY",
    });
    try {
      const written = deps.store.compareAndSwapV06ProductRecord({
        ...selector, expected_revision: record.revision,
        next_state: "READY", next_payload: ready, updated_at: deps.now(),
      });
      if (written.state !== "READY") return { state: "AMBIGUOUS", reason: "ready CAS not confirmed" };
      return { state: "PUBLISHED", service_id: s.service_id, execution_id: expected.execution_id };
    } catch {
      return { state: "AMBIGUOUS", reason: "concurrent Service publication or STOP" };
    }
  };
}

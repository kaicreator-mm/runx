/**
 * CJ7 bounded Exposure publication: the CP owns route eligibility, not the
 * operator's tunnel/TLS process. A successful provider ensure is NOT enough:
 * owner/lease/agent must be current both before and after the side effect.
 *
 * This is a trusted CP composition port, not an HTTP/MCP command handler.
 * Plan and target are supplied once by an operator-controlled approved policy.
 * An interrupted ensure remains PREPARING: no replay of external effects.
 */
import {
  V06ServiceSchema, V06ExposureRoutePlanSchema, V06ExposureRouteReceiptSchema,
} from "../../contracts/src/v06-service.ts";
import type { V06ExposureRoutePlan, V06ExposureRouteReceipt } from "../../contracts/src/v06-service.ts";
import type { SqliteStore } from "./store/sqlite.ts";
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";
import { allocationRefFromRecord } from "./environment-agent-registry.ts";

export type V06ExposurePublication =
  | { state: "HEALTHY"; exposure_id: string; route_generation: number }
  | { state: "BLOCKED" | "AMBIGUOUS"; reason: string };

interface OperatorApproval {
  exposure_id: string;
  service_id: string;
  deployment_id: string;
  effective_tenant: string;
  visibility: "private" | "authenticated" | "public";
  protocol: "http" | "https";
  public_visibility_approved: boolean;
  policy_revision: string;
  approved_cell_ingress_identity: string;
  private_target_ref: string;
  route_generation: number;
  expires_at: string;
  receipt_nonce: string;
}
type Ports = {
  store: Pick<SqliteStore,
    "getV06ProductRecord" | "createV06ProductRecord" |
    "compareAndSwapV06ProductRecord" | "getEnvironment" |
    "getEnvironmentOwner" | "listEnvironmentHistory" | "findLiveAllocation">;
  registry: Pick<EnvironmentAgentRegistry, "listLiveEnvironmentAgents">;
  /** Frozen operator decision, NOT derived from an untrusted command. */
  approval: Readonly<OperatorApproval>;
  /** Operator-managed install/verify. Must provide actual independent receipt. */
  ensureVerifiedOperatorIngress: (route: V06ExposureRoutePlan) =>
    Promise<V06ExposureRouteReceipt | null>;
  now: () => string;
};
function blocked(reason: string): V06ExposurePublication {
  return { state: "BLOCKED", reason };
}
function ambiguous(reason: string): V06ExposurePublication {
  return { state: "AMBIGUOUS", reason };
}

export function createV06OperatorExposurePublisher(ports: Ports) {
  const a = Object.freeze({ ...ports.approval });
  // Parse static config without trusting the agent/client for lease ownership.
  const probe = V06ExposureRoutePlanSchema.parse({
    ...a, generation: 1, lease_id: "preflight", epoch: 1,
    owner_id: "preflight", agent_incarnation_id: "preflight",
    execution_id: "preflight", route_target: "cell_ingress_guard",
  });
  if (probe.visibility === "public" && !probe.public_visibility_approved) {
    throw new Error("public exposure requires explicit operator approval");
  }
  const selector = {
    effective_tenant: a.effective_tenant, record_kind: "exposure" as const,
    record_id: a.exposure_id,
  };
  function observeCurrent() {
    const sr = ports.store.getV06ProductRecord({
      effective_tenant: a.effective_tenant, record_kind: "service",
      record_id: a.service_id,
    });
    if (sr?.state !== "READY") return null;
    const parsed = V06ServiceSchema.safeParse(sr.payload);
    if (!parsed.success) return null;
    const svc = parsed.data;
    if (svc.service_id !== a.service_id || svc.desired_state !== "RUNNING" ||
        svc.observed_health !== "READY" || svc.execution_id == null ||
        svc.owner_id == null || svc.generation == null ||
        svc.agent_incarnation_id == null || svc.admitted_owner_lease_id == null ||
        svc.admitted_owner_epoch == null) return null;
    const env = ports.store.getEnvironment(svc.environment_id);
    if (env == null || env.tenant !== a.effective_tenant ||
        env.state !== "READY" || env.current_owner_id !== svc.owner_id ||
        env.generation !== svc.generation) return null;
    const owner = ports.store.getEnvironmentOwner(svc.owner_id);
    if (owner == null || owner.ended_at != null || owner.env_id !== env.env_id ||
        owner.generation !== env.generation ||
        owner.agent_incarnation_id !== svc.agent_incarnation_id ||
        owner.allocation.kind !== "lease" ||
        owner.allocation.lease_id !== svc.admitted_owner_lease_id ||
        owner.allocation.epoch !== svc.admitted_owner_epoch) return null;
    const lease = ports.store.findLiveAllocation("environment", env.env_id, env.generation);
    const ref = lease == null ? null : allocationRefFromRecord(lease);
    if (ref?.kind !== "lease" || lease?.owner_id !== owner.owner_id ||
        ref.lease_id !== owner.allocation.lease_id ||
        ref.epoch !== owner.allocation.epoch) return null;
    if (!ports.registry.listLiveEnvironmentAgents().some(agent =>
      agent.agent_id === owner.node_id &&
      agent.agent_incarnation_id === owner.agent_incarnation_id)) return null;
    const active = ports.store.listEnvironmentHistory(env.env_id, 100).executions.some(ex =>
      ex.execution_id === svc.execution_id && ex.owner_id === owner.owner_id &&
      ex.generation === env.generation &&
      ex.agent_incarnation_id === owner.agent_incarnation_id &&
      (ex.status === "ACCEPTED" || ex.status === "STARTED"));
    if (!active) return null;
    return {
      generation: svc.generation, lease_id: svc.admitted_owner_lease_id,
      epoch: svc.admitted_owner_epoch, owner_id: svc.owner_id,
      agent_incarnation_id: svc.agent_incarnation_id, execution_id: svc.execution_id,
    };
  }
  return {
    async publish(): Promise<V06ExposurePublication> {
      let initial: ReturnType<typeof observeCurrent>;
      try { initial = observeCurrent(); }
      catch { return blocked("CP Store/registry unavailable"); }
      if (initial == null) return blocked("Service/lease not current and READY");
      const at = Date.parse(ports.now());
      if (!Number.isFinite(at) || Date.parse(a.expires_at) <= at) {
        return blocked("operator route approval expired");
      }
      const route = V06ExposureRoutePlanSchema.parse({
        ...a, ...initial, route_target: "cell_ingress_guard",
      });
      // Fresh publication inserts revision 1. A replacement/renewal MUST
      // preserve the stable Exposure ID and atomically revoke its old HEALTHY
      // projection *before* installing the new owner route. INSTALLING or
      // PREPARING may have had external effects: never replay them blindly.
      let record: ReturnType<typeof ports.store.createV06ProductRecord>;
      try {
        const prior = ports.store.getV06ProductRecord(selector);
        if (prior == null) {
          record = ports.store.createV06ProductRecord({
            ...selector, state: "PREPARING", payload: route,
            create_request_key: `exposure:${a.exposure_id}:${a.route_generation}:${a.receipt_nonce}`,
            created_at: ports.now(), updated_at: ports.now(),
          });
        } else {
          if (prior.state !== "HEALTHY") {
            return ambiguous("prior route has unknown external effect");
          }
          const parsedPrior = V06ExposureRoutePlanSchema.safeParse(prior.payload);
          if (!parsedPrior.success) return ambiguous("prior route identity unverified");
          const previous = parsedPrior.data;
          // A repeated call is not a second external effect. A fresh operator
          // approval must advance exactly one route generation + fresh nonce.
          if (a.route_generation === previous.route_generation &&
              a.receipt_nonce === previous.receipt_nonce) {
            return ambiguous("route already published; no external replay");
          }
          if (a.route_generation !== previous.route_generation + 1 ||
              a.receipt_nonce === previous.receipt_nonce ||
              previous.exposure_id !== a.exposure_id ||
              previous.service_id !== a.service_id ||
              previous.effective_tenant !== a.effective_tenant ||
              previous.deployment_id !== a.deployment_id ||
              previous.approved_cell_ingress_identity !== a.approved_cell_ingress_identity) {
            return blocked("replacement route approval or stable identity invalid");
          }
          // Atomic CAS invalidates the former HEALTHY route for both new
          // requests and stream revalidations, even if provider withdraw fails.
          record = ports.store.compareAndSwapV06ProductRecord({
            ...selector, expected_revision: prior.revision,
            next_state: "PREPARING", next_payload: route,
            updated_at: ports.now(),
          });
        }
      } catch { return ambiguous("route publication conflicts with durable state"); }
      if (record.state !== "PREPARING") {
        return ambiguous("prior route has unknown external effect");
      }
      // Claim the exact revision; concurrent writers cannot both install.
      // A crashed INSTALLING attempt remains ambiguous until reconciliation.
      let claimed;
      try {
        claimed = ports.store.compareAndSwapV06ProductRecord({
          ...selector, expected_revision: record.revision, next_state: "INSTALLING",
          next_payload: route, updated_at: ports.now(),
        });
      } catch { return ambiguous("route publisher already claimed"); }
      if (claimed.state !== "INSTALLING" || claimed.revision !== record.revision + 1) {
        return ambiguous("route claim not confirmed");
      }
      let receipt: V06ExposureRouteReceipt | null;
      try { receipt = await ports.ensureVerifiedOperatorIngress(route); }
      catch { return ambiguous("operator install outcome unknown"); }
      const parsed = V06ExposureRouteReceiptSchema.safeParse(receipt);
      if (!parsed.success) return ambiguous("operator ingress receipt absent/unverified");
      const proof = parsed.data;
      if (proof.observed_health !== "healthy" ||
          proof.exposure_id !== a.exposure_id ||
          proof.route_generation !== a.route_generation ||
          proof.owner_id !== initial.owner_id ||
          proof.lease_id !== initial.lease_id || proof.epoch !== initial.epoch ||
          proof.agent_incarnation_id !== initial.agent_incarnation_id ||
          proof.observed_cell_ingress_identity !== a.approved_cell_ingress_identity ||
          proof.verified_target_ref !== a.private_target_ref ||
          Date.parse(proof.active_until) < Date.parse(a.expires_at)) {
        return ambiguous("operator ingress receipt does not prove exact route");
      }
      let after: ReturnType<typeof observeCurrent>;
      try { after = observeCurrent(); }
      catch { return ambiguous("post-install CP currentness unavailable"); }
      if (after == null || after.generation !== initial.generation ||
          after.lease_id !== initial.lease_id || after.epoch !== initial.epoch ||
          after.owner_id !== initial.owner_id ||
          after.agent_incarnation_id !== initial.agent_incarnation_id ||
          after.execution_id !== initial.execution_id) {
        return ambiguous("owner changed after external install");
      }
      if (Date.parse(ports.now()) >= Date.parse(a.expires_at)) {
        return ambiguous("route expired before publication");
      }
      try {
        const written = ports.store.compareAndSwapV06ProductRecord({
          ...selector, expected_revision: claimed.revision, next_state: "HEALTHY",
          next_payload: route, updated_at: ports.now(),
        });
        return written.revision === claimed.revision + 1 && written.state === "HEALTHY"
          ? { state: "HEALTHY", exposure_id: a.exposure_id,
              route_generation: a.route_generation }
          : ambiguous("route healthy CAS not confirmed");
      } catch { return ambiguous("route physical install may have succeeded but publication unknown"); }
    },
  };
}

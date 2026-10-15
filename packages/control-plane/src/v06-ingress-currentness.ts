/**
 * G01 — strongly current CP read adapter for the Cell ingress guard.
 *
 * This adapter owns no lifecycle. It reads existing K01 projections plus
 * ENV003 Environment/owner/execution authority and the live Agent registry.
 * Missing/ambiguous state fails closed; no positive result is cached here.
 */
import {
  V06ExposureRoutePlanSchema,
  V06ServiceSchema,
} from "../../contracts/src/v06-service.ts";
import type {
  V06ExposureRoutePlan,
} from "../../contracts/src/v06-service.ts";
import type {
  Environment,
  RuntimeOwner,
  EnvironmentExecution,
} from "../../contracts/src/environment.ts";
import type { V06ProductRecord, V06ProductKind, AllocationRecord } from "./store/sqlite.ts";

export interface V06IngressCurrentnessStore {
  getV06ProductRecord(input: {
    effective_tenant: string;
    record_kind: V06ProductKind;
    record_id: string;
  }): V06ProductRecord | undefined;
  getEnvironment(envId: string): Environment | undefined;
  getEnvironmentOwner(ownerId: string): RuntimeOwner | undefined;
  /** Must query current single active ENV003 allocation on every request. */
  findLiveAllocation(consumerKind: "environment", consumerId: string, generation: number): AllocationRecord | undefined;
  listEnvironmentHistory(envId: string, limit: number): {
    executions: EnvironmentExecution[];
    operations: unknown[];
  };
}

export interface V06IngressCurrentnessRegistry {
  listLiveEnvironmentAgents(): readonly {
    agent_id: string;
    agent_incarnation_id: string;
  }[];
}

type Current = Pick<V06ExposureRoutePlan,
  "exposure_id"|"service_id"|"effective_tenant"|"deployment_id"|
  "visibility"|"protocol"|"public_visibility_approved"|"policy_revision"|
  "generation"|"lease_id"|"epoch"|"owner_id"|"agent_incarnation_id"|
  "execution_id"|"approved_cell_ingress_identity"|"private_target_ref"|"route_generation">;

export type V06CpIngressCurrentnessResult =
  | { available: true; current: Current }
  | { available: false; reason: "INGRESS_UNAVAILABLE" | "EXPOSURE_STALE" };

function stale(): V06CpIngressCurrentnessResult {
  return { available: false, reason: "EXPOSURE_STALE" };
}

function snapshot(route: V06ExposureRoutePlan): Current {
  return {
    exposure_id: route.exposure_id,
    service_id: route.service_id,
    effective_tenant: route.effective_tenant,
    deployment_id: route.deployment_id,
    visibility: route.visibility,
    protocol: route.protocol,
    public_visibility_approved: route.public_visibility_approved,
    policy_revision: route.policy_revision,
    generation: route.generation,
    lease_id: route.lease_id,
    epoch: route.epoch,
    owner_id: route.owner_id,
    agent_incarnation_id: route.agent_incarnation_id,
    execution_id: route.execution_id,
    approved_cell_ingress_identity: route.approved_cell_ingress_identity,
    private_target_ref: route.private_target_ref,
    route_generation: route.route_generation,
  };
}

export function createV06IngressCurrentnessReader(input: {
  domain: { tenant: string | null; deployment_id: string };
  store: V06IngressCurrentnessStore;
  registry: V06IngressCurrentnessRegistry;
}) {
  // Immutable deployment-domain primitives. Caller data cannot switch tenant.
  const tenant = input.domain.tenant;
  const deploymentId = input.domain.deployment_id;

  return {
    async readCurrent(route: V06ExposureRoutePlan): Promise<V06CpIngressCurrentnessResult> {
      if (tenant == null || deploymentId.trim() !== deploymentId || deploymentId.length < 1) {
        return { available: false, reason: "INGRESS_UNAVAILABLE" };
      }
      // Deployment/tenant mismatch is denied before any Store read.
      if (route.effective_tenant !== tenant || route.deployment_id !== deploymentId) return stale();

      try {
        const exposureRecord = input.store.getV06ProductRecord({
          effective_tenant: tenant,
          record_kind: "exposure",
          record_id: route.exposure_id,
        });
        // Only an explicit ACTIVE CP projection can admit external traffic.
        if (exposureRecord == null || exposureRecord.state !== "HEALTHY") return stale();
        const exposure = V06ExposureRoutePlanSchema.safeParse(exposureRecord.payload);
        if (!exposure.success) return stale();
        const currentRoute = exposure.data;
        if (currentRoute.effective_tenant !== tenant ||
            currentRoute.deployment_id !== deploymentId ||
            currentRoute.exposure_id !== route.exposure_id ||
            currentRoute.service_id !== route.service_id ||
            currentRoute.expires_at !== route.expires_at ||
            currentRoute.receipt_nonce !== route.receipt_nonce) return stale();

        const serviceRecord = input.store.getV06ProductRecord({
          effective_tenant: tenant,
          record_kind: "service",
          record_id: currentRoute.service_id,
        });
        if (serviceRecord == null || serviceRecord.state !== "READY") return stale();
        const service = V06ServiceSchema.safeParse(serviceRecord.payload);
        if (!service.success || service.data.desired_state !== "RUNNING" ||
            service.data.observed_health !== "READY" ||
            service.data.execution_id == null || service.data.owner_id == null ||
            service.data.generation == null ||
            service.data.admitted_owner_lease_id == null ||
            service.data.admitted_owner_epoch == null ||
            service.data.agent_incarnation_id == null) return stale();

        const svc = service.data;
        if (svc.service_id !== currentRoute.service_id ||
            svc.execution_id !== currentRoute.execution_id ||
            svc.owner_id !== currentRoute.owner_id ||
            svc.generation !== currentRoute.generation ||
            svc.admitted_owner_lease_id !== currentRoute.lease_id ||
            svc.admitted_owner_epoch !== currentRoute.epoch ||
            svc.agent_incarnation_id !== currentRoute.agent_incarnation_id) return stale();

        const env = input.store.getEnvironment(svc.environment_id);
        const owner = input.store.getEnvironmentOwner(svc.owner_id);
        if (env == null || owner == null ||
            env.tenant !== tenant || env.state !== "READY" ||
            env.current_owner_id !== owner.owner_id ||
            env.generation !== currentRoute.generation ||
            owner.ended_at != null ||
            owner.env_id !== env.env_id ||
            owner.generation !== env.generation ||
            owner.agent_incarnation_id !== currentRoute.agent_incarnation_id ||
            owner.allocation.kind !== "lease" ||
            owner.allocation.lease_id !== currentRoute.lease_id ||
            owner.allocation.epoch !== currentRoute.epoch) return stale();

        // An owner row may outlive lease expiry/reallocation. The ingress
        // decision must read the *live* ENV003 AllocationRef for EACH request
        // or stream tick, not just compare persisted old owner fields.
        const live = input.store.findLiveAllocation("environment", env.env_id, env.generation);
        if (live == null || live.state !== "live" ||
            live.resource_kind !== "lease" ||
            live.lease_id !== currentRoute.lease_id ||
            live.lease_epoch !== currentRoute.epoch ||
            live.owner_id !== owner.owner_id) return stale();

        const active = input.store.listEnvironmentHistory(env.env_id, 100).executions.find(execution =>
          execution.execution_id === currentRoute.execution_id &&
          (execution.status === "ACCEPTED" || execution.status === "STARTED") &&
          execution.owner_id === owner.owner_id &&
          execution.generation === owner.generation &&
          execution.agent_incarnation_id === owner.agent_incarnation_id);
        if (active == null) return stale();

        if (!input.registry.listLiveEnvironmentAgents().some(agent =>
          agent.agent_id === owner.node_id &&
          agent.agent_incarnation_id === owner.agent_incarnation_id)) return stale();

        return { available: true, current: snapshot(currentRoute) };
      } catch {
        // Store/registry outage is operational unavailability, never stale allow.
        return { available: false, reason: "INGRESS_UNAVAILABLE" };
      }
    },
  };
}

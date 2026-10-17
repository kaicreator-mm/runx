/**
 * SSH S1 — authoritative CP read of a private VM's currently owned SSH target.
 *
 * Only a trusted operator/provider/Agent enrollment resolver may supply
 * private address and SSH host key. This reader then independently checks
 * current Environment owner, live AllocationRef, and Agent incarnation.
 * It cannot issue Grants and performs no SSH networking effects.
 */
import { V06SshTargetSnapshotSchema } from "../../contracts/src/v06-ssh-access.ts";
import type { V06SshTargetSnapshot } from "../../contracts/src/v06-ssh-access.ts";
import type { V06IngressCurrentnessStore, V06IngressCurrentnessRegistry } from "./v06-ingress-currentness.ts";

export interface V06TrustedSshTargetResolver {
  /** Must resolve a provider/Agent-enrolled logical instance, not a caller IP. */
  resolveTarget(instanceId: string): Promise<{
    environment_id: string;
    target: unknown;
  } | null>;
}

export type V06SshCurrentnessResult =
  | { available: true; target: V06SshTargetSnapshot }
  | { available: false; reason: "TARGET_STALE" | "CP_UNAVAILABLE" };

export function createV06SshCurrentnessReader(input: {
  domain: { effective_tenant: string; deployment_id: string };
  store: Pick<V06IngressCurrentnessStore,
    "getEnvironment" | "getEnvironmentOwner" | "findLiveAllocation">;
  registry: V06IngressCurrentnessRegistry;
  resolver: V06TrustedSshTargetResolver;
}) {
  const tenant = input.domain.effective_tenant;
  const deployment = input.domain.deployment_id;
  if (!tenant || !deployment || tenant.trim() !== tenant ||
      deployment.trim() !== deployment) {
    throw new Error("SSH target reader requires trusted deployment identity");
  }
  return {
    async readTarget(instanceId: string, requestedDomain: {
      effective_tenant: string;
      deployment_id: string;
    }): Promise<V06SshCurrentnessResult> {
      if (requestedDomain.effective_tenant !== tenant ||
          requestedDomain.deployment_id !== deployment ||
          !/^[A-Za-z0-9._-]{1,128}$/.test(instanceId)) {
        return { available: false, reason: "TARGET_STALE" };
      }
      try {
        const resolved = await input.resolver.resolveTarget(instanceId);
        if (resolved == null) return { available: false, reason: "TARGET_STALE" };
        const parsed = V06SshTargetSnapshotSchema.safeParse(resolved.target);
        if (!parsed.success) return { available: false, reason: "TARGET_STALE" };
        const target = parsed.data;
        if (target.instance_id !== instanceId) return { available: false, reason: "TARGET_STALE" };

        const env = input.store.getEnvironment(resolved.environment_id);
        if (env == null || env.env_id !== resolved.environment_id ||
            env.tenant !== tenant || env.state !== "READY" ||
            env.current_owner_id !== target.owner_id ||
            env.generation !== target.generation ||
            env.deleted_at != null) {
          return { available: false, reason: "TARGET_STALE" };
        }
        const owner = input.store.getEnvironmentOwner(target.owner_id);
        if (owner == null || owner.owner_id !== target.owner_id || owner.ended_at != null || owner.env_id !== env.env_id ||
            owner.generation !== target.generation ||
            owner.agent_incarnation_id !== target.agent_incarnation_id ||
            owner.allocation.kind !== "lease" ||
            owner.allocation.lease_id !== target.lease_id ||
            owner.allocation.epoch !== target.epoch) {
          return { available: false, reason: "TARGET_STALE" };
        }
        const live = input.store.findLiveAllocation("environment", env.env_id, env.generation);
        if (live == null || live.state !== "live" ||
            live.owner_id !== target.owner_id || live.resource_kind !== "lease" ||
            live.lease_id !== target.lease_id || live.lease_epoch !== target.epoch) {
          return { available: false, reason: "TARGET_STALE" };
        }
        if (!input.registry.listLiveEnvironmentAgents().some(agent =>
          agent.agent_id === owner.node_id &&
          agent.agent_incarnation_id === target.agent_incarnation_id)) {
          return { available: false, reason: "TARGET_STALE" };
        }
        return { available: true, target };
      } catch {
        // Never silently accept stale cached or guessed private addresses.
        return { available: false, reason: "CP_UNAVAILABLE" };
      }
    },
  };
}

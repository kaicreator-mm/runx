/**
 * G01 Cloudflare Tunnel candidate adapter.
 *
 * The client is intentionally injected: credentials stay in operator/Cell
 * configuration and never enter route plans or Worker workloads.
 */
import type {
  V06ExposureRoutePlan,
  V06ExposureRouteReceipt,
} from "../../contracts/src/v06-service.ts";
import type { V06IngressProvider } from "./v06-ingress-provider.ts";

export interface V06CloudflareTunnelObservation {
  active_until: string;
  observed_cell_ingress_identity: string;
  verified_target_ref: string;
  healthy: boolean;
}

export interface V06CloudflareTunnelClient {
  ensure(input: {
    exposure_id: string;
    route_generation: number;
    protocol: "http" | "https";
    visibility: "private" | "authenticated" | "public";
    /** Opaque Cell-private target ref, never a Worker public address. */
    origin_ref: string;
    approved_cell_ingress_identity: string;
  }): Promise<V06CloudflareTunnelObservation | null>;
  observe(input: {
    exposure_id: string;
    route_generation: number;
  }): Promise<V06CloudflareTunnelObservation | null>;
  withdraw(input: {
    exposure_id: string;
    route_generation: number;
  }): Promise<boolean>;
}

function receipt(
  route: V06ExposureRoutePlan,
  observation: V06CloudflareTunnelObservation | null,
): V06ExposureRouteReceipt | null {
  if (observation == null ||
      observation.observed_cell_ingress_identity !== route.approved_cell_ingress_identity ||
      observation.verified_target_ref !== route.private_target_ref) return null;
  return {
    exposure_id: route.exposure_id,
    route_generation: route.route_generation,
    owner_id: route.owner_id,
    lease_id: route.lease_id,
    epoch: route.epoch,
    agent_incarnation_id: route.agent_incarnation_id,
    observed_cell_ingress_identity: observation.observed_cell_ingress_identity,
    verified_target_ref: observation.verified_target_ref,
    active_until: observation.active_until,
    observed_health: observation.healthy ? "healthy" : "failed",
  };
}

export function createV06CloudflareTunnelProvider(
  client: V06CloudflareTunnelClient,
): V06IngressProvider {
  return {
    async ensureRoute(route) {
      if (route.route_target !== "cell_ingress_guard" ||
          !route.private_target_ref.startsWith("cell-private:")) return null;
      return receipt(route, await client.ensure({
        exposure_id: route.exposure_id,
        route_generation: route.route_generation,
        protocol: route.protocol,
        visibility: route.visibility,
        origin_ref: route.private_target_ref,
        approved_cell_ingress_identity: route.approved_cell_ingress_identity,
      }));
    },
    async observeRoute(route) {
      return receipt(route, await client.observe({
        exposure_id: route.exposure_id,
        route_generation: route.route_generation,
      }));
    },
    withdrawRoute(input) {
      return client.withdraw(input);
    },
  };
}

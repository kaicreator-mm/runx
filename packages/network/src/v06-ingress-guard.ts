/**
 * G01 — stable Cell ingress guard.
 *
 * Every new request/connection and every stream revalidation performs a fresh
 * Control Plane currentness read. Positive decisions are never cached.
 */
import {
  V06ExposureRoutePlanSchema,
  admitV06IngressRequest,
} from "../../contracts/src/v06-service.ts";
import type { V06ExposureRoutePlan } from "../../contracts/src/v06-service.ts";

export type V06IngressCurrentSnapshot = Pick<V06ExposureRoutePlan,
  "exposure_id"|"service_id"|"effective_tenant"|"deployment_id"|
  "visibility"|"protocol"|"public_visibility_approved"|"policy_revision"|
  "generation"|"lease_id"|"epoch"|"owner_id"|"agent_incarnation_id"|
  "execution_id"|"approved_cell_ingress_identity"|"private_target_ref"|"route_generation">;

export type V06IngressCurrentnessResult =
  | { available: true; current: V06IngressCurrentSnapshot }
  | { available: false; reason: "INGRESS_UNAVAILABLE" | "EXPOSURE_STALE" };

export interface V06IngressCurrentnessPort {
  /** Strongly current CP read. Implementations MUST NOT return stale cached success. */
  readCurrent(route: V06ExposureRoutePlan): Promise<V06IngressCurrentnessResult>;
}

export type V06CellIngressDecision =
  | { admitted: true; exposure_id: string; route_generation: number }
  | { admitted: false; reason:
      "INGRESS_UNAVAILABLE" | "EXPOSURE_STALE" |
      "POLICY_DENIED" | "UNSUPPORTED_INGRESS" };

export interface V06IngressRequestSecurityContext {
  /** Must be derived from the trusted runx authentication boundary, not headers supplied by the workload. */
  authenticated_principal: boolean;
  /** True only for a request positively classified inside the approved private Cell/network boundary. */
  private_network: boolean;
}

function invalidRouteReason(input: unknown): V06CellIngressDecision {
  const raw = input != null && typeof input === "object"
    ? input as Record<string, unknown> : {};
  if (raw.route_target !== "cell_ingress_guard" ||
      typeof raw.private_target_ref !== "string" ||
      !/^cell-private:[a-zA-Z0-9._-]+$/.test(raw.private_target_ref)) {
    return { admitted: false, reason: "UNSUPPORTED_INGRESS" };
  }
  return { admitted: false, reason: "POLICY_DENIED" };
}

function mapContractDecision(
  decision: ReturnType<typeof admitV06IngressRequest>,
): V06CellIngressDecision {
  if (decision.admitted) return decision;
  switch (decision.reason) {
    case "CP_UNAVAILABLE":
      return { admitted: false, reason: "INGRESS_UNAVAILABLE" };
    case "STALE_ROUTE":
    case "ROUTE_EXPIRED":
      return { admitted: false, reason: "EXPOSURE_STALE" };
    case "GUARD_UNVERIFIED":
      return { admitted: false, reason: "UNSUPPORTED_INGRESS" };
    case "POLICY_DENIED":
      return { admitted: false, reason: "POLICY_DENIED" };
  }
}

export function createV06CellIngressGuard(input: {
  approved_cell_ingress_identity: string;
  currentness: V06IngressCurrentnessPort;
  now: () => string;
}) {
  const guardIdentity = input.approved_cell_ingress_identity;
  if (guardIdentity.trim() !== guardIdentity || guardIdentity.length < 1) {
    throw new Error("approved Cell ingress identity is required");
  }

  const admit = async (
    routeInput: unknown,
    security: V06IngressRequestSecurityContext,
  ): Promise<V06CellIngressDecision> => {
    const parsed = V06ExposureRoutePlanSchema.safeParse(routeInput);
    if (!parsed.success) return invalidRouteReason(routeInput);
    const route = parsed.data;
    if (route.approved_cell_ingress_identity !== guardIdentity) {
      return { admitted: false, reason: "UNSUPPORTED_INGRESS" };
    }
    if ((route.visibility === "authenticated" && !security.authenticated_principal) ||
        (route.visibility === "private" && !security.private_network)) {
      return { admitted: false, reason: "POLICY_DENIED" };
    }

    let observed: V06IngressCurrentnessResult;
    try {
      // Intentionally called for every request/connection. No success cache.
      observed = await input.currentness.readCurrent(route);
    } catch {
      return { admitted: false, reason: "INGRESS_UNAVAILABLE" };
    }
    if (!observed.available) return { admitted: false, reason: observed.reason };

    return mapContractDecision(admitV06IngressRequest({
      route,
      now: input.now(),
      cp_currentness_available: true,
      cell_guard_enforcing: true,
      current: observed.current,
    }));
  };

  return {
    admit,
    /** Existing long-lived streams must be cut when fresh currentness is lost. */
    async revalidateStream(
      routeInput: unknown,
      security: V06IngressRequestSecurityContext,
    ): Promise<{
      keep_open: boolean;
      decision: V06CellIngressDecision;
    }> {
      const decision = await admit(routeInput, security);
      return { keep_open: decision.admitted, decision };
    },
  };
}

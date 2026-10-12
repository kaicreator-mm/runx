/**
 * G01 — provider-neutral external ingress transport.
 *
 * Provider receipts observe route installation only. They never replace CP
 * Service/Exposure/Lease authority and never authorize direct Worker ingress.
 */
import {
  V06ExposureRoutePlanSchema,
  V06ExposureRouteReceiptSchema,
} from "../../contracts/src/v06-service.ts";
import type {
  V06ExposureRoutePlan,
  V06ExposureRouteReceipt,
} from "../../contracts/src/v06-service.ts";

export interface V06IngressProvider {
  ensureRoute(route: V06ExposureRoutePlan): Promise<V06ExposureRouteReceipt | null>;
  observeRoute(route: V06ExposureRoutePlan): Promise<V06ExposureRouteReceipt | null>;
  withdrawRoute(input: {
    exposure_id: string;
    route_generation: number;
  }): Promise<boolean>;
}

export type V06IngressProviderDisposition =
  | { state: "READY"; receipt: V06ExposureRouteReceipt }
  | { state: "INGRESS_UNAVAILABLE" | "EXPOSURE_STALE" | "POLICY_DENIED" | "UNSUPPORTED_INGRESS"; reason: string };

function unsupportedPlan(input: unknown): boolean {
  const raw = input != null && typeof input === "object"
    ? input as Record<string, unknown> : {};
  return raw.route_target !== "cell_ingress_guard" ||
    typeof raw.private_target_ref !== "string" ||
    !/^cell-private:[a-zA-Z0-9._-]+$/.test(raw.private_target_ref);
}

function receiptMatches(route: V06ExposureRoutePlan, receipt: V06ExposureRouteReceipt, now: string): boolean {
  return receipt.exposure_id === route.exposure_id &&
    receipt.route_generation === route.route_generation &&
    receipt.owner_id === route.owner_id &&
    receipt.lease_id === route.lease_id &&
    receipt.epoch === route.epoch &&
    receipt.agent_incarnation_id === route.agent_incarnation_id &&
    receipt.observed_cell_ingress_identity === route.approved_cell_ingress_identity &&
    receipt.verified_target_ref === route.private_target_ref &&
    receipt.observed_health === "healthy" &&
    Number.isFinite(Date.parse(receipt.active_until)) &&
    Date.parse(receipt.active_until) > Date.parse(now);
}

export async function ensureV06IngressProviderRoute(input: {
  route: unknown;
  provider: V06IngressProvider;
  now: () => string;
}): Promise<V06IngressProviderDisposition> {
  const parsed = V06ExposureRoutePlanSchema.safeParse(input.route);
  if (!parsed.success) {
    return unsupportedPlan(input.route)
      ? { state: "UNSUPPORTED_INGRESS", reason: "provider route must terminate at approved Cell guard" }
      : { state: "POLICY_DENIED", reason: "Exposure policy is invalid" };
  }
  const route = parsed.data;
  if (route.visibility === "public" && !route.public_visibility_approved) {
    return { state: "POLICY_DENIED", reason: "public exposure requires explicit approval" };
  }

  let receipt: V06ExposureRouteReceipt | null;
  try {
    receipt = await input.provider.ensureRoute(route);
  } catch {
    return { state: "INGRESS_UNAVAILABLE", reason: "provider ensure failed" };
  }
  const valid = receipt == null ? null : V06ExposureRouteReceiptSchema.safeParse(receipt);
  if (valid == null || !valid.success || !receiptMatches(route, valid.data, input.now())) {
    return { state: "INGRESS_UNAVAILABLE", reason: "provider route was not positively observed at the approved guard" };
  }

  // Re-observe independently: process/tunnel liveness alone is not HEALTHY.
  let observed: V06ExposureRouteReceipt | null;
  try {
    observed = await input.provider.observeRoute(route);
  } catch {
    observed = null;
  }
  const seen = observed == null ? null : V06ExposureRouteReceiptSchema.safeParse(observed);
  if (seen == null || !seen.success || !receiptMatches(route, seen.data, input.now())) {
    return { state: "INGRESS_UNAVAILABLE", reason: "provider route currentness is unverified" };
  }
  return { state: "READY", receipt: seen.data };
}

export async function withdrawV06IngressProviderRoute(input: {
  route: V06ExposureRoutePlan;
  provider: V06IngressProvider;
}): Promise<{ state: "WITHDRAWN" | "WITHDRAW_UNCERTAIN" }> {
  try {
    return await input.provider.withdrawRoute({
      exposure_id: input.route.exposure_id,
      route_generation: input.route.route_generation,
    }) ? { state: "WITHDRAWN" } : { state: "WITHDRAW_UNCERTAIN" };
  } catch {
    return { state: "WITHDRAW_UNCERTAIN" };
  }
}

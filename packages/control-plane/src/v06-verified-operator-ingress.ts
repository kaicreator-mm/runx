/**
 * CJ6 F01: trusted operator-owned physical ingress + public Guard proof.
 *
 * Called only from a qualified in-process operator composition (never
 * an HTTP/MCP/user route request). Physical provider must install and
 * independently observe the real external route; the HMAC probe confirms
 * the public edge reaches the EXACT Cell Guard for this Exposure prefix.
 *
 * IMPORTANT: This evidence only qualifies route installation, not app health
 * or client authentication. Full external-client 200/403/503 E3 is separate.
 */
import type {
  V06ExposureRoutePlan, V06ExposureRouteReceipt,
} from "../../contracts/src/v06-service.ts";
import {
  ensureV06IngressProviderRoute,
} from "../../network/src/v06-ingress-provider.ts";
import type { V06IngressProvider } from "../../network/src/v06-ingress-provider.ts";
import { observeV06PublicGuardPreflight } from "../../network/src/v06-guard-preflight.ts";

export function createV06VerifiedOperatorIngress(input: {
  /** Fixed operator-approved transport; must not point directly to Worker. */
  provider: V06IngressProvider;
  /** Approved Gateway public HTTPS origin, not an arbitrary caller URL. */
  publicOrigin: string;
  /** Same trust boundary as approved Guard and external provider. */
  approvedGuardIdentity: string;
  operatorSecret: string;
  now: () => string;
  /** Injected only in tests; production uses a real HTTPS request. */
  fetcher?: typeof fetch;
}) {
  const fixed = Object.freeze({
    publicOrigin: input.publicOrigin,
    approvedGuardIdentity: input.approvedGuardIdentity,
    operatorSecret: input.operatorSecret,
  });
  return async function ensureVerifiedOperatorIngress(
    route: V06ExposureRoutePlan,
  ): Promise<V06ExposureRouteReceipt | null> {
    if (route.approved_cell_ingress_identity !== fixed.approvedGuardIdentity ||
        route.route_target !== "cell_ingress_guard") return null;
    // Physical provider must be authoritative for its own installation and
    // route-observation receipts. No synthetic HEALTHY receipt at this layer.
    const physical = await ensureV06IngressProviderRoute({
      route, provider: input.provider, now: input.now,
    });
    if (physical.state !== "READY") return null;
    // Guard is reachable at the SAME /e/<Exposure> public edge prefix even
    // before K01 becomes HEALTHY. This never opens a Worker path.
    const reachable = await observeV06PublicGuardPreflight({
      ...fixed, exposureId: route.exposure_id,
      ...(input.fetcher == null ? {} : { fetcher: input.fetcher }),
    });
    if (reachable.state !== "REACHABLE" ||
        reachable.observed_guard_identity !== route.approved_cell_ingress_identity)
      return null;
    return physical.receipt;
  };
}

/**
 * CJ6 F01 — operator-managed ingress observer, NOT a public tunnel installer.
 *
 * The operator's separately deployed HTTPS front must already route /e/*
 * to the same local Guard. Before K01 HEALTHY this provider proves:
 *  (a) live public HTTPS edge answers the exact Exposure/Guard challenge;
 *  (b) the fixed approved private target has an accepting TCP listener.
 * Neither is a public-client end-to-end application E3.
 */
import { createConnection, isIP } from "node:net";
import type { V06ExposureRoutePlan, V06ExposureRouteReceipt } from "../../contracts/src/v06-service.ts";
import { V06ExposureRoutePlanSchema } from "../../contracts/src/v06-service.ts";
import { observeV06PublicGuardPreflight } from "./v06-guard-preflight.ts";
import type { V06IngressProvider } from "./v06-ingress-provider.ts";

function allowedTarget(ip: string, testLoopback: boolean): boolean {
  if (isIP(ip) !== 4) return false;
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) || (testLoopback && a === 127);
}
async function tcpLive(address: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const socket = createConnection({ host: address, port });
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
  });
}
export function createV06OperatorObservedIngressProvider(options: {
  /** Trusted operator-approved public Cell HTTPS origin. */
  publicOrigin: string;
  approvedGuardIdentity: string;
  operatorSecret: string;
  /** Operator-pinned map; never deserialize host/port from the Exposure. */
  resolveApprovedPrivateTarget(ref: string):
    Promise<{ address: string; port: number } | null>;
  now: () => string;
  /** Explicit operator-controlled public edge route reservation. Not inferred
   * from a TCP success; must bound the full approved Exposure lifetime. */
  approvedEdgeLeaseUntil?: string;
  /** Operator's physical public transport is external and already provisioned. */
  fetcher?: typeof fetch;
  /** Only test seam, never allowed for normal delivered Workers. */
  allowLoopbackForTest?: boolean;
}): V06IngressProvider {
  async function observe(route: V06ExposureRoutePlan): Promise<V06ExposureRouteReceipt | null> {
    const parsed = V06ExposureRoutePlanSchema.safeParse(route);
    if (!parsed.success || parsed.data.route_target !== "cell_ingress_guard" ||
        parsed.data.approved_cell_ingress_identity !== options.approvedGuardIdentity)
      return null;
    const at = Date.parse(options.now());
    const expiration = Date.parse(parsed.data.expires_at);
    const physicalLease = options.approvedEdgeLeaseUntil == null
      ? NaN : Date.parse(options.approvedEdgeLeaseUntil);
    // Production observation requires independently operator-attested edge
    // lease covering the approval. An unleased provider can only report 30s
    // instantaneous health and is not eligible for a longer publication.
    if (!Number.isFinite(at) || !Number.isFinite(expiration) || at >= expiration ||
        (options.approvedEdgeLeaseUntil != null &&
         (!Number.isFinite(physicalLease) || physicalLease < expiration ||
          physicalLease <= at || physicalLease - at > 3_600_000)))
      return null;
    const edge = await observeV06PublicGuardPreflight({
      publicOrigin: options.publicOrigin,
      approvedGuardIdentity: options.approvedGuardIdentity,
      operatorSecret: options.operatorSecret,
      exposureId: parsed.data.exposure_id,
      ...(options.fetcher == null ? {} : { fetcher: options.fetcher }),
    });
    if (edge.state !== "REACHABLE") return null;
    let target: { address: string; port: number } | null;
    try { target = await options.resolveApprovedPrivateTarget(parsed.data.private_target_ref); }
    catch { return null; }
    if (target == null ||
        !allowedTarget(target.address, options.allowLoopbackForTest === true) ||
        !Number.isInteger(target.port) || target.port < 1 || target.port > 65535 ||
        !(await tcpLive(target.address, target.port, 1500))) return null;
    const fresh = Date.parse(options.now());
    if (!Number.isFinite(fresh) || fresh >= expiration) return null;
    // This receipt attests live operator edge + this trusted private target,
    // not backend HTTP status, tenant end-user auth or future lease currentness.
    return {
      exposure_id: parsed.data.exposure_id,
      route_generation: parsed.data.route_generation,
      owner_id: parsed.data.owner_id, lease_id: parsed.data.lease_id,
      epoch: parsed.data.epoch,
      agent_incarnation_id: parsed.data.agent_incarnation_id,
      observed_cell_ingress_identity: parsed.data.approved_cell_ingress_identity,
      verified_target_ref: parsed.data.private_target_ref,
      active_until: new Date(options.approvedEdgeLeaseUntil == null
        ? Math.min(expiration, fresh + 30_000)
        : Math.min(expiration, physicalLease)).toISOString(),
      observed_health: "healthy",
    };
  }
  return {
    ensureRoute: observe,
    observeRoute: observe,
    // This provider CANNOT withdraw the externally operator-managed DNS/TLS
    // mapping. CP must withdraw K01 to prevent Worker effects, then report
    // physical edge withdrawal as uncertain until operator confirms it.
    withdrawRoute: async () => false,
  };
}

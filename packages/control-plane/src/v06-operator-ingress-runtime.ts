/**
 * CJ7 trusted operator Cell ingress composer. The only external-facing
 * attachment is to an already-authorized operator tunnel/TLS proxy: this
 * factory itself binds ONLY 127.0.0.1, NEVER public/Worker interfaces.
 *
 * End-to-end requests must traverse K01 HEALTHY route → G01 live CP
 * currentness → approved cell-private backend. Neither a K01 projection
 * nor a successful loopback bind constitutes external provider/TLS proof.
 */
import { V06ExposureRoutePlanSchema } from "../../contracts/src/v06-service.ts";
import type { V06ExposureRoutePlan } from "../../contracts/src/v06-service.ts";
import { createV06CellIngressGuard } from "../../network/src/v06-ingress-guard.ts";
import { createV06OperatorProxyServer } from "../../network/src/v06-operator-proxy.ts";
import { createV06IngressCurrentnessReader } from "./v06-ingress-currentness.ts";
import type {
  V06IngressCurrentnessStore, V06IngressCurrentnessRegistry,
} from "./v06-ingress-currentness.ts";

export interface V06OperatorIngressRuntimePorts {
  /** Deployment and Cell identity are trusted boot-time configuration. */
  deployment: { tenant: string; deployment_id: string };
  approved_cell_ingress_identity: string;
  /** Operator-secret bearer is resolved outside all HTTP/MCP inputs. */
  operator_bearer_secret: string;
  /** The exact current CP Store/Agent read sources — no cached projections. */
  store: V06IngressCurrentnessStore;
  registry: V06IngressCurrentnessRegistry;
  /** Trusted operator-approved mapping, not caller or K01 payload host:port. */
  resolveApprovedPrivateTarget: (ref: string) =>
    Promise<{ address: string; port: number } | null>;
  now: () => string;
  streamRecheckMs?: number;
  /** Independently verified real caller; bridge bearer alone is insufficient. */
  verifiedCaller?: NonNullable<Parameters<typeof createV06OperatorProxyServer>[0]["verifiedCaller"]>;
}

/**
 * A guarded loopback ingress that composes existing K01/G01/NET001 checks.
 * Does not auto-publish an exposure or install an external tunnel. No
 * provider receipt can be fabricated by this process.
 */
export function createV06OperatorIngressRuntime(ports: V06OperatorIngressRuntimePorts) {
  const domain = Object.freeze({ ...ports.deployment });
  if (!domain.tenant || !domain.deployment_id ||
      domain.tenant.trim() !== domain.tenant ||
      domain.deployment_id.trim() !== domain.deployment_id) {
    throw new Error("operator ingress requires exact deployment domain");
  }
  const currentness = createV06IngressCurrentnessReader({
    domain, store: ports.store, registry: ports.registry,
  });
  const guard = createV06CellIngressGuard({
    approved_cell_ingress_identity: ports.approved_cell_ingress_identity,
    currentness, now: ports.now,
  });
  const proxy = createV06OperatorProxyServer({
    token: ports.operator_bearer_secret,
    preflightGuardIdentity: ports.approved_cell_ingress_identity,
    guard,
    ...(ports.verifiedCaller == null ? {} : { verifiedCaller: ports.verifiedCaller }),
    streamRecheckMs: ports.streamRecheckMs,
    async readRoute(exposureId): Promise<V06ExposureRoutePlan | null> {
      try {
        const rec = ports.store.getV06ProductRecord({
          effective_tenant: domain.tenant, record_kind: "exposure",
          record_id: exposureId,
        });
        if (rec?.state !== "HEALTHY") return null;
        const parsed = V06ExposureRoutePlanSchema.safeParse(rec.payload);
        if (!parsed.success || parsed.data.exposure_id !== exposureId ||
            parsed.data.effective_tenant !== domain.tenant ||
            parsed.data.deployment_id !== domain.deployment_id ||
            parsed.data.approved_cell_ingress_identity !== ports.approved_cell_ingress_identity) {
          return null;
        }
        return parsed.data;
      } catch {
        return null;
      }
    },
    resolveApprovedPrivateTarget: ports.resolveApprovedPrivateTarget,
  });
  return {
    /** A returned port is only a localhost adapter, NOT an external URL. */
    listenLoopback: (port: number) => proxy.listenLoopback(port),
    address: () => proxy.address(),
    close: () => proxy.close(),
  };
}

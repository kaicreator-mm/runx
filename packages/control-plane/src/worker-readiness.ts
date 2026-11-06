/**
 * C03 trusted worker readiness envelope.
 *
 * This module derives worker-facing readiness identity only from the durable,
 * lease-bound C02 WorkerLaunchPlan. Request/bootstrap env is never an input.
 */
import { EcfError, WorkerLaunchPlanSchema } from "@ecf/contracts";
import {
  compileCellProxyLaunchPlanFromWorkerPlan,
} from "./cell-network.ts";

export interface WorkerReadinessEnvOptions {
  plan: unknown;
  leaseId: string;
  timeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}

/**
 * Build immutable worker env from the exact persisted plan.
 *
 * A WorkerLaunchPlan is Cell-bound. C03 requires its HTTPS proxy endpoint;
 * only leases without a persisted Cell plan remain on the legacy non-Cell path.
 */
export function workerReadinessEnvFromPlan(
  options: WorkerReadinessEnvOptions,
): Readonly<Record<string, string>> {
  // The existing C02 compiler verifies the snapshot digest and lease identity;
  // do not import C02's private parser or rebuild authority from request env.
  const proxy = compileCellProxyLaunchPlanFromWorkerPlan(options.plan, options.leaseId);
  if (proxy == null) {
    throw new EcfError("validation", "trusted Cell WorkerLaunchPlan must include an HTTPS proxy endpoint for worker readiness");
  }
  const plan = WorkerLaunchPlanSchema.parse(options.plan);

  const httpsProxy = proxy.workerEnv.HTTPS_PROXY;
  if (httpsProxy == null || httpsProxy === "") {
    throw new EcfError("validation", "trusted Cell proxy plan requires an HTTPS proxy endpoint for worker readiness");
  }

  const timeoutMs = options.timeoutMs ?? 5_000;
  const backoffBaseMs = options.backoffBaseMs ?? 1_000;
  const backoffMaxMs = options.backoffMaxMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
    throw new EcfError("validation", "worker readiness timeout must be an integer from 100 to 30000 ms");
  }
  if (!Number.isInteger(backoffBaseMs) || backoffBaseMs < 100 || backoffBaseMs > 30_000) {
    throw new EcfError("validation", "worker readiness backoff base must be an integer from 100 to 30000 ms");
  }
  if (!Number.isInteger(backoffMaxMs) || backoffMaxMs < backoffBaseMs || backoffMaxMs > 300_000) {
    throw new EcfError("validation", "worker readiness backoff max must be >= base and <= 300000 ms");
  }

  const httpProxy = proxy.workerEnv.HTTP_PROXY ?? "";
  return Object.freeze({
    ...proxy.workerEnv,
    HTTP_PROXY: httpProxy,
    http_proxy: httpProxy,
    HTTPS_PROXY: httpsProxy,
    https_proxy: httpsProxy,
    ALL_PROXY: httpsProxy,
    all_proxy: httpsProxy,
    NO_PROXY: "",
    no_proxy: "",
    ECF_CELL_ID: plan.cellId,
    ECF_CELL_CONFIG_REVISION: plan.configRevision,
    ECF_CELL_PROXY_HTTPS_URL: httpsProxy,
    ECF_WORKER_READINESS_ENABLED: "1",
    ECF_WORKER_READINESS_TIMEOUT_MS: String(timeoutMs),
    ECF_WORKER_READINESS_BACKOFF_BASE_MS: String(backoffBaseMs),
    ECF_WORKER_READINESS_BACKOFF_MAX_MS: String(backoffMaxMs),
  });
}


/** Refuse request-owned proxy or Cell fields whenever the trusted plan enables readiness. */
export function assertNoCallerWorkerReadinessOverride(
  requestEnv: Readonly<Record<string, string>>,
  trustedEnv: Readonly<Record<string, string>>,
): void {
  if (trustedEnv.ECF_WORKER_READINESS_ENABLED !== "1") return;
  // Proxy variables are projected from the trusted plan after request env,
  // including empty NO_PROXY values that prevent caller bypass. Only identity
  // and readiness-control metadata are rejected rather than overridden.
  const forbidden = new Set([
    "ECF_CELL_ID",
    "ECF_CELL_CONFIG_REVISION",
    "ECF_CELL_PROXY_HTTPS_URL",
    "ECF_WORKER_READINESS_ENABLED",
    "ECF_WORKER_READINESS_TIMEOUT_MS",
    "ECF_WORKER_READINESS_BACKOFF_BASE_MS",
    "ECF_WORKER_READINESS_BACKOFF_MAX_MS",
    // Docker backend endpoint/context must remain the same local Engine that
    // the bootstrap runtime probe validates and whose socket is mounted.
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "DOCKER_TLS_VERIFY",
    "DOCKER_CERT_PATH",
  ]);
  const attempted = Object.keys(requestEnv).find((key) => forbidden.has(key.toUpperCase()));
  if (attempted) {
    throw new EcfError("validation", `bootstrap env key ${attempted} is reserved by the trusted Cell worker-readiness plan`);
  }
}

/**
 * C03 trusted worker readiness envelope.
 *
 * This module derives worker-facing readiness identity only from the durable,
 * lease-bound C02 WorkerLaunchPlan. Request/bootstrap env is never an input.
 */
import { EcfError } from "@ecf/contracts";
import {
  compileCellProxyLaunchPlanFromWorkerPlan,
  parseWorkerLaunchPlanSnapshot,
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
 * A plan without private proxy endpoints remains a legacy non-Cell bootstrap.
 * Once a proxy is configured, HTTPS_PROXY is mandatory because the worker
 * admission gate proves an HTTPS CONNECT path before the agent can register.
 */
export function workerReadinessEnvFromPlan(
  options: WorkerReadinessEnvOptions,
): Readonly<Record<string, string>> {
  const plan = parseWorkerLaunchPlanSnapshot(options.plan, options.leaseId);
  const proxy = compileCellProxyLaunchPlanFromWorkerPlan(plan, options.leaseId);
  if (proxy == null) return Object.freeze({});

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

  return Object.freeze({
    ...proxy.workerEnv,
    ECF_CELL_ID: plan.cellId,
    ECF_CELL_CONFIG_REVISION: plan.configRevision,
    ECF_CELL_PROXY_HTTPS_URL: httpsProxy,
    ECF_WORKER_READINESS_ENABLED: "1",
    ECF_WORKER_READINESS_TIMEOUT_MS: String(timeoutMs),
    ECF_WORKER_READINESS_BACKOFF_BASE_MS: String(backoffBaseMs),
    ECF_WORKER_READINESS_BACKOFF_MAX_MS: String(backoffMaxMs),
  });
}

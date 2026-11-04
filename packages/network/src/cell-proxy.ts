import { CellProxyEndpointSchema, EcfError } from "@ecf/contracts";
import type { CellProxyEndpoint } from "@ecf/contracts";

export interface CellProxyProbeResponse {
  readonly status: number;
}

export type CellProxyProbeFetcher = (
  url: string,
  init: { method: "GET"; redirect: "manual"; signal: AbortSignal },
) => Promise<CellProxyProbeResponse>;

export interface CellProxyProbeOptions {
  /** Hard wall-clock bound; defaults to 3000ms and is capped at 30000ms. */
  readonly timeoutMs?: number;
  readonly fetcher?: CellProxyProbeFetcher;
  readonly now?: () => number;
}

export type CellProxyProbeResult =
  | {
      readonly status: "ready";
      readonly endpointId: string;
      readonly checkedAtMs: number;
      readonly durationMs: number;
      readonly httpStatus: number;
    }
  | {
      readonly status: "not_ready";
      readonly endpointId: string;
      readonly reason: "invalid_endpoint" | "timeout" | "network_error" | "http_status";
      readonly checkedAtMs: number;
      readonly durationMs: number;
      readonly httpStatus?: number;
    };

const defaultFetcher: CellProxyProbeFetcher = (url, init) => fetch(url, init);

/**
 * Probe the operator-managed endpoint's configured readiness path.
 * This never creates or manages a listener. The fetcher is injectable so
 * deterministic tests cannot accidentally reach a real network.
 */
export async function probeCellProxyEndpoint(
  input: unknown,
  options: CellProxyProbeOptions = {},
): Promise<CellProxyProbeResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const rawId = input !== null && typeof input === "object" &&
    typeof (input as { id?: unknown }).id === "string"
    ? (input as { id: string }).id
    : "unknown";
  let endpoint: CellProxyEndpoint;
  try {
    endpoint = CellProxyEndpointSchema.parse(input);
  } catch {
    return {
      status: "not_ready", endpointId: rawId, reason: "invalid_endpoint",
      checkedAtMs: now(), durationMs: Math.max(0, now() - startedAt),
    };
  }

  if (endpoint.readiness.path.startsWith("//")) {
    return {
      status: "not_ready", endpointId: endpoint.id, reason: "invalid_endpoint",
      checkedAtMs: now(), durationMs: Math.max(0, now() - startedAt),
    };
  }

  const timeoutMs = options.timeoutMs ?? 3_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) {
    throw new EcfError("validation", "Cell proxy probe timeout must be an integer in 1..30000ms");
  }
  const target = new URL(endpoint.readiness.path, endpoint.workerProxyUrl).toString();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("CELL_PROXY_PROBE_TIMEOUT"));
      }, timeoutMs);
    });
    const response = await Promise.race([
      (options.fetcher ?? defaultFetcher)(target, { method: "GET", redirect: "manual", signal: controller.signal }),
      timeout,
    ]);
    const checkedAtMs = now();
    const durationMs = Math.max(0, checkedAtMs - startedAt);
    if (!Number.isInteger(response.status) || response.status < 200 || response.status >= 300) {
      return {
        status: "not_ready", endpointId: endpoint.id, reason: "http_status",
        checkedAtMs, durationMs, httpStatus: response.status,
      };
    }
    return {
      status: "ready", endpointId: endpoint.id, checkedAtMs, durationMs,
      httpStatus: response.status,
    };
  } catch (error) {
    const checkedAtMs = now();
    const durationMs = Math.max(0, checkedAtMs - startedAt);
    const timedOut = controller.signal.aborted ||
      (error instanceof Error && error.message === "CELL_PROXY_PROBE_TIMEOUT");
    return {
      status: "not_ready", endpointId: endpoint.id,
      reason: timedOut ? "timeout" : "network_error",
      checkedAtMs, durationMs,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

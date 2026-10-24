import { isRequestDeadlineExceeded, withWholeRequestDeadline, DEFAULT_CP_DEADLINE_MS } from "./transport/deadline.ts";
/**
 * Thin control-plane HTTP client for the admin backend (jobs, leases, pool,
 * woodpecker, evidence). Errors surface as CpError with the CP's error code.
 */
export class CpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * T06 F-G02: bounded incremental CP log reads. The Admin side mirrors the CP
 * LogsQuerySchema ceiling (control-plane store LOG_LIST_MAX_LIMIT); hostile
 * or garbage inputs are clamped here so no caller can request the whole
 * history through this client.
 */
export const CP_LOG_LIST_MAX_LIMIT = 1000;

export interface CpClientOptions {
  fetchImpl?: typeof fetch;
  adminToken?: string;
  /** Whole fetch+body deadline, default 30 seconds; test override only. */
  deadlineMs?: number;
}

export class CpClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly adminToken: string;
  private readonly deadlineMs: number;

  constructor(baseUrl: string, opts: CpClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    // Lazy indirection: resolve the global fetch per call so tests can swap it
    // after server construction (and runtimes can patch it).
    this.fetchImpl = opts.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    this.adminToken = opts.adminToken ?? "";
    this.deadlineMs = opts.deadlineMs ?? DEFAULT_CP_DEADLINE_MS;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    try {
      return await withWholeRequestDeadline(async (signal) => {
        const resp = await this.fetchImpl(this.baseUrl + path, {
          method,
          headers: {
            // Preserve original per-request Bearer and conditional content-type.
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...(this.adminToken ? { authorization: `Bearer ${this.adminToken}` } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        });
        if (!resp.ok) {
          let code = `http_${resp.status}`;
          let message = `control plane ${resp.status} for ${method} ${path}`;
          try {
            const err = (await resp.json()) as { error?: { code?: string; message?: string } };
            if (err.error?.code) code = err.error.code;
            if (err.error?.message) message = err.error.message;
          } catch {
            /* keep defaults on invalid error bodies, as before */
          }
          throw new CpError(resp.status, code, message);
        }
        return (await resp.json()) as T;
      }, this.deadlineMs);
    } catch (error) {
      if (isRequestDeadlineExceeded(error)) {
        // A mutation may already have committed remotely; never suggest an
        // automatic replay or claim a deterministic failure/no-op.
        const mutation = method !== "GET" && method !== "HEAD";
        throw new CpError(
          504,
          mutation ? "OUTCOME_UNKNOWN" : "unavailable",
          mutation
            ? "OUTCOME_UNKNOWN: control plane mutation completion cannot be determined; do not blindly retry"
            : "control plane read deadline exceeded",
        );
      }
      throw error;
    }
  }

  health(): Promise<unknown> {
    return this.call("GET", "/v1/health");
  }
  listJobs(params: { state?: string; tenant?: string } = {}): Promise<{ jobs: unknown[] } | unknown[]> {
    const qs = new URLSearchParams();
    if (params.state) qs.set("state", params.state);
    if (params.tenant) qs.set("tenant", params.tenant);
    const suffix = qs.size > 0 ? `?${qs}` : "";
    return this.call("GET", `/v1/jobs${suffix}`);
  }
  getJob(id: string): Promise<unknown> {
    return this.call("GET", `/v1/jobs/${encodeURIComponent(id)}`);
  }
  /**
   * Bounded incremental log page (T06 F-G02): fetch entries after the
   * continuation cursor, capped at an explicit `limit` (clamped to
   * CP_LOG_LIST_MAX_LIMIT; an invalid limit is omitted so the CP applies its
   * own bounded default). Cursor semantics match the CP/store predicate
   * `seq > after_seq`: an absent/invalid cursor omits the param entirely so
   * the read starts at the beginning (seq 0); a present cursor — 0 included —
   * is a real boundary (seq 0 itself is then excluded, e.g. the follow poll
   * after a window that already rendered seq 0).
   */
  getJobLogs(id: string, afterSeq?: number, limit?: number): Promise<unknown> {
    const qs = new URLSearchParams();
    if (typeof afterSeq === "number" && Number.isSafeInteger(afterSeq) && afterSeq >= 0) {
      qs.set("after_seq", String(afterSeq));
    }
    if (typeof limit === "number" && Number.isInteger(limit) && limit >= 1) {
      qs.set("limit", String(Math.min(limit, CP_LOG_LIST_MAX_LIMIT)));
    }
    const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
    return this.call("GET", `/v1/jobs/${encodeURIComponent(id)}/logs${suffix}`);
  }
  getJobEvidence(id: string): Promise<unknown> {
    return this.call("GET", `/v1/jobs/${encodeURIComponent(id)}/evidence`);
  }
  getJobArtifacts(id: string): Promise<unknown> {
    return this.call("GET", `/v1/jobs/${encodeURIComponent(id)}/artifacts`);
  }
  submitJob(spec: unknown): Promise<unknown> {
    return this.call("POST", "/v1/jobs", spec);
  }
  cancelJob(id: string): Promise<unknown> {
    return this.call("POST", `/v1/jobs/${encodeURIComponent(id)}/cancel`);
  }
  listLeases(params: { purpose?: string } = {}): Promise<unknown> {
    const qs = params.purpose ? `?purpose=${encodeURIComponent(params.purpose)}` : "";
    return this.call("GET", `/v1/leases${qs}`);
  }
  listWoodpeckerLeases(): Promise<unknown[]> {
    return this.call("GET", "/v1/woodpecker/leases?purpose=woodpecker");
  }
  releaseLease(id: string, reason: string): Promise<unknown> {
    return this.call("POST", `/v1/leases/${encodeURIComponent(id)}/release`, { reason });
  }
  listPoolNodes(): Promise<unknown> {
    return this.call("GET", "/v1/pool/nodes");
  }
  registerPoolNode(node: unknown): Promise<unknown> {
    return this.call("POST", "/v1/pool/nodes", node);
  }
}

/**
 * Control-plane client (§11: outbound only). The agent never exposes inbound
 * endpoints; everything goes through this client over HTTPS with a Bearer
 * agent token.
 *
 * Retry policy: transient failures (network errors, timeouts, HTTP 5xx) are
 * retried with exponential backoff + jitter. Heartbeat call failures surface
 * to the caller (AgentLoop), which counts them toward the missed-heartbeat
 * limit feeding the local reaper (§17.4). Auth failures (401) and epoch-fence
 * conflicts (409 stale_epoch, §17.3) are NEVER retried — they are surfaced
 * immediately as EcfError("unauthorized" | "stale_epoch" | "conflict").
 */
import {
  EcfError,
  HeartbeatResponseSchema,
  type AgentStatusEvent,
  type ArtifactReadyEvent,
  type HeartbeatRequest,
  type HeartbeatResponse,
  type LogChunk,
  type NetworkReport,
} from "@ecf/contracts";

/** Minimal interface the agent needs from the control plane. */
export interface ControlPlaneClient {
  heartbeat(req: HeartbeatRequest): Promise<HeartbeatResponse>;
  sendStatus(event: AgentStatusEvent): Promise<void>;
  sendLogs(chunks: LogChunk[]): Promise<void>;
  sendArtifact(event: ArtifactReadyEvent): Promise<void>;
  sendNetwork(report: NetworkReport): Promise<void>;
}

export interface FetchResponseLike {
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export interface FetchInitLike {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}

export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>;

export interface HttpControlPlaneClientOptions {
  /** Injectable fetch (tests stub this; no real network in tests). */
  fetchImpl?: FetchLike;
  /** Per-call timeout in ms (AbortSignal-driven). Default 10_000. */
  timeoutMs?: number;
  /** Transient-failure retries per call (in addition to the first attempt). Default 3. */
  maxRetries?: number;
  /** Base backoff delay. Default 250. */
  baseDelayMs?: number;
  /** Jitter source, injectable for determinism. Default Math.random. */
  rng?: () => number;
  /** Injectable sleep so tests can no-op/backoff instantly. */
  sleep?: (ms: number) => Promise<void>;
  /** Extra headers (e.g. mTLS is handled at the transport level in prod). */
  headers?: Record<string, string>;
}

/** Internal marker for retryable failures (network / timeout / 5xx). */
class TransientError extends Error {}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export class HttpControlPlaneClient implements ControlPlaneClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly rng: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly headers: Record<string, string>;
  private failures = 0;

  constructor(baseUrl: string, token: string, opts: HttpControlPlaneClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init as RequestInit) as Promise<FetchResponseLike>);
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.baseDelayMs = opts.baseDelayMs ?? 250;
    this.rng = opts.rng ?? Math.random;
    this.sleep = opts.sleep ?? defaultSleep;
    this.headers = opts.headers ?? {};
  }

  /** Consecutive failed calls (any endpoint). Reset to 0 on any success. */
  getConsecutiveFailures(): number {
    return this.failures;
  }

  async heartbeat(req: HeartbeatRequest): Promise<HeartbeatResponse> {
    const json = await this.post("/v1/agent/heartbeat", req);
    return HeartbeatResponseSchema.parse(json);
  }

  async sendStatus(event: AgentStatusEvent): Promise<void> {
    await this.post("/v1/agent/status", event);
  }

  async sendLogs(chunks: LogChunk[]): Promise<void> {
    if (chunks.length === 0) return;
    // Wire shape = the S0 authority (#222, v0.4-LOGS-1): a BARE array of
    // LogChunk — the ingestion route parses z.array(LogChunkSchema), and every
    // sibling agent endpoint likewise posts the bare S0-typed payload. The
    // former `{ chunks }` envelope was the deviating side (400 on every batch).
    await this.post("/v1/agent/logs", chunks);
  }

  async sendArtifact(event: ArtifactReadyEvent): Promise<void> {
    await this.post("/v1/agent/artifacts", event);
  }

  async sendNetwork(report: NetworkReport): Promise<void> {
    await this.post("/v1/agent/network", report);
  }

  private async post(pathname: string, body: unknown): Promise<unknown> {
    const url = `${this.baseUrl}${pathname}`;
    let lastError: unknown = new EcfError("internal", "request not attempted");
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (attempt > 0) {
        const backoff = this.baseDelayMs * 2 ** (attempt - 1);
        const jitter = Math.floor(this.rng() * this.baseDelayMs);
        await this.sleep(backoff + jitter);
      }
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(new Error(`request timeout after ${this.timeoutMs}ms`)), this.timeoutMs);
      try {
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.token}`,
            "content-type": "application/json",
            ...this.headers,
          },
          body: JSON.stringify(body),
          signal: ac.signal,
        });
        if (res.status === 401) {
          // Never retried: bad/revoked token must surface (§16, §17.3).
          throw this.recordFailure(new EcfError("unauthorized", `control plane rejected agent token (HTTP 401) on ${pathname}`));
        }
        if (res.status === 409) {
          const errBody = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
          const code = errBody.error?.code;
          if (code === "stale_epoch") {
            throw this.recordFailure(
              new EcfError("stale_epoch", errBody.error?.message ?? `stale epoch rejected by control plane on ${pathname}`),
            );
          }
          throw this.recordFailure(new EcfError("conflict", errBody.error?.message ?? `conflict (HTTP 409) on ${pathname}`));
        }
        if (res.status >= 500) {
          throw new TransientError(`control plane HTTP ${res.status} on ${pathname}`);
        }
        if (res.status < 200 || res.status >= 300) {
          const text = await res.text().catch(() => "");
          throw this.recordFailure(new EcfError("internal", `control plane HTTP ${res.status} on ${pathname}: ${text.slice(0, 200)}`));
        }
        const json = res.status === 204 ? undefined : await res.json().catch(() => undefined);
        this.failures = 0;
        return json;
      } catch (err) {
        if (err instanceof TransientError || this.isAbortOrNetwork(err)) {
          lastError = err;
          if (attempt === this.maxRetries) {
            throw this.recordFailure(
              new EcfError("internal", `${pathname} failed after ${attempt + 1} attempts: ${describe(err)}`),
            );
          }
          continue;
        }
        if (err instanceof EcfError) throw err;
        throw this.recordFailure(new EcfError("internal", `${pathname} failed: ${describe(err)}`));
      } finally {
        clearTimeout(timer);
      }
    }
    // Unreachable, but keeps TS happy.
    throw this.recordFailure(new EcfError("internal", `${pathname} failed: ${describe(lastError)}`));
  }

  private isAbortOrNetwork(err: unknown): boolean {
    if (err instanceof Error) {
      if (err.name === "AbortError") return true;
      if (err.name === "TimeoutError") return true;
      // fetch network failures: TypeError (undici) or our abort reason.
      if (err instanceof TypeError) return true;
      if (/timeout|aborted|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed/i.test(err.message)) return true;
    }
    return false;
  }

  private recordFailure<T>(err: T): T {
    this.failures++;
    return err;
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Tiny fetch wrapper for the control-plane HTTP API (§15 Generic Job API).
 *
 * - Bearer admin token when configured (control-plane `adminToken`).
 * - JSON in/out; non-2xx responses are surfaced as EcfError with the code
 *   from the response body `{error:{code,message,details}}` (api.ts contract).
 * - Injectable fetch for tests (no real network in unit tests).
 */
import { EcfError } from "@ecf/contracts";
import type { ErrorCode } from "@ecf/contracts";

export type CliFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export interface CpClientOptions {
  baseUrl: string;
  /** Admin token (sent as `Authorization: Bearer …`) when set. */
  token?: string | null;
  fetchImpl?: CliFetch;
}

const defaultFetch: CliFetch = (url, init) => fetch(url, init as RequestInit) as Promise<{ status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export class CpClient {
  private readonly baseUrl: string;
  private readonly token: string | null;
  private readonly fetchImpl: CliFetch;

  constructor(opts: CpClientOptions) {
    if (!opts.baseUrl) throw new EcfError("validation", "control-plane base URL is required (--cp or ECF_CP_URL)");
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.token = opts.token ?? null;
    this.fetchImpl = opts.fetchImpl ?? defaultFetch;
  }

  async request<T>(method: string, path: string, opts: { body?: unknown; query?: Record<string, string | number | undefined> } = {}): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (this.token) headers.authorization = `Bearer ${this.token}`;

    let res: { status: number; json(): Promise<unknown>; text(): Promise<string> };
    try {
      res = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
    } catch (err) {
      throw new EcfError(
        "provider_error",
        `cannot reach control plane at ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const text = await res.text();
    let data: unknown = null;
    if (text !== "") {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (res.status >= 200 && res.status < 300) return data as T;

    // Surface the API's structured error ({error:{code,message,details}}).
    const body = data as { error?: { code?: string; message?: string; details?: unknown } } | null;
    const code = (body?.error?.code ?? (res.status === 401 ? "unauthorized" : res.status === 404 ? "not_found" : "internal")) as ErrorCode;
    const message = body?.error?.message ?? `HTTP ${res.status} from ${method} ${path}`;
    throw new EcfError(code, message, body?.error?.details ?? { status: res.status, body: data });
  }

  // -- convenience wrappers (paths mirror control-plane api.ts) --------------

  health(): Promise<{ ok: boolean; deployment: string }> {
    return this.request("GET", "/v1/health");
  }

  submitJob(spec: unknown): Promise<{ job: JobWire; created: boolean }> {
    return this.request("POST", "/v1/jobs", { body: spec });
  }

  getJob(id: string): Promise<{ job: JobWire; lease: unknown; evidence_ids: string[] }> {
    return this.request("GET", `/v1/jobs/${encodeURIComponent(id)}`);
  }

  listJobs(state?: string): Promise<{ jobs: JobWire[] }> {
    return this.request("GET", "/v1/jobs", { query: { state } });
  }

  cancelJob(id: string): Promise<{ job: JobWire }> {
    return this.request("POST", `/v1/jobs/${encodeURIComponent(id)}/cancel`);
  }

  getLogs(id: string, afterSeq?: number): Promise<{ logs: LogWire[] }> {
    return this.request("GET", `/v1/jobs/${encodeURIComponent(id)}/logs`, { query: { after_seq: afterSeq } });
  }

  getArtifacts(id: string): Promise<{ artifacts: ArtifactWire[] }> {
    return this.request("GET", `/v1/jobs/${encodeURIComponent(id)}/artifacts`);
  }

  getEvidence(id: string): Promise<{ evidence: EvidenceWire[] }> {
    return this.request("GET", `/v1/jobs/${encodeURIComponent(id)}/evidence`);
  }

  listLeases(state?: string): Promise<{ leases: LeaseWire[] }> {
    return this.request("GET", "/v1/leases", { query: { state } });
  }

  /** POST /v1/leases/:id/release (woodpecker integration endpoint). */
  releaseLease(id: string, reason: string): Promise<unknown> {
    return this.request("POST", `/v1/leases/${encodeURIComponent(id)}/release`, { body: { reason } });
  }

  poolNodes(): Promise<{ nodes: PoolNodeWire[]; state: PoolStateWire }> {
    return this.request("GET", "/v1/pool/nodes");
  }

  registerPoolNode(node: Record<string, unknown>): Promise<{ node: PoolNodeWire }> {
    return this.request("POST", "/v1/pool/nodes", { body: node });
  }
}

// ---------------------------------------------------------------------------
// Loose wire types (the server is the source of truth; the CLI only renders)
// ---------------------------------------------------------------------------

export interface JobWire {
  job_id: string;
  spec: Record<string, unknown>;
  state: string;
  attempt: number;
  lease_id: string | null;
  placement_id: string | null;
  cancel_requested: boolean;
  created_at: string;
  updated_at: string;
  queued_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  result: {
    state: string;
    exit_code: number | null;
    message: string | null;
    artifacts: unknown[];
    network_usage: unknown;
    cost: Record<string, number> | null;
    attempts: number;
    started_at: string | null;
    finished_at: string | null;
  } | null;
  last_error: string | null;
}

export interface LogWire {
  job_id: string;
  seq: number;
  stream: string;
  text: string;
  at: string;
}

export interface ArtifactWire {
  id: string;
  job_id: string | null;
  kind: string;
  uri: string;
  size_bytes: number | null;
  sha256: string | null;
  content_type: string | null;
  created_at: string;
}

export interface EvidenceWire {
  decision: {
    decision_id: string;
    job_id: string;
    job_attempt: number;
    at: string;
    catalog_fetched_at: string | null;
    spec_hash: string;
    candidates_considered: number;
    rejections: { candidate: string; stage: string; reason: string }[];
    selected:
      | { kind: "fixed_pool"; node_id: string; vcpu: number; memory_gib: number; region?: string | null }
      | { kind: "elastic"; offer_id: string; offer: Record<string, unknown> }
      | null;
    fallback_chain: string[];
    fixed_pool_state: Record<string, unknown> | null;
    storage_locality: Record<string, unknown> | null;
    network: Record<string, unknown> | null;
    estimated_cost: Record<string, number> | null;
    node_image_revision: string | null;
    runtime: { digest: string; image: string; cache_hit_expected: boolean | null } | null;
  };
  acquire_result: Record<string, unknown> | null;
  lease_id: string | null;
  runtime_cache_hit: boolean | null;
  actual_network_usage: Record<string, unknown> | null;
  actual_cost: Record<string, number> | null;
  outcome_state: string | null;
  updated_at: string | null;
}

export interface LeaseWire {
  lease_id: string;
  tenant: string;
  epoch: number;
  provider: string;
  account: string;
  resource_class: string;
  resource_id: string | null;
  region: string | null;
  zone: string | null;
  isolation: string;
  enforcement: string;
  billing: string;
  state: string;
  expires_at: string;
  idle_until: string | null;
  interruptible: boolean;
  idempotency_key: string;
  created_at: string;
  updated_at: string;
  last_error: string | null;
}

export interface PoolNodeWire {
  node_id: string;
  name: string;
  arch: string;
  isolation: string;
  cpu_total: number;
  memory_gib_total: number;
  status: string;
  agent_id: string | null;
  last_heartbeat: string | null;
  cpu_allocated: number;
  memory_gib_allocated: number;
  region: string | null;
}

export interface PoolStateWire {
  online_nodes: number;
  total_cpu: number;
  free_cpu: number;
  total_memory_gib: number;
  free_memory_gib: number;
  at: string;
}

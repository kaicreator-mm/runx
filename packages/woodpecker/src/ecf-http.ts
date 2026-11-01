/**
 * HttpEcfLeaseClient — REST mapping between the autoscaler and the ECF
 * control plane.
 *
 * ⚠ INTEGRATION CONTRACT (flagged in the package report): the control plane
 * does not necessarily expose these endpoints yet. This module is the SINGLE
 * place where the mapping lives — adjust paths/shapes here when wiring the
 * real control plane.
 *
 *   GET  {controlPlaneUrl}/v1/woodpecker/leases?purpose=woodpecker
 *        → AgentLeaseInfo[]  (bare JSON array, or {"leases": [...]};
 *          B02 #647: live-only server-side, bounded, fail-closed on overflow)
 *   GET  {controlPlaneUrl}/v1/woodpecker/leases/history?purpose=...&cursor=...&limit=...
 *        → {"leases": [...], "next_cursor": "..."}  (paged terminal audit, B02)
 *   POST {controlPlaneUrl}/v1/woodpecker/leases
 *        body: AcquireAgentLeaseRequest → {"lease_id": "..."}
 *        (idempotent by idempotency_key, §17.1 — retries are safe, so 5xx
 *        retry with the same body is correct here)
 *   POST {controlPlaneUrl}/v1/leases/{lease_id}/release
 *        body: {"reason": "..."} → 200/204; 404 counts as success (§17.6
 *        release idempotency)
 *
 * Auth: `Authorization: Bearer <adminToken>` on every call (token injected,
 * never stored in config or audit — P9/§16.2).
 */
import { z } from "zod";
import { EcfError } from "@ecf/contracts";
import {
  errorMessage,
  requestJson,
  zparse,
  type AdminTokenSource,
  type FetchLike,
  type Sleeper,
} from "./http.ts";
import {
  AcquireAgentLeaseRequestSchema,
  AgentLeaseInfoSchema,
  type AcquireAgentLeaseRequest,
  type AgentLeaseInfo,
  type EcfLeaseClient,
  type LeasePurpose,
} from "./types.ts";

export const ECF_LEASE_ENDPOINTS = {
  listAgentLeases: (purpose: string): string => `/v1/woodpecker/leases?purpose=${encodeURIComponent(purpose)}`,
  leaseHistory: (purpose: string, cursor?: string | null, limit?: number): string => {
    const q = new URLSearchParams({ purpose });
    if (cursor != null && cursor !== "") q.set("cursor", cursor);
    if (limit != null) q.set("limit", String(limit));
    return `/v1/woodpecker/leases/history?${q.toString()}`;
  },
  acquireAgentLease: "/v1/woodpecker/leases",
  releaseLease: (leaseId: string): string => `/v1/leases/${encodeURIComponent(leaseId)}/release`,
} as const;

const LeaseListEnvelopeSchema = z.object({
  leases: z.array(z.unknown()),
  /** Server contract: set when the view is INCOMPLETE (never sent today — the
   * CP fails closed above its live cap instead — but the client must never act
   * on a partial listing, B02 #647). */
  truncated: z.boolean().optional(),
  /** Paging marker on the HOT listing endpoint: an incomplete live page. */
  next_cursor: z.string().nullish(),
});

function parseLeaseList(raw: unknown): AgentLeaseInfo[] {
  const items: unknown[] = Array.isArray(raw) ? raw : zparse(LeaseListEnvelopeSchema, raw, "lease list response").leases;
  if (!Array.isArray(raw)) {
    const env = LeaseListEnvelopeSchema.parse(raw);
    // B02 #647 fail-closed: an incomplete page must never drive acquire/release
    // — refuse the whole response instead of returning partial data.
    if (env.truncated === true) {
      throw new EcfError("internal", "lease list response declared truncated; refusing partial autoscaler view");
    }
    if (env.next_cursor != null) {
      throw new EcfError("internal", "lease list response carried next_cursor (incomplete page); refusing partial autoscaler view");
    }
  }
  return items.map((item, i) => zparse(AgentLeaseInfoSchema, item, `lease list item [${i}]`));
}

/** One paged terminal-lease audit entry (B02 #647). */
export interface EcfLeaseHistoryEntry {
  lease_id: string;
  state: AgentLeaseInfo["state"];
  created_at: string;
  updated_at: string;
  agent_name: string | null;
  /** Set once the row went through retention GC; null while still in the hot table. */
  archived_at: string | null;
  [key: string]: unknown;
}

const LeaseHistoryPageSchema = z.object({
  leases: z.array(z.unknown()),
  next_cursor: z.string().nullish(),
  has_more: z.boolean().optional(),
});

const LeaseHistoryEntrySchema = z.object({
  lease_id: z.string().min(1),
  state: AgentLeaseInfoSchema.shape.state,
  created_at: z.string().min(1),
  updated_at: z.string().min(1),
  agent_name: z.string().nullish(),
  archived_at: z.string().nullish(),
});

function parseLeaseHistoryPage(raw: unknown): { leases: EcfLeaseHistoryEntry[]; next_cursor: string | null } {
  const env = zparse(LeaseHistoryPageSchema, raw, "lease history response");
  return {
    leases: env.leases.map((item, i) => {
      const parsed = zparse(LeaseHistoryEntrySchema, item, `lease history item [${i}]`);
      return {
        ...parsed,
        agent_name: parsed.agent_name ?? null,
        archived_at: parsed.archived_at ?? null,
      };
    }),
    next_cursor: env.next_cursor ?? null,
  };
}

const AcquireResponseSchema = z.object({ lease_id: z.string().min(1) });

export interface HttpEcfLeaseClientOptions {
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  sleeper?: Sleeper;
}

export class HttpEcfLeaseClient implements EcfLeaseClient {
  private readonly baseUrl: string;
  private readonly token: AdminTokenSource;
  private readonly fetchImpl: FetchLike;
  private readonly opts: HttpEcfLeaseClientOptions;

  constructor(
    controlPlaneUrl: string,
    adminToken: AdminTokenSource,
    fetchImpl?: FetchLike,
    opts: HttpEcfLeaseClientOptions = {},
  ) {
    if (!controlPlaneUrl) throw new EcfError("validation", "HttpEcfLeaseClient: controlPlaneUrl is required");
    this.baseUrl = controlPlaneUrl.replace(/\/+$/, "");
    this.token = adminToken;
    this.fetchImpl = fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.opts = opts;
  }

  listAgentLeases(purpose: LeasePurpose): Promise<AgentLeaseInfo[]> {
    return requestJson(
      this.fetchImpl,
      this.baseUrl,
      ECF_LEASE_ENDPOINTS.listAgentLeases(purpose),
      this.token,
      parseLeaseList,
      { ...this.opts, api: "ecf control plane" },
    );
  }

  /**
   * B02 (#647): paged audit history over TERMINAL leases (hot rows pending
   * retention GC ∪ archive). Bounded pages — continue from `next_cursor`
   * until null; never a full-history transfer.
   */
  listLeaseHistory(
    purpose: LeasePurpose,
    opts: { cursor?: string | null; limit?: number } = {},
  ): Promise<{ leases: EcfLeaseHistoryEntry[]; next_cursor: string | null }> {
    return requestJson(
      this.fetchImpl,
      this.baseUrl,
      ECF_LEASE_ENDPOINTS.leaseHistory(purpose, opts.cursor, opts.limit),
      this.token,
      parseLeaseHistoryPage,
      { ...this.opts, api: "ecf control plane" },
    );
  }

  async acquireAgentLease(req: AcquireAgentLeaseRequest): Promise<{ lease_id: string }> {
    let body: AcquireAgentLeaseRequest;
    try {
      body = AcquireAgentLeaseRequestSchema.parse(req);
    } catch (err) {
      throw new EcfError("validation", `invalid acquire request: ${errorMessage(err)}`, err);
    }
    return requestJson(
      this.fetchImpl,
      this.baseUrl,
      ECF_LEASE_ENDPOINTS.acquireAgentLease,
      this.token,
      (raw) => zparse(AcquireResponseSchema, raw, "acquire response"),
      { method: "POST", body, ...this.opts, api: "ecf control plane" },
    );
  }

  async releaseLease(leaseId: string, reason: string): Promise<void> {
    try {
      await requestJson(
        this.fetchImpl,
        this.baseUrl,
        ECF_LEASE_ENDPOINTS.releaseLease(leaseId),
        this.token,
        () => undefined,
        { method: "POST", body: { reason }, ...this.opts, api: "ecf control plane" },
      );
    } catch (err) {
      // §17.6: release is idempotent — an unknown/already-released lease is success.
      if (err instanceof EcfError && err.code === "not_found") return;
      throw err;
    }
  }
}

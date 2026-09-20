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
 *        → AgentLeaseInfo[]  (bare JSON array, or {"leases": [...]})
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
  acquireAgentLease: "/v1/woodpecker/leases",
  releaseLease: (leaseId: string): string => `/v1/leases/${encodeURIComponent(leaseId)}/release`,
} as const;

const LeaseListEnvelopeSchema = z.object({ leases: z.array(z.unknown()) });

function parseLeaseList(raw: unknown): AgentLeaseInfo[] {
  const items: unknown[] = Array.isArray(raw) ? raw : zparse(LeaseListEnvelopeSchema, raw, "lease list response").leases;
  return items.map((item, i) => zparse(AgentLeaseInfoSchema, item, `lease list item [${i}]`));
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

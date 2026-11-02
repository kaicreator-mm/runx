/**
 * T09 (#612) — neutral leaf types shared by the admin server composition
 * root, its route registrars and the view helpers.
 *
 * This module is an internal leaf: it imports nothing from the server and
 * exists so registrars never need a runtime import of server.ts (facade
 * cycles stay type-only). `JobLike` / `LeaseLike` were previously declared
 * in server.ts; the facade re-exports them unchanged.
 *
 * `AdminServerContext` is the finite dependency surface handed to the domain
 * route registrars by `createAdminServer`: the server-owned auth/tenant
 * closures (whose single owner is ./auth-policy.ts), the shared page
 * renderer and finite control-plane/store/runtime ports. Registrars receive
 * the context as a parameter; none of them mint credentials or widen it.
 */
import type { FastifyReply, FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AdminStore } from "./users.ts";
import type { AdminRole, AdminUser } from "./users.ts";
import type { AdminRuntime, AdminServerConfig } from "./server-types.ts";

/**
 * Woodpecker connection config, persisted in the admin store (settings table).
 * Moved verbatim from server.ts (T09): the facade re-exports it unchanged and
 * the CI registrar consumes it from this neutral leaf (no runtime import of
 * the server facade from a registrar).
 */
export const WoodpeckerSettingsSchema = z.object({
  /** Woodpecker server URL the scaler calls (queue/agents API), e.g. http://host:8000. */
  serverUrl: z.string().min(1),
  /** URL agents use for WOODPECKER_SERVER — host:9000, no protocol prefix; empty = serverUrl. */
  agentServerUrl: z.string().default(""),
  /** Admin API token (Bearer) for the Woodpecker API. */
  apiToken: z.string().default(""),
  /** Digest-pinned agent image `woodpeckerci/woodpecker-agent:vX@sha256:<64 hex>`. */
  agentImage: z.string().default(""),
  /** Fallback per-agent tokens (WOODPECKER_AGENT_SECRET) for servers without POST /api/agents; one per agent. */
  preProvisionedTokens: z.array(z.string()).default([]),
});

export interface JobLike {
  job_id?: string;
  id?: string;
  state?: string;
  tenant?: string;
  created_at?: string;
  updated_at?: string;
  attempt?: number;
  spec?: { job?: { idempotency_key?: string; tenant?: string; source?: string }; compute?: { cpu?: number; memory_gib?: number }; runtime?: { image?: string; digest?: string }; execution?: { command?: string[] } };
  lease_id?: string | null;
  result?: { state?: string; exit_code?: number | null; message?: string | null } | null;
}

export interface LeaseLike {
  lease_id: string;
  state: string;
  provider: string;
  resource_class: string;
  resource_id?: string | null;
  region?: string | null;
  purpose?: string;
  billing?: string;
  expires_at?: string;
  epoch?: number;
  tenant?: string;
  created_at?: string;
  updated_at?: string;
  /** Lease offer snapshot (price for ⑦ per-instance cost). */
  offer?: { instance_type?: string; price_per_hour?: number; currency?: string } | null;
}

/** Settings-page submit defaults (persisted under the "submitDefaults" key). */
export interface SubmitDefaults {
  provider: string;
  regions: string[];
}

/** Server-minted per-request principal (single owner: ./auth-policy.ts). */
export interface AuthCtx {
  user: AdminUser;
  csrf: string;
  via: "session" | "token";
}

/**
 * Finite control-plane ports used by the legacy domain handlers. The raw
 * CpClient never crosses into a registrar; only these bound methods do.
 */
export interface AdminCpPorts {
  listJobs(params?: { state?: string; tenant?: string }): Promise<unknown>;
  listLeases(params?: { purpose?: string }): Promise<unknown>;
  listPoolNodes(): Promise<unknown>;
  listWoodpeckerLeases(): Promise<unknown>;
  getJob(id: string): Promise<unknown>;
  getJobLogs(id: string, afterSeq?: number, limit?: number): Promise<unknown>;
  getJobEvidence(id: string): Promise<unknown>;
  getJobArtifacts(id: string): Promise<unknown>;
  submitJob(spec: unknown): Promise<unknown>;
  cancelJob(id: string): Promise<unknown>;
  releaseLease(id: string, reason: string): Promise<unknown>;
  registerPoolNode(node: unknown): Promise<unknown>;
}

/**
 * Composition context for the domain route registrars. Auth/session/role/
 * CSRF/tenant policy appears exactly once (./auth-policy.ts closures); the
 * page renderer closes over composition state (config.autoRefreshSeconds +
 * extraNav that the UX ui/ seam appends to).
 */
export interface AdminServerContext {
  config: AdminServerConfig;
  store: AdminStore;
  runtime: AdminRuntime;
  cp: AdminCpPorts;
  /** Bearer/session trust boundary — the ONLY authentication path. */
  requireRole(min: AdminRole): (req: FastifyRequest, reply: FastifyReply) => AuthCtx | undefined;
  /** Enforces existing identity, role, tenant and CSRF with JSON-only denials. */
  requireJsonRole(min: AdminRole): (req: FastifyRequest, reply: FastifyReply) => AuthCtx | undefined;
  /** S01 deployment-effective tenant pin — every role, no admin widening. */
  tenantFilter(auth: AuthCtx): string;
  /** operator-or-above role gate (view-level action visibility). */
  canOperate(auth: AuthCtx): boolean;
  /** Shared SSR renderer over layout + extraNav (composition-owned). */
  page(auth: AuthCtx, title: string, active: string, body: string, refresh?: boolean): string;
  /** Typed 403 page for authenticated-but-underprivileged principals. */
  page403(auth: AuthCtx): string;
  /** Hidden CSRF form field bound to the session token. */
  csrfField(auth: AuthCtx): string;
  /** Audit trail writer (actor = current principal), success paths only. */
  audit(auth: AuthCtx, action: string, target: string, detail?: string): void;
}

/** A domain route registrar: registers its coherent route group on the app. */
export type AdminRouteRegistrar = (app: FastifyInstance, ctx: AdminServerContext) => void;

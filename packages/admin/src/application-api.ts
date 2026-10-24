import { isRequestDeadlineExceeded, withWholeRequestDeadline, DEFAULT_CP_DEADLINE_MS } from "./transport/deadline.ts";
/**
 * API002 — Authenticated Application API (admin side, #127).
 *
 * Admin-side half of the bound-Q1 authenticated internal channel: resolves the
 * caller through the EXISTING admin identity machinery only (session cookie
 * `ecf_session` or Bearer api token via `authFrom` — never a third identity
 * source), derives the effective tenant through the frozen
 * `deriveApplicationTenant` (admin cross-tenant only with the explicit audited
 * selection, audited BEFORE the control-plane call per bound Q8), and carries
 * every domain-bound request to the control plane as a SIGNED REQUEST-BOUND
 * `AdminControlPlaneAssertion` (frozen API001 S0 contract: method, absolute
 * path, body sha256, tenant, role, issued/expiry window, single-use nonce,
 * operation key). Since #214 the HMAC proof additionally covers the canonical
 * principal subject (an HMAC input-domain extension implemented WITHOUT
 * editing the frozen payload schema; see `applicationSubjectBindingInput`).
 *
 * The assertion secret is an operator-configured shared channel credential
 * (bound Q1 interpretation: internal-channel configuration per L2 §9, NOT a
 * new IAM store/role/token kind). Unconfigured => every new route fails closed
 * with the typed 503 unavailable outcome (API002-N6); the legacy admin routes
 * and the CP service token path are untouched and are never principal proof.
 *
 * S4 first holder (bound Q3): `registerApplicationApiRoutes(app, deps)` is
 * invoked additively near the end of `createAdminServer`; no existing
 * registration line is restructured (UX001 owns the later shared UI router).
 */
import { randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { applicationAssertionProof } from "@ecf/contracts";
import {
  APPLICATION_API_CONTRACT_VERSION,
  ApplicationContextUploadRequestSchema,
  ApplicationBuildCreateRequestSchema,
  ApplicationEnvironmentCreateRequestSchema,
  ApplicationExecuteRequestSchema,
  ApplicationInvokeEnvelopeBaseSchema,
  ApplicationLifecycleMutationRequestSchema,
  ApplicationQueryError,
  AdminControlPlaneAssertionSchema,
  canonicalizeApplicationQuery,
  deriveApplicationTenant,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  AdminControlPlaneAssertion,
  ApplicationAssertionPayload,
  ApplicationInvokeEnvelopeBase,
  ApplicationPrincipal,
} from "@ecf/contracts";

export { applicationAssertionSigningInput, APPLICATION_SUBJECT_BINDING_DOMAIN, applicationSubjectBindingInput, applicationAssertionProof } from "@ecf/contracts";

// ---------------------------------------------------------------------------
// Principal resolution (existing machinery only).
// ---------------------------------------------------------------------------

/** Structural subset of the admin server's auth context. */
export interface ApplicationAuthContext {
  user: {
    id: number;
    username: string;
    role: "admin" | "operator" | "viewer";
    tenant: string;
  };
  via: "session" | "token";
}

/**
 * Map the resolved admin identity to the frozen `ApplicationPrincipal`.
 * Session users are subjects of kind "user"; Bearer api tokens are machine
 * credentials inheriting their stored role+tenant (PRD §3.2) with subject
 * kind "machine". No other identity source exists (API002-DC-MN-no-new-iam).
 */
export function resolveApplicationPrincipal(auth: ApplicationAuthContext): ApplicationPrincipal {
  if (auth.via === "token") {
    return {
      subject: { kind: "machine", subject_id: auth.user.username, credential_name: auth.user.username.replace(/^token:/, "") },
      role: auth.user.role,
      tenant: auth.user.tenant,
    };
  }
  return {
    subject: { kind: "user", subject_id: String(auth.user.id), username: auth.user.username },
    role: auth.user.role,
    tenant: auth.user.tenant,
  };
}

// ---------------------------------------------------------------------------
// Assertion signing (the admin end of the frozen S0 assertion port).
// ---------------------------------------------------------------------------

export interface ApplicationAssertionChannelConfig {
  /** Shared channel secret; empty/undefined fail-closes every route (N6). */
  secret: string | null | undefined;
  keyId?: string;
  ttlSeconds?: number;
  now?: () => string;
}

export const APPLICATION_ASSERTION_KEY_ID = "application-assertion-v1";
export const APPLICATION_ASSERTION_TTL_SECONDS = 120;

export interface SignAssertionInput {
  channel: ApplicationAssertionChannelConfig;
  principal: ApplicationPrincipal;
  /** Effective (post tenant-derivation) tenant carried in the payload. */
  effectiveTenant: string;
  method: "GET" | "POST";
  /** Absolute external application path (no query string). */
  path: string;
  /** Exact request body that will be forwarded ("" for GET). */
  body: string;
  /**
   * The CANONICAL query representation (contracts canonical form) when the
   * request carries a query. Its sha256 rides the signed payload as the
   * dedicated `query_sha256` field and is covered by the query signing
   * domain — the same assertion authenticates method/path/body/tenant/role/
   * operation AND query (T02 #605; no unsigned side channel).
   */
  query?: string;
  operationKey: string;
}

export function signApplicationAssertion(input: SignAssertionInput): AdminControlPlaneAssertion {
  const secret = input.channel.secret;
  if (secret == null || secret.length < 16) {
    throw new Error("application assertion channel is not configured");
  }
  const keyId = input.channel.keyId ?? APPLICATION_ASSERTION_KEY_ID;
  const now = input.channel.now ?? (() => new Date().toISOString());
  // #320: the CP's trusted clock is intentionally second-granularity
  // (nowIso()). Floor the signer to that same granularity so a legitimate
  // low-latency same-second request cannot appear to come from the future.
  // Flooring shortens validity by <1s; it never widens the admission window.
  const issuedMs = Date.parse(now());
  const issuedAt = new Date(Math.floor(issuedMs / 1000) * 1000).toISOString();
  const ttl = input.channel.ttlSeconds ?? APPLICATION_ASSERTION_TTL_SECONDS;
  const payload: ApplicationAssertionPayload = {
    method: input.method,
    path: input.path,
    body_sha256: sha256Hex(input.body),
    tenant: input.effectiveTenant,
    role: input.principal.role,
    issued_at: issuedAt,
    expires_at: new Date(Date.parse(issuedAt) + ttl * 1000).toISOString(),
    nonce: randomBytes(16).toString("hex"),
    operation_key: input.operationKey,
    ...(input.query == null || input.query === "" ? {} : { query_sha256: sha256Hex(input.query) }),
  };
  return AdminControlPlaneAssertionSchema.parse({
    key_id: keyId,
    payload,
    // #214 subject binding: the proof covers the canonical payload PLUS the
    // canonical principal subject, so the subject riding the envelope below
    // is HMAC-covered end to end (the gateway recomputes over what arrives).
    // T02: a payload carrying query_sha256 additionally covers the canonical
    // query digest under its own signing domain.
    proof: applicationAssertionProof(secret, payload, input.principal.subject),
  });
}

// ---------------------------------------------------------------------------
// Transport (admin -> CP invoke endpoint).
// ---------------------------------------------------------------------------

const UNCONFIGURED_BODY = {
  ok: false as const,
  error: { code: "unavailable", message: "application API assertion channel is not configured", operation_id: null, retryable: false },
};

export interface ApplicationInvokeRequest {
  method: "GET" | "POST";
  path: string;
  body: string | undefined;
  query: string | undefined;
  principal: ApplicationPrincipal;
  effectiveTenant: string;
  operationKey: string;
}

export interface ApplicationInvokeResponse {
  status: number;
  body: { ok: true; result: unknown } | { ok: false; error: { code: string; message: string; operation_id: string | null; retryable: boolean } };
}

export interface ApplicationTransport {
  invoke(request: ApplicationInvokeRequest): Promise<ApplicationInvokeResponse>;
}

export interface ApplicationTransportOptions {
  baseUrl: string;
  channel: ApplicationAssertionChannelConfig;
  fetchImpl?: typeof fetch;
  deadlineMs?: number;
}

/**
 * Transport to the CP `/v1/application/invoke` endpoint. The assertion is the
 * only authentication; the legacy static Bearer service token is NEVER
 * attached. Unconfigured channel => typed 503 without any network call
 * (admin-side fail-closed half of API002-N6).
 */
export function createApplicationAssertionTransport(options: ApplicationTransportOptions): ApplicationTransport {
  const fetchImpl = options.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const base = options.baseUrl.replace(/\/+$/, "");
  return {
    async invoke(request: ApplicationInvokeRequest): Promise<ApplicationInvokeResponse> {
      if (options.channel.secret == null || options.channel.secret.length < 16) {
        return { status: 503, body: UNCONFIGURED_BODY };
      }
      const body = request.body ?? "";
      const query = request.query != null && request.query !== "" ? request.query : undefined;
      let assertion: AdminControlPlaneAssertion;
      try {
        assertion = signApplicationAssertion({
          channel: options.channel,
          principal: request.principal,
          effectiveTenant: request.effectiveTenant,
          method: request.method,
          path: request.path,
          body,
          query,
          operationKey: request.operationKey,
        });
      } catch {
        return { status: 503, body: UNCONFIGURED_BODY };
      }
      // T02 (#605): the wire envelope is the ONE contracts-owned shared
      // schema (ApplicationInvokeEnvelopeBaseSchema) — the same schema the CP
      // gateway admits through (with its CP-side route refinement). The
      // canonical query rides the authenticated envelope field; building the
      // envelope fails closed here rather than emitting a shape the CP would
      // reject (or worse, one it would accept unsigned).
      let envelope: ApplicationInvokeEnvelopeBase;
      try {
        envelope = ApplicationInvokeEnvelopeBaseSchema.parse({
          assertion,
          // The subject rides the invoke channel OUTSIDE the frozen payload and
          // is covered by the assertion HMAC itself (#214 subject binding): the
          // proof above was computed over the canonical payload + this exact
          // subject, so the CP derives BuildSource.uploaded_by from a value the
          // shared secret vouches for; tenant/role stay payload-bound and the
          // subject never widens any authorization decision (#212, #214).
          principal: {
            tenant: request.effectiveTenant,
            role: request.principal.role,
            subject: request.principal.subject,
          },
          request: { method: request.method, path: request.path, body: body === "" ? undefined : body },
          ...(query == null ? {} : { query }),
        });
      } catch {
        return {
          status: 503,
          body: {
            ok: false,
            error: { code: "unavailable", message: "application invoke envelope does not match the shared contract", operation_id: null, retryable: false },
          },
        };
      }
      let responseStatus: number;
      let parsed: ApplicationInvokeResponse["body"] | null;
      try {
        const result = await withWholeRequestDeadline(async (signal) => {
          const response = await fetchImpl(`${base}/v1/application/invoke`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(envelope),
            signal,
          });
          let body: ApplicationInvokeResponse["body"] | null = null;
          try {
            body = (await response.json()) as ApplicationInvokeResponse["body"];
          } catch {
            // Existing invalid response fallback retained, including body errors.
          }
          return { status: response.status, body };
        }, options.deadlineMs ?? DEFAULT_CP_DEADLINE_MS);
        responseStatus = result.status;
        parsed = result.body;
      } catch (error) {
        if (isRequestDeadlineExceeded(error)) {
          // Signed invoke wraps a caller GET or POST. A POST is NOT safely
          // replayable when its response is lost after remote commitment.
          const mutation = request.method === "POST";
          return {
            status: 503,
            body: {
              ok: false,
              error: mutation
                ? { code: "OUTCOME_UNKNOWN", message: "OUTCOME_UNKNOWN: mutation completion cannot be determined; do not blindly retry", operation_id: null, retryable: false }
                : { code: "unavailable", message: "control plane application read deadline exceeded", operation_id: null, retryable: true },
            },
          };
        }
        return {
          status: 503,
          body: { ok: false, error: { code: "unavailable", message: "control plane application endpoint is unreachable", operation_id: null, retryable: true } },
        };
      }
      if (parsed != null && typeof parsed === "object" && ("ok" in parsed)) {
        return { status: responseStatus === 200 ? 200 : responseStatus, body: parsed };
      }
      return {
        status: 503,
        body: { ok: false, error: { code: "unavailable", message: "control plane application endpoint returned an invalid response", operation_id: null, retryable: true } },
      };
    },
  };
}

const ERROR_STATUS: Record<string, number> = {
  invalid: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_visible: 404,
  conflict: 409,
  ambiguous: 409,
  unsupported: 400,
  unavailable: 503,
  operation_failure: 500,
};

// ---------------------------------------------------------------------------
// Route registration (S4 first holder — additive only).
// ---------------------------------------------------------------------------

export interface ApplicationApiRouteDeps {
  transport: ApplicationTransport;
  /**
   * Existing admin audit machinery (`audit()` in server.ts -> store.addAudit).
   * Used ONLY for the audited admin cross-tenant selection, before the CP
   * call (bound Q8).
   */
  audit: (auth: ApplicationAuthContext, action: string, target: string, detail: string) => void;
}

type AuthFactory = (req: FastifyRequest, reply: FastifyReply) => ApplicationAuthContext | undefined;
type ReplyLike = {
  status: (code: number) => {
    send: (body: unknown) => unknown;
  };
  send: (body: unknown) => unknown;
};
type ReqLike = {
  method?: string;
  url?: string;
  query?: Record<string, unknown>;
  body?: unknown;
  params?: Record<string, string>;
};

function externalPathOf(req: ReqLike): string {
  const url = req.url ?? "/";
  const queryIndex = url.indexOf("?");
  return queryIndex >= 0 ? url.slice(0, queryIndex) : url;
}

function queryStringOf(req: ReqLike): string | undefined {
  const url = req.url ?? "/";
  const queryIndex = url.indexOf("?");
  if (queryIndex < 0) return undefined;
  const params = new URLSearchParams(url.slice(queryIndex + 1));
  // tenant / audit_reason are consumed admin-side (audited selection); they
  // are not domain query parameters and are never forwarded.
  params.delete("tenant");
  params.delete("audit_reason");
  const remaining = params.toString();
  if (remaining.length === 0) return undefined;
  // T02 (#605): only the contracts-canonical query representation is
  // forwarded and signed. Malformed/ambiguous/oversized queries fail closed
  // HERE, before any assertion is signed or any byte reaches the CP.
  try {
    return canonicalizeApplicationQuery(remaining);
  } catch (error) {
    if (error instanceof ApplicationQueryError) {
      throw new ApplicationRouteError(400, {
        code: "invalid",
        message: `query does not match the canonical query contract: ${error.message}`,
        operation_id: null,
        retryable: false,
      });
    }
    throw error;
  }
}

function sendError(reply: ReplyLike, error: { code: string; message: string; operation_id: string | null; retryable: boolean }): unknown {
  return reply.status(ERROR_STATUS[error.code] ?? 503).send({ ok: false, error });
}

function jsonBodyString(req: ReqLike): string {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const clone = { ...body };
  // The per-session CSRF field is consumed by the existing requireRole
  // discipline and is never part of the S0 request DTOs.
  delete clone._csrf;
  return JSON.stringify(clone);
}

function requestedCrossTenant(req: ReqLike): { tenant?: string; auditReason?: string } {
  const query = (req.query ?? {}) as Record<string, unknown>;
  const tenant = typeof query.tenant === "string" && query.tenant.length > 0 ? query.tenant : undefined;
  const auditReason = typeof query.audit_reason === "string" && query.audit_reason.length > 0 ? query.audit_reason : undefined;
  return { tenant, auditReason };
}

interface ForwardDecision {
  forward: true;
  effectiveTenant: string;
  query: string | undefined;
  body: string | undefined;
}

type ForwardFailure = { forward: false };

function authorizeAndPrepare(
  req: ReqLike,
  auth: ApplicationAuthContext,
  deps: ApplicationApiRouteDeps,
  operationKey: string,
  externalPath: string,
  body: string | undefined,
): ForwardDecision | ForwardFailure {
  const principal = resolveApplicationPrincipal(auth);
  const selection = requestedCrossTenant(req);
  // S01 (#275) — pre-sign effective-tenant scope (single-tenant deployment,
  // Product Amendment §2 ST-SEC01): an admin cross-tenant selection is denied
  // HERE, BEFORE any assertion is signed, audited or sent (zero CP effect).
  // The frozen S0 `deriveApplicationTenant` stays untouched; the admin plane
  // simply no longer offers or forwards a cross-tenant selection, so its
  // audited cross-tenant arm is unreachable from this deployment.
  if (selection.tenant != null && selection.tenant !== principal.tenant) {
    throw new ApplicationRouteError(403, {
      code: "forbidden",
      message: "cross-tenant selection is not available: the deployment tenant is fixed by the verified principal",
      operation_id: null,
      retryable: false,
    });
  }
  // S01 (#275): the same scope applies to the admin-supplied build source
  // tenant — a foreign `build.source.tenant` never reaches signing.
  const sourceTenant = (req.body ?? null) as { build?: { source?: { tenant?: unknown } } } | null;
  const requestedSourceTenant = sourceTenant?.build?.source?.tenant;
  if (typeof requestedSourceTenant === "string" && requestedSourceTenant !== "" && requestedSourceTenant !== principal.tenant) {
    throw new ApplicationRouteError(403, {
      code: "forbidden",
      message: "build source tenant is fixed by the verified principal",
      operation_id: null,
      retryable: false,
    });
  }
  // Frozen tenant derivation: non-admin tenant is fixed by the principal;
  // admin cross-tenant requires the explicit audited selection.
  const decision = deriveApplicationTenant(principal, selection.tenant, selection.auditReason);
  if (!decision.allowed) {
    throw new ApplicationRouteError(403, {
      code: "forbidden",
      message: decision.reason,
      operation_id: null,
      retryable: false,
    });
  }
  if (decision.audit_required) {
    // Bound Q8: audit admin-side BEFORE the CP call, recording actor + reason
    // + the selected target tenant (decision.tenant) so the persisted row
    // answers WHICH tenant the cross-tenant access hit (F-1). The assertion
    // carries only the resulting effective tenant.
    deps.audit(auth, "application.cross_tenant", `${operationKey} ${externalPath} tenant=${decision.tenant}`, selection.auditReason as string);
  }
  return { forward: true, effectiveTenant: decision.tenant, query: queryStringOf(req), body };
}

export class ApplicationRouteError extends Error {
  readonly status: number;
  readonly payload: { code: string; message: string; operation_id: string | null; retryable: boolean };
  constructor(status: number, payload: { code: string; message: string; operation_id: string | null; retryable: boolean }) {
    super(payload.message);
    this.status = status;
    this.payload = payload;
  }
}

async function forwardViaTransport(
  deps: ApplicationApiRouteDeps,
  req: ReqLike,
  reply: ReplyLike,
  auth: ApplicationAuthContext,
  options: { operationKey: string; parseBody?: (body: Record<string, unknown>) => unknown },
): Promise<unknown> {
  const externalPath = externalPathOf(req);
  const method = (req.method === "POST" ? "POST" : "GET") as "GET" | "POST";
  const body = method === "POST" ? jsonBodyString(req) : undefined;
  if (method === "POST" && options.parseBody != null) {
    // S0 request validation happens BEFORE the CP call; a schema failure is
    // a typed 400 with zero domain effects.
    const bodyObject = JSON.parse(body ?? "{}") as Record<string, unknown>;
    const parsed = options.parseBody(bodyObject);
    void parsed;
  }
  const decision = authorizeAndPrepare(req, auth, deps, options.operationKey, externalPath, body);
  if (!decision.forward) return reply;
  const response = await deps.transport.invoke({
    method,
    path: externalPath,
    body: decision.body,
    query: decision.query,
    principal: resolveApplicationPrincipal(auth),
    effectiveTenant: decision.effectiveTenant,
    operationKey: options.operationKey,
  });
  if (response.body.ok) {
    return reply.status(200).send(response.body.result);
  }
  return sendError(reply, response.body.error);
}

/**
 * Minimal structural registrar view of the Fastify instance. The concrete
 * Fastify `RouteShorthandMethod` overloads are not structurally assignable to
 * a plain two-arg signature, so `createAdminServer` passes the app through
 * this view (one additive call site, zero legacy registration changes).
 */
export interface ApplicationApiRouteRegistrar {
  get: (path: string, handler: (req: ReqLike, reply: ReplyLike) => Promise<unknown> | unknown) => unknown;
  post: (path: string, handler: (req: ReqLike, reply: ReplyLike) => Promise<unknown> | unknown) => unknown;
}

/**
 * S4 first-holder registration (bound Q3-A). Registered additively before the
 * `return { app, store, config }` tail of `createAdminServer`; existing legacy
 * registrations are untouched.
 *
 * Every mutating route goes through the caller-supplied `requireOperator`
 * discipline FIRST (existing `requireRole("operator")`: 401 unauthenticated,
 * 403 role rank, 403 per-session CSRF — all before any adapter/domain code);
 * reads go through `requireViewer`. Transport failures surface typed 503;
 * `not_visible` maps to 404, indistinguishable from absent (API002-N2).
 */
export function registerApplicationApiRoutes(
  app: ApplicationApiRouteRegistrar,
  deps: ApplicationApiRouteDeps,
  helpers: {
    requireViewer: AuthFactory;
    requireOperator: AuthFactory;
  },
): void {
  const handle = async (
    req: ReqLike,
    reply: ReplyLike,
    authFactory: AuthFactory,
    options: { operationKey: string; parseBody?: (body: Record<string, unknown>) => unknown },
  ): Promise<unknown> => {
    const auth = authFactory(req as FastifyRequest, reply as FastifyReply);
    if (!auth) return reply;
    try {
      return await forwardViaTransport(deps, req, reply, auth, {
        operationKey: options.operationKey,
        parseBody: options.parseBody,
      });
    } catch (error) {
      if (error instanceof ApplicationRouteError) {
        return reply.status(error.status).send({ ok: false, error: error.payload });
      }
      throw error;
    }
  };

  const stripS0 = (schema: { safeParse: (value: unknown) => { success: boolean; error?: unknown } }) =>
    (body: Record<string, unknown>): unknown => {
      const parsed = schema.safeParse(body);
      if (!parsed.success) {
        throw new ApplicationRouteError(400, {
          code: "invalid",
          message: "request body does not match the application contract",
          operation_id: null,
          retryable: false,
        });
      }
      return parsed;
    };

  // -- environments -----------------------------------------------------------

  app.get("/api/v1/environments", async (req, reply) => handle(req, reply, helpers.requireViewer, { operationKey: "environment:list" }));

  app.post("/api/v1/environments", async (req, reply) =>
    handle(req, reply, helpers.requireOperator, {
      operationKey: "environment:create",
      parseBody: stripS0(ApplicationEnvironmentCreateRequestSchema),
    }));

  app.get("/api/v1/environments/:envId", async (req, reply) => handle(req, reply, helpers.requireViewer, { operationKey: "environment:read" }));

  app.post("/api/v1/environments/:envId/execute", async (req, reply) =>
    handle(req, reply, helpers.requireOperator, {
      operationKey: "environment:execute",
      parseBody: stripS0(ApplicationExecuteRequestSchema),
    }));

  app.get("/api/v1/environments/:envId/executions", async (req, reply) => handle(req, reply, helpers.requireViewer, { operationKey: "execution:read" }));

  app.get("/api/v1/environments/:envId/executions/:executionId", async (req, reply) => handle(req, reply, helpers.requireViewer, { operationKey: "execution:read" }));

  app.get("/api/v1/environments/:envId/executions/:executionId/logs", async (req, reply) => handle(req, reply, helpers.requireViewer, { operationKey: "log:read" }));

  app.post("/api/v1/environments/:envId/save", async (req, reply) =>
    handle(req, reply, helpers.requireOperator, {
      operationKey: "environment:save",
      parseBody: lifecycleBody("save"),
    }));

  app.post("/api/v1/environments/:envId/release", async (req, reply) =>
    handle(req, reply, helpers.requireOperator, {
      operationKey: "environment:release",
      parseBody: lifecycleBody("save_then_release"),
    }));

  app.post("/api/v1/environments/:envId/resume", async (req, reply) =>
    handle(req, reply, helpers.requireOperator, {
      operationKey: "environment:resume",
      parseBody: lifecycleBody("resume_current"),
    }));

  app.post("/api/v1/environments/:envId/delete", async (req, reply) =>
    handle(req, reply, helpers.requireOperator, {
      operationKey: "environment:delete",
      parseBody: lifecycleBody("delete"),
    }));

  app.get("/api/v1/environments/:envId/operations/:opId", async (req, reply) => handle(req, reply, helpers.requireViewer, { operationKey: "operation:poll" }));

  app.get("/api/v1/environments/:envId/checkpoint", async (req, reply) => handle(req, reply, helpers.requireViewer, { operationKey: "checkpoint:read" }));

  app.get("/api/v1/environments/:envId/checkpoint/artifact", async (req, reply) => handle(req, reply, helpers.requireViewer, { operationKey: "transient-evidence:read" }));

  // -- builds + runtime revisions ----------------------------------------------

  app.post("/api/v1/builds/context", async (req, reply) =>
    handle(req, reply, helpers.requireOperator, {
      operationKey: "build:context-upload",
      parseBody: stripS0(ApplicationContextUploadRequestSchema),
    }));

  app.post("/api/v1/builds", async (req, reply) =>
    handle(req, reply, helpers.requireOperator, {
      operationKey: "build:create",
      parseBody: stripS0(ApplicationBuildCreateRequestSchema),
    }));

  app.get("/api/v1/builds/:operationId", async (req, reply) => handle(req, reply, helpers.requireViewer, { operationKey: "build:read" }));

  app.get("/api/v1/runtime-revisions/:revisionId", async (req, reply) => handle(req, reply, helpers.requireViewer, { operationKey: "runtime-revision:read" }));

  app.get("/api/v1/runtime-revisions/:revisionId/evidence", async (req, reply) => handle(req, reply, helpers.requireViewer, { operationKey: "runtime-evidence:read" }));
}

function lifecycleBody(action: "save" | "save_then_release" | "resume_current" | "delete") {
  return (body: Record<string, unknown>): unknown => {
    const parsed = ApplicationLifecycleMutationRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new ApplicationRouteError(400, {
        code: "invalid",
        message: "request body does not match the application contract",
        operation_id: null,
        retryable: false,
      });
    }
    if (parsed.data.action !== action) {
      throw new ApplicationRouteError(400, {
        code: "invalid",
        message: "mutation action does not match the route",
        operation_id: null,
        retryable: false,
      });
    }
    return parsed;
  };
}

export const APPLICATION_API_VERSION = APPLICATION_API_CONTRACT_VERSION;

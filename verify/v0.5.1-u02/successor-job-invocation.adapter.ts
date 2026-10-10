/**
 * U02 research-only successor Job-from-Revision invocation adapter (#252).
 *
 * ISOLATED RESEARCH FIXTURE — not production code, not a production patch.
 * Prototype of the R2-B §7 / F251-01 wire-fallback candidate: a separately
 * typed `JobFromRevision` request/response with a dedicated versioned CP
 * internal invocation endpoint and successor-only typed envelope, because the
 * unchanged legacy gateway provably refuses the successor path (its frozen
 * `matchApplicationRoute` has no Jobs route and the frozen S0 action enum has
 * no successor member — both asserted by the E2 suite).
 *
 * Real components reused verbatim (never re-implemented):
 * - admin signer: `signApplicationAssertion` + `resolveApplicationPrincipal`
 *   (packages/admin/src/application-api.ts) — real HMAC over the canonical
 *   payload PLUS the canonical subject (#214 subject binding);
 * - CP verifier: `createHmacApplicationAssertionVerifier` produced instance
 *   (packages/control-plane/src/application-gateway.ts) — real key-id check,
 *   constant-time proof compare and single-use nonce store;
 * - S0 admission: `admitAdminControlPlaneAssertion` (frozen contracts) with
 *   the exact expected-binding discipline of the legacy gateway admit path;
 * - frozen tenant derivation: `deriveApplicationTenant`.
 *
 * The only fakes allowed by the Issue are here: the successor Job submit
 * effect sink (a counter + payload capture) and the transport between the
 * research facade and the research endpoint (real fetch, no real Job/Revision
 * domain implementation behind it).
 *
 * Candidate nomenclature only (`POST /api/v1/jobs/from-revision`,
 * `job:submit-from-revision`) — explicitly NOT a preapproved final interface.
 */
import { z } from "zod";
import {
  AdminControlPlaneAssertionSchema,
  ApplicationPrincipalSubjectSchema,
  IdSchema,
  admitAdminControlPlaneAssertion,
  applicationPrincipalSubjectRef,
  deriveApplicationTenant,
  safeApplicationError,
  sha256Hex,
} from "../../packages/contracts/src/index.ts";
import type {
  AdminControlPlaneAssertion,
  ApplicationAssertionExpectedBinding,
  ApplicationAssertionVerification,
  ApplicationAssertionVerifier,
  ApplicationPrincipalSubject,
  Timestamp,
} from "../../packages/contracts/src/index.ts";
import {
  resolveApplicationPrincipal,
  signApplicationAssertion,
} from "../../packages/admin/src/application-api.ts";

// ---------------------------------------------------------------------------
// Candidate successor interface (research constants; NOT preapproved).
// ---------------------------------------------------------------------------

export const SUCCESSOR_FACADE_PATH = "/api/v1/jobs/from-revision";
/** Dedicated versioned CP internal invocation endpoint (F251-01 wire fallback). */
export const SUCCESSOR_INVOKE_ENDPOINT = "/v1/application/v0.5.1-jobs-from-revision:invoke";
export const SUCCESSOR_OPERATION_KEY = "job:submit-from-revision";
export const JOB_FROM_REVISION_CONTRACT_VERSION = "0.5.1-jfr-candidate-1";

export const JobFromRevisionRequestSchema = z
  .object({
    api_version: z.literal(JOB_FROM_REVISION_CONTRACT_VERSION),
    idempotency_key: z.string().min(1),
    revision_id: IdSchema,
  })
  .strict();
export type JobFromRevisionRequest = z.infer<typeof JobFromRevisionRequestSchema>;

/**
 * Successor-only typed invocation envelope. Route identity is pinned by
 * literals (POST + exact external path); the schema is `.strict()`, so a
 * forwarded `query` field (or any other extra field) fails validation before
 * any admission — the unsigned-query rejection demanded by F251-01.
 */
export const SuccessorInvocationEnvelopeSchema = z
  .object({
    assertion: AdminControlPlaneAssertionSchema,
    principal: z
      .object({
        tenant: z.string().min(1),
        role: z.enum(["viewer", "operator", "admin"]),
        subject: ApplicationPrincipalSubjectSchema.nullish(),
      })
      .strict(),
    request: z
      .object({
        method: z.literal("POST"),
        path: z.literal(SUCCESSOR_FACADE_PATH),
        body: z.string().min(1),
      })
      .strict(),
  })
  .strict();
export type SuccessorInvocationEnvelope = z.infer<typeof SuccessorInvocationEnvelopeSchema>;

/** The ONLY allowed fake: the successor Job submit downstream effect. */
export interface SuccessorJobEffectSink {
  calls: number;
  payloads: {
    tenant: string;
    revision_id: string;
    idempotency_key: string;
    submitted_by: string;
    operation_key: string;
  }[];
}

export function createSuccessorJobEffectSink(): SuccessorJobEffectSink {
  return { calls: 0, payloads: [] };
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

const UNCONFIGURED_BODY = {
  ok: false as const,
  error: {
    code: "unavailable",
    message: "application API assertion channel is not configured",
    operation_id: null,
    retryable: false,
  },
};

/** Structural registrar view (same shape the admin server passes through). */
interface PostRegistrarView {
  post: (path: string, handler: (req: ReqLike, reply: ReplyLike) => Promise<unknown>) => unknown;
}

interface ReqLike {
  method?: string;
  url?: string;
  headers?: Record<string, unknown>;
  body?: unknown;
}

interface ReplyLike {
  status: (code: number) => { send: (body: unknown) => unknown };
  send: (body: unknown) => unknown;
}

// ---------------------------------------------------------------------------
// Admin side: thin authenticated successor facade route (research-only).
// ---------------------------------------------------------------------------

/** Structural view of the parts of AdminStore the real admin authFrom uses. */
export interface SuccessorFacadeStoreView {
  getSession(token: string): {
    user: { id: number; username: string; role: "admin" | "operator" | "viewer"; tenant: string; created_at: string; disabled: boolean };
    csrf: string;
  } | undefined;
  resolveApiToken(token: string): { role: "admin" | "operator" | "viewer"; tenant: string; name: string } | undefined;
}

/** Facade-local auth context: structural subset of the admin server AuthCtx. */
interface FacadeAuthContext {
  user: { id: number; username: string; role: "admin" | "operator" | "viewer"; tenant: string };
  csrf: string;
  via: "session" | "token";
}

export interface SuccessorFacadeDeps {
  store: SuccessorFacadeStoreView;
  /** The one deployment-effective tenant pinned for v0.5.1 single-tenant mode. */
  deploymentTenant: string;
  /**
   * Signing channel holder (same shape as the admin assertion channel). The
   * `now`/`ttlSeconds` fields are readable per call, so tests can inject a
   * backdated signing clock for the expired-assertion negative.
   */
  signingChannel: { secret: string | null | undefined; keyId?: string; ttlSeconds?: number; now?: () => string };
  successorEndpointUrl: string;
  fetchImpl?: typeof fetch;
}

const ROLE_RANK: Record<"viewer" | "operator" | "admin", number> = { viewer: 0, operator: 1, admin: 2 };

function parseCookieHeader(header: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof header !== "string") return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

/**
 * Ingress identity resolution mirroring the admin server's closured
 * `authFrom` over the SAME AdminStore machinery (Bearer api token first, then
 * the `ecf_session` cookie). The E2 suite pins this guard to the real legacy
 * ingress by comparing statuses and typed bodies on every negative case.
 */
function resolveIngressAuth(store: SuccessorFacadeStoreView, req: ReqLike): FacadeAuthContext | undefined {
  const headers = (req.headers ?? {}) as Record<string, unknown>;
  const bearer = /^Bearer\s+(.+)$/.exec(String(headers.authorization ?? ""));
  if (bearer) {
    const owner = store.resolveApiToken(bearer[1] as string);
    if (owner) {
      return {
        user: { id: -1, username: `token:${owner.name}`, role: owner.role, tenant: owner.tenant },
        csrf: "",
        via: "token",
      };
    }
    return undefined;
  }
  const token = parseCookieHeader(headers.cookie)["ecf_session"];
  if (!token) return undefined;
  const session = store.getSession(token);
  if (!session) return undefined;
  return { user: session.user, csrf: session.csrf, via: "session" };
}

/**
 * Research-only successor facade `POST /api/v1/jobs/from-revision`.
 *
 * Discipline (in order, all before any signing / CP call / effect):
 * 1. real-identity ingress guard (session role rank + per-session CSRF,
 *    Bearer without CSRF — mirroring the legacy `requireRole("operator")`);
 * 2. unsigned-query rejection: the successor route accepts NO query at all;
 * 3. strict successor body schema (`_csrf` stripped, never signed);
 * 4. frozen `deriveApplicationTenant` + the v0.5.1 one-deployment pre-sign
 *    tenant pin (a historic foreign principal is denied BEFORE signing);
 * 5. real signer → successor-only typed envelope (no query field) → the
 *    dedicated versioned CP invocation endpoint.
 */
export function registerSuccessorJobFacadeRoute(app: PostRegistrarView, deps: SuccessorFacadeDeps): void {
  app.post(SUCCESSOR_FACADE_PATH, async (req, reply) => {
    // 1. ingress (mirrors requireRole("operator"): auth → role rank → CSRF).
    const auth = resolveIngressAuth(deps.store, req);
    if (auth == null) {
      return reply.status(401).send({ error: { code: "unauthorized", message: "login required" } });
    }
    if (ROLE_RANK[auth.user.role] < ROLE_RANK.operator) {
      // The legacy routes answer role denials with a 403 HTML page; the
      // research facade returns the typed JSON denial at the same status.
      return reply.status(403).send({
        error: { code: "forbidden", message: "role operator is required for the successor operation", operation_id: null, retryable: false },
      });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (auth.via === "session" && body["_csrf"] !== auth.csrf) {
      return reply.status(403).send({ error: { code: "forbidden", message: "bad csrf token" } });
    }

    // 2. unsigned-query rejection BEFORE any signing.
    const url = req.url ?? SUCCESSOR_FACADE_PATH;
    if (url.includes("?")) {
      return reply.status(400).send({
        error: { code: "invalid", message: "successor operation accepts no query parameters", operation_id: null, retryable: false },
      });
    }

    // 3. strict successor body schema (per-session `_csrf` never forwarded).
    const clone = { ...body };
    delete clone._csrf;
    const bodyString = JSON.stringify(clone);
    if (!JobFromRevisionRequestSchema.safeParse(JSON.parse(bodyString)).success) {
      return reply.status(400).send({
        error: { code: "invalid", message: "request body does not match the application contract", operation_id: null, retryable: false },
      });
    }

    // 4. frozen tenant derivation + pre-sign deployment pin.
    const principal = resolveApplicationPrincipal(auth);
    const decision = deriveApplicationTenant(principal, undefined, undefined);
    if (!decision.allowed) {
      return reply.status(403).send({ error: { code: "forbidden", message: decision.reason, operation_id: null, retryable: false } });
    }
    if (decision.tenant !== deps.deploymentTenant) {
      return reply.status(403).send({
        error: { code: "forbidden", message: "successor operation requires the deployment-effective tenant", operation_id: null, retryable: false },
      });
    }

    // 5. real admin signer (fail-closed 503 when the channel is unconfigured).
    let assertion: AdminControlPlaneAssertion;
    try {
      assertion = signApplicationAssertion({
        channel: deps.signingChannel,
        principal,
        effectiveTenant: decision.tenant,
        method: "POST",
        path: SUCCESSOR_FACADE_PATH,
        body: bodyString,
        operationKey: SUCCESSOR_OPERATION_KEY,
      });
    } catch {
      return reply.status(503).send(UNCONFIGURED_BODY);
    }
    const envelope = {
      assertion,
      principal: { tenant: decision.tenant, role: principal.role, subject: principal.subject },
      request: { method: "POST", path: SUCCESSOR_FACADE_PATH, body: bodyString },
    };

    const fetchImpl = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
    let response: Response;
    try {
      response = await fetchImpl(deps.successorEndpointUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(envelope),
      });
    } catch {
      return reply.status(503).send({
        ok: false,
        error: { code: "unavailable", message: "successor invocation endpoint is unreachable", operation_id: null, retryable: true },
      });
    }
    let parsedBody: unknown = null;
    try {
      parsedBody = await response.json();
    } catch {
      parsedBody = null;
    }
    if (parsedBody != null && typeof parsedBody === "object" && "ok" in (parsedBody as Record<string, unknown>)) {
      const invokeBody = parsedBody as { ok: boolean; result?: unknown; error?: { code: string; message: string; operation_id: string | null; retryable: boolean } };
      if (invokeBody.ok) return reply.status(200).send(invokeBody.result);
      const error = invokeBody.error ?? { code: "unavailable", message: "successor invocation failed", operation_id: null, retryable: false };
      return reply.status(ERROR_STATUS[error.code] ?? 503).send({ ok: false, error });
    }
    return reply.status(503).send({
      ok: false,
      error: { code: "unavailable", message: "successor invocation endpoint returned an invalid response", operation_id: null, retryable: true },
    });
  });
}

// ---------------------------------------------------------------------------
// CP side: dedicated versioned successor invocation endpoint (research-only).
// ---------------------------------------------------------------------------

/**
 * Per-request subject-bound verifier adapter — exact mirror of the legacy
 * gateway's internal `assertionSubjectBoundVerifier`, delegating to the REAL
 * verifier's `verifySubjectBound` (the HMAC recomputation covers the subject
 * that actually rides THIS envelope). A verifier without the subject-binding
 * capability fails closed when a subject is present.
 */
function subjectBoundVerifier(
  verifier: ApplicationAssertionVerifier,
  subject: ApplicationPrincipalSubject | null,
): ApplicationAssertionVerifier {
  const capable = verifier as ApplicationAssertionVerifier & {
    verifySubjectBound?: (
      assertion: AdminControlPlaneAssertion,
      subject: ApplicationPrincipalSubject | null | undefined,
    ) => Promise<ApplicationAssertionVerification>;
  };
  if (typeof capable.verifySubjectBound !== "function") {
    if (subject != null) {
      return {
        verify: async () => ({
          verified: false,
          reason: "assertion verifier does not cover the principal subject",
        }),
      };
    }
    return verifier;
  }
  const verifySubjectBound = capable.verifySubjectBound.bind(capable);
  return { verify: (assertion) => verifySubjectBound(assertion, subject) };
}

export interface SuccessorInvocationEndpointDeps {
  /** The bound-Q1 verifier; `undefined` fail-closes the endpoint (N6 mirror). */
  verifier: ApplicationAssertionVerifier | undefined;
  deploymentTenant: string;
  effect: SuccessorJobEffectSink;
  now?: () => Timestamp;
}

/**
 * Research-only dedicated versioned successor invocation endpoint. Admission
 * order mirrors F251-01: typed envelope (successor route identity) → S0
 * assertion admission with the dedicated successor operation key → operator+
 * role rule → strict body schema → one-deployment tenant pin → and only then
 * the single research-only fake downstream Job submit effect.
 */
export function registerSuccessorJobInvocationEndpoint(app: PostRegistrarView, deps: SuccessorInvocationEndpointDeps): void {
  app.post(SUCCESSOR_INVOKE_ENDPOINT, async (req) => {
    const raw = (req as { body?: unknown } | null)?.body;
    const parsedEnvelope = SuccessorInvocationEnvelopeSchema.safeParse(raw);
    if (!parsedEnvelope.success) {
      return { ok: false as const, error: safeApplicationError("invalid", "successor invocation envelope is invalid") };
    }
    const envelope = parsedEnvelope.data;
    const subject = envelope.principal.subject ?? null;
    const expected: ApplicationAssertionExpectedBinding = {
      method: envelope.request.method,
      path: envelope.request.path,
      body_sha256: sha256Hex(envelope.request.body),
      tenant: envelope.principal.tenant,
      role: envelope.principal.role,
      operation_key: SUCCESSOR_OPERATION_KEY,
    };
    const now = deps.now ?? (() => new Date().toISOString() as Timestamp);
    const admission = await admitAdminControlPlaneAssertion(
      deps.verifier == null ? undefined : subjectBoundVerifier(deps.verifier, subject),
      envelope.assertion,
      expected,
      now(),
    );
    if (!admission.admitted) {
      const code = admission.outcome === "forbidden" ? "forbidden" : admission.outcome === "unavailable" ? "unavailable" : "unauthenticated";
      return { ok: false as const, error: safeApplicationError(code, admission.reason) };
    }
    if (admission.payload.role === "viewer") {
      // Mirror of the frozen gateway dispatch viewer rule.
      return { ok: false as const, error: safeApplicationError("forbidden", "viewer is read-only") };
    }
    let jsonBody: unknown;
    try {
      jsonBody = JSON.parse(envelope.request.body);
    } catch {
      return { ok: false as const, error: safeApplicationError("invalid", "successor request body is not valid JSON") };
    }
    const request = JobFromRevisionRequestSchema.safeParse(jsonBody);
    if (!request.success) {
      return { ok: false as const, error: safeApplicationError("invalid", "successor request does not match the candidate contract") };
    }
    if (admission.payload.tenant !== deps.deploymentTenant) {
      // v0.5.1 one-deployment policy at the CP admission boundary (mirror of
      // the admin-side pre-sign pin; admission payload tenant is the only
      // tenant authority and it must be THE deployment tenant).
      return { ok: false as const, error: safeApplicationError("forbidden", "successor admission requires the deployment-effective tenant") };
    }
    // Exactly one research-only fake downstream effect — no real Job owner.
    deps.effect.calls += 1;
    const submittedBy = applicationPrincipalSubjectRef(subject as ApplicationPrincipalSubject);
    deps.effect.payloads.push({
      tenant: admission.payload.tenant,
      revision_id: request.data.revision_id,
      idempotency_key: request.data.idempotency_key,
      submitted_by: submittedBy,
      operation_key: SUCCESSOR_OPERATION_KEY,
    });
    return {
      ok: true as const,
      result: {
        api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
        job: {
          job_id: `research-job-${String(deps.effect.calls).padStart(4, "0")}`,
          state: "Queued",
          revision_id: request.data.revision_id,
          tenant: admission.payload.tenant,
        },
        submitted_by: submittedBy,
        research_fake_downstream: true,
      },
    };
  });
}

/**
 * A01 (v0.5.1) — Admin successor Job-from-Revision operator facade.
 *
 * Leaf-only: no route registration, UI, IAM database, CP ownership, or S0
 * application API mutation. W01 wires this to the EXISTING requireRole()
 * authentication/CSRF guard and to the configured CP assertion channel.
 * An Admin/CP bearer service token is never an ApplicationPrincipal subject.
 */
import {
  JobFromRevisionResultSchema,
  jobFromRevisionIntentFingerprint,
  parseJobFromRevisionRequest,
  type JobFromRevisionResult,
} from "@ecf/contracts";
import {
  resolveApplicationPrincipal,
  signApplicationAssertion,
  type ApplicationAssertionChannelConfig,
  type ApplicationAuthContext,
} from "./application-api.ts";

/** Matches the C02 leaf constants; W01 must verify this binding at wiring. */
export const ADMIN_JFR_API_PATH = "/api/v1/jobs/from-revision";
export const CP_JFR_INVOKE_PATH = "/v1/job-from-revision/invoke";
export const CP_JFR_OPERATION_KEY = "job-from-revision:create";

export type AdminJfrFailureCode =
  | "invalid_request"
  | "unauthenticated"
  | "forbidden"
  | "not_visible"
  | "conflict"
  | "unavailable";

export type AdminJfrResponse =
  | { status: 202; body: { ok: true; result: JobFromRevisionResult } }
  | { status: number; body: { ok: false; error: { code: AdminJfrFailureCode; message: string } } };

export type TrustedAdminAuth = ApplicationAuthContext & { csrf?: string };

export interface AdminJfrRequest {
  /** From W01's existing authFrom/requireRole; NEVER from browser JSON. */
  auth: TrustedAdminAuth | null | undefined;
  /** Actual method and external route path as supplied by Fastify. */
  method: string;
  path: string;
  /** The entire already-parsed Fastify request body (may include _csrf). */
  body: unknown;
  /** Parsed query. The successor mutation accepts NO query selector. */
  query?: Record<string, unknown>;
  /** W01 requireRole(operator) must already have verified a session CSRF. */
  csrfVerified: boolean;
}

export interface AdminJfrDeps {
  /** W01-pinned effective deployment tenant, not request-selectable. */
  effectiveTenant: string;
  /** CP internal URL, not a browser-controlled origin. */
  controlPlaneUrl: string;
  /** Same configured HMAC key and identity as C02 verifier. */
  channel: ApplicationAssertionChannelConfig;
  fetchImpl?: typeof fetch;
}

const FAIL: Record<AdminJfrFailureCode, { status: number; message: string }> = {
  invalid_request: { status: 400, message: "invalid Job-from-Revision request" },
  unauthenticated: { status: 401, message: "authentication required" },
  forbidden: { status: 403, message: "operation is not authorized" },
  not_visible: { status: 404, message: "runtime revision not found or not visible" },
  conflict: { status: 409, message: "job-from-revision idempotency conflict" },
  unavailable: { status: 503, message: "job-from-revision service unavailable" },
};

function reject(code: AdminJfrFailureCode): AdminJfrResponse {
  return { status: FAIL[code].status, body: { ok: false, error: { code, message: FAIL[code].message } } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function admittedCode(value: unknown): AdminJfrFailureCode {
  if (!isRecord(value)) return "unavailable";
  switch (value["code"]) {
    case "invalid_request":
    case "unauthenticated":
    case "forbidden":
    case "not_visible":
    case "conflict":
      return value["code"];
    default:
      return "unavailable";
  }
}

/**
 * Implements the W2 A01 contract on TRUSTED W01 auth, never self-authenticates
 * a browser-supplied subject. All denies occur BEFORE signing and CP I/O.
 *
 * In particular, session POSTs must match both the existing requireRole CSRF
 * verdict and the session's actual token. Bearer principals are derived only
 * from W01's token resolver. The facade never accepts tenant, role, image,
 * digest, principal, or runtime authority from a request body.
 */
export function createAdminJobFromRevisionFacade(deps: AdminJfrDeps) {
  const fetchImpl = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const base = deps.controlPlaneUrl.replace(/\/+$/, "");

  return {
    async handle(request: AdminJfrRequest): Promise<AdminJfrResponse> {
      try {
        if (request.method !== "POST" || request.path !== ADMIN_JFR_API_PATH) return reject("invalid_request");
        const auth = request.auth;
        if (!auth) return reject("unauthenticated");
        if (auth.user.role !== "admin" && auth.user.role !== "operator") return reject("forbidden");

        if (auth.via === "session") {
          if (!request.csrfVerified || !auth.csrf || !isRecord(request.body) ||
              request.body["_csrf"] !== auth.csrf) {
            return reject("forbidden");
          }
        } else if (auth.via !== "token") {
          return reject("unauthenticated");
        }

        if (typeof deps.effectiveTenant !== "string" || deps.effectiveTenant.trim() === "" ||
            auth.user.tenant !== deps.effectiveTenant) {
          return reject("forbidden");
        }

        // No tenant or other selector may travel by query string. Even an
        // admin cannot widen the deployment's fixed tenant via this route.
        if (request.query != null && Object.keys(request.query).length > 0) return reject("forbidden");

        if (!isRecord(request.body)) return reject("invalid_request");
        const source = { ...request.body };
        delete source["_csrf"]; // session-only control field is never signed
        const parsed = parseJobFromRevisionRequest(source);
        if (!parsed.ok) return reject("invalid_request");

        // Genuine signer from the existing API002 subject-binding/HMAC
        // machinery. No service bearer is attached to the CP request.
        const principal = resolveApplicationPrincipal(auth);
        if (principal.tenant !== deps.effectiveTenant) return reject("forbidden");
        const body = JSON.stringify(parsed.request);
        let assertion;
        try {
          assertion = signApplicationAssertion({
            channel: deps.channel,
            principal,
            effectiveTenant: deps.effectiveTenant,
            method: "POST",
            path: CP_JFR_INVOKE_PATH,
            body,
            operationKey: CP_JFR_OPERATION_KEY,
          });
        } catch {
          return reject("unavailable");
        }

        let response: Response;
        try {
          response = await fetchImpl(base + CP_JFR_INVOKE_PATH, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              assertion,
              principal: {
                tenant: principal.tenant,
                role: principal.role,
                subject: principal.subject,
              },
              request: { method: "POST", path: CP_JFR_INVOKE_PATH, body },
            }),
          });
        } catch {
          return reject("unavailable");
        }

        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          return reject("unavailable");
        }
        if (!isRecord(payload)) return reject("unavailable");

        if (payload["ok"] === false) {
          const failure = payload["failure"];
          return reject(admittedCode(failure));
        }
        if (!response.ok || payload["ok"] !== true) return reject("unavailable");

        // Never publish unvalidated CP claims. A successful CP response must
        // match the signed request's idempotency key, immutable Revision and
        // canonical fingerprint; it cannot claim a terminal Job state.
        const result = JobFromRevisionResultSchema.safeParse(payload["result"]);
        if (!result.success ||
            result.data.revision_id !== parsed.request.revision_id ||
            result.data.idempotency_key !== parsed.request.idempotency_key ||
            result.data.fingerprint !== jobFromRevisionIntentFingerprint(parsed.request)) {
          return reject("unavailable");
        }
        return { status: 202, body: { ok: true, result: result.data } };
      } catch {
        return reject("unavailable");
      }
    },
  };
}

/**
 * C02 (#281) — Subject-bound signed JobFromRevision internal CP invoke
 * (v0.5.1 W2, leaf successor endpoint module; S0 intact).
 *
 * What this module IS: the typed, versioned internal control-plane invoke for
 * the Console successor workload admission. One `handle(raw)` call verifies a
 * GENUINE subject-bound signed canonical request (frozen API001 assertion
 * contract + existing API002 HMAC mechanics — `admitAdminControlPlaneAssertion`
 * with the shared-secret verifier W01 wires, including its single-use
 * anti-replay nonce and the #214 subject-binding proof extension), requires an
 * ACTUAL admin principal subject at operator+ (a bare CP service bearer token
 * carries no bound user assertion and is NOT a subject), pins the configured
 * effective deployment tenant (T01 `resolveEffectiveTenant`/`requireEffectiveTenant`
 * binding contract; the pinned value is a constructor dep, never request
 * input), revalidates the body through the frozen C01 strict successor
 * contract, and — only then — delegates EXACTLY ONCE to K01's persisted
 * single-transaction claim (`JobService.submitForRevision` → the SqliteStore
 * atomic Job + binding + retained-reference commit). The versioned accepted
 * result is returned only after the Store commit; created-vs-replay is
 * reported truthfully from the persisted claim (a duplicate verified request
 * reconciles as the SAME Job with created=false, never a second Job).
 *
 * What this module is NOT: no production route registration, no server/compose/
 * config wiring and no verifier-secret plumbing (W01 exclusively owns those);
 * no extension of the frozen S0 `ApplicationAction` union or route matcher —
 * this invoke carries its own versioned internal path and operation key
 * outside that union; no scheduler; no client-selected tenant/role/digest —
 * effective tenant, principal and revision authority are all CP-derived from
 * the verified assertion and the persisted Store facts.
 *
 * Failure handling (#281): invalid_request, unauthenticated, forbidden,
 * not_visible, conflict and unavailable all fail closed BEFORE any side
 * effect — the K01 claim is the only mutating call and is reached exclusively
 * by a fully verified, subject-bound, tenant-pinned, schema-valid request.
 * There is no optimistic accepted response on an unknown Store result.
 */
import { z } from "zod";
import {
  AdminControlPlaneAssertionSchema,
  ApplicationPrincipalSubjectSchema,
  ApplicationRoleSchema,
  EcfError,
  admitAdminControlPlaneAssertion,
  parseJobFromRevisionRequest,
  jobFromRevisionAcceptedResult,
  sanitizeErrorText,
  sha256Hex,
} from "@ecf/contracts";
import type {
  AdminControlPlaneAssertion,
  ApplicationAssertionAdmission,
  ApplicationAssertionExpectedBinding,
  ApplicationAssertionVerification,
  ApplicationAssertionVerifier,
  ApplicationPrincipalSubject,
  JobFromRevisionRequest,
  JobFromRevisionResult,
  Timestamp,
} from "@ecf/contracts";
import type { SubmitResult } from "./jobs.ts";

/** Versioned internal invoke path (never registered here; W01 owns routes). */
export const JOB_FROM_REVISION_INVOKE_PATH = "/v1/job-from-revision/invoke";

/**
 * Operation key bound into every assertion for this invoke. Deliberately
 * OUTSIDE the frozen S0 `ApplicationAction` vocabulary — the S0 matcher and
 * enum bytes are untouched.
 */
export const JOB_FROM_REVISION_OPERATION_KEY = "job-from-revision:create";

/** Transport ceiling for the invoke body (the C01 successor request is small). */
export const JOB_FROM_REVISION_INVOKE_BODY_MAX_CHARS = 1024 * 1024;

// ---------------------------------------------------------------------------
// Wire envelope — the transport facts the assertion is bound against.
// ---------------------------------------------------------------------------

/**
 * The internal invoke envelope: the signed assertion, the effective principal
 * block the authenticated adapter resolved (subject is HMAC-covered by the
 * #214 proof extension — the endpoint recomputes the proof over THIS value),
 * and the exact forwarded request facts. Strict: unknown keys never ride.
 */
export const JobFromRevisionInvokeEnvelopeSchema = z
  .object({
    assertion: AdminControlPlaneAssertionSchema,
    principal: z
      .object({
        tenant: z.string().min(1),
        role: ApplicationRoleSchema,
        /**
         * Resolved principal subject (the actual admin user/machine identity).
         * Optional on the wire so the bearer-without-subject shape reaches the
         * endpoint and is policy-rejected there — it can never be admitted,
         * because this endpoint requires a bound subject.
         */
        subject: ApplicationPrincipalSubjectSchema.nullish(),
      })
      .strict(),
    request: z
      .object({
        method: z.enum(["GET", "POST"]),
        path: z
          .string()
          .min(1)
          .max(2048)
          .refine((value) => value.startsWith("/"), { message: "path must be absolute" })
          .refine((value) => !value.includes("?"), { message: "path must not carry a query string" }),
        /** Exact forwarded body bytes as a string (POST-only invoke). */
        body: z.string().min(1).max(JOB_FROM_REVISION_INVOKE_BODY_MAX_CHARS),
      })
      .strict(),
  })
  .strict();
export type JobFromRevisionInvokeEnvelope = z.infer<typeof JobFromRevisionInvokeEnvelopeSchema>;

// ---------------------------------------------------------------------------
// Typed failure + result.
// ---------------------------------------------------------------------------

export const JobFromRevisionInvokeFailureCodeSchema = z.enum([
  "invalid_request",
  "unauthenticated",
  "forbidden",
  "not_visible",
  "conflict",
  "unavailable",
]);
export type JobFromRevisionInvokeFailureCode = z.infer<typeof JobFromRevisionInvokeFailureCodeSchema>;

export interface JobFromRevisionInvokeFailure {
  code: JobFromRevisionInvokeFailureCode;
  /** Sanitized, public-safe reason (no secrets, no store internals). */
  message: string;
}

export type JobFromRevisionInvokeResult =
  | { ok: true; result: JobFromRevisionResult }
  | { ok: false; failure: JobFromRevisionInvokeFailure };

function failure(code: JobFromRevisionInvokeFailureCode, message: string): JobFromRevisionInvokeFailure {
  return { code, message: sanitizeErrorText(message, 280) };
}

// ---------------------------------------------------------------------------
// K01 claim port — the ONLY delegated authority (import-only; never modified).
// ---------------------------------------------------------------------------

/**
 * Structural port to K01's persisted single-transaction claim
 * (`JobService.submitForRevision`): re-verifies the READY publication inside
 * the store transaction, derives the runtime from stored immutable bytes,
 * commits Job + binding + one retained reference atomically, and reconciles a
 * duplicate (same tenant + idempotency key + canonical intent) as a replay.
 */
export interface JobFromRevisionClaimPort {
  submitForRevision(input: { tenant: string; request: JobFromRevisionRequest }): SubmitResult;
}

// ---------------------------------------------------------------------------
// Endpoint.
// ---------------------------------------------------------------------------

export interface JobFromRevisionEndpointDeps {
  /**
   * The shared-secret assertion verifier (W01 wiring). Undefined fail-closes
   * every invoke as `unavailable` with zero domain calls (API002-N6 posture).
   * The verifier MUST be subject-bound (HMAC proof over payload + subject);
   * a verifier that cannot cover the subject fail-closes any subject-carrying
   * invoke before any domain entry.
   */
  verifier: ApplicationAssertionVerifier | undefined;
  /** K01's JobService (or a structural equivalent) — the persisted claim. */
  jobs: JobFromRevisionClaimPort;
  /**
   * The configured EFFECTIVE deployment tenant (T01
   * `requireEffectiveTenant` output, W01-wired). Every admitted request is
   * pinned to exactly this tenant; any other tenant is forbidden.
   */
  effectiveTenant: string;
  now?: () => Timestamp;
}

export interface JobFromRevisionEndpoint {
  readonly invokePath: typeof JOB_FROM_REVISION_INVOKE_PATH;
  readonly operationKey: typeof JOB_FROM_REVISION_OPERATION_KEY;
  /**
   * Admits one internal invoke. Never throws: every outcome is typed, and
   * every rejection happens before the only mutating call (the K01 claim).
   */
  handle(raw: unknown): Promise<JobFromRevisionInvokeResult>;
}

/** Subject-bound verifier adapter — mirror of the API002 admission wrapper. */
type SubjectBoundVerifier = ApplicationAssertionVerifier & {
  verifySubjectBound?: (
    assertion: AdminControlPlaneAssertion,
    subject: ApplicationPrincipalSubject | null | undefined,
  ) => Promise<ApplicationAssertionVerification>;
};

/**
 * Carries the envelope's actual subject into the verifier's proof
 * recomputation (#214 channel-wide subject binding): any post-signing
 * alteration of the subject fails the proof closed. A verifier that never
 * adopted the subject-binding domain cannot cover a subject, so a
 * subject-carrying invoke is rejected fail-closed before any domain entry.
 */
function subjectBoundVerifier(
  verifier: ApplicationAssertionVerifier,
  subject: ApplicationPrincipalSubject,
): ApplicationAssertionVerifier {
  const capable = verifier as SubjectBoundVerifier;
  if (typeof capable.verifySubjectBound !== "function") {
    return {
      verify: async () => ({
        verified: false,
        reason: "assertion verifier does not cover the principal subject",
      }),
    };
  }
  const verifySubjectBound = capable.verifySubjectBound;
  return { verify: (assertion) => verifySubjectBound.call(verifier, assertion, subject) };
}

/** Maps the frozen admission outcome onto the typed invoke failure codes. */
function admissionFailure(admission: Extract<ApplicationAssertionAdmission, { admitted: false }>): JobFromRevisionInvokeFailure {
  switch (admission.outcome) {
    case "forbidden":
      return failure("forbidden", admission.reason);
    case "unavailable":
      return failure("unavailable", admission.reason);
    default:
      return failure("unauthenticated", admission.reason);
  }
}

/** Maps K01 claim failures onto typed invoke failures (no detail leakage). */
function claimFailure(error: unknown): JobFromRevisionInvokeFailure {
  if (error instanceof EcfError) {
    switch (error.code) {
      case "not_found":
        // Existence-hiding: a foreign or guessed revision gets the same
        // generic response (K01 service semantics preserved verbatim).
        return failure("not_visible", "runtime revision not found or not visible");
      case "conflict":
      case "idempotency_conflict":
        return failure("conflict", "job-from-revision idempotency conflict");
      default:
        // internal / unknown_state / anything else: never an accepted answer
        // on an unknown store result.
        return failure("unavailable", "job admission is temporarily unavailable");
    }
  }
  return failure("unavailable", "job admission is temporarily unavailable");
}

export function createJobFromRevisionEndpoint(deps: JobFromRevisionEndpointDeps): JobFromRevisionEndpoint {
  // Wiring-time config guard (mirrors T01 requireEffectiveTenant fail-closed
  // diagnostics): an empty/absent effective tenant is a composition bug, not
  // a per-request outcome — W01 must pass the resolved tenant explicitly.
  if (typeof deps.effectiveTenant !== "string" || deps.effectiveTenant.trim().length === 0) {
    throw new Error("job-from-revision endpoint requires a configured effective deployment tenant");
  }
  const now = deps.now ?? (() => new Date().toISOString() as Timestamp);

  return {
    invokePath: JOB_FROM_REVISION_INVOKE_PATH,
    operationKey: JOB_FROM_REVISION_OPERATION_KEY,

    async handle(raw: unknown): Promise<JobFromRevisionInvokeResult> {
      try {
        // 1. Strict envelope parse — unknown keys, query strings and oversized
        //    bodies are typed invalid_request before anything else.
        const parsedEnvelope = JobFromRevisionInvokeEnvelopeSchema.safeParse(raw);
        if (!parsedEnvelope.success) {
          const first = parsedEnvelope.error.issues[0];
          const where = first && first.path.length > 0 ? first.path.map(String).join(".") : "(top level)";
          return {
            ok: false,
            failure: failure("invalid_request", `invalid job-from-revision invoke: ${where}: ${first?.message ?? "schema mismatch"}`),
          };
        }
        const envelope = parsedEnvelope.data;

        // 2. Invoke-shape gate — the JobFromRevision admission is a POST
        //    mutation that always carries a body; the admitted binding is
        //    pinned to exactly the wire method below, so a transport method
        //    swapped after signing can never ride.
        if (envelope.request.method !== "POST") {
          return {
            ok: false,
            failure: failure("forbidden", "job-from-revision invoke is POST-only"),
          };
        }

        // F298-01: the forwarded transport path itself MUST equal the path
        // checked in the HMAC expected binding. A valid signature for this
        // endpoint cannot authorize a DIFFERENT envelope.request.path.
        // Reject before verifier/nonce consumption and before Store effects.
        if (envelope.request.path !== JOB_FROM_REVISION_INVOKE_PATH) {
          return {
            ok: false,
            failure: failure("forbidden", "job-from-revision invoke path is not the signed endpoint path"),
          };
        }

        // 3. Subject gate — a bare CP service bearer token has no bound user
        //    assertion and is NOT a subject; this invoke requires an actual
        //    admin principal subject (operator+ below).
        const subject = envelope.principal.subject ?? null;
        if (subject == null) {
          return {
            ok: false,
            failure: failure(
              "forbidden",
              "job-from-revision requires a subject-bound principal: a bare control-plane bearer token is not a subject",
            ),
          };
        }

        // 4. Role gate — operator or admin (viewer is read-only).
        if (envelope.principal.role === "viewer") {
          return {
            ok: false,
            failure: failure("forbidden", "viewer role is read-only; job-from-revision requires operator or admin"),
          };
        }

        // 5. Effective deployment tenant pin (T01/W01 style): the deployment
        //    has ONE configured effective tenant; anything else is forbidden
        //    before admission (fail fast — the nonce is not consumed).
        if (envelope.principal.tenant !== deps.effectiveTenant) {
          return {
            ok: false,
            failure: failure(
              "forbidden",
              "request tenant is not the configured effective deployment tenant",
            ),
          };
        }

        // 6. Subject-bound signed canonical request admission: the expected
        //    binding pins THIS invoke's method/path/operation key (the POST-only
        //    gate above fixes the method), the exact forwarded body bytes and
        //    the principal tenant/role; the proof recomputation covers the
        //    riding subject (#214). Anti-replay nonce consumption and
        //    freshness live in the shared verifier.
        const expected: ApplicationAssertionExpectedBinding = {
          method: envelope.request.method,
          path: JOB_FROM_REVISION_INVOKE_PATH,
          body_sha256: sha256Hex(envelope.request.body),
          tenant: envelope.principal.tenant,
          role: envelope.principal.role,
          operation_key: JOB_FROM_REVISION_OPERATION_KEY,
        };
        const admission = await admitAdminControlPlaneAssertion(
          deps.verifier == null ? undefined : subjectBoundVerifier(deps.verifier, subject),
          envelope.assertion,
          expected,
          now(),
        );
        if (!admission.admitted) {
          return { ok: false, failure: admissionFailure(admission) };
        }

        // 7. Body revalidation through the frozen C01 strict successor
        //    contract (wire-guarded): no client-selected tenant/runtime/
        //    digest/role key can ride, and defaults are filled canonically.
        let jsonBody: unknown;
        try {
          jsonBody = JSON.parse(envelope.request.body);
        } catch {
          return { ok: false, failure: failure("invalid_request", "request body is not valid JSON") };
        }
        const parsed = parseJobFromRevisionRequest(jsonBody);
        if (!parsed.ok) {
          return {
            ok: false,
            failure: failure("invalid_request", parsed.failure.message),
          };
        }

        // 8. Delegate EXACTLY ONCE to K01's persisted single-transaction
        //    claim. The tenant is the VERIFIED assertion tenant (already
        //    pinned to the configured effective deployment tenant) — never a
        //    body or query value. The typed accepted result is built from the
        //    persisted claim facts only after the Store commit; created=false
        //    is the truthful duplicate/replay disposition of the SAME Job.
        try {
          const claim = deps.jobs.submitForRevision({ tenant: admission.payload.tenant, request: parsed.request });
          return {
            ok: true,
            result: jobFromRevisionAcceptedResult(parsed.request, {
              job_id: claim.job.job_id,
              created: claim.created,
              accepted_at: claim.job.created_at,
            }),
          };
        } catch (error) {
          return { ok: false, failure: claimFailure(error) };
        }
      } catch {
        // Fail closed: an unexpected internal error is never an admission.
        return { ok: false, failure: failure("unavailable", "job-from-revision invoke failed closed") };
      }
    },
  };
}

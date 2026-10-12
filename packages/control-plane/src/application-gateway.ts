/**
 * API002 — Control-plane application gateway (authenticated Application API
 * boundary, #127).
 *
 * The CP-side principal-verification boundary required by L2 §9 / W2-R1
 * §API002: every domain-bound request arrives as an
 * `AdminControlPlaneAssertion` (frozen API001 S0 contract) over the internal
 * invoke transport and is admitted through `admitAdminControlPlaneAssertion`
 * BEFORE any domain service is touched. The `TrustedRuntimePrincipal` is
 * derived ONLY from the verified assertion payload — never from raw HTTP
 * input, headers or body fields (API002-K2). Since #214 the principal
 * subject is covered by the assertion HMAC (input-domain extension over the
 * frozen payload schema, `applicationSubjectBindingInput`): an added,
 * removed or altered subject fails the proof check closed before any domain
 * entry, and `BuildSource.uploaded_by` derives from the covered value only.
 *
 * Fail-closed (API002-N6): an unconfigured verifier makes every application
 * route return the typed `unavailable` outcome with zero domain calls. The
 * bare CP service token (`requireAdmin`, api.ts) is never consulted here and
 * is never principal proof; agent tokens are never principal proof.
 *
 * Registration mirrors the `environmentAgents.registerRoutes(api,
 * authenticator)` post-hoc precedent (server.ts:222). Production composition
 * of the domain services + the verifier secret is a recorded WIR001 input
 * (bound Q2-A); this module never edits compose.ts/server.ts/config.ts.
 *
 * This module adds no lifecycle state, no admission rule, no store write and
 * no capture/restore/orchestration internals: domain logic stays with its
 * owners (ENV002/ENV003, CHK002, RES001, RES002, RT003, ALLOC001).
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  APPLICATION_API_CONTRACT_VERSION,
  APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS,
  APPLICATION_CONTEXT_UPLOAD_MAX_BYTES,
  ApplicationAcceptedOperationSchema,
  ApplicationContextUploadRequestSchema,
  ApplicationContextUploadResponseSchema,
  ApplicationBuildStatusResponseSchema,
  ApplicationCheckpointSummaryResponseSchema,
  ApplicationCheckpointSummarySchema,
  ApplicationEnvironmentCreateRequestSchema,
  ApplicationEnvironmentDetailResponseSchema,
  ApplicationEnvironmentListResponseSchema,
  ApplicationEnvironmentViewSchema,
  ApplicationExecuteRequestSchema,
  ApplicationExecutionHistoryResponseSchema,
  ApplicationExecutionLogResponseSchema,
  ApplicationExecutionResultResponseSchema,
  ApplicationLifecycleMutationRequestSchema,
  ApplicationOperationPollResponseSchema,
  ApplicationPrincipalSubjectSchema,
  ApplicationPrivateEvidenceSchema,
  ApplicationRuntimeRevisionDetailResponseSchema,
  ApplicationTransientEvidenceAccessSchema,
  AdminControlPlaneAssertionSchema,
  WORKSPACE_CONTRACT_VERSION,
  WORKSPACE_ROOT,
  WorkspaceExcludedMetadataSchema,
  admitAdminControlPlaneAssertion,
  ambiguousApplicationOutcome,
  applicationOutcomeFromOperation,
  applicationPrincipalSubjectRef,
  isApplicationMutation,
  notVisibleApplicationError,
  safeApplicationError,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import { EcfError } from "@ecf/contracts";
import { createV06TenantGuard, V06TenantGuardError } from "./v06-tenant-guard.ts";
import type { V06DeploymentDomain } from "./v06-tenant-guard.ts";
import type {
  AdminControlPlaneAssertion,
  ApplicationAction,
  ApplicationAllocationReleaseAmbiguity,
  ApplicationAssertionExpectedBinding,
  ApplicationAssertionVerification,
  ApplicationAssertionVerifier,
  ApplicationError,
  ApplicationOperationOutcome,
  ApplicationPrincipalSubject,
  BuildBackendCapability,
  BuildRequest,
  Environment,
  EnvironmentOperation,
  ExecutionSpec,
  RuntimeOwner,
  RuntimeRevisionRecord,
  StorageBackend,
  Timestamp,
} from "@ecf/contracts";
import { EnvironmentService, EnvironmentServiceError } from "./environments.ts";
import type { EnvironmentCreateResult } from "./environments.ts";
import { parseReleaseC2Fact } from "./release-orchestration.ts";
import type { CheckpointSaveService } from "./checkpoint-save.ts";
import type { CheckpointSaveClaim } from "./checkpoint-save.ts";
import type { ReleaseOrchestrationService } from "./release-orchestration.ts";
import type { ResumeOrchestrationService, ResumeRequest } from "./resume-orchestration.ts";
import type {
  RuntimeBuildOperationRecord,
  RuntimeRevisionService,
  TrustedRuntimePrincipal,
} from "./runtime-revisions.ts";
import { EnvironmentStoreError } from "./store/sqlite.ts";
import type { Store } from "./store/sqlite.ts";

// ---------------------------------------------------------------------------
// Bound channel constants (adjudicated Q1/Q5).
// ---------------------------------------------------------------------------

export const APPLICATION_ASSERTION_KEY_ID = "application-assertion-v1";
export const APPLICATION_ASSERTION_TTL_SECONDS = 120;
export const APPLICATION_SIGNED_URL_TTL_SECONDS = 300;

// ---------------------------------------------------------------------------
// Transport envelope (internal admin -> CP invoke protocol).
// ---------------------------------------------------------------------------

/**
 * The admin transport forwards the ORIGINAL application request facts (method,
 * absolute path, exact body string) plus the signed assertion and the
 * effective principal block it resolved. The gateway recomputes the expected
 * binding from the forwarded facts; `principal.tenant`/`principal.role` must
 * equal the signed payload (divergence = tampering/bug = forbidden). The
 * domain authority after admission is the PAYLOAD ONLY.
 *
 * `principal.subject` (context-upload amendment, #212) carries the resolved
 * admin-side subject identity for `BuildSource.uploaded_by`. Since #214 it is
 * covered by the assertion HMAC itself: the admin signer computes the proof
 * over the canonical payload PLUS the canonical subject
 * (`applicationSubjectBindingInput`), and this gateway recomputes the proof
 * over the subject that actually arrives on the envelope — an added, removed
 * or altered subject fails the proof check closed BEFORE any domain entry
 * (channel-wide, every action). `uploaded_by` is therefore derived from a
 * value the shared secret vouches for; tenant/role remain the payload-bound
 * authority and the subject never widens any authorization decision.
 */
export const APPLICATION_INVOKE_DEFAULT_BODY_MAX_CHARS = 1024 * 1024;

/** Transport ceiling: the context-upload body plus its JSON wrapper. */
const APPLICATION_INVOKE_BODY_MAX_CHARS = APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS + 8192;

export const ApplicationInvokeEnvelopeSchema = z
  .object({
    assertion: AdminControlPlaneAssertionSchema,
    principal: z
      .object({
        tenant: z.string().min(1),
        role: z.enum(["viewer", "operator", "admin"]),
        /**
         * Resolved principal subject (uploader identity); optional for
         * pre-upload routes. HMAC-covered by the assertion proof (#214):
         * admission recomputes the proof over this exact value, so any
         * post-signing alteration fails closed before domain entry.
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
        /** Exact forwarded body bytes as a string (GET requests carry none). */
        body: z.string().max(APPLICATION_INVOKE_BODY_MAX_CHARS).optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((envelope, ctx) => {
    // The 1 MiB transport bound stays exact for every pre-existing route; only
    // the context-upload family may carry a body up to the upload ceiling
    // (checked again, decoded, before any storage effect).
    const body = envelope.request.body;
    if (
      body != null &&
      body.length > APPLICATION_INVOKE_DEFAULT_BODY_MAX_CHARS &&
      matchApplicationRoute(envelope.request.method, envelope.request.path)?.action !== "build:context-upload"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["request", "body"],
        message: "invoke body exceeds the per-route transport bound",
      });
    }
  });
export type ApplicationInvokeEnvelope = z.infer<typeof ApplicationInvokeEnvelopeSchema>;

export type ApplicationInvokeResult =
  | { ok: true; result: unknown }
  | { ok: false; error: ApplicationError };

// ---------------------------------------------------------------------------
// Route table — the single authority for (method, path) -> action /
// operation_key / path parameters. The admin-side module mirrors the same
// vocabulary (the operation_key string is part of the assertion binding).
// ---------------------------------------------------------------------------

export interface ApplicationRouteMatch {
  action: ApplicationAction;
  operationKey: string;
  params: Record<string, string>;
}

/** Match an application path (no query string) against the API002 vocabulary. */
export function matchApplicationRoute(method: "GET" | "POST", path: string): ApplicationRouteMatch | undefined {
  const segments = path.replace(/^\/+/, "").split("/").filter((segment) => segment.length > 0);
  const at = (index: number): string => segments[index] as string;
  if (segments[0] !== "api" || segments[1] !== "v1") return undefined;

  if (segments[2] === "environments") {
    if (segments.length === 3) {
      return method === "GET"
        ? { action: "environment:list", operationKey: "environment:list", params: {} }
        : { action: "environment:create", operationKey: "environment:create", params: {} };
    }
    if (segments.length < 4) return undefined;
    const envId = at(3);
    if (segments.length === 4) {
      return method === "GET"
        ? { action: "environment:read", operationKey: "environment:read", params: { envId } }
        : undefined;
    }
    const tail = segments[4];
    if (segments.length === 5) {
      switch (tail) {
        case "execute":
          return method === "POST"
            ? { action: "environment:execute", operationKey: "environment:execute", params: { envId } }
            : undefined;
        case "executions":
          return method === "GET"
            ? { action: "execution:read", operationKey: "execution:read", params: { envId } }
            : undefined;
        case "save":
          return method === "POST"
            ? { action: "environment:save", operationKey: "environment:save", params: { envId } }
            : undefined;
        case "release":
          return method === "POST"
            ? { action: "environment:release", operationKey: "environment:release", params: { envId } }
            : undefined;
        case "resume":
          return method === "POST"
            ? { action: "environment:resume", operationKey: "environment:resume", params: { envId } }
            : undefined;
        case "delete":
          return method === "POST"
            ? { action: "environment:delete", operationKey: "environment:delete", params: { envId } }
            : undefined;
        case "checkpoint":
          return method === "GET"
            ? { action: "checkpoint:read", operationKey: "checkpoint:read", params: { envId } }
            : undefined;
        default:
          return undefined;
      }
    }
    if (segments.length === 6 && tail === "checkpoint" && at(5) === "artifact" && method === "GET") {
      return { action: "transient-evidence:read", operationKey: "transient-evidence:read", params: { envId } };
    }
    if (segments.length === 6 && tail === "executions" && method === "GET") {
      return { action: "execution:read", operationKey: "execution:read", params: { envId, executionId: at(5) } };
    }
    if (segments.length === 7 && tail === "executions" && at(6) === "logs" && method === "GET") {
      return { action: "log:read", operationKey: "log:read", params: { envId, executionId: at(5) } };
    }
    if (segments.length === 6 && tail === "operations" && method === "GET") {
      // Nested polling (bound Q4): the environment row is resolved and
      // authorized FIRST; the op row is only read for a visible env.
      return { action: "environment:read", operationKey: "operation:poll", params: { envId, opId: at(5) } };
    }
    return undefined;
  }

  if (segments[2] === "builds") {
    if (segments.length === 3 && method === "POST") {
      return { action: "build:create", operationKey: "build:create", params: {} };
    }
    if (segments.length === 4 && method === "POST" && at(3) === "context") {
      return { action: "build:context-upload", operationKey: "build:context-upload", params: {} };
    }
    if (segments.length === 4 && method === "GET") {
      return { action: "build:read", operationKey: "build:read", params: { operationId: at(3) } };
    }
    return undefined;
  }

  if (segments[2] === "runtime-revisions" && method === "GET") {
    if (segments.length === 4) {
      return { action: "runtime-revision:read", operationKey: "runtime-revision:read", params: { revisionId: at(3) } };
    }
    if (segments.length === 5 && at(4) === "evidence") {
      return { action: "runtime-evidence:read", operationKey: "runtime-evidence:read", params: { revisionId: at(3) } };
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// HMAC assertion verifier (bound Q1-A: the CP end of the frozen S0 port).
// ---------------------------------------------------------------------------

export interface HmacAssertionVerifierOptions {
  /** Operator-configured shared channel secret (never logged, never echoed). */
  secret: string;
  /** Credential identity carried as the assertion key_id. */
  keyId?: string;
  /**
   * Nonce single-use retention window in seconds, measured from assertion
   * expiry. The clock MUST be the same domain the freshness admission uses
   * (tests inject the fixed clock; production default is the real clock).
   */
  nonceTtlSeconds?: number;
  now?: () => Timestamp;
}

/**
 * Canonical serialization of the frozen payload. Wire-format mirror of the
 * admin signer's `applicationAssertionSigningInput` (single deployment, one
 * shared secret); any divergence fails the proof check closed.
 */
export function applicationAssertionSigningInput(payload: {
  method: string;
  path: string;
  body_sha256: string;
  tenant: string;
  role: string;
  issued_at: string;
  expires_at: string;
  nonce: string;
  operation_key: string;
}): string {
  return stableStringify({
    body_sha256: payload.body_sha256,
    expires_at: payload.expires_at,
    issued_at: payload.issued_at,
    method: payload.method,
    nonce: payload.nonce,
    operation_key: payload.operation_key,
    path: payload.path,
    role: payload.role,
    tenant: payload.tenant,
  });
}

/**
 * Domain-separation tag for the principal-subject binding (#214, PR #213
 * review F1). The frozen S0 `ApplicationAssertionPayload` schema is
 * `.strict()` and cannot carry a subject field, so the subject is covered by
 * extending the HMAC input domain instead: proof = HMAC over the canonical
 * payload serialization + `\n` + the canonical subject line below. Exact
 * wire-format mirror of the admin signer's helper.
 */
export const APPLICATION_SUBJECT_BINDING_DOMAIN = "application-assertion-subject-v1";

/**
 * Canonical serialization of the principal subject for HMAC coverage. Absent
 * subject ⇒ the fixed `:null` line; a present subject ⇒ its full canonical
 * identity (kind + subject_id + username/credential_name, nullish display
 * fields normalized to null). Any on-the-wire alteration of any subject field
 * produces a different line and therefore fails the proof check closed.
 */
export function applicationSubjectBindingInput(subject: ApplicationPrincipalSubject | null | undefined): string {
  if (subject == null) {
    return `${APPLICATION_SUBJECT_BINDING_DOMAIN}:null`;
  }
  return `${APPLICATION_SUBJECT_BINDING_DOMAIN}:${stableStringify({
    credential_name: subject.kind === "machine" ? (subject.credential_name ?? null) : null,
    kind: subject.kind,
    subject_id: subject.subject_id,
    username: subject.kind === "user" ? (subject.username ?? null) : null,
  })}`;
}

/**
 * HMAC-SHA256 proof over the canonical payload PLUS the canonical principal
 * subject (#214 subject binding). The gateway recomputes this over the
 * envelope's actual subject, so a subject that was added, removed or altered
 * after signing fails the proof check closed.
 */
export function applicationAssertionProof(
  secret: string,
  payload: Parameters<typeof applicationAssertionSigningInput>[0],
  subject?: ApplicationPrincipalSubject | null,
): string {
  return createHmac("sha256", secret)
    .update(applicationAssertionSigningInput(payload))
    .update("\n")
    .update(applicationSubjectBindingInput(subject ?? null))
    .digest("hex");
}

function constantTimeEquals(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left);
  const rightBuf = Buffer.from(right);
  if (leftBuf.length !== rightBuf.length) return false;
  return timingSafeEqual(leftBuf, rightBuf);
}

/**
 * Bound-Q1-A CP verifier: HMAC-SHA256 proof over the canonical payload PLUS
 * the canonical principal subject (#214) with the operator-configured shared
 * secret, key_id identity check (constant-time) and single-use nonce
 * acceptance. Every failure is fail-closed (`verified: false`); nonce-store
 * failure never fails open.
 *
 * `verifySubjectBound` recomputes the proof over the subject that actually
 * rides the envelope (the admission path always uses it — channel-wide
 * binding). The frozen `ApplicationAssertionVerifier.verify(assertion)`
 * interface method delegates with the canonical ABSENT subject, so an
 * assertion admitted through it must have been signed subject-less.
 */
export function createHmacApplicationAssertionVerifier(
  options: HmacAssertionVerifierOptions,
): ApplicationAssertionVerifier & {
  keyId: string;
  verifySubjectBound(
    assertion: AdminControlPlaneAssertion,
    subject: ApplicationPrincipalSubject | null | undefined,
  ): Promise<ApplicationAssertionVerification>;
} {
  if (typeof options.secret !== "string" || options.secret.length < 16) {
    throw new ApplicationGatewayError("validation", "application assertion secret must be at least 16 characters");
  }
  const secret = options.secret;
  const keyId = options.keyId ?? APPLICATION_ASSERTION_KEY_ID;
  const nonceTtlMs = (options.nonceTtlSeconds ?? 600) * 1000;
  const verifierNowMs = (): number => {
    const raw = options.now?.() ?? new Date().toISOString();
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : Date.now();
  };
  const seen = new Map<string, number>();

  const consumeNonce = (nonce: string, expiresAtMs: number): boolean => {
    // Single-use within the retention window, measured on the SAME clock the
    // freshness admission uses (injected in tests, real clock in production).
    // A store failure must fail closed, so any unexpected throw maps to
    // rejection.
    try {
      const nowMs = verifierNowMs();
      for (const [key, expires] of seen) {
        if (expires <= nowMs) seen.delete(key);
      }
      if (seen.has(nonce)) return false;
      seen.set(nonce, expiresAtMs + nonceTtlMs);
      return true;
    } catch {
      return false;
    }
  };

  const verifySubjectBound = async (
    assertion: AdminControlPlaneAssertion,
    subject: ApplicationPrincipalSubject | null | undefined,
  ): Promise<ApplicationAssertionVerification> => {
    if (!constantTimeEquals(assertion.key_id, keyId)) {
      return { verified: false, reason: "assertion key identity is not configured" };
    }
    const expected = applicationAssertionProof(secret, assertion.payload, subject);
    if (!constantTimeEquals(assertion.proof, expected)) {
      return { verified: false, reason: "assertion proof is invalid" };
    }
    const expiresAtMs = Date.parse(assertion.payload.expires_at);
    if (!Number.isFinite(expiresAtMs)) {
      return { verified: false, reason: "assertion expiry is not a valid timestamp" };
    }
    if (!consumeNonce(assertion.payload.nonce, expiresAtMs)) {
      return { verified: false, reason: "assertion nonce was already used" };
    }
    return { verified: true, nonce_accepted: true };
  };

  return {
    keyId,
    verify: (assertion) => verifySubjectBound(assertion, null),
    verifySubjectBound,
  };
}

// ---------------------------------------------------------------------------
// Gateway deps + construction (bound Q2-A self-contained CP module).
// ---------------------------------------------------------------------------

export interface ApplicationGatewayDeps {
  /** The bound-Q1 verifier; `undefined` fail-closes every route (N6). */
  verifier: ApplicationAssertionVerifier | undefined;
  store: Store;
  environments: EnvironmentService;
  revisions: RuntimeRevisionService;
  release?: ReleaseOrchestrationService;
  checkpointSave?: CheckpointSaveService;
  resume?: ResumeOrchestrationService;
  /** Composition-resolved resume worker identity (RES002 Q6/WIR001 input). */
  resumeWorker?: (input: { env_id: string }) => { agent_incarnation_id: string };
  /**
   * Composition-Completion-2 (#225): the ENV003 command dispatch callers.
   * When the environment create/execute admission completes durably, the
   * gateway hands the admitted facts to the composed dispatcher, which queues
   * the ENV003 prepare/execute intents through the EnvironmentAgentRegistry —
   * the command channel the checkpoint kinds already ride. `undefined` (no
   * ENV003 registry composed) keeps the pre-#225 behavior: admission completes
   * durably and no command intent is queued. Mirrors the G3 `resumeWorker`
   * composition-dep precedent (additive optional port; zero owner-logic edits).
   */
  environmentDispatch?: EnvironmentCommandDispatch;
  /**
   * Live-owner projection seam. The public Store interface exposes no
   * RuntimeOwner read; composition (WIR001) supplies the projection once the
   * store lane adds the public read primitive. Unconfigured => environment
   * views for owned environments return the typed unavailable outcome
   * (fail-closed; never a fabricated owner).
   */
  ownerProjection?: (input: { env_id: string; owner_id: string }) => RuntimeOwner | undefined;
  /** Storage backend for transient evidence (signed URLs, log content). */
  storage?: StorageBackend;
  /** Build backend capability facts for the build DTO projection. */
  buildCapability?: BuildBackendCapability;
  now?: () => Timestamp;
  /** v0.6 opt-in: server-owned immutable deployment domain. Undefined retains v0.5.1 legacy routes. */
  v06DeploymentDomain?: V06DeploymentDomain;
}

export interface ApplicationGateway {
  handle(envelope: unknown): Promise<ApplicationInvokeResult>;
}

/**
 * Composition-Completion-2 (#225): the ENV003 command dispatch ports. The
 * gateway routes only hand over the OWNER-return facts (ENV002 create result /
 * EXECUTE claim result + the admitted ExecutionSpec); the composition derives
 * the ENV003 fence + AllocationRef and calls the registry's
 * queuePrepare/queueExecute. A replay (no writer token) is never dispatched —
 * MUST_NOT_REPLAY_EFFECT stays the ENV002 owner authority.
 *
 * Lifecycle-Convergence (#230): the same pattern composes the CJ-tail
 * production dispatch callers — the manual Save's capture dispatch + Tx2
 * completion (CHK002 claim already mints the command; the R3 defect #4: it
 * never reached the node) and the DELETE finalization (ENV002 finalizeDelete
 * already exists; the R3 defect #7: no production caller ever terminalized
 * the claimed op). The ports stay optional: absent composition keeps the
 * pre-#230 typed surfaces verbatim.
 */
export interface EnvironmentCommandDispatch {
  /** Queue the ENV003 prepare intent for a freshly admitted CREATE. */
  prepareFromCreate(input: {
    principal: TrustedRuntimePrincipal;
    created: EnvironmentCreateResult;
  }): void;
  /** Queue the ENV003 execute intent for a freshly claimed EXECUTE op. */
  executeFromClaim(input: {
    principal: TrustedRuntimePrincipal;
    environment: Environment;
    operation: EnvironmentOperation;
    operationToken: string;
    spec: ExecutionSpec;
  }): void;
  /**
   * Lifecycle-Convergence #4 (#230): drive a freshly claimed manual SAVE's
   * minted capture command to the node through the ENV003 registry seam and
   * complete/fail the op on the typed outcome. Called ONLY for a
   * `created` claim carrying a writer token (a replay never re-dispatches).
   */
  saveFromClaim(input: {
    principal: TrustedRuntimePrincipal;
    tenant: string;
    envId: string;
    requestKey: string;
    input: Record<string, unknown>;
    claimed: CheckpointSaveClaim;
  }): Promise<void>;
  /**
   * Lifecycle-Convergence #7 (#230): drive a freshly claimed DELETE op to its
   * terminal DELETED state (release the live allocation through the allocator
   * port, then the ENV002 finalizeDelete tombstone with the purge status).
   * Called ONLY for a `created` claim carrying a writer token.
   */
  deleteFromClaim(input: {
    principal: TrustedRuntimePrincipal;
    environment: Environment;
    operation: EnvironmentOperation;
    operationToken: string;
  }): Promise<void>;
}

interface InternalGateway {
  verifier: ApplicationAssertionVerifier | undefined;
  store: Store;
  environments: EnvironmentService;
  revisions: RuntimeRevisionService;
  release?: ReleaseOrchestrationService;
  checkpointSave?: CheckpointSaveService;
  resume?: ResumeOrchestrationService;
  resumeWorker?: (input: { env_id: string }) => { agent_incarnation_id: string };
  environmentDispatch?: EnvironmentCommandDispatch;
  ownerProjection?: (input: { env_id: string; owner_id: string }) => RuntimeOwner | undefined;
  storage?: StorageBackend;
  buildCapability?: BuildBackendCapability;
  now: () => Timestamp;
  /** Call before any v0.6 Store/secret/provider effect after authenticating assertion. */
  v06TenantGuard?: ReturnType<typeof createV06TenantGuard>;
}

function trustedPrincipal(admitted: AdmittedRequest): TrustedRuntimePrincipal {
  // K2 (bound Q8): the application principal's ONLY cross-tenant authority is
  // the audited admin selection, whose RESULT is the payload tenant — the
  // domain sees a normal tenant-scoped principal. Domain-level `isAdmin`
  // (platform-wide visibility) is deliberately never derived from the HTTP
  // surface: an unaudited admin must not bypass per-object tenant checks.
  return { tenant: admitted.tenant, isAdmin: false };
}

/**
 * Gateway-local typed route error. Carries the frozen ApplicationErrorCode
 * vocabulary directly (the EcfError codes are the legacy Job-API vocabulary
 * and have no unavailable/forbidden members — the fail-closed outcomes must
 * never be squeezed into legacy codes).
 */
export class ApplicationGatewayError extends Error {
  readonly code: "invalid" | "validation" | "unauthenticated" | "unauthorized" | "forbidden" | "not_visible" | "not_found" | "conflict" | "unavailable" | "operation_failure";
  constructor(code: ApplicationGatewayError["code"], message: string) {
    super(message);
    this.name = "ApplicationGatewayError";
    this.code = code;
  }
}

function mapEnvironmentServiceError(error: EnvironmentServiceError): ApplicationError {
  switch (error.code) {
    case "not_found":
    case "not_visible":
    case "tombstoned":
      // Foreign-existence denial is structurally generic (API002-N2).
      return notVisibleApplicationError();
    case "validation":
      return safeApplicationError("invalid", error.message);
    case "conflict":
      return safeApplicationError("conflict", error.message);
    case "ambiguous":
      return safeApplicationError("ambiguous", error.message);
    case "unavailable":
      return safeApplicationError("unavailable", error.message);
  }
}

/**
 * #217 Finding A (AC-OUT-1): the domain admission denial for the Save /
 * Save-then-Release / Resume claim routes arrives from the dedicated Store
 * claim primitives as a typed `EnvironmentStoreError` — e.g.
 * `ENV001 admission rejected the Save claim: operation <id> is already
 * active (P0: one at a time)` carries the `conflict` class. The ENV002
 * service surface translates this vocabulary through its `mapStoreError`,
 * but the lifecycle handlers call CHK002/RES001/RES002 services directly,
 * whose Store primitives throw it unwrapped. Before this mapping the typed
 * conflict fell through the generic bucket below and surfaced as the
 * 503-class `unavailable` outcome; this mapping preserves the frozen
 * outcome-matrix class faithfully (conflict → 409-class, never unavailable).
 * The code translation mirrors the ENV002 `mapStoreError` precedent exactly,
 * so a store error yields the same application outcome on every route.
 */
function mapEnvironmentStoreError(error: EnvironmentStoreError): ApplicationError {
  switch (error.code) {
    case "not_found":
    case "tombstoned":
      // Foreign-existence denial is structurally generic (API002-N2).
      return notVisibleApplicationError();
    case "validation":
    case "incompatible_schema":
      return safeApplicationError("invalid", error.message);
    case "conflict":
      return safeApplicationError("conflict", error.message);
  }
}

function mapEcfError(error: EcfError): ApplicationError {
  switch (error.code) {
    case "not_found":
      return notVisibleApplicationError();
    case "conflict":
    case "stale_epoch":
    case "idempotency_conflict":
    case "budget_exceeded":
    case "no_capacity":
      return safeApplicationError("conflict", error.message);
    case "unauthorized":
      return safeApplicationError("unauthenticated", error.message);
    case "validation":
      return safeApplicationError("invalid", error.message);
    default:
      break;
  }
  // Never surface raw internals (API002-N8).
  return safeApplicationError("unavailable", "application request could not be completed");
}

function toApplicationError(error: unknown): ApplicationError {
  if (error instanceof ApplicationGatewayError) {
    if (error.code === "not_visible" || error.code === "not_found") return notVisibleApplicationError();
    if (error.code === "validation") return safeApplicationError("invalid", error.message);
    if (error.code === "unauthorized") return safeApplicationError("unauthenticated", error.message);
    return safeApplicationError(error.code, error.message);
  }
  if (error instanceof EnvironmentServiceError) return mapEnvironmentServiceError(error);
  if (error instanceof EnvironmentStoreError) return mapEnvironmentStoreError(error);
  if (error instanceof EcfError) return mapEcfError(error);
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
  if (candidate?.name === "RuntimeRevisionServiceError" && typeof candidate.code === "string" && typeof candidate.message === "string") {
    if (candidate.code === "not_found" || candidate.code === "not_visible") return notVisibleApplicationError();
    if (candidate.code === "conflict") return safeApplicationError("conflict", candidate.message);
    return safeApplicationError("invalid", candidate.message);
  }
  return safeApplicationError("unavailable", "application request could not be completed");
}

// ---------------------------------------------------------------------------
// S0 projections.
// ---------------------------------------------------------------------------

function workspaceSummary(): { root: typeof WORKSPACE_ROOT; excluded_metadata: string[] } {
  return { root: WORKSPACE_ROOT, excluded_metadata: [...WorkspaceExcludedMetadataSchema.options] };
}

function privateEvidence(logRefs: string[], evidenceRef: string | null | undefined) {
  return ApplicationPrivateEvidenceSchema.parse({
    log_refs: logRefs,
    evidence_ref: evidenceRef ?? null,
  });
}

function checkpointSummaryOf(gateway: InternalGateway, environment: Environment) {
  const currentId = environment.current_checkpoint_id ?? null;
  if (currentId == null) {
    return ApplicationCheckpointSummarySchema.parse({ status: "absent", current_checkpoint: null });
  }
  const descriptor = gateway.store.getCheckpoint(currentId);
  if (descriptor == null) {
    return ApplicationCheckpointSummarySchema.parse({ status: "missing", current_checkpoint: null });
  }
  if (descriptor.env_id !== environment.env_id) {
    return ApplicationCheckpointSummarySchema.parse({ status: "wrong_environment", current_checkpoint: null });
  }
  if (descriptor.runtime.revision_id !== environment.revision_id) {
    return ApplicationCheckpointSummarySchema.parse({ status: "wrong_runtime", current_checkpoint: null });
  }
  return ApplicationCheckpointSummarySchema.parse({ status: "current", current_checkpoint: descriptor });
}

async function environmentView(gateway: InternalGateway, environment: Environment): Promise<unknown> {
  const liveOwnerId = environment.current_owner_id ?? null;
  let owner: RuntimeOwner | null = null;
  if (liveOwnerId != null) {
    if (gateway.ownerProjection == null) {
      // Fail-closed: no fabricated owner facts when the projection seam is
      // unconfigured (recorded WIR001 composition input).
      throw new ApplicationGatewayError("unavailable", "environment owner projection is not configured");
    }
    const projected = gateway.ownerProjection({ env_id: environment.env_id, owner_id: liveOwnerId });
    if (projected == null || projected.env_id !== environment.env_id || projected.owner_id !== liveOwnerId || projected.ended_at != null) {
      throw new ApplicationGatewayError("unavailable", "environment owner projection is not available");
    }
    owner = projected;
  }
  const allocationRecord = owner != null
    ? gateway.store.findLiveAllocation("environment", environment.env_id, environment.generation)
    : undefined;
  // #217 Finding B: an allocation row in the release-ambiguous window is
  // `releasing` (RELEASING_COMPUTE in flight) or `ambiguous` (uncertain exact
  // ownership release). ENV001 frees an allocation ONLY on the confirmed
  // owner end, and the live owner above is still attached in those states, so
  // the truthful allocation fact keeps `allocated: true` — the previous
  // `state === "live"`-only derivation reported `allocated: false` beside a
  // live owner, broke the frozen `allocated ⇔ live owner` view invariant and
  // made the whole view unprojectable (typed unavailable) in the window.
  const allocationHeld =
    owner != null &&
    allocationRecord != null &&
    (allocationRecord.state === "live" ||
      allocationRecord.state === "releasing" ||
      allocationRecord.state === "ambiguous") &&
    allocationRecord.owner_id === owner.owner_id;
  const allocationRef = allocationHeld && allocationRecord != null
    ? allocationRecord.resource_kind === "fixed_pool"
      ? { kind: "fixed_pool" as const, allocation_id: allocationRecord.allocation_id }
      : allocationRecord.resource_kind === "lease" && allocationRecord.lease_id != null && allocationRecord.lease_epoch != null
        ? { kind: "lease" as const, lease_id: allocationRecord.lease_id, epoch: allocationRecord.lease_epoch }
        : null
    : null;
  // #217 Finding B (AC-OUT-2): the allocation's ambiguous-release observation,
  // present ONLY in the post-C2 uncertain window — state RELEASING with the
  // live RELEASE operation carrying the committed release-internal checkpoint
  // fact (ENV001 F06: committed checkpoint + unconfirmed exact ownership
  // release stays non-terminal RELEASING). Pre-C2 RELEASING (internal Save
  // phase) and every non-RELEASING state carry nothing; the allocation fact
  // above keeps reporting `allocated: true` here because the release is not
  // yet authoritative.
  let allocationReleaseAmbiguous: ApplicationAllocationReleaseAmbiguity | null = null;
  if (environment.state === "RELEASING" && environment.active_operation_id != null) {
    const releaseOperation = gateway.store.getEnvironmentOperation(environment.active_operation_id);
    if (
      releaseOperation != null &&
      releaseOperation.env_id === environment.env_id &&
      releaseOperation.kind === "RELEASE"
    ) {
      const c2 = parseReleaseC2Fact(releaseOperation.effect_ids);
      if (c2 != null) {
        allocationReleaseAmbiguous = {
          release_operation_id: releaseOperation.op_id,
          checkpoint_id: c2.checkpoint_id,
          checkpoint_revision: c2.checkpoint_revision,
        };
      }
    }
  }
  return ApplicationEnvironmentViewSchema.parse({
    environment,
    owner,
    allocation: { allocated: allocationHeld && allocationRef != null, allocation: allocationRef },
    checkpoint: checkpointSummaryOf(gateway, environment),
    purge_pending: environment.deleted_at != null,
    workspace: workspaceSummary(),
    allocation_release_ambiguous: allocationReleaseAmbiguous,
  });
}

function acceptedOperation(operation: EnvironmentOperation) {
  return ApplicationAcceptedOperationSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    operation,
    outcome: applicationOutcomeFromOperation(operation),
  });
}

function pollResponse(environmentState: Environment["state"], operation: EnvironmentOperation, outcome?: ApplicationOperationOutcome) {
  return ApplicationOperationPollResponseSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    operation,
    outcome: outcome ?? applicationOutcomeFromOperation(operation),
    environment_state: environmentState,
  });
}

/** Mutation acceptance: nonterminal ops get the accepted shape; already-
 *  terminal ops truthfully report the durable poll shape (never a terminal
 *  claim inside an acceptance — S0 superRefine forbids it). */
function mutationResponse(environmentState: Environment["state"], operation: EnvironmentOperation): unknown {
  if (operation.phase === "COMPLETED" || operation.phase === "FAILED") {
    return pollResponse(environmentState, operation);
  }
  return acceptedOperation(operation);
}

function currentEnvState(gateway: InternalGateway, envId: string, fallback: Environment["state"]): Environment["state"] {
  return gateway.store.getEnvironment(envId)?.state ?? fallback;
}

// ---------------------------------------------------------------------------
// Build DTO projection (store record -> S0 BuildOperation DTO).
// ---------------------------------------------------------------------------

function buildOperationDto(record: RuntimeBuildOperationRecord, capability: BuildBackendCapability): unknown {
  const backend = (record.backend_result ?? {}) as {
    kind?: unknown;
    manifest_digest?: unknown;
    manifest_media_type?: unknown;
    log_ref?: unknown;
  };
  const phase =
    record.state === "READY"
      ? "PUBLISHED"
      : record.state === "VERIFYING"
        ? "PUSHING"
        : record.state === "REQUESTED" || record.state === "BUILDING"
          ? "BUILDING"
          : record.state;
  const logRefs = typeof backend.log_ref === "string" && backend.log_ref.length > 0 ? [backend.log_ref] : [];
  const result =
    backend.kind === "SUCCEEDED_PUBLISHED" &&
    typeof backend.manifest_digest === "string" &&
    typeof backend.manifest_media_type === "string"
      ? {
          manifest_digest: backend.manifest_digest,
          manifest_media_type: backend.manifest_media_type,
          publication: { complete: true, platform_verified: record.state === "READY" },
        }
      : null;
  return {
    build_id: record.operation_id,
    source_id: record.source_id,
    request_id: record.request.request_id,
    input_fingerprint: record.input_hash,
    target: record.request.target ?? null,
    args: record.request.args,
    platform: record.request.platform,
    backend_id: capability.backend_id,
    backend_version: capability.backend_version,
    frontend: capability.frontend,
    operation_token: record.operation_token,
    phase,
    private_log_refs: logRefs,
    private_evidence_ref: record.private_evidence_ref ?? null,
    result,
    error: record.error ?? null,
  };
}

function buildStatusResponse(gateway: InternalGateway, record: RuntimeBuildOperationRecord): unknown {
  if (gateway.buildCapability == null) {
    throw new ApplicationGatewayError("unavailable", "build capability facts are not configured");
  }
  const revision =
    record.state === "READY"
      ? gateway.revisions.listRevisions({ tenant: record.tenant, isAdmin: false }).find((candidate) => candidate.build_id === record.operation_id) ?? null
      : null;
  return ApplicationBuildStatusResponseSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    operation: buildOperationDto(record, gateway.buildCapability),
    runtime_revision: revision,
    private_evidence:
      record.private_evidence_ref != null
        ? privateEvidence(
            typeof (record.backend_result as { log_ref?: unknown } | null)?.log_ref === "string"
              ? [(record.backend_result as { log_ref?: unknown }).log_ref as string]
              : [],
            record.private_evidence_ref,
          )
        : null,
  });
}

// ---------------------------------------------------------------------------
// Admission.
// ---------------------------------------------------------------------------

interface AdmittedRequest {
  tenant: string;
  role: "viewer" | "operator" | "admin";
  subject: ApplicationPrincipalSubject | null;
  match: ApplicationRouteMatch;
  jsonBody: unknown;
}

function readJsonBody(body: string | undefined): unknown {
  if (body == null || body === "") return undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new ApplicationGatewayError("validation", "request body is not valid JSON");
  }
}

/**
 * Per-request adapter that carries the envelope's actual subject into the
 * frozen `ApplicationAssertionVerifier.verify(assertion)` call made by
 * `admitAdminControlPlaneAssertion` (#214 channel-wide subject binding).
 *
 * - HMAC verifier (production composition): verification is recomputed over
 *   the arriving subject, so any post-signing alteration fails the proof.
 * - A custom verifier that never adopted the subject-binding domain CANNOT
 *   cover a subject: an envelope carrying one is rejected fail-closed rather
 *   than letting an uncovered identity ride the channel.
 */
function assertionSubjectBoundVerifier(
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
  const verifySubjectBound = capable.verifySubjectBound;
  return { verify: (assertion) => verifySubjectBound(assertion, subject) };
}

/** Historical inputs are not permitted to select another deployment tenant.
 * This bounded extraction is not a substitute for route-specific DTO validation.
 * It catches old admin/body tenant selectors before any v0.6 effects. */
function requestedTenantSelector(body: unknown): string | null {
  if (body == null || typeof body !== "object" || Array.isArray(body)) return null;
  const object = body as Record<string, unknown>;
  const source = object["build"] != null && typeof object["build"] === "object" && !Array.isArray(object["build"])
    ? (object["build"] as Record<string, unknown>)["source"]
    : undefined;
  const selectors = [
    object["tenant"], object["tenant_id"], object["selected_tenant"],
    source != null && typeof source === "object" && !Array.isArray(source)
      ? (source as Record<string, unknown>)["tenant"] : undefined,
  ];
  const explicit = selectors.filter((value) => value !== undefined && value !== null);
  if (explicit.length === 0) return null;
  // A malformed selector must fail closed, never silently act as no selector.
  if (explicit.some((value) => typeof value !== "string" || value.length === 0)) {
    throw new ApplicationGatewayError("forbidden", "deployment security domain denied");
  }
  const first = explicit[0] as string;
  if (explicit.some((value) => value !== first)) {
    throw new ApplicationGatewayError("forbidden", "deployment security domain denied");
  }
  return first;
}

async function admit(gateway: InternalGateway, envelope: ApplicationInvokeEnvelope): Promise<AdmittedRequest> {
  const match = matchApplicationRoute(envelope.request.method, envelope.request.path);
  if (match == null) {
    throw new ApplicationGatewayError("not_found", "unknown application route");
  }
  const expected: ApplicationAssertionExpectedBinding = {
    method: envelope.request.method,
    path: envelope.request.path,
    body_sha256: sha256Hex(envelope.request.body ?? ""),
    tenant: envelope.principal.tenant,
    role: envelope.principal.role,
    operation_key: match.operationKey,
  };
  // #214: the proof recomputation includes the subject riding THIS envelope;
  // admission therefore only succeeds when that subject is exactly the one
  // the admin signer HMAC-covered.
  const envelopeSubject = envelope.principal.subject ?? null;
  const admission = await admitAdminControlPlaneAssertion(
    gateway.verifier == null ? undefined : assertionSubjectBoundVerifier(gateway.verifier, envelopeSubject),
    envelope.assertion,
    expected,
    gateway.now(),
  );
  if (!admission.admitted) {
    throw new ApplicationGatewayError(
      admission.outcome === "forbidden" ? "forbidden" : admission.outcome === "unavailable" ? "unavailable" : "unauthorized",
      admission.reason,
    );
  }
  // v0.6 T01: the verified HMAC principal is NOT deployment tenant authority.
  // Run the immutable CP-side domain check before reading even a tenant-scoped
  // Store row or resolving secrets. Legacy v0.5.1 modes are unchanged when
  // composition has not opted into the v0.6 security domain.
  if (gateway.v06TenantGuard != null) {
    try {
      gateway.v06TenantGuard({
        authenticated_principal_tenant: envelope.principal.tenant,
        signed_assertion_tenant: admission.payload.tenant,
        requested_tenant: requestedTenantSelector(readJsonBody(envelope.request.body)),
      });
    } catch (error) {
      if (error instanceof V06TenantGuardError) {
        throw new ApplicationGatewayError(
          error.code === "DEPLOYMENT_TENANT_DENIED" ? "forbidden" : "unavailable",
          error.message,
        );
      }
      throw error;
    }
  }
  return {
    tenant: admission.payload.tenant,
    role: admission.payload.role,
    // The subject admitted here is the proof-covered value (see above); it is
    // the only source of BuildSource.uploaded_by.
    subject: envelopeSubject,
    match,
    jsonBody: readJsonBody(envelope.request.body),
  };
}

// ---------------------------------------------------------------------------
// Route handlers. Every per-object read/mutation runs through the object's
// owning domain authority (EnvironmentService requireEnvironment discipline,
// RuntimeRevisionService tenant scope, store rows tenant-checked here).
// ---------------------------------------------------------------------------

async function handleEnvironmentsList(gateway: InternalGateway, admitted: AdmittedRequest, query: URLSearchParams): Promise<unknown> {
  const limitRaw = query.get("limit");
  const limit = limitRaw == null ? 100 : Number(limitRaw);
  const environments = gateway.environments.list(trustedPrincipal(admitted), Number.isInteger(limit) ? limit : 100);
  const views: unknown[] = [];
  for (const environment of environments) {
    views.push(await environmentView(gateway, environment));
  }
  return ApplicationEnvironmentListResponseSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    environments: views,
  });
}

async function requireVisibleEnvironment(gateway: InternalGateway, admitted: AdmittedRequest, envId: string): Promise<Environment> {
  const environment = gateway.environments.get(trustedPrincipal(admitted), envId);
  if (environment == null) throw new EnvironmentServiceError("not_visible", "environment is not visible");
  return environment;
}

async function handleEnvironmentDetail(gateway: InternalGateway, admitted: AdmittedRequest, envId: string): Promise<unknown> {
  const environment = await requireVisibleEnvironment(gateway, admitted, envId);
  return ApplicationEnvironmentDetailResponseSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    environment: await environmentView(gateway, environment),
  });
}

async function handleEnvironmentCreate(gateway: InternalGateway, admitted: AdmittedRequest): Promise<unknown> {
  const request = ApplicationEnvironmentCreateRequestSchema.parse(admitted.jsonBody);
  const created = await gateway.environments.create(
    trustedPrincipal(admitted),
    request.revision_id,
    { root: request.workspace.root, contract_version: WORKSPACE_CONTRACT_VERSION },
    request.compute,
    request.network,
    request.idempotency_key,
  );
  // Composition-Completion-2 (#225): the ENV003 prepare dispatch rides the
  // freshly admitted CREATE. A replay carries no writer token and never
  // dispatches (MUST_NOT_REPLAY_EFFECT, ENV002 owner authority).
  gateway.environmentDispatch?.prepareFromCreate({ principal: trustedPrincipal(admitted), created });
  return mutationResponse(created.environment.state, created.operation);
}

async function handleExecute(gateway: InternalGateway, admitted: AdmittedRequest, envId: string): Promise<unknown> {
  const parsed = ApplicationExecuteRequestSchema.parse(admitted.jsonBody);
  if (parsed.env_id !== envId) {
    throw new ApplicationGatewayError("validation", "execution env_id must match the route environment");
  }
  const canonicalInput = {
    env_id: parsed.env_id,
    expected_generation: parsed.expected_generation,
    expected_state_version: parsed.expected_state_version,
    spec: parsed.spec,
  };
  const inputHash = `sha256:${sha256Hex(stableStringify(canonicalInput))}`;
  const claimed = gateway.environments.claimOperation(
    trustedPrincipal(admitted),
    envId,
    "EXECUTE",
    parsed.idempotency_key,
    inputHash,
    parsed.expected_state_version,
  );
  // Composition-Completion-2 (#225): the ENV003 execute dispatch rides the
  // freshly claimed EXECUTE op (the admitted spec is only visible at this
  // boundary; the claim itself persists an irreversible input hash). A replay
  // carries no writer token and never dispatches.
  if (claimed.kind === "created" && claimed.operationToken != null) {
    gateway.environmentDispatch?.executeFromClaim({
      principal: trustedPrincipal(admitted),
      environment: claimed.environment,
      operation: claimed.operation,
      operationToken: claimed.operationToken,
      spec: parsed.spec,
    });
  }
  return mutationResponse(claimed.environment.state, claimed.operation);
}

const LIFECYCLE_ROUTE_ACTION: Record<string, "save" | "save_then_release" | "resume_current" | "delete"> = {
  "environment:save": "save",
  "environment:release": "save_then_release",
  "environment:resume": "resume_current",
  "environment:delete": "delete",
};

async function handleLifecycleMutation(gateway: InternalGateway, admitted: AdmittedRequest, envId: string): Promise<unknown> {
  const expectedRouteAction = LIFECYCLE_ROUTE_ACTION[admitted.match.action];
  const parsed = ApplicationLifecycleMutationRequestSchema.parse(admitted.jsonBody);
  if (parsed.action !== expectedRouteAction || parsed.env_id !== envId) {
    throw new ApplicationGatewayError("validation", "mutation action/env_id must match the route");
  }
  const principal = trustedPrincipal(admitted);
  const environment = await requireVisibleEnvironment(gateway, admitted, envId);
  const idempotencyKey = parsed.idempotency_key;
  const expectedGeneration = parsed.expected_generation;
  const expectedStateVersion = parsed.expected_state_version;
  const canonicalInput = {
    action: parsed.action,
    env_id: envId,
    expected_generation: expectedGeneration,
    expected_state_version: expectedStateVersion,
  };

  if (parsed.action === "save") {
    const save = gateway.checkpointSave;
    if (save == null) throw new ApplicationGatewayError("unavailable", "checkpoint save authority is not configured");
    const claimed = save.claim({
      tenant: admitted.tenant,
      env_id: envId,
      request_key: idempotencyKey,
      input: canonicalInput,
      expected_generation: expectedGeneration,
      expected_state_version: expectedStateVersion,
    });
    // Lifecycle-Convergence #4 (#230): the freshly claimed manual Save's
    // capture command is dispatched through the composed ENV003 seam and the
    // op completes (or fails typed) before the response returns — the R3
    // defect #4: the minted command never reached the node and the op
    // stranded ADMITTED forever. A replay/observe carries no writer path and
    // never re-dispatches (CHK002-F3); an absent composition keeps the exact
    // pre-#230 surface.
    if (claimed.kind === "created" && gateway.environmentDispatch != null) {
      await gateway.environmentDispatch.saveFromClaim({
        principal,
        tenant: admitted.tenant,
        envId,
        requestKey: idempotencyKey,
        input: canonicalInput,
        claimed,
      });
    }
    // The durable op row is re-read after the drive so the response reports
    // the terminal truth (COMPLETED/FAILED), never the stale claim copy.
    const saveOperation = gateway.store.getEnvironmentOperation(claimed.environment_operation.op_id) ?? claimed.environment_operation;
    return mutationResponse(currentEnvState(gateway, envId, environment.state), saveOperation);
  }

  if (parsed.action === "save_then_release") {
    const release = gateway.release;
    if (release == null) throw new ApplicationGatewayError("unavailable", "release authority is not configured");
    const outcome = await release.release({
      principal,
      tenant: admitted.tenant,
      env_id: envId,
      request_key: idempotencyKey,
      input: canonicalInput,
      expected_generation: expectedGeneration,
      expected_state_version: expectedStateVersion,
    });
    switch (outcome.kind) {
      case "released":
        return pollResponse(outcome.environment.state, outcome.operation);
      case "save_failed":
        return pollResponse(currentEnvState(gateway, envId, environment.state), outcome.operation);
      case "ambiguous":
        return pollResponse(
          currentEnvState(gateway, envId, environment.state),
          outcome.operation,
          ambiguousApplicationOutcome(outcome.operation.op_id, "release outcome is ambiguous"),
        );
      case "not_owner":
        return pollResponse(
          currentEnvState(gateway, envId, environment.state),
          outcome.operation,
          ambiguousApplicationOutcome(outcome.operation.op_id, "release ownership was not confirmed"),
        );
      case "observe_existing":
        return mutationResponse(currentEnvState(gateway, envId, environment.state), outcome.operation);
    }
  }

  if (parsed.action === "resume_current") {
    const resume = gateway.resume;
    if (resume == null) throw new ApplicationGatewayError("unavailable", "resume authority is not configured");
    const worker = gateway.resumeWorker?.({ env_id: envId });
    if (worker == null) throw new ApplicationGatewayError("unavailable", "resume worker identity is not configured");
    const outcome = await resume.resume({
      principal,
      tenant: admitted.tenant,
      env_id: envId,
      request_key: idempotencyKey,
      input: canonicalInput,
      expected_generation: expectedGeneration,
      expected_state_version: expectedStateVersion,
      worker,
    } satisfies ResumeRequest);
    switch (outcome.kind) {
      case "ready":
        return pollResponse(outcome.environment.state, outcome.operation);
      case "no_valid_checkpoint":
        // Typed RES002 failure with no durable op: safe conflict error.
        throw new ApplicationGatewayError("conflict", "resume requires a current checkpoint");
      case "failed":
        return pollResponse(currentEnvState(gateway, envId, environment.state), outcome.operation);
      case "ambiguous":
        return pollResponse(
          currentEnvState(gateway, envId, environment.state),
          outcome.operation,
          ambiguousApplicationOutcome(outcome.operation.op_id, "resume outcome is ambiguous"),
        );
      case "observe_existing":
        return mutationResponse(currentEnvState(gateway, envId, environment.state), outcome.operation);
    }
  }

  // delete
  const inputHash = `sha256:${sha256Hex(stableStringify(canonicalInput))}`;
  const claimed = gateway.environments.claimOperation(
    principal,
    envId,
    "DELETE",
    idempotencyKey,
    inputHash,
    expectedStateVersion,
  );
  // Lifecycle-Convergence #7 (#230): the freshly claimed DELETE op is driven
  // to its terminal DELETED tombstone through the composed finalization
  // (allocator release + ENV002 finalizeDelete with the purge status) — the
  // R3 defect #7: the claim stranded ADMITTED forever and purge_pending never
  // surfaced. A replay carries no writer token; an absent composition keeps
  // the exact pre-#230 surface. The claim itself already enforces the frozen
  // ENV001 admission matrix (DELETE only from READY/RELEASED).
  if (claimed.kind === "created" && claimed.operationToken != null && gateway.environmentDispatch != null) {
    await gateway.environmentDispatch.deleteFromClaim({
      principal,
      environment: claimed.environment,
      operation: claimed.operation,
      operationToken: claimed.operationToken,
    });
  }
  // The durable op row is re-read after the finalization so the response
  // reports the terminal truth (COMPLETED), never the stale claim copy.
  const deleteOperation = gateway.store.getEnvironmentOperation(claimed.operation.op_id) ?? claimed.operation;
  return mutationResponse(currentEnvState(gateway, envId, environment.state), deleteOperation);
}

function executionOutcome(execution: { status: string; result?: unknown; op_id: string }): ApplicationOperationOutcome {
  if (execution.status === "ACCEPTED") {
    return {
      operation_id: execution.op_id,
      state: "accepted",
      terminal: false,
      error: null,
    };
  }
  if (execution.status === "STARTED") {
    return {
      operation_id: execution.op_id,
      state: "running",
      terminal: false,
      error: null,
    };
  }
  if (execution.status === "AMBIGUOUS") {
    return ambiguousApplicationOutcome(execution.op_id, "execution outcome is ambiguous");
  }
  const result = execution.result as { exitCode?: unknown; reason?: unknown } | null | undefined;
  if (result != null && typeof result.exitCode === "number" && result.exitCode !== 0) {
    const reason = typeof result.reason === "string" ? result.reason : "execution failed";
    return {
      operation_id: execution.op_id,
      state: "failed",
      terminal: true,
      error: safeApplicationError("operation_failure", reason, { operation_id: execution.op_id }),
    };
  }
  return {
    operation_id: execution.op_id,
    state: "succeeded",
    terminal: true,
    error: null,
  };
}

async function handleExecutionsHistory(gateway: InternalGateway, admitted: AdmittedRequest, envId: string): Promise<unknown> {
  const history = gateway.environments.listHistory(trustedPrincipal(admitted), envId, 100);
  return ApplicationExecutionHistoryResponseSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    env_id: envId,
    executions: history.executions,
  });
}

async function handleExecutionResult(gateway: InternalGateway, admitted: AdmittedRequest, envId: string, executionId: string): Promise<unknown> {
  const history = gateway.environments.listHistory(trustedPrincipal(admitted), envId, 100);
  const execution = history.executions.find((candidate) => candidate.execution_id === executionId);
  if (execution == null) throw new EnvironmentServiceError("not_visible", "execution is not visible");
  return ApplicationExecutionResultResponseSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    execution,
    outcome: executionOutcome(execution),
  });
}

async function handleExecutionLogs(gateway: InternalGateway, admitted: AdmittedRequest, envId: string, executionId: string): Promise<unknown> {
  const history = gateway.environments.listHistory(trustedPrincipal(admitted), envId, 100);
  const execution = history.executions.find((candidate) => candidate.execution_id === executionId);
  if (execution == null) throw new EnvironmentServiceError("not_visible", "execution is not visible");
  const storage = gateway.storage;
  if (storage == null) {
    throw new ApplicationGatewayError("unavailable", "execution log storage is not configured");
  }
  const entries: { at: Timestamp; stream: "stdout" | "stderr"; text: string }[] = [];
  const at = gateway.now();
  for (const stream of ["stdout", "stderr"] as const) {
    const ref = stream === "stdout" ? execution.stdout_ref : execution.stderr_ref;
    if (ref == null) continue;
    let bytes: Uint8Array | undefined;
    try {
      bytes = await storage.getBytes(ref);
    } catch {
      throw new ApplicationGatewayError("unavailable", "execution log content is not readable");
    }
    if (bytes == null) continue;
    for (const line of new TextDecoder().decode(bytes).split(/\r?\n/)) {
      entries.push({ at, stream, text: line });
    }
  }
  return ApplicationExecutionLogResponseSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    env_id: envId,
    execution_id: executionId,
    entries,
  });
}

async function handleOperationPoll(gateway: InternalGateway, admitted: AdmittedRequest, envId: string, opId: string): Promise<unknown> {
  // Bound Q4: environment-row-first visibility. A foreign/guessed env id is
  // rejected before the op row is ever read.
  const environment = await requireVisibleEnvironment(gateway, admitted, envId);
  const operation = gateway.store.getEnvironmentOperation(opId);
  if (operation == null || operation.env_id !== environment.env_id) {
    throw new EnvironmentServiceError("not_visible", "operation is not visible");
  }
  return pollResponse(environment.state, operation);
}

async function handleCheckpointSummary(gateway: InternalGateway, admitted: AdmittedRequest, envId: string): Promise<unknown> {
  const environment = await requireVisibleEnvironment(gateway, admitted, envId);
  return ApplicationCheckpointSummaryResponseSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    env_id: envId,
    checkpoint: checkpointSummaryOf(gateway, environment),
  });
}

async function handleCheckpointArtifact(gateway: InternalGateway, admitted: AdmittedRequest, envId: string): Promise<unknown> {
  // Same per-object authorization as the checkpoint summary read, THEN the
  // signed URL (bound Q5: issuance only after authz, CP-side, short TTL).
  const environment = await requireVisibleEnvironment(gateway, admitted, envId);
  const currentId = environment.current_checkpoint_id ?? null;
  if (currentId == null) throw new EnvironmentServiceError("not_visible", "checkpoint is not visible");
  const descriptor = gateway.store.getCheckpoint(currentId);
  if (descriptor == null || descriptor.env_id !== environment.env_id) {
    throw new EnvironmentServiceError("not_visible", "checkpoint is not visible");
  }
  const storage = gateway.storage;
  if (storage == null) {
    throw new ApplicationGatewayError("unavailable", "transient evidence storage is not configured");
  }
  let signed: string | undefined;
  try {
    signed = await storage.getSignedUrl(descriptor.archive.object_ref.storage_key, APPLICATION_SIGNED_URL_TTL_SECONDS, "read");
  } catch {
    signed = undefined;
  }
  if (signed == null) {
    // Dev fs/mem backends cannot sign: typed unavailable, never a fabricated
    // URL (API002-DC-K4-signed-url-after-authz case b).
    throw new ApplicationGatewayError("unavailable", "storage backend cannot sign transient evidence access");
  }
  return ApplicationTransientEvidenceAccessSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    // Opaque durable reference — never the raw storage key, never a URL.
    durable_ref: `checkpoint:${descriptor.checkpoint_id}`,
    signed_url: signed,
    expires_at: new Date(Date.parse(gateway.now()) + APPLICATION_SIGNED_URL_TTL_SECONDS * 1000).toISOString(),
  });
}

// ---------------------------------------------------------------------------
// Context upload (API002 upload family, #212): CP-derived content-addressed
// tenant-scoped object key + CHK002 completed-immutable-put + readback
// verification. Callers never choose keys, tenants or uploader identities.
// ---------------------------------------------------------------------------

/** Context object keys are derived from the payload tenant + content hash only. */
export function buildContextObjectKey(tenant: string, contextHashHex: string): string {
  if (typeof tenant !== "string" || tenant.length === 0 || tenant.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(tenant)) {
    throw new ApplicationGatewayError("validation", "tenant identity is not usable for context addressing");
  }
  if (!/^[0-9a-f]{64}$/.test(contextHashHex)) {
    throw new ApplicationGatewayError("validation", "context hash is not a sha256 hex digest");
  }
  return `build-contexts/tenants/${tenant}/sha256/${contextHashHex}/context.bin`;
}

function sha256OfBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function handleContextUpload(gateway: InternalGateway, admitted: AdmittedRequest): Promise<unknown> {
  // S0 strict validation BEFORE any domain/storage effect; the DTO carries no
  // caller-chosen key/tenant/uploader field at all (extra fields are invalid).
  const parsed = ApplicationContextUploadRequestSchema.safeParse(admitted.jsonBody);
  if (!parsed.success) {
    throw new ApplicationGatewayError("validation", "context upload request does not match the application contract");
  }
  if (admitted.subject == null) {
    // Fail-closed: uploader identity is derived from the verified principal
    // subject; without it no upload response can be truthful.
    throw new ApplicationGatewayError("unavailable", "context upload requires the principal subject identity");
  }
  const bytes = new Uint8Array(Buffer.from(parsed.data.context_b64, "base64"));
  if (bytes.byteLength < 1 || bytes.byteLength > APPLICATION_CONTEXT_UPLOAD_MAX_BYTES) {
    throw new ApplicationGatewayError("validation", "context bytes exceed the upload bound");
  }
  const storage = gateway.storage;
  if (storage == null) {
    throw new ApplicationGatewayError("unavailable", "context storage is not configured");
  }
  const uploadedBy = applicationPrincipalSubjectRef(admitted.subject);
  const contextHash = sha256OfBytes(bytes);
  // Content-addressed tenant-scoped key: identical bytes + payload tenant ⇒
  // identical ref (naturally idempotent, zero duplicate objects); the payload
  // tenant is the ONLY tenant input.
  const key = buildContextObjectKey(admitted.tenant, contextHash);

  let put;
  try {
    put = await storage.put(key, bytes, "application/octet-stream");
  } catch {
    throw new ApplicationGatewayError("operation_failure", "context put failed");
  }
  if (put == null) {
    throw new ApplicationGatewayError("operation_failure", "context put did not complete; no durable proof exists");
  }

  // CHK002 transport discipline: a completed put is only proven durable by a
  // head + readback whose size/SHA-256 match the submitted bytes exactly. Any
  // divergence is a typed failure — never a success.
  let head;
  let readback: Uint8Array | undefined;
  try {
    head = await storage.head(key);
    readback = await storage.getBytes(key);
  } catch {
    throw new ApplicationGatewayError("operation_failure", "context readback failed");
  }
  if (head == null || readback == null) {
    throw new ApplicationGatewayError("operation_failure", "context readback is unavailable; no durable proof exists");
  }
  if (readback.byteLength !== bytes.byteLength || sha256OfBytes(readback) !== contextHash) {
    throw new ApplicationGatewayError("conflict", "context readback facts differ from the put expectations; backing is not durable");
  }

  return ApplicationContextUploadResponseSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    context_ref: key,
    context_hash: contextHash,
    uploaded_by: uploadedBy,
    dockerfile_path: parsed.data.dockerfile_path,
  });
}

async function handleBuildCreate(gateway: InternalGateway, admitted: AdmittedRequest): Promise<unknown> {
  const body = (admitted.jsonBody ?? {}) as { build?: unknown; idempotency_key?: unknown };
  if (body.build == null || typeof body.build !== "object" || typeof body.idempotency_key !== "string") {
    throw new ApplicationGatewayError("validation", "build create requires a build request and idempotency_key");
  }
  const source = { ...((body.build as { source?: Record<string, unknown> }).source ?? {}) };
  // K2: the build source tenant is the verified principal tenant — a caller
  // value is overridden before the domain entry sees it.
  source.tenant = admitted.tenant;
  const request = { ...(body.build as Record<string, unknown>), source } as unknown as BuildRequest;
  const record = await gateway.revisions.requestBuild({
    principal: trustedPrincipal(admitted),
    requestKey: body.idempotency_key,
    request,
  });
  return buildStatusResponse(gateway, record);
}

async function handleBuildStatus(gateway: InternalGateway, admitted: AdmittedRequest, operationId: string): Promise<unknown> {
  const record = gateway.store.getBuildOperation(operationId);
  if (record == null) throw new EnvironmentServiceError("not_visible", "build operation is not visible");
  // Per-object tenant scope identical to the domain read discipline: only the
  // payload tenant (post audited selection) is visible.
  if (record.tenant !== admitted.tenant) {
    throw new EnvironmentServiceError("not_visible", "build operation is not visible");
  }
  return buildStatusResponse(gateway, record);
}

async function handleRevisionDetail(gateway: InternalGateway, admitted: AdmittedRequest, revisionId: string): Promise<unknown> {
  const revision = gateway.revisions.getRevision(trustedPrincipal(admitted), revisionId);
  if (revision == null) throw new EnvironmentServiceError("not_visible", "runtime revision is not visible");
  return ApplicationRuntimeRevisionDetailResponseSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    runtime_revision: revision,
    private_evidence: privateEvidence([], revision.evidence_ref),
  });
}

async function handleRevisionEvidence(gateway: InternalGateway, admitted: AdmittedRequest, revisionId: string): Promise<unknown> {
  const revision = gateway.revisions.getRevision(trustedPrincipal(admitted), revisionId);
  if (revision == null) throw new EnvironmentServiceError("not_visible", "runtime revision is not visible");
  return privateEvidence([], revision.evidence_ref);
}

async function dispatch(gateway: InternalGateway, admitted: AdmittedRequest, query: URLSearchParams): Promise<unknown> {
  if (isApplicationMutation(admitted.match.action) && admitted.role === "viewer") {
    // Viewer is read-only (frozen authorizeApplicationAction viewer rule),
    // enforced again at the gateway boundary.
    throw new ApplicationGatewayError("forbidden", "viewer is read-only");
  }
  const params = admitted.match.params;
  switch (admitted.match.action) {
    case "environment:list":
      return handleEnvironmentsList(gateway, admitted, query);
    case "environment:create":
      return handleEnvironmentCreate(gateway, admitted);
    case "environment:read":
      return params.opId != null
        ? handleOperationPoll(gateway, admitted, params.envId as string, params.opId as string)
        : handleEnvironmentDetail(gateway, admitted, params.envId as string);
    case "environment:execute":
      return handleExecute(gateway, admitted, params.envId as string);
    case "environment:save":
    case "environment:release":
    case "environment:resume":
    case "environment:delete":
      return handleLifecycleMutation(gateway, admitted, params.envId as string);
    case "execution:read":
      return params.executionId != null
        ? handleExecutionResult(gateway, admitted, params.envId as string, params.executionId as string)
        : handleExecutionsHistory(gateway, admitted, params.envId as string);
    case "log:read":
      return handleExecutionLogs(gateway, admitted, params.envId as string, params.executionId as string);
    case "checkpoint:read":
      return handleCheckpointSummary(gateway, admitted, params.envId as string);
    case "transient-evidence:read":
      return handleCheckpointArtifact(gateway, admitted, params.envId as string);
    case "build:create":
      return handleBuildCreate(gateway, admitted);
    case "build:context-upload":
      return handleContextUpload(gateway, admitted);
    case "build:read":
      return handleBuildStatus(gateway, admitted, params.operationId as string);
    case "runtime-revision:read":
      return handleRevisionDetail(gateway, admitted, params.revisionId as string);
    case "runtime-evidence:read":
      return handleRevisionEvidence(gateway, admitted, params.revisionId as string);
    default:
      throw new ApplicationGatewayError("not_found", "unknown application route");
  }
}

/**
 * Construct the CP application gateway. `verifier == undefined` fail-closes
 * every route with the typed unavailable outcome and zero domain calls
 * (API002-N6 / API002-DC-K1-verifier-unconfigured at the exported surface).
 */
export function createApplicationGateway(deps: ApplicationGatewayDeps): ApplicationGateway {
  if (deps.store == null || deps.environments == null || deps.revisions == null) {
    throw new ApplicationGatewayError("validation", "application gateway requires the store, environment service and runtime revision service");
  }
  const gateway: InternalGateway = {
    verifier: deps.verifier,
    store: deps.store,
    environments: deps.environments,
    revisions: deps.revisions,
    release: deps.release,
    checkpointSave: deps.checkpointSave,
    resume: deps.resume,
    resumeWorker: deps.resumeWorker,
    environmentDispatch: deps.environmentDispatch,
    ownerProjection: deps.ownerProjection,
    storage: deps.storage,
    buildCapability: deps.buildCapability,
    v06TenantGuard: deps.v06DeploymentDomain == null ? undefined : createV06TenantGuard(deps.v06DeploymentDomain),
    now: deps.now ?? (() => new Date().toISOString() as Timestamp),
  };
  return {
    async handle(raw: unknown): Promise<ApplicationInvokeResult> {
      let envelope: ApplicationInvokeEnvelope;
      try {
        envelope = ApplicationInvokeEnvelopeSchema.parse(raw);
      } catch {
        return { ok: false, error: safeApplicationError("invalid", "application invoke envelope is invalid") };
      }
      const queryRaw = (raw as { query?: unknown } | null)?.query;
      const query = new URLSearchParams(typeof queryRaw === "string" && queryRaw.length > 0 && queryRaw.length < 4096 ? queryRaw : "");
      try {
        const admitted = await admit(gateway, envelope);
        const result = await dispatch(gateway, admitted, query);
        return { ok: true, result };
      } catch (error) {
        return { ok: false, error: toApplicationError(error) };
      }
    },
  };
}

type PostRegistrar = (path: string, handler: (req: unknown, reply: unknown) => Promise<unknown>) => unknown;

/**
 * Post-hoc registration precedent (environmentAgents.registerRoutes,
 * server.ts:222). Registers exactly one transport endpoint; the assertion is
 * the ONLY authentication. No requireAdmin, no agent tokens, no X-Tenant/
 * X-Role headers are ever consulted.
 */
export function registerApplicationRoutes(api: { post: PostRegistrar }, gateway: ApplicationGateway): void {
  api.post("/v1/application/invoke", async (req: unknown) => {
    return gateway.handle((req as { body?: unknown } | null)?.body);
  });
}

/**
 * API001 Application API Contract (v0.4 Wave 0).
 *
 * Stable, shared UI/machine DTOs and pure authorization/outcome helpers over
 * the RT001 / ENV001 / CHK001 domain contracts. This module contains no HTTP
 * routes, session/Bearer parsing, CSRF, token/signature implementation, Store,
 * control-plane transport, filesystem or provider effects.
 */
import { z } from "zod";
import {
  IdSchema,
  TimestampSchema,
  sanitizeErrorText,
} from "./common.ts";
import { ComputeRequirementSchema } from "./compute.ts";
import { NetworkSpecSchema } from "./network.ts";
import { ExecutionSpecSchema } from "./job.ts";
import {
  BuildOperationSchema,
  BuildRequestSchema,
  RuntimeRevisionRecordSchema,
} from "./runtime-revision.ts";
import {
  AllocationRefSchema,
  EnvironmentExecutionSchema,
  EnvironmentOperationSchema,
  EnvironmentSchema,
  RuntimeOwnerSchema,
  admitEnvironmentOperation,
  resolveEnvironmentIdempotency,
  type Environment,
  type EnvironmentExecution,
  type EnvironmentOperation,
  type EnvironmentOperationKind,
} from "./environment.ts";
import {
  CheckpointDescriptorSchema,
  WORKSPACE_ROOT,
} from "./checkpoint.ts";

export const APPLICATION_API_CONTRACT_VERSION = "0.4.0-api001-r1" as const;

// ---------------------------------------------------------------------------
// Workspace/application projection.
// ---------------------------------------------------------------------------

export const WorkspaceExcludedMetadataSchema = z.enum([
  "uid",
  "gid",
  "acl",
  "xattr",
  "timestamps",
  "hard_link_identity",
  "outside_root",
  "rootfs",
  "memory",
  "process",
  "foreign_mounts",
]);
export type WorkspaceExcludedMetadata = z.infer<typeof WorkspaceExcludedMetadataSchema>;

const FIXED_APPLICATION_WORKSPACE_EXCLUSIONS: readonly WorkspaceExcludedMetadata[] = [
  "uid",
  "gid",
  "acl",
  "xattr",
  "timestamps",
  "hard_link_identity",
  "outside_root",
  "rootfs",
  "memory",
  "process",
  "foreign_mounts",
];

const FixedApplicationWorkspaceExclusionsSchema = z
  .array(WorkspaceExcludedMetadataSchema)
  .superRefine((values, ctx) => {
    const exact =
      values.length === FIXED_APPLICATION_WORKSPACE_EXCLUSIONS.length &&
      values.every((value, index) => value === FIXED_APPLICATION_WORKSPACE_EXCLUSIONS[index]);
    if (!exact) {
      ctx.addIssue({
        code: "custom",
        message: "workspace exclusions must equal the fixed API001 /workspace exclusion projection",
      });
    }
  });

export const ApplicationWorkspaceSummarySchema = z
  .object({
    root: z.literal(WORKSPACE_ROOT),
    excluded_metadata: FixedApplicationWorkspaceExclusionsSchema,
  })
  .strict();
export type ApplicationWorkspaceSummary = z.infer<typeof ApplicationWorkspaceSummarySchema>;

/** Durable private references are opaque identities, never transient signed URLs. */
export const DurablePrivateReferenceSchema = z
  .string()
  .min(1)
  .refine((value) => !/^https?:\/\//i.test(value), {
    message: "durable private reference must not be a URL",
  })
  .refine((value) => !/[?&](?:x-amz-[^=&]+|signature|sig|token|credential)=/i.test(value), {
    message: "durable private reference must not contain signed-access credentials",
  });
export type DurablePrivateReference = z.infer<typeof DurablePrivateReferenceSchema>;

export const ApplicationPrivateEvidenceSchema = z
  .object({
    log_refs: z.array(DurablePrivateReferenceSchema).default([]),
    evidence_ref: DurablePrivateReferenceSchema.nullish(),
  })
  .strict();
export type ApplicationPrivateEvidence = z.infer<typeof ApplicationPrivateEvidenceSchema>;

// ---------------------------------------------------------------------------
// Authenticated Principal + role/action/object-scope authorization.
// ---------------------------------------------------------------------------

export const ApplicationRoleSchema = z.enum(["viewer", "operator", "admin"]);
export type ApplicationRole = z.infer<typeof ApplicationRoleSchema>;

export const ApplicationPrincipalSubjectSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("user"),
      subject_id: z.string().min(1),
      username: z.string().min(1).nullish(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("machine"),
      subject_id: z.string().min(1),
      credential_name: z.string().min(1).nullish(),
    })
    .strict(),
]);
export type ApplicationPrincipalSubject = z.infer<typeof ApplicationPrincipalSubjectSchema>;

export const ApplicationPrincipalSchema = z
  .object({
    subject: ApplicationPrincipalSubjectSchema,
    role: ApplicationRoleSchema,
    /** Verified tenant supplied by the authenticated adapter, never raw request input. */
    tenant: z.string().min(1),
  })
  .strict();
export type ApplicationPrincipal = z.infer<typeof ApplicationPrincipalSchema>;

export const ApplicationActionSchema = z.enum([
  "build:read",
  "build:create",
  "build:context-upload",
  "runtime-revision:read",
  "runtime-evidence:read",
  "environment:list",
  "environment:read",
  "environment:create",
  "environment:execute",
  "environment:save",
  "environment:release",
  "environment:resume",
  "environment:delete",
  "execution:read",
  "log:read",
  "checkpoint:read",
  "transient-evidence:read",
]);
export type ApplicationAction = z.infer<typeof ApplicationActionSchema>;

const MUTATING_ACTIONS: ReadonlySet<ApplicationAction> = new Set<ApplicationAction>([
  "build:create",
  "build:context-upload",
  "environment:create",
  "environment:execute",
  "environment:save",
  "environment:release",
  "environment:resume",
  "environment:delete",
]);

export function isApplicationMutation(action: ApplicationAction): boolean {
  return MUTATING_ACTIONS.has(action);
}

export const AdminCrossTenantSelectionSchema = z
  .object({
    requested: z.literal(true),
    audit_reason: z.string().trim().min(1),
  })
  .strict();
export type AdminCrossTenantSelection = z.infer<typeof AdminCrossTenantSelectionSchema>;

export const ApplicationObjectScopeSchema = z
  .object({
    tenant: z.string().min(1),
    object_id: IdSchema.nullish(),
    /** Object-visibility authority is supplied by the owning domain/store. */
    visible_to_principal: z.boolean(),
    private_fact: z.boolean().default(false),
    admin_cross_tenant: AdminCrossTenantSelectionSchema.nullish(),
  })
  .strict();
export type ApplicationObjectScope = z.infer<typeof ApplicationObjectScopeSchema>;

export type ApplicationAuthorizationDecision =
  | { allowed: true; tenant: string; audit_required: boolean }
  | { allowed: false; outcome: "forbidden" | "not_visible"; reason: string };

export function authorizeApplicationAction(
  principal: ApplicationPrincipal,
  action: ApplicationAction,
  scope: ApplicationObjectScope,
): ApplicationAuthorizationDecision {
  if (!scope.visible_to_principal) {
    return { allowed: false, outcome: "not_visible", reason: "resource not visible" };
  }

  if (principal.role === "viewer" && isApplicationMutation(action)) {
    return { allowed: false, outcome: "forbidden", reason: "viewer is read-only" };
  }

  if (scope.tenant === principal.tenant) {
    return { allowed: true, tenant: principal.tenant, audit_required: false };
  }

  if (principal.role !== "admin") {
    return { allowed: false, outcome: "not_visible", reason: "resource not visible" };
  }

  const selection = scope.admin_cross_tenant;
  if (selection == null || selection.requested !== true || selection.audit_reason.trim() === "") {
    return {
      allowed: false,
      outcome: "forbidden",
      reason: "admin cross-tenant access requires an explicit audited selection",
    };
  }

  return { allowed: true, tenant: scope.tenant, audit_required: true };
}

export type ApplicationTenantDecision =
  | { allowed: true; tenant: string; audit_required: boolean }
  | { allowed: false; outcome: "forbidden"; reason: string };

export function deriveApplicationTenant(
  principal: ApplicationPrincipal,
  requestedTenant?: string,
  adminAuditReason?: string,
): ApplicationTenantDecision {
  if (requestedTenant == null || requestedTenant === principal.tenant) {
    return { allowed: true, tenant: principal.tenant, audit_required: false };
  }
  if (principal.role !== "admin") {
    return {
      allowed: false,
      outcome: "forbidden",
      reason: "non-admin tenant is fixed by the verified principal",
    };
  }
  if (adminAuditReason == null || adminAuditReason.trim() === "") {
    return {
      allowed: false,
      outcome: "forbidden",
      reason: "admin cross-tenant selection requires an audit reason",
    };
  }
  return { allowed: true, tenant: requestedTenant, audit_required: true };
}

// ---------------------------------------------------------------------------
// Internal admin -> control-plane assertion contract + verifier port.
// No signer, key management, header parser or cryptographic implementation.
// ---------------------------------------------------------------------------

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, "must be lowercase sha256 hex");

/**
 * Bounded maximum assertion validity window, in seconds (T02, #605 — F-B03).
 * The Admin signer's default TTL equals this bound; any payload whose
 * issued→expires distance exceeds it is invalid at the schema, so a caller
 * cannot mint a long-lived assertion (and thereby extend verifier nonce
 * retention) by choosing a far-future expiry. Admission additionally rejects
 * future-issued assertions via `isApplicationAssertionFresh`.
 */
export const APPLICATION_ASSERTION_MAX_WINDOW_SECONDS = 120;

export const ApplicationAssertionPayloadSchema = z
  .object({
    method: z.string().trim().min(1),
    path: z
      .string()
      .min(1)
      .refine((value) => value.startsWith("/"), { message: "path must be absolute" }),
    body_sha256: Sha256HexSchema,
    tenant: z.string().min(1),
    role: ApplicationRoleSchema,
    issued_at: TimestampSchema,
    expires_at: TimestampSchema,
    nonce: z.string().min(1),
    operation_key: z.string().min(1),
    /**
     * T02 (#605): sha256 of the canonical query representation, present iff
     * the request carries a query. The digest is authenticated by the same
     * assertion (own signing domain, see the codec) — no unsigned query side
     * channel exists. Absent ⇒ the historical no-query payload bytes.
     */
    query_sha256: Sha256HexSchema.optional(),
  })
  .strict()
  .superRefine((payload, ctx) => {
    if (Date.parse(payload.expires_at) <= Date.parse(payload.issued_at)) {
      ctx.addIssue({
        code: "custom",
        path: ["expires_at"],
        message: "assertion expiry must be after issuance",
      });
      return;
    }
    const windowMs = Date.parse(payload.expires_at) - Date.parse(payload.issued_at);
    if (Number.isFinite(windowMs) && windowMs > APPLICATION_ASSERTION_MAX_WINDOW_SECONDS * 1000) {
      ctx.addIssue({
        code: "custom",
        path: ["expires_at"],
        message: `assertion window exceeds the bounded maximum of ${APPLICATION_ASSERTION_MAX_WINDOW_SECONDS} seconds`,
      });
    }
  });
export type ApplicationAssertionPayload = z.infer<typeof ApplicationAssertionPayloadSchema>;

export const AdminControlPlaneAssertionSchema = z
  .object({
    key_id: z.string().min(1),
    payload: ApplicationAssertionPayloadSchema,
    proof: z.string().min(1),
  })
  .strict();
export type AdminControlPlaneAssertion = z.infer<typeof AdminControlPlaneAssertionSchema>;

export const ApplicationAssertionExpectedBindingSchema = z
  .object({
    method: z.string().trim().min(1),
    path: z
      .string()
      .min(1)
      .refine((value) => value.startsWith("/"), { message: "path must be absolute" }),
    body_sha256: Sha256HexSchema,
    tenant: z.string().min(1),
    role: ApplicationRoleSchema,
    operation_key: z.string().min(1),
    /** Expected canonical-query digest; present iff the request carries a query. */
    query_sha256: Sha256HexSchema.optional(),
  })
  .strict();
export type ApplicationAssertionExpectedBinding = z.infer<
  typeof ApplicationAssertionExpectedBindingSchema
>;

export type ApplicationAssertionVerification =
  | { verified: true; nonce_accepted: true }
  | { verified: false; reason: string };

export interface ApplicationAssertionVerifier {
  verify(assertion: AdminControlPlaneAssertion): Promise<ApplicationAssertionVerification>;
}

export function assertionMatchesApplicationBinding(
  payload: ApplicationAssertionPayload,
  expected: ApplicationAssertionExpectedBinding,
): boolean {
  // T02 (#605): the query digest is part of the authenticated binding — an
  // unsigned side channel does not exist. Absence on both sides (undefined,
  // never null) is the historical no-query shape.
  const payloadQuery = payload.query_sha256 ?? undefined;
  const expectedQuery = expected.query_sha256 ?? undefined;
  return (
    payload.method === expected.method &&
    payload.path === expected.path &&
    payload.body_sha256 === expected.body_sha256 &&
    payload.tenant === expected.tenant &&
    payload.role === expected.role &&
    payload.operation_key === expected.operation_key &&
    payloadQuery === expectedQuery
  );
}

export function isApplicationAssertionFresh(
  payload: Pick<ApplicationAssertionPayload, "issued_at" | "expires_at">,
  now: string,
): boolean {
  const nowMs = Date.parse(now);
  const issuedMs = Date.parse(payload.issued_at);
  const expiresMs = Date.parse(payload.expires_at);
  return (
    Number.isFinite(nowMs) &&
    Number.isFinite(issuedMs) &&
    Number.isFinite(expiresMs) &&
    issuedMs <= nowMs &&
    nowMs < expiresMs
  );
}

export type ApplicationAssertionAdmission =
  | { admitted: true; payload: ApplicationAssertionPayload }
  | {
      admitted: false;
      outcome: "unauthenticated" | "forbidden" | "unavailable";
      reason: string;
    };

export async function admitAdminControlPlaneAssertion(
  verifier: ApplicationAssertionVerifier | undefined,
  assertion: AdminControlPlaneAssertion,
  expected: ApplicationAssertionExpectedBinding,
  now: string,
): Promise<ApplicationAssertionAdmission> {
  if (verifier == null) {
    return {
      admitted: false,
      outcome: "unavailable",
      reason: "assertion verifier is not configured",
    };
  }

  if (!assertionMatchesApplicationBinding(assertion.payload, expected)) {
    return {
      admitted: false,
      outcome: "forbidden",
      reason: "assertion request binding mismatch",
    };
  }

  if (!isApplicationAssertionFresh(assertion.payload, now)) {
    return {
      admitted: false,
      outcome: "unauthenticated",
      reason: "assertion is outside its validity window",
    };
  }

  const verified = await verifier.verify(assertion);
  if (!verified.verified || verified.nonce_accepted !== true) {
    return {
      admitted: false,
      outcome: "unauthenticated",
      reason: "assertion verification failed",
    };
  }

  return { admitted: true, payload: assertion.payload };
}

// ---------------------------------------------------------------------------
// Safe public error/outcome vocabulary.
// ---------------------------------------------------------------------------

export const ApplicationErrorCodeSchema = z.enum([
  "invalid",
  "unauthenticated",
  "forbidden",
  "not_visible",
  "conflict",
  "unsupported",
  "unavailable",
  "ambiguous",
  "operation_failure",
]);
export type ApplicationErrorCode = z.infer<typeof ApplicationErrorCodeSchema>;

const PUBLIC_SENSITIVE_PATTERN =
  /https?:\/\/|\b(?:bearer|basic)\s+|\b(?:authorization|credential|password|passwd|secret|session|token|signature|sig|x-amz-credential|x-amz-signature|x-amz-security-token)\s*[:=]|\b(?:AKID|LTAI)[A-Za-z0-9]{8,}/i;

export function isSafeApplicationPublicText(text: string): boolean {
  return !PUBLIC_SENSITIVE_PATTERN.test(text);
}

function sanitizeApplicationPublicText(text: string): string {
  let safe = sanitizeErrorText(text, 240);
  safe = safe.replace(/https?:\/\/\S+/gi, "[redacted-url]");
  safe = safe.replace(
    /\b(?:authorization|credential|password|passwd|secret|session|token|signature|sig|x-amz-credential|x-amz-signature|x-amz-security-token)\s*[:=]\s*\S+/gi,
    "[redacted-credential]",
  );
  return safe;
}

export const SafeApplicationPublicTextSchema = z
  .string()
  .min(1)
  .max(240)
  .refine(isSafeApplicationPublicText, {
    message: "public application text must not contain credentials or URLs",
  });

const ForbiddenApplicationErrorSchema = z
  .object({
    code: z.literal("forbidden"),
    message: SafeApplicationPublicTextSchema,
    /** Identity-hiding denials can never encode a foreign operation identity. */
    operation_id: z.null().default(null),
    retryable: z.boolean().default(false),
  })
  .strict();

/**
 * Foreign-existence denial is structurally generic: the exported not_visible branch pins the
 * message literal and rejects object identity, so caller text cannot disclose foreign facts.
 */
const NotVisibleApplicationErrorSchema = z
  .object({
    code: z.literal("not_visible"),
    message: z.literal("resource not visible"),
    operation_id: z.null().default(null),
    retryable: z.boolean().default(false),
  })
  .strict();

const OperationScopedApplicationErrorSchema = z
  .object({
    code: z.enum([
      "invalid",
      "unauthenticated",
      "conflict",
      "unsupported",
      "unavailable",
      "ambiguous",
      "operation_failure",
    ]),
    message: SafeApplicationPublicTextSchema,
    operation_id: IdSchema.nullish(),
    retryable: z.boolean().default(false),
  })
  .strict();

export const ApplicationErrorSchema = z.union([
  ForbiddenApplicationErrorSchema,
  NotVisibleApplicationErrorSchema,
  OperationScopedApplicationErrorSchema,
]);
export type ApplicationError = z.infer<typeof ApplicationErrorSchema>;

export function safeApplicationError(
  code: ApplicationErrorCode,
  message: string,
  options: { operation_id?: string | null; retryable?: boolean } = {},
): ApplicationError {
  if (code === "not_visible") {
    // The fixed foreign-denial shape discards caller text and identity options.
    return {
      code: "not_visible",
      message: "resource not visible",
      operation_id: null,
      retryable: options.retryable ?? false,
    };
  }
  return ApplicationErrorSchema.parse({
    code,
    message: sanitizeApplicationPublicText(message) || "operation failed",
    operation_id: options.operation_id ?? null,
    retryable: options.retryable ?? false,
  });
}

export function notVisibleApplicationError(): ApplicationError {
  return safeApplicationError("not_visible", "resource not visible");
}

export const ApplicationOperationStateSchema = z.enum([
  "accepted",
  "running",
  "succeeded",
  "failed",
  "ambiguous",
]);
export type ApplicationOperationState = z.infer<typeof ApplicationOperationStateSchema>;

export const ApplicationOperationOutcomeSchema = z
  .object({
    operation_id: IdSchema,
    state: ApplicationOperationStateSchema,
    terminal: z.boolean(),
    error: ApplicationErrorSchema.nullish(),
  })
  .strict()
  .superRefine((outcome, ctx) => {
    const terminal = outcome.state === "succeeded" || outcome.state === "failed";
    if (outcome.terminal !== terminal) {
      ctx.addIssue({
        code: "custom",
        path: ["terminal"],
        message: "terminal is true only for authoritative succeeded/failed outcomes",
      });
    }
    if (outcome.state === "succeeded" && outcome.error != null) {
      ctx.addIssue({
        code: "custom",
        path: ["error"],
        message: "successful operation must not carry an error",
      });
    }
    if ((outcome.state === "failed" || outcome.state === "ambiguous") && outcome.error == null) {
      ctx.addIssue({
        code: "custom",
        path: ["error"],
        message: "failed/ambiguous operation requires a safe error",
      });
    }
  });
export type ApplicationOperationOutcome = z.infer<typeof ApplicationOperationOutcomeSchema>;

export function applicationOutcomeFromOperation(
  operation: Pick<EnvironmentOperation, "op_id" | "phase" | "error">,
): ApplicationOperationOutcome {
  if (operation.phase === "ADMITTED") {
    return { operation_id: operation.op_id, state: "accepted", terminal: false, error: null };
  }
  if (operation.phase === "RUNNING") {
    return { operation_id: operation.op_id, state: "running", terminal: false, error: null };
  }
  if (operation.phase === "COMPLETED") {
    return { operation_id: operation.op_id, state: "succeeded", terminal: true, error: null };
  }
  return {
    operation_id: operation.op_id,
    state: "failed",
    terminal: true,
    error: safeApplicationError(
      "operation_failure",
      operation.error ?? "operation failed",
      { operation_id: operation.op_id },
    ),
  };
}

export function ambiguousApplicationOutcome(
  operationId: string,
  message = "operation outcome is ambiguous",
): ApplicationOperationOutcome {
  return ApplicationOperationOutcomeSchema.parse({
    operation_id: operationId,
    state: "ambiguous",
    terminal: false,
    error: safeApplicationError("ambiguous", message, { operation_id: operationId }),
  });
}

// ---------------------------------------------------------------------------
// Versioned DTO families. Domain records are embedded/reused, never redefined.
// ---------------------------------------------------------------------------

const ApiVersionField = z.literal(APPLICATION_API_CONTRACT_VERSION);

export const ApplicationBuildCreateRequestSchema = z
  .object({
    api_version: ApiVersionField,
    idempotency_key: z.string().min(1),
    build: BuildRequestSchema,
  })
  .strict();
export type ApplicationBuildCreateRequest = z.infer<typeof ApplicationBuildCreateRequestSchema>;

export const ApplicationBuildStatusResponseSchema = z
  .object({
    api_version: ApiVersionField,
    operation: BuildOperationSchema,
    runtime_revision: RuntimeRevisionRecordSchema.nullish(),
    private_evidence: ApplicationPrivateEvidenceSchema.nullish(),
  })
  .strict();
export type ApplicationBuildStatusResponse = z.infer<typeof ApplicationBuildStatusResponseSchema>;

export const ApplicationRuntimeRevisionDetailResponseSchema = z
  .object({
    api_version: ApiVersionField,
    runtime_revision: RuntimeRevisionRecordSchema,
    private_evidence: ApplicationPrivateEvidenceSchema.nullish(),
  })
  .strict();
export type ApplicationRuntimeRevisionDetailResponse = z.infer<
  typeof ApplicationRuntimeRevisionDetailResponseSchema
>;

export const ApplicationCheckpointStatusSchema = z.enum([
  "current",
  "absent",
  "missing",
  "corrupt",
  "wrong_environment",
  "wrong_runtime",
  "unavailable",
]);
export type ApplicationCheckpointStatus = z.infer<typeof ApplicationCheckpointStatusSchema>;

export const ApplicationCheckpointSummarySchema = z
  .object({
    status: ApplicationCheckpointStatusSchema,
    current_checkpoint: CheckpointDescriptorSchema.nullish(),
  })
  .strict()
  .superRefine((summary, ctx) => {
    if (summary.status === "current" && summary.current_checkpoint == null) {
      ctx.addIssue({
        code: "custom",
        path: ["current_checkpoint"],
        message: "current checkpoint status requires a descriptor",
      });
    }
    if (summary.status !== "current" && summary.current_checkpoint != null) {
      ctx.addIssue({
        code: "custom",
        path: ["current_checkpoint"],
        message: "non-current checkpoint status must not carry a current descriptor",
      });
    }
  });
export type ApplicationCheckpointSummary = z.infer<typeof ApplicationCheckpointSummarySchema>;

export function checkpointStatusPermitsResume(status: ApplicationCheckpointStatus): boolean {
  return status === "current";
}

export const ApplicationAllocationFactSchema = z
  .object({
    allocated: z.boolean(),
    allocation: AllocationRefSchema.nullish(),
  })
  .strict()
  .superRefine((fact, ctx) => {
    if (fact.allocated !== (fact.allocation != null)) {
      ctx.addIssue({
        code: "custom",
        path: ["allocation"],
        message: "allocated must exactly match presence of allocation identity",
      });
    }
  });
export type ApplicationAllocationFact = z.infer<typeof ApplicationAllocationFactSchema>;

// ---------------------------------------------------------------------------
// Allocation ambiguous-release observation — S0 additive amendment (#217
// Finding B; dispatch v0.4-API002-OUT1, adjudication on #217 comment
// 6009477833, the same additive-amendment route as the #212 upload family).
//
// During the release-ambiguous window — post CHECKPOINT_COMMITTED(C2), exact
// ownership release uncertain — ENV001 F06 keeps the Environment non-terminal
// RELEASING and the allocation fact above must keep reporting
// `allocated: true` (an unconfirmed release is never optimistically freed).
// The Environment-level RELEASING state was already projectable, but the
// ALLOCATION row could not express "release in progress / uncertain". This
// observation is ADDITIVE (`.nullish()` on the strict view: zero deletions,
// every previously valid view stays valid) and is present ONLY in the
// ambiguous window: state RELEASING with the live RELEASE operation holding
// the committed release-internal checkpoint fact. Every non-ambiguous state
// carries nothing (pinned by the view superRefine and the adversarial tests).
// ---------------------------------------------------------------------------

export const ApplicationAllocationReleaseAmbiguitySchema = z
  .object({
    /** The durable RELEASE operation whose exact ownership-release effect is unconfirmed. */
    release_operation_id: IdSchema,
    /** The release-internal committed checkpoint (C2) that precedes the uncertain release. */
    checkpoint_id: IdSchema,
    checkpoint_revision: z.number().int().min(1),
  })
  .strict();
export type ApplicationAllocationReleaseAmbiguity = z.infer<
  typeof ApplicationAllocationReleaseAmbiguitySchema
>;

export const ApplicationEnvironmentViewSchema = z
  .object({
    environment: EnvironmentSchema,
    owner: RuntimeOwnerSchema.nullish(),
    allocation: ApplicationAllocationFactSchema,
    checkpoint: ApplicationCheckpointSummarySchema,
    /** Logical delete may finish before backing-artifact purge. */
    purge_pending: z.boolean(),
    workspace: ApplicationWorkspaceSummarySchema,
    /**
     * #217 Finding B (S0 additive): the allocation's ambiguous-release
     * observation. Present only while the environment is in the
     * release-ambiguous window; the allocation fact keeps reporting
     * `allocated: true` there because the release is unconfirmed.
     */
    allocation_release_ambiguous: ApplicationAllocationReleaseAmbiguitySchema.nullish(),
  })
  .strict()
  .superRefine((view, ctx) => {
    const liveOwner = view.owner != null && view.owner.ended_at == null;
    if (view.allocation.allocated !== liveOwner) {
      ctx.addIssue({
        code: "custom",
        path: ["allocation"],
        message: "allocation fact must match the live owner",
      });
    }
    const releaseAmbiguity = view.allocation_release_ambiguous ?? null;
    if (releaseAmbiguity != null) {
      if (view.environment.state !== "RELEASING") {
        ctx.addIssue({
          code: "custom",
          path: ["allocation_release_ambiguous"],
          message:
            "allocation release ambiguity is projectable only while the environment is in the non-terminal RELEASING window",
        });
      }
      if (!view.allocation.allocated) {
        ctx.addIssue({
          code: "custom",
          path: ["allocation_release_ambiguous"],
          message: "allocation release ambiguity requires the unconfirmed live allocation fact",
        });
      }
      if (view.environment.active_operation_id !== releaseAmbiguity.release_operation_id) {
        ctx.addIssue({
          code: "custom",
          path: ["allocation_release_ambiguous"],
          message: "allocation release ambiguity must reference the environment's active RELEASE operation",
        });
      }
    }
    if (view.owner != null && view.owner.env_id !== view.environment.env_id) {
      ctx.addIssue({
        code: "custom",
        path: ["owner"],
        message: "owner must belong to the environment",
      });
    }
    if (view.environment.current_owner_id == null && view.owner != null) {
      ctx.addIssue({
        code: "custom",
        path: ["owner"],
        message: "environment without a current owner must not project an owner",
      });
    }
    if (
      view.environment.current_owner_id != null &&
      (view.owner == null ||
        view.owner.owner_id !== view.environment.current_owner_id ||
        view.owner.ended_at != null)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["owner"],
        message: "projected owner must be the current live Environment owner",
      });
    }
    const currentCheckpoint = view.checkpoint.current_checkpoint;
    if (currentCheckpoint != null) {
      if (
        currentCheckpoint.env_id !== view.environment.env_id ||
        currentCheckpoint.tenant !== view.environment.tenant ||
        currentCheckpoint.runtime.revision_id !== view.environment.revision_id ||
        currentCheckpoint.checkpoint_id !== view.environment.current_checkpoint_id
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["checkpoint"],
          message: "current checkpoint must match Environment tenant, identity and runtime revision",
        });
      }
    }
  });
export type ApplicationEnvironmentView = z.infer<typeof ApplicationEnvironmentViewSchema>;

export const ApplicationEnvironmentListResponseSchema = z
  .object({
    api_version: ApiVersionField,
    environments: z.array(ApplicationEnvironmentViewSchema),
  })
  .strict();
export type ApplicationEnvironmentListResponse = z.infer<typeof ApplicationEnvironmentListResponseSchema>;

export const ApplicationEnvironmentDetailResponseSchema = z
  .object({
    api_version: ApiVersionField,
    environment: ApplicationEnvironmentViewSchema,
  })
  .strict();
export type ApplicationEnvironmentDetailResponse = z.infer<
  typeof ApplicationEnvironmentDetailResponseSchema
>;

export const ApplicationEnvironmentCreateRequestSchema = z
  .object({
    api_version: ApiVersionField,
    idempotency_key: z.string().min(1),
    revision_id: IdSchema,
    workspace: ApplicationWorkspaceSummarySchema,
    compute: ComputeRequirementSchema,
    network: NetworkSpecSchema.prefault({}),
  })
  .strict();
export type ApplicationEnvironmentCreateRequest = z.infer<
  typeof ApplicationEnvironmentCreateRequestSchema
>;

export const ApplicationExecuteRequestSchema = z
  .object({
    api_version: ApiVersionField,
    env_id: IdSchema,
    idempotency_key: z.string().min(1),
    expected_generation: z.number().int().positive(),
    expected_state_version: z.number().int().nonnegative(),
    spec: ExecutionSpecSchema,
  })
  .strict();
export type ApplicationExecuteRequest = z.infer<typeof ApplicationExecuteRequestSchema>;

export const ApplicationAcceptedOperationSchema = z
  .object({
    api_version: ApiVersionField,
    operation: EnvironmentOperationSchema,
    outcome: ApplicationOperationOutcomeSchema,
  })
  .strict()
  .superRefine((response, ctx) => {
    if (response.operation.op_id !== response.outcome.operation_id) {
      ctx.addIssue({
        code: "custom",
        path: ["outcome", "operation_id"],
        message: "accepted response must reference the same durable operation",
      });
    }
    if (response.outcome.terminal) {
      ctx.addIssue({
        code: "custom",
        path: ["outcome", "terminal"],
        message: "POST acceptance cannot claim lifecycle completion",
      });
    }
    if (response.operation.phase === "COMPLETED" || response.operation.phase === "FAILED") {
      ctx.addIssue({
        code: "custom",
        path: ["operation", "phase"],
        message: "POST acceptance requires a nonterminal authoritative operation phase",
      });
    }
    const authoritative = applicationOutcomeFromOperation(response.operation);
    if (
      authoritative.state !== response.outcome.state ||
      authoritative.terminal !== response.outcome.terminal
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["outcome"],
        message: "accepted outcome must preserve the authoritative operation phase",
      });
    }
  });
export type ApplicationAcceptedOperation = z.infer<typeof ApplicationAcceptedOperationSchema>;

export const ApplicationExecutionHistoryResponseSchema = z
  .object({
    api_version: ApiVersionField,
    env_id: IdSchema,
    executions: z.array(EnvironmentExecutionSchema),
  })
  .strict();
export type ApplicationExecutionHistoryResponse = z.infer<
  typeof ApplicationExecutionHistoryResponseSchema
>;

export const ApplicationExecutionLogEntrySchema = z
  .object({
    at: TimestampSchema,
    stream: z.enum(["stdout", "stderr"]),
    text: z.string(),
  })
  .strict();

export const ApplicationExecutionLogResponseSchema = z
  .object({
    api_version: ApiVersionField,
    env_id: IdSchema,
    execution_id: IdSchema,
    entries: z.array(ApplicationExecutionLogEntrySchema),
  })
  .strict();
export type ApplicationExecutionLogResponse = z.infer<typeof ApplicationExecutionLogResponseSchema>;

function executionStatusMatchesApplicationOutcome(
  status: EnvironmentExecution["status"],
  outcome: ApplicationOperationOutcome,
): boolean {
  switch (status) {
    case "ACCEPTED":
      return outcome.state === "accepted" && !outcome.terminal;
    case "STARTED":
      return outcome.state === "running" && !outcome.terminal;
    case "TERMINAL":
      return (outcome.state === "succeeded" || outcome.state === "failed") && outcome.terminal;
    case "AMBIGUOUS":
      return outcome.state === "ambiguous" && !outcome.terminal;
  }
}

export const ApplicationExecutionResultResponseSchema = z
  .object({
    api_version: ApiVersionField,
    execution: EnvironmentExecutionSchema,
    outcome: ApplicationOperationOutcomeSchema,
  })
  .strict()
  .superRefine((response, ctx) => {
    if (response.execution.op_id !== response.outcome.operation_id) {
      ctx.addIssue({
        code: "custom",
        path: ["outcome", "operation_id"],
        message: "execution result outcome must reference the execution operation",
      });
    }
    if (!executionStatusMatchesApplicationOutcome(response.execution.status, response.outcome)) {
      ctx.addIssue({
        code: "custom",
        path: ["outcome"],
        message: "execution result outcome must preserve authoritative execution status",
      });
    }
  });
export type ApplicationExecutionResultResponse = z.infer<
  typeof ApplicationExecutionResultResponseSchema
>;

export const ApplicationSaveRequestSchema = z
  .object({
    api_version: ApiVersionField,
    action: z.literal("save"),
    env_id: IdSchema,
    idempotency_key: z.string().min(1),
    expected_generation: z.number().int().positive(),
    expected_state_version: z.number().int().nonnegative(),
  })
  .strict();

export const ApplicationSaveThenReleaseRequestSchema = z
  .object({
    api_version: ApiVersionField,
    action: z.literal("save_then_release"),
    env_id: IdSchema,
    idempotency_key: z.string().min(1),
    expected_generation: z.number().int().positive(),
    expected_state_version: z.number().int().nonnegative(),
  })
  .strict();

export const ApplicationResumeCurrentRequestSchema = z
  .object({
    api_version: ApiVersionField,
    action: z.literal("resume_current"),
    env_id: IdSchema,
    idempotency_key: z.string().min(1),
    expected_generation: z.number().int().positive(),
    expected_state_version: z.number().int().nonnegative(),
  })
  .strict();

export const ApplicationDeleteRequestSchema = z
  .object({
    api_version: ApiVersionField,
    action: z.literal("delete"),
    env_id: IdSchema,
    idempotency_key: z.string().min(1),
    expected_generation: z.number().int().positive(),
    expected_state_version: z.number().int().nonnegative(),
  })
  .strict();

export const ApplicationLifecycleMutationRequestSchema = z.discriminatedUnion("action", [
  ApplicationSaveRequestSchema,
  ApplicationSaveThenReleaseRequestSchema,
  ApplicationResumeCurrentRequestSchema,
  ApplicationDeleteRequestSchema,
]);
export type ApplicationLifecycleMutationRequest = z.infer<
  typeof ApplicationLifecycleMutationRequestSchema
>;

function operationEnvironmentProjectionIsTruthful(
  operation: Pick<EnvironmentOperation, "kind" | "phase">,
  outcome: ApplicationOperationOutcome,
  environmentState: Environment["state"],
): boolean {
  switch (operation.kind) {
    case "CREATE":
      return outcome.state === "succeeded"
        ? operation.phase === "COMPLETED" && environmentState === "READY"
        : environmentState === "CREATING";
    case "EXECUTE":
      return environmentState === "READY";
    case "SAVE":
      if (outcome.state === "succeeded" || outcome.state === "failed") {
        return environmentState === "READY";
      }
      return environmentState === "READY" || environmentState === "SAVING";
    case "RELEASE":
      if (outcome.state === "succeeded") {
        return operation.phase === "COMPLETED" && environmentState === "RELEASED";
      }
      if (outcome.state === "ambiguous") {
        return environmentState === "RELEASING";
      }
      if (outcome.state === "failed") {
        return environmentState === "READY" || environmentState === "RELEASING";
      }
      return (
        environmentState === "READY" ||
        environmentState === "SAVING" ||
        environmentState === "RELEASING"
      );
    case "RESUME":
      if (outcome.state === "succeeded") {
        return operation.phase === "COMPLETED" && environmentState === "READY";
      }
      return environmentState === "RELEASED" || environmentState === "RESUMING";
    case "DELETE":
      if (outcome.state === "succeeded") {
        return operation.phase === "COMPLETED" && environmentState === "DELETED";
      }
      return (
        environmentState === "READY" ||
        environmentState === "RELEASED" ||
        environmentState === "DELETING"
      );
  }
}

export const ApplicationOperationPollResponseSchema = z
  .object({
    api_version: ApiVersionField,
    operation: EnvironmentOperationSchema,
    outcome: ApplicationOperationOutcomeSchema,
    environment_state: EnvironmentSchema.shape.state,
  })
  .strict()
  .superRefine((response, ctx) => {
    if (response.operation.op_id !== response.outcome.operation_id) {
      ctx.addIssue({
        code: "custom",
        path: ["outcome", "operation_id"],
        message: "poll outcome must reference the durable operation",
      });
    }
    const authoritative = applicationOutcomeFromOperation(response.operation);
    if (
      response.outcome.state !== "ambiguous" &&
      (authoritative.state !== response.outcome.state ||
        authoritative.terminal !== response.outcome.terminal)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["outcome"],
        message: "poll outcome must preserve authoritative operation phase unless explicitly ambiguous",
      });
    }
    if (
      response.outcome.state === "ambiguous" &&
      (response.operation.phase === "COMPLETED" || response.operation.phase === "FAILED")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["outcome"],
        message: "ambiguous outcome is nonterminal and cannot override a terminal operation phase",
      });
    }
    if (
      !operationEnvironmentProjectionIsTruthful(
        response.operation,
        response.outcome,
        response.environment_state,
      )
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["environment_state"],
        message: "environment state must preserve operation kind/phase/outcome lifecycle truth",
      });
    }
  });
export type ApplicationOperationPollResponse = z.infer<
  typeof ApplicationOperationPollResponseSchema
>;

export const ApplicationCheckpointSummaryResponseSchema = z
  .object({
    api_version: ApiVersionField,
    env_id: IdSchema,
    checkpoint: ApplicationCheckpointSummarySchema,
  })
  .strict();
export type ApplicationCheckpointSummaryResponse = z.infer<
  typeof ApplicationCheckpointSummaryResponseSchema
>;

/**
 * Transient artifact access is deliberately a separate response shape. It must
 * never be persisted inside ApplicationError/ApplicationOperationOutcome or a
 * durable private reference.
 */
export const ApplicationTransientEvidenceAccessSchema = z
  .object({
    api_version: ApiVersionField,
    durable_ref: DurablePrivateReferenceSchema,
    signed_url: z.string().url(),
    expires_at: TimestampSchema,
  })
  .strict();
export type ApplicationTransientEvidenceAccess = z.infer<
  typeof ApplicationTransientEvidenceAccessSchema
>;

// ---------------------------------------------------------------------------
// Pure domain-truth helpers reused by UI and machine clients.
// ---------------------------------------------------------------------------

export function admitApplicationEnvironmentOperation(
  environment: Environment | undefined,
  kind: EnvironmentOperationKind,
  execution?: Pick<EnvironmentExecution, "status">,
) {
  return admitEnvironmentOperation(environment, kind, execution);
}

export function resolveApplicationIdempotency(
  existing: EnvironmentOperation | undefined,
  request: { idempotency_key: string; input_hash: string },
) {
  return resolveEnvironmentIdempotency(existing, request);
}

export function environmentIsTombstoned(
  environment: Pick<Environment, "state" | "deleted_at">,
): boolean {
  return environment.state === "DELETED" || environment.deleted_at != null;
}

export function applicationActionAllowedAfterTombstone(
  environment: Pick<Environment, "state" | "deleted_at">,
): boolean {
  return !environmentIsTombstoned(environment);
}

export function saveOutcomePreservesReleaseTruth(
  outcome: ApplicationOperationOutcome,
  environmentState: Environment["state"],
): boolean {
  if (outcome.state === "failed") return environmentState !== "RELEASED";
  return true;
}

// ---------------------------------------------------------------------------
// Context upload family — S0 additive amendment (#212, adjudication 6006947308).
//
// Frozen W2-R1 §API002 lists "builds/context upload" among the route families
// and PRD §4.7 (journey 19) requires authorized context upload; the merged S0
// carried no upload DTO — BuildSource only referenced an already-uploaded
// context. This amendment is ADDITIVE (zero deletions): the two upload DTOs,
// one action vocabulary entry and its mutation-set registration. The upload
// response feeds BuildSource verbatim; callers never choose keys, tenants or
// uploader identities — those derive from the verified principal only.
// ---------------------------------------------------------------------------

/** Upper bound on one uploaded build context, in decoded bytes (64 MiB). */
export const APPLICATION_CONTEXT_UPLOAD_MAX_BYTES = 64 * 1024 * 1024;

/** Padded standard-base64 characters that can carry at most the bound above. */
export const APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS =
  Math.ceil(APPLICATION_CONTEXT_UPLOAD_MAX_BYTES / 3) * 4;

/** The frozen RT001 BuildSource field schemas, reused verbatim (never redefined). */
const BuildSourceFields = BuildRequestSchema.shape.source.shape;

/** Exact decoded byte count of a padded standard-base64 string (no buffering). */
function decodedBase64Length(value: string): number {
  const padding = /={1,2}$/.exec(value)?.[0]?.length ?? 0;
  return (value.length / 4) * 3 - padding;
}

/**
 * Opaque build-context bytes as a single JSON body in the existing transport
 * style: standard padded base64 bounded by APPLICATION_CONTEXT_UPLOAD_MAX_BYTES.
 * There is NO caller-chosen key/tenant/uploader field; `dockerfile_path` is the
 * existing RT001 DockerfilePathSchema (safe relative path) and
 * `source_revision` is the optional immutable revision marker.
 */
export const ApplicationContextUploadRequestSchema = z
  .object({
    api_version: ApiVersionField,
    context_b64: z
      .string()
      .min(4)
      .max(APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/, "context_b64 must be standard padded base64")
      .refine((value) => value.length % 4 === 0, {
        message: "context_b64 length must be a multiple of 4",
      }),
    dockerfile_path: BuildSourceFields.dockerfile_path,
    /** Immutable source revision (e.g. git sha) when revisioned; absent for plain uploads. */
    source_revision: BuildSourceFields.source_revision,
  })
  .strict()
  .superRefine((request, ctx) => {
    const decodedBytes = decodedBase64Length(request.context_b64);
    if (decodedBytes < 1 || decodedBytes > APPLICATION_CONTEXT_UPLOAD_MAX_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: ["context_b64"],
        message: "context bytes exceed the upload bound",
      });
    }
  });
export type ApplicationContextUploadRequest = z.infer<typeof ApplicationContextUploadRequestSchema>;

/**
 * CP-derived upload result. `context_ref` is a tenant-scoped content-addressed
 * object key derived CP-side from the verified principal tenant plus the
 * SHA-256 of the exact submitted bytes (identical bytes + identity ⇒ identical
 * ref, naturally idempotent); `context_hash` is that SHA-256 (lowercase hex);
 * `uploaded_by` is the verified principal subject. Every field feeds
 * BuildSource verbatim.
 */
export const ApplicationContextUploadResponseSchema = z
  .object({
    api_version: ApiVersionField,
    context_ref: BuildSourceFields.context_ref,
    context_hash: Sha256HexSchema,
    uploaded_by: BuildSourceFields.uploaded_by,
    dockerfile_path: BuildSourceFields.dockerfile_path,
  })
  .strict();
export type ApplicationContextUploadResponse = z.infer<typeof ApplicationContextUploadResponseSchema>;

/** Canonical principal-subject reference carried as BuildSource.uploaded_by. */
export function applicationPrincipalSubjectRef(subject: ApplicationPrincipalSubject): string {
  return `${subject.kind}:${subject.subject_id}`;
}

// ---------------------------------------------------------------------------
// Canonical authenticated query (T02, #605 — F-B02/F-B04).
//
// One shared canonical representation of an application request query string,
// consumed by BOTH the Admin signer and the CP verifier. The canonical form is
// the only form that rides the invoke channel and the only form the assertion
// authenticates: parameters are decoded, duplicate keys are rejected as
// ambiguous (first-wins/last-wins server semantics differ — ambiguity fails
// closed), entries are sorted by key and re-serialized with the standard
// form-urlencoded serializer. Canonicalization is idempotent and bounded;
// every violation is a typed fail-closed error.
// ---------------------------------------------------------------------------

/** Maximum canonical/raw query length in characters. */
export const APPLICATION_QUERY_MAX_CHARS = 4096;
/** Maximum number of parameters in one query. */
export const APPLICATION_QUERY_MAX_PARAMS = 64;
/** Maximum decoded length of one parameter key or value. */
export const APPLICATION_QUERY_MAX_PARAM_CHARS = 512;

export class ApplicationQueryError extends Error {
  readonly code: "malformed" | "ambiguous" | "oversized";
  constructor(code: ApplicationQueryError["code"], message: string) {
    super(message);
    this.name = "ApplicationQueryError";
    this.code = code;
  }
}

/**
 * Deterministic canonical form of `raw` (a query string WITHOUT its `?`
 * separator). Throws the typed `ApplicationQueryError` on malformed,
 * ambiguous (duplicate keys) or oversized input; otherwise returns the
 * canonical serialization (idempotent: canonicalizing a canonical string is
 * the identity).
 */
export function canonicalizeApplicationQuery(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new ApplicationQueryError("malformed", "query must be a non-empty string");
  }
  if (raw.length > APPLICATION_QUERY_MAX_CHARS) {
    throw new ApplicationQueryError("oversized", `query exceeds the ${APPLICATION_QUERY_MAX_CHARS} character bound`);
  }
  if (raw.includes("?")) {
    throw new ApplicationQueryError("malformed", "query must not carry the ? separator");
  }
  if (raw.includes("#")) {
    throw new ApplicationQueryError("malformed", "query must not carry a fragment separator");
  }
  const entries: [string, string][] = [];
  const seen = new Set<string>();
  for (const [key, value] of new URLSearchParams(raw)) {
    if (key.length === 0) {
      throw new ApplicationQueryError("malformed", "query parameter keys must not be empty");
    }
    if (key.length > APPLICATION_QUERY_MAX_PARAM_CHARS || value.length > APPLICATION_QUERY_MAX_PARAM_CHARS) {
      throw new ApplicationQueryError(
        "oversized",
        `query parameter exceeds the ${APPLICATION_QUERY_MAX_PARAM_CHARS} character bound`,
      );
    }
    if (seen.has(key)) {
      throw new ApplicationQueryError(
        "ambiguous",
        `duplicate query parameter ${JSON.stringify(key)} is ambiguous`,
      );
    }
    seen.add(key);
    entries.push([key, value]);
  }
  if (entries.length > APPLICATION_QUERY_MAX_PARAMS) {
    throw new ApplicationQueryError("oversized", `query exceeds the ${APPLICATION_QUERY_MAX_PARAMS} parameter bound`);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const canonical = new URLSearchParams(entries).toString();
  if (canonical.length > APPLICATION_QUERY_MAX_CHARS) {
    throw new ApplicationQueryError("oversized", `canonical query exceeds the ${APPLICATION_QUERY_MAX_CHARS} character bound`);
  }
  return canonical;
}

/** True iff `raw` is exactly the canonical fixed point (or a bounded absent value). */
export function applicationQueryIsCanonical(raw: string | null | undefined): boolean {
  if (raw == null) return true;
  if (raw === "") return false;
  try {
    return canonicalizeApplicationQuery(raw) === raw;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Shared Admin→CP invoke envelope (T02, #605 — F-B01).
//
// ONE contracts-owned wire contract consumed by both sides: the Admin
// transport builds/parses exactly this base, and the CP gateway layer adds
// route-specific refinement (per-route body bounds) on top. The optional
// `query` field carries the CANONICAL query representation only — a
// non-canonical, ambiguous or oversized value is invalid at the shared
// schema, before any verification authority runs.
// ---------------------------------------------------------------------------

/** Transport ceiling: the context-upload body plus its JSON wrapper. */
export const APPLICATION_INVOKE_BODY_MAX_CHARS = APPLICATION_CONTEXT_UPLOAD_MAX_B64_CHARS + 8192;

export const ApplicationInvokeEnvelopeBaseSchema = z
  .object({
    assertion: AdminControlPlaneAssertionSchema,
    principal: z
      .object({
        tenant: z.string().min(1),
        role: ApplicationRoleSchema,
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
    /**
     * The canonical query representation, present iff the request carries a
     * query. Its sha256 rides the assertion payload as `query_sha256` and is
     * covered by the query signing domain — the envelope field alone is never
     * an input to any decision.
     */
    query: z
      .string()
      .max(APPLICATION_QUERY_MAX_CHARS)
      .refine((value) => applicationQueryIsCanonical(value), {
        message: "query must be the canonical query representation",
      })
      .nullish(),
  })
  .strict();
export type ApplicationInvokeEnvelopeBase = z.infer<typeof ApplicationInvokeEnvelopeBaseSchema>;

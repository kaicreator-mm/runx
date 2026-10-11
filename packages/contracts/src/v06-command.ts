/**
 * v0.6 C01 — shared command/query protocol contract.
 *
 * Pure schemas and deterministic admission helpers. These are NOT network
 * handlers, signer/verifier implementations, or a tenant authority. The
 * Control Plane T01 effect-ingress guard must call the deployment-domain check
 * even when the inbound assertion was cryptographically verified.
 *
 * Do not add this file to the shared index until X01 (single registry writer).
 */
import { z } from "zod";
import { IdSchema, TimestampSchema, sha256Hex, stableStringify } from "./common.ts";
import { ApplicationRoleSchema } from "./application-api.ts";

export const V06_COMMAND_CONTRACT_VERSION = "0.6.0-c01-r0" as const;

const DomainId = z.string().trim().min(1).max(128);

/** Server-constructed, never parsed as authority from untrusted JSON. */
export const V06EffectiveContextSchema = z.object({
  principal_id: IdSchema,
  role: ApplicationRoleSchema,
  deployment_id: DomainId,
  effective_tenant: DomainId,
  tenant_source: z.literal("deployment"),
  request_id: IdSchema,
  idempotency_key: z.string().trim().min(1).max(256).optional(),
}).strict();
export type V06EffectiveContext = z.infer<typeof V06EffectiveContextSchema>;

/**
 * This helper is a necessary but not sufficient condition for authorization:
 * signed assertions are not deployment-tenant authority; store/resource RBAC,
 * user auth and policy checks still belong to the actual effect boundary.
 */
export type V06DeploymentTenantVerdict =
  | { admitted: true; effective_tenant: string }
  | { admitted: false; code: "DEPLOYMENT_TENANT_DENIED" | "DEPLOYMENT_TENANT_UNAVAILABLE" };

export function admitV06DeploymentTenant(input: {
  configured_deployment_tenant: string | null | undefined;
  authenticated_principal_tenant: string | null | undefined;
  signed_assertion_tenant?: string | null;
  requested_tenant?: string | null;
}): V06DeploymentTenantVerdict {
  const configured = input.configured_deployment_tenant;
  if (configured == null || configured.trim() === "" || configured !== configured.trim()) {
    return { admitted: false, code: "DEPLOYMENT_TENANT_UNAVAILABLE" };
  }
  const principal = input.authenticated_principal_tenant;
  if (principal == null || principal !== configured) {
    return { admitted: false, code: "DEPLOYMENT_TENANT_DENIED" };
  }
  if (input.signed_assertion_tenant != null && input.signed_assertion_tenant !== configured) {
    return { admitted: false, code: "DEPLOYMENT_TENANT_DENIED" };
  }
  if (input.requested_tenant != null && input.requested_tenant !== configured) {
    return { admitted: false, code: "DEPLOYMENT_TENANT_DENIED" };
  }
  return { admitted: true, effective_tenant: configured };
}

export const V06CommandKindSchema = z.enum([
  "build.submit",
  "job.submit",
  "job.cancel",
  "environment.release",
  "service.setDesired",
  "service.stop",
  "exposure.publish",
  "storage.transfer",
]);
export type V06CommandKind = z.infer<typeof V06CommandKindSchema>;

export const V06QueryKindSchema = z.enum([
  "build.status",
  "job.status",
  "job.logs",
  "environment.status",
  "runtime.revision",
  "service.status",
  "exposure.status",
  "storage.operation",
]);
export type V06QueryKind = z.infer<typeof V06QueryKindSchema>;

/**
 * A command DTO never accepts a tenant selector or provider/daemon authority.
 * Dispatchers MUST separately validate `input` using the command-specific
 * existing service schema and the server-built V06EffectiveContext.
 */
export const V06CommandEnvelopeSchema = z.object({
  kind: V06CommandKindSchema,
  request_id: IdSchema,
  idempotency_key: z.string().trim().min(1).max(256),
  expected_revision: DomainId.optional(),
  input: z.unknown().refine((value) => value !== undefined, { message: "command input must be supplied" }),
}).strict();
export type V06CommandEnvelope = z.infer<typeof V06CommandEnvelopeSchema>;

export const V06QueryEnvelopeSchema = z.object({
  kind: V06QueryKindSchema,
  resource_ref: DomainId.optional(),
  cursor: DomainId.optional(),
  limit: z.number().int().positive().max(200).default(50),
}).strict();
export type V06QueryEnvelope = z.infer<typeof V06QueryEnvelopeSchema>;

export const V06OperationPhaseSchema = z.enum([
  "ADMITTED", "RUNNING", "COMPLETED", "FAILED", "AMBIGUOUS",
]);
export const V06OperationErrorCodeSchema = z.enum([
  "INVALID", "DENIED", "NOT_VISIBLE", "UNSUPPORTED", "CONFLICT",
  "UNAVAILABLE", "AMBIGUOUS", "OPERATION_FAILED",
]);
/** Only audited static client-safe templates are allowed in API/MCP outcomes.
 * Raw provider errors, URLs, paths, secrets and shell output remain in protected
 * server-side audit records, never user-facing operation outcomes. */
export const V06SafeErrorMessageSchema = z.enum([
  "invalid request", "request denied", "resource not visible",
  "unsupported operation", "revision conflict", "resource unavailable",
  "provider state unknown", "operation failed", "not ready",
]);
export const V06CommandOutcomeSchema = z.object({
  operation_id: IdSchema,
  phase: V06OperationPhaseSchema,
  observed_at: TimestampSchema,
  resource_ref: DomainId.optional(),
  error: z.object({
    code: V06OperationErrorCodeSchema,
    /** Caller must select a fixed template, never include raw exception text. */
    safe_message: V06SafeErrorMessageSchema,
  }).strict().optional(),
}).strict().superRefine((out, ctx) => {
  if ((out.phase === "FAILED" || out.phase === "AMBIGUOUS") && out.error == null) {
    ctx.addIssue({ code: "custom", path: ["error"], message: "failure/ambiguous outcomes require a typed error" });
  }
  if ((out.phase === "COMPLETED" || out.phase === "ADMITTED" || out.phase === "RUNNING") && out.error != null) {
    ctx.addIssue({ code: "custom", path: ["error"], message: "nonfailure phases cannot carry a failure error" });
  }
});
export type V06CommandOutcome = z.infer<typeof V06CommandOutcomeSchema>;

/** The same immutable input + kind + expected revision maps to one fingerprint. */
export function v06CommandInputFingerprint(
  command: Pick<V06CommandEnvelope, "kind" | "expected_revision" | "input">,
): string {
  return sha256Hex(stableStringify({
    kind: command.kind,
    expected_revision: command.expected_revision ?? null,
    input: command.input,
  }));
}

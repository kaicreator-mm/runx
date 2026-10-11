/**
 * v0.6 C03 — protocol-specific NetworkProfile and immutable effect receipts.
 *
 * A typed adapter declaration is not an installed network enforcer. BuildKit
 * builder, ordinary Job netns and Cell-host NFS traffic are different paths
 * requiring their own actual observed policy receipts.
 */
import { z } from "zod";
import { IdSchema } from "./common.ts";
export const V06_NETWORK_CONTRACT_VERSION = "0.6.0-c03-r0" as const;
const Ref = z.string().trim().min(1).max(256);

export const V06NetworkContextSchema = z.enum(["job", "buildkit_builder", "cell_host"]);
export const V06NetworkProfileSchema = z.object({
  revision: Ref,
  effective_tenant: Ref,
  cell_id: IdSchema,
  egress_class: z.enum(["none", "internal", "registries", "allowlist", "internet"]),
  network_context: V06NetworkContextSchema,
  lease_id: IdSchema.optional(),
  lease_epoch: z.number().int().positive().optional(),
  source_policy_revision: Ref,
}).strict().superRefine((profile, ctx) => {
  if (profile.network_context === "job" &&
      (profile.lease_id === undefined || profile.lease_epoch === undefined)) {
    ctx.addIssue({ code: "custom", path: ["lease_id"], message: "job network policy requires exact Lease/epoch" });
  }
});
export type V06NetworkProfile = z.infer<typeof V06NetworkProfileSchema>;

export const V06DependencyAdapterBindingSchema = z.object({
  profile_revision: Ref,
  /** Frozen v0.6 P0: only existing npm/PyPI, OCI/BuildKit and bounded HTTP(S). */
  ecosystem: z.enum(["npm", "pypi", "oci", "http"]),
  declared_authority_id: Ref,
  endpoint_ref: Ref,
  source_integrity_policy: Ref,
  allowed_fallback: z.enum(["none", "exact_authority"]),
  credential_ref: Ref.optional(),
}).strict();
export type V06DependencyAdapterBinding = z.infer<typeof V06DependencyAdapterBindingSchema>;

export const V06NetworkEffectReceiptSchema = z.object({
  profile_revision: Ref,
  source_policy_revision: Ref,
  effective_tenant: Ref,
  cell_id: IdSchema,
  endpoint_ref: Ref,
  source_integrity_policy: Ref,
  allowed_fallback: z.enum(["none", "exact_authority"]),
  declared_authority_id: Ref,
  observed_authority_id: Ref,
  network_context: V06NetworkContextSchema,
  lease_id: IdSchema.optional(),
  lease_epoch: z.number().int().positive().optional(),
  enforcer_id: Ref,
  installed: z.boolean(),
  verified_destination_policy: z.boolean(),
  observed_external_bytes: z.number().int().nonnegative(),
  observed_cell_bytes: z.number().int().nonnegative(),
}).strict();
export type V06NetworkEffectReceipt = z.infer<typeof V06NetworkEffectReceiptSchema>;

export type V06NetworkAdmission =
  | { admitted: true; profile_revision: string; enforcer_id: string }
  | { admitted: false; reason: "POLICY_DRIFT"|"ORIGIN_DRIFT"|"WRONG_CONTEXT"|"STALE_OWNER"|"ENFORCER_UNVERIFIED" };

/** A source/authority swap, job-only enforcer receipt for a builder, or
 * missing policy install proof never qualifies another network path. */
export function admitV06NetworkEffect(input: {
  profile: V06NetworkProfile;
  binding: V06DependencyAdapterBinding;
  receipt: V06NetworkEffectReceipt;
}): V06NetworkAdmission {
  const { profile: p, binding: b, receipt: r } = input;
  if (p.revision !== b.profile_revision || p.revision !== r.profile_revision ||
      p.source_policy_revision !== r.source_policy_revision ||
      p.effective_tenant !== r.effective_tenant || p.cell_id !== r.cell_id ||
      b.endpoint_ref !== r.endpoint_ref ||
      b.source_integrity_policy !== r.source_integrity_policy ||
      b.allowed_fallback !== r.allowed_fallback) {
    return { admitted: false, reason: "POLICY_DRIFT" };
  }
  if (b.declared_authority_id !== r.declared_authority_id ||
      b.declared_authority_id !== r.observed_authority_id) {
    return { admitted: false, reason: "ORIGIN_DRIFT" };
  }
  if (p.network_context !== r.network_context) {
    return { admitted: false, reason: "WRONG_CONTEXT" };
  }
  if (p.lease_id !== r.lease_id || p.lease_epoch !== r.lease_epoch) {
    return { admitted: false, reason: "STALE_OWNER" };
  }
  if (!r.installed || !r.verified_destination_policy) {
    return { admitted: false, reason: "ENFORCER_UNVERIFIED" };
  }
  return { admitted: true, profile_revision: p.revision, enforcer_id: r.enforcer_id };
}

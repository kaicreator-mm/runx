/**
 * v0.6 C04 — immutable application identity and execution admission variants.
 *
 * BuildKit and the existing OCI RuntimeRevision own general Dockerfile builds.
 * NodeImageRevision is host-image authority, while ApplicationRevision is
 * solely immutable app-layer data. Schemas here cannot certify real-provider
 * readiness: qualification proof refs must be verified by B01/Q04 adapters.
 */
import { z } from "zod";
import { IdSchema } from "./common.ts";

export const V06_EXECUTION_CONTRACT_VERSION = "0.6.0-c04-r0" as const;
const Ref = z.string().trim().min(1).max(256);
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const OciDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const Arch = z.enum(["x86_64", "arm64"]);
const DesiredBackend = z.enum(["auto", "docker", "native", "containerd"]);

export const V06ApplicationRevisionSchema = z.object({
  immutable_artifact_ref: Ref,
  digest_sha256: Sha256,
  source_id: IdSchema,
  runtime_compatibility_ref: Ref,
}).strict();
export type V06ApplicationRevision = z.infer<typeof V06ApplicationRevisionSchema>;

export const V06ImageQualificationSchema = z.object({
  node_image_revision: IdSchema,
  provider: Ref,
  region: Ref,
  architecture: Arch,
  immutable_build_fingerprint: Sha256,
  preparation_complete_proof: Ref,
  secret_cleanup_proof: Ref,
  snapshot_quiescence_proof: Ref,
  fresh_instance_boot_proof: Ref,
  agent_health_proof: Ref,
  result: z.enum(["QUALIFIED", "FAILED", "UNKNOWN"]),
}).strict();
export type V06ImageQualification = z.infer<typeof V06ImageQualificationSchema>;

const Common = {
  plan_id: IdSchema,
  source_id: IdSchema,
  build_input_fingerprint: Sha256,
  effective_tenant: Ref,
  idempotency_key: Ref,
  desired_backend: DesiredBackend,
  network_profile_revision: Ref,
  arch: Arch,
  storage_binding_intent: Ref.optional(),
};
export const V06BuildIntentSchema = z.object(Common).strict();
export type V06BuildIntent = z.infer<typeof V06BuildIntentSchema>;

export const V06AdmittedExecutionPlanSchema = z.discriminatedUnion("selected_backend", [
  z.object({
    ...Common,
    selected_backend: z.literal("docker"),
    oci_runtime_revision: IdSchema,
    verified_oci_manifest_digest: OciDigest,
    docker_gate_capability_proof_ref: Ref,
    application_ref: Ref.optional(),
  }).strict(),
  z.object({
    ...Common,
    selected_backend: z.literal("containerd"),
    oci_runtime_revision: IdSchema,
    verified_oci_manifest_digest: OciDigest,
    containerd_gate_and_isolation_proof_ref: Ref,
    application_ref: Ref.optional(),
  }).strict(),
  z.object({
    ...Common,
    selected_backend: z.literal("native"),
    provider: Ref,
    region: Ref,
    qualified_node_image_revision: IdSchema,
    image_qualification_proof_ref: Ref,
    image_qualification_result: z.literal("QUALIFIED"),
    application_ref: Ref,
    verified_application_sha256: Sha256,
    exclusive_vm_isolation_proof_ref: Ref,
    native_abi_and_network_proof_ref: Ref,
  }).strict(),
]).superRefine((p, ctx) => {
  if (p.desired_backend !== "auto" && p.desired_backend !== p.selected_backend) {
    ctx.addIssue({ code: "custom", path: ["selected_backend"], message: "explicit backend cannot be changed during admission" });
  }
});
export type V06AdmittedExecutionPlan = z.infer<typeof V06AdmittedExecutionPlanSchema>;

export const V06BuildPlanResultSchema = z.discriminatedUnion("admission", [
  z.object({ admission: z.literal("ADMITTED"), selected: V06AdmittedExecutionPlanSchema, pinned_at: Ref }).strict(),
  z.object({
    admission: z.literal("BLOCKED"),
    intent: V06BuildIntentSchema,
    reason: Ref,
  }).strict(),
  z.object({
    admission: z.literal("UNSUPPORTED"),
    intent: V06BuildIntentSchema,
    reason: Ref,
  }).strict(),
]);
export type V06BuildPlanResult = z.infer<typeof V06BuildPlanResultSchema>;

export function admitV06ExecutionPlan(candidate: unknown):
  | { admitted: true; plan: V06AdmittedExecutionPlan }
  | { admitted: false; code: "UNSUPPORTED_EXECUTION_PLAN" } {
  const parsed = V06AdmittedExecutionPlanSchema.safeParse(candidate);
  return parsed.success
    ? { admitted: true, plan: parsed.data }
    : { admitted: false, code: "UNSUPPORTED_EXECUTION_PLAN" };
}

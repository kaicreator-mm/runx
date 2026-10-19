import { describe, expect, it } from "vitest";
import {
  V06AdmittedExecutionPlanSchema,
  V06ApplicationRevisionSchema,
  V06ImageQualificationSchema,
  admitV06ExecutionPlan,
} from "../src/v06-execution.ts";

describe("C04 v0.6 execution identity contract", () => {
  const common = {
    plan_id: "plan-01", source_id: "src-01",
    build_input_fingerprint: "a".repeat(64),
    effective_tenant: "tenant-01", idempotency_key: "same-01",
    desired_backend: "auto" as const,
    network_profile_revision: "net-01", arch: "x86_64" as const,
  };
  const docker = {
    ...common, selected_backend: "docker" as const,
    oci_runtime_revision: "oci-rev-01",
    verified_oci_manifest_digest: `sha256:${"b".repeat(64)}`,
    docker_gate_capability_proof_ref: "gate-evidence:oci",
  };
  const native = {
    ...common, selected_backend: "native" as const,
    qualified_node_image_revision: "node-image-01",
    image_qualification_proof_ref: "image-evidence:01",
    image_qualification_result: "QUALIFIED" as const,
    application_ref: "app-rev-01",
    verified_application_sha256: "c".repeat(64),
    exclusive_vm_isolation_proof_ref: "exclusive-vm:01",
    native_abi_and_network_proof_ref: "abi-and-net:01",
    provider: "aliyun", region: "cn-hangzhou",
  };
  it("admits Docker only with digest-pinned OCI and explicit gate", () => {
    expect(admitV06ExecutionPlan(docker).admitted).toBe(true);
    expect(admitV06ExecutionPlan({
      ...docker, verified_oci_manifest_digest: undefined,
    }).admitted).toBe(false);
    expect(admitV06ExecutionPlan({
      ...docker, docker_gate_capability_proof_ref: undefined,
    }).admitted).toBe(false);
  });

  it("Native requires qualified NodeImage+application+exclusive VM but no fake OCI RuntimeRevision", () => {
    expect(admitV06ExecutionPlan(native).admitted).toBe(true);
    expect(admitV06ExecutionPlan({
      ...native, qualified_node_image_revision: undefined,
    }).admitted).toBe(false);
    expect(admitV06ExecutionPlan({
      ...native, image_qualification_result: "UNKNOWN",
    }).admitted).toBe(false);
    expect(admitV06ExecutionPlan({
      ...native, oci_runtime_revision: "wrong-independent-runtime",
    }).admitted).toBe(false);
  });

  it("refuses a silent explicit-backend switch before effect admission", () => {
    expect(V06AdmittedExecutionPlanSchema.safeParse({
      ...native, desired_backend: "docker",
    }).success).toBe(false);
    expect(V06AdmittedExecutionPlanSchema.safeParse({
      ...docker, desired_backend: "native",
    }).success).toBe(false);
  });

  it("containerd requires distinct proven OCI isolation; mere nerdctl presence insufficient", () => {
    expect(admitV06ExecutionPlan({
      ...common, selected_backend: "containerd",
      oci_runtime_revision: "oci-01",
      verified_oci_manifest_digest: `sha256:${"d".repeat(64)}`,
    }).admitted).toBe(false);
    expect(admitV06ExecutionPlan({
      ...common, selected_backend: "containerd",
      oci_runtime_revision: "oci-01",
      verified_oci_manifest_digest: `sha256:${"d".repeat(64)}`,
      containerd_gate_and_isolation_proof_ref: "gated:isolation-01",
    }).admitted).toBe(true);
  });

  it("ApplicationRevision cannot claim runtime/image publication authority", () => {
    const app = {
      immutable_artifact_ref: "app-01", digest_sha256: "e".repeat(64),
      source_id: "src-01", runtime_compatibility_ref: "runtime-compat-01",
    };
    expect(V06ApplicationRevisionSchema.safeParse(app).success).toBe(true);
    expect(V06ApplicationRevisionSchema.safeParse({
      ...app, current_lease_id: "lease-01",
    }).success).toBe(false);
  });

  it("cloud image provider AVAILABLE is not qualified without fresh-boot evidence", () => {
    const q = {
      node_image_revision: "node-img-01", provider: "aliyun",
      region: "cn-hangzhou", architecture: "x86_64",
      immutable_build_fingerprint: "f".repeat(64),
      preparation_complete_proof: "prep:ok", secret_cleanup_proof: "scrub:ok",
      snapshot_quiescence_proof: "quiesce:ok",
      fresh_instance_boot_proof: "boot:new-vm-ok",
      agent_health_proof: "agent:ready",
      result: "QUALIFIED",
    };
    expect(V06ImageQualificationSchema.safeParse(q).success).toBe(true);
    expect(V06ImageQualificationSchema.safeParse({
      ...q, result: "AVAILABLE",
    }).success).toBe(false);
    expect(V06ImageQualificationSchema.safeParse({
      ...q, fresh_instance_boot_proof: undefined,
    }).success).toBe(false);
  });
});

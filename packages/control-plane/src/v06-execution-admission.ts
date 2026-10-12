/**
 * v0.6 R01 — immutable execution selection over the existing runtime/lease
 * authority. This module is an admission guard, NOT a second scheduler.
 *
 * Native and containerd never silently substitute for Docker. Native stays
 * disabled until a real Q04-qualified host binding is integrated; a typed
 * candidate alone cannot prove actual isolation or launch readiness.
 */
import { V06BuildIntentSchema, V06AdmittedExecutionPlanSchema } from "../../contracts/src/v06-execution.ts";
import type { V06BuildIntent, V06AdmittedExecutionPlan, V06BuildPlanResult } from "../../contracts/src/v06-execution.ts";
import type { SqliteStore } from "./store/sqlite.ts";

export interface V06DockerRuntimeFacts {
  runtime_revision: string;
  manifest_digest: string;
  gate_capability_proof_ref: string;
  digest_verified: boolean;
  gate_enforcing: boolean;
  lease_current: boolean;
  deployment_tenant: string;
  network_profile_revision: string;
}
export type V06ExecutionAdmissionDependencies = {
  readonly lookupDocker: (intent: V06BuildIntent) => Promise<V06DockerRuntimeFacts | null>;
  readonly now: () => string;
};

/** Never invokes any provider or worker. Dispatch is separate and guarded. */
export async function admitV06DockerExecution(
  input: unknown,
  deps: V06ExecutionAdmissionDependencies,
): Promise<V06BuildPlanResult> {
  const intent = V06BuildIntentSchema.parse(input);
  if (intent.desired_backend === "native" || intent.desired_backend === "containerd") {
    return { admission: "UNSUPPORTED", intent, reason: "backend not qualified for admission" };
  }
  // A failed Docker lookup does not fall back to unproven native.
  const runtime = await deps.lookupDocker(intent);
  if (runtime == null || !runtime.digest_verified || !runtime.gate_enforcing ||
      !runtime.lease_current || runtime.deployment_tenant !== intent.effective_tenant ||
      runtime.network_profile_revision !== intent.network_profile_revision) {
    return { admission: "BLOCKED", intent, reason: "existing OCI runtime proof unavailable or stale" };
  }
  const verified = V06AdmittedExecutionPlanSchema.safeParse({
    ...intent,
    selected_backend: "docker",
    oci_runtime_revision: runtime.runtime_revision,
    verified_oci_manifest_digest: runtime.manifest_digest,
    docker_gate_capability_proof_ref: runtime.gate_capability_proof_ref,
  });
  if (!verified.success) {
    return { admission: "BLOCKED", intent, reason: "invalid OCI runtime/gate proof" };
  }
  return { admission: "ADMITTED", selected: verified.data, pinned_at: deps.now() };
}

/** Bound control-plane intent cannot be rerouted to another backend after
 * the first worker/provider effect. Any mismatch requires a new operation.
 */
export function assertV06ExecutionStillCurrent(input: {
  admitted: V06AdmittedExecutionPlan;
  active_plan_id: string;
  active_tenant: string;
  active_runtime_revision: string | null;
  execution_started: boolean;
  persisted_backend: V06AdmittedExecutionPlan["selected_backend"] | null;
  attempted_backend: V06AdmittedExecutionPlan["selected_backend"];
}): boolean {
  const p = input.admitted;
  if (p.plan_id !== input.active_plan_id || p.effective_tenant !== input.active_tenant) return false;
  if (p.selected_backend !== input.attempted_backend) return false;
  if (p.selected_backend !== "docker") return false;
  if (p.oci_runtime_revision !== input.active_runtime_revision) return false;
  // After any effect, a durable K01 receipt must pin the same backend.
  // Missing/unverified durable state blocks replay rather than allowing a switch.
  return !input.execution_started || input.persisted_backend === p.selected_backend;
}

/**
 * Persist the selected backend in K01's immutable tenant-scoped projection,
 * before the first node/provider effect. This is a pin, NOT another runtime
 * authority. A retry with a changed backend/digest/network plan conflicts.
 */
export async function admitAndPinV06DockerExecution(
  input: unknown,
  deps: V06ExecutionAdmissionDependencies,
  store: Pick<SqliteStore, "createV06ProductRecord">,
): Promise<V06BuildPlanResult> {
  const result = await admitV06DockerExecution(input, deps);
  if (result.admission !== "ADMITTED") return result;
  const pinned = result.selected;
  if (pinned.selected_backend !== "docker") {
    return { admission: "UNSUPPORTED", intent: V06BuildIntentSchema.parse(input), reason: "unqualified backend" };
  }
  // Avoid wrapping an effect in a transaction: only immutable plan metadata
  // is stored here. Future caller MUST observe current Lease/gate at dispatch.
  let record: ReturnType<typeof store.createV06ProductRecord>;
  try {
    record = store.createV06ProductRecord({
      effective_tenant: pinned.effective_tenant,
    record_kind: "effect_receipt",
    record_id: `execution-plan:${pinned.plan_id}`,
    state: "ADMITTED",
    payload: pinned,
    create_request_key: pinned.idempotency_key,
    created_at: result.pinned_at,
    updated_at: result.pinned_at,
    });
  } catch {
    // A different pin/idempotency for the same plan ID is not an invitation
    // to switch runtimes; never leak the prior tenant's record as an error.
    return { admission: "BLOCKED", intent: V06BuildIntentSchema.parse(input),
      reason: "immutable execution plan pin conflict" };
  }
  const checked = V06AdmittedExecutionPlanSchema.safeParse(record.payload);
  if (!checked.success || record.state !== "ADMITTED" ||
      checked.data.plan_id !== pinned.plan_id ||
      checked.data.selected_backend !== "docker" ||
      checked.data.verified_oci_manifest_digest !== pinned.verified_oci_manifest_digest ||
      checked.data.build_input_fingerprint !== pinned.build_input_fingerprint ||
      checked.data.network_profile_revision !== pinned.network_profile_revision) {
    return { admission: "BLOCKED", intent: V06BuildIntentSchema.parse(input),
      reason: "existing immutable plan conflicts with requested execution" };
  }
  return { admission: "ADMITTED", selected: checked.data, pinned_at: record.created_at };
}

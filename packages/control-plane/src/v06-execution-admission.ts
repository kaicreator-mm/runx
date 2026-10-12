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

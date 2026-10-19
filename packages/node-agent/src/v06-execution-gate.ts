/**
 * v0.6 R01 — node-agent execution dispatch gate.
 * Performs the final exact-current observation immediately before an OCI
 * runner call. It never switches backend after the CP pinned its plan.
 * Native/containerd remain disabled until separate qualification.
 */
import {
  V06AdmittedExecutionPlanSchema,
} from "../../contracts/src/v06-execution.ts";
import type { V06AdmittedExecutionPlan } from "../../contracts/src/v06-execution.ts";

export interface V06AgentExecutionSnapshot {
  tenant: string;
  plan_id: string;
  oci_runtime_revision: string;
  manifest_digest: string;
  gate_enforcing: boolean;
  lease_current: boolean;
  network_profile_revision: string;
}

export async function executeV06GatedOci<T>(
  candidate: unknown,
  deps: {
    observeCurrent: () => Promise<V06AgentExecutionSnapshot | null>;
    executeExistingOci: (plan: Extract<V06AdmittedExecutionPlan, { selected_backend: "docker" }>) => Promise<T>;
  },
): Promise<{ state: "DISPATCHED"; result: T } | { state: "BLOCKED" | "UNSUPPORTED" }> {
  const parsed = V06AdmittedExecutionPlanSchema.safeParse(candidate);
  if (!parsed.success) return { state: "BLOCKED" };
  const plan = parsed.data;
  if (plan.selected_backend !== "docker") return { state: "UNSUPPORTED" };
  const current = await deps.observeCurrent();
  if (current == null || !current.gate_enforcing || !current.lease_current ||
      current.tenant !== plan.effective_tenant || current.plan_id !== plan.plan_id ||
      current.oci_runtime_revision !== plan.oci_runtime_revision ||
      current.manifest_digest !== plan.verified_oci_manifest_digest ||
      current.network_profile_revision !== plan.network_profile_revision) {
    return { state: "BLOCKED" };
  }
  return { state: "DISPATCHED", result: await deps.executeExistingOci(plan) };
}

/**
 * CJ1 RT003 → JobAssignment OCI projection (Control Plane read authority).
 *
 * A published image digest is NOT enough to select an execution lane: the CP
 * checks its existing durable Store records and the immutable deployment
 * tenant before issuing an OCI-only ticket. No second scheduler or lease owner.
 */
import { projectQualifiedOciRuntimeAssignment } from "@ecf/contracts";
import type { QualifiedOciRuntimeAssignment, RuntimeRef } from "@ecf/contracts";
import type { Store } from "./store/sqlite.ts";

export type V06OciAssignmentDecision =
  | { kind: "not-managed" }
  | { kind: "blocked"; reason: "DEPLOYMENT_TENANT_MISMATCH" | "AMBIGUOUS_BUILD_IDENTITY" }
  | { kind: "pending"; reason: "BUILD_NOT_QUALIFIED" }
  | { kind: "unavailable"; reason: "OCI_STORE_UNAVAILABLE" }
  | { kind: "qualified"; ticket: QualifiedOciRuntimeAssignment };

export function resolveV06OciAssignment(input: {
  store: Pick<Store, "listRevisions">;
  ref: RuntimeRef;
  jobTenant: string;
  deploymentTenant: string | null;
}): V06OciAssignmentDecision {
  // The transport's asserted tenant cannot substitute for configured CP
  // effective tenant. No Store read is allowed for a foreign/unknown tenant.
  if (!input.deploymentTenant || input.jobTenant !== input.deploymentTenant) {
    return { kind: "blocked", reason: "DEPLOYMENT_TENANT_MISMATCH" };
  }
  try {
    const candidates = input.store.listRevisions().filter((r) =>
      r.source_kind === "dockerfile" &&
      r.repository === input.ref.image &&
      r.manifest_digest === input.ref.digest);
    if (candidates.length === 0) return { kind: "not-managed" };
    // Do not guess which build produced a deduplicated digest or use a
    // shared/foreign record to grant this deployment an OCI execution ticket.
    if (candidates.length !== 1 || candidates[0]?.tenant !== input.jobTenant) {
      return { kind: "blocked", reason: "AMBIGUOUS_BUILD_IDENTITY" };
    }
    const ticket = projectQualifiedOciRuntimeAssignment(candidates[0], input.jobTenant);
    return ticket != null
      ? { kind: "qualified", ticket }
      : { kind: "pending", reason: "BUILD_NOT_QUALIFIED" };
  } catch {
    // CP Store outages are not permanent job failures; recheck on heartbeat.
    return { kind: "unavailable", reason: "OCI_STORE_UNAVAILABLE" };
  }
}

/**
 * v0.6 S01 Agent conditional RW NFS mount.
 *
 * Every mount intent is re-admitted against trusted host/CP owner observations,
 * including evidence of physical old-writer fencing. Never transform a
 * caller-selected arbitrary server/path into mount arguments.
 * Checkpoint Tx2 remains durable authority, not NFS mounts.
 */
import { V06StorageMountPlanSchema } from "../../contracts/src/v06-workspace.ts";
import type { V06StorageMountPlan } from "../../contracts/src/v06-workspace.ts";

export interface V06TrustedMountObservation {
  binding_id: string;
  effective_tenant: string;
  lease_id: string;
  lease_epoch: number;
  cell_network_revision: string;
  old_writer_may_write: boolean;
  old_writer_physically_fenced: boolean;
  approved_export_ref: string;
  approved_target: "/workspace" | "/app" | "/shared";
  current_owner: boolean;
}
export interface V06NodeMountPorts {
  observe: (bindingId: string) => Promise<V06TrustedMountObservation | null>;
  mountServerOwnedExport: (plan: V06StorageMountPlan) => Promise<"MOUNTED" | "UNAVAILABLE" | "UNKNOWN">;
}
export async function applyV06WorkspaceMount(
  proposed: unknown, ports: V06NodeMountPorts,
  /** Effective scope comes from trusted CP-owner channel, never the caller DTO. */
  expectedOwner: { effective_tenant: string; lease_id: string },
): Promise<"MOUNTED" | "STALE_OWNER" | "UNAVAILABLE" | "AMBIGUOUS"> {
  const plan = V06StorageMountPlanSchema.parse(proposed);
  const observed = await ports.observe(plan.binding_id);
  if (observed == null) return "UNAVAILABLE";
  if (!observed.current_owner || observed.binding_id !== plan.binding_id ||
      observed.effective_tenant !== expectedOwner.effective_tenant ||
      observed.lease_id !== expectedOwner.lease_id ||
      observed.lease_epoch !== plan.owner_epoch) return "STALE_OWNER";
  if (observed.cell_network_revision !== plan.allowed_cell_network_revision ||
      observed.approved_export_ref !== plan.server_owned_export_ref ||
      observed.approved_target !== plan.target ||
      (observed.old_writer_may_write && !observed.old_writer_physically_fenced)) {
    return "UNAVAILABLE";
  }
  const result = await ports.mountServerOwnedExport(plan);
  // Agent-side os mount result must be exact. Unknown is not READY.
  return result === "UNKNOWN" ? "AMBIGUOUS" : result;
}

/**
 * v0.6 S01 — conditional NFS workspace admission.
 *
 * NFS is a transport, not durability authority. Logical lease/epoch checks
 * alone cannot revoke an older physical NFS writer; the host must positively
 * confirm stale-owner fencing before a successor RW mount is issued.
 * Mounts are performed by the trusted node agent, never from caller paths.
 */
import {
  V06WorkspaceBindingSchema, V06StorageMountPlanSchema,
  admitV06WorkspaceWriter,
} from "../../contracts/src/v06-workspace.ts";
import type { V06WorkspaceBinding, V06StorageMountPlan } from "../../contracts/src/v06-workspace.ts";

export interface V06WorkspaceObservedAuthority {
  effective_tenant: string;
  current_owner_id: string;
  lease_id: string;
  epoch: number;
  cell_available: boolean;
  /** Conservative host observations: absent/unverified is not false. */
  old_rw_writer_may_write: boolean;
  old_rw_writer_physically_fenced: boolean;
  network_revision: string;
}
export interface V06WorkspaceMountPorts {
  readAuthority: (bindingId: string) => Promise<V06WorkspaceObservedAuthority | null>;
  resolveServerExport: (exportRef: string) => Promise<{
    export_ref: string;
    cell_owned: boolean;
    available: boolean;
  } | null>;
  /** Trusted mount agent must recheck the same tuple when applying the plan. */
  applyExactMount: (plan: V06StorageMountPlan, authority: V06WorkspaceObservedAuthority) =>
    Promise<"MOUNTED" | "UNAVAILABLE" | "AMBIGUOUS">;
}
export type V06MountDisposition =
  | { state: "READY"; binding_id: string; epoch: number }
  | { state: "BLOCKED_STALE_OWNER" | "STALE_OWNER" | "UNAVAILABLE" | "INVALID_MOUNT" | "AMBIGUOUS"; reason: string };

export async function admitV06WorkspaceMount(
  bindingInput: unknown, planInput: unknown, ports: V06WorkspaceMountPorts,
): Promise<V06MountDisposition> {
  const binding: V06WorkspaceBinding = V06WorkspaceBindingSchema.parse(bindingInput);
  const plan: V06StorageMountPlan = V06StorageMountPlanSchema.parse(planInput);
  if (plan.allowed_cell_network_revision.length === 0 ||
      !plan.server_owned_export_ref.startsWith("nfs-export:")) {
    return { state: "INVALID_MOUNT", reason: "unapproved server export" };
  }
  const observed = await ports.readAuthority(binding.binding_id);
  if (observed == null) {
    return { state: "UNAVAILABLE", reason: "CP workspace ownership unavailable" };
  }
  if (observed.network_revision !== plan.allowed_cell_network_revision) {
    return { state: "UNAVAILABLE", reason: "Cell storage network revision drift" };
  }
  const authority = admitV06WorkspaceWriter({
    binding, plan, current_tenant: observed.effective_tenant,
    current_owner_id: observed.current_owner_id,
    current_lease_id: observed.lease_id, current_epoch: observed.epoch,
    cell_available: observed.cell_available,
    prior_writer_may_still_write: observed.old_rw_writer_may_write,
    prior_writer_physically_fenced: observed.old_rw_writer_physically_fenced,
  });
  if (!authority.admitted) {
    const state = authority.reason === "BLOCKED_STALE_OWNER" ? "BLOCKED_STALE_OWNER"
      : authority.reason === "STALE_OWNER" || authority.reason === "FOREIGN_OWNER" ? "STALE_OWNER"
      : authority.reason === "UNAVAILABLE" ? "UNAVAILABLE" : "INVALID_MOUNT";
    return { state, reason: authority.reason };
  }
  const exportRecord = await ports.resolveServerExport(plan.server_owned_export_ref);
  if (exportRecord == null || !exportRecord.cell_owned || !exportRecord.available ||
      exportRecord.export_ref !== plan.server_owned_export_ref) {
    return { state: "UNAVAILABLE", reason: "server-owned NFS export not verified" };
  }
  const result = await ports.applyExactMount(plan, observed);
  if (result !== "MOUNTED") {
    return { state: result === "AMBIGUOUS" ? "AMBIGUOUS" : "UNAVAILABLE", reason: "host mount result not proven" };
  }
  return { state: "READY", binding_id: binding.binding_id, epoch: binding.epoch };
}

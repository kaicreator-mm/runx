/**
 * v0.6 C02 — Workspace identity, attachment and bounded NFS mount intents.
 *
 * Pure contracts only. Workspace is a stable resource; Job/Environment is an
 * attachment scope, authenticated principal is a caller, and the current
 * writer is governed by the existing Lease/epoch authority.
 *
 * This file neither mounts NFS nor replaces Checkpoint Save Tx2. A Control
 * Plane epoch check cannot physically fence an already-mounted NFS writer.
 */
import { z } from "zod";
import { IdSchema } from "./common.ts";

const ScopedId = z.string().trim().min(1).max(128);
export const V06_WORKSPACE_CONTRACT_VERSION = "0.6.0-c02-r0" as const;

export const V06WorkspaceBindingSchema = z.object({
  binding_id: IdSchema,
  workspace_id: IdSchema,
  effective_tenant: ScopedId,
  cell_id: IdSchema,
  owner_kind: z.enum(["job", "environment"]),
  owner_id: IdSchema,
  mode: z.enum(["private_rw", "approved_shared_ro"]),
  lease_id: IdSchema,
  epoch: z.number().int().positive(),
  policy_revision: ScopedId,
  immutable_app_ref: ScopedId.optional(),
  status: z.enum(["REQUESTED", "AUTHORIZED", "MOUNTING", "READY", "STALE", "UNAVAILABLE"]),
}).strict();
export type V06WorkspaceBinding = z.infer<typeof V06WorkspaceBindingSchema>;

export const V06StorageMountPlanSchema = z.object({
  binding_id: IdSchema,
  nonce: ScopedId,
  target: z.enum(["/workspace", "/app", "/shared"]),
  /** Opaque administrator-owned Cell export identity, never a caller path. */
  server_owned_export_ref: z.string().regex(/^nfs-export:[a-zA-Z0-9._-]+$/),
  mode: z.enum(["ro", "rw"]),
  allowed_cell_network_revision: ScopedId,
  owner_epoch: z.number().int().positive(),
}).strict().superRefine((p, ctx) => {
  if (p.target === "/app" && p.mode !== "ro") {
    ctx.addIssue({ code: "custom", path: ["mode"], message: "application layer must be read-only" });
  }
  if (p.target === "/shared" && p.mode !== "ro") {
    ctx.addIssue({ code: "custom", path: ["mode"], message: "shared layer must be read-only" });
  }
});
export type V06StorageMountPlan = z.infer<typeof V06StorageMountPlanSchema>;

export type V06WriterAdmissionVerdict =
  | { admitted: true; binding_id: string; epoch: number }
  | { admitted: false; reason: "FOREIGN_OWNER"|"STALE_OWNER"|"BLOCKED_STALE_OWNER"|"UNAVAILABLE"|"INVALID_MOUNT" };

/** A conditional host-fencing proof is required before replacing any old RW writer. */
export function admitV06WorkspaceWriter(input: {
  binding: V06WorkspaceBinding;
  current_tenant: string;
  current_owner_id: string;
  current_lease_id: string;
  current_epoch: number;
  cell_available: boolean;
  prior_writer_may_still_write: boolean;
  prior_writer_physically_fenced: boolean;
  plan: V06StorageMountPlan;
}): V06WriterAdmissionVerdict {
  const b = input.binding;
  if (b.mode !== "private_rw" || input.plan.mode !== "rw" || input.plan.target !== "/workspace" ||
      b.binding_id !== input.plan.binding_id || b.epoch !== input.plan.owner_epoch) {
    return { admitted: false, reason: "INVALID_MOUNT" };
  }
  if (b.effective_tenant !== input.current_tenant || b.owner_id !== input.current_owner_id) {
    return { admitted: false, reason: "FOREIGN_OWNER" };
  }
  if (b.lease_id !== input.current_lease_id || b.epoch !== input.current_epoch ||
      b.status === "STALE") {
    return { admitted: false, reason: "STALE_OWNER" };
  }
  if (!input.cell_available || b.status === "UNAVAILABLE") {
    return { admitted: false, reason: "UNAVAILABLE" };
  }
  if (input.prior_writer_may_still_write && !input.prior_writer_physically_fenced) {
    return { admitted: false, reason: "BLOCKED_STALE_OWNER" };
  }
  if (b.status !== "AUTHORIZED" && b.status !== "MOUNTING") {
    return { admitted: false, reason: "INVALID_MOUNT" };
  }
  return { admitted: true, binding_id: b.binding_id, epoch: b.epoch };
}

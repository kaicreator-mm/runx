import { describe, expect, it } from "vitest";
import {
  V06StorageMountPlanSchema,
  V06WorkspaceBindingSchema,
  admitV06WorkspaceWriter,
} from "../src/v06-workspace.ts";

describe("C02 v0.6 bounded Workspace admission contracts", () => {
  const binding = V06WorkspaceBindingSchema.parse({
    binding_id: "binding-01", workspace_id: "ws-01", effective_tenant: "tenant-01",
    cell_id: "cell-01", owner_kind: "environment", owner_id: "env-01",
    mode: "private_rw", lease_id: "lease-01", epoch: 3,
    policy_revision: "policy-01", status: "AUTHORIZED",
  });
  const plan = V06StorageMountPlanSchema.parse({
    binding_id: "binding-01", nonce: "nonce-01", target: "/workspace",
    server_owned_export_ref: "nfs-export:cell01-workspaces", mode: "rw",
    allowed_cell_network_revision: "network-01", owner_epoch: 3,
  });
  const request = {
    binding, plan, current_tenant: "tenant-01", current_owner_id: "env-01",
    current_lease_id: "lease-01", current_epoch: 3,
    cell_available: true, prior_writer_may_still_write: false,
    prior_writer_physically_fenced: false,
  };

  it("admits only a current single authorized writer", () => {
    expect(admitV06WorkspaceWriter(request)).toEqual({
      admitted: true, binding_id: "binding-01", epoch: 3,
    });
    expect(admitV06WorkspaceWriter({ ...request, current_epoch: 4 })).toEqual({
      admitted: false, reason: "STALE_OWNER",
    });
  });

  it("physically unproven zombie NFS writer prevents a replacement READY", () => {
    expect(admitV06WorkspaceWriter({ ...request, prior_writer_may_still_write: true })).toEqual({
      admitted: false, reason: "BLOCKED_STALE_OWNER",
    });
    expect(admitV06WorkspaceWriter({
      ...request, prior_writer_may_still_write: true, prior_writer_physically_fenced: true,
    }).admitted).toBe(true);
  });

  it("denies foreign tenant, owner, lease, stale owner and unavailable Cell", () => {
    expect(admitV06WorkspaceWriter({ ...request, current_tenant: "foreign" }).admitted).toBe(false);
    expect(admitV06WorkspaceWriter({ ...request, current_owner_id: "other" }).admitted).toBe(false);
    expect(admitV06WorkspaceWriter({ ...request, current_lease_id: "other" }).admitted).toBe(false);
    expect(admitV06WorkspaceWriter({ ...request, cell_available: false })).toEqual({
      admitted: false, reason: "UNAVAILABLE",
    });
    expect(admitV06WorkspaceWriter({
      ...request, binding: { ...binding, status: "STALE" },
    }).admitted).toBe(false);
  });

  it("never permits app/shared RW or arbitrary caller export/path", () => {
    expect(V06StorageMountPlanSchema.safeParse({ ...plan, target: "/app" }).success).toBe(false);
    expect(V06StorageMountPlanSchema.safeParse({ ...plan, target: "/shared" }).success).toBe(false);
    expect(V06StorageMountPlanSchema.safeParse({
      ...plan, server_owned_export_ref: "/etc/passwd",
    }).success).toBe(false);
    expect(V06StorageMountPlanSchema.safeParse({
      ...plan, target: "/home/operator",
    }).success).toBe(false);
  });

  it("does not treat RO application asset attachment as RW Workspace", () => {
    const app = V06StorageMountPlanSchema.parse({
      ...plan, target: "/app", mode: "ro",
    });
    expect(admitV06WorkspaceWriter({ ...request, plan: app })).toEqual({
      admitted: false, reason: "INVALID_MOUNT",
    });
  });
});

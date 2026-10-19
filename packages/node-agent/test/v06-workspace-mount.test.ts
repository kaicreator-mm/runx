import { describe, expect, it, vi } from "vitest";
import { applyV06WorkspaceMount } from "../src/v06-workspace-mount.ts";
const plan = {
  binding_id: "binding-01", nonce: "nonce-01", target: "/workspace" as const,
  server_owned_export_ref: "nfs-export:workspace-a", mode: "rw" as const,
  allowed_cell_network_revision: "network-01", owner_epoch: 4,
};
const observed = {
  binding_id: "binding-01", effective_tenant: "tenant-a", lease_id: "lease-current", lease_epoch: 4,
  cell_network_revision: "network-01", old_writer_may_write: true,
  old_writer_physically_fenced: true, approved_export_ref: "nfs-export:workspace-a",
  approved_target: "/workspace" as const, current_owner: true,
};
const ownerScope = { effective_tenant: "tenant-a", lease_id: "lease-current" };
describe("S01 agent mount requires physical fencing and exact server export", () => {
  it("issues mount only after current lease/physical fence proof", async () => {
    const mountServerOwnedExport = vi.fn(async () => "MOUNTED" as const);
    expect(await applyV06WorkspaceMount(plan, {
      observe: async () => observed, mountServerOwnedExport,
    }, ownerScope)).toBe("MOUNTED");
    expect(mountServerOwnedExport).toHaveBeenCalledTimes(1);
  });
  it("physically unfenced zombie writer blocks successor RW mount", async () => {
    for (const drift of [
      { old_writer_physically_fenced: false }, { lease_epoch: 3 },
      { current_owner: false }, { approved_export_ref: "nfs-export:foreign" },
      { cell_network_revision: "other-network" },
      { effective_tenant: "foreign" }, { lease_id: "stale-lease" },
    ]) {
      const mountServerOwnedExport = vi.fn(async () => "MOUNTED" as const);
      expect(await applyV06WorkspaceMount(plan, {
        observe: async () => ({ ...observed, ...drift }), mountServerOwnedExport,
      }, ownerScope)).not.toBe("MOUNTED");
      expect(mountServerOwnedExport).not.toHaveBeenCalled();
    }
  });
  it("denies a mismatched CP-trusted tenant or Lease even when host observation looks current", async () => {
    const mountServerOwnedExport = vi.fn(async () => "MOUNTED" as const);
    for (const scope of [
      { ...ownerScope, effective_tenant: "foreign" },
      { ...ownerScope, lease_id: "stale-lease" },
    ]) {
      expect(await applyV06WorkspaceMount(plan, {
        observe: async () => observed, mountServerOwnedExport,
      }, scope)).toBe("STALE_OWNER");
    }
    expect(mountServerOwnedExport).not.toHaveBeenCalled();
  });
  it("rejects path injection, RW app mount and unknown mount outcome", async () => {
    await expect(applyV06WorkspaceMount({
      ...plan, server_owned_export_ref: "/etc/passwd",
    }, { observe: async () => observed, mountServerOwnedExport: async () => "MOUNTED" }, ownerScope)).rejects.toThrow();
    await expect(applyV06WorkspaceMount({
      ...plan, target: "/app", mode: "rw",
    }, { observe: async () => observed, mountServerOwnedExport: async () => "MOUNTED" }, ownerScope)).rejects.toThrow();
    expect(await applyV06WorkspaceMount(plan, {
      observe: async () => observed, mountServerOwnedExport: async () => "UNKNOWN",
    }, ownerScope)).toBe("AMBIGUOUS");
  });
});

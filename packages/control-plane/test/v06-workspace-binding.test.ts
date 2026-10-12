import { describe, expect, it, vi } from "vitest";
import { admitV06WorkspaceMount } from "../src/v06-workspace-binding.ts";
import type { V06WorkspaceMountPorts } from "../src/v06-workspace-binding.ts";
import type { V06WorkspaceBinding, V06StorageMountPlan } from "../../contracts/src/v06-workspace.ts";

const binding: V06WorkspaceBinding = {
  binding_id: "bind-01", workspace_id: "ws-01", effective_tenant: "tenant-a",
  cell_id: "cell-01", owner_kind: "environment", owner_id: "owner-new",
  mode: "private_rw", lease_id: "lease-02", epoch: 2,
  policy_revision: "policy-1", status: "AUTHORIZED",
};
const plan: V06StorageMountPlan = {
  binding_id: "bind-01", nonce: "n-01", target: "/workspace",
  server_owned_export_ref: "nfs-export:team-workspace",
  mode: "rw", allowed_cell_network_revision: "network-1", owner_epoch: 2,
};
const authority = {
  effective_tenant: "tenant-a", current_owner_id: "owner-new",
  lease_id: "lease-02", epoch: 2, cell_available: true,
  old_rw_writer_may_write: true, old_rw_writer_physically_fenced: true,
  network_revision: "network-1",
};
function rig() {
  const readAuthority = vi.fn(async () => authority);
  const resolveServerExport = vi.fn(async () => ({
    export_ref: plan.server_owned_export_ref, cell_owned: true, available: true,
  }));
  const applyExactMount = vi.fn(async () => "MOUNTED" as const);
  const ports: V06WorkspaceMountPorts = { readAuthority, resolveServerExport, applyExactMount };
  return { ports, readAuthority, resolveServerExport, applyExactMount };
}

describe("S01 fail-closed conditional NFS workspace binding", () => {
  it("mounts exact trusted RW workspace only after physical old-writer fence", async () => {
    const r = rig();
    expect(await admitV06WorkspaceMount(binding, plan, r.ports)).toEqual({
      state: "READY", binding_id: "bind-01", epoch: 2,
    });
    expect(r.applyExactMount).toHaveBeenCalledWith(plan, authority);
  });
  it("does not issue successor RW mount when stale writer may still write", async () => {
    const r = rig();
    r.readAuthority.mockResolvedValue({ ...authority, old_rw_writer_physically_fenced: false });
    const v = await admitV06WorkspaceMount(binding, plan, r.ports);
    expect(v.state).toBe("BLOCKED_STALE_OWNER");
    expect(r.resolveServerExport).not.toHaveBeenCalled();
    expect(r.applyExactMount).not.toHaveBeenCalled();
  });
  it("rejects stale epoch/owner/tenant or unavailable Cell before mount", async () => {
    for (const observation of [
      { epoch: 1 }, { lease_id: "stale-lease" }, { current_owner_id: "old-owner" },
      { effective_tenant: "foreign" }, { cell_available: false },
      { network_revision: "stale-network" },
    ]) {
      const r = rig();
      r.readAuthority.mockResolvedValue({ ...authority, ...observation });
      expect((await admitV06WorkspaceMount(binding, plan, r.ports)).state).not.toBe("READY");
      expect(r.applyExactMount).not.toHaveBeenCalled();
    }
  });
  it("rejects caller export path, RW application and mounted host ambiguity", async () => {
    const r = rig();
    await expect(admitV06WorkspaceMount(binding, {
      ...plan, server_owned_export_ref: "/srv/nfs/tenant-foreign",
    }, r.ports)).rejects.toThrow();
    await expect(admitV06WorkspaceMount(binding, { ...plan, target: "/app", mode: "rw" }, r.ports))
      .rejects.toThrow();
    r.applyExactMount.mockResolvedValue("AMBIGUOUS" as never);
    expect((await admitV06WorkspaceMount(binding, plan, r.ports)).state).toBe("AMBIGUOUS");
  });
  it("unknown host export does not leak arbitrary path into a mount", async () => {
    const r = rig();
    r.resolveServerExport.mockResolvedValue({
      export_ref: "nfs-export:foreign", cell_owned: false, available: true,
    });
    expect((await admitV06WorkspaceMount(binding, plan, r.ports)).state).toBe("UNAVAILABLE");
    expect(r.applyExactMount).not.toHaveBeenCalled();
  });
});

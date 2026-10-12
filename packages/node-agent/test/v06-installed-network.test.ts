import { describe, expect, it, vi } from "vitest";
import type { AdmittedGate } from "@ecf/network";
import { observeV06InstalledJobNetwork } from "../src/v06-installed-network.ts";
import type { V06NetworkProfile, V06DependencyAdapterBinding } from "../../contracts/src/v06-network.ts";

const profile: V06NetworkProfile = {
  revision: "v06-profile-01", effective_tenant: "tenant-a",
  cell_id: "cell-01", egress_class: "registries",
  network_context: "job", lease_id: "lease-01", lease_epoch: 2,
  source_policy_revision: "kernel-policy-01",
};
const binding: V06DependencyAdapterBinding = {
  profile_revision: profile.revision, ecosystem: "npm",
  declared_authority_id: "npm-relay-01", endpoint_ref: "npm-host-ip-01",
  source_integrity_policy: "npm-integrity-01", allowed_fallback: "none",
};
const relay = {
  authority_id: "npm-relay-01", endpoint_ref: "npm-host-ip-01",
  source_integrity_policy: "npm-integrity-01",
  allowed_fallback: "none" as const, active_policy_verified: true,
};
function rig() {
  const monitorTick = vi.fn(async () => ({
    kind: "ok" as const, externalBytes: 1024, counters: {},
  }));
  const heartbeat = vi.fn(async () => true);
  const failClose = vi.fn(async () => ({ method: "blocked" as const, attempts: 1, verified: true, detail: "" }));
  const gate = {
    admitted: true as const,
    binding: {
      leaseId: "lease-01", epoch: 2, jobId: "job-01",
      policyRevision: "kernel-policy-01", enforcerId: "enforcer-01", status: "ready",
    },
    monitorTick, heartbeat, failClose,
  } as unknown as AdmittedGate;
  const observeRelay = vi.fn(async () => relay);
  return { monitorTick, heartbeat, failClose, gate, observeRelay };
}

describe("N01 installed existing JobGate + real live relay currentness bridge", () => {
  it("accepts only live nft and approved relay readback on exact Job lease", async () => {
    const x = rig();
    const receipt = await observeV06InstalledJobNetwork({
      profile, binding, admitted_gate: x.gate, cell_id: "cell-01",
      observeRelay: x.observeRelay,
    });
    expect(receipt).toMatchObject({
      network_context: "job", enforcer_id: "enforcer-01",
      installed: true, verified_destination_policy: true,
      observed_external_bytes: 1024, observed_authority_id: "npm-relay-01",
    });
    expect(x.monitorTick).toHaveBeenCalledOnce();
    expect(x.observeRelay).toHaveBeenCalledOnce();
  });
  it("rejects stale Lease/policy/cell/failed gate BEFORE trusting relay", async () => {
    for (const changed of [
      { lease_id: "old" }, { lease_epoch: 1 },
      { source_policy_revision: "uninstalled-policy" }, { cell_id: "foreign" },
      { network_context: "buildkit_builder" as const },
    ]) {
      const x = rig();
      expect(await observeV06InstalledJobNetwork({
        profile: { ...profile, ...changed }, binding,
        admitted_gate: x.gate, cell_id: "cell-01", observeRelay: x.observeRelay,
      })).toBeNull();
      expect(x.observeRelay).not.toHaveBeenCalled();
    }
  });
  it("denies wrong installed npm/PyPI authority and unsafe fallback with no fabricated receipt", async () => {
    for (const change of [
      { authority_id: "origin" }, { endpoint_ref: "origin" },
      { active_policy_verified: false }, { source_integrity_policy: "weaker" },
    ]) {
      const x = rig();
      x.observeRelay.mockResolvedValue({ ...relay, ...change });
      expect(await observeV06InstalledJobNetwork({
        profile, binding, admitted_gate: x.gate,
        cell_id: "cell-01", observeRelay: x.observeRelay,
      })).toBeNull();
    }
  });
  it("does not accept an unreadable/cut gate or stale heartbeat", async () => {
    for (const kind of ["terminate", "failed-closed"] as const) {
      const x = rig();
      x.monitorTick.mockResolvedValue({ kind, externalBytes: 1024, counters: {} } as never);
      expect(await observeV06InstalledJobNetwork({
        profile, binding, admitted_gate: x.gate,
        cell_id: "cell-01", observeRelay: x.observeRelay,
      })).toBeNull();
    }
    const x = rig();
    x.heartbeat.mockResolvedValue(false);
    expect(await observeV06InstalledJobNetwork({
      profile, binding, admitted_gate: x.gate,
      cell_id: "cell-01", observeRelay: x.observeRelay,
    })).toBeNull();
  });
});

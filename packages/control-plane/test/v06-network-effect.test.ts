import { describe, expect, it, vi } from "vitest";
import { qualifyV06NetworkEffect, reobserveV06NetworkEffect } from "../src/v06-network-effect.ts";
import type { V06NetworkInstallPorts } from "../src/v06-network-effect.ts";
import type {
  V06NetworkProfile, V06DependencyAdapterBinding, V06NetworkEffectReceipt,
} from "../../contracts/src/v06-network.ts";

const profile: V06NetworkProfile = {
  revision: "network-rev-01", effective_tenant: "tenant-a", cell_id: "cell-01",
  egress_class: "registries", network_context: "job", lease_id: "lease-1",
  lease_epoch: 2, source_policy_revision: "policy-01",
};
const binding: V06DependencyAdapterBinding = {
  profile_revision: profile.revision, ecosystem: "npm",
  declared_authority_id: "npm-relay-01", endpoint_ref: "relay-endpoint-01",
  source_integrity_policy: "npm-integrity-01", allowed_fallback: "none",
};
const receipt: V06NetworkEffectReceipt = {
  profile_revision: profile.revision, source_policy_revision: profile.source_policy_revision,
  effective_tenant: profile.effective_tenant, cell_id: profile.cell_id,
  endpoint_ref: binding.endpoint_ref, source_integrity_policy: binding.source_integrity_policy,
  allowed_fallback: "none", declared_authority_id: binding.declared_authority_id,
  observed_authority_id: binding.declared_authority_id,
  network_context: profile.network_context, lease_id: profile.lease_id, lease_epoch: profile.lease_epoch,
  enforcer_id: "enforcer-01", installed: true, verified_destination_policy: true,
  observed_external_bytes: 2048, observed_cell_bytes: 1024,
};
function rig() {
  const installExact = vi.fn(async (): Promise<V06NetworkEffectReceipt | null> => receipt);
  const observeInstalled = vi.fn(async (): Promise<V06NetworkEffectReceipt | null> => receipt);
  const ports: V06NetworkInstallPorts = { installExact, observeInstalled };
  return { ports, installExact, observeInstalled };
}

describe("N01 per-context verified network effect", () => {
  it("qualifies only exact installed and re-observed npm relay facts", async () => {
    const x = rig();
    const r = await qualifyV06NetworkEffect(profile, binding, x.ports);
    expect(r.state).toBe("QUALIFIED");
    expect(x.installExact).toHaveBeenCalledOnce();
    expect(x.observeInstalled).toHaveBeenCalledWith({
      profile_revision: profile.revision, context: "job", enforcer_id: "enforcer-01",
    });
  });
  it("rejects fallback-to-origin and policy profile drift before installing any effect", async () => {
    for (const update of [{ allowed_fallback: "exact_authority" }, { profile_revision: "old-policy" }]) {
      const x = rig();
      expect((await qualifyV06NetworkEffect(profile, { ...binding, ...update }, x.ports)).state)
        .toBe("POLICY_DENIED");
      expect(x.installExact).not.toHaveBeenCalled();
    }
  });
  it("rejects denied egress class even if an adapter claims installation", async () => {
    for (const egress_class of ["none", "internal"] as const) {
      const x = rig();
      expect((await qualifyV06NetworkEffect({
        ...profile, egress_class,
      }, binding, x.ports)).state).toBe("POLICY_DENIED");
      expect(x.installExact).not.toHaveBeenCalled();
    }
  });
  it("rejects builder/job/host receipt substitution and wrong origin/policy", async () => {
    const variants = [
      { network_context: "buildkit_builder" as const },
      { observed_authority_id: "origin-internet" },
      { lease_epoch: 1 }, { source_policy_revision: "new-policy" },
      { verified_destination_policy: false }, { installed: false },
    ];
    for (const drift of variants) {
      const x = rig();
      x.installExact.mockResolvedValue({ ...receipt, ...drift });
      expect((await qualifyV06NetworkEffect(profile, binding, x.ports)).state)
        .toBe("POLICY_DENIED");
    }
  });
  it("does not claim qualification if a DNS/proxy/enforcer receipt drifts after installation", async () => {
    const x = rig();
    x.observeInstalled.mockResolvedValue({ ...receipt, endpoint_ref: "origin" });
    expect((await qualifyV06NetworkEffect(profile, binding, x.ports)).state)
      .toBe("POLICY_DENIED");
  });
  it("does not substitute Job netns proof for BuildKit builder", async () => {
    const x = rig();
    const builder: V06NetworkProfile = {
      ...profile, network_context: "buildkit_builder",
      lease_id: undefined, lease_epoch: undefined,
    };
    expect((await qualifyV06NetworkEffect(builder, { ...binding, ecosystem: "oci" }, x.ports)).state)
      .toBe("POLICY_DENIED");
  });
  it("missing installed/observed proof is UNAVAILABLE and never broadens network", async () => {
    const x = rig();
    x.installExact.mockResolvedValue(null);
    expect((await qualifyV06NetworkEffect(profile, binding, x.ports)).state).toBe("UNAVAILABLE");
    const y = rig();
    y.observeInstalled.mockResolvedValue(null);
    expect((await qualifyV06NetworkEffect(profile, binding, y.ports)).state).toBe("UNAVAILABLE");
  });
});

describe("CJ1 post-receipt owner/network re-observation", () => {
  it("re-reads the existing installed enforcer without reinstallation", async () => {
    const x = rig();
    expect(await reobserveV06NetworkEffect(profile, binding, x.ports, receipt.enforcer_id)).toBe(true);
    expect(x.observeInstalled).toHaveBeenCalledWith({
      profile_revision: profile.revision, context: profile.network_context, enforcer_id: receipt.enforcer_id,
    });
    expect(x.installExact).not.toHaveBeenCalled();
  });

  it("rejects expired lease/foreign context/relay drift and observer failure", async () => {
    for (const drift of [
      { lease_epoch: 3 }, { network_context: "cell_host" as const }, { observed_authority_id: "rogue" },
      { verified_destination_policy: false }, { enforcer_id: "substituted" },
    ]) {
      const x = rig();
      x.observeInstalled.mockResolvedValue({ ...receipt, ...drift });
      expect(await reobserveV06NetworkEffect(profile, binding, x.ports, receipt.enforcer_id)).toBe(false);
      expect(x.installExact).not.toHaveBeenCalled();
    }
    const unavailable = rig();
    unavailable.observeInstalled.mockResolvedValue(null);
    expect(await reobserveV06NetworkEffect(profile, binding, unavailable.ports, receipt.enforcer_id)).toBe(false);
    const broken = rig();
    broken.observeInstalled.mockRejectedValue(new Error("CP Store unavailable"));
    expect(await reobserveV06NetworkEffect(profile, binding, broken.ports, receipt.enforcer_id)).toBe(false);
  });
});

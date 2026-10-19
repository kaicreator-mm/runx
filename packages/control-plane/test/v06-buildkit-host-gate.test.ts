import { describe, expect, it, vi } from "vitest";
import { NetworkSpecSchema } from "@ecf/contracts";
import { JobGateTopologySchema, EnforcerIdentitySchema } from "@ecf/network";
import { createV06BuildKitLinuxInstallPorts } from "../src/v06-buildkit-host-gate.ts";
import type { V06NetworkProfile, V06DependencyAdapterBinding } from "../../contracts/src/v06-network.ts";

const profile: V06NetworkProfile = {
  revision: "rev-v06-1", effective_tenant: "tenant-a",
  cell_id: "cell-01", egress_class: "registries",
  network_context: "buildkit_builder", source_policy_revision: "installed-nft-policy-rev",
};
const binding: V06DependencyAdapterBinding = {
  profile_revision: profile.revision, ecosystem: "oci",
  declared_authority_id: "oci-relay-1", endpoint_ref: "oci-relay:01",
  source_integrity_policy: "oci-digest-only", allowed_fallback: "none",
};
const owner = { jobId: "dedicated-builder-01", leaseId: "builder-lease-1", epoch: 1 };
const target = {
  holderContainerId: "builder-holder-01", namespacePid: 32451, namespaceInode: 4026532199,
  owner: { kind: "job" as const, ...owner },
};
const topology = JobGateTopologySchema.parse({
  seq: 2, resolverIps: ["10.0.0.53"], proxyEndpoints: [{ ip: "10.0.0.2", port: 3128 }],
});
const enforcer = EnforcerIdentitySchema.parse({
  enforcerId: "builder-nft-01", enforcerRevision: "policy-rev-01",
});
function rig() {
  const exec = vi.fn(async () => ({ code: 1, stdout: "", stderr: "no host proof" }));
  const prepareNamespaceTarget = vi.fn(async () => { throw new Error("must not run without real holder"); });
  const config = {
    trusted_cell_id: "cell-01", target, owner,
    spec: NetworkSpecSchema.parse({}), intent: { topology, enforcer },
    observeRelay: async () => null,
    executor: { exec },
    runtime: { prepareNamespaceTarget },
  };
  return { config, exec, prepareNamespaceTarget };
}

describe("N01 real BuildKit daemon holder netns adapter", () => {
  it("rejects a wrong builder context/tenant Cell/unbounded Internet before kernel effects", async () => {
    for (const change of [
      { network_context: "job" as const, lease_id: "lease-job", lease_epoch: 2 },
      { cell_id: "foreign-cell" },
      { egress_class: "internet" as const },
    ]) {
      const x = rig();
      const ports = createV06BuildKitLinuxInstallPorts(x.config);
      const result = await ports.installExact({ profile: { ...profile, ...change }, binding });
      expect(result).toBeNull();
      expect(x.exec).not.toHaveBeenCalled();
      expect(x.prepareNamespaceTarget).not.toHaveBeenCalled();
    }
  });
  it("never installs nft policy against an unverified or unrelated Docker holder", async () => {
    const x = rig();
    const ports = createV06BuildKitLinuxInstallPorts(x.config);
    expect(await ports.installExact({ profile, binding })).toBeNull();
    expect(x.prepareNamespaceTarget).not.toHaveBeenCalled();
    const y = rig();
    y.exec.mockResolvedValue({
      code: 0, stdout: JSON.stringify({
        "ecf.net001.managed": "true", "ecf.net001.role": "holder",
        "ecf.net001.owner-kind": "job", "ecf.net001.job-id": "foreign-builder",
        "ecf.net001.lease-id": "builder-lease-1", "ecf.net001.epoch": "1",
      }), stderr: "",
    });
    const q = createV06BuildKitLinuxInstallPorts(y.config);
    expect(await q.installExact({ profile, binding })).toBeNull();
    expect(y.prepareNamespaceTarget).not.toHaveBeenCalled();
  });
  it("denies a builder namespace target whose job owner does not match binding owner", async () => {
    const x = rig();
    const q = createV06BuildKitLinuxInstallPorts({
      ...x.config, target: { ...target, owner: { ...target.owner, epoch: 2 } },
    });
    expect(await q.installExact({ profile, binding })).toBeNull();
    expect(x.exec).not.toHaveBeenCalled();
  });
});

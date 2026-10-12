import { describe, expect, it } from "vitest";
import { compileV06GatewayConfig } from "../src/v06-network-gateway-config.ts";

const profile = {
  revision: "profile-01", effective_tenant: "tenant-a", cell_id: "cell-01",
  egress_class: "registries", network_context: "job",
  lease_id: "lease-01", lease_epoch: 1,
  source_policy_revision: "policy-01",
};
const platform = {
  proxyEndpoints: { npm: ["npm.ecf.internal"], pypi: ["pypi.ecf.internal"] },
  acrEndpoints: ["registry.*.aliyuncs.com"],
  blockedHighRisk: ["*.known-bad.example"],
};
describe("N01 reuse existing bounded regional Squid configuration", () => {
  it("generates deterministic approved npm/PyPI/OCI proxy policy with mandatory metadata deny", () => {
    const a = compileV06GatewayConfig({ profile, network_spec: {}, platform });
    const b = compileV06GatewayConfig({ profile, network_spec: {}, platform });
    expect(a).toEqual(b);
    expect(a.profile_revision).toBe("profile-01");
    expect(a.config).toContain("npm.ecf.internal");
    expect(a.config).toContain("pypi.ecf.internal");
    expect(a.config).toContain("http_access deny ecf_metadata");
    expect(a.config).toContain("http_access deny all");
    expect(a.config.indexOf("http_access deny ecf_metadata"))
      .toBeLessThan(a.config.indexOf("http_access deny all"));
  });
  it("refuses unrestricted Internet-class Squid configuration regardless of nominal matching profile", () => {
    expect(() => compileV06GatewayConfig({
      profile: { ...profile, egress_class: "internet" },
      network_spec: { egress_class: "internet", max_mbps: 5, max_external_bytes: "1GiB" },
      platform,
    })).toThrow();
  });
  it("rejects profile/spec class drift, and never treats Cell NFS network as Job proxy", () => {
    expect(() => compileV06GatewayConfig({
      profile: { ...profile, egress_class: "internet" },
      network_spec: {}, platform,
    })).toThrow();
    expect(() => compileV06GatewayConfig({
      profile: { ...profile, network_context: "cell_host", lease_id: undefined, lease_epoch: undefined },
      network_spec: {}, platform,
    })).toThrow();
  });
});

/**
 * resolvePolicy validation tests (§10.4 frozen egress classes, §10.5 budgets).
 */
import { describe, expect, it } from "vitest";
import { EcfError, NetworkSpecSchema, type NetworkSpec } from "@ecf/contracts";
import { PlatformNetworkConfigSchema, resolvePolicy, validateNetworkSpec } from "../src/policy.ts";

const PLATFORM = {
  platformEndpoints: ["control.ecf.internal"],
  proxyEndpoints: {
    npm: ["npm.ecf.internal"],
    pypi: ["pypi.ecf.internal"],
    maven: ["maven.ecf.internal"],
    git: ["git.ecf.internal"],
    os: ["mirrors.cloud.aliyuncs.com"],
  },
  ossEndpoints: ["*.oss-cn-hangzhou-internal.aliyuncs.com"],
  acrEndpoints: ["registry.*.aliyuncs.com"],
  internalCidrs: ["10.0.0.0/8"],
  blockedHighRisk: ["*.known-bad.example"],
  registeredSources: ["deps.partner.example.org"],
};

function spec(input: Partial<NetworkSpec>): NetworkSpec {
  return NetworkSpecSchema.parse(input);
}

function expectValidation(fn: () => unknown, messagePart: string): void {
  try {
    fn();
    throw new Error("expected resolvePolicy/validateNetworkSpec to throw");
  } catch (error) {
    expect(error).toBeInstanceOf(EcfError);
    expect((error as EcfError).code).toBe("validation");
    expect((error as EcfError).message).toContain(messagePart);
  }
}

describe("resolvePolicy happy paths", () => {
  it("returns a compiled policy + ready classifier for the default class (registries)", () => {
    const { policy, classifier } = resolvePolicy(spec({}), PLATFORM);
    expect(policy.egress_class).toBe("registries"); // §10.4 default
    expect(policy.allowed_categories).toContain("npm_proxy");
    expect(policy.allowed_categories).not.toContain("internet");
    expect(policy.blocked_endpoints).toEqual([
      "100.100.100.200",
      "169.254.169.254",
      "169.254.0.23",
      "fd00:ec2::254",
    ]);
    // classifier is wired from the platform topology
    expect(classifier.classify("npm.ecf.internal")).toBe("npm_proxy");
    expect(classifier.classify("control.ecf.internal")).toBe("platform");
    expect(classifier.classify("bucket.oss-cn-hangzhou-internal.aliyuncs.com")).toBe("oss");
    expect(classifier.classify("registry.cn-hangzhou.aliyuncs.com")).toBe("acr");
    expect(classifier.classify("mirrors.cloud.aliyuncs.com")).toBe("os_mirror");
    expect(classifier.classify("deps.partner.example.org")).toBe("registered_dependency_source");
    expect(classifier.classify("10.7.7.7")).toBe("provider_internal");
    expect(classifier.classify("x.known-bad.example")).toBe("blocked");
  });

  it("carries the job allowlist into the classifier for class allowlist", () => {
    const { policy, classifier } = resolvePolicy(
      spec({ egress_class: "allowlist", allowlist: ["*.vendor.com"] }),
      PLATFORM,
    );
    expect(policy.allowed_domains).toEqual(["*.vendor.com"]);
    expect(classifier.classify("api.vendor.com")).toBe("allowlisted");
    expect(classifier.classifyWithClass("api.vendor.com", "allowlist").allowed).toBe(true);
    expect(classifier.classifyWithClass("example.org", "allowlist").allowed).toBe(false);
  });

  it("accepts class none without budgets and internet with full budgets", () => {
    const none = resolvePolicy(spec({ egress_class: "none" }), PLATFORM);
    expect(none.policy.allowed_categories).toEqual([]);
    const internet = resolvePolicy(
      spec({ egress_class: "internet", max_mbps: 50, max_external_bytes: "2GiB", max_external_cost: 5 }),
      PLATFORM,
    );
    expect(internet.policy.allowed_categories).toContain("internet");
    expect(internet.policy.max_mbps).toBe(50);
    expect(internet.policy.max_external_bytes).toBe(2 * 1024 ** 3);
    expect(internet.policy.max_external_cost).toBe(5);
  });

  it("parses a platform config with all defaults", () => {
    const cfg = PlatformNetworkConfigSchema.parse({});
    expect(cfg.platformEndpoints).toEqual([]);
    expect(cfg.proxyEndpoints).toEqual({ npm: [], pypi: [], maven: [], git: [], os: [] });
    const { policy } = resolvePolicy(spec({}), undefined);
    expect(policy.egress_class).toBe("registries");
  });
});

describe("resolvePolicy validation (§10.4/§10.5)", () => {
  it("rejects class allowlist with an empty allowlist", () => {
    expectValidation(() => resolvePolicy(spec({ egress_class: "allowlist" }), PLATFORM), "allowlist");
    expectValidation(
      () => resolvePolicy(spec({ egress_class: "allowlist", allowlist: [] }), PLATFORM),
      "non-empty",
    );
  });

  it("rejects class none combined with an external budget (contradiction)", () => {
    expectValidation(
      () => resolvePolicy(spec({ egress_class: "none", max_external_bytes: "1GiB" }), PLATFORM),
      "contradicts",
    );
    expectValidation(
      () => resolvePolicy(spec({ egress_class: "none", max_external_bytes: 1 }), PLATFORM),
      "contradicts",
    );
    expectValidation(
      () => resolvePolicy(spec({ egress_class: "none", max_external_cost: 0.5 }), PLATFORM),
      "contradicts",
    );
    // 0 bytes / 0 cost is not a contradiction
    expect(() => resolvePolicy(spec({ egress_class: "none", max_external_bytes: 0 }), PLATFORM)).not.toThrow();
  });

  it("rejects class internet without rate AND byte/cost limits (必须限速限字节限成本)", () => {
    expectValidation(() => resolvePolicy(spec({ egress_class: "internet" }), PLATFORM), "max_mbps");
    expectValidation(
      () => resolvePolicy(spec({ egress_class: "internet", max_external_bytes: "1GiB" }), PLATFORM),
      "max_mbps",
    );
    expectValidation(
      () => resolvePolicy(spec({ egress_class: "internet", max_mbps: 100 }), PLATFORM),
      "max_external_bytes",
    );
    // each of bytes OR cost completes the requirement
    expect(() =>
      resolvePolicy(spec({ egress_class: "internet", max_mbps: 100, max_external_cost: 2 }), PLATFORM),
    ).not.toThrow();
    expect(() =>
      resolvePolicy(spec({ egress_class: "internet", max_mbps: 100, max_external_bytes: 5000 }), PLATFORM),
    ).not.toThrow();
  });

  it("validateNetworkSpec is exported for standalone use (control plane admission)", () => {
    expect(() => validateNetworkSpec(spec({ egress_class: "registries" }))).not.toThrow();
    expectValidation(() => validateNetworkSpec(spec({ egress_class: "allowlist" })), "allowlist");
  });
});

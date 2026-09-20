/**
 * Destination classification tests (§10.2/§10.4/§16.6).
 */
import { describe, expect, it } from "vitest";
import { METADATA_ENDPOINTS, NetworkSpecSchema } from "@ecf/contracts";
import {
  DestinationClassifier,
  hostMatchesPattern,
  isMetadataEndpoint,
  normalizeHost,
  type ClassifierConfigInput,
} from "../src/classifier.ts";
import { ipv4InCidr, normalizeIpv6 } from "../src/cidr.ts";

const CONFIG: ClassifierConfigInput = {
  platformEndpoints: ["control.ecf.internal", "logs.ecf.internal"],
  ossEndpoints: ["*.oss-cn-hangzhou-internal.aliyuncs.com", "oss-*-internal.aliyuncs.com"],
  acrEndpoints: ["registry.*.aliyuncs.com", "*-registry-vpc.cn-hangzhou.cr.aliyuncs.com"],
  npmProxy: ["npm.ecf.internal"],
  pypiProxy: ["pypi.ecf.internal"],
  mavenProxy: ["maven.ecf.internal"],
  gitMirror: ["git.ecf.internal"],
  osMirror: ["mirrors.cloud.aliyuncs.com"],
  registeredSources: ["deps.partner.example.org"],
  internalCidrs: ["10.0.0.0/8", "172.16.0.0/12"],
  blockedHighRisk: ["*.known-bad.example"],
};

const classifier = new DestinationClassifier(CONFIG);

describe("DestinationClassifier.classify", () => {
  it("maps dependency proxy hosts to their proxy categories (§10.6)", () => {
    expect(classifier.classify("npm.ecf.internal")).toBe("npm_proxy");
    expect(classifier.classify("pypi.ecf.internal")).toBe("pypi_proxy");
    expect(classifier.classify("maven.ecf.internal")).toBe("maven_proxy");
    expect(classifier.classify("git.ecf.internal")).toBe("git_mirror");
    expect(classifier.classify("mirrors.cloud.aliyuncs.com")).toBe("os_mirror");
    expect(classifier.classify("deps.partner.example.org")).toBe("registered_dependency_source");
  });

  it("maps OSS internal endpoints (incl. mid-label glob) to oss (§10.3)", () => {
    expect(classifier.classify("bucket.oss-cn-hangzhou-internal.aliyuncs.com")).toBe("oss");
    expect(classifier.classify("oss-cn-beijing-internal.aliyuncs.com")).toBe("oss");
    expect(classifier.classify("oss-cn-hangzhou.aliyuncs.com")).toBe("internet"); // public form not internal
  });

  it("maps ACR endpoint forms to acr", () => {
    expect(classifier.classify("registry.cn-hangzhou.aliyuncs.com")).toBe("acr");
    expect(classifier.classify("foo-registry-vpc.cn-hangzhou.cr.aliyuncs.com")).toBe("acr");
  });

  it("maps platform endpoints to platform", () => {
    expect(classifier.classify("control.ecf.internal")).toBe("platform");
    expect(classifier.classify("logs.ecf.internal")).toBe("platform");
  });

  it("maps VPC IPs to provider_internal and public IPs to internet", () => {
    expect(classifier.classify("10.1.2.3")).toBe("provider_internal");
    expect(classifier.classify("172.16.5.5")).toBe("provider_internal");
    expect(classifier.classify("172.32.0.1")).toBe("internet"); // outside 172.16/12
    expect(classifier.classify("8.8.8.8")).toBe("internet");
  });

  it("blocks ALL metadata endpoints even when explicitly allowlisted (§16.6, non-overridable)", () => {
    // Malicious config + malicious job spec both allowlisting metadata IPs.
    const evil = new DestinationClassifier({
      allowlist: [...METADATA_ENDPOINTS],
      internalCidrs: ["169.254.0.0/16", "100.100.100.200/32"],
    });
    const evilSpec = { allowlist: [...METADATA_ENDPOINTS] };
    for (const endpoint of METADATA_ENDPOINTS) {
      expect(evil.classify(endpoint)).toBe("blocked");
      const decision = evil.classifyWithClass(endpoint, "internet", evilSpec);
      expect(decision.category).toBe("blocked");
      expect(decision.allowed).toBe(false);
    }
    // The frozen list itself.
    expect(classifier.classify("100.100.100.200")).toBe("blocked");
    expect(classifier.classify("169.254.169.254")).toBe("blocked");
    expect(classifier.classify("169.254.0.23")).toBe("blocked");
    expect(classifier.classify("fd00:ec2::254")).toBe("blocked");
  });

  it("blocks IPv6 metadata in alternate textual forms (§16.6)", () => {
    expect(classifier.classify("FD00:EC2::254")).toBe("blocked");
    expect(classifier.classify("fd00:ec2:0:0:0:0:0:254")).toBe("blocked");
    expect(classifier.classify("[fd00:ec2::254]")).toBe("blocked");
    expect(isMetadataEndpoint("2001:db8::1")).toBe(false);
  });

  it("classifies non-metadata IPv6 literals as internet", () => {
    expect(classifier.classify("2001:db8::1")).toBe("internet");
    expect(classifier.classify("[2606:4700:4700::1111]")).toBe("internet");
  });

  it("blocks high-risk destinations in every class (§10.4)", () => {
    expect(classifier.classify("malware.known-bad.example")).toBe("blocked");
    const decision = classifier.classifyWithClass("malware.known-bad.example", "internet");
    expect(decision.allowed).toBe(false);
    expect(decision.category).toBe("blocked");
  });

  it("classifies unknown public hosts as internet", () => {
    expect(classifier.classify("random-blog.com")).toBe("internet");
    expect(classifier.classify("sub.deep.unknown.org")).toBe("internet");
  });

  it("normalizes case, trailing dots, ports and IPv6 brackets", () => {
    expect(classifier.classify("NPM.ECF.INTERNAL")).toBe("npm_proxy");
    expect(classifier.classify("npm.ecf.internal.")).toBe("npm_proxy");
    expect(normalizeHost("npm.ecf.internal:8080")).toBe("npm.ecf.internal");
    expect(normalizeHost("[fd00:ec2::254]:443")).toBe("fd00:ec2::254");
  });

  it("supports config-level allowlist with wildcard suffix matching", () => {
    const withAllow = new DestinationClassifier({ allowlist: ["*.example.com", "exact.test"] });
    expect(withAllow.classify("app.example.com")).toBe("allowlisted");
    expect(withAllow.classify("a.b.example.com")).toBe("allowlisted"); // any depth
    expect(withAllow.classify("example.com")).toBe("allowlisted"); // apex included (squid semantics)
    expect(withAllow.classify("exact.test")).toBe("allowlisted");
    expect(withAllow.classify("notexample.com")).toBe("internet"); // non-match
    expect(withAllow.classify("example.org")).toBe("internet"); // non-match
  });
});

describe("hostMatchesPattern / ipv4InCidr / normalizeIpv6", () => {
  it("matches exact hosts and *.suffix wildcards", () => {
    expect(hostMatchesPattern("a.example.com", "*.example.com")).toBe(true);
    expect(hostMatchesPattern("example.com", "*.example.com")).toBe(true);
    expect(hostMatchesPattern("evil.com", "*.example.com")).toBe(false);
    expect(hostMatchesPattern("xexample.com", "*.example.com")).toBe(false);
    expect(hostMatchesPattern("npm.ecf.internal", "npm.ecf.internal")).toBe(true);
    expect(hostMatchesPattern("npmxecf.internal", "npm.ecf.internal")).toBe(false); // dot escaped
  });

  it("matches IPv4 CIDRs at boundaries", () => {
    expect(ipv4InCidr("10.0.0.0", "10.0.0.0/8")).toBe(true);
    expect(ipv4InCidr("10.255.255.255", "10.0.0.0/8")).toBe(true);
    expect(ipv4InCidr("11.0.0.0", "10.0.0.0/8")).toBe(false);
    expect(ipv4InCidr("192.168.1.1", "192.168.1.1/32")).toBe(true);
    expect(ipv4InCidr("192.168.1.2", "192.168.1.1/32")).toBe(false);
    expect(ipv4InCidr("1.2.3.4", "0.0.0.0/0")).toBe(true);
    expect(ipv4InCidr("1.2.3.4", "garbage")).toBe(false); // never fails open
    expect(ipv4InCidr("999.1.1.1", "10.0.0.0/8")).toBe(false);
  });

  it("canonicalizes IPv6 per RFC 5952", () => {
    expect(normalizeIpv6("FD00:EC2:0000:0000:0000:0000:0000:0254")).toBe("fd00:ec2::254");
    expect(normalizeIpv6("2001:db8::1")).toBe("2001:db8::1");
    expect(normalizeIpv6("not-ipv6")).toBeNull();
    expect(normalizeIpv6("1:2:3")).toBeNull();
  });
});

describe("DestinationClassifier.classifyWithClass (§10.4)", () => {
  const spec = (allowlist: string[]) => NetworkSpecSchema.parse({ egress_class: "allowlist", allowlist });

  it("registries: allows proxies/registries/internal, denies arbitrary internet", () => {
    const npm = classifier.classifyWithClass("npm.ecf.internal", "registries");
    expect(npm.category).toBe("npm_proxy");
    expect(npm.allowed).toBe(true);

    const acr = classifier.classifyWithClass("registry.cn-hangzhou.aliyuncs.com", "registries");
    expect(acr.allowed).toBe(true);

    const web = classifier.classifyWithClass("example.com", "registries");
    expect(web.category).toBe("internet");
    expect(web.allowed).toBe(false);
    expect(web.reason).toContain("registries");
  });

  it("allowlist: allows declared domains (exact + wildcard), denies undeclared", () => {
    const declared = classifier.classifyWithClass("api.vendor.com", "allowlist", spec(["*.vendor.com", "api.vendor.com"]));
    expect(declared.category).toBe("allowlisted");
    expect(declared.allowed).toBe(true);

    const deep = classifier.classifyWithClass("eu.api.vendor.com", "allowlist", spec(["*.vendor.com"]));
    expect(deep.category).toBe("allowlisted");
    expect(deep.allowed).toBe(true);

    const undeclared = classifier.classifyWithClass("example.org", "allowlist", spec(["*.vendor.com"]));
    expect(undeclared.category).toBe("internet");
    expect(undeclared.allowed).toBe(false);
    expect(undeclared.reason).toBeDefined();

    // registries-scope categories remain allowed under allowlist class
    expect(classifier.classifyWithClass("npm.ecf.internal", "allowlist", spec(["*.vendor.com"])).allowed).toBe(true);
  });

  it("internal: only platform + provider_internal", () => {
    expect(classifier.classifyWithClass("control.ecf.internal", "internal").allowed).toBe(true);
    expect(classifier.classifyWithClass("10.9.9.9", "internal").allowed).toBe(true);
    expect(classifier.classifyWithClass("npm.ecf.internal", "internal").allowed).toBe(false);
    expect(classifier.classifyWithClass("bucket.oss-cn-hangzhou-internal.aliyuncs.com", "internal").allowed).toBe(false);
  });

  it("none: denies everything", () => {
    for (const host of ["control.ecf.internal", "npm.ecf.internal", "10.0.0.1", "example.com", "169.254.169.254"]) {
      const decision = classifier.classifyWithClass(host, "none", spec([host]));
      expect(decision.allowed).toBe(false);
    }
  });

  it("internet: allows everything except blocked (metadata + high-risk)", () => {
    expect(classifier.classifyWithClass("example.com", "internet").allowed).toBe(true);
    expect(classifier.classifyWithClass("npm.ecf.internal", "internet").allowed).toBe(true);
    const meta = classifier.classifyWithClass("169.254.169.254", "internet");
    expect(meta.allowed).toBe(false);
    expect(meta.reason).toContain("metadata");
    expect(classifier.classifyWithClass("x.known-bad.example", "internet").allowed).toBe(false);
  });
});

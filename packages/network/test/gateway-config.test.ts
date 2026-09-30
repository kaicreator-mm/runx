/**
 * Gateway/worker config generator tests (§10.2 duties, §16.6 metadata drops,
 * §10.5 delay pools, §10.6 proxy/cache config, §12 bootstrap). Deterministic
 * output — pinned with snapshots.
 */
import { describe, expect, it } from "vitest";
import { METADATA_ENDPOINTS, NetworkSpecSchema, compileEgressPolicy } from "@ecf/contracts";
import {
  generateGitConfig,
  generateMavenSettings,
  generateNftWorkerRules,
  generateSquidConf,
  generateUserDataBootstrap,
  generateWorkerEnv,
} from "../src/gateway-config.ts";
import type { ClassifierConfigInput } from "../src/classifier.ts";

const ENDPOINTS: ClassifierConfigInput = {
  platformEndpoints: ["control.ecf.internal", "logs.ecf.internal"],
  ossEndpoints: ["*.oss-cn-hangzhou-internal.aliyuncs.com"],
  acrEndpoints: ["registry.*.aliyuncs.com"],
  npmProxy: ["npm.ecf.internal"],
  pypiProxy: ["pypi.ecf.internal"],
  mavenProxy: ["maven.ecf.internal"],
  gitMirror: ["git.ecf.internal"],
  osMirror: ["mirrors.cloud.aliyuncs.com"],
  registeredSources: ["deps.partner.example.org"],
  internalCidrs: ["10.0.0.0/8", "172.16.0.0/12"],
  blockedHighRisk: ["*.known-bad.example", "phishing.test"],
};

const registriesPolicy = compileEgressPolicy(
  NetworkSpecSchema.parse({ egress_class: "registries", max_mbps: 100 }),
);
const internetPolicy = compileEgressPolicy(
  NetworkSpecSchema.parse({
    egress_class: "internet",
    max_mbps: 200,
    max_external_bytes: "10GiB",
    budget_action: "terminate",
  }),
);
const allowlistPolicy = compileEgressPolicy(
  NetworkSpecSchema.parse({ egress_class: "allowlist", allowlist: ["*.vendor.com", "api.example.org"] }),
);

describe("generateSquidConf", () => {
  it("denies metadata BEFORE any allow rule (§16.6 ordering)", () => {
    const conf = generateSquidConf(registriesPolicy, ENDPOINTS);
    const metadataDeny = conf.indexOf("http_access deny ecf_metadata");
    const firstAllow = conf.indexOf("http_access allow");
    expect(metadataDeny).toBeGreaterThan(-1);
    expect(firstAllow).toBeGreaterThan(-1);
    expect(metadataDeny).toBeLessThan(firstAllow);
    for (const endpoint of METADATA_ENDPOINTS) {
      expect(conf).toContain(endpoint);
      // every metadata endpoint is inside the deny acl, with an explicit mask
      expect(conf.indexOf(endpoint)).toBeLessThan(firstAllow);
    }
    expect(conf).toContain("acl ecf_metadata dst 100.100.100.200/32 169.254.169.254/32 169.254.0.23/32 fd00:ec2::254/128");
  });

  it("denies the high-risk blocklist before allows and defaults to deny all (§10.4)", () => {
    const conf = generateSquidConf(registriesPolicy, ENDPOINTS);
    const highRiskDeny = conf.indexOf("http_access deny ecf_high_risk");
    expect(highRiskDeny).toBeGreaterThan(-1);
    expect(highRiskDeny).toBeLessThan(conf.indexOf("http_access allow"));
    expect(conf).toContain("phishing.test");
    expect(conf.trimEnd().endsWith("maximum_object_size 512 MB")).toBe(true);
    const denyAll = conf.indexOf("http_access deny all");
    expect(denyAll).toBeGreaterThan(conf.lastIndexOf("http_access allow"));
  });

  it("emits dstdomain ACLs per allowed category with squid wildcard semantics", () => {
    const conf = generateSquidConf(registriesPolicy, ENDPOINTS);
    expect(conf).toContain("acl ecf_npm_proxy dstdomain npm.ecf.internal");
    expect(conf).toContain("acl ecf_platform dstdomain control.ecf.internal logs.ecf.internal");
    expect(conf).toContain("acl ecf_oss dstdomain .oss-cn-hangzhou-internal.aliyuncs.com");
    // mid-label globs become anchored dstdom_regex ACLs
    expect(conf).toContain("acl ecf_acr_re dstdom_regex");
    expect(conf).toMatch(/acl ecf_acr_re dstdom_regex \^registry\\\.\[\^\.\]\*\\\.aliyuncs\\\.com\$/);
    expect(conf).toContain("http_access allow ecf_npm_proxy");
    expect(conf).toContain("acl ecf_provider_internal dst 10.0.0.0/8 172.16.0.0/12");
    // registries class must NOT allow plain internet
    expect(conf).not.toContain("http_access allow all");
  });

  it("emits allowlist ACLs for class allowlist (§10.4)", () => {
    const conf = generateSquidConf(allowlistPolicy, ENDPOINTS);
    expect(conf).toContain("acl ecf_allowlisted dstdomain .vendor.com api.example.org");
    expect(conf).toContain("http_access allow ecf_allowlisted");
    expect(conf).not.toContain("http_access allow all");
  });

  it("allows non-blocked traffic for class internet, still behind metadata deny", () => {
    const conf = generateSquidConf(internetPolicy, ENDPOINTS);
    const allowAll = conf.indexOf("http_access allow all");
    expect(allowAll).toBeGreaterThan(-1);
    expect(conf.indexOf("http_access deny ecf_metadata")).toBeLessThan(allowAll);
    expect(conf.indexOf("http_access deny ecf_high_risk")).toBeLessThan(allowAll);
  });

  it("adds a delay pool iff max_mbps is set (§10.5 rate limit)", () => {
    const conf = generateSquidConf(registriesPolicy, ENDPOINTS);
    expect(conf).toContain("delay_pools 1");
    expect(conf).toContain("delay_class 1 1");
    // 100 mbps → 100*1e6/8 = 12_500_000 bytes/sec
    expect(conf).toContain("delay_parameters 1 12500000/12500000");

    const unlimited = compileEgressPolicy(NetworkSpecSchema.parse({ egress_class: "registries" }));
    expect(generateSquidConf(unlimited, ENDPOINTS)).not.toContain("delay_pools");
  });

  it("documents byte accounting via %<st and configures the cache (§10.2/§10.6)", () => {
    const conf = generateSquidConf(registriesPolicy, ENDPOINTS, {
      listenPort: 8080,
      cacheDir: "/srv/cache",
      maxObjectSize: "1 GB",
    });
    expect(conf).toContain("http_port 8080");
    expect(conf).toContain("%<st");
    expect(conf).toContain("logformat ecf_accounting");
    expect(conf).toContain("access_log /var/log/squid/ecf-accounting.log ecf_accounting");
    expect(conf).toContain("cache_dir ufs /srv/cache 10240 16 256");
    expect(conf).toContain("maximum_object_size 1 GB");
  });

  it("is deterministic and snapshot-stable", () => {
    const a = generateSquidConf(registriesPolicy, ENDPOINTS);
    const b = generateSquidConf(registriesPolicy, ENDPOINTS);
    expect(a).toBe(b);
    expect(a).toMatchSnapshot();
    expect(generateSquidConf(internetPolicy, ENDPOINTS)).toMatchSnapshot();
    expect(generateSquidConf(allowlistPolicy, ENDPOINTS)).toMatchSnapshot();
  });
});

describe("generateNftWorkerRules", () => {
  const opts = {
    vpcCidr: "10.0.0.0/16",
    gatewayIp: "10.0.9.9",
    internalCidrs: ["100.64.0.0/10", "172.16.0.0/12"],
    dnsServers: ["100.100.2.136", "100.100.2.138"],
  };

  it("defaults to deny (policy drop) with explicit exceptions (§10.1)", () => {
    const rules = generateNftWorkerRules(opts);
    expect(rules).toContain("flush ruleset");
    expect(rules).toContain("type filter hook output priority filter; policy drop;");
    expect(rules).toContain("ct state established,related accept");
    expect(rules).toContain("ip daddr 10.0.0.0/16 counter accept"); // VPC
    expect(rules).toContain("ip daddr 100.64.0.0/10 counter accept"); // internal
    expect(rules).toContain("ip daddr 10.0.9.9 counter accept"); // gateway = only external path
    expect(rules).toContain("ip daddr 100.100.2.136 udp dport 53 counter accept"); // provider DNS
    expect(rules).toContain("ip daddr 100.100.2.138 tcp dport 53 counter accept");
    expect(rules.trimEnd().endsWith("counter drop\n    }\n}")).toBe(true);
  });

  it("explicitly drops all four metadata endpoints BEFORE any accept (§16.6)", () => {
    const rules = generateNftWorkerRules(opts);
    const firstAccept = rules.indexOf("counter accept");
    for (const endpoint of METADATA_ENDPOINTS) {
      const dropIdx = rules.indexOf(`daddr ${endpoint} counter drop`);
      expect(dropIdx).toBeGreaterThan(-1);
      expect(dropIdx).toBeLessThan(firstAccept);
    }
    expect(rules).toContain("ip daddr 100.100.100.200 counter drop");
    expect(rules).toContain("ip daddr 169.254.169.254 counter drop");
    expect(rules).toContain("ip daddr 169.254.0.23 counter drop");
    expect(rules).toContain("ip6 daddr fd00:ec2::254 counter drop");
  });

  it("validates required inputs", () => {
    expect(() => generateNftWorkerRules({ vpcCidr: "", gatewayIp: "10.0.0.1" })).toThrow(/vpcCidr/);
    expect(() => generateNftWorkerRules({ vpcCidr: "10.0.0.0/16", gatewayIp: " " })).toThrow(/gatewayIp/);
  });

  it("is deterministic and snapshot-stable", () => {
    const rules = generateNftWorkerRules(opts);
    expect(rules).toBe(generateNftWorkerRules(opts));
    expect(rules).toMatchSnapshot();
  });
});

describe("generateWorkerEnv", () => {
  const env = generateWorkerEnv(ENDPOINTS, "http://10.0.9.9:3128", { goproxy: "https://goproxy.ecf.internal" });

  it("routes everything through the gateway except internal endpoints (§10.3)", () => {
    expect(env.HTTP_PROXY).toBe("http://10.0.9.9:3128");
    expect(env.HTTPS_PROXY).toBe("http://10.0.9.9:3128");
    expect(env.http_proxy).toBe("http://10.0.9.9:3128");
    expect(env.https_proxy).toBe("http://10.0.9.9:3128");
    const noProxy = env.NO_PROXY ?? "";
    expect(noProxy).toContain("localhost");
    expect(noProxy).toContain("127.0.0.1");
    expect(noProxy).toContain("10.0.0.0/8"); // internal CIDRs bypass the proxy
    expect(noProxy).toContain("172.16.0.0/12");
    expect(noProxy).toContain("control.ecf.internal"); // platform endpoints
    expect(noProxy).toContain(".oss-cn-hangzhou-internal.aliyuncs.com"); // OSS internal (wildcard → suffix)
    expect(env.no_proxy).toBe(noProxy);
  });

  it("points package managers at the platform proxies (§10.6)", () => {
    expect(env.NPM_CONFIG_REGISTRY).toBe("https://npm.ecf.internal/");
    expect(env.PIP_INDEX_URL).toBe("https://pypi.ecf.internal/simple");
    expect(env.MAVEN_ARGS).toBe("-s /etc/ecf/maven-settings.xml");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/etc/ecf/gitconfig");
    expect(env.GOTOOLCHAIN).toBe("local");
    expect(env.GOPROXY).toBe("https://goproxy.ecf.internal");
  });

  it("omits package-manager vars when no proxy endpoints are configured", () => {
    const bare = generateWorkerEnv({}, "http://gw:3128");
    expect(bare.NPM_CONFIG_REGISTRY).toBeUndefined();
    expect(bare.PIP_INDEX_URL).toBeUndefined();
    expect(bare.MAVEN_ARGS).toBeUndefined();
    expect(bare.GIT_CONFIG_GLOBAL).toBeUndefined();
    expect(bare.GOPROXY).toBeUndefined();
    expect(bare.NO_PROXY).toBe("localhost,127.0.0.1,::1");
  });

  it("is snapshot-stable", () => {
    expect(env).toMatchSnapshot();
  });
});

describe("generateMavenSettings / generateGitConfig", () => {
  it("emits well-formed settings.xml mirroring all external repos", () => {
    const xml = generateMavenSettings("https://maven.ecf.internal/repository/public/");
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain("<mirrors>");
    expect(xml).toContain("<mirror>");
    expect(xml).toContain("<id>ecf-mirror</id>");
    expect(xml).toContain("<mirrorOf>external:*</mirrorOf>");
    expect(xml).toContain("<url>https://maven.ecf.internal/repository/public/</url>");
    expect(xml.trimEnd().endsWith("</settings>")).toBe(true);
    // balanced tags (rough well-formedness)
    for (const tag of ["settings", "mirrors", "mirror", "id", "url"]) {
      const open = xml.match(new RegExp(`<${tag}[ >]`, "g"))?.length ?? 0;
      const close = xml.match(new RegExp(`</${tag}>`, "g"))?.length ?? 0;
      expect(open).toBe(close);
    }
    expect(() => generateMavenSettings("  ")).toThrow(/mirrorUrl/);
  });

  it("emits a git insteadOf config for the common forges", () => {
    const cfg = generateGitConfig("https://git.ecf.internal/");
    expect(cfg).toContain('[url "https://git.ecf.internal/"]');
    expect(cfg).toContain("insteadOf = https://github.com/");
    expect(cfg).toContain("insteadOf = https://gitlab.com/");
    expect(cfg).toContain("insteadOf = https://bitbucket.org/");
    const custom = generateGitConfig("https://m/", ["https://gitee.com/"]);
    expect(custom).toContain("insteadOf = https://gitee.com/");
    expect(custom).not.toContain("github.com");
    expect(() => generateGitConfig("")).toThrow(/mirrorUrl/);
  });
});

describe("generateUserDataBootstrap", () => {
  const env = generateWorkerEnv(ENDPOINTS, "http://10.0.9.9:3128");
  const nftRules = generateNftWorkerRules({ vpcCidr: "10.0.0.0/16", gatewayIp: "10.0.9.9" });
  const userData = generateUserDataBootstrap({
    nftRules,
    env,
    mavenSettings: generateMavenSettings("https://maven.ecf.internal/"),
    gitConfig: generateGitConfig("https://git.ecf.internal/"),
  });

  it("applies the nft firewall and environment (§12 integration point)", () => {
    expect(userData.startsWith("#!/bin/bash")).toBe(true);
    expect(userData).toContain("set -euo pipefail");
    expect(userData).toContain("cat > /etc/ecf/nft-worker.nft <<'ECF_NFT_EOF'");
    expect(userData).toContain("nft -f /etc/ecf/nft-worker.nft");
    expect(userData).toContain("policy drop;"); // firewall body embedded verbatim
    expect(userData).toContain("cat > /etc/profile.d/ecf-env.sh <<'ECF_ENV_EOF'");
    expect(userData).toContain('export HTTP_PROXY="http://10.0.9.9:3128"');
    expect(userData).toContain("cat > /etc/ecf/maven-settings.xml <<'ECF_MAVEN_EOF'");
    expect(userData).toContain("cat > /etc/ecf/gitconfig <<'ECF_GIT_EOF'");
  });

  it("includes the CA install placeholder by default and real install when provided", () => {
    expect(userData).toContain("#   update-ca-certificates"); // placeholder
    const withCa = generateUserDataBootstrap({ nftRules, env, caCertPem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n" });
    expect(withCa).toContain("cat > /etc/ecf/ca/ecf-proxy-ca.pem <<'ECF_CA_EOF'");
    expect(withCa).toContain("cp /etc/ecf/ca/ecf-proxy-ca.pem /usr/local/share/ca-certificates/ecf-proxy-ca.crt");
    expect(withCa).toContain("update-ca-certificates");
  });

  it("refuses content that could break out of its heredoc", () => {
    expect(() =>
      generateUserDataBootstrap({ nftRules: "ECF_NFT_EOF\nrm -rf /", env }),
    ).toThrow(/heredoc delimiter/);
  });

  it("is snapshot-stable", () => {
    expect(userData).toMatchSnapshot();
  });
});

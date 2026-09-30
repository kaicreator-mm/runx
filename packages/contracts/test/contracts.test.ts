import { describe, expect, it } from "vitest";
import {
  canAutoRetry,
  canTransitionJob,
  canTransitionLease,
  categoryAllowedByClass,
  deterministicAcquireToken,
  estimateNetworkCost,
  evaluateNetworkBudget,
  fixedPoolHourlyCost,
  formatBytes,
  isManagedBy,
  isStaleEpoch,
  JobSpecSchema,
  managedLabels,
  nodeHasCapacity,
  offerSatisfies,
  parseBytes,
  poolNodeToOffer,
  rankOffers,
  rerunFactor,
  releaseSucceeded,
  signAgentToken,
  sanitizeErrorText,
  sshPortFor,
  specHash,
  verifyAgentToken,
  FixedPoolNodeSchema,
  ComputeOfferSchema,
  ComputeRequirementSchema,
  nowIso,
} from "../src/index.ts";
import type { ComputeOffer, ComputeRequirement, JobSpec, NetworkSpec, NetworkUsage } from "../src/index.ts";

function makeOffer(overrides: Partial<ComputeOffer> = {}): ComputeOffer {
  return ComputeOfferSchema.parse({
    offer_id: "offer-1",
    provider: "fake",
    region: "fake-east",
    zone: "fake-east-a",
    resource_class: "elastic",
    instance_type: "fake.c1.xlarge",
    vcpu: 4,
    memory_gib: 8,
    arch: "x86_64",
    billing: "spot",
    price_per_hour: 0.16,
    currency: "CNY",
    interruption_rate: 0.05,
    protection_seconds: 3600,
    fetched_at: nowIso(),
    ...overrides,
  });
}

function makeReq(overrides: Partial<ComputeRequirement> = {}): ComputeRequirement {
  return ComputeRequirementSchema.parse({ cpu: 4, memory_gib: 8, max_seconds: 1800, ...overrides });
}

const baseSpec = {
  job: { idempotency_key: "k1" },
  compute: { cpu: 4, memory_gib: 8, max_seconds: 1800 },
  runtime: { image: "registry.internal/example/node", digest: `sha256:${"a".repeat(64)}` },
  execution: { command: ["pnpm", "test"], timeout_seconds: 900 },
};

describe("common", () => {
  it("parses and formats byte sizes", () => {
    expect(parseBytes("200MiB")).toBe(200 * 1024 * 1024);
    expect(parseBytes("1GiB")).toBe(1024 ** 3);
    expect(parseBytes(42)).toBe(42);
    expect(formatBytes(1024)).toBe("1.00KiB");
  });

  it("produces stable deterministic acquire tokens (§17.1, AC8)", () => {
    const a = deterministicAcquireToken("lease-1", 1);
    const b = deterministicAcquireToken("lease-1", 1);
    const c = deterministicAcquireToken("lease-1", 2);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("manages resource labels (§17.2, §17.5)", () => {
    const labels = managedLabels({ deployment: "prod", leaseId: "l1" });
    expect(labels["ecf:managed"]).toBe("true");
    expect(isManagedBy(labels, "prod")).toBe(true);
    expect(isManagedBy(labels, "staging")).toBe(false);
    expect(isManagedBy(undefined, "prod")).toBe(false);
  });

  it("hashes specs canonically", () => {
    expect(specHash({ a: 1, b: 2 })).toBe(specHash({ b: 2, a: 1 }));
    expect(specHash({ a: 1 })).not.toBe(specHash({ a: 2 }));
  });
});

describe("compute", () => {
  it("matches offers to requirements", () => {
    expect(offerSatisfies(makeOffer(), makeReq())).toBe(true);
    expect(offerSatisfies(makeOffer({ vcpu: 2 }), makeReq())).toBe(false);
    expect(offerSatisfies(makeOffer({ arch: "arm64" }), makeReq())).toBe(false);
    expect(offerSatisfies(makeOffer({ billing: "on_demand" }), makeReq())).toBe(true);
    // non-interruptible jobs must not land on spot (§8.4)
    expect(offerSatisfies(makeOffer(), makeReq({ interruptible: false }))).toBe(false);
    // fixed pool offers bypass billing preference (P4)
    expect(offerSatisfies(makeOffer({ billing: "fixed", resource_class: "fixed_pool" }), makeReq())).toBe(true);
    // capability filter
    expect(offerSatisfies(makeOffer(), makeReq({ capabilities: ["kvm"] }))).toBe(false);
    expect(offerSatisfies(makeOffer({ capabilities: ["kvm"] }), makeReq({ capabilities: ["kvm"] }))).toBe(true);
    // interruption rate ceiling
    expect(offerSatisfies(makeOffer({ interruption_rate: 0.5 }), makeReq({ max_interruption_rate: 0.1 }))).toBe(false);
  });

  it("enforces isolation matching (§7.1, §16.5)", () => {
    expect(offerSatisfies(makeOffer({ isolation: "vm" }), makeReq())).toBe(true);
    expect(offerSatisfies(makeOffer({ isolation: "trusted_pool" }), makeReq())).toBe(true);
    expect(offerSatisfies(makeOffer({ isolation: "container" }), makeReq())).toBe(false);
    expect(offerSatisfies(makeOffer({ isolation: "container" }), makeReq({ isolation: "container" }))).toBe(true);
    expect(offerSatisfies(makeOffer({ isolation: "vm" }), makeReq({ isolation: "vm" }))).toBe(true);
    expect(offerSatisfies(makeOffer({ isolation: "trusted_pool" }), makeReq({ isolation: "vm" }))).toBe(false);
  });
});

describe("cost model (§20)", () => {
  it("computes rerun factor from protection + interruption rate", () => {
    expect(rerunFactor(makeOffer({ billing: "on_demand", interruption_rate: null }), 2)).toBe(0);
    expect(rerunFactor(makeOffer({ protection_seconds: 3600 }), 0.5)).toBe(0); // fully protected
    const f = rerunFactor(makeOffer({ interruption_rate: 0.2, protection_seconds: 0 }), 2);
    expect(f).toBeGreaterThan(0);
    expect(f).toBeLessThan(1);
  });

  it("ranks by expected total, ties to smaller machines", () => {
    const offers = [
      makeOffer({ offer_id: "big", vcpu: 8, memory_gib: 16, price_per_hour: 0.5, billing: "on_demand" }),
      makeOffer({ offer_id: "small", vcpu: 4, memory_gib: 8, price_per_hour: 0.2, billing: "on_demand" }),
    ];
    const ranked = rankOffers(offers, makeReq(), { base_currency: "CNY", fx: { CNY: 1 }, extras_per_hour: 0 }, offerSatisfies);
    expect(ranked[0]?.offer.offer_id).toBe("small");
  });

  it("prices the fixed pool by congestion, not zero (§20)", () => {
    const policy = { congestion_cost_per_cpu_hour: 0.02, congestion_utilization_threshold: 0.8, congestion_multiplier: 2 };
    expect(fixedPoolHourlyCost(4, 0.5, policy)).toBeCloseTo(0.08);
    expect(fixedPoolHourlyCost(4, 0.9, policy)).toBeCloseTo(0.16);
  });

  it("meters network cost independently", () => {
    const model = { external_price_per_gib: 0.8, internal_price_per_gib: 0 };
    expect(estimateNetworkCost(1024 ** 3, 10 * 1024 ** 3, model)).toBeCloseTo(0.8);
  });
});

describe("state machines", () => {
  it("lease transitions (§7.3)", () => {
    expect(canTransitionLease("Requested", "Acquiring")).toBe(true);
    expect(canTransitionLease("Acquiring", "Bound")).toBe(true);
    expect(canTransitionLease("Active", "Interrupted")).toBe(true);
    expect(canTransitionLease("Released", "Active")).toBe(false);
    expect(canTransitionLease("Requested", "Released")).toBe(false);
    expect(releaseSucceeded({ status: "not_found" })).toBe(true);
    expect(releaseSucceeded({ status: "failed" })).toBe(false);
  });

  it("job transitions (§15)", () => {
    expect(canTransitionJob("Queued", "Placing")).toBe(true);
    expect(canTransitionJob("Running", "Collecting")).toBe(true);
    expect(canTransitionJob("Completed", "Running")).toBe(false);
  });

  it("spot retry policy (§8.4)", () => {
    const spec = JobSpecSchema.parse(baseSpec) as JobSpec;
    expect(canAutoRetry(spec)).toBe(true);
    const external = JobSpecSchema.parse({
      ...baseSpec,
      execution: { ...baseSpec.execution, side_effects: "external" },
    }) as JobSpec;
    expect(canAutoRetry(external)).toBe(false);
  });
});

describe("network (§10)", () => {
  it("applies egress class policy", () => {
    expect(categoryAllowedByClass("none", "oss")).toBe(false);
    expect(categoryAllowedByClass("internal", "oss")).toBe(false);
    expect(categoryAllowedByClass("internal", "provider_internal")).toBe(true);
    expect(categoryAllowedByClass("registries", "npm_proxy")).toBe(true);
    expect(categoryAllowedByClass("registries", "internet")).toBe(false);
    expect(categoryAllowedByClass("allowlist", "allowlisted")).toBe(true);
    expect(categoryAllowedByClass("internet", "internet")).toBe(true);
    expect(categoryAllowedByClass("internet", "blocked")).toBe(false);
  });

  it("enforces hard budget", () => {
    const spec: NetworkSpec = {
      egress_class: "registries",
      max_mbps: null,
      max_external_bytes: 1024,
      max_external_cost: null,
      allowlist: [],
      budget_action: "terminate",
    };
    const under: NetworkUsage = { external_bytes: 512, internal_bytes: 9999, by_category: {}, estimated_cost: 0, updated_at: null };
    const over: NetworkUsage = { ...under, external_bytes: 1024 };
    expect(evaluateNetworkBudget(spec, under).allowed).toBe(true);
    const verdict = evaluateNetworkBudget(spec, over);
    expect(verdict.allowed).toBe(false);
    expect(verdict.action).toBe("terminate");
  });
});

describe("fixed pool (§8.1)", () => {
  it("tracks capacity and offers it congestion-priced", () => {
    const node = FixedPoolNodeSchema.parse({ node_id: "n1", cpu_total: 8, memory_gib_total: 16, region: "local" });
    expect(nodeHasCapacity(node, 4, 8, "x86_64")).toBe(true);
    expect(nodeHasCapacity(node, 4, 8, "arm64")).toBe(false);
    const offer = poolNodeToOffer(node, { congestion_cost_per_cpu_hour: 0.02, congestion_utilization_threshold: 0.8, congestion_multiplier: 2 }, { region: "local", fetchedAt: nowIso() });
    expect(offer.resource_class).toBe("fixed_pool");
    expect(offer.billing).toBe("fixed");
    expect(offer.price_per_hour).toBeGreaterThan(0); // §20: not zero
    expect(offerSatisfies(offer, makeReq())).toBe(true);
  });
});

describe("agent protocol (§11, §17.3)", () => {
  it("fences stale epochs", () => {
    expect(isStaleEpoch(1, 2)).toBe(true);
    expect(isStaleEpoch(2, 2)).toBe(false);
    expect(isStaleEpoch(3, 2)).toBe(false);
  });

  it("signs and verifies agent tokens", () => {
    const token = signAgentToken({ agent_id: "a1", lease_id: "l1", epoch: 3 }, "secret");
    expect(verifyAgentToken(token, "secret")).toEqual({ agent_id: "a1", lease_id: "l1", epoch: 3 });
    expect(verifyAgentToken(token, "wrong")).toBeUndefined();
    expect(verifyAgentToken(`${token}x`, "secret")).toBeUndefined();
    expect(verifyAgentToken("garbage", "secret")).toBeUndefined();
  });
});

describe("sshPortFor (break-glass SSH, §10.1)", () => {
  it("is deterministic and inside [20000, 40000)", () => {
    const p1 = sshPortFor("lease-1");
    expect(sshPortFor("lease-1")).toBe(p1);
    expect(p1).toBeGreaterThanOrEqual(20000);
    expect(p1).toBeLessThan(40000);
  });

  it("differs across leases (hash-spread)", () => {
    const ports = new Set(Array.from({ length: 50 }, (_, i) => sshPortFor(`lease-${i}`)));
    expect(ports.size).toBeGreaterThan(40);
  });
});

describe("sanitizeErrorText (D001 review P2-02)", () => {
  it("redacts env-var style secret assignments even without a word boundary (ACCESS_KEY_SECRET=…)", () => {
    const out = sanitizeErrorText("req failed TENCENT_CLOUD_ACCESS_KEY_SECRET=zzq9SECRETVALUEqqq1234 at step 2");
    expect(out).toContain("TENCENT_CLOUD_ACCESS_KEY_SECRET=[redacted]");
    expect(out).not.toContain("zzq9SECRETVALUEqqq1234");
  });

  it("redacts Tencent/Aliyun key ids, bearer tokens and long base64 blobs", () => {
    const out = sanitizeErrorText("AKIDrealsecret123456 LTAIabcdef123456 Bearer abcdef1234567890abcd deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
    expect(out).not.toContain("AKIDrealsecret123456");
    expect(out).not.toContain("LTAIabcdef123456");
    expect(out).not.toContain("abcdef1234567890abcd");
    expect(out).not.toContain("deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
    expect(out.match(/\[redacted\]/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it("keeps safe operational context (ids, actions) and bounds length", () => {
    // Safe filler (no 40+ base64 runs, no key= assignments) so the LENGTH
    // bound — not the blob redaction — is what truncates.
    const filler = Array.from({ length: 120 }, () => "operation detail segment").join(" ");
    const out = sanitizeErrorText(`ReleaseEipAddress eip-alloc-9f2k failed: InvalidAllocationId.NotFound\n${filler}`);
    expect(out).toContain("eip-alloc-9f2k");
    expect(out).toContain("InvalidAllocationId.NotFound");
    expect(out).not.toContain("\n");
    expect(out.length).toBeLessThanOrEqual(301);
    expect(out.endsWith("…")).toBe(true);
  });
});

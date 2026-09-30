/**
 * N002 F3 job-gate compiler tests (N001 §3–§9): deterministic ruleset bytes,
 * immutable policy_revision identity, structural live-ruleset verification,
 * packet-counter parsing, budget action idempotency and fail-closed admission
 * (incl. the frozen max_external_cost successor rule: unsupported => refuse
 * BEFORE Runtime READY, never post-hoc accounting).
 */
import { describe, expect, it } from "vitest";
import { NetworkSpecSchema, compileEgressPolicy } from "@ecf/contracts";
import {
  JobGateTopologySchema,
  NFT_COMMENT,
  compileJobGate,
  decideBudgetAction,
  evaluateAdmission,
  jobGateAddrs,
  jobGateVethNames,
  parseGateCounters,
  policyRevisionDigest,
  verifyLiveRuleset,
  type JobGateCompileInput,
  type JobGateTopology,
  type NetworkEnforcementBinding,
} from "../src/job-gate.ts";

const TOPOLOGY: JobGateTopology = JobGateTopologySchema.parse({
  seq: 7,
  resolverIps: ["172.28.0.3"],
  proxyEndpoints: [{ ip: "172.28.0.27", port: 13128 }],
  internalCidrs: ["172.28.0.0/24"],
});

const ENFORCER = { enforcerId: "ecf-enf-w1", enforcerRevision: "probe-1", heartbeatTimeoutMs: 3000 };
const IDENTITY = { jobId: "job-0001", leaseId: "lease-a", epoch: 3 };
const BOUND_AT = "2026-09-30T02:00:00.000Z";

function compile(specObj: Record<string, unknown>, topology: JobGateTopology = TOPOLOGY) {
  const spec = NetworkSpecSchema.parse(specObj);
  const policy = compileEgressPolicy(spec);
  const input: JobGateCompileInput = { identity: IDENTITY, spec, policy, topology, enforcer: ENFORCER };
  return { spec, policy, ...compileJobGate(input, BOUND_AT) };
}

describe("compileJobGate determinism + revision identity (N001 §3)", () => {
  it("produces byte-identical rulesets and the same revision for identical inputs", () => {
    const a = compile({ egress_class: "allowlist", allowlist: ["registry.example-test"] });
    const b = compile({ egress_class: "allowlist", allowlist: ["registry.example-test"] });
    expect(a.ruleset).toBe(b.ruleset);
    expect(a.policyRevision).toBe(b.policyRevision);
    expect(a.policyRevision).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes the revision when any enforcement-relevant input changes", () => {
    const base = compile({ egress_class: "allowlist", allowlist: ["registry.example-test"] });
    const otherProxy: JobGateTopology = { ...TOPOLOGY, proxyEndpoints: [{ ip: "172.28.0.28", port: 13128 }] };
    const changed = compile({ egress_class: "allowlist", allowlist: ["registry.example-test"] }, otherProxy);
    const otherEnf = compile(
      { egress_class: "allowlist", allowlist: ["registry.example-test"] },
    );
    const otherEnfPolicy = policyRevisionDigest(
      { ...otherEnf.policy, budget_action: "terminate" as const },
      TOPOLOGY,
      { ...ENFORCER, enforcerRevision: "probe-2" },
    );
    expect(changed.policyRevision).not.toBe(base.policyRevision);
    expect(otherEnfPolicy).not.toBe(base.policyRevision);
  });

  it("excludes execution identity from the revision (same policy, different job)", () => {
    const spec = NetworkSpecSchema.parse({ egress_class: "allowlist", allowlist: ["registry.example-test"] });
    const policy = compileEgressPolicy(spec);
    const revA = policyRevisionDigest(policy, TOPOLOGY, ENFORCER);
    const revB = policyRevisionDigest(policy, TOPOLOGY, ENFORCER); // different jobs share policy identity
    expect(revA).toBe(revB);
  });
});

describe("compileJobGate ruleset shape (N001 §6)", () => {
  it("default-drops output+input and tags the revision comment", () => {
    const g = compile({ egress_class: "allowlist", allowlist: ["registry.example-test"] });
    expect(g.ruleset).toContain("type filter hook output priority filter; policy drop;");
    expect(g.ruleset).toContain("type filter hook input priority filter; policy drop;");
    expect(g.ruleset).toContain(`comment "${NFT_COMMENT.revision}=${g.policyRevision.slice(0, 16)}"`);
  });

  it("denies every metadata endpoint before any allow, in every class", () => {
    for (const cls of ["none", "internal", "registries", "allowlist", "internet"] as const) {
      const specObj: Record<string, unknown> =
        cls === "internet"
          ? { egress_class: cls, max_mbps: 10, max_external_bytes: "1MiB" }
          : cls === "allowlist"
            ? { egress_class: cls, allowlist: ["registry.example-test"] }
            : { egress_class: cls };
      const g = compile(specObj);
      const rules = g.ruleset.split("\n");
      const firstMeta = rules.findIndex((l) => l.includes(NFT_COMMENT.metadata));
      const firstAllow = rules.findIndex((l) => / counter accept /.test(l) && !l.includes("established") && !l.includes('"lo"'));
      expect(firstMeta).toBeGreaterThanOrEqual(0);
      expect(firstMeta).toBeLessThan(firstAllow);
      expect(g.ruleset).toContain("ip daddr 100.100.100.200 counter drop");
      expect(g.ruleset).toContain("ip6 daddr fd00:ec2::254 counter drop");
    }
  });

  it("class none allows nothing beyond loopback/established/DNS", () => {
    const g = compile({ egress_class: "none" });
    expect(g.ruleset).not.toContain(NFT_COMMENT.proxy);
    expect(g.ruleset).not.toContain(NFT_COMMENT.internal);
  });

  it("class internal has no proxy path; registries/allowlist/internet force the scoped proxy", () => {
    const internal = compile({ egress_class: "internal" });
    expect(internal.ruleset).toContain(NFT_COMMENT.internal);
    expect(internal.ruleset).not.toContain(NFT_COMMENT.proxy);
    for (const cls of ["registries", "allowlist", "internet"] as const) {
      const specObj: Record<string, unknown> =
        cls === "internet"
          ? { egress_class: cls, max_mbps: 10, max_external_bytes: "1MiB" }
          : cls === "allowlist"
            ? { egress_class: cls, allowlist: ["registry.example-test"] }
            : { egress_class: cls };
      const g = compile(specObj);
      expect(g.ruleset).toContain(`ip daddr 172.28.0.27 tcp dport 13128 counter accept comment "${NFT_COMMENT.proxy}"`);
    }
  });

  it("requires a proxy endpoint for external classes (fail-closed compile)", () => {
    expect(() =>
      compile({ egress_class: "allowlist", allowlist: ["x.test"] }, { ...TOPOLOGY, proxyEndpoints: [] }),
    ).toThrow(/scoped proxy endpoint/);
  });

  it("computes deterministic addressing and binds it in the binding record", () => {
    const g = compile({ egress_class: "registries" });
    const veth = jobGateVethNames(7);
    const addrs = jobGateAddrs(7);
    expect(g.binding.netnsName).toBe("ecf-j-job-0001");
    expect(g.binding.vethHost).toBe(veth.host);
    expect(g.binding.vethJob).toBe(veth.job);
    expect(g.binding.jobAddrCidr).toBe(addrs.jobCidr);
    expect(g.binding.jobGateway).toBe(addrs.gateway);
    expect(g.binding.status).toBe("installing");
  });
});

describe("verifyLiveRuleset (currentness, N001 §4)", () => {
  const g = compile({ egress_class: "allowlist", allowlist: ["registry.example-test"] });
  const expectFor = {
    policyRevision: g.policyRevision,
    topology: TOPOLOGY,
    egressClass: "allowlist",
  };

  function liveJsonFromRuleset(): unknown {
    // Emulate `nft -j list ruleset` document order: chain objects followed by
    // their rule objects (family inet, table ecf_job).
    const rules = g.ruleset
      .split("\n")
      .filter((l) => l.match(/^\s+(counter|ct |oifname|ip daddr|ip6 daddr)/))
      .map((l) => {
        const comment = /comment "([^"]+)"/.exec(l)?.[1];
        const verdict = / accept/.test(l) ? { accept: null } : / drop/.test(l) ? { drop: null } : {};
        const counter = { counter: { bytes: 0, packets: 0 } };
        return { rule: { family: "inet", table: "ecf_job", chain: "output", ...(comment ? { comment } : {}), expr: [verdict, counter] } };
      });
    return {
      nftables: [
        { metainfo: {} },
        { table: { family: "inet", name: "ecf_job" } },
        { chain: { family: "inet", table: "ecf_job", name: "input", type: "filter", hook: "input", prio: 0, policy: "drop" } },
        { chain: { family: "inet", table: "ecf_job", name: "output", type: "filter", hook: "output", prio: 0, policy: "drop" } },
        ...rules,
      ],
    };
  }

  it("accepts a structurally exact live ruleset", () => {
    const v = verifyLiveRuleset(expectFor, liveJsonFromRuleset());
    expect(v.mismatches).toEqual([]);
    expect(v.ok).toBe(true);
  });

  it("rejects a wrong revision tag (stale/mismatched policy)", () => {
    const json = liveJsonFromRuleset() as { nftables: Array<Record<string, unknown>> };
    const rule = json.nftables.find((i) => {
      const r = i.rule as { comment?: string } | undefined;
      return r?.comment?.startsWith(NFT_COMMENT.revision);
    }) as { rule: { comment: string } } | undefined;
    if (rule) rule.rule.comment = `${NFT_COMMENT.revision}=deadbeefdeadbeef`;
    const v = verifyLiveRuleset(expectFor, json);
    expect(v.ok).toBe(false);
    expect(v.mismatches.join(" ")).toContain("revision tag mismatch");
  });

  it("rejects foreign accept rules and missing metadata denies", () => {
    const json = liveJsonFromRuleset() as { nftables: Array<Record<string, unknown>> };
    json.nftables.push({
      rule: { family: "inet", table: "ecf_job", chain: "output", comment: "backdoor", expr: [{ accept: null }, { counter: { bytes: 0, packets: 0 } }] },
    });
    const v = verifyLiveRuleset(expectFor, json);
    expect(v.ok).toBe(false);
    expect(v.mismatches.join(" ")).toContain("unexpected accept rule");
    const noMeta = liveJsonFromRuleset() as { nftables: Array<Record<string, unknown>> };
    const kept = noMeta.nftables.filter((i) => {
      const r = i.rule as { comment?: string } | undefined;
      return r?.comment !== NFT_COMMENT.metadata;
    });
    noMeta.nftables = kept;
    const v2 = verifyLiveRuleset(expectFor, noMeta);
    expect(v2.ok).toBe(false);
    expect(v2.mismatches.join(" ")).toContain("metadata deny rule count");
  });

  it("rejects an output policy that is not drop", () => {
    const json = liveJsonFromRuleset() as { nftables: Array<Record<string, unknown>> };
    for (const item of json.nftables) {
      const ch = item.chain as { name?: string; policy?: unknown } | undefined;
      if (ch?.name === "output") ch.policy = "accept";
    }
    const v = verifyLiveRuleset(expectFor, json);
    expect(v.ok).toBe(false);
    expect(v.mismatches.join(" ")).toContain("output policy is not drop");
  });
});

describe("parseGateCounters (packet-boundary byte meter, N001 §7)", () => {
  it("sums counters by comment and exposes the external meter + metadata drops", () => {
    const json = {
      nftables: [
        { chain: { family: "inet", table: "ecf_job", name: "output", type: "filter", policy: "drop" } },
        { rule: { family: "inet", table: "ecf_job", chain: "output", comment: `${NFT_COMMENT.revision}=abc`, expr: [{ counter: { bytes: 100, packets: 1 } }] } },
        { rule: { family: "inet", table: "ecf_job", chain: "output", comment: NFT_COMMENT.proxy, expr: [{ counter: { bytes: 5000, packets: 10 } }] } },
        { rule: { family: "inet", table: "ecf_job", chain: "output", comment: NFT_COMMENT.proxy, expr: [{ counter: { bytes: 7000, packets: 14 } }] } },
        { rule: { family: "inet", table: "ecf_job", chain: "output", comment: NFT_COMMENT.metadata, expr: [{ counter: { bytes: 400, packets: 8 } }] } },
      ],
    };
    const c = parseGateCounters(json);
    expect(c.externalBytes).toBe(12000);
    expect(c.externalPackets).toBe(24);
    expect(c.metadataDropBytes).toBe(400);
    expect(c.totalOutputBytes).toBe(100);
  });
});

describe("decideBudgetAction (idempotency seam, N001 §9)", () => {
  const g = compile({ egress_class: "allowlist", allowlist: ["registry.example-test"], max_external_bytes: "1MiB" });
  it("is none below the threshold", () => {
    expect(decideBudgetAction(g.budget, 1048575)).toEqual({ action: "none", actionId: null, reason: null });
  });
  it("returns the SAME actionId for every observation at/after the threshold", () => {
    const a = decideBudgetAction(g.budget, 1048576);
    const b = decideBudgetAction(g.budget, 999999999);
    expect(a.action).toBe("deny");
    expect(b.action).toBe("deny");
    expect(a.actionId).toBe(b.actionId);
    expect(a.actionId).toMatch(/^[0-9a-f]{16}$/);
    expect(a.reason).toContain(">= budget 1048576");
  });
  it("honors the declared terminate action", () => {
    const t = compile({
      egress_class: "internet",
      max_mbps: 10,
      max_external_bytes: "1MiB",
      budget_action: "terminate",
    });
    expect(decideBudgetAction(t.budget, 2 * 1024 * 1024).action).toBe("terminate");
  });
});

describe("evaluateAdmission (fail-closed BEFORE Runtime READY, N001 §5 + frozen cost rule)", () => {
  const g = compile({ egress_class: "allowlist", allowlist: ["registry.example-test"] });
  const readyBinding: NetworkEnforcementBinding = { ...g.binding, status: "ready" };
  const identity = IDENTITY;
  const noCost = { egressClass: "allowlist", maxExternalBytes: null, maxExternalCost: null };
  const NO_CAPABILITY = { registered: false, capabilityId: null };

  it("admits only with a ready, identity-matching binding and no unsupported cost request", () => {
    expect(
      evaluateAdmission({ requested: noCost, identity, binding: readyBinding, hardCostCapability: NO_CAPABILITY }).decision,
    ).toBe("ADMIT");
  });

  it("REFUSES max_external_cost with no proven hard-cost capability, before any READY claim", () => {
    const d = evaluateAdmission({
      requested: { ...noCost, maxExternalCost: 5 },
      identity,
      binding: readyBinding,
      hardCostCapability: NO_CAPABILITY,
    });
    expect(d.decision).toBe("REFUSED");
    expect(d.reason).toBe("REFUSED_UNSUPPORTED_HARD_COST");
    expect(d.detail).toContain("before Runtime READY");
  });

  it("would only consider cost with a REGISTERED decision-grade capability", () => {
    const d = evaluateAdmission({
      requested: { ...noCost, maxExternalCost: 5 },
      identity,
      binding: readyBinding,
      hardCostCapability: { registered: true, capabilityId: "hard-cost-v1" },
    });
    expect(d.decision).toBe("ADMIT");
  });

  it("refuses with no binding, non-ready binding, stale binding and identity mismatch", () => {
    expect(
      evaluateAdmission({ requested: noCost, identity, binding: null, hardCostCapability: NO_CAPABILITY }).reason,
    ).toBe("REFUSED_NO_BINDING");
    expect(
      evaluateAdmission({
        requested: noCost,
        identity,
        binding: { ...readyBinding, status: "installing" },
        hardCostCapability: NO_CAPABILITY,
      }).reason,
    ).toBe("REFUSED_BINDING_NOT_READY");
    expect(
      evaluateAdmission({
        requested: noCost,
        identity,
        binding: { ...readyBinding, status: "unavailable" },
        hardCostCapability: NO_CAPABILITY,
      }).reason,
    ).toBe("REFUSED_BINDING_NOT_READY");
    expect(
      evaluateAdmission({
        requested: noCost,
        identity,
        binding: { ...readyBinding, status: "stale" },
        hardCostCapability: NO_CAPABILITY,
      }).reason,
    ).toBe("REFUSED_STALE_BINDING");
    expect(
      evaluateAdmission({
        requested: noCost,
        identity: { ...identity, epoch: identity.epoch + 1 },
        binding: readyBinding,
        hardCostCapability: NO_CAPABILITY,
      }).reason,
    ).toBe("REFUSED_IDENTITY_MISMATCH");
  });

  it("cost refusal precedes binding refusal (policy-level unsupported first)", () => {
    const d = evaluateAdmission({
      requested: { ...noCost, maxExternalCost: 1 },
      identity,
      binding: null,
      hardCostCapability: NO_CAPABILITY,
    });
    expect(d.reason).toBe("REFUSED_UNSUPPORTED_HARD_COST");
  });
});

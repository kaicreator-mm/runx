/**
 * N002 F3 job-gate compiler tests (N001 §3–§9): deterministic ruleset bytes,
 * immutable policy_revision identity, EXACT ordered live-ruleset readback
 * (comment + verdict + every matched address/port — a same-comment altered,
 * reordered, added or removed rule must fail), non-overridable metadata deny
 * union, packet-counter parsing, budget action idempotency incl. real kernel
 * throttle/max_mbps rate statements, the installer cost precondition and
 * fail-closed admission with policy/enforcer currentness (incl. the frozen
 * max_external_cost successor rule: unsupported => refuse BEFORE Runtime
 * READY, never post-hoc accounting).
 */
import { describe, expect, it } from "vitest";
import { METADATA_ENDPOINTS, NetworkSpecSchema, compileEgressPolicy } from "@ecf/contracts";
import {
  JobGateTopologySchema,
  NFT_COMMENT,
  THROTTLE_DEFAULT_KBYTES,
  compileJobGate,
  decideBudgetAction,
  effectiveMetadataEndpoints,
  evaluateAdmission,
  installPrecondition,
  jobGateAddrs,
  jobGateNetnsName,
  jobGateVethNames,
  maxMbpsToLimitBytes,
  parseGateCounters,
  policyRevisionDigest,
  verifyLiveRuleset,
  type CompiledJobGate,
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

const ENFORCER = { enforcerId: "ecf-enf-w1", enforcerRevision: "probe-2", heartbeatTimeoutMs: 3000 };
const IDENTITY = { jobId: "job-0001", leaseId: "lease-a", epoch: 3 };
const BOUND_AT = "2026-09-30T02:00:00.000Z";

function compile(specObj: Record<string, unknown>, topology: JobGateTopology = TOPOLOGY) {
  const spec = NetworkSpecSchema.parse(specObj);
  const policy = compileEgressPolicy(spec);
  const input: JobGateCompileInput = { identity: IDENTITY, spec, policy, topology, enforcer: ENFORCER };
  return { spec, policy, ...compileJobGate(input, BOUND_AT) };
}

// ---------------------------------------------------------------------------
// Synthetic live `nft -j` documents built FROM the compiled readback spec by
// inverting the canonical tokens — proves the spec round-trips through the
// exact normalizer the real readback uses.
// ---------------------------------------------------------------------------

function tokenToExpr(token: string): Record<string, unknown> {
  if (token === "counter") return { counter: { packets: 0, bytes: 0 } };
  // nft's JSON ALWAYS serializes a limit's burst (0 when unspecified)
  const limit = /^limit\(rate=([\d.]+) (\w+)\/(\w+),burst=([\d.]+) (\w+)(,inv)?\)$/.exec(token);
  if (
    limit &&
    limit[1] !== undefined &&
    limit[2] !== undefined &&
    limit[3] !== undefined &&
    limit[4] !== undefined &&
    limit[5] !== undefined
  ) {
    const l: Record<string, unknown> = {
      rate: Number(limit[1]),
      rate_unit: limit[2],
      burst: Number(limit[4]),
      burst_unit: limit[5],
      per: limit[3],
    };
    if (limit[6] !== undefined) l.inv = true;
    return { limit: l };
  }
  const m = /^(.+?)(==| in )(.+)$/.exec(token);
  if (!m || m[1] === undefined || m[2] === undefined || m[3] === undefined) {
    return { "unknown-stmt": token };
  }
  const left = m[1];
  const op = m[2].trim();
  const right = m[3];
  let leftJson: Record<string, unknown>;
  if (left.startsWith("meta.")) leftJson = { meta: { key: left.slice(5) } };
  else if (left.startsWith("ct.")) leftJson = { ct: { key: left.slice(3) } };
  else {
    const dot = left.indexOf(".");
    leftJson = { payload: { protocol: left.slice(0, dot), field: left.slice(dot + 1) } };
  }
  let rightJson: unknown = right;
  if (/^\d+$/.test(right)) rightJson = Number(right);
  else if (right.includes("/")) {
    const slash = right.indexOf("/");
    const addr = right.slice(0, slash);
    const len = right.slice(slash + 1);
    if (/^\d+$/.test(len)) rightJson = { prefix: { addr, len: Number(len) } };
  } else if (op === "in") rightJson = right.split(",");
  return { match: { op, left: leftJson, right: rightJson } };
}

function syntheticLive(gate: CompiledJobGate): { nftables: Array<Record<string, unknown>> } {
  const doc: Array<Record<string, unknown>> = [
    { metainfo: {} },
    { table: { family: "inet", name: "ecf_job" } },
    { chain: { family: "inet", table: "ecf_job", name: "input", type: "filter", hook: "input", prio: 0, policy: "drop" } },
    { chain: { family: "inet", table: "ecf_job", name: "output", type: "filter", hook: "output", prio: 0, policy: "drop" } },
  ];
  for (const chain of ["input", "output"] as const) {
    for (const r of gate.readbackRules.filter((x) => x.chain === chain)) {
      const expr = r.tokens.map(tokenToExpr);
      if (r.verdict !== "") expr.push({ [r.verdict]: null });
      doc.push({
        rule: { family: "inet", table: "ecf_job", chain, handle: doc.length, ...(r.comment ? { comment: r.comment } : {}), expr },
      });
    }
  }
  return { nftables: doc };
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
      { ...ENFORCER, enforcerRevision: "probe-3" },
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

describe("non-overridable metadata deny union (N001 §6.1, F3 P1-1)", () => {
  it("effective set = frozen contract set UNION topology additions, sorted", () => {
    expect(effectiveMetadataEndpoints(TOPOLOGY)).toEqual([...METADATA_ENDPOINTS].sort());
    expect(
      effectiveMetadataEndpoints({ ...TOPOLOGY, metadataEndpoints: ["10.0.0.9", "100.100.100.200"] }),
    ).toEqual([...new Set([...METADATA_ENDPOINTS, "10.0.0.9"])].sort());
  });

  it("metadataEndpoints: [] compiles the identical mandatory drops and revision as the default", () => {
    const suppressed = compile(
      { egress_class: "allowlist", allowlist: ["registry.example-test"] },
      { ...TOPOLOGY, metadataEndpoints: [] },
    );
    const extended = compile(
      { egress_class: "allowlist", allowlist: ["registry.example-test"] },
      { ...TOPOLOGY, metadataEndpoints: [...METADATA_ENDPOINTS] },
    );
    expect(suppressed.ruleset).toBe(extended.ruleset);
    expect(suppressed.policyRevision).toBe(extended.policyRevision);
    for (const m of METADATA_ENDPOINTS) {
      const dir = m.includes(":") ? "ip6" : "ip";
      expect(suppressed.ruleset).toContain(`${dir} daddr ${m} counter drop`);
      expect(suppressed.ruleset).toContain(`${dir} saddr ${m} counter drop`);
    }
  });

  it("hostile internalCidrs containing a metadata address still DROP it first in every class", () => {
    for (const cls of ["none", "internal", "registries", "allowlist", "internet"] as const) {
      const specObj: Record<string, unknown> =
        cls === "internet"
          ? { egress_class: cls, max_mbps: 10, max_external_bytes: "1MiB" }
          : cls === "allowlist"
            ? { egress_class: cls, allowlist: ["registry.example-test"] }
            : { egress_class: cls };
      const g = compile(specObj, {
        ...TOPOLOGY,
        metadataEndpoints: [],
        internalCidrs: ["172.28.0.0/24", "100.100.100.200/32"],
      });
      const lines = g.ruleset.split("\n");
      // nft canonicalizes the /32 host CIDR to a bare address — the internal
      // allow for it uses the plain form, and the metadata DROP strictly
      // precedes it in BOTH chains.
      const metaDrop = lines.findIndex((l) => l.includes("ip daddr 100.100.100.200 counter drop"));
      const internalAllow = lines.findIndex((l) => l.includes("ip daddr 100.100.100.200 counter accept"));
      expect(metaDrop).toBeGreaterThanOrEqual(0);
      if (internalAllow >= 0) expect(metaDrop).toBeLessThan(internalAllow);
      const metaDropIn = lines.findIndex((l) => l.includes("ip saddr 100.100.100.200 counter drop"));
      const internalAllowIn = lines.findIndex((l) => l.includes("ip saddr 100.100.100.200 counter accept"));
      expect(metaDropIn).toBeGreaterThanOrEqual(0);
      if (internalAllowIn >= 0) expect(metaDropIn).toBeLessThan(internalAllowIn);
    }
  });

  it("rejects a topology that aliases a frozen metadata endpoint as resolver/proxy/internal", () => {
    expect(() => compile({ egress_class: "internal" }, { ...TOPOLOGY, resolverIps: ["100.100.100.200"] })).toThrow(
      /frozen metadata endpoint/,
    );
    expect(() =>
      compile(
        { egress_class: "allowlist", allowlist: ["x.test"] },
        { ...TOPOLOGY, proxyEndpoints: [{ ip: "169.254.169.254", port: 13128 }] },
      ),
    ).toThrow(/frozen metadata endpoint/);
    expect(() => compile({ egress_class: "internal" }, { ...TOPOLOGY, internalCidrs: ["169.254.169.254"] })).toThrow(
      /frozen metadata endpoint/,
    );
  });

  it("extra metadata endpoints EXTEND the deny set and change the revision", () => {
    const base = compile({ egress_class: "internal" });
    const extra = compile({ egress_class: "internal" }, { ...TOPOLOGY, metadataEndpoints: ["10.0.0.9"] });
    expect(extra.ruleset).toContain("ip daddr 10.0.0.9 counter drop");
    expect(extra.policyRevision).not.toBe(base.policyRevision);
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
    for (const cls of ["registries", "allowlist"] as const) {
      const specObj: Record<string, unknown> =
        cls === "allowlist" ? { egress_class: cls, allowlist: ["registry.example-test"] } : { egress_class: cls };
      const g = compile(specObj);
      expect(g.ruleset).toContain(`ip daddr 172.28.0.27 tcp dport 13128 counter accept comment "${NFT_COMMENT.proxy}"`);
    }
    // no max_mbps declared => no rate-cap rule anywhere (registries has no
    // cap field; internet REQUIRES max_mbps, so its cap is tested below)
    const regNoCap = compile({ egress_class: "registries", max_external_bytes: "1MiB" });
    expect(regNoCap.ruleset).not.toContain(NFT_COMMENT.rateCap);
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

  it("declared max_mbps compiles ONE drop-above-rate rule per endpoint/direction BEFORE the allow and the established accept (P1-R2-3)", () => {
    expect(maxMbpsToLimitBytes(100)).toBe(12500000); // 1 mbps = 125000 B/s (exact)
    expect(maxMbpsToLimitBytes(8)).toBe(1000000);
    const g = compile({ egress_class: "internet", max_mbps: 8, max_external_bytes: "1MiB" });
    // 1000000 B/s is not 1024-divisible -> canonical nft unit stays `bytes`;
    // the SMALL fixed burst (min(rate, 512 KiB) — a 2x-rate bucket on an
    // 8 MiB/s cap never drains under a just-below-cap sender) keeps the
    // drop-above-rate predicate meaningful within milliseconds.
    expect(g.ruleset).toContain(
      "limit rate over 1000000 bytes/second burst 512 kbytes counter drop",
    );
    const g2 = compile({ egress_class: "internet", max_mbps: 100, max_external_bytes: "1MiB" });
    expect(g2.ruleset).toContain("limit rate over 12500000 bytes/second burst 512 kbytes counter drop");
    const capSpec = g.readbackRules.find((r) => r.comment === NFT_COMMENT.rateCap && r.chain === "output");
    expect(capSpec?.tokens).toContain("limit(rate=1000000 bytes/second,burst=512 kbytes,inv)");
    // the proxy allow itself carries NO limit: one bucket owns the cap
    const proxySpec = g.readbackRules.find((r) => r.comment === NFT_COMMENT.proxy && r.chain === "output");
    expect(proxySpec?.tokens.some((t) => t.startsWith("limit("))).toBe(false);
    // ordering invariant (both chains): rate-cap drop < proxy allow < established accept
    for (const chain of ["output", "input"] as const) {
      const idx = (c: string) =>
        g.readbackRules.findIndex((r) => r.chain === chain && r.comment === c);
      expect(idx(NFT_COMMENT.rateCap)).toBeGreaterThanOrEqual(0);
      expect(idx(NFT_COMMENT.rateCap)).toBeLessThan(idx(NFT_COMMENT.proxy));
      expect(idx(NFT_COMMENT.proxy)).toBeLessThan(idx(NFT_COMMENT.established));
    }
    const noCap = compile({ egress_class: "registries" });
    expect(noCap.ruleset).not.toContain("limit rate");
  });
});

describe("verifyLiveRuleset — EXACT ordered readback (N001 §4, F3 P1-2)", () => {
  const g = compile({ egress_class: "allowlist", allowlist: ["registry.example-test"] });
  const expectFor = { policyRevision: g.policyRevision, readbackRules: g.readbackRules };

  it("accepts an exactly matching live ruleset (spec round-trips the normalizer)", () => {
    const v = verifyLiveRuleset(expectFor, syntheticLive(g));
    expect(v.mismatches).toEqual([]);
    expect(v.ok).toBe(true);
  });

  it("rejects a same-comment rule with an ALTERED matched address (malicious drift)", () => {
    const json = syntheticLive(g);
    const rule = json.nftables.find((i) => {
      const r = i.rule as { chain?: string; comment?: string; expr?: Array<{ match?: { right?: unknown } }> } | undefined;
      return r?.chain === "output" && r?.comment === NFT_COMMENT.proxy;
    }) as { rule: { expr: Array<{ match?: { left?: unknown; right?: unknown } }> } };
    const ipMatch = rule.rule.expr.find((e) => JSON.stringify(e.match?.left).includes("daddr"));
    if (ipMatch?.match) ipMatch.match.right = "198.51.100.66"; // attacker IP under the SAME comment
    const v = verifyLiveRuleset(expectFor, json);
    expect(v.ok).toBe(false);
    expect(v.mismatches.join(" ")).toContain("matches [");
  });

  it("rejects an added, removed or reordered rule", () => {
    const extra = syntheticLive(g);
    extra.nftables.push({
      rule: {
        family: "inet", table: "ecf_job", chain: "output", comment: "ecf:allow:egress-proxy",
        expr: [{ match: { op: "==", left: { payload: { protocol: "ip", field: "daddr" } }, right: "198.51.100.99" } }, { counter: { packets: 0, bytes: 0 } }, { accept: null }],
      },
    });
    expect(verifyLiveRuleset(expectFor, extra).ok).toBe(false);

    const removed = syntheticLive(g);
    removed.nftables = removed.nftables.filter(
      (i) => (i.rule as { comment?: string } | undefined)?.comment !== NFT_COMMENT.metadata,
    );
    const v = verifyLiveRuleset(expectFor, removed);
    expect(v.ok).toBe(false);
    expect(v.mismatches.join(" ")).toContain("rule count");

    const reordered = syntheticLive(g);
    // swap the first two output RULES in the document (revision tag <-> loopback)
    const outputIdx: number[] = [];
    reordered.nftables.forEach((i, idx) => {
      const r = i.rule as { chain?: string } | undefined;
      if (r?.chain === "output") outputIdx.push(idx);
    });
    const a = outputIdx[0];
    const b = outputIdx[1];
    if (a !== undefined && b !== undefined) {
      const tmp: Record<string, unknown> | undefined = reordered.nftables[a];
      if (tmp !== undefined) {
        reordered.nftables[a] = reordered.nftables[b] as Record<string, unknown>;
        reordered.nftables[b] = tmp;
      }
    }
    expect(verifyLiveRuleset(expectFor, reordered).ok).toBe(false);
  });

  it("rejects a wrong revision tag, foreign verdicts and non-drop chain policies", () => {
    const json = syntheticLive(g);
    const revRule = json.nftables.find((i) =>
      (i.rule as { comment?: string } | undefined)?.comment?.startsWith(NFT_COMMENT.revision),
    ) as { rule: { comment: string } };
    revRule.rule.comment = `${NFT_COMMENT.revision}=deadbeefdeadbeef`;
    expect(verifyLiveRuleset(expectFor, json).ok).toBe(false);

    const verdict = syntheticLive(g);
    const meta = verdict.nftables.find((i) => (i.rule as { comment?: string } | undefined)?.comment === NFT_COMMENT.metadata) as {
      rule: { expr: Array<Record<string, unknown>> };
    };
    const dropExpr = meta.rule.expr.find((e) => "drop" in e);
    if (dropExpr) {
      delete (dropExpr as { drop?: unknown }).drop;
      (dropExpr as Record<string, unknown>).accept = null;
    }
    expect(verifyLiveRuleset(expectFor, verdict).ok).toBe(false);

    const policyJson = syntheticLive(g);
    for (const item of policyJson.nftables) {
      const ch = item.chain as { name?: string; policy?: unknown } | undefined;
      if (ch?.name === "output") ch.policy = "accept";
    }
    const v = verifyLiveRuleset(expectFor, policyJson);
    expect(v.ok).toBe(false);
    expect(v.mismatches.join(" ")).toContain("output policy is not drop");
  });

  it("rejects an input-chain allow missing from the live ruleset", () => {
    const json = syntheticLive(g);
    json.nftables = json.nftables.filter((i) => {
      const r = i.rule as { chain?: string; comment?: string } | undefined;
      return !(r?.chain === "input" && r.comment === NFT_COMMENT.proxy);
    });
    const v = verifyLiveRuleset(expectFor, json);
    expect(v.ok).toBe(false);
    expect(v.mismatches.join(" ")).toContain("input: live rule count");
  });

  // P1-R2-1: exact packet ATTACHMENT — same name/policy/rules at the wrong
  // hook/type/priority enforces nothing at the intended boundary.
  it("rejects a re-hooked output chain (hook forward) with otherwise identical rules", () => {
    const json = syntheticLive(g);
    for (const item of json.nftables) {
      const ch = item.chain as { name?: string; hook?: unknown } | undefined;
      if (ch?.name === "output") ch.hook = "forward";
    }
    const v = verifyLiveRuleset(expectFor, json);
    expect(v.ok).toBe(false);
    expect(v.mismatches.join(" ")).toContain("attached at hook forward");
  });

  it("rejects a wrong chain type or non-zero priority", () => {
    const wrongType = syntheticLive(g);
    for (const item of wrongType.nftables) {
      const ch = item.chain as { name?: string; type?: unknown } | undefined;
      if (ch?.name === "input") ch.type = "nat";
    }
    const vt = verifyLiveRuleset(expectFor, wrongType);
    expect(vt.ok).toBe(false);
    expect(vt.mismatches.join(" ")).toContain('type is nat, not "filter"');

    const wrongPrio = syntheticLive(g);
    for (const item of wrongPrio.nftables) {
      const ch = item.chain as { name?: string; prio?: unknown } | undefined;
      if (ch?.name === "output") ch.prio = -11;
    }
    const vp = verifyLiveRuleset(expectFor, wrongPrio);
    expect(vp.ok).toBe(false);
    expect(vp.mismatches.join(" ")).toContain("priority is -11, not 0");
  });

  // P1-R2-1: a mutated (widened) limit burst must fail exact readback —
  // nft's JSON ALWAYS serializes the burst, so the token binds it.
  it("rejects a widened limit burst on a live rate-cap rule (same rate, same comment)", () => {
    const capped = compile({ egress_class: "internet", max_mbps: 8, max_external_bytes: "1MiB" });
    const expectCapped = { policyRevision: capped.policyRevision, readbackRules: capped.readbackRules };
    const json = syntheticLive(capped);
    const capRule = json.nftables.find((i) => {
      const r = i.rule as { chain?: string; comment?: string } | undefined;
      return r?.chain === "output" && r.comment === NFT_COMMENT.rateCap;
    }) as { rule: { expr: Array<{ limit?: { burst?: number; burst_unit?: string } }> } };
    const lim = capRule.rule.expr.find((e) => e.limit !== undefined);
    if (lim?.limit) lim.limit.burst = 9999999;
    const v = verifyLiveRuleset(expectCapped, json);
    expect(v.ok).toBe(false);
    expect(v.mismatches.join(" ")).toContain("burst=9999999");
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
  it("declares a real kernel throttle action (never deny masquerading as throttle)", () => {
    const t = compile({
      egress_class: "internet",
      max_mbps: 8,
      max_external_bytes: "256KiB",
      budget_action: "throttle",
    });
    expect(decideBudgetAction(t.budget, 262144).action).toBe("throttle");
    expect(t.budget.throttleRuleText).toContain("limit rate over");
    expect(t.budget.throttleRuleText).toContain(NFT_COMMENT.budgetThrottle);
    expect(t.budget.denyRuleText).not.toContain("limit"); // deny stays a plain drop
    const noMbp = compile({ egress_class: "registries", max_external_bytes: "256KiB", budget_action: "throttle" });
    expect(noMbp.budget.throttleRateKbytes).toBe(THROTTLE_DEFAULT_KBYTES);
    expect(noMbp.budget.throttleRuleText).toContain(`limit rate over ${THROTTLE_DEFAULT_KBYTES} kbytes/second`);
  });

  it("compiles budget action rules BIDIRECTIONALLY (the byte meter counts both directions)", () => {
    const g = compile({ egress_class: "allowlist", allowlist: ["registry.example-test"], max_external_bytes: "1MiB" });
    const denyLines = (g.budget.denyRuleText ?? "").split("\n");
    expect(denyLines).toHaveLength(2);
    expect(denyLines[0]).toContain("inet ecf_job output ip daddr 172.28.0.27 tcp dport 13128 counter drop");
    expect(denyLines[1]).toContain("inet ecf_job input ip saddr 172.28.0.27 tcp sport 13128 counter drop");
    const t = compile({ egress_class: "internet", max_mbps: 8, max_external_bytes: "256KiB", budget_action: "throttle" });
    const thrLines = (t.budget.throttleRuleText ?? "").split("\n");
    expect(thrLines).toHaveLength(2);
    expect(thrLines[0]).toContain("inet ecf_job output ip daddr");
    expect(thrLines[0]).toContain("limit rate over");
    expect(thrLines[1]).toContain("inet ecf_job input ip saddr");
    expect(thrLines[1]).toContain("limit rate over");
  });

  it("compiles PER-ENDPOINT structured action rules: every scoped proxy gets its own output+input pair (P1-R2-2)", () => {
    const twoProxies: JobGateTopology = {
      ...TOPOLOGY,
      proxyEndpoints: [
        { ip: "172.28.9.121", port: 13121 },
        { ip: "172.28.9.221", port: 2321 },
      ],
    };
    const g = compile(
      { egress_class: "allowlist", allowlist: ["registry.example-test"], max_external_bytes: "256KiB", budget_action: "deny" },
      twoProxies,
    );
    expect(g.budget.denyRules).toHaveLength(4);
    const perChain = new Map<string, number>();
    for (const r of g.budget.denyRules) perChain.set(r.chain, (perChain.get(r.chain) ?? 0) + 1);
    expect(perChain.get("output")).toBe(2);
    expect(perChain.get("input")).toBe(2);
    for (const r of g.budget.denyRules) {
      expect(r.comment).toContain(g.budget.actionId);
      expect(r.text).toContain(`ip ${r.chain === "output" ? "daddr" : "saddr"} ${r.ip} tcp ${r.chain === "output" ? "dport" : "sport"} ${r.port}`);
    }
    // the joined legacy text keeps the same per-proxy [output, input] order
    expect(g.budget.denyRuleText).toBe(g.budget.denyRules.map((r) => r.text).join("\n"));
    const t = compile(
      { egress_class: "internet", max_mbps: 8, max_external_bytes: "256KiB", budget_action: "throttle" },
      twoProxies,
    );
    expect(t.budget.throttleRules).toHaveLength(4);
    for (const r of t.budget.throttleRules) expect(r.text).toContain("limit rate over");
  });
});

describe("installPrecondition (F3 P1-5 — installer invariant, not caller convention)", () => {
  const noCap = { registered: false, capabilityId: null };
  it("refuses max_external_cost with no registered hard-cost capability", () => {
    const p = installPrecondition({ max_external_cost: 5 }, noCap);
    expect(p.ok).toBe(false);
    expect(p.reason).toBe("REFUSED_UNSUPPORTED_HARD_COST");
    expect(p.detail).toContain("BEFORE creating any namespace");
  });
  it("is satisfied without a cost budget and with a registered capability", () => {
    expect(installPrecondition({ max_external_cost: null }, noCap).ok).toBe(true);
    expect(installPrecondition({ max_external_cost: 5 }, { registered: true, capabilityId: "hard-cost-v1" }).ok).toBe(true);
  });
});

describe("evaluateAdmission (fail-closed BEFORE Runtime READY, N001 §5 + frozen cost rule + P1-2/P1-R2-1 currentness)", () => {
  const g = compile({ egress_class: "allowlist", allowlist: ["registry.example-test"] });
  const readyBinding: NetworkEnforcementBinding = { ...g.binding, status: "ready" };
  const identity = IDENTITY;
  const noCost = { egressClass: "allowlist", maxExternalBytes: null, maxExternalCost: null };
  const NO_CAPABILITY = { registered: false, capabilityId: null };
  const LIVE_OK = { rulesetVerified: true, heartbeatAgeMs: 120, heartbeatBudgetMs: 3000 };
  const expected = {
    policyRevision: g.policyRevision,
    enforcerId: g.binding.enforcerId,
    enforcerRevision: g.binding.enforcerRevision,
  };

  it("admits only with a ready, identity-matching, CURRENT binding, fresh live readback + heartbeat, and no unsupported cost request", () => {
    expect(
      evaluateAdmission({ requested: noCost, identity, expected, binding: readyBinding, live: LIVE_OK, hardCostCapability: NO_CAPABILITY }).decision,
    ).toBe("ADMIT");
  });

  it("REFUSES max_external_cost with no proven hard-cost capability, before any READY claim", () => {
    const d = evaluateAdmission({
      requested: { ...noCost, maxExternalCost: 5 },
      identity,
      expected,
      binding: readyBinding,
      live: LIVE_OK,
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
      expected,
      binding: readyBinding,
      live: LIVE_OK,
      hardCostCapability: { registered: true, capabilityId: "hard-cost-v1" },
    });
    expect(d.decision).toBe("ADMIT");
  });

  it("refuses a READY binding compiled for a DIFFERENT policy revision (stale currentness)", () => {
    const d = evaluateAdmission({
      requested: noCost,
      identity,
      expected: { ...expected, policyRevision: g.policyRevision.replace(/.$/, "0" === g.policyRevision.slice(-1) ? "1" : "0") },
      binding: readyBinding,
      live: LIVE_OK,
      hardCostCapability: NO_CAPABILITY,
    });
    expect(d.decision).toBe("REFUSED");
    expect(d.reason).toBe("REFUSED_POLICY_REVISION_MISMATCH");
  });

  it("refuses a READY bound to a different enforcer identity/revision", () => {
    const d = evaluateAdmission({
      requested: noCost,
      identity,
      expected: { ...expected, enforcerRevision: "n002-f3-probe-OTHER" },
      binding: readyBinding,
      live: LIVE_OK,
      hardCostCapability: NO_CAPABILITY,
    });
    expect(d.decision).toBe("REFUSED");
    expect(d.reason).toBe("REFUSED_ENFORCER_IDENTITY_MISMATCH");
  });

  it("refuses with no binding, non-ready binding, stale binding and identity mismatch", () => {
    expect(
      evaluateAdmission({ requested: noCost, identity, expected, binding: null, live: LIVE_OK, hardCostCapability: NO_CAPABILITY }).reason,
    ).toBe("REFUSED_NO_BINDING");
    expect(
      evaluateAdmission({
        requested: noCost,
        identity,
        expected,
        binding: { ...readyBinding, status: "installing" },
        live: LIVE_OK,
        hardCostCapability: NO_CAPABILITY,
      }).reason,
    ).toBe("REFUSED_BINDING_NOT_READY");
    expect(
      evaluateAdmission({
        requested: noCost,
        identity,
        expected,
        binding: { ...readyBinding, status: "unavailable" },
        live: LIVE_OK,
        hardCostCapability: NO_CAPABILITY,
      }).reason,
    ).toBe("REFUSED_BINDING_NOT_READY");
    expect(
      evaluateAdmission({
        requested: noCost,
        identity,
        expected,
        binding: { ...readyBinding, status: "stale" },
        live: LIVE_OK,
        hardCostCapability: NO_CAPABILITY,
      }).reason,
    ).toBe("REFUSED_STALE_BINDING");
    expect(
      evaluateAdmission({
        requested: noCost,
        identity: { ...identity, epoch: identity.epoch + 1 },
        expected,
        binding: readyBinding,
        live: LIVE_OK,
        hardCostCapability: NO_CAPABILITY,
      }).reason,
    ).toBe("REFUSED_IDENTITY_MISMATCH");
  });

  it("cost refusal precedes binding refusal (policy-level unsupported first)", () => {
    const d = evaluateAdmission({
      requested: { ...noCost, maxExternalCost: 1 },
      identity,
      expected,
      binding: null,
      live: LIVE_OK,
      hardCostCapability: NO_CAPABILITY,
    });
    expect(d.reason).toBe("REFUSED_UNSUPPORTED_HARD_COST");
  });

  // P1-R2-1: admission carries its OWN compulsory live currentness check —
  // a persisted ready binding alone is never sufficient.
  it("refuses a ready binding whose FRESH live readback fails at this admission boundary", () => {
    const d = evaluateAdmission({
      requested: noCost,
      identity,
      expected,
      binding: readyBinding,
      live: { ...LIVE_OK, rulesetVerified: false },
      hardCostCapability: NO_CAPABILITY,
    });
    expect(d.decision).toBe("REFUSED");
    expect(d.reason).toBe("REFUSED_LIVE_RULESET_MISMATCH");
    expect(d.detail).toContain("fails closed");
  });

  it("refuses a ready binding when the enforcer heartbeat is stale or over budget at this admission boundary", () => {
    const stale = evaluateAdmission({
      requested: noCost,
      identity,
      expected,
      binding: readyBinding,
      live: { ...LIVE_OK, heartbeatAgeMs: "STALE" },
      hardCostCapability: NO_CAPABILITY,
    });
    expect(stale.reason).toBe("REFUSED_ENFORCER_NOT_CURRENT");
    const over = evaluateAdmission({
      requested: noCost,
      identity,
      expected,
      binding: readyBinding,
      live: { ...LIVE_OK, heartbeatAgeMs: 3001 },
      hardCostCapability: NO_CAPABILITY,
    });
    expect(over.decision).toBe("REFUSED");
    expect(over.reason).toBe("REFUSED_ENFORCER_NOT_CURRENT");
  });
});

// ---------------------------------------------------------------------------
// F1-U1 (N002 production F1): compileJobGate determinism + policy_revision
// identity on PRODUCTION-shaped topology inputs (multi-resolver, multi-proxy,
// VPC-internal CIDRs, extra metadata deny endpoints) — the exact input shape
// the F1 GateRuntime and the control-plane gate intent deliver.
// ---------------------------------------------------------------------------

const PROD_TOPOLOGY: JobGateTopology = JobGateTopologySchema.parse({
  seq: 42,
  resolverIps: ["172.28.0.3", "172.28.0.4"],
  proxyEndpoints: [
    { ip: "172.28.0.27", port: 13128 },
    { ip: "172.28.0.27", port: 13129 },
    { ip: "172.28.0.28", port: 13128 },
  ],
  internalCidrs: ["172.28.0.0/16", "10.0.0.0/8"],
  metadataEndpoints: ["100.100.100.201"],
});

const PROD_SPEC = NetworkSpecSchema.parse({
  egress_class: "registries",
  allowlist: [],
  budget_action: "deny",
  max_external_bytes: 524288000,
  max_mbps: 16,
});

describe("F1-U1: production-topology compile determinism + revision identity", () => {
  const compileProd = () =>
    compileJobGate(
      { identity: IDENTITY, spec: PROD_SPEC, policy: compileEgressPolicy(PROD_SPEC), topology: PROD_TOPOLOGY, enforcer: ENFORCER },
      BOUND_AT,
    );

  it("identical production inputs compile to byte-identical rulesets and the same policy_revision", () => {
    const a = compileProd();
    const b = compileProd();
    expect(a.ruleset).toBe(b.ruleset);
    expect(a.policyRevision).toBe(b.policyRevision);
    expect(a.policyRevision).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the revision binds the EFFECTIVE metadata deny set (frozen union + extras), not the raw topology", () => {
    const withExtra = compileJobGate(
      {
        identity: IDENTITY,
        spec: PROD_SPEC,
        policy: compileEgressPolicy(PROD_SPEC),
        topology: { ...PROD_TOPOLOGY, metadataEndpoints: [] },
        enforcer: ENFORCER,
      },
      BOUND_AT,
    );
    expect(withExtra.policyRevision).not.toBe(compileProd().policyRevision);
    // but a reordered input array is the SAME intent: identical revision
    const reordered = compileJobGate(
      {
        identity: IDENTITY,
        spec: PROD_SPEC,
        policy: compileEgressPolicy(PROD_SPEC),
        topology: {
          ...PROD_TOPOLOGY,
          resolverIps: [...PROD_TOPOLOGY.resolverIps].reverse(),
          proxyEndpoints: [...PROD_TOPOLOGY.proxyEndpoints].reverse(),
          internalCidrs: [...PROD_TOPOLOGY.internalCidrs].reverse(),
        },
        enforcer: ENFORCER,
      },
      BOUND_AT,
    );
    expect(reordered.policyRevision).toBe(compileProd().policyRevision);
  });

  it("address allocation is deterministic per topology.seq and netns per identity", () => {
    const gate = compileProd();
    expect(gate.binding.netnsName).toBe(jobGateNetnsName(IDENTITY));
    expect(gate.binding.vethHost).toBe(jobGateVethNames(PROD_TOPOLOGY.seq).host);
    expect(gate.binding.jobAddrCidr).toBe(jobGateAddrs(PROD_TOPOLOGY.seq).jobCidr);
    expect(gate.binding.jobGateway).toBe(jobGateAddrs(PROD_TOPOLOGY.seq).gateway);
  });
});

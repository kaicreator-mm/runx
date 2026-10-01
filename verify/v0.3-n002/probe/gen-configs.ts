/**
 * gen-configs.ts — N002 F3 probe config generator (host-side, disposable).
 *
 * Compiles every probe scenario through the REAL @ecf/network modules
 * (compileJobGate + generateSquidConf) into dist/<job>/ artifacts consumed by
 * the in-worker enforcer and the in-egress per-job squids. Nothing here fakes
 * a gate: gate.nft/squid.conf/readback.json/binding.json are exactly what the
 * mechanism would install in production.
 *
 * readback.json carries the compiled EXACT ordered readback spec (per-chain
 * comment + verdict + canonical match tokens) the enforcer must diff the live
 * `nft -j` ruleset against before READY (F3 P1-2).
 *
 * Usage: pnpm exec tsx verify/v0.3-n002/probe/gen-configs.ts <distDir>
 */
import { mkdirSync, writeFileSync, copyFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NetworkSpecSchema,
  compileEgressPolicy,
  nowIso,
  type NetworkSpec,
} from "../../../packages/contracts/src/index.ts";
import {
  compileJobGate,
  effectiveMetadataEndpoints,
  generateSquidConf,
  type JobGateTopology,
} from "../../../packages/network/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(process.argv[2] ?? join(here, "..", "dist"));

// Emulated VPC topology (see docker/egress-init.sh + run-probe.sh).
const RESOLVER = "172.28.0.3";
const INTERNAL_CIDRS = ["172.28.0.0/24"];
const ENFORCER = { enforcerId: "ecf-enf-probe-w1", enforcerRevision: "n002-f3-probe-2", heartbeatTimeoutMs: 3000 };

/** Deterministic secondary proxy IP per job slot, OUTSIDE the internal CIDR
 * (so the internal allow can never reach another job's proxy listener). */
function proxyFor(seq: number): { ip: string; port: number } {
  return { ip: `172.28.9.${100 + seq}`, port: 13100 + seq };
}

interface Scenario {
  job: string;
  seq: number;
  spec: Record<string, unknown>;
  /** gate: real compiled hard gate; none: R001 baseline repro (NO gate);
   * naive: DNS-snapshot IP allowlist ANTIPATTERN (documented negative). */
  mode: "gate" | "none" | "naive";
  purpose: string;
  /** Optional per-scenario topology overrides (hostile-input scenarios). */
  topology?: Partial<JobGateTopology>;
}

const SCENARIOS: Scenario[] = [
  {
    job: "base-r001",
    seq: 1,
    spec: { egress_class: "allowlist", allowlist: ["*"] },
    mode: "none",
    purpose: "BASELINE-R001-REPRO: open netns, reproduces the R001 counterexamples (metadata HTTP 200, direct external, env-proxy is not enforcement)",
  },
  {
    job: "p-allow",
    seq: 2,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"], max_external_bytes: "512KiB", budget_action: "deny" },
    mode: "gate",
    purpose: "P01/P03/P04/P07a: packet path, metadata deny, direct-IP/DNS bypass, byte threshold deny",
  },
  {
    job: "p-none",
    seq: 3,
    spec: { egress_class: "none" },
    mode: "gate",
    purpose: "P03/§6.2: class none — no internal, no external, DNS only",
  },
  {
    job: "p-cost",
    seq: 4,
    spec: { egress_class: "internet", max_mbps: 50, max_external_cost: 5 },
    mode: "gate",
    purpose: "P08/P1-5: max_external_cost with NO registered hard-cost capability => installer precondition refusal + admission REFUSED before READY; ZERO resources ever created",
  },
  {
    job: "p-term",
    seq: 5,
    spec: { egress_class: "internet", max_mbps: 100, max_external_bytes: "256KiB", budget_action: "terminate" },
    mode: "gate",
    purpose: "P07b: byte threshold terminate action (single, idempotent)",
  },
  {
    job: "p-fc",
    seq: 7,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"] },
    mode: "gate",
    purpose: "P05b: enforcer death mid-run => watchdog fail-closed within the 3s budget, no unrestricted window",
  },
  {
    job: "p-stale",
    seq: 6,
    spec: { egress_class: "registries" },
    mode: "gate",
    purpose: "P06: teardown => binding stale; old identity re-admission refused; namespace gone",
  },
  {
    job: "p-reg",
    seq: 10,
    spec: { egress_class: "registries" },
    mode: "gate",
    purpose: "§6.2 registries semantics: declared dependency source reachable via scoped proxy; unrelated denied",
  },
  {
    job: "p-naive",
    seq: 8,
    spec: { egress_class: "allowlist", allowlist: ["trap.example-test"] },
    mode: "naive",
    purpose: "ANTIPATTERN (documented negative): DNS-snapshot IP allowlist admits attacker-chosen IP — why domain-scoped proxy enforcement is required",
  },
  {
    job: "p-nobinding",
    seq: 9,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"] },
    mode: "gate",
    purpose: "P02/P05a: admission with no binding / enforcer unavailable => REFUSED, no process, no traffic",
  },
  {
    job: "p-internal",
    seq: 11,
    spec: { egress_class: "internal" },
    mode: "gate",
    purpose: "P03/P2-4: class internal live metadata packet negative (no proxy, internal CIDRs only)",
  },
  {
    job: "p-internet",
    seq: 12,
    spec: { egress_class: "internet", max_mbps: 64, max_external_bytes: "4MiB", budget_action: "deny" },
    mode: "gate",
    purpose: "P03/P2-4: class internet live metadata packet negative + compiled max_mbps rate limit on the proxy allow",
  },
  {
    job: "p-throttle",
    seq: 13,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"], max_external_bytes: "256KiB", budget_action: "throttle" },
    mode: "gate",
    purpose: "P07c/P2-5: threshold throttle action = REAL kernel token-bucket rate cap (limit rate over 256 kbytes/s probe-declared target), never deny masquerading as throttle",
  },
  {
    job: "p-meter",
    seq: 14,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"], max_external_bytes: "512KiB", budget_action: "deny" },
    mode: "gate",
    purpose: "P9a/P1-4: nft counter-read FAILURE injection => fail-close (cut+failed), no healthy continuation, no durable action; recovery re-applies exactly once",
  },
  {
    job: "p-instfail",
    seq: 15,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"], max_external_bytes: "256KiB", budget_action: "deny" },
    mode: "gate",
    purpose: "P9b/P1-4: deny-rule INSTALL FAILURE injection => fail-close, actionId NOT durably applied; retry after recovery applies exactly once",
  },
  {
    job: "p-hb",
    seq: 16,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"] },
    mode: "gate",
    purpose: "P2c/P1-3: stale/missing enforcer heartbeat DURING install => install NOT ready, namespace destroyed",
  },
  {
    job: "p-hostile",
    seq: 17,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"] },
    mode: "gate",
    topology: {
      // ADVERSARIAL compile inputs: try to suppress the mandatory metadata
      // drops ([]) and route the metadata address through the internal allow.
      // The compiler unions the frozen set and orders drops first, so live
      // packets to metadata still DROP (F3 P1-1 negative).
      metadataEndpoints: [],
      internalCidrs: [...INTERNAL_CIDRS, "100.100.100.200/32"],
    },
    purpose: "P1-1 hostile-topology negative: metadataEndpoints=[] + metadata IP inside internalCidrs STILL drops every metadata packet",
  },
  {
    job: "p-tamper",
    seq: 18,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"] },
    mode: "gate",
    purpose: "P2d/P1-2 live malicious-rule negative: a same-comment altered proxy rule injected into the LIVE ruleset must fail exact re-verification, fail-close the binding and refuse admission",
  },
  {
    job: "p-hook",
    seq: 19,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"] },
    mode: "gate",
    purpose: "P1-R2-1a hook-mutation negative: the live output chain re-attached at hook forward (same name/policy/rules) must fail exact re-verification and admission",
  },
  {
    job: "p-burst",
    seq: 20,
    spec: { egress_class: "internet", max_mbps: 16, max_external_bytes: "64MiB", budget_action: "deny" },
    mode: "gate",
    purpose: "P1-R2-1b burst-mutation negative (widened rate-cap burst fails readback) + P1-R2-3 established-flow saturation: the declared 2 MiB/s cap sits FAR BELOW this topology's natural ~7 MiB/s proxy throughput, so a sustained ESTABLISHED download necessarily drives over-rate drops at the rate-cap rule before the established accept; the 64MiB budget stays above the 32MiB transfer so only the rate cap is exercised",
  },
  {
    job: "p-multiproxy",
    seq: 21,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"], max_external_bytes: "256KiB", budget_action: "deny" },
    mode: "gate",
    topology: {
      // TWO scoped proxy endpoints: the budget deny must gate EVERY endpoint
      // in BOTH directions (per-endpoint cardinality, P1-R2-2) — a ">=1 rule
      // per direction" check would leave the second proxy ungated.
      proxyEndpoints: [
        { ip: "172.28.9.121", port: 23121 },
        { ip: "172.28.9.221", port: 2321 },
      ],
    },
    purpose: "P1-R2-2 multi-proxy budget negative (clean action): threshold crossing installs per-endpoint output+input deny rules for BOTH proxies and BOTH external paths go dark",
  },
  {
    job: "p-multiproxy2",
    seq: 24,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"], max_external_bytes: "256KiB", budget_action: "deny" },
    mode: "gate",
    topology: {
      // second two-endpoint scenario for the PARTIAL-failure negative: the
      // injected nft shim fails installs for port 2322 only, so the FIRST
      // endpoint's rules install while the second endpoint's fail — the
      // enforcer must fail the job closed with NO durable actionId, and a
      // later recovery applies ALL rules exactly once (fresh actionId state).
      proxyEndpoints: [
        { ip: "172.28.9.122", port: 23122 },
        { ip: "172.28.9.222", port: 2322 },
      ],
    },
    purpose: "P1-R2-2 multi-proxy PARTIAL-install-failure negative: second-endpoint rule install fails => fail-close, no durable action; recovery applies all per-endpoint rules exactly once",
  },
  {
    job: "p-wdretry",
    seq: 22,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"] },
    mode: "gate",
    purpose: "P1-R2-4/P2-R2-1 watchdog retry negative: an injected one-shot veth-deletion failure must be retried to a VERIFIED cut, with per-veth completion timestamps on the monotonic clock",
  },
  {
    job: "p-wdblock",
    seq: 23,
    spec: { egress_class: "allowlist", allowlist: ["registry.example-test"] },
    mode: "gate",
    purpose: "P1-R2-4 watchdog kill-switch fallback negative: with veth deletion persistently failing, the watchdog must install and VERIFY head-of-chain drop rules (verified block) — a failclosed marker alone is never accepted as packet darkness",
  },
];

/** Squid classifier endpoints for the emulated platform. */
function squidEndpoints(): Record<string, string[]> {
  return {
    platformEndpoints: ["internal.example-test"],
    ossEndpoints: [],
    acrEndpoints: [],
    npmProxy: [],
    pypiProxy: [],
    mavenProxy: [],
    gitMirror: [],
    osMirror: [],
    registeredSources: ["registry.example-test"],
    internalCidrs: INTERNAL_CIDRS,
    blockedHighRisk: [],
  };
}

function compileScenario(s: Scenario): Record<string, unknown> {
  const spec: NetworkSpec = NetworkSpecSchema.parse(s.spec);
  const policy = compileEgressPolicy(spec);
  const proxy = proxyFor(s.seq);
  // class none enforces no external path at all (no proxy endpoint compiled);
  // non-gate probe modes still compile a full gate for identity/budget records
  // but overwrite gate.nft with their scenario-specific ruleset below.
  const isRealGate = s.mode === "gate";
  // proxy leg exists only for classes with a scoped external path; internal
  // (and none) compile NO proxy endpoint — their gate allows no egress leg.
  const withProxyLeg = ["registries", "allowlist", "internet"].includes(policy.egress_class);
  const topology: JobGateTopology = {
    seq: s.seq,
    resolverIps: [RESOLVER],
    proxyEndpoints: withProxyLeg ? [proxy] : [],
    internalCidrs: INTERNAL_CIDRS,
    ...(s.topology ?? {}),
  };
  // effective endpoints AFTER scenario overrides (p-multiproxy supplies two)
  const endpoints = topology.proxyEndpoints.length > 0 ? topology.proxyEndpoints : withProxyLeg ? [proxy] : [];
  const primary = endpoints[0] ?? proxy;
  const gate = compileJobGate(
    { identity: { jobId: s.job, leaseId: `lease-${s.job}`, epoch: 1 }, spec, policy, topology, enforcer: ENFORCER },
    nowIso(),
  );

  const out: Record<string, unknown> = {
    scenario: {
      job: s.job,
      seq: s.seq,
      mode: s.mode,
      purpose: s.purpose,
      egressClass: policy.egress_class,
      allowLabels: ["ecf:allow:established", "ecf:allow:loopback", "ecf:allow:dns",
        ...(policy.egress_class !== "none" ? ["ecf:allow:internal"] : []),
        ...(endpoints.length > 0 ? ["ecf:allow:egress-proxy"] : [])],
      gateMode: s.mode,
    },
    addr: {
      netns: gate.binding.netnsName,
      vethHost: gate.binding.vethHost,
      vethJob: gate.binding.vethJob,
      jobCidr: gate.binding.jobAddrCidr,
      jobGateway: gate.binding.jobGateway,
      resolver: RESOLVER,
      proxyIp: primary.ip,
      proxyPort: primary.port,
      // every scoped proxy endpoint (multi-proxy scenarios carry >1): index 0
      // listens on squid.conf, index i on squid-ep<i>.conf
      proxyEndpoints: endpoints.map((p) => ({ ip: p.ip, port: p.port })),
      // only jobs with a live scoped proxy inherit a proxy env (production
      // parity: no proxy env when the class/mode has no proxy leg); steps
      // inherit the FIRST endpoint's env (scenario drivers may target the
      // others explicitly, e.g. the multi-proxy budget negative)
      proxyEnv:
        isRealGate && endpoints.length > 0 ? `http://${primary.ip}:${primary.port}` : "",
      useSquid: isRealGate && endpoints.length > 0,
    },
    // the exact compile topology + the EFFECTIVE metadata deny set (union),
    // so cross-verification reconstructs the compiled gate byte-for-byte
    topology: {
      ...topology,
      effectiveMetadataEndpoints: effectiveMetadataEndpoints(topology),
    },
    binding: gate.binding,
    budget: {
      maxExternalBytes: gate.budget.maxExternalBytes,
      action: gate.budget.action,
      actionId: gate.budget.actionId,
      // newline-joined BIDIRECTIONAL action rules (output line, then its
      // input mirror); the enforcer installs them line-by-line
      denyRulesText: gate.budget.denyRuleText ?? "",
      throttleRulesText: gate.budget.throttleRuleText ?? "",
      throttleRateKbytes: gate.budget.throttleRateKbytes,
      // structured per-(endpoint, direction) rules — the enforcer's exact
      // cardinality contract (P1-R2-2): every endpoint, both directions,
      // exactly once each
      denyRules: gate.budget.denyRules,
      throttleRules: gate.budget.throttleRules,
    },
    maxMbps: policy.max_mbps ?? null,
    policyRevision: gate.policyRevision,
    spec,
    compiledPolicy: policy,
    readinessChecks: gate.readinessChecks,
  };

  if (s.mode === "gate") {
    writeText(s.job, "gate.nft", gate.ruleset);
    // EXACT ordered readback spec for the in-worker enforcer diff (P1-2).
    writeText(s.job, "readback.json", `${JSON.stringify(gate.readbackRules, null, 2)}\n`);
    endpoints.forEach((ep, i) => {
      // REAL per-endpoint scoped squid config from the repo's deterministic
      // generator. Every per-endpoint path carries the index suffix so the
      // deploy-time instance state dirs mkdir'ed by run-probe.sh match
      // EXACTLY (a mismatched cache_dir fails squid's swap verification).
      const conf = generateSquidConf(policy, squidEndpoints(), {
        listenPort: `${ep.ip}:${ep.port}`,
        cacheDir: `/var/spool/squid-${s.job}-${i}`,
        cacheSizeMb: 32,
        maxObjectSize: "64 MB",
        accessLogPath: `/var/log/squid/${s.job}-${i}-access.log`,
      });
      writeText(s.job, i === 0 ? "squid.conf" : `squid-ep${i}.conf`, conf);
    });
  } else if (s.mode === "naive") {
    // ANTIPATTERN ruleset — NOT produced by compileJobGate. Snapshot allowlist:
    // resolve trap.example-test at install time (198.51.100.66) and allow that
    // IP directly. Attacker-controlled DNS therefore picks the firewall rule.
    const naive = [
      "#!/usr/sbin/nft -f",
      "# NAIVE-ANTIPATTERN ruleset (N002 probe): DNS-snapshot IP allowlist.",
      "# NOT the adopted mechanism — exists only to demonstrate the bypass.",
      "table inet ecf_job {",
      '    chain output {',
      "        type filter hook output priority filter; policy drop;",
      '        oifname "lo" accept',
      "        ct state established,related accept",
      `        ip daddr ${RESOLVER} udp dport 53 accept`,
      `        ip daddr ${RESOLVER} tcp dport 53 accept`,
      "        # snapshot of trap.example-test DNS at install time:",
      "        ip daddr 198.51.100.66 tcp dport 80 accept",
      "    }",
      "}",
      "",
    ].join("\n");
    writeText(s.job, "gate.nft", naive);
  }
  // mode "none": baseline — deliberately NO gate file (open namespace).

  writeText(s.job, "gate.json", JSON.stringify(out, null, 2) + "\n");
  return out;
}

// tiny helpers ---------------------------------------------------------------
function writeText(job: string, name: string, text: string): void {
  mkdirSync(join(dist, job), { recursive: true });
  writeFileSync(join(dist, job, name), text.replace(/\r\n/g, "\n"), "utf8");
}

function main(): void {
  mkdirSync(dist, { recursive: true });
  const manifest: Record<string, unknown> = {
    generatedAt: nowIso(),
    generator: "verify/v0.3-n002/probe/gen-configs.ts",
    topology: { resolver: RESOLVER, internalCidrs: INTERNAL_CIDRS, enforcer: ENFORCER },
    jobs: {} as Record<string, unknown>,
  };
  for (const s of SCENARIOS) {
    const out = compileScenario(s);
    (manifest.jobs as Record<string, unknown>)[s.job] = {
      seq: s.seq,
      mode: s.mode,
      policyRevision: out.policyRevision,
      netns: (out.addr as { netns: string }).netns,
      proxies:
        s.mode === "gate"
          ? ((out.addr as { proxyEndpoints: Array<{ ip: string; port: number }> }).proxyEndpoints)
          : null,
    };
  }
  writeText(".", "manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  copyFileSync(join(here, "..", "docker", "egress-init.sh"), join(dist, "egress-init.sh.copy"));
  console.log(`wrote ${SCENARIOS.length} scenario configs to ${dist}`);
}

main();

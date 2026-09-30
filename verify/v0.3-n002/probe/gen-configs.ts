/**
 * gen-configs.ts — N002 F3 probe config generator (host-side, disposable).
 *
 * Compiles every probe scenario through the REAL @ecf/network modules
 * (compileJobGate + generateSquidConf) into dist/<job>/ artifacts consumed by
 * the in-worker enforcer and the in-egress per-job squids. Nothing here fakes
 * a gate: gate.nft/squid.conf/binding.json are exactly what the mechanism
 * would install in production.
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
  jobGateAddrs,
  jobGateVethNames,
  generateSquidConf,
  type JobGateTopology,
} from "../../../packages/network/src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(process.argv[2] ?? join(here, "..", "dist"));

// Emulated VPC topology (see docker/egress-init.sh + run-probe.sh).
const RESOLVER = "172.28.0.3";
const INTERNAL_CIDRS = ["172.28.0.0/24"];
const ENFORCER = { enforcerId: "ecf-enf-probe-w1", enforcerRevision: "n002-f3-probe-1", heartbeatTimeoutMs: 3000 };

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
    purpose: "P08: max_external_cost with NO registered hard-cost capability => admission REFUSED before READY; nothing installed",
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
    purpose: "P05b: enforcer death mid-run => watchdog fail-closed, no unrestricted window",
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
  const topology: JobGateTopology = {
    seq: s.seq,
    resolverIps: [RESOLVER],
    proxyEndpoints: policy.egress_class === "none" ? [] : [proxy],
    internalCidrs: INTERNAL_CIDRS,
  };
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
        ...(topology.proxyEndpoints.length > 0 ? ["ecf:allow:egress-proxy"] : [])],
      gateMode: s.mode,
    },
    addr: {
      netns: gate.binding.netnsName,
      vethHost: gate.binding.vethHost,
      vethJob: gate.binding.vethJob,
      jobCidr: gate.binding.jobAddrCidr,
      jobGateway: gate.binding.jobGateway,
      resolver: RESOLVER,
      proxyIp: proxy.ip,
      proxyPort: proxy.port,
      // only jobs with a live scoped proxy inherit a proxy env (production
      // parity: no proxy env when the class/mode has no proxy leg)
      proxyEnv:
        isRealGate && topology.proxyEndpoints.length > 0 ? `http://${proxy.ip}:${proxy.port}` : "",
      useSquid: isRealGate && topology.proxyEndpoints.length > 0,
    },
    binding: gate.binding,
    budget: {
      maxExternalBytes: gate.budget.maxExternalBytes,
      action: gate.budget.action,
      actionId: gate.budget.actionId,
      denyRuleArgs: gate.budget.denyRuleText?.split(" ") ?? null,
    },
    policyRevision: gate.policyRevision,
    spec,
    compiledPolicy: policy,
    readinessChecks: gate.readinessChecks,
  };

  if (s.mode === "gate") {
    writeText(s.job, "gate.nft", gate.ruleset);
    if (topology.proxyEndpoints.length > 0) {
      // REAL per-job scoped squid config from the repo's deterministic generator.
      const conf = generateSquidConf(policy, squidEndpoints(), {
        listenPort: `${proxy.ip}:${proxy.port}`,
        cacheDir: `/var/spool/squid-${s.job}`,
        cacheSizeMb: 32,
        maxObjectSize: "64 MB",
        accessLogPath: `/var/log/squid/${s.job}-access.log`,
      });
      writeText(s.job, "squid.conf", conf);
    }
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
      `        # snapshot of trap.example-test DNS at install time:`,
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
      proxy: s.mode === "gate" ? proxyFor(s.seq) : null,
    };
  }
  writeText(".", "manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  copyFileSync(join(here, "..", "docker", "egress-init.sh"), join(dist, "egress-init.sh.copy"));
  console.log(`wrote ${SCENARIOS.length} scenario configs to ${dist}`);
}

main();

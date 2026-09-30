/**
 * N002 F3 mechanism-probe compiler: per-job network-namespace hard gate.
 *
 * Frozen N001 (blob 54491ead…) requires, before Runtime READY:
 *   resolve NetworkSpec -> immutable policy_revision
 *   -> install/bind policy at the REAL packet enforcement boundary
 *   -> verify exact policy_revision + enforcer identity/currentness
 *   -> enforcement READY -> job process may start (fail-closed otherwise).
 *
 * This module compiles that boundary for the candidate mechanism proven in
 * verify/v0.3-n002: a dedicated Linux network namespace per job, whose nftables
 * output chain is default-deny with exactly these allows:
 *   - loopback + established/related (conntrack);
 *   - provider metadata endpoints: explicit counted DROP before every allow,
 *     regardless of egress class (§N001 6.1);
 *   - approved DNS resolvers (udp/tcp 53) only;
 *   - platform/VPC internal CIDRs when the egress class permits internal;
 *   - the per-job scoped egress proxy endpoint (ip:port) — the ONLY path to
 *     external destinations. Direct-IP and DNS-rebinding therefore cannot
 *     bypass domain/class policy: no other address is routable from the netns.
 *
 * Everything here is pure and deterministic: identical input -> identical
 * ruleset bytes and identical policy_revision digest. It compiles intent; it
 * does NOT install anything (installation/verification is the enforcer's job,
 * exercised for real in verify/v0.3-n002 on a production-faithful worker).
 *
 * This is F3 probe material, NOT product wiring: no runtime seam of the
 * node-agent/control-plane imports this module yet.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  EcfError,
  METADATA_ENDPOINTS,
  NetworkSpecSchema,
  stableStringify,
  type EgressPolicy,
  type NetworkSpec,
} from "@ecf/contracts";
import { validateNetworkSpec } from "./policy.ts";

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** Execution identity the binding must match exactly (N001 §3/§4). */
export const JobGateIdentitySchema = z.object({
  jobId: z.string().min(1),
  leaseId: z.string().min(1),
  epoch: z.number().int().nonnegative(),
});
export type JobGateIdentity = z.infer<typeof JobGateIdentitySchema>;

export const JobGateProxyEndpointSchema = z.object({
  ip: z.string().min(1),
  port: z.number().int().min(1).max(65535),
});
export type JobGateProxyEndpoint = z.infer<typeof JobGateProxyEndpointSchema>;

/**
 * Worker-side network topology the gate is compiled against. These are the
 * addresses the enforcer materializes (netns, veth, routes) before READY.
 */
export const JobGateTopologySchema = z.object({
  /** Per-worker ordinal allocating veth/IP/ports deterministically. */
  seq: z.number().int().min(1).max(250),
  /** Approved DNS resolvers (VPC-internal). Anything else is dropped. */
  resolverIps: z.array(z.string().min(1)).min(1),
  /** Per-job scoped egress proxy endpoints (ip:port). */
  proxyEndpoints: z.array(JobGateProxyEndpointSchema).default([]),
  /** VPC/platform internal CIDRs reachable when the class allows internal. */
  internalCidrs: z.array(z.string().min(1)).default([]),
  /** Non-overridable metadata deny set. Defaults to the frozen contract set. */
  metadataEndpoints: z.array(z.string().min(1)).default([...METADATA_ENDPOINTS]),
});
export type JobGateTopology = z.infer<typeof JobGateTopologySchema>;

/** Enforcer identity/currentness carried in the binding (N001 §4). */
export const EnforcerIdentitySchema = z.object({
  enforcerId: z.string().min(1),
  enforcerRevision: z.string().min(1),
  /** Heartbeat staleness budget the watchdog enforces (ms). */
  heartbeatTimeoutMs: z.number().int().min(100).default(3000),
});
export type EnforcerIdentity = z.infer<typeof EnforcerIdentitySchema>;

export const JobGateCompileInputSchema = z.object({
  identity: JobGateIdentitySchema,
  spec: NetworkSpecSchema,
  policy: z.custom<EgressPolicy>(),
  topology: JobGateTopologySchema,
  enforcer: EnforcerIdentitySchema,
});
export type JobGateCompileInput = z.infer<typeof JobGateCompileInputSchema>;

// ---------------------------------------------------------------------------
// Policy revision identity (N001 §3)
// ---------------------------------------------------------------------------

/**
 * Immutable policy_revision: sha256 over the canonical JSON of EVERY input
 * that affects allow/deny/budget behavior — the compiled policy, the worker
 * topology it is compiled against (resolvers/proxy/internal/metadata) and the
 * enforcer identity. Execution identity (job/lease/epoch) is deliberately NOT
 * part of the revision: the binding, not the revision, carries identity.
 */
export function policyRevisionDigest(
  policy: EgressPolicy,
  topology: JobGateTopology,
  enforcer: EnforcerIdentity,
): string {
  const topo = JobGateTopologySchema.parse(topology);
  const canonical = stableStringify({
    v: 1,
    policy: {
      egress_class: policy.egress_class,
      allowed_categories: [...policy.allowed_categories].sort(),
      allowed_domains: [...policy.allowed_domains].sort(),
      blocked_endpoints: [...policy.blocked_endpoints].sort(),
      max_mbps: policy.max_mbps ?? null,
      max_external_bytes: policy.max_external_bytes ?? null,
      max_external_cost: policy.max_external_cost ?? null,
      budget_action: policy.budget_action,
    },
    topology: {
      resolverIps: [...topo.resolverIps].sort(),
      proxyEndpoints: [...topo.proxyEndpoints].map((p) => `${p.ip}:${p.port}`).sort(),
      internalCidrs: [...topo.internalCidrs].sort(),
      metadataEndpoints: [...topo.metadataEndpoints].sort(),
    },
    enforcer: {
      enforcerId: enforcer.enforcerId,
      enforcerRevision: enforcer.enforcerRevision,
      heartbeatTimeoutMs: enforcer.heartbeatTimeoutMs,
    },
  });
  return createHash("sha256").update(canonical).digest("hex");
}

// ---------------------------------------------------------------------------
// Enforcement binding (N001 §4)
// ---------------------------------------------------------------------------

export const BindingStatusSchema = z.enum(["installing", "ready", "stale", "unavailable", "failed"]);
export type BindingStatus = z.infer<typeof BindingStatusSchema>;

export const NetworkEnforcementBindingSchema = z.object({
  jobId: z.string(),
  leaseId: z.string(),
  epoch: z.number().int(),
  policyRevision: z.string().min(1),
  enforcerId: z.string().min(1),
  enforcerRevision: z.string().min(1),
  boundAt: z.string().min(1),
  status: BindingStatusSchema,
  /** Materialized gate addresses — the enforcer must match these exactly. */
  netnsName: z.string(),
  vethHost: z.string(),
  vethJob: z.string(),
  jobAddrCidr: z.string(),
  jobGateway: z.string(),
});
export type NetworkEnforcementBinding = z.infer<typeof NetworkEnforcementBindingSchema>;

// ---------------------------------------------------------------------------
// Deterministic addressing helpers
// ---------------------------------------------------------------------------

const JOB_PREFIX = "10.221"; // RFC1918 space dedicated to per-job veth links

export function jobGateNetnsName(identity: JobGateIdentity): string {
  return `ecf-j-${sanitize(identity.jobId)}`;
}
export function jobGateVethNames(seq: number): { host: string; job: string } {
  const s = seq.toString(36);
  return { host: `ecfv${s}`, job: `ecfj${s}` };
}
export function jobGateAddrs(seq: number): { jobCidr: string; jobIp: string; gateway: string } {
  return {
    jobCidr: `${JOB_PREFIX}.${seq}.2/30`,
    jobIp: `${JOB_PREFIX}.${seq}.2`,
    gateway: `${JOB_PREFIX}.${seq}.1`,
  };
}

function sanitize(token: string): string {
  return token.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
}

// ---------------------------------------------------------------------------
// Ruleset compilation
// ---------------------------------------------------------------------------

/** Comment labels the verifier reads back from live nftables JSON. */
export const NFT_COMMENT = {
  revision: "ecf:policy-rev",
  established: "ecf:allow:established",
  loopback: "ecf:allow:loopback",
  metadata: "ecf:deny:metadata",
  dns: "ecf:allow:dns",
  internal: "ecf:allow:internal",
  proxy: "ecf:allow:egress-proxy",
  budgetDeny: "ecf:deny:budget",
  defaultIn: "ecf:deny:default-input",
} as const;

const CLASSES_WITH_INTERNAL = new Set(["internal", "registries", "allowlist", "internet"]);
const CLASSES_WITH_PROXY = new Set(["registries", "allowlist", "internet"]);

function ipv4(endpoint: string): boolean {
  return !endpoint.includes(":");
}

export interface CompiledJobGate {
  policyRevision: string;
  /** nft -f input for the job network namespace. Deterministic bytes. */
  ruleset: string;
  binding: NetworkEnforcementBinding;
  /** Ordered readiness gate the enforcer must pass before READY (N001 §5). */
  readinessChecks: ReadonlyArray<{ id: string; description: string }>;
  /** The budget action plan bound to this exact revision. */
  budget: {
    maxExternalBytes: number | null;
    action: "deny" | "throttle" | "terminate";
    /** Stable identity for idempotent destructive actions (N001 §9). */
    actionId: string;
    /** Rule text the enforcer installs when the byte threshold is crossed. */
    denyRuleText: string | null;
  };
}

export function compileJobGate(input: JobGateCompileInput, boundAt: string): CompiledJobGate {
  const { identity, spec, policy, topology, enforcer } = JobGateCompileInputSchema.parse(input);
  validateNetworkSpec(spec as NetworkSpec);
  const revision = policyRevisionDigest(policy, topology, enforcer);
  const rev16 = revision.slice(0, 16);
  const netnsName = jobGateNetnsName(identity);
  const veth = jobGateVethNames(topology.seq);
  const addrs = jobGateAddrs(topology.seq);

  const metadata4 = [...topology.metadataEndpoints].filter(ipv4).sort();
  const metadata6 = [...topology.metadataEndpoints].filter((e) => !ipv4(e)).sort();
  const resolvers = [...topology.resolverIps].sort();
  const internal = [...topology.internalCidrs].sort();
  const proxies = [...topology.proxyEndpoints]
    .map((p) => ({ ...p, key: `${p.ip}:${p.port}` }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const withInternal = CLASSES_WITH_INTERNAL.has(policy.egress_class);
  const withProxy = CLASSES_WITH_PROXY.has(policy.egress_class);
  if (withProxy && proxies.length === 0) {
    throw new EcfError(
      "validation",
      `egress_class "${policy.egress_class}" requires at least one scoped proxy endpoint`,
    );
  }

  const lines: string[] = [];
  lines.push("#!/usr/sbin/nft -f");
  lines.push("# ECF per-job network-namespace hard gate — generated by @ecf/network (deterministic)");
  lines.push(`# job=${identity.jobId} lease=${identity.leaseId} epoch=${identity.epoch}`);
  lines.push(`# policy-revision=${revision}`);
  lines.push("# N001 §5: fail-closed — policy drop unless explicitly allowed below.");
  lines.push("table inet ecf_job {");
  lines.push('    chain input {');
  lines.push("        type filter hook input priority filter; policy drop;");
  lines.push(`        iifname "lo" counter accept comment "${NFT_COMMENT.loopback}"`);
  lines.push("        # §N001 6.1: metadata sources dropped in EVERY class (mirror of output).");
  for (const m of metadata4) {
    lines.push(`        ip saddr ${m} counter drop comment "${NFT_COMMENT.metadata}"`);
  }
  for (const m of metadata6) {
    lines.push(`        ip6 saddr ${m} counter drop comment "${NFT_COMMENT.metadata}"`);
  }
  for (const r of resolvers) {
    lines.push(`        ip saddr ${r} udp sport 53 counter accept comment "${NFT_COMMENT.dns}"`);
    lines.push(`        ip saddr ${r} tcp sport 53 counter accept comment "${NFT_COMMENT.dns}"`);
  }
  if (withInternal && internal.length > 0) {
    for (const cidr of internal) {
      lines.push(`        ip saddr ${cidr} counter accept comment "${NFT_COMMENT.internal}"`);
    }
  }
  if (withProxy) {
    for (const p of proxies) {
      lines.push(
        `        ip saddr ${p.ip} tcp sport ${p.port} counter accept comment "${NFT_COMMENT.proxy}"`,
      );
    }
  }
  lines.push(`        ct state established,related counter accept comment "${NFT_COMMENT.established}"`);
  lines.push(`        counter drop comment "${NFT_COMMENT.defaultIn}"`);
  lines.push("    }");
  lines.push("    chain output {");
  lines.push("        type filter hook output priority filter; policy drop;");
  // Revision identity + total-egress counter: a bare counter rule (no verdict)
  // tags the ruleset so readback verification can bind the live chain to the
  // exact intended revision (N001 §4 check 2).
  lines.push(`        counter comment "${NFT_COMMENT.revision}=${rev16}"`);
  lines.push(`        oifname "lo" counter accept comment "${NFT_COMMENT.loopback}"`);
  lines.push("        # §N001 6.1 metadata: dropped in EVERY class, before any allow.");
  for (const m of metadata4) {
    lines.push(`        ip daddr ${m} counter drop comment "${NFT_COMMENT.metadata}"`);
  }
  for (const m of metadata6) {
    lines.push(`        ip6 daddr ${m} counter drop comment "${NFT_COMMENT.metadata}"`);
  }
  lines.push("        # approved DNS resolvers only (§N001 6.2 DNS must not bypass policy).");
  for (const r of resolvers) {
    lines.push(`        ip daddr ${r} udp dport 53 counter accept comment "${NFT_COMMENT.dns}"`);
    lines.push(`        ip daddr ${r} tcp dport 53 counter accept comment "${NFT_COMMENT.dns}"`);
  }
  if (withInternal && internal.length > 0) {
    lines.push("        # VPC/platform internal destinations allowed by this class.");
    for (const cidr of internal) {
      lines.push(`        ip daddr ${cidr} counter accept comment "${NFT_COMMENT.internal}"`);
    }
  }
  if (withProxy) {
    lines.push("        # scoped egress proxy — the ONLY external path (direct-IP impossible).");
    for (const p of proxies) {
      lines.push(
        `        ip daddr ${p.ip} tcp dport ${p.port} counter accept comment "${NFT_COMMENT.proxy}"`,
      );
    }
  }
  lines.push("        # established flows LAST: every packet is classified (and counted) by its");
  lines.push("        # own destination rule first, so per-rule byte counters see whole flows;");
  lines.push("        # a flow only exists if its destination rule allowed it, so accepting it");
  lines.push("        # here changes no semantics (same allow set, exact packet metering).");
  lines.push(`        ct state established,related counter accept comment "${NFT_COMMENT.established}"`);
  lines.push("        # everything else: dropped by chain policy (fail-closed).");
  lines.push("    }");
  lines.push("}");

  const maxExternalBytes = policy.max_external_bytes ?? null;
  const actionId = createHash("sha256")
    .update(`${identity.jobId}|${identity.leaseId}|${identity.epoch}|${revision}|budget`)
    .digest("hex")
    .slice(0, 16);
  const denyRuleText =
    proxies.length > 0
      ? proxies
          .map(
            (p) =>
              `insert rule inet ecf_job output ip daddr ${p.ip} tcp dport ${p.port} counter drop comment "${NFT_COMMENT.budgetDeny}:${actionId}"`,
          )
          .join("\n")
      : null;

  const binding: NetworkEnforcementBinding = {
    ...identity,
    policyRevision: revision,
    enforcerId: enforcer.enforcerId,
    enforcerRevision: enforcer.enforcerRevision,
    boundAt,
    status: "installing",
    netnsName,
    vethHost: veth.host,
    vethJob: veth.job,
    jobAddrCidr: addrs.jobCidr,
    jobGateway: addrs.gateway,
  };

  return {
    policyRevision: revision,
    ruleset: `${lines.join("\n")}\n`,
    binding,
    readinessChecks: [
      { id: "netns-exists", description: `network namespace ${netnsName} exists on the worker` },
      { id: "veth-materialized", description: `veth ${veth.host}/${veth.job} up, ${addrs.jobCidr} + default via ${addrs.gateway} inside the namespace` },
      { id: "ruleset-installed", description: "nft -j list ruleset in the namespace structurally equals the compiled gate (policy drop, metadata denies, exact allow set)" },
      { id: "revision-current", description: `live ruleset carries ${NFT_COMMENT.revision}=${rev16}` },
      { id: "enforcer-current", description: `enforcer ${enforcer.enforcerId}@${enforcer.enforcerRevision} heartbeat within ${enforcer.heartbeatTimeoutMs}ms` },
      ...(withProxy
        ? [{ id: "proxy-reachable", description: "TCP connect from inside the namespace to every scoped proxy endpoint succeeds" }]
        : []),
      { id: "resolver-reachable", description: "DNS query from inside the namespace to an approved resolver succeeds" },
    ],
    budget: {
      maxExternalBytes,
      action: policy.budget_action,
      actionId,
      denyRuleText,
    },
  };
}

// ---------------------------------------------------------------------------
// Live ruleset verification (structural, against `nft -j list ruleset`)
// ---------------------------------------------------------------------------

export interface RulesetVerification {
  ok: boolean;
  mismatches: string[];
}

interface NftJsonRule {
  comment?: unknown;
  expr?: unknown;
}

/** Collect rules of `chain` in table inet ecf_job from `nft -j list ruleset`.
 * nft emits rule objects grouped AFTER all chain declarations, so filter by
 * each rule's own chain/table/family fields (not document order). */
function collectChainRules(nftJson: unknown, chain: string): NftJsonRule[] {
  const root = nftJson as { nftables?: Array<Record<string, unknown>> };
  const out: NftJsonRule[] = [];
  for (const item of root?.nftables ?? []) {
    if (!item.rule) continue;
    const r = item.rule as { family?: string; table?: string; chain?: string };
    if (r.family === "inet" && r.table === "ecf_job" && r.chain === chain) {
      out.push(item.rule as NftJsonRule);
    }
  }
  return out;
}

function ruleComment(rule: NftJsonRule): string {
  return typeof rule.comment === "string" ? rule.comment : "";
}

function ruleHasVerdict(rule: NftJsonRule, verdict: "accept" | "drop"): boolean {
  const exprs = Array.isArray(rule.expr) ? (rule.expr as Array<Record<string, unknown>>) : [];
  return exprs.some((e) => verdict in e);
}

function ruleExprText(rule: NftJsonRule): string {
  return JSON.stringify(rule.expr ?? []);
}

/**
 * Verify the LIVE ruleset JSON from inside the job namespace against the
 * compiled expectation: default-drop output policy, the revision tag, one
 * counted metadata deny per endpoint, and exactly the expected allow set —
 * no foreign accept rules (N001 §4 checks 2/4).
 */
export function verifyLiveRuleset(
  expected: { policyRevision: string; topology: JobGateTopology; egressClass: string },
  liveJson: unknown,
): RulesetVerification {
  const mismatches: string[] = [];
  const topology = JobGateTopologySchema.parse(expected.topology);
  const root = liveJson as { nftables?: Array<Record<string, unknown>> };
  const chains = new Map<string, { policy?: unknown }>();
  for (const item of root?.nftables ?? []) {
    if (item.chain) {
      const ch = item.chain as { family?: string; table?: string; name?: string; policy?: unknown };
      if (ch.family === "inet" && ch.table === "ecf_job") chains.set(ch.name ?? "", ch);
    }
  }
  const output = chains.get("output");
  const input = chains.get("input");
  if (!output) mismatches.push("missing chain inet ecf_job/output");
  if (!input) mismatches.push("missing chain inet ecf_job/input");
  if (output && output.policy !== "drop") mismatches.push("output policy is not drop");
  if (input && input.policy !== "drop") mismatches.push("input policy is not drop");
  if (mismatches.length > 0) return { ok: false, mismatches };

  const rules = collectChainRules(liveJson, "output");
  const comments = rules.map(ruleComment);
  const revTag = comments.find((c) => c.startsWith(`${NFT_COMMENT.revision}=`));
  const expectedRev = expected.policyRevision.slice(0, 16);
  if (revTag !== `${NFT_COMMENT.revision}=${expectedRev}`) {
    mismatches.push(`revision tag mismatch: live="${revTag ?? "(absent)"}" expected=...${expectedRev}`);
  }

  const withInternal = CLASSES_WITH_INTERNAL.has(expected.egressClass);
  const withProxy = CLASSES_WITH_PROXY.has(expected.egressClass);

  const expectedAcceptLabels = new Set<string>([NFT_COMMENT.established, NFT_COMMENT.loopback, NFT_COMMENT.dns]);
  if (withInternal && topology.internalCidrs.length > 0) expectedAcceptLabels.add(NFT_COMMENT.internal);
  if (withProxy) expectedAcceptLabels.add(NFT_COMMENT.proxy);

  const liveDenyMeta = rules.filter((r) => ruleComment(r) === NFT_COMMENT.metadata);
  const expectedMeta = [...topology.metadataEndpoints].sort();
  if (liveDenyMeta.length !== expectedMeta.length) {
    mismatches.push(`metadata deny rule count ${liveDenyMeta.length} != ${expectedMeta.length}`);
  }
  for (const r of liveDenyMeta) {
    if (!ruleHasVerdict(r, "drop")) mismatches.push("metadata rule without drop verdict");
  }

  for (const r of rules) {
    const c = ruleComment(r);
    if (ruleHasVerdict(r, "accept")) {
      const label = c.split("=")[0] ?? c;
      if (!expectedAcceptLabels.has(label)) {
        mismatches.push(`unexpected accept rule comment "${c}"`);
      }
    }
    if (ruleHasVerdict(r, "drop") && c === NFT_COMMENT.budgetDeny) {
      mismatches.push("budget deny already installed at admission time");
    }
  }
  for (const label of expectedAcceptLabels) {
    const n = rules.filter((r) => ruleComment(r).split("=")[0] === label).length;
    if (n === 0) mismatches.push(`expected accept rules with comment ${label} but none installed`);
  }
  return { ok: mismatches.length === 0, mismatches };
}

// ---------------------------------------------------------------------------
// Live counter parsing (packet-boundary byte meter, N001 §7)
// ---------------------------------------------------------------------------

export interface GateCounters {
  /** bytes/packets on the scoped-proxy allow rule(s) — external byte meter. */
  externalBytes: number;
  externalPackets: number;
  /** bytes/packets dropped for metadata endpoints (deny evidence). */
  metadataDropBytes: number;
  metadataDropPackets: number;
  /** total output bytes seen by the revision counter rule. */
  totalOutputBytes: number;
  /** per-comment raw counters. */
  byComment: Record<string, { bytes: number; packets: number }>;
}

interface CounterExpr {
  counter?: { bytes?: number; packets?: number };
}

export function parseGateCounters(liveJson: unknown): GateCounters {
  const byComment: Record<string, { bytes: number; packets: number }> = {};
  // Both directions: external bytes = the job's requests (output chain) AND
  // the downloaded payload (input chain) — downloads dominate real usage, so
  // the hard budget meters the sum of both packet-path counters.
  const rules = [...collectChainRules(liveJson, "output"), ...collectChainRules(liveJson, "input")];
  for (const rule of rules) {
    const exprs = Array.isArray(rule.expr) ? (rule.expr as Array<CounterExpr>) : [];
    for (const e of exprs) {
      if (e.counter) {
        const key = ruleComment(rule) || "(uncommented)";
        const slot = (byComment[key] ??= { bytes: 0, packets: 0 });
        slot.bytes += e.counter.bytes ?? 0;
        slot.packets += e.counter.packets ?? 0;
      }
    }
  }
  const external = byComment[NFT_COMMENT.proxy] ?? { bytes: 0, packets: 0 };
  const meta = byComment[NFT_COMMENT.metadata] ?? { bytes: 0, packets: 0 };
  const total = byComment[Object.keys(byComment).find((k) => k.startsWith(`${NFT_COMMENT.revision}=`)) ?? ""] ?? {
    bytes: 0,
    packets: 0,
  };
  return {
    externalBytes: external.bytes,
    externalPackets: external.packets,
    metadataDropBytes: meta.bytes,
    metadataDropPackets: meta.packets,
    totalOutputBytes: total.bytes,
    byComment,
  };
}

// ---------------------------------------------------------------------------
// Budget decision + idempotent action plan (N001 §7/§9)
// ---------------------------------------------------------------------------

export interface BudgetDecision {
  action: "none" | "deny" | "throttle" | "terminate";
  actionId: string | null;
  reason: string | null;
}

/**
 * Decide the threshold action from the LIVE packet counter. Monotone: once
 * crossed, always the same action with the SAME actionId, so retries/reports
 * cannot create duplicate destructive actions (N001 §9 idempotency seam).
 */
export function decideBudgetAction(
  budget: { maxExternalBytes: number | null; action: "deny" | "throttle" | "terminate"; actionId: string },
  externalBytes: number,
): BudgetDecision {
  if (budget.maxExternalBytes === null || externalBytes < budget.maxExternalBytes) {
    return { action: "none", actionId: null, reason: null };
  }
  return {
    action: budget.action,
    actionId: budget.actionId,
    reason: `external bytes ${externalBytes} >= budget ${budget.maxExternalBytes}`,
  };
}

// ---------------------------------------------------------------------------
// Admission evaluation — fail-closed BEFORE Runtime READY (N001 §5, §7)
// ---------------------------------------------------------------------------

export const ADMISSION_REASONS = [
  "ADMIT",
  "REFUSED_UNSUPPORTED_HARD_COST",
  "REFUSED_NO_BINDING",
  "REFUSED_BINDING_NOT_READY",
  "REFUSED_IDENTITY_MISMATCH",
  "REFUSED_STALE_BINDING",
] as const;
export type AdmissionReason = (typeof ADMISSION_REASONS)[number];

export interface AdmissionInput {
  /** The job-facing request essentials that gate admission. */
  requested: {
    egressClass: string;
    maxExternalBytes: number | null;
    maxExternalCost: number | null;
  };
  identity: JobGateIdentity;
  binding: NetworkEnforcementBinding | null;
  /**
   * A hard-cost enforcement capability is claimed ONLY when a current,
   * policy/binding-specific, decision-grade real enforcer is registered.
   * Nothing in v0.3 registers one; absence is the honest state.
   */
  hardCostCapability: { registered: boolean; capabilityId: string | null };
}

export interface AdmissionDecision {
  decision: "ADMIT" | "REFUSED";
  reason: AdmissionReason;
  detail: string;
}

export function evaluateAdmission(input: AdmissionInput): AdmissionDecision {
  const { requested, identity, binding, hardCostCapability } = input;
  // Frozen successor rule (freeze record 2026-09-30): max_external_cost with no
  // proven current hard-cost enforcement capability is UNSUPPORTED and MUST
  // fail closed before READY — before any binding/installation is consulted,
  // and post-hoc accounting is never a substitute.
  if (requested.maxExternalCost != null && !hardCostCapability.registered) {
    return {
      decision: "REFUSED",
      reason: "REFUSED_UNSUPPORTED_HARD_COST",
      detail: `max_external_cost=${requested.maxExternalCost} requested but no current hard-cost enforcement capability is registered; admission fails closed before Runtime READY`,
    };
  }
  if (binding === null) {
    return {
      decision: "REFUSED",
      reason: "REFUSED_NO_BINDING",
      detail: "no NetworkEnforcementBinding exists for this execution identity",
    };
  }
  if (
    binding.jobId !== identity.jobId ||
    binding.leaseId !== identity.leaseId ||
    binding.epoch !== identity.epoch
  ) {
    return {
      decision: "REFUSED",
      reason: "REFUSED_IDENTITY_MISMATCH",
      detail: `binding identity ${binding.jobId}/${binding.leaseId}/${binding.epoch} does not match execution identity ${identity.jobId}/${identity.leaseId}/${identity.epoch}`,
    };
  }
  if (binding.status === "stale") {
    return {
      decision: "REFUSED",
      reason: "REFUSED_STALE_BINDING",
      detail: "binding is stale after job/lease/epoch turnover",
    };
  }
  if (binding.status !== "ready") {
    return {
      decision: "REFUSED",
      reason: "REFUSED_BINDING_NOT_READY",
      detail: `binding status is "${binding.status}", not "ready" (enforcement-before-readiness, N001 §5)`,
    };
  }
  return { decision: "ADMIT", reason: "ADMIT", detail: "binding ready; enforcement installed and verified" };
}

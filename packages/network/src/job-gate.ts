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
 *     regardless of egress class (§N001 6.1). The frozen METADATA_ENDPOINTS
 *     contract set is NON-OVERRIDABLE: a topology may EXTEND the deny set
 *     (extra provider endpoints) but never remove or narrow it (F3 P1-1 fix);
 *   - approved DNS resolvers (udp/tcp 53) only;
 *   - platform/VPC internal CIDRs when the egress class permits internal;
 *   - the per-job scoped egress proxy endpoint (ip:port) — the ONLY path to
 *     external destinations. Direct-IP and DNS-rebinding therefore cannot
 *     bypass domain/class policy: no other address is routable from the netns.
 *
 * Rules are built ONCE as a structured model and rendered twice from it:
 * deterministic nft text AND canonical readback tokens. verifyLiveRuleset
 * compares the live `nft -j` ruleset against those tokens EXACTLY — chain
 * attachment (type/hook/priority), ordered per-chain sequence, comment,
 * verdict and every matched address/port/rate burst — so a same-comment
 * altered/reordered/injected rule, a re-hooked chain or a widened limit
 * burst can never pass readback (F3 P1-2 + P1-R2-1). A declared max_mbps
 * compiles drop-above-rate rules that precede the established accept, so an
 * established flow cannot exceed the cap (P1-R2-3); budget action rules are
 * compiled per (endpoint, direction) for exact cardinality enforcement
 * (P1-R2-2); admission requires fresh live readback + heartbeat evidence at
 * every boundary (P1-R2-1).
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
 *
 * metadataEndpoints may only EXTEND the frozen non-overridable deny set; the
 * compiler unions it with METADATA_ENDPOINTS and the digest is computed over
 * the EFFECTIVE set, so an override of `[]` compiles the identical mandatory
 * drops as the default (F3 P1-1).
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
  /**
   * Additional provider metadata deny endpoints. Unioned with the frozen
   * METADATA_ENDPOINTS contract set — NEVER a replacement for it.
   */
  metadataEndpoints: z.array(z.string().min(1)).default([]),
});
export type JobGateTopology = z.infer<typeof JobGateTopologySchema>;

/**
 * The effective (non-overridable) metadata deny set for a topology: the frozen
 * contract endpoints UNION the topology's additional endpoints, sorted and
 * de-duplicated. Used by both the digest and the compiler so revision identity
 * always binds the set that is actually enforced.
 */
export function effectiveMetadataEndpoints(topology: JobGateTopology): string[] {
  // tolerate raw (schema-unparsed) topology objects: metadataEndpoints may be absent
  const extra = (topology as { metadataEndpoints?: string[] }).metadataEndpoints ?? [];
  return [...new Set([...METADATA_ENDPOINTS, ...extra])].sort();
}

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
 * topology it is compiled against (resolvers/proxy/internal + the EFFECTIVE
 * metadata deny set) and the enforcer identity. Execution identity
 * (job/lease/epoch) is deliberately NOT part of the revision: the binding,
 * not the revision, carries identity.
 */
export function policyRevisionDigest(
  policy: EgressPolicy,
  topology: JobGateTopology,
  enforcer: EnforcerIdentity,
): string {
  const topo = JobGateTopologySchema.parse(topology);
  const canonical = stableStringify({
    v: 2,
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
      metadataEndpoints: effectiveMetadataEndpoints(topo),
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
// Structured rule model — single source of truth for nft text AND readback
// ---------------------------------------------------------------------------

/** Comment labels the verifier reads back from live nftables JSON. */
export const NFT_COMMENT = {
  revision: "ecf:policy-rev",
  established: "ecf:allow:established",
  loopback: "ecf:allow:loopback",
  metadata: "ecf:deny:metadata",
  dns: "ecf:allow:dns",
  internal: "ecf:allow:internal",
  rateCap: "ecf:deny:rate-cap",
  proxy: "ecf:allow:egress-proxy",
  budgetDeny: "ecf:deny:budget",
  budgetThrottle: "ecf:throttle:budget",
  defaultIn: "ecf:deny:default-input",
  killSwitch: "ecf:deny:kill-switch",
} as const;

const CLASSES_WITH_INTERNAL = new Set(["internal", "registries", "allowlist", "internet"]);
const CLASSES_WITH_PROXY = new Set(["registries", "allowlist", "internet"]);

function ipv4(endpoint: string): boolean {
  return !endpoint.includes(":");
}

type MatchValue = string | number | readonly string[] | PrefixValue;

/**
 * A single nft match/statement in the rule model. `text` is what goes into the
 * generated ruleset; `token` is the canonical form compared against normalized
 * live `nft -j` output (nft serializes a CIDR as {prefix:{addr,len}}, a port
 * as a number, ct states as an array — the token forms below match that).
 */
interface GateMatch {
  text: string;
  token: string;
}

function payloadMatch(proto: string, field: string, value: MatchValue): GateMatch {
  const text = `${proto} ${field} ${matchText(value)}`;
  const token = `${proto}.${field}==${tokenText(value)}`;
  return { text, token };
}
function metaMatch(key: "iifname" | "oifname", value: string): GateMatch {
  return { text: `${key} "${value}"`, token: `meta.${key}==${value}` };
}
function ctStateMatch(states: readonly string[]): GateMatch {
  return { text: `ct state ${states.join(",")}`, token: `ct.state in ${states.join(",")}` };
}
/**
 * Canonical nft limit-unit form: nft serializes `limit` rates in the largest
 * unit (bytes/kbytes/mbytes/gbytes, BINARY 1024 steps) that divides the byte
 * rate evenly (e.g. 2048 kbytes echoes as 2 mbytes). Both the compiled text
 * and the readback token go through this so they byte-match nft's JSON.
 */
function canonicalLimit(bytes: number): { value: number; unit: string } {
  const units = ["bytes", "kbytes", "mbytes", "gbytes"];
  let u = 0;
  while (u < 3 && bytes % 1024 ** (u + 1) === 0) u++;
  return { value: bytes / 1024 ** u, unit: units[u] ?? "bytes" };
}

/** Kernel token-bucket rate statement; rateBytes is bytes/second.
 * The `over` (drop-above-rate) form carries an explicit burst of 2x the
 * rate: nft's byte-limit default burst is 0, and a zero-capacity bucket
 * makes `rate over` match EVERY packet — a full deny, not a throttle.
 * The readback token includes the burst, because nft's JSON ALWAYS
 * serializes it (burst: 0 when unspecified) — a mutated burst (a wider
 * bucket admits more above-rate traffic) must fail exact readback. */
function limitMatch(rateBytes: number, over: boolean): GateMatch {
  const { value, unit } = canonicalLimit(rateBytes);
  const burst = canonicalLimit(rateBytes * 2);
  return {
    text: `limit rate ${over ? "over " : ""}${value} ${unit}/second${over ? ` burst ${burst.value} ${burst.unit}` : ""}`,
    token: `limit(rate=${value} ${unit}/second,burst=${burst.value} ${burst.unit}${over ? ",inv" : ""})`,
  };
}

/**
 * The declared max_mbps cap statement: a DROP-above-rate token bucket with a
 * SMALL fixed burst (min(rate, 512 KiB)). The budget-throttle 2x-rate burst
 * would make an 8 MiB/s cap carry a ~16 MiB bucket — the bucket never drains
 * under a sender that paces just below rate+burst, so over-rate traffic is
 * never actually dropped and the cap is unobservable/unenforced on exactly
 * the sustained established flows it exists for (P1-R2-3). A small bucket
 * keeps the drop-above-rate predicate meaningful within milliseconds while
 * still avoiding the zero-bucket match-everything failure mode.
 */
const RATE_CAP_BURST_BYTES = 512 * 1024;
function rateCapLimitMatch(rateBytes: number): GateMatch {
  const { value, unit } = canonicalLimit(rateBytes);
  const burst = canonicalLimit(Math.min(rateBytes, RATE_CAP_BURST_BYTES));
  return {
    text: `limit rate over ${value} ${unit}/second burst ${burst.value} ${burst.unit}`,
    token: `limit(rate=${value} ${unit}/second,burst=${burst.value} ${burst.unit},inv)`,
  };
}

interface PrefixValue {
  readonly prefix: string;
  readonly len: number;
}

function isPrefixValue(v: MatchValue): v is PrefixValue {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function matchText(value: MatchValue): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.join(",");
  if (isPrefixValue(value)) return `${value.prefix}/${value.len}`;
  return String(value);
}
function tokenText(value: MatchValue): string {
  return matchText(value);
}

/** One compiled rule: chain, comment, verdict, ordered match tokens. */
export interface GateRule {
  chain: "input" | "output";
  comment: string;
  verdict: "accept" | "drop" | null;
  matches: ReadonlyArray<GateMatch>;
}

/** max_mbps (megabits/second) -> exact bytes/second for nft `limit` (1 mbps = 125000 B/s). */
export function maxMbpsToLimitBytes(maxMbps: number): number {
  return Math.round(maxMbps * 125000);
}

/**
 * Build the ordered rule list for the gate. The nft text, the readback spec
 * and the live-readback verification all derive from THIS ordering:
 *   input:  loopback, metadata drops, dns, internal?, rate-cap drops?, proxy?,
 *           established, final counted default drop
 *   output: revision counter, loopback, metadata drops, dns, internal?,
 *           rate-cap drops?, proxy?, established (policy drop, no final rule)
 * Metadata drops ALWAYS precede every allow in both directions, so an
 * internal CIDR containing a metadata address can never reach it (P1-1).
 * A declared max_mbps compiles ONE token-bucket DROP-above-rate rule per
 * proxy endpoint per direction, placed BEFORE both the proxy allow and the
 * later ct-established accept: an over-rate packet on an ESTABLISHED flow
 * fails the rate-capped path and is DROPPED there — it can never fall
 * through to the established accept and bypass the declared cap (the proxy
 * allow itself carries no limit, so a single bucket owns the cap and no
 * per-rule bucket skew is possible).
 */
function buildGateRules(
  topology: JobGateTopology,
  policy: Pick<EgressPolicy, "egress_class"> & { max_mbps?: number | null },
  revision: string,
): GateRule[] {
  const topo = JobGateTopologySchema.parse(topology);
  const metadata = effectiveMetadataEndpoints(topo);
  const resolvers = [...topo.resolverIps].sort();
  const internal = [...topo.internalCidrs].sort();
  const proxies = [...topo.proxyEndpoints]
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
  // Fail-closed topology validation: an allow-list input may never name a
  // frozen metadata endpoint directly (a CIDR merely containing one is still
  // safe — the mandatory drops sit before every allow — but an exact alias
  // is a topology contradiction the compiler refuses outright).
  const frozen = new Set(METADATA_ENDPOINTS);
  for (const list of [resolvers, internal, proxies.map((p) => p.ip)]) {
    for (const entry of list) {
      if (frozen.has(entry)) {
        throw new EcfError(
          "validation",
          `topology allow input "${entry}" is a frozen metadata endpoint; it can never be allowed`,
        );
      }
    }
  }

  const rateLimitBytes = policy.max_mbps ? maxMbpsToLimitBytes(policy.max_mbps) : null;
  const counter = (): GateMatch => ({ text: "counter", token: "counter" });
  const rules: GateRule[] = [];

  const metaRules = (dir: "saddr" | "daddr"): GateRule[] =>
    metadata.map((m) => {
      const proto = ipv4(m) ? "ip" : "ip6";
      return {
        chain: dir === "saddr" ? "input" : "output",
        comment: NFT_COMMENT.metadata,
        verdict: "drop" as const,
        matches: [payloadMatch(proto, dir, m), counter()],
      };
    });

  const dnsRules = (dir: "saddr" | "daddr", portField: "sport" | "dport"): GateRule[] =>
    resolvers.flatMap((r) =>
      (["udp", "tcp"] as const).map((proto) => ({
        chain: dir === "saddr" ? "input" : "output",
        comment: NFT_COMMENT.dns,
        verdict: "accept" as const,
        matches: [payloadMatch("ip", dir, r), payloadMatch(proto, portField, 53), counter()],
      })),
    );

  const internalRules = (dir: "saddr" | "daddr"): GateRule[] =>
    withInternal && internal.length > 0
      ? internal.map((cidr) => {
          // nft canonicalizes a host CIDR to a bare address (a /32 never
          // echoes back as a prefix), so compile it as one — the readback
          // spec must byte-match what the kernel serializes.
          const idx = cidr.indexOf("/");
          const addr = idx >= 0 ? cidr.slice(0, idx) : cidr;
          const len = idx >= 0 ? Number(cidr.slice(idx + 1)) : 32;
          const isHost = !cidr.includes(":") && len === 32;
          return {
            chain: dir === "saddr" ? "input" : "output",
            comment: NFT_COMMENT.internal,
            verdict: "accept" as const,
            matches: [payloadMatch("ip", dir, isHost ? addr : { prefix: addr, len }), counter()],
          };
        })
      : [];

  // Declared max_mbps: over-rate proxy traffic DROPS here, before the proxy
  // allow and before the established accept — a single small-burst kernel
  // token bucket per (endpoint, direction) owns the cap (P1-R2-3 fix).
  const rateCapRules = (dir: "saddr" | "daddr", portField: "sport" | "dport"): GateRule[] =>
    withProxy && rateLimitBytes !== null
      ? proxies.map((p) => ({
          chain: dir === "saddr" ? ("input" as const) : ("output" as const),
          comment: NFT_COMMENT.rateCap,
          verdict: "drop" as const,
          matches: [payloadMatch("ip", dir, p.ip), payloadMatch("tcp", portField, p.port), rateCapLimitMatch(rateLimitBytes), counter()],
        }))
      : [];

  const proxyRules = (dir: "saddr" | "daddr", portField: "sport" | "dport"): GateRule[] =>
    withProxy
      ? proxies.map((p) => ({
          chain: dir === "saddr" ? ("input" as const) : ("output" as const),
          comment: NFT_COMMENT.proxy,
          verdict: "accept" as const,
          // Plain accept: the preceding rate-cap drop owns the declared
          // max_mbps; over-rate packets never reach this rule (or the later
          // established accept), so the byte meter counts what actually left.
          matches: [payloadMatch("ip", dir, p.ip), payloadMatch("tcp", portField, p.port), counter()],
        }))
      : [];

  const established = (chain: "input" | "output"): GateRule => ({
    chain,
    comment: NFT_COMMENT.established,
    verdict: "accept",
    matches: [ctStateMatch(["established", "related"]), counter()],
  });

  // input chain (mirror of output; replies sourced from controlled addresses)
  rules.push({ chain: "input", comment: NFT_COMMENT.loopback, verdict: "accept", matches: [metaMatch("iifname", "lo"), counter()] });
  rules.push(...metaRules("saddr"));
  rules.push(...dnsRules("saddr", "sport"));
  rules.push(...internalRules("saddr"));
  rules.push(...rateCapRules("saddr", "sport"));
  rules.push(...proxyRules("saddr", "sport"));
  rules.push(established("input"));
  rules.push({ chain: "input", comment: NFT_COMMENT.defaultIn, verdict: "drop", matches: [counter()] });

  // output chain
  rules.push({
    chain: "output",
    comment: `${NFT_COMMENT.revision}=${revision.slice(0, 16)}`,
    verdict: null,
    matches: [counter()],
  });
  rules.push({ chain: "output", comment: NFT_COMMENT.loopback, verdict: "accept", matches: [metaMatch("oifname", "lo"), counter()] });
  rules.push(...metaRules("daddr"));
  rules.push(...dnsRules("daddr", "dport"));
  rules.push(...internalRules("daddr"));
  rules.push(...rateCapRules("daddr", "dport"));
  rules.push(...proxyRules("daddr", "dport"));
  rules.push(established("output"));

  return rules;
}

/** Deterministic documentation lines inserted before each labelled rule group. */
const RULE_GROUP_DOCS: Record<string, readonly string[]> = {
  "input:ecf:deny:metadata": ["# §N001 6.1: metadata sources dropped in EVERY class (mirror of output)."],
  "input:ecf:allow:established": ["# established flows LAST (see output)."],
  "output:ecf:policy-rev": [
    "# Revision identity + total-egress counter: a bare counter rule (no verdict)",
    "# tags the ruleset so readback verification can bind the live chain to the",
    "# exact intended revision (N001 §4 check 2).",
  ],
  "output:ecf:deny:metadata": ["# §N001 6.1 metadata: dropped in EVERY class, before any allow."],
  "output:ecf:allow:dns": ["# approved DNS resolvers only (§N001 6.2 DNS must not bypass policy)."],
  "output:ecf:allow:internal": ["# VPC/platform internal destinations allowed by this class."],
  "output:ecf:deny:rate-cap": [
    "# declared max_mbps: over-rate proxy traffic DROPS here — BEFORE the proxy",
    "# allow and BEFORE the established accept, so an established flow can never",
    "# exceed the declared cap (single token bucket per endpoint/direction).",
  ],
  "output:ecf:allow:egress-proxy": ["# scoped egress proxy — the ONLY external path (direct-IP impossible)."],
  "output:ecf:allow:established": [
    "# established flows LAST: every packet is classified (and counted) by its",
    "# own destination rule first, so per-rule byte counters see whole flows;",
    "# a flow only exists if its destination rule allowed it, so accepting it",
    "# here changes no semantics (same allow set, exact packet metering) — and",
    "# rate-capped proxy traffic was already dropped above, so the cap holds.",
  ],
};

function renderRuleset(rules: ReadonlyArray<GateRule>, header: readonly string[]): string {
  const lines: string[] = [];
  lines.push("#!/usr/sbin/nft -f");
  lines.push("# ECF per-job network-namespace hard gate — generated by @ecf/network (deterministic)");
  lines.push(...header);
  lines.push("# N001 §5: fail-closed — policy drop unless explicitly allowed below.");
  lines.push("table inet ecf_job {");
  for (const chain of ["input", "output"] as const) {
    lines.push(`    chain ${chain} {`);
    lines.push(`        type filter hook ${chain} priority filter; policy drop;`);
    let lastLabel = "";
    for (const r of rules.filter((x) => x.chain === chain)) {
      const label = r.comment.split("=")[0] ?? r.comment;
      if (label !== lastLabel) {
        for (const doc of RULE_GROUP_DOCS[`${chain}:${label}`] ?? []) lines.push(`        ${doc}`);
        lastLabel = label;
      }
      const body = r.matches.map((m) => m.text).join(" ");
      const verdict = r.verdict ?? "";
      const comment = r.comment ? ` comment "${r.comment}"` : "";
      lines.push(`        ${[body, verdict].join(" ")}${comment}`.replace(/\s+/g, " ").trimEnd());
    }
    if (chain === "output") {
      lines.push("        # everything else: dropped by chain policy (fail-closed).");
    }
    lines.push("    }");
  }
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

/** One compiled budget-action rule: per (endpoint, direction), so the
 * enforcer can install/verify EXACT per-endpoint cardinality — a ">=1 rule
 * per direction" check lets a second still-allowed proxy keep an un gated
 * external path (P1-R2-2 fix). */
export interface BudgetActionRule {
  chain: "output" | "input";
  ip: string;
  port: number;
  /** Exact comment the rule carries (includes the actionId). */
  comment: string;
  /** Full nft command text (everything after `nft`). */
  text: string;
}

export interface CompiledJobGate {
  policyRevision: string;
  /** nft -f input for the job network namespace. Deterministic bytes. */
  ruleset: string;
  binding: NetworkEnforcementBinding;
  /**
   * Ordered readback specification: the exact per-chain rule sequence
   * (comment, verdict, canonical match tokens) the live ruleset must equal
   * before READY. This is the P1-2 exact-readback contract.
   */
  readbackRules: ReadonlyArray<{ chain: "input" | "output"; comment: string; verdict: string; tokens: string[] }>;
  /** Ordered readiness gate the enforcer must pass before READY (N001 §5). */
  readinessChecks: ReadonlyArray<{ id: string; description: string }>;
  /** The budget action plan bound to this exact revision. */
  budget: {
    maxExternalBytes: number | null;
    action: "deny" | "throttle" | "terminate";
    /** Stable identity for idempotent destructive actions (N001 §9). */
    actionId: string;
    /** Rule text the enforcer installs when the byte threshold is crossed (deny). */
    denyRuleText: string | null;
    /**
     * Rule text installed for the throttle action: a kernel token-bucket
     * DROP-above-rate inserted before the proxy allow. Probe-declared target
     * rate (see README) — production rate derivation needs Controller scope.
     */
    throttleRuleText: string | null;
    /** Throttle target rate in kbytes/second when a throttle rule is compiled. */
    throttleRateKbytes: number | null;
    /** Structured per-(endpoint, direction) deny rules (P1-R2-2 cardinality). */
    denyRules: ReadonlyArray<BudgetActionRule>;
    /** Structured per-(endpoint, direction) throttle rules. */
    throttleRules: ReadonlyArray<BudgetActionRule>;
  };
}

/**
 * Probe-declared throttle target rate (kbytes/second) for budget_action
 * "throttle": the declared max_mbps when present, else 256 kbytes/s. The
 * kernel enforces it as `limit rate over <rate>` ahead of the proxy allow.
 */
export const THROTTLE_DEFAULT_KBYTES = 256;

export function compileJobGate(input: JobGateCompileInput, boundAt: string): CompiledJobGate {
  const { identity, spec, policy, topology, enforcer } = JobGateCompileInputSchema.parse(input);
  validateNetworkSpec(spec as NetworkSpec);
  const revision = policyRevisionDigest(policy, topology, enforcer);
  const netnsName = jobGateNetnsName(identity);
  const veth = jobGateVethNames(topology.seq);
  const addrs = jobGateAddrs(topology.seq);

  const rules = buildGateRules(topology, policy, revision);

  const maxExternalBytes = policy.max_external_bytes ?? null;
  const actionId = createHash("sha256")
    .update(`${identity.jobId}|${identity.leaseId}|${identity.epoch}|${revision}|budget`)
    .digest("hex")
    .slice(0, 16);
  const proxies = [...topology.proxyEndpoints]
    .map((p) => ({ ...p, key: `${p.ip}:${p.port}` }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // Budget action rules are BIDIRECTIONAL and PER-ENDPOINT: the byte meter
  // counts both packet directions (requests + downloaded payload), so the
  // action must gate both — an output-only deny would let an in-flight
  // download keep flowing in — and EVERY scoped proxy endpoint gets its own
  // output+input pair, so a still-allowed second proxy cannot keep an
  // ungated external path (P1-R2-2). Per proxy: output rule first, then its
  // input mirror.
  const denyRules: BudgetActionRule[] = proxies.flatMap((p) => [
    {
      chain: "output" as const,
      ip: p.ip,
      port: p.port,
      comment: `${NFT_COMMENT.budgetDeny}:${actionId}`,
      text: `insert rule inet ecf_job output ip daddr ${p.ip} tcp dport ${p.port} counter drop comment "${NFT_COMMENT.budgetDeny}:${actionId}"`,
    },
    {
      chain: "input" as const,
      ip: p.ip,
      port: p.port,
      comment: `${NFT_COMMENT.budgetDeny}:${actionId}`,
      text: `insert rule inet ecf_job input ip saddr ${p.ip} tcp sport ${p.port} counter drop comment "${NFT_COMMENT.budgetDeny}:${actionId}"`,
    },
  ]);
  const throttleRateKbytes = policy.max_mbps ? Math.round(maxMbpsToLimitBytes(policy.max_mbps) / 1024) : THROTTLE_DEFAULT_KBYTES;
  const throttleRules: BudgetActionRule[] = proxies.flatMap((p) => {
    const lim = limitMatch(throttleRateKbytes * 1024, true);
    return [
      {
        chain: "output" as const,
        ip: p.ip,
        port: p.port,
        comment: `${NFT_COMMENT.budgetThrottle}:${actionId}`,
        text: `insert rule inet ecf_job output ip daddr ${p.ip} tcp dport ${p.port} ${lim.text} counter drop comment "${NFT_COMMENT.budgetThrottle}:${actionId}"`,
      },
      {
        chain: "input" as const,
        ip: p.ip,
        port: p.port,
        comment: `${NFT_COMMENT.budgetThrottle}:${actionId}`,
        text: `insert rule inet ecf_job input ip saddr ${p.ip} tcp sport ${p.port} ${lim.text} counter drop comment "${NFT_COMMENT.budgetThrottle}:${actionId}"`,
      },
    ];
  });
  const denyRuleText = denyRules.length > 0 ? denyRules.map((r) => r.text).join("\n") : null;
  const throttleRuleText = throttleRules.length > 0 ? throttleRules.map((r) => r.text).join("\n") : null;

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
    ruleset: renderRuleset(rules, [
      `# job=${identity.jobId} lease=${identity.leaseId} epoch=${identity.epoch}`,
      `# policy-revision=${revision}`,
    ]),
    binding,
    readbackRules: rules.map((r) => ({
      chain: r.chain,
      comment: r.comment,
      verdict: r.verdict ?? "",
      tokens: r.matches.map((m) => m.token),
    })),
    readinessChecks: [
      { id: "netns-exists", description: `network namespace ${netnsName} exists on the worker` },
      { id: "veth-materialized", description: `veth ${veth.host}/${veth.job} up, ${addrs.jobCidr} + default via ${addrs.gateway} inside the namespace` },
      {
        id: "ruleset-installed",
        description:
          "nft -j list ruleset in the namespace EXACTLY equals the compiled ordered readback spec (base chains type=filter hooked at their OWN input/output priority 0 with policy drop; per-rule comment, verdict and every matched address/port/rate token)",
      },
      { id: "revision-current", description: `live ruleset carries ${NFT_COMMENT.revision}=${revision.slice(0, 16)}` },
      { id: "enforcer-current", description: `enforcer ${enforcer.enforcerId}@${enforcer.enforcerRevision} heartbeat within ${enforcer.heartbeatTimeoutMs}ms` },
      ...(proxies.length > 0
        ? [{ id: "proxy-reachable", description: "TCP connect from inside the namespace to every scoped proxy endpoint succeeds" }]
        : []),
      { id: "resolver-reachable", description: "DNS query from inside the namespace to an approved resolver succeeds" },
    ],
    budget: {
      maxExternalBytes,
      action: policy.budget_action,
      actionId,
      denyRuleText,
      throttleRuleText,
      throttleRateKbytes,
      denyRules,
      throttleRules,
    },
  };
}

// ---------------------------------------------------------------------------
// Live ruleset verification — EXACT ordered readback (F3 P1-2)
// ---------------------------------------------------------------------------

export interface RulesetVerification {
  ok: boolean;
  mismatches: string[];
}

interface NftJsonRule {
  comment?: unknown;
  expr?: unknown;
  family?: unknown;
  table?: unknown;
  chain?: unknown;
}

/** Collect rules of `chain` in table inet ecf_job from `nft -j list ruleset`,
 * in document order (kernel emits rule objects grouped after chain
 * declarations, filtered by each rule's own chain/table/family fields). */
function collectChainRules(nftJson: unknown, chain: string): NftJsonRule[] {
  const root = nftJson as { nftables?: Array<Record<string, unknown>> };
  const out: NftJsonRule[] = [];
  for (const item of root?.nftables ?? []) {
    if (!item.rule) continue;
    const r = item.rule as NftJsonRule;
    if (r.family === "inet" && r.table === "ecf_job" && r.chain === chain) {
      out.push(r);
    }
  }
  return out;
}

function ruleComment(rule: NftJsonRule): string {
  return typeof rule.comment === "string" ? rule.comment : "";
}

/** Normalize one live nft JSON expr list into the canonical token model:
 * `payload.proto.field==value`, `meta.key==value`, `ct.key in a,b`,
 * `counter`, `limit(rate=<value> <unit>/<per>,burst=<burst> <unit>[,inv])`,
 * verdict, `unknown:<stmt>`. nft's JSON ALWAYS serializes a limit's burst
 * (0 when unspecified), so the burst is part of the token — a mutated burst
 * (wider bucket) fails exact readback. */
function normalizeRule(rule: NftJsonRule): { comment: string; verdict: string; tokens: string[] } {
  const tokens: string[] = [];
  let verdict = "";
  const exprs = Array.isArray(rule.expr) ? (rule.expr as Array<Record<string, unknown>>) : [];
  for (const e of exprs) {
    for (const [key, raw] of Object.entries(e)) {
      if (key === "match") {
        const m = raw as {
          op?: string;
          left?: { payload?: { protocol?: string; field?: string }; meta?: { key?: string }; ct?: { key?: string } };
          right?: unknown;
        };
        const left = m.left ?? {};
        let leftStr: string;
        if (left.payload?.protocol && left.payload.field) {
          leftStr = `${left.payload.protocol}.${left.payload.field}`;
        } else if (left.meta?.key) {
          leftStr = `meta.${left.meta.key}`;
        } else if (left.ct?.key) {
          leftStr = `ct.${left.ct.key}`;
        } else {
          leftStr = "match.unknown";
        }
        const op = m.op === "in" ? " in " : "==";
        tokens.push(`${leftStr}${op}${tokenOfRight(m.right)}`);
      } else if (key === "counter") {
        tokens.push("counter");
      } else if (key === "limit") {
        const lim = raw as {
          rate?: unknown;
          rate_unit?: unknown;
          per?: unknown;
          burst?: unknown;
          burst_unit?: unknown;
          inv?: boolean;
        };
        const inv = lim.inv === true ? ",inv" : "";
        const rateUnit = String(lim.rate_unit ?? "?");
        tokens.push(
          `limit(rate=${String(lim.rate ?? "?")} ${rateUnit}/${String(lim.per ?? "?")}` +
            `,burst=${String(lim.burst ?? 0)} ${String(lim.burst_unit ?? rateUnit)}${inv})`,
        );
      } else if (key === "accept" || key === "drop") {
        verdict = key;
      } else {
        tokens.push(`unknown:${key}`);
      }
    }
  }
  return { comment: ruleComment(rule), verdict, tokens };
}

function tokenOfRight(right: unknown): string {
  if (typeof right === "string") return right;
  if (typeof right === "number") return String(right);
  if (Array.isArray(right)) return (right as unknown[]).map((v) => String(v)).join(",");
  if (right !== null && typeof right === "object" && "prefix" in right) {
    const p = (right as { prefix: { addr?: unknown; len?: unknown } }).prefix;
    return `${String(p.addr)}/${String(p.len)}`;
  }
  return String(right);
}

export interface ReadbackExpectation {
  policyRevision: string;
  /** The compiled readback spec (from compileJobGate().readbackRules). */
  readbackRules: CompiledJobGate["readbackRules"];
}

/**
 * Verify the LIVE ruleset JSON from inside the job namespace against the
 * compiled readback spec EXACTLY: both base chains present, attached at
 * their OWN hook (type=filter, hook=<chain name>, priority 0) with policy
 * drop — a chain that keeps its name/policy/rules but is re-attached to a
 * different hook (e.g. forward) enforces nothing at the intended packet
 * boundary and MUST fail — and the ordered per-chain rule sequence
 * identical in comment, verdict and every canonical match token (actual
 * matched IPs/ports/protocols/rate bursts/order). Any added, removed,
 * altered or reordered rule — including a same-comment rule with a changed
 * address or a widened limit burst — fails readback (N001 §4 checks 2/4;
 * P1-2 + P1-R2-1).
 */
interface LiveChainDecl {
  name?: string;
  type?: unknown;
  hook?: unknown;
  prio?: unknown;
  policy?: unknown;
}

function checkChainAttachment(chain: string, decl: LiveChainDecl | undefined, mismatches: string[]): void {
  if (!decl) return;
  if (decl.type !== "filter") mismatches.push(`${chain} chain type is ${String(decl.type)}, not "filter"`);
  if (decl.hook !== chain) mismatches.push(`${chain} chain is attached at hook ${String(decl.hook)}, not its own "${chain}" hook`);
  if (decl.prio !== 0) mismatches.push(`${chain} chain priority is ${String(decl.prio)}, not 0 (filter)`);
}

export function verifyLiveRuleset(expected: ReadbackExpectation, liveJson: unknown): RulesetVerification {
  const mismatches: string[] = [];
  const root = liveJson as { nftables?: Array<Record<string, unknown>> };
  const chains = new Map<string, LiveChainDecl>();
  for (const item of root?.nftables ?? []) {
    if (item.chain) {
      const ch = item.chain as { family?: string; table?: string } & LiveChainDecl;
      if (ch.family === "inet" && ch.table === "ecf_job") chains.set(ch.name ?? "", ch);
    }
  }
  const output = chains.get("output");
  const input = chains.get("input");
  if (!output) mismatches.push("missing chain inet ecf_job/output");
  if (!input) mismatches.push("missing chain inet ecf_job/input");
  if (output && output.policy !== "drop") mismatches.push("output policy is not drop");
  if (input && input.policy !== "drop") mismatches.push("input policy is not drop");
  // P1-R2-1: exact packet ATTACHMENT — same name/policy/rules at the wrong
  // hook/type/priority enforces nothing at the intended boundary.
  checkChainAttachment("output", output, mismatches);
  checkChainAttachment("input", input, mismatches);
  if (mismatches.length > 0) return { ok: false, mismatches };

  for (const chain of ["output", "input"] as const) {
    const expectedRules = expected.readbackRules.filter((r) => r.chain === chain);
    const liveRules = collectChainRules(liveJson, chain).map(normalizeRule);
    if (liveRules.length !== expectedRules.length) {
      mismatches.push(`${chain}: live rule count ${liveRules.length} != expected ${expectedRules.length}`);
      continue;
    }
    for (const [i, want] of expectedRules.entries()) {
      const got = liveRules[i];
      if (got === undefined) break; // count equality already checked
      if (got.comment !== want.comment) {
        mismatches.push(`${chain}[${i}]: comment "${got.comment}" != "${want.comment}"`);
        continue;
      }
      if (got.verdict !== want.verdict) {
        mismatches.push(`${chain}[${i}] (${want.comment}): verdict "${got.verdict}" != "${want.verdict}"`);
      }
      if (got.tokens.length !== want.tokens.length || got.tokens.some((t, j) => t !== want.tokens[j])) {
        mismatches.push(
          `${chain}[${i}] (${want.comment}): matches [${got.tokens.join(" ")}] != [${want.tokens.join(" ")}]`,
        );
      }
    }
  }

  const revTag = expected.readbackRules
    .find((r) => r.comment.startsWith(`${NFT_COMMENT.revision}=`))
    ?.comment;
  if (revTag !== undefined) {
    const want = `${NFT_COMMENT.revision}=${expected.policyRevision.slice(0, 16)}`;
    if (revTag !== want) mismatches.push(`revision tag mismatch: expected="${want}" got="${revTag}"`);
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
// Installer precondition — unsupported hard cost (F3 P1-5)
// ---------------------------------------------------------------------------

export interface InstallPrecondition {
  ok: boolean;
  reason: "OK" | "REFUSED_UNSUPPORTED_HARD_COST";
  detail: string;
}

/**
 * MANDATORY installer/scheduler precondition (not a caller convention): a
 * policy declaring max_external_cost may only be installed when a current,
 * decision-grade hard-cost enforcement capability is registered. Refusal
 * happens BEFORE any namespace/veth/process resource is created. Both the
 * probe enforcer (cmd_install) and admission (evaluateAdmission) enforce it
 * independently.
 */
export function installPrecondition(
  policy: Pick<EgressPolicy, "max_external_cost">,
  hardCostCapability: { registered: boolean; capabilityId: string | null },
): InstallPrecondition {
  if (policy.max_external_cost != null && !hardCostCapability.registered) {
    return {
      ok: false,
      reason: "REFUSED_UNSUPPORTED_HARD_COST",
      detail: `max_external_cost=${policy.max_external_cost} requested but no current hard-cost enforcement capability is registered; the installer refuses BEFORE creating any namespace/veth/process`,
    };
  }
  return { ok: true, reason: "OK", detail: "install preconditions satisfied" };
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
  "REFUSED_POLICY_REVISION_MISMATCH",
  "REFUSED_ENFORCER_IDENTITY_MISMATCH",
  "REFUSED_STALE_BINDING",
  "REFUSED_LIVE_RULESET_MISMATCH",
  "REFUSED_ENFORCER_NOT_CURRENT",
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
  /**
   * The CURRENT intended enforcement state this admission must match: the
   * policy revision and enforcer identity the binding was compiled for. A
   * ready binding carrying any other revision/enforcer identity is stale
   * currentness-wise and is refused (P1-2) BEFORE Runtime READY.
   */
  expected: {
    policyRevision: string;
    enforcerId: string;
    enforcerRevision: string;
  };
  binding: NetworkEnforcementBinding | null;
  /**
   * COMPULSORY live currentness evidence taken at THIS admission boundary
   * (P1-R2-1): admission must never rely on an earlier verify call. The
   * caller performs (and truthfully reports) a fresh live-ruleset readback
   * and a fresh enforcer-heartbeat age; a mismatching or stale live state
   * refuses admission even when the persisted binding looks ready.
   */
  live: {
    /** Fresh exact-ordered-readback result against the compiled spec. */
    rulesetVerified: boolean;
    /** Fresh heartbeat age in ms on the binding's monotonic clock, or "STALE". */
    heartbeatAgeMs: number | "STALE";
    /** The binding's declared heartbeat budget (heartbeatTimeoutMs). */
    heartbeatBudgetMs: number;
  };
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
  const { requested, identity, expected, binding, live, hardCostCapability } = input;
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
  if (binding.policyRevision !== expected.policyRevision) {
    return {
      decision: "REFUSED",
      reason: "REFUSED_POLICY_REVISION_MISMATCH",
      detail: `binding policyRevision ${binding.policyRevision.slice(0, 16)}… does not match the current intended revision ${expected.policyRevision.slice(0, 16)}… — a ready binding compiled for another policy is refused before Runtime READY`,
    };
  }
  if (binding.enforcerId !== expected.enforcerId || binding.enforcerRevision !== expected.enforcerRevision) {
    return {
      decision: "REFUSED",
      reason: "REFUSED_ENFORCER_IDENTITY_MISMATCH",
      detail: `binding enforcer ${binding.enforcerId}@${binding.enforcerRevision} does not match the current enforcer ${expected.enforcerId}@${expected.enforcerRevision}`,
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
  // P1-R2-1: admission carries its OWN compulsory live currentness check —
  // a persisted ready binding is never sufficient on its own. The caller's
  // fresh readback/heartbeat evidence is required at EVERY boundary; a
  // mismatch fails the job closed before Runtime READY.
  if (!live.rulesetVerified) {
    return {
      decision: "REFUSED",
      reason: "REFUSED_LIVE_RULESET_MISMATCH",
      detail:
        "live ruleset at this admission boundary does not exactly equal the compiled ordered readback (chain attachment or rule drift) — admission fails closed",
    };
  }
  if (live.heartbeatAgeMs === "STALE" || live.heartbeatAgeMs > live.heartbeatBudgetMs) {
    return {
      decision: "REFUSED",
      reason: "REFUSED_ENFORCER_NOT_CURRENT",
      detail: `enforcer heartbeat age at this admission boundary is ${live.heartbeatAgeMs}ms > budget ${live.heartbeatBudgetMs}ms — admission fails closed`,
    };
  }
  return { decision: "ADMIT", reason: "ADMIT", detail: "binding ready; enforcement installed and verified" };
}

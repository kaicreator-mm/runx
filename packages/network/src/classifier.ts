/**
 * Destination classification for the ECF egress policy engine.
 *
 * §10.2 (domain / destination policy), §10.3 (internal first), §10.4 (egress
 * classes), §10.6 (platform-hosted dependency proxies) and §16.6 (metadata
 * protection — non-overridable).
 *
 * The classifier is purely config-driven: the control plane injects the
 * platform's endpoint topology as a `ClassifierConfig`. Provider metadata
 * endpoints (contracts `METADATA_ENDPOINTS`) ALWAYS classify as "blocked",
 * regardless of any config or job-declared allowlist (§16.6).
 */
import { z } from "zod";
import {
  METADATA_ENDPOINTS,
  categoryAllowedByClass,
  type DestinationCategory,
  type EgressClass,
} from "@ecf/contracts";
import { ipv4InCidr, isIpv4Literal, normalizeIpv6 } from "./cidr.ts";

/**
 * Endpoint topology for one region/deployment. Every list holds host patterns:
 * exact hosts ("npm.ecf.internal") or globs with `*`:
 * - a leading `*.` matches the apex AND any subdomain depth
 *   ("*.example.com" matches "example.com", "a.example.com", "a.b.example.com");
 * - any other `*` matches within a single label
 *   ("oss-*-internal.aliyuncs.com" matches "oss-cn-hangzhou-internal.aliyuncs.com").
 */
export const ClassifierConfigSchema = z
  .object({
    /** Control plane, log ingest and other platform services → "platform". */
    platformEndpoints: z.array(z.string()).default([]),
    /** OSS endpoints incl. internal forms (oss-*-internal.aliyuncs.com) → "oss" (§10.3). */
    ossEndpoints: z.array(z.string()).default([]),
    /** ACR endpoints (registry.*.aliyuncs.com, *-registry-vpc.*) → "acr" (§10.3). */
    acrEndpoints: z.array(z.string()).default([]),
    /** Platform-hosted dependency proxies (§10.6). */
    npmProxy: z.array(z.string()).default([]),
    pypiProxy: z.array(z.string()).default([]),
    mavenProxy: z.array(z.string()).default([]),
    gitMirror: z.array(z.string()).default([]),
    osMirror: z.array(z.string()).default([]),
    /** Extra registered dependency hosts (§10.4 "registries"). */
    registeredSources: z.array(z.string()).default([]),
    /** Job-declared domains (exact + `*.example.com` wildcard suffix). */
    allowlist: z.array(z.string()).default([]),
    /** VPC CIDR ranges → "provider_internal". */
    internalCidrs: z.array(z.string()).default([]),
    /** Known-bad destinations, blocked even under class "internet" (§10.4). */
    blockedHighRisk: z.array(z.string()).default([]),
  })
  .prefault({});
export type ClassifierConfig = z.infer<typeof ClassifierConfigSchema>;
export type ClassifierConfigInput = z.input<typeof ClassifierConfigSchema>;

// ---------------------------------------------------------------------------
// Host normalization + pattern matching
// ---------------------------------------------------------------------------

/** Lowercase, strip IPv6 brackets, strip a host:port suffix and trailing dots. */
export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    if (end > 0) return h.slice(1, end); // IPv6 literal, optional :port dropped
  }
  const colon = h.indexOf(":");
  if (colon >= 0 && h.indexOf(":", colon + 1) < 0) h = h.slice(0, colon); // host:port
  while (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

const patternCache = new Map<string, RegExp>();

function patternToRegExp(pattern: string): RegExp {
  let re = patternCache.get(pattern);
  if (re === undefined) {
    let p = normalizeHost(pattern);
    let prefix = "";
    if (p.startsWith("*.")) {
      // "*.example.com" also matches the apex "example.com" (squid ".domain" semantics).
      prefix = "(?:.+\\.)?";
      p = p.slice(2);
    }
    const escaped = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^.]*");
    re = new RegExp(`^${prefix}${escaped}$`);
    patternCache.set(pattern, re);
  }
  return re;
}

export function hostMatchesPattern(host: string, pattern: string): boolean {
  return patternToRegExp(pattern).test(normalizeHost(host));
}

export function hostMatchesAny(host: string, patterns: readonly string[]): boolean {
  const h = normalizeHost(host);
  for (const pattern of patterns) {
    if (patternToRegExp(pattern).test(h)) return true;
  }
  return false;
}

/**
 * True when the host is one of the provider metadata endpoints (§16.6).
 * IPv6 literals are compared in canonical form so "FD00:EC2::254" and
 * "fd00:ec2:0:0:0:0:0:254" both match the frozen contracts list.
 */
export function isMetadataEndpoint(host: string): boolean {
  const h = normalizeHost(host);
  const canonicalV6 = h.includes(":") ? normalizeIpv6(h) : null;
  for (const endpoint of METADATA_ENDPOINTS) {
    const e = endpoint.toLowerCase();
    if (h === e) return true;
    if (canonicalV6 !== null && e.includes(":") && normalizeIpv6(e) === canonicalV6) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Classifier
// ---------------------------------------------------------------------------

export interface ClassificationResult {
  category: DestinationCategory;
  allowed: boolean;
  /** Present when `allowed === false`; safe to surface in audit logs. */
  reason?: string;
}

/** Input for classifyWithClass: the job's declared allowlist (§10.4). */
export interface ClassContext {
  allowlist?: readonly string[];
}

export class DestinationClassifier {
  readonly config: ClassifierConfig;

  constructor(config?: ClassifierConfigInput) {
    this.config = ClassifierConfigSchema.parse(config ?? {});
  }

  /**
   * hostname / IP literal → DestinationCategory.
   *
   * Priority (highest first):
   * 1. provider metadata endpoints → "blocked" (§16.6, non-overridable);
   * 2. blockedHighRisk patterns → "blocked" (§10.4 internet must block high-risk);
   * 3. IPv4 literals: internalCidrs → "provider_internal", else "internet";
   * 4. IPv6 literals → "internet" (metadata already handled above);
   * 5. configured endpoint lists in platform → acr → oss → proxies → mirrors →
   *    registeredSources → allowlist order;
   * 6. anything else → "internet".
   */
  classify(host: string): DestinationCategory {
    const h = normalizeHost(host);
    if (isMetadataEndpoint(h)) return "blocked"; // §16.6 — checked BEFORE any config list
    if (hostMatchesAny(h, this.config.blockedHighRisk)) return "blocked";
    if (isIpv4Literal(h)) {
      for (const cidr of this.config.internalCidrs) {
        if (ipv4InCidr(h, cidr)) return "provider_internal";
      }
      return "internet";
    }
    if (h.includes(":")) return "internet"; // IPv6 literal (not metadata)
    if (hostMatchesAny(h, this.config.platformEndpoints)) return "platform";
    if (hostMatchesAny(h, this.config.acrEndpoints)) return "acr";
    if (hostMatchesAny(h, this.config.ossEndpoints)) return "oss";
    if (hostMatchesAny(h, this.config.npmProxy)) return "npm_proxy";
    if (hostMatchesAny(h, this.config.pypiProxy)) return "pypi_proxy";
    if (hostMatchesAny(h, this.config.mavenProxy)) return "maven_proxy";
    if (hostMatchesAny(h, this.config.gitMirror)) return "git_mirror";
    if (hostMatchesAny(h, this.config.osMirror)) return "os_mirror";
    if (hostMatchesAny(h, this.config.registeredSources)) return "registered_dependency_source";
    if (hostMatchesAny(h, this.config.allowlist)) return "allowlisted";
    return "internet";
  }

  /**
   * Classify and decide under an egress class (§10.4): contracts
   * `categoryAllowedByClass` + job-declared allowlist membership (an
   * "internet" host covered by `spec.allowlist` upgrades to "allowlisted").
   * Metadata and high-risk destinations stay blocked in every class.
   */
  classifyWithClass(
    host: string,
    egressClass: EgressClass,
    spec?: ClassContext,
  ): ClassificationResult {
    const h = normalizeHost(host);
    let category = this.classify(h);
    if (category === "internet" && spec?.allowlist && hostMatchesAny(h, spec.allowlist)) {
      category = "allowlisted"; // §10.4 class "allowlist": job-declared destinations
    }
    const allowed = categoryAllowedByClass(egressClass, category);
    if (allowed) return { category, allowed };
    let reason: string;
    if (category === "blocked") {
      reason = isMetadataEndpoint(h)
        ? "metadata endpoint blocked (§16.6)"
        : "destination is on the high-risk blocklist (§10.4)";
    } else {
      reason = `egress class "${egressClass}" does not allow category "${category}"`;
    }
    return { category, allowed, reason };
  }
}

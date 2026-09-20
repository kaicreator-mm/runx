/**
 * Egress policy resolution + validation (§10.4, §10.5).
 *
 * `resolvePolicy` is the single entry point the control plane uses when it
 * admits a job: it validates the job's NetworkSpec against the frozen egress
 * class rules, compiles it to an `EgressPolicy` (contracts helper) and builds
 * the matching `DestinationClassifier` from the platform's network topology.
 */
import { z } from "zod";
import {
  EcfError,
  NetworkSpecSchema,
  compileEgressPolicy,
  parseBytes,
  type EgressPolicy,
  type NetworkSpec,
} from "@ecf/contracts";
import { DestinationClassifier, type ClassifierConfigInput } from "./classifier.ts";

/** Platform-hosted dependency proxy endpoints (§10.6: npm/PyPI/Maven/Git/OS). */
export const ProxyEndpointsSchema = z
  .object({
    npm: z.array(z.string()).default([]),
    pypi: z.array(z.string()).default([]),
    maven: z.array(z.string()).default([]),
    git: z.array(z.string()).default([]),
    os: z.array(z.string()).default([]),
  })
  .prefault({});
export type ProxyEndpoints = z.infer<typeof ProxyEndpointsSchema>;

/** Region-scoped platform network topology injected by the control plane. */
export const PlatformNetworkConfigSchema = z
  .object({
    /** Control plane / log ingest endpoints → category "platform". */
    platformEndpoints: z.array(z.string()).default([]),
    proxyEndpoints: ProxyEndpointsSchema,
    /** OSS endpoints incl. internal forms (§9.1, §10.3) → category "oss". */
    ossEndpoints: z.array(z.string()).default([]),
    /** ACR endpoints (§9.2, §10.3) → category "acr". */
    acrEndpoints: z.array(z.string()).default([]),
    /** VPC / provider-internal CIDRs → category "provider_internal". */
    internalCidrs: z.array(z.string()).default([]),
    /** Known-bad destinations blocked in every class (§10.4). */
    blockedHighRisk: z.array(z.string()).default([]),
    /** Extra registered dependency hosts (§10.4 "registries"). */
    registeredSources: z.array(z.string()).default([]),
  })
  .prefault({});
export type PlatformNetworkConfig = z.infer<typeof PlatformNetworkConfigSchema>;
export type PlatformNetworkConfigInput = z.input<typeof PlatformNetworkConfigSchema>;

export interface ResolvedPolicy {
  policy: EgressPolicy;
  classifier: DestinationClassifier;
}

/**
 * Validate a NetworkSpec against the frozen §10.4/§10.5 rules.
 * Throws EcfError("validation") on:
 * - class "allowlist" with an empty allowlist (nothing would be reachable);
 * - class "none" combined with a positive external byte/cost budget
 *   (contradiction: no egress cannot consume an egress budget);
 * - class "internet" without max_mbps, or without any of
 *   max_external_bytes / max_external_cost (§10.4: internet egress MUST be
 *   rate-, byte- and cost-limited — 必须限速限字节限成本).
 */
export function validateNetworkSpec(spec: NetworkSpec): void {
  if (spec.egress_class === "allowlist" && spec.allowlist.length === 0) {
    throw new EcfError("validation", 'egress_class "allowlist" requires a non-empty spec.allowlist (§10.4)');
  }
  if (spec.egress_class === "none") {
    const bytes = spec.max_external_bytes != null ? parseBytes(spec.max_external_bytes) : 0;
    const cost = spec.max_external_cost ?? 0;
    if (bytes > 0 || cost > 0) {
      throw new EcfError(
        "validation",
        `egress_class "none" contradicts an external budget (max_external_bytes=${bytes}, max_external_cost=${cost}) (§10.4)`,
      );
    }
  }
  if (spec.egress_class === "internet") {
    if (spec.max_mbps == null) {
      throw new EcfError("validation", 'egress_class "internet" requires max_mbps (§10.4 限速)');
    }
    if (spec.max_external_bytes == null && spec.max_external_cost == null) {
      throw new EcfError(
        "validation",
        'egress_class "internet" requires max_external_bytes or max_external_cost (§10.4 限字节/限成本)',
      );
    }
  }
}

/**
 * Resolve a job NetworkSpec + platform topology into the enforcement pair:
 * a compiled `EgressPolicy` (gateway/firewall config input) and a
 * `DestinationClassifier` (in-process enforcement), ready to use.
 */
export function resolvePolicy(spec: NetworkSpec, platform?: PlatformNetworkConfigInput): ResolvedPolicy {
  const parsed = NetworkSpecSchema.parse(spec); // defensive: re-apply contract defaults
  validateNetworkSpec(parsed);
  const cfg = PlatformNetworkConfigSchema.parse(platform ?? {});
  const policy = compileEgressPolicy(parsed);
  const classifierInput: ClassifierConfigInput = {
    platformEndpoints: cfg.platformEndpoints,
    ossEndpoints: cfg.ossEndpoints,
    acrEndpoints: cfg.acrEndpoints,
    npmProxy: cfg.proxyEndpoints.npm,
    pypiProxy: cfg.proxyEndpoints.pypi,
    mavenProxy: cfg.proxyEndpoints.maven,
    gitMirror: cfg.proxyEndpoints.git,
    osMirror: cfg.proxyEndpoints.os,
    registeredSources: cfg.registeredSources,
    allowlist: parsed.allowlist,
    internalCidrs: cfg.internalCidrs,
    blockedHighRisk: cfg.blockedHighRisk,
  };
  return { policy, classifier: new DestinationClassifier(classifierInput) };
}

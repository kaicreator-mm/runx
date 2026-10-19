/**
 * v0.6 N01: reuse mature @ecf/network policy + Squid mechanisms.
 *
 * This returns a deterministic candidate for the REAL regional gateway and
 * never claims policy INSTALLED. `qualifyV06NetworkEffect` separately requires
 * exact installed/readback receipts per Job vs builder context.
 */
import { NetworkSpecSchema } from "@ecf/contracts";
import { resolvePolicy, generateSquidConf } from "@ecf/network";
import type { PlatformNetworkConfigInput } from "@ecf/network";
import { V06NetworkProfileSchema } from "../../contracts/src/v06-network.ts";

export function compileV06GatewayConfig(input: {
  profile: unknown;
  network_spec: unknown;
  platform: PlatformNetworkConfigInput;
}): { profile_revision: string; config: string } {
  const profile = V06NetworkProfileSchema.parse(input.profile);
  // v0.6 P0 only: unrestricted Internet class is not a qualified dependency gateway.
  if (profile.egress_class !== "registries" && profile.egress_class !== "allowlist") {
    throw new Error("v0.6 network gateway class is not qualified");
  }
  const spec = NetworkSpecSchema.parse(input.network_spec);
  if (spec.egress_class !== profile.egress_class) {
    throw new Error("v0.6 egress policy revision/class mismatch");
  }
  if (profile.network_context === "cell_host") {
    // Cell NFS host routing is not equivalent to a Job Squid/gate profile.
    throw new Error("v0.6 Cell-host network requires separate trusted host route");
  }
  const platform = input.platform ?? {};
  const resolved = resolvePolicy(spec, platform);
  const parsed = {
    npmProxy: platform.proxyEndpoints?.npm ?? [],
    pypiProxy: platform.proxyEndpoints?.pypi ?? [],
    acrEndpoints: platform.acrEndpoints ?? [],
    ossEndpoints: platform.ossEndpoints ?? [],
    platformEndpoints: platform.platformEndpoints ?? [],
    registeredSources: platform.registeredSources ?? [],
    blockedHighRisk: platform.blockedHighRisk ?? [],
    internalCidrs: platform.internalCidrs ?? [],
    allowlist: spec.allowlist,
  };
  const config = generateSquidConf(resolved.policy, parsed);
  if (!config.includes("http_access deny ecf_metadata") ||
      !config.includes("http_access deny all")) {
    throw new Error("v0.6 generated gateway config missing mandatory deny rules");
  }
  return { profile_revision: profile.revision, config };
}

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
  const spec = NetworkSpecSchema.parse(input.network_spec);
  if (spec.egress_class !== profile.egress_class) {
    throw new Error("v0.6 egress policy revision/class mismatch");
  }
  if (profile.network_context === "cell_host") {
    // Cell NFS host routing is not equivalent to a Job Squid/gate profile.
    throw new Error("v0.6 Cell-host network requires separate trusted host route");
  }
  const resolved = resolvePolicy(spec, input.platform);
  const parsed = {
    npmProxy: input.platform.proxyEndpoints?.npm ?? [],
    pypiProxy: input.platform.proxyEndpoints?.pypi ?? [],
    acrEndpoints: input.platform.acrEndpoints ?? [],
    ossEndpoints: input.platform.ossEndpoints ?? [],
    platformEndpoints: input.platform.platformEndpoints ?? [],
    registeredSources: input.platform.registeredSources ?? [],
    blockedHighRisk: input.platform.blockedHighRisk ?? [],
    internalCidrs: input.platform.internalCidrs ?? [],
    allowlist: spec.allowlist,
  };
  const config = generateSquidConf(resolved.policy, parsed);
  if (!config.includes("http_access deny ecf_metadata") ||
      !config.includes("http_access deny all")) {
    throw new Error("v0.6 generated gateway config missing mandatory deny rules");
  }
  return { profile_revision: profile.revision, config };
}

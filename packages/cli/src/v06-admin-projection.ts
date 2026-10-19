/**
 * Admin `/v06` projection, recomputed on every request.
 *
 * Runtime facts can only speak to *health*; they never upgrade qualification
 * (that needs real-environment evidence), so live evidence keeps
 * BLOCKED_MISSING_EVIDENCE and only replaces UNKNOWN health where the
 * in-process Control Plane can actually observe it.
 */
import type { CliConfig } from "./config.ts";
import { controlPlaneConfig } from "./compose.ts";
import type { System } from "./compose.ts";
import { projectV06OperatorConfig } from "./v06-product-config.ts";
import type { V06CapabilityEvidence, V06CapabilityProjection } from "./v06-product-config.ts";

type Evidence = Partial<Record<V06CapabilityProjection["capability"], V06CapabilityEvidence>>;

/** Live health of the operator loopback ingress; absent without an in-process CP. */
export function v06LiveEvidence(config: CliConfig, system: Pick<System, "cp"> | null): Evidence {
  const evidence: Evidence = {};
  const ingress = config.v06.ingress;
  if (system != null && ingress.enabled && ingress.provider === "operator_proxy") {
    const address = system.cp.v06OperatorIngress?.address();
    const listening = address != null && typeof address === "object" &&
      address.address === "127.0.0.1" && Number.isSafeInteger(address.port) && address.port > 0;
    evidence.ingress = {
      qualification: "BLOCKED_MISSING_EVIDENCE",
      health: listening && system.cp.v06IngressGuard != null ? "HEALTHY" : "UNAVAILABLE",
      evidenceRef: listening ? "live:operator-loopback" : null,
    };
  }
  return evidence;
}

/** Same resolver `serve` uses; an unresolvable tenant is shown, never guessed. */
export function v06LiveTenant(
  config: CliConfig,
  configSource: string | null,
  system: Pick<System, "cp"> | null,
): string {
  const running = system?.cp.config.effectiveTenant;
  if (typeof running === "string" && running !== "") return running;
  try {
    const resolved = controlPlaneConfig(config, configSource)["effectiveTenant"];
    return typeof resolved === "string" && resolved !== "" ? resolved : "UNRESOLVED";
  } catch {
    return "UNRESOLVED";
  }
}

export function buildV06AdminProjection(input: {
  config: CliConfig;
  configSource: string | null;
  system: Pick<System, "cp"> | null;
}) {
  const { config, configSource, system } = input;
  return {
    deployment_id: config.deployment,
    effective_tenant: v06LiveTenant(config, configSource, system),
    capabilities: projectV06OperatorConfig(config.v06, v06LiveEvidence(config, system)).map((item) => ({
      label: item.capability,
      configured: item.configured,
      qualification: item.qualification,
      health: item.health,
      profile_ref: item.profileRef,
      evidence_ref: item.evidenceRef,
    })),
    public_exposure_enabled: config.v06.ingress.publicExposureEnabled,
    ingress_provider: config.v06.ingress.provider ?? null,
    approved_cell_ingress_identity_ref: config.v06.ingress.approvedCellIngressIdentityRef ?? null,
  };
}

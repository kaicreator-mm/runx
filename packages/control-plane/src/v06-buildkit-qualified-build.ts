/**
 * N01 real BuildKit execution entrypoint. This deliberately composes the
 * existing buildx adapter with a concrete Linux nft daemon-namespace gate,
 * rather than giving callers raw V06NetworkInstallPorts (a mockable authority).
 *
 * X01 must select this entrypoint for v0.6 builds. Legacy RT002 remains
 * unchanged for v0.5.1. No release/E3 qualification is asserted here.
 */
import type { BuildBackendCapability } from "@ecf/contracts";
import { executeBuild } from "./build-adapter/run.ts";
import type { BuildAdapterDeps, BuildAdapterResult } from "./build-adapter/run.ts";
import type { V06NetworkProfile, V06DependencyAdapterBinding } from "../../contracts/src/v06-network.ts";
import { createV06BuildKitLinuxInstallPorts } from "./v06-buildkit-host-gate.ts";
import type { V06BuildKitLinuxGateHost } from "./v06-buildkit-host-gate.ts";

export async function executeV06BuildKitQualifiedBuild(input: {
  request: unknown;
  capability: BuildBackendCapability;
  deps: BuildAdapterDeps;
  deployment_tenant: string;
  profile: V06NetworkProfile;
  adapter: V06DependencyAdapterBinding;
  linux_builder_host: V06BuildKitLinuxGateHost;
}): Promise<BuildAdapterResult> {
  const { profile, adapter, linux_builder_host: host } = input;
  if (profile.network_context !== "buildkit_builder" ||
      profile.effective_tenant !== input.deployment_tenant ||
      profile.cell_id !== host.trusted_cell_id ||
      adapter.profile_revision !== profile.revision ||
      (adapter.ecosystem !== "oci" && adapter.ecosystem !== "http") ||
      input.deps.v06Network != null) {
    return {
      kind: "FAILED", error_class: "ADMISSION_REJECTED",
      message: "v0.6 BuildKit builder domain/context is not qualified", log_ref: null,
    };
  }
  // Construct the actual Linux adapter here. No code path allows v0.6 call
  // to omit the installed/readback network hook and still execute buildx.
  return await executeBuild({
    ...input.deps,
    v06Network: {
      profile, binding: adapter,
      ports: createV06BuildKitLinuxInstallPorts(host),
    },
  }, input.request, input.capability);
}

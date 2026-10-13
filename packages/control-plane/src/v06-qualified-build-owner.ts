/**
 * v0.6 CJ1 qualified BuildKit backend composition.
 *
 * IMPORTANT: the legacy RT002 adapter is not a v0.6 builder admission.
 * This adapter delegates EVERY build to the N01 Linux daemon-namespace gate
 * and source/relay readback before touching context storage or invoking buildx.
 * Its inputs are privileged Control Plane composition facts, never HTTP/MCP DTO.
 */
import type { BuildBackendResultPort, StorageBackend } from "@ecf/contracts";
import type { V06NetworkProfile, V06DependencyAdapterBinding } from "../../contracts/src/v06-network.ts";
import { BuildAdapterConfigSchema } from "./build-adapter/config.ts";
import { execFileRunner } from "./build-adapter/run.ts";
import type { ProcessRunner } from "./build-adapter/run.ts";
import { defaultRegistryFetch } from "./build-adapter/verify.ts";
import type { RegistryFetch } from "./build-adapter/verify.ts";
import { executeV06BuildKitQualifiedBuild } from "./v06-buildkit-qualified-build.ts";
import type { V06BuildKitLinuxGateHost } from "./v06-buildkit-host-gate.ts";

export interface V06TrustedBuildHostBinding {
  profile: V06NetworkProfile;
  adapter: V06DependencyAdapterBinding;
  linux_builder_host: V06BuildKitLinuxGateHost;
}

export function createV06QualifiedBuildBackend(input: {
  adapterConfig: unknown;
  storage: StorageBackend;
  deploymentTenant: string;
  host: V06TrustedBuildHostBinding;
  runner?: ProcessRunner;
  fetchFn?: RegistryFetch;
  now?: () => Date;
}): BuildBackendResultPort {
  const config = BuildAdapterConfigSchema.parse(input.adapterConfig);
  const runner = input.runner ?? execFileRunner();
  const fetchFn = input.fetchFn ?? defaultRegistryFetch;
  const now = input.now ?? (() => new Date());
  return {
    execute: (request, capability) => executeV06BuildKitQualifiedBuild({
      request,
      capability,
      deps: { config, storage: input.storage, runner, fetchFn, now },
      deployment_tenant: input.deploymentTenant,
      profile: input.host.profile,
      adapter: input.host.adapter,
      linux_builder_host: input.host.linux_builder_host,
    }),
  };
}

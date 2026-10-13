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
import type { Store } from "./store/sqlite.ts";

export interface V06TrustedBuildHostBinding {
  profile: V06NetworkProfile;
  adapter: V06DependencyAdapterBinding;
  linux_builder_host: V06BuildKitLinuxGateHost;
}

/**
 * Authoritative CP lease read, not a Docker label, request DTO or caller
 * boolean. Unknown/missing/revoked/expired/foreign leases fail closed.
 * Dedicated builder holders require a CP-owned Active lease row; E3 must
 * establish that owner before qualifying a real build.
 */
export function isV06BuilderLeaseCurrent(input: {
  store: Pick<Store, "getLease" | "getJob">;
  owner: V06BuildKitLinuxGateHost["owner"];
  tenant: string;
  deployment: string;
  at: Date;
}): boolean {
  try {
    const lease = input.store.getLease(input.owner.leaseId);
    const job = input.store.getJob(input.owner.jobId);
    if (lease == null || job == null) return false;
    const expiry = Date.parse(lease.expires_at);
    return job.job_id === input.owner.jobId &&
      job.lease_id === input.owner.leaseId &&
      job.spec.job.tenant === input.tenant &&
      job.state === "Running" &&
      job.cancel_requested === false &&
      lease.purpose === "job" &&
      lease.lease_id === input.owner.leaseId &&
      lease.epoch === input.owner.epoch &&
      lease.tenant === input.tenant &&
      lease.deployment === input.deployment &&
      lease.state === "Active" &&
      Number.isFinite(expiry) &&
      expiry > input.at.getTime();
  } catch {
    // An unavailable/corrupted CP truth source is never a positive receipt.
    return false;
  }
}

export function createV06QualifiedBuildBackend(input: {
  adapterConfig: unknown;
  storage: StorageBackend;
  store: Pick<Store, "getLease" | "getJob">;
  deploymentTenant: string;
  deploymentId: string;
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
      linux_builder_host: {
        ...input.host.linux_builder_host,
        // Override any supplied observer with the single durable CP authority.
        // N01 consults it both before gate installation and on readback.
        observeLeaseCurrent: async () => isV06BuilderLeaseCurrent({
          store: input.store,
          owner: input.host.linux_builder_host.owner,
          tenant: input.deploymentTenant,
          deployment: input.deploymentId,
          at: now(),
        }),
      },
    }),
  };
}

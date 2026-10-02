/**
 * RT002 Dockerfile Build Adapter — module surface.
 *
 * Implements the merged RT001 `BuildBackendResultPort` over an
 * operator-configured trusted BuildKit backend via buildx. The factory takes
 * operator config + injected `StorageBackend` + injectable process/registry
 * I/O. Consumed relatively by the RT003 build/revision service (same
 * package); `packages/control-plane/src/index.ts` is intentionally untouched
 * (public composition surface belongs to the RT003/WIR001 JIT packs).
 */
import { BuildAdapterConfigSchema } from "./config.ts";
import type { BuildAdapterConfig } from "./config.ts";
import { execFileRunner, executeBuild } from "./run.ts";
import type { BuildAdapterResult, ProcessRunner } from "./run.ts";
import { defaultRegistryFetch } from "./verify.ts";
import type { RegistryFetch } from "./verify.ts";
import type { BuildBackendCapability, BuildBackendResultPort, StorageBackend } from "@ecf/contracts";

export const BUILD_ADAPTER_MODULE_VERSION = "0.4.0-rt002-r2";

export interface CreateBuildAdapterDeps {
  /** Operator configuration; validated against BuildAdapterConfigSchema here. */
  config: unknown;
  storage: StorageBackend;
  runner?: ProcessRunner;
  fetchFn?: RegistryFetch;
  now?: () => Date;
}

export interface BuildAdapter extends BuildBackendResultPort {
  /**
   * RT001 port entry. The caller-supplied capability is a BINDING CHECK
   * only (R1 repair): it must be structurally equal to the operator-configured
   * descriptor or the call fails closed pre-invocation (CAPABILITY_MISMATCH);
   * admission, argv and fingerprint always use the configured descriptor.
   */
  execute(request: unknown, capability: BuildBackendCapability): Promise<BuildAdapterResult>;
}

export function createBuildAdapter(deps: CreateBuildAdapterDeps): BuildAdapter {
  const config: BuildAdapterConfig = BuildAdapterConfigSchema.parse(deps.config);
  const runner = deps.runner ?? execFileRunner();
  const fetchFn = deps.fetchFn ?? defaultRegistryFetch;
  const now = deps.now ?? (() => new Date());
  return {
    execute: (request, capability) =>
      executeBuild({ config, storage: deps.storage, runner, fetchFn, now }, request, capability),
  };
}

export { BuildAdapterConfigSchema } from "./config.ts";
export type { BuildAdapterConfig } from "./config.ts";
export { buildBuildxArgv, opRepositoryName, ArgvBuildError } from "./argv.ts";
export type { BuildArgvPaths } from "./argv.ts";
export {
  StagingRejection,
  createStaging,
  extractContextTar,
  removeStaging,
  resolveDockerfilePath,
  stagingContextDir,
  verifyContextHash,
} from "./staging.ts";
export { parseBackendMetadata, MetadataRejection } from "./metadata.ts";
export { redactLogText } from "./sanitize.ts";
export { verifyPublishedManifest, defaultRegistryFetch, probeRegistry } from "./verify.ts";
export type {
  RegistryFetch,
  RegistryFetchResponse,
  RegistryProbeOutcome,
  VerifyPublishedInput,
  VerifyPublishedOutcome,
} from "./verify.ts";
export { resolveRegistryCredential, dockerConfigEnv } from "./credentials.ts";
export type { RegistryCredential, ResolvedRegistryCredential } from "./credentials.ts";
export { captureBackendIdentity } from "./identity.ts";
export type { BackendIdentity } from "./identity.ts";
export { executeBuild, execFileRunner, BUILD_ADAPTER_ERROR_CLASSES } from "./run.ts";
export type {
  BuildAdapterDeps,
  BuildAdapterErrorClass,
  BuildAdapterResult,
  BuildFailed,
  BuildPublicationAmbiguous,
  BuildSucceededPublished,
  ProcessRunResult,
  ProcessRunner,
} from "./run.ts";

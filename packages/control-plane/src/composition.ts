/**
 * WIR001 — CP-side environment-domain composition helper (#128).
 *
 * Constructs the merged owner services (RT003, ALLOC001, ENV002; then CHK002,
 * RES001, RES002 against the ENV003 registry created by createControlPlane)
 * and the API002 application gateway, and exposes the capability/config
 * fail-closed matrix as a typed, machine-readable status surface
 * (WIR001-K1/N1; EXECUTION_CONTRACT §3).
 *
 * Composition discipline (WIR001-K3): this module uses ONLY owner ports and
 * owner constructors; it never edits owner decision logic. Where a required
 * capability has no owner-ready production surface at this base, it is
 * composed DISABLED with an explicit stable reason (Q4 binding) and routed to
 * the owning task as a recorded follow-up — never improvised here:
 *
 *  - RT003 `RuntimeManifestVerifier` has NO production implementation at this
 *    base (tests construct fakes only; repo-verified). The verifier surface is
 *    composed fail-closed (`manifest_verifier_unconfigured`): every build
 *    admission and every prebuilt verification refuses typed with that
 *    reason. Owner follow-up: RT003/RT002 production verifier task.
 *  - RES002 `ResumeRequest.worker.agent_incarnation_id` (Q6): the only live
 *    incarnation records (store `environment_runtime_owners.agent_incarnation_id`
 *    / ENV003 registry maps) have no public read surface, so the derivation
 *    cannot be resolved in composition at this base; the resumeWorker seam
 *    fails closed with `resume_worker_identity_unresolved`. Owner follow-up:
 *    ENV003/RES002 public incarnation-read surface.
 *
 * The disabled backend/verifier objects below are TYPED DISABLED SURFACES,
 * not implementations: they refuse with the stable reason and never execute
 * owner behavior.
 */
import { EcfError } from "@ecf/contracts";
import type {
  BuildBackendCapability,
  BuildBackendResultPort,
  OfferEngine,
  RuntimeRef,
  RuntimeRevision,
  StorageBackend,
  Timestamp,
} from "@ecf/contracts";
import { projectRuntimeRevisionDescription } from "@ecf/contracts";
import { createBuildAdapter } from "./build-adapter/index.ts";
import type { BuildAdapter } from "./build-adapter/index.ts";
import { AllocationManager } from "./allocation.ts";
import type { LeaseManager } from "./leases.ts";
import type { PoolManager } from "./pool.ts";
import { EnvironmentService } from "./environments.ts";
import { RuntimeRevisionService } from "./runtime-revisions.ts";
import type { RuntimeManifestVerifier } from "./runtime-revisions.ts";
import { CheckpointSaveService } from "./checkpoint-save.ts";
import { ReleaseOrchestrationService } from "./release-orchestration.ts";
import { ResumeOrchestrationService } from "./resume-orchestration.ts";
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";
import { createApplicationGateway, createHmacApplicationAssertionVerifier } from "./application-gateway.ts";
import { ApplicationGatewayError } from "./application-gateway.ts";
import type { ApplicationGateway } from "./application-gateway.ts";
import type { Clock, ControlPlaneConfig } from "./config.ts";
import type { Store } from "./store/sqlite.ts";

// ---------------------------------------------------------------------------
// Stable fail-closed reason strings (N1-1..N1-6 assert these EXACTLY).
// ---------------------------------------------------------------------------

export const BUILD_BACKEND_UNCONFIGURED = "build_backend_unconfigured";
export const REGISTRY_UNCONFIGURED = "registry_unconfigured";
export const MANIFEST_VERIFIER_UNCONFIGURED = "manifest_verifier_unconfigured";
export const STORAGE_UNCONFIGURED = "storage_unconfigured";
export const CHECKPOINT_BACKING_NOT_DURABLE = "checkpoint_backing_not_durable";
export const GATE_INTENT_UNCONFIGURED = "gate_intent_unconfigured";
export const PRINCIPAL_CHANNEL_UNCONFIGURED = "principal_channel_unconfigured";
export const RESUME_WORKER_IDENTITY_UNRESOLVED = "resume_worker_identity_unresolved";

export type CapabilityAdmission =
  | { capability: string; enabled: true }
  | { capability: string; enabled: false; reason: string };

/** The WIR001-K1 fail-closed matrix surface (asserted by N1-1..N1-5). */
export interface EnvironmentCapabilityStatus {
  /** RT003 runtime build admission (backend + registry + verifier). */
  build: CapabilityAdmission;
  /** OCI registry credential for build publication. */
  registry: CapabilityAdmission;
  /** Durable checkpoint backing for checkpoint-producing operations. */
  checkpointBacking: CapabilityAdmission;
  /** Network gate intent (Environment command execution). */
  gateIntent: CapabilityAdmission;
  /** API002 admin→CP assertion channel. */
  principalChannel: CapabilityAdmission;
  /** RES002 resume worker identity derivation (Q6). */
  resumeWorker: CapabilityAdmission;
}

export function disabledCapabilityReasons(status: EnvironmentCapabilityStatus): { capability: string; reason: string }[] {
  const out: { capability: string; reason: string }[] = [];
  for (const admission of [
    status.build,
    status.registry,
    status.checkpointBacking,
    status.gateIntent,
    status.principalChannel,
    status.resumeWorker,
  ]) {
    if (!admission.enabled) out.push({ capability: admission.capability, reason: admission.reason });
  }
  return out;
}

/** The stable fail-closed reason of one admission, or null when enabled. */
export function capabilityReason(admission: CapabilityAdmission): string | null {
  return admission.enabled ? null : admission.reason;
}

// ---------------------------------------------------------------------------
// Strict deps admission (WIR001-DC-MN-COMP-1; RES001/CHK002 precedent).
// ---------------------------------------------------------------------------

const BASE_DEPS_KEYS: readonly string[] = ["store", "config", "leases", "pool", "offerEngine", "storage", "clock"];
const SERVICES_DEPS_KEYS: readonly string[] = ["base", "registry"];

export interface EnvironmentDomainBaseDeps {
  store: Store;
  config: ControlPlaneConfig;
  leases: LeaseManager;
  pool: PoolManager;
  offerEngine: OfferEngine;
  /** Persistent layer; required to compose the RT002 build adapter and the API002 gateway storage seams. */
  storage?: StorageBackend;
  clock?: Clock;
}

export interface EnvironmentDomainBase {
  store: Store;
  config: ControlPlaneConfig;
  storage: StorageBackend | undefined;
  /** Effective clock (injected or real) reused by phase-2 services. */
  clock: Clock;
  runtimeRevisions: RuntimeRevisionService;
  allocations: AllocationManager;
  environments: EnvironmentService;
  /** Legacy gateway lookup projection (agent-gateway.ts:490 semantics). */
  runtimeRegistry: (ref: RuntimeRef) => RuntimeRevision | undefined;
  /** The composed RT002 adapter (owner surface, held for the verifier follow-up). */
  buildAdapter: BuildAdapter | null;
  capabilityStatus: EnvironmentCapabilityStatus;
}

export interface ComposedEnvironmentDomain extends EnvironmentDomainBase {
  checkpointSave: CheckpointSaveService;
  release: ReleaseOrchestrationService;
  resume: ResumeOrchestrationService;
  applicationGateway: ApplicationGateway;
}

// ---------------------------------------------------------------------------
// Typed disabled surfaces (Q4 binding: compose-only-owner-ready-surfaces).
// ---------------------------------------------------------------------------

const DISABLED_BUILD_CAPABILITY: BuildBackendCapability = {
  backend_id: "unconfigured",
  backend_version: "0",
  frontend: "unconfigured",
  secret_references: false,
  supported_platforms: ["unconfigured"],
};

/** Typed disabled backend port: refuses with the stable reason, executes nothing. */
function disabledBuildBackend(reason: string): BuildBackendResultPort {
  return {
    execute: async () => {
      throw new EcfError("validation", reason);
    },
  };
}

/** Typed disabled manifest verifier: every verification fails closed with the reason. */
function disabledManifestVerifier(reason: string): RuntimeManifestVerifier {
  return {
    verify: () => ({ verified: false, error: reason, evidence_ref: null }),
  };
}

// ---------------------------------------------------------------------------
// Phase 1 — store-level domain (RT003 → ALLOC001 → ENV002) + the capability
// status. Runs before the ENV003 registry exists (server.ts constructs it).
// ---------------------------------------------------------------------------

export function composeEnvironmentDomainBase(deps: EnvironmentDomainBaseDeps): EnvironmentDomainBase {
  for (const key of Object.keys(deps)) {
    if (!BASE_DEPS_KEYS.includes(key)) {
      throw new EcfError("validation", `environment domain composition rejects unsupported dep key ${JSON.stringify(key)}`);
    }
  }
  if (deps.store == null) throw new EcfError("validation", "environment domain composition requires a store");
  if (deps.config == null) throw new EcfError("validation", "environment domain composition requires a parsed config");
  if (deps.leases == null) throw new EcfError("validation", "environment domain composition requires the lease manager");
  if (deps.pool == null) throw new EcfError("validation", "environment domain composition requires the pool manager");
  if (deps.offerEngine == null) throw new EcfError("validation", "environment domain composition requires the offer engine");

  const { store, config } = deps;
  const clock: Clock = deps.clock ?? (() => new Date().toISOString() as Timestamp);

  // -- fail-closed matrix (Q4 binding; N1-1/N1-2 reasons) --------------------
  const buildGroup = config.build;
  const buildConfigured = buildGroup != null;
  const registryConfigured = buildConfigured && buildGroup.adapter.registry.credentials_ref != null;
  const storageConfigured = deps.storage != null;
  // Q4 binding: the RT003 manifest verifier has no owner-ready production
  // surface at this base — build admission stays DISABLED (with the first
  // blocking reason) until that owner task lands. Never improvised here.
  const buildReason = !buildConfigured
    ? BUILD_BACKEND_UNCONFIGURED
    : !storageConfigured
      ? STORAGE_UNCONFIGURED
      : !registryConfigured
        ? REGISTRY_UNCONFIGURED
        : MANIFEST_VERIFIER_UNCONFIGURED;
  const capabilityStatus: EnvironmentCapabilityStatus = {
    build: { capability: "build", enabled: false, reason: buildReason },
    registry: {
      capability: "registry",
      enabled: false,
      reason: registryConfigured ? MANIFEST_VERIFIER_UNCONFIGURED : REGISTRY_UNCONFIGURED,
    },
    checkpointBacking: {
      capability: "checkpoint_backing",
      // mem storage is non-durable (EXECUTION_CONTRACT §3 row 3).
      enabled: config.storage.scheme !== "mem",
      reason: CHECKPOINT_BACKING_NOT_DURABLE,
    },
    gateIntent: {
      capability: "gate_intent",
      enabled: config.gate != null,
      reason: GATE_INTENT_UNCONFIGURED,
    },
    principalChannel: {
      capability: "principal_channel",
      enabled: config.principalChannel != null && config.principalChannel.secret.length >= 16,
      reason: PRINCIPAL_CHANNEL_UNCONFIGURED,
    },
    resumeWorker: {
      capability: "resume_worker",
      enabled: false,
      reason: RESUME_WORKER_IDENTITY_UNRESOLVED,
    },
  };

  // -- RT002 adapter: composed (and operator config validated at startup)
  // whenever the build group is present, but NOT handed to RT003 while build
  // admission is disabled — the disabled backend must refuse admission before
  // any backend side effect (staging, buildx, push) can run.
  let buildAdapter: BuildAdapter | null = null;
  if (buildGroup != null && deps.storage != null) {
    buildAdapter = createBuildAdapter({ config: buildGroup.adapter, storage: deps.storage });
  }

  // -- RT003 revision service ------------------------------------------------
  const runtimeRevisions = new RuntimeRevisionService({
    store,
    backend: disabledBuildBackend(buildReason),
    capability: buildGroup != null ? buildGroup.adapter.capability : DISABLED_BUILD_CAPABILITY,
    verifier: disabledManifestVerifier(MANIFEST_VERIFIER_UNCONFIGURED),
    now: clock,
  });

  // -- ALLOC001 ---------------------------------------------------------------
  const allocations = new AllocationManager({
    store,
    leases: deps.leases,
    pool: deps.pool,
    offerEngine: deps.offerEngine,
    config,
    clock,
  });

  // -- ENV002 ------------------------------------------------------------------
  const environments = new EnvironmentService({
    store,
    revisions: runtimeRevisions,
    allocations,
    now: clock,
  });

  // -- gateway runtime lookup (legacy semantics: RuntimeRef → RuntimeRevision
  // projection, agent-gateway.ts:490 shape; READY revisions matched by exact
  // repository + manifest digest, projected with their own tenant as the
  // authorized consumer — canConsumeRuntimeRevision holds by construction) --
  const runtimeRegistry = (ref: RuntimeRef): RuntimeRevision | undefined => {
    for (const record of store.listRevisions()) {
      if (record.state !== "READY") continue;
      if (record.repository !== ref.image || record.manifest_digest !== ref.digest) continue;
      const projected = projectRuntimeRevisionDescription(record, record.tenant);
      if (projected != null) return projected;
    }
    return undefined;
  };

  return {
    store,
    config,
    storage: deps.storage,
    clock,
    runtimeRevisions,
    allocations,
    environments,
    runtimeRegistry,
    buildAdapter,
    capabilityStatus,
  };
}

// ---------------------------------------------------------------------------
// Phase 2 — registry-bound services (CHK002/RES001/RES002) + the API002
// application gateway. Runs after createControlPlane constructed the ENV003
// registry from the composed environmentService.
// ---------------------------------------------------------------------------

export interface EnvironmentDomainServicesDeps {
  base: EnvironmentDomainBase;
  registry: EnvironmentAgentRegistry;
}

export function composeEnvironmentDomainServices(deps: EnvironmentDomainServicesDeps): ComposedEnvironmentDomain {
  for (const key of Object.keys(deps)) {
    if (!SERVICES_DEPS_KEYS.includes(key)) {
      throw new EcfError("validation", `environment domain services composition rejects unsupported dep key ${JSON.stringify(key)}`);
    }
  }
  if (deps.base == null) throw new EcfError("validation", "environment domain services composition requires the composed base");
  if (deps.registry == null) throw new EcfError("validation", "environment domain services composition requires the ENV003 registry");

  const base = deps.base;
  const registry = deps.registry;
  const { store, config, capabilityStatus, clock } = base;

  const checkpointSave = new CheckpointSaveService({ store, registry, now: clock });
  const release = new ReleaseOrchestrationService({
    store,
    registry,
    environments: base.environments,
    allocator: base.allocations,
    now: clock,
  });
  const resume = new ResumeOrchestrationService({
    store,
    registry,
    environments: base.environments,
    allocator: base.allocations,
    now: clock,
  });

  // Checkpoint-producing admissions (Save/Release/Resume via the application
  // routes) stay disabled unless the storage backing is durable (N1-3); the
  // domain services themselves remain composed for every owner-internal path.
  const durable = capabilityStatus.checkpointBacking.enabled;

  const applicationGateway = createApplicationGateway({
    verifier:
      config.principalChannel != null && config.principalChannel.secret.length >= 16
        ? createHmacApplicationAssertionVerifier({
            secret: config.principalChannel.secret,
            ...(config.principalChannel.keyId != null ? { keyId: config.principalChannel.keyId } : {}),
          })
        : undefined,
    store,
    environments: base.environments,
    revisions: base.runtimeRevisions,
    ...(durable ? { checkpointSave, release, resume } : {}),
    // Q6: fail-closed resolver carrying the stable reason (see header note).
    // The owner gateway error vocabulary preserves the reason verbatim in the
    // typed `unavailable` outcome (toApplicationError).
    resumeWorker: (): { agent_incarnation_id: string } => {
      throw new ApplicationGatewayError("unavailable", RESUME_WORKER_IDENTITY_UNRESOLVED);
    },
    ...(config.build != null ? { buildCapability: config.build.adapter.capability } : {}),
    ...(base.storage != null ? { storage: base.storage } : {}),
    // `now` is deliberately NOT overridden here: the API002 admission clock
    // must stay in the SAME time domain as the admin-side signer (the gateway
    // default keeps millisecond ISO precision; the CP loop clock truncates
    // to whole seconds and would refuse same-second assertions).
  });

  return {
    ...base,
    checkpointSave,
    release,
    resume,
    applicationGateway,
  };
}

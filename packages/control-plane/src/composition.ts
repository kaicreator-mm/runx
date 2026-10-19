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
 * capability has no owner-ready production surface, it is composed DISABLED
 * with an explicit stable reason (Q4 binding) and routed to the owning task
 * as a recorded follow-up — never improvised here.
 *
 * Composition-Completion (#220) closed the WIR001-routed G1/G3 gaps:
 *
 *  - G1: the RT003 `RuntimeManifestVerifier` production surface now exists —
 *    `createRegistryManifestVerifier` composes the merged RT002 owner
 *    machinery (`verifyPublishedManifest` + `resolveRegistryCredential`) over
 *    the operator build/registry group. It is composed whenever the build
 *    group is present (anonymous registry access per RT002-K4 when
 *    `credentials_ref` is null). Without a build group the verifier stays the
 *    typed disabled surface: every build admission and every prebuilt
 *    verification refuses typed with `manifest_verifier_unconfigured`.
 *  - G3: `ResumeRequest.worker.agent_incarnation_id` (Q6/WIR001) is derived
 *    at dispatch time from the ENV003 registry's live agent record (the
 *    adjudicated WIR001-Q6 derivation). An unresolved identity (no live
 *    record) keeps the exact `resume_worker_identity_unresolved` typed
 *    refusal through the gateway vocabulary.
 *
 * The disabled backend/verifier objects below are TYPED DISABLED SURFACES,
 * not implementations: they refuse with the stable reason and never execute
 * owner behavior.
 */
import { EcfError } from "@ecf/contracts";
import type {
  BuildBackendCapability,
  BuildBackendResultPort,
  CheckpointDescriptor,
  CheckpointPublicationAttempt,
  CurrentCheckpointRef,
  DurableCheckpointBacking,
  EnvironmentIdleFacts,
  OfferEngine,
  RuntimeOwner,
  RuntimeRef,
  RuntimeRevision,
  RuntimeRevisionExecutionIdentity,
  StorageBackend,
  Timestamp,
} from "@ecf/contracts";
import {
  CHK001_CONTRACT_VERSION,
  CheckpointDescriptorSchema,
  CheckpointPublicationAttemptSchema,
  DurableCheckpointBackingSchema,
  WORKSPACE_CONTRACT_VERSION,
  canConsumeRuntimeRevision,
  isPublicationReady,
  projectRuntimeRevisionDescription,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import { createBuildAdapter } from "./build-adapter/index.ts";
import { createV06QualifiedBuildBackend } from "./v06-qualified-build-owner.ts";
import type { V06TrustedBuildHostBinding } from "./v06-qualified-build-owner.ts";
import type { BuildAdapter } from "./build-adapter/index.ts";
import { AllocationManager } from "./allocation.ts";
import type { LeaseManager } from "./leases.ts";
import type { PoolManager } from "./pool.ts";
import { EnvironmentService } from "./environments.ts";
import { RuntimeRevisionService } from "./runtime-revisions.ts";
import type {
  RequestRuntimeBuildInput,
  RuntimeBuildOperationRecord,
  RuntimeManifestVerifier,
  RuntimeRevisionServiceDeps,
} from "./runtime-revisions.ts";
import { createRegistryManifestVerifier } from "./runtime-revisions/registry-manifest-verifier.ts";
import { CheckpointSaveService } from "./checkpoint-save.ts";
import type { CheckpointSaveClaim } from "./checkpoint-save.ts";
import { ReleaseOrchestrationService } from "./release-orchestration.ts";
import { ResumeOrchestrationService } from "./resume-orchestration.ts";
import { allocationRefFromRecord } from "./environment-agent-registry.ts";
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";
import { createApplicationGateway, createHmacApplicationAssertionVerifier } from "./application-gateway.ts";
import { ApplicationGatewayError } from "./application-gateway.ts";
import type { ApplicationGateway, EnvironmentCommandDispatch } from "./application-gateway.ts";
import type { Clock, ControlPlaneConfig } from "./config.ts";
import type { V06DeploymentDomain } from "./v06-tenant-guard.ts";
import type { Store } from "./store/sqlite.ts";

// ---------------------------------------------------------------------------
// Stable fail-closed reason strings (N1-1..N1-6 assert these EXACTLY).
// ---------------------------------------------------------------------------

export const BUILD_BACKEND_UNCONFIGURED = "build_backend_unconfigured";
export const V06_BUILDER_HOST_UNQUALIFIED = "v06_builder_host_unqualified";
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

const BASE_DEPS_KEYS: readonly string[] = ["store", "config", "leases", "pool", "offerEngine", "storage", "clock", "v06DeploymentDomain", "v06QualifiedBuildHost"];
const SERVICES_DEPS_KEYS: readonly string[] = ["base", "registry", "v06DeploymentDomain", "assertionVerifier"];

export interface EnvironmentDomainBaseDeps {
  store: Store;
  config: ControlPlaneConfig;
  leases: LeaseManager;
  pool: PoolManager;
  offerEngine: OfferEngine;
  /** Persistent layer; required to compose the RT002 build adapter and the API002 gateway storage seams. */
  storage?: StorageBackend;
  clock?: Clock;
  /** Privileged composition only, never a request/body/config-file override. */
  v06DeploymentDomain?: V06DeploymentDomain;
  /** Concrete N01 host gate, must be derived on the real Build Host. */
  v06QualifiedBuildHost?: V06TrustedBuildHostBinding;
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
  /** Legacy full-description projection. Missing libc remains fail-closed. */
  runtimeRegistry: (ref: RuntimeRef, tenant: string) => RuntimeRevision | undefined;
  /** Narrow execution-identity projection for the revision-backed OCI lane.
   * READY identity is sufficient here; no libc/kernel facts are fabricated. */
  runtimeIdentityRegistry: (ref: RuntimeRef, tenant: string, jobId: string) => RuntimeRevisionExecutionIdentity | undefined;
  /** The composed RT002 adapter (owner surface, held for the verifier follow-up). */
  buildAdapter: BuildAdapter | null;
  capabilityStatus: EnvironmentCapabilityStatus;
}

export interface ComposedEnvironmentDomain extends EnvironmentDomainBase {
  checkpointSave: CheckpointSaveService;
  release: ReleaseOrchestrationService;
  resume: ResumeOrchestrationService;
  applicationGateway: ApplicationGateway;
  /**
   * G3/WIR001-Q6 (#220): the composed resume-worker identity resolver (the
   * same function handed to the application gateway). Exposed on the domain
   * so the derivation surface is directly observable: the ENV003 registry's
   * live agent record at dispatch time, or the exact typed
   * `resume_worker_identity_unresolved` refusal when no live record exists.
   */
  resumeWorker: (input: { env_id: string }) => { agent_incarnation_id: string };
  /**
   * Composition-Completion-3 (#228): the composed live-owner projection (the
   * same function handed to the application gateway). Exposed on the domain
   * so the derivation surface is directly observable: the durable ENV002
   * owner store row for the bound live owner, or `undefined` (the gateway's
   * typed `unavailable` fence) for any forged/stale/ended input.
   */
  ownerProjection: (input: { env_id: string; owner_id: string }) => RuntimeOwner | undefined;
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
// Composition-Completion-2 (#225) — the production build-commit caller.
//
// The RT003 owner state machine parks a successful backend publication at
// VERIFYING (`requestBuild` returns there; the owner deliberately separates
// backend completion from independent registry verification). This composition
// seam is the missing production caller: when the composed build backend
// completes, it drives the ALREADY-COMPOSED verifier through
// `verifyAndCommitReady` and returns the post-commit record — a REAL build
// lands its READY revision row inline with the digest chain intact. Owner
// semantics are untouched: a FAILED backend result keeps the typed failure
// record verbatim (no revision row), and an independent-verification mismatch
// keeps the owner's PUBLICATION_AMBIGUOUS record (no revision row). The
// disabled composition (no build group) still refuses admission before any
// backend side effect; the exact `manifest_verifier_unconfigured` surface is
// preserved through the same disabled verifier.
// ---------------------------------------------------------------------------

export class ComposedBuildCommitRevisions extends RuntimeRevisionService {
  private readonly commitStore: Store;

  constructor(deps: RuntimeRevisionServiceDeps, commitStore?: Store) {
    super(deps);
    this.commitStore = commitStore ?? deps.store;
  }

  override async requestBuild(input: RequestRuntimeBuildInput): Promise<RuntimeBuildOperationRecord> {
    const record = await super.requestBuild(input);
    if (record.state !== "VERIFYING") return record;
    const outcome = await this.verifyAndCommitReady(input.principal, record.operation_id);
    if (outcome.kind === "not-ready") return outcome.operation;
    return this.commitStore.getBuildOperation(record.operation_id) ?? record;
  }
}

// ---------------------------------------------------------------------------
// Lifecycle-Convergence (#230) — the CJ-tail production dispatch callers.
//
// Composition class only (the #225/#228 pattern): the owner services already
// exist — CHK002's CheckpointSaveService.claim mints the capture command and
// complete/fail own the Tx2/failure terminalization; ENV002's finalizeDelete
// owns the DELETED tombstone. This seam is the missing production caller that
// drives them:
//
//  - #4: the manual Save's minted checkpoint_save_capture command is
//    dispatched through the ENV003 registry seam (dispatchCheckpointSaveCapture
//    — zero production callers at the R3 base), then the typed outcome drives
//    complete() (CAPTURED) or fail() (typed refusal) — the op can no longer
//    strand ADMITTED with the environment pinned SAVING.
//  - #7: the freshly claimed DELETE op releases the live allocation through
//    the ALLOC001 port with a deterministic delete-scoped effect key, then
//    finalizes through ENV002 finalizeDelete (allocation_released /
//    confirmed_absent closure, PENDING purge) — purge_pending surfaces.
//
// Owner decision logic is untouched: the frozen admission/refusal authority of
// every owner primitive runs verbatim inside these calls.
// ---------------------------------------------------------------------------

/** Deterministic delete-scoped release effect identity (RES001/RES002 key model). */
export function environmentDeleteReleaseEffectKey(envId: string, opId: string, allocationId: string): string {
  return `del-${sha256Hex(stableStringify({ env_id: envId, op_id: opId, allocation_id: allocationId })).slice(0, 40)}`;
}

/** The CHK002 capture-outcome idle facts (release-orchestration CAPTURED_IDLE_FACTS model). */
const LIFE_CAPTURED_IDLE_FACTS: EnvironmentIdleFacts = Object.freeze({
  // The CHK002 node handler returns CAPTURED only after the incarnation fence,
  // the per-owner true-quiescence gate (#5) and the current-Workspace-Root
  // check all held, and the put/readback verification completed.
  shell_parent_exited: true,
  owned_descendants_reaped: true,
  owned_container_reaped: true,
  gate_torn_down: true,
});

interface CapturedSaveOutcome {
  attempt: CheckpointPublicationAttempt;
  descriptor: CheckpointDescriptor;
  backing: DurableCheckpointBacking;
}

/** Build the CHK002 publication attempt + descriptor from a CAPTURED outcome (SAVE-op scoped). */
function capturedSaveFromOutcome(input: {
  tenant: string;
  envId: string;
  requestKey: string;
  inputHash: string;
  claimed: Extract<CheckpointSaveClaim, { kind: "created" }>;
  environmentRevisionId: string;
  environmentPlatform: string;
  environmentManifestDigest: string;
  currentPublishedRevision: number;
  committedAt: Timestamp;
  raw: unknown;
}): CapturedSaveOutcome {
  const outcome = (input.raw ?? {}) as {
    disposition?: unknown;
    entry_count?: unknown;
    archive_object_ref?: unknown;
    manifest_object_ref?: unknown;
    backing?: unknown;
  };
  if (outcome.disposition !== "CAPTURED") {
    const detail = typeof outcome.disposition === "string" ? outcome.disposition : "no capture outcome";
    throw new EcfError("conflict", `checkpoint save capture did not succeed: ${detail}`);
  }
  const backing = DurableCheckpointBackingSchema.parse(outcome.backing);
  const entryCount = typeof outcome.entry_count === "number" && Number.isInteger(outcome.entry_count) && outcome.entry_count >= 0
    ? outcome.entry_count
    : -1;
  if (entryCount < 0) {
    throw new EcfError("validation", "captured save outcome carries no bounded entry count");
  }
  const operation = input.claimed.environment_operation;
  const attempt = CheckpointPublicationAttemptSchema.parse({
    tenant: input.tenant,
    env_id: input.envId,
    expected_generation: operation.expected_generation,
    expected_state_version: operation.expected_state_version,
    expected_owner_id: input.claimed.capture_command.owner_id,
    expected_op_id: operation.op_id,
    reserved_revision: input.claimed.reservation.checkpoint_revision,
    current_published_revision: input.currentPublishedRevision,
    expected_archive_sha256: backing.expected_archive_sha256,
    expected_archive_size_bytes: backing.expected_archive_size_bytes,
    expected_manifest_sha256: backing.expected_manifest_sha256,
    expected_manifest_size_bytes: backing.expected_manifest_size_bytes,
    idempotency_key: input.requestKey,
    input_hash: input.inputHash,
  });
  const descriptor = CheckpointDescriptorSchema.parse({
    contract_version: CHK001_CONTRACT_VERSION,
    checkpoint_id: input.claimed.reservation.checkpoint_id,
    tenant: input.tenant,
    env_id: input.envId,
    checkpoint_revision: input.claimed.reservation.checkpoint_revision,
    workspace_contract_version: WORKSPACE_CONTRACT_VERSION,
    runtime: {
      revision_id: input.environmentRevisionId,
      platform: input.environmentPlatform,
      manifest_digest: input.environmentManifestDigest,
    },
    archive: {
      sha256: backing.expected_archive_sha256,
      size_bytes: backing.expected_archive_size_bytes,
      object_ref: outcome.archive_object_ref,
    },
    manifest: {
      sha256: backing.expected_manifest_sha256,
      size_bytes: backing.expected_manifest_size_bytes,
      entry_count: entryCount,
      object_ref: outcome.manifest_object_ref,
    },
    produced_by: {
      op_id: operation.op_id,
      owner_id: input.claimed.capture_command.owner_id,
      generation: operation.expected_generation,
      state_version: operation.expected_state_version,
    },
    committed_at: input.committedAt,
  });
  return { attempt, descriptor, backing };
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

  // -- fail-closed matrix (Q4 binding; N1-1/N1-2/N1-2b reasons) ----------------
  const buildGroup = config.build;
  const buildConfigured = buildGroup != null;
  const registryConfigured = buildConfigured && buildGroup.adapter.registry.credentials_ref != null;
  const storageConfigured = deps.storage != null;
  // Composition-Completion G1 (#220): the production manifest verifier exists
  // (RT002 owner machinery over the operator registry group), so with backend
  // + storage + registry credential all configured the build admission is
  // LIVE (the composed RT002 adapter is handed to RT003). Any missing config
  // keeps the exact same stable disabled reason — the disabled backend still
  // refuses admission BEFORE any backend side effect.
  const buildReason = !buildConfigured
    ? BUILD_BACKEND_UNCONFIGURED
    : !storageConfigured
      ? STORAGE_UNCONFIGURED
      : !registryConfigured
        ? REGISTRY_UNCONFIGURED
        : deps.v06DeploymentDomain != null && (
            deps.v06DeploymentDomain.tenant == null ||
            deps.v06QualifiedBuildHost == null ||
            deps.v06QualifiedBuildHost.profile.effective_tenant !== deps.v06DeploymentDomain.tenant ||
            deps.v06QualifiedBuildHost.profile.cell_id !== deps.v06QualifiedBuildHost.linux_builder_host.trusted_cell_id ||
            deps.v06QualifiedBuildHost.profile.network_context !== "buildkit_builder" ||
            !["registries", "allowlist"].includes(deps.v06QualifiedBuildHost.profile.egress_class) ||
            deps.v06QualifiedBuildHost.adapter.profile_revision !== deps.v06QualifiedBuildHost.profile.revision ||
            deps.v06QualifiedBuildHost.adapter.allowed_fallback !== "none" ||
            !["oci", "http"].includes(deps.v06QualifiedBuildHost.adapter.ecosystem) ||
            deps.v06QualifiedBuildHost.linux_builder_host.target.owner.kind !== "job" ||
            deps.v06QualifiedBuildHost.linux_builder_host.target.owner.jobId !== deps.v06QualifiedBuildHost.linux_builder_host.owner.jobId ||
            deps.v06QualifiedBuildHost.linux_builder_host.target.owner.leaseId !== deps.v06QualifiedBuildHost.linux_builder_host.owner.leaseId ||
            deps.v06QualifiedBuildHost.linux_builder_host.target.owner.epoch !== deps.v06QualifiedBuildHost.linux_builder_host.owner.epoch
          )
          ? V06_BUILDER_HOST_UNQUALIFIED
          : null;
  const capabilityStatus: EnvironmentCapabilityStatus = {
    build:
      buildReason == null
        ? { capability: "build", enabled: true }
        : { capability: "build", enabled: false, reason: buildReason },
    registry: registryConfigured
      ? { capability: "registry", enabled: true }
      : { capability: "registry", enabled: false, reason: REGISTRY_UNCONFIGURED },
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
    // G3 (#220): the WIR001-Q6 derivation (ENV003 registry live agent record
    // at dispatch time) is composed in phase 2 — the row reflects the
    // composed derivation; an unresolved identity at call time keeps the
    // exact `resume_worker_identity_unresolved` typed refusal.
    resumeWorker: { capability: "resume_worker", enabled: true },
  };

  // -- RT002 adapter: composed (and operator config validated at startup)
  // whenever the build group is present. With build admission ENABLED (G1:
  // backend + storage + registry credential) the REAL adapter is handed to
  // RT003; while admission is disabled the typed disabled backend must refuse
  // admission BEFORE any backend side effect (staging, buildx, push) can run.
  let buildAdapter: BuildAdapter | null = null;
  if (buildGroup != null && deps.storage != null && deps.v06DeploymentDomain == null) {
    // No exposed legacy buildx bypass in a v0.6 Control Plane.
    buildAdapter = createBuildAdapter({ config: buildGroup.adapter, storage: deps.storage });
  }

  // -- RT003 revision service ------------------------------------------------
  // G1 (#220): with the build group present, the verifier is the PRODUCTION
  // registry verifier (RT002 owner machinery; anonymous access when no
  // credential reference is configured). Without a build group there is no
  // registry configuration to verify against — the typed disabled verifier
  // keeps the exact `manifest_verifier_unconfigured` refusal.
  const manifestVerifier: RuntimeManifestVerifier =
    buildGroup != null
      ? createRegistryManifestVerifier({
          endpoint: buildGroup.adapter.registry.endpoint,
          credentialsRef: buildGroup.adapter.registry.credentials_ref ?? null,
          verifyTimeoutMs: buildGroup.adapter.timeouts.verify_ms,
        })
      : disabledManifestVerifier(MANIFEST_VERIFIER_UNCONFIGURED);
  // Composition-Completion-2 (#225): the composed service carries the
  // production build-commit caller — a backend completion at VERIFYING is
  // driven through the composed verifier to the READY revision row before the
  // admission response returns (the INT001 defect: real builds previously
  // stopped at VERIFYING with an empty runtime_revisions table).
  // v0.6 MUST use the concrete N01 gate for every BuildKit invocation.
  // The legacy RT002 BuildAdapter is retained ONLY for v0.5.1 deployments.
  const qualifiedBackend =
    buildReason == null && deps.v06DeploymentDomain?.tenant != null &&
    deps.v06QualifiedBuildHost != null && buildGroup != null && deps.storage != null
      ? createV06QualifiedBuildBackend({
          adapterConfig: buildGroup.adapter,
          storage: deps.storage,
          store,
          deploymentTenant: deps.v06DeploymentDomain.tenant,
          deploymentId: deps.v06DeploymentDomain.deployment_id,
          host: deps.v06QualifiedBuildHost,
        })
      : null;
  const runtimeRevisions = new ComposedBuildCommitRevisions({
    store,
    backend:
      buildReason == null && deps.v06DeploymentDomain == null && buildAdapter != null
        ? buildAdapter
        : buildReason == null && qualifiedBackend != null
          ? qualifiedBackend
          : disabledBuildBackend(buildReason ?? V06_BUILDER_HOST_UNQUALIFIED),
    capability: buildGroup != null ? buildGroup.adapter.capability : DISABLED_BUILD_CAPABILITY,
    verifier: manifestVerifier,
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

  // -- gateway legacy full-description lookup. Authorization is bound to
  // the delivered Job tenant; a matching repository@digest from another tenant
  // must never leak a revision id/description into the assignment. Shared
  // revisions remain consumable through the existing RT003 predicate.
  const runtimeRegistry = (ref: RuntimeRef, tenant: string): RuntimeRevision | undefined => {
    for (const record of store.listRevisions()) {
      if (record.state !== "READY") continue;
      if (record.repository !== ref.image || record.manifest_digest !== ref.digest) continue;
      const projected = projectRuntimeRevisionDescription(record, tenant);
      if (projected != null) return projected;
    }
    return undefined;
  };

  const runtimeIdentityRegistry = (
    ref: RuntimeRef,
    tenant: string,
    jobId: string,
  ): RuntimeRevisionExecutionIdentity | undefined => {
    const binding = store.getJobRevisionBinding(tenant, jobId);
    if (binding == null) return undefined;
    const record = store.getRevision(binding.revision_id);
    if (record == null || record.state !== "READY" || !isPublicationReady(record)) return undefined;
    if (!canConsumeRuntimeRevision(record, tenant)) return undefined;
    if (record.repository !== ref.image || record.manifest_digest !== ref.digest) return undefined;
    if (record.repository == null || record.manifest_digest == null) return undefined;
    return {
      revision_id: binding.revision_id,
      repository: record.repository,
      manifest_digest: record.manifest_digest,
      platform: record.platform,
    };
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
    runtimeIdentityRegistry,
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
  /** X01 opt-in: immutable v0.6 deployment security domain. */
  v06DeploymentDomain?: V06DeploymentDomain;
  /** X01: one process-wide assertion verifier/nonce authority shared with v0.6 routes. */
  assertionVerifier?: ReturnType<typeof createHmacApplicationAssertionVerifier>;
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

  const resumeWorker = (input: { env_id: string }): { agent_incarnation_id: string } => {
    const live = registry.latestLiveEnvironmentAgent();
    if (live == null) {
      throw new ApplicationGatewayError("unavailable", RESUME_WORKER_IDENTITY_UNRESOLVED);
    }
    return { agent_incarnation_id: live.agent_incarnation_id };
  };

  // Composition-Completion-3 (#228): the live-owner projection — the API002
  // gateway's environment-view owner facts. The projection derives ONLY from
  // the durable ENV002 owner store row (the port contract's named authority
  // source; `getEnvironmentOwner` is the additive read primitive): a row is
  // projected only when it IS the bound live owner of that environment
  // (owner_id + env_id binding match, never ended). Anything else — unknown
  // owner id, a foreign env binding, a stale/ended generation row — returns
  // `undefined` and the gateway keeps its typed `unavailable` fence at
  // application-gateway.ts (:718-725): fail-closed, never a fabricated owner.
  // The gateway's input (env_id, owner_id) is the durable environment row's
  // own current_owner_id binding — no caller input ever reaches this
  // derivation as authority.
  const ownerProjection = (input: { env_id: string; owner_id: string }): RuntimeOwner | undefined => {
    const owner = store.getEnvironmentOwner(input.owner_id);
    if (owner == null || owner.env_id !== input.env_id || owner.owner_id !== input.owner_id || owner.ended_at != null) {
      return undefined;
    }
    return owner;
  };

  // Composition-Completion-2 (#225): the ENV003 command dispatch callers. The
  // ENV002 create/admission path (through the application gateway) hands its
  // owner-return facts here; the composition derives the ENV003 fence +
  // durable AllocationRef and queues the prepare/execute intents on the SAME
  // registry command channel the checkpoint kinds ride (registry queue →
  // agent poll → result → next step). A replay (no writer token) never
  // dispatches (MUST_NOT_REPLAY_EFFECT), and an admission without a LIVE
  // durable allocation dispatches nothing — queuePrepare/queueExecute keep
  // their exact typed admission/refusal authority at every step.
  const environmentCommandDispatch: EnvironmentCommandDispatch = {
    prepareFromCreate({ principal, created }) {
      if (created.kind !== "created" || created.operationToken == null) return;
      const allocation = created.allocation;
      if (allocation == null || (allocation.status !== "allocated" && allocation.status !== "pending")) return;
      const ref = allocationRefFromRecord(allocation.allocation);
      if (ref == null) return;
      registry.queuePrepare({
        principal,
        fence: {
          envId: created.environment.env_id,
          opId: created.operation.op_id,
          operationToken: created.operationToken,
          generation: created.environment.generation,
          ownerId: null,
          stateVersion: created.environment.state_version,
        },
        ownerId: created.ownerId,
        allocation: ref,
      });
    },
    executeFromClaim({ principal, environment, operation, operationToken, spec }) {
      if (operation.kind !== "EXECUTE" || environment.current_owner_id == null) return;
      const live = store.findLiveAllocation("environment", environment.env_id, environment.generation);
      const ref = live == null ? null : allocationRefFromRecord(live);
      if (ref == null) return;
      registry.queueExecute({
        principal,
        fence: {
          envId: environment.env_id,
          opId: operation.op_id,
          operationToken,
          generation: environment.generation,
          ownerId: environment.current_owner_id,
          stateVersion: environment.state_version,
        },
        allocation: ref,
        spec,
      });
    },
    // Lifecycle-Convergence #4 (#230): the manual Save's capture dispatch +
    // completion driver. The CHK002 claim already minted exactly one typed
    // checkpoint_save_capture command (checkpoint-save.ts:240-261); this is
    // the missing production dispatchCheckpointSaveCapture caller. On a
    // CAPTURED outcome the Tx2 publication runs through the owner
    // complete() primitive; every typed refusal runs the owner fail()
    // primitive (fenced by the post-claim SAVING facts the op row carries)
    // and surfaces as the typed conflict — the op can never strand ADMITTED.
    async saveFromClaim({ tenant, envId, requestKey, input, claimed }) {
      if (claimed.kind !== "created") return;
      const operation = claimed.environment_operation;
      const failClaimedSave = (errorText: string): void => {
        try {
          checkpointSave.fail({
            env_id: envId,
            op_id: operation.op_id,
            operation_token: claimed.operation_token,
            generation: operation.expected_generation,
            state_version: operation.expected_state_version,
            error_text: errorText.replace(/[\r\n\t]+/g, " ").slice(0, 300),
          });
        } catch {
          // The fence stays durably reconstructible from the SAVE op row
          // (phase ADMITTED, expected_state_version = post-claim SAVING
          // version); never mask the primary cause.
        }
      };
      const environment = store.getEnvironment(envId);
      if (environment == null) {
        throw new EcfError("conflict", `environment ${envId} is not visible`);
      }
      const revision = store.getRevision(environment.revision_id);
      if (revision == null || revision.manifest_digest == null) {
        const error = new EcfError("conflict", "manual save requires the environment's durable RT003 revision");
        failClaimedSave(error.message);
        throw error;
      }
      let raw: unknown;
      try {
        raw = await registry.dispatchCheckpointSaveCapture(claimed.capture_command);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        failClaimedSave(`checkpoint save dispatch failed: ${detail}`);
        throw error;
      }
      const inputHash = `sha256:${sha256Hex(stableStringify(input))}`;
      const priorCheckpointId = environment.current_checkpoint_id;
      const prior = priorCheckpointId == null ? null : store.getCheckpoint(priorCheckpointId);
      if (priorCheckpointId != null && prior == null) {
        const error = new EcfError("conflict", "current checkpoint reference has no durable descriptor row");
        failClaimedSave(error.message);
        throw error;
      }
      let captured: CapturedSaveOutcome;
      try {
        captured = capturedSaveFromOutcome({
          tenant,
          envId,
          requestKey,
          inputHash,
          claimed,
          environmentRevisionId: environment.revision_id,
          environmentPlatform: revision.platform,
          environmentManifestDigest: revision.manifest_digest,
          currentPublishedRevision: prior?.checkpoint_revision ?? 0,
          committedAt: clock(),
          raw,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        failClaimedSave(detail);
        throw error;
      }
      checkpointSave.complete({
        attempt: captured.attempt,
        descriptor: captured.descriptor,
        backing: captured.backing,
        idle: LIFE_CAPTURED_IDLE_FACTS,
        operation_token: claimed.operation_token,
      });
    },
    // Lifecycle-Convergence #7 (#230): the DELETE finalization driver. The
    // ENV001 admission matrix (DELETE only from READY/RELEASED) was already
    // enforced by the claim; this releases the live allocation through the
    // ALLOC001 port under a deterministic delete-scoped effect key and then
    // finalizes through the owner ENV002 finalizeDelete primitive with the
    // PENDING purge status (purge_pending surfaces on the tombstoned view).
    async deleteFromClaim({ environment, operation, operationToken }) {
      const live = store.findLiveAllocation("environment", environment.env_id, environment.generation);
      let closure: { kind: "allocation_released"; allocationId: string } | { kind: "confirmed_absent" };
      if (live != null) {
        const effectKey = environmentDeleteReleaseEffectKey(environment.env_id, operation.op_id, live.allocation_id);
        const result = await base.allocations.releaseEnvironment({
          consumer: {
            consumer_kind: "environment",
            env_id: live.consumer_id,
            owner_id: live.owner_id,
            generation: live.generation,
          },
          allocationId: live.allocation_id,
          epoch: live.lease_epoch ?? undefined,
          effectKey,
        });
        if (result.status === "AMBIGUOUS" || result.status === "REJECTED_NOT_OWNER") {
          // Truthful non-terminal surface: the op stays ADMITTED for
          // reconciliation through the durable allocation row; never a false
          // DELETED from an unconfirmed ownership release.
          throw new EcfError(
            "conflict",
            `delete release ${result.status}: ${result.reason} (operation remains admitted for reconciliation)`,
          );
        }
        closure = { kind: "allocation_released", allocationId: live.allocation_id };
      } else {
        closure = { kind: "confirmed_absent" };
      }
      base.environments.finalizeDelete(
        { tenant: environment.tenant, isAdmin: false },
        {
          envId: environment.env_id,
          opId: operation.op_id,
          operationToken,
          generation: environment.generation,
          ownerId: environment.current_owner_id ?? null,
          stateVersion: environment.state_version,
        },
        closure,
        "PENDING",
      );
    },
  };

  const applicationGateway = createApplicationGateway({
    verifier:
      deps.assertionVerifier ??
      (config.principalChannel != null && config.principalChannel.secret.length >= 16
        ? createHmacApplicationAssertionVerifier({
            secret: config.principalChannel.secret,
            ...(config.principalChannel.keyId != null ? { keyId: config.principalChannel.keyId } : {}),
          })
        : undefined),
    store,
    environments: base.environments,
    revisions: base.runtimeRevisions,
    ...(durable ? { checkpointSave, release, resume } : {}),
    // G3 / WIR001-Q6 (#220): the resume worker identity is derived at dispatch
    // time from the ENV003 registry's live agent record (the adjudicated
    // derivation — additive composition, zero resume-orchestration edits).
    // No live record ⇒ the exact `resume_worker_identity_unresolved` typed
    // refusal through the owner gateway error vocabulary (toApplicationError
    // preserves the reason verbatim in the typed `unavailable` outcome).
    resumeWorker,
    // Composition-Completion-2 (#225): the ENV003 prepare/execute dispatch
    // callers above — the create/execute admission paths queue their command
    // intents through the registry (the INT001 defect: the real polling agent
    // previously received `{"command":null}` forever and environments never
    // left CREATING).
    environmentDispatch: environmentCommandDispatch,
    // Composition-Completion-3 (#228): the live-owner projection above — the
    // INT001 R2 routed defect #3: owned-environment views were typed
    // `unavailable` (ownerProjection never composed), and the view is the
    // only generation/state_version source for CAS admission, so every
    // post-READY lifecycle leg was unreachable. The seam stays optional at
    // the gateway port: an uncomposed key keeps the exact typed `unavailable`
    // fail-closed surface (asserted by the API002 gateway tests).
    ownerProjection,
    ...(config.build != null ? { buildCapability: config.build.adapter.capability } : {}),
    ...(base.storage != null ? { storage: base.storage } : {}),
    ...(deps.v06DeploymentDomain != null ? { v06DeploymentDomain: deps.v06DeploymentDomain } : {}),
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
    resumeWorker,
    ownerProjection,
  };
}

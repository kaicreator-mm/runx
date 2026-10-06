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
  OfferEngine,
  RuntimeOwner,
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
import type {
  RequestRuntimeBuildInput,
  RuntimeBuildOperationRecord,
  RuntimeManifestVerifier,
  RuntimeRevisionServiceDeps,
} from "./runtime-revisions.ts";
import { createRegistryManifestVerifier } from "./runtime-revisions/registry-manifest-verifier.ts";
import { CheckpointSaveService } from "./checkpoint-save.ts";
import { ReleaseOrchestrationService } from "./release-orchestration.ts";
import { ResumeOrchestrationService } from "./resume-orchestration.ts";
import { allocationRefFromRecord } from "./environment-agent-registry.ts";
import type { EnvironmentAgentRegistry } from "./environment-agent-registry.ts";
import { createApplicationGateway, createHmacApplicationAssertionVerifier } from "./application-gateway.ts";
import { ApplicationGatewayError } from "./application-gateway.ts";
import type { ApplicationGateway, EnvironmentCommandDispatch } from "./application-gateway.ts";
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
  if (buildGroup != null && deps.storage != null) {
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
  const runtimeRevisions = new ComposedBuildCommitRevisions({
    store,
    backend:
      buildReason == null && buildAdapter != null
        ? buildAdapter
        : disabledBuildBackend(buildReason ?? MANIFEST_VERIFIER_UNCONFIGURED),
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
  };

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

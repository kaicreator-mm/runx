/**
 * @ecf/control-plane — ECF control plane (§6, §21 M2).
 *
 * Owns: Job API, rule-based Scheduler, Lease Manager (write-ahead, fencing,
 * deadman renew), Fixed Pool, Catalog, Placement Evidence, the agent protocol
 * server side, and the GC/Sweeper loops.
 *
 * Composition (CLI): createControlPlane(config, { offerEngine, leaseEngine,
 * providers, ... }) → { api, start(), stop(), tick-able services }.
 */
export { ControlPlaneConfigSchema, NodeImageRegistry, addSeconds, canonicalNodeImageJson, defaultClock, secondsBetween, defineConfig } from "./config.ts";
export type { Clock, ControlPlaneConfig, Intervals, NetworkTopology, NodeImagePersistence, StorageTopology } from "./config.ts";
export { GateConfigSchema, AgentBootConfigSchema } from "./config.ts";
export type { AgentBootConfig } from "./config.ts";
export type { GateConfig } from "./config.ts";
export { BuildBackendConfigSchema, PrincipalChannelConfigSchema, EnvironmentsCapabilityConfigSchema } from "./config.ts";
export type { BuildBackendConfig, PrincipalChannelConfig, EnvironmentsCapabilityConfig } from "./config.ts";

// WIR001 (S5 composition, #128): migration registry + environment-domain helper.
export { STORE_MIGRATIONS, STORE_SCHEMA_VERSION_HEAD, assertStoreMigrationRegistry } from "./store/migrations.ts";
export type { StoreMigration } from "./store/migrations.ts";
export {
  composeEnvironmentDomainBase,
  composeEnvironmentDomainServices,
  disabledCapabilityReasons,
  capabilityReason,
  BUILD_BACKEND_UNCONFIGURED,
  REGISTRY_UNCONFIGURED,
  MANIFEST_VERIFIER_UNCONFIGURED,
  STORAGE_UNCONFIGURED,
  CHECKPOINT_BACKING_NOT_DURABLE,
  GATE_INTENT_UNCONFIGURED,
  PRINCIPAL_CHANNEL_UNCONFIGURED,
  RESUME_WORKER_IDENTITY_UNRESOLVED,
} from "./composition.ts";
export type {
  CapabilityAdmission,
  ComposedEnvironmentDomain,
  EnvironmentCapabilityStatus,
  EnvironmentDomainBase,
  EnvironmentDomainBaseDeps,
  EnvironmentDomainServicesDeps,
} from "./composition.ts";
// Composition-Completion G1 (#220): the production RT003 manifest verifier,
// composed over the merged RT002 owner verification machinery.
export { createRegistryManifestVerifier } from "./runtime-revisions/registry-manifest-verifier.ts";
export type { RegistryManifestVerifierDeps } from "./runtime-revisions/registry-manifest-verifier.ts";
export { createApplicationGateway, createHmacApplicationAssertionVerifier, registerApplicationRoutes } from "./application-gateway.ts";
export type { ApplicationGateway, ApplicationGatewayDeps } from "./application-gateway.ts";
export { ENV002_SCHEMA_VERSION, IncompatibleStoreSchemaError } from "./store/sqlite.ts";

export { SCHEMA_SQL, TABLES } from "./store/schema.ts";
export { SqliteStore, SqliteSingleActiveError } from "./store/sqlite.ts";
export type {
  AgentRecord,
  ArtifactRecord,
  AssignmentRecord,
  BreakGlassObservedAllocation,
  BreakGlassRecord,
  BreakGlassState,
  CatalogRecord,
  EvidencePatch,
  JobFilter,
  JobRecord,
  LeaseFilter,
  LeaseRecord,
  NetworkUsageRecord,
  NodeImageRegistrySnapshot,
  Store,
  WoodpeckerLeaseRow,
} from "./store/sqlite.ts";

export { JobService } from "./jobs.ts";
export type { JobServiceDeps, SubmitResult } from "./jobs.ts";

export { PoolManager, nodeIdFromPoolOffer } from "./pool.ts";
export type { PoolHeartbeatPatch, PoolManagerDeps } from "./pool.ts";

export { LeaseManager } from "./leases.ts";
export { WorkerOperations } from "./worker-operations.ts";
// #830 CP Cell boot-manifest producer + handler staging + readiness ACK projection.
export { AgentBootPublisher, AGENT_BOOT_KINDS, pinnedHandlerDigests, agentIdentityScript, pinnedAgentIdentityDigest } from "./agent-boot.ts";
export type { AgentBootKind, AgentBootManifest, AgentBootPublishResult, AgentBootPublisherDeps, AgentBootReadiness } from "./agent-boot.ts";
// #847 P1-B guest identity attestation (provider-signed PKCS#7 + one-time audience).
export { AgentIdentityService, verifyInstanceIdentitySignature, parseInstanceIdentitySignature } from "./agent-identity.ts";
export { AgentIdentityConfigSchema } from "./config.ts";
// #847 P1-C in-process agent-task dispatch board (runner ↔ lease-bound worker).
export { AgentTaskDispatchBoard } from "./agent-task-dispatch.ts";
export type { AgentTaskOfferPayload, AgentTaskResultInput, AgentTaskDispatchBoardOptions } from "./agent-task-dispatch.ts";
export type {
  AgentIdentityConfig,
  AgentIdentityDeps,
  IdentityChallenge,
  IdentityAttestationInput,
  IdentityAttestationResult,
  InstanceIdentityDocument,
} from "./agent-identity.ts";
export type { AgentBootReadinessProjection } from "./worker-operations.ts";
// A03 production MCP binding: expose only the trusted CP service, not a second journal.
export { AgentTaskOperations } from "./agent-task-service.ts";
export type { CreateWorkerInput, WorkerCreateResult, WorkerListPage, WorkerOperationsDeps, WorkerReleaseResult, WorkerSnapshot } from "./worker-operations.ts";
export type { CreateLeaseInput, LeaseManagerConfig, LeaseManagerDeps, ObserveSummary, RenewSummary } from "./leases.ts";

export { EvidenceService } from "./evidence.ts";

export { buildLaunchSpec, launchTtlMinutes } from "./launch.ts";
export type { LaunchBuildDeps, LaunchBuildInput } from "./launch.ts";

export { Scheduler } from "./scheduler.ts";
export type { PlacementOutcome, SchedulerDeps } from "./scheduler.ts";

export { AgentGateway } from "./agent-gateway.ts";
export type {
  AgentGatewayDeps,
  GatewayConfig,
  LogIngestResult,
  NetworkReportResponse,
  StatusAck,
  StorageCredentialsFactory,
  WorkerHostKeyRecord,
} from "./agent-gateway.ts";

// M05 SUPPORT-M05-SSH: Worker SSH currentness + grant authority (worker lane).
export { createWorkerSshCurrentnessReader, createWorkerSshService } from "./worker-ssh.ts";
export type {
  WorkerSshCurrentnessReader,
  WorkerSshCurrentnessReaderInput,
  WorkerSshGrantService,
  WorkerSshGrantStore,
  WorkerSshServicePorts,
  WorkerSshStore,
} from "./worker-ssh.ts";
export { createWorkerSshBridge, WORKER_SSH_BRIDGE_PATHS } from "./worker-ssh-bridge.ts";
export type {
  WorkerSshBridge,
  WorkerSshBridgeConfig,
  WorkerSshBridgeDeps,
  WorkerSshBridgeIdentity,
  WorkerSshBridgeIssueResult,
} from "./worker-ssh-bridge.ts";

export { createApi, registerV06CommandRoutes, V06_ROUTE_PATHS } from "./api.ts";
export type { ApiDeps, V06BoundAssertionVerifier, V06RouteCommandService } from "./api.ts";
export type { V06TrustedBuildHostBinding } from "./v06-qualified-build-owner.ts";

export { Sweeper } from "./sweeper.ts";
export type { SweepReport, SweeperConfig, SweeperDeps } from "./sweeper.ts";

export { CatalogService } from "./catalog.ts";
export type { CatalogRefresher, CatalogServiceDeps, CatalogSnapshotInput } from "./catalog.ts";

export {
  AcquireAgentLeaseRequestSchema,
  AgentLeaseInfoSchema,
  AgentLeaseStateSchema,
  BootstrapSpecSchema,
  LeasePurposeSchema,
  ReleaseLeaseBodySchema,
  WoodpeckerService,
  WOODPECKER_TENANT,
  renderWoodpeckerPoolCommand,
} from "./woodpecker.ts";
export type {
  AcquireAgentLeaseRequest,
  AcquireAgentLeaseResult,
  AgentLeaseInfo,
  AgentLeaseState,
  BootstrapSpec,
  LeasePurpose,
  ReleaseLeaseBody,
  ReleaseLeaseResult,
  WoodpeckerServiceDeps,
} from "./woodpecker.ts";

export { createControlPlane } from "./server.ts";
export type { ControlPlane, ControlPlaneDeps } from "./server.ts";

// T-010 (#178) reuse stack composition — the single composition/wiring owner
// of the v0.5 shared-reuse subsystems (additive convergence-lane exports).
export {
  composeReuseStack,
  REUSE_COMPOSITION_CONFIG_VERSION,
  ReuseCompositionBackendSchema,
  ReuseCompositionConfigSchema,
} from "./reuse-composition.ts";
export type {
  ComposedNpmAdapter,
  ComposedOciSeamAdapter,
  ComposedOciSeamConfig,
  ComposedOciSeamPorts,
  ComposedPypiAdapter,
  ComposedPolicy,
  ComposedSharedAdmissionResult,
  ComposedTelemetry,
  ReuseCompositionBackend,
  ReuseCompositionConfig,
  ReuseCompositionConfigInput,
  ReuseCompositionDeps,
  ReuseCompositionStack,
  ReuseCompositionStartup,
  ReuseCompositionSubsystem,
  ReuseCompositionSubsystemReport,
} from "./reuse-composition.ts";

// v0.6 reviewed lane surfaces — X01 central export convergence.
export * from "./v06-tenant-guard.ts";
export * from "./v06-command-service.ts";
export * from "./v06-transport-facades.ts";
export * from "./v06-workspace-binding.ts";
export * from "./v06-network-effect.ts";
export * from "./v06-network-gateway-config.ts";
export * from "./v06-buildkit-host-gate.ts";
export * from "./v06-buildkit-qualified-build.ts";
export * from "./v06-execution-admission.ts";
export * from "./v06-service-start.ts";
export * from "./v06-service-control.ts";
export * from "./v06-service-lifecycle.ts";
export * from "./v06-ingress-currentness.ts";

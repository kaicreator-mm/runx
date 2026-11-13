/**
 * SqliteStore — compatibility facade (T10, AD-3).
 *
 * The pre-split monolith now lives in aggregate repository modules behind
 * this facade: v06-product / jobs / leases(allocations) / agents(pool,
 * network, assignments) / registry(catalog + node-image) / woodpecker /
 * breakglass / enforcement / runtime(RT003 + K01) / environments(ENV002 +
 * CHK002 + RES001 + RES002) / reuse-catalog. Exactly ONE DatabaseSync handle
 * and ONE Unit-of-Work/transaction authority exist per store — the
 * StoreUnitOfWork opened in the constructor is shared by every repository;
 * repositories never open a connection and never issue BEGIN/COMMIT/
 * ROLLBACK. Public imports, method signatures, result shapes and error
 * identities are unchanged (all error classes are still the single
 * definitions re-exported from ./errors.ts).
 */
import { EnvironmentRepository } from "./environment-repository.ts";
import { AgentRepository } from "./agents-repository.ts";
import { BreakGlassRepository } from "./breakglass-repository.ts";
import { EnforcementRepository } from "./enforcement-repository.ts";
import { JobRepository } from "./jobs-repository.ts";
import { LeaseRepository } from "./leases-repository.ts";
import { RegistryRepository } from "./registry-repository.ts";
import { ReuseCatalogRepository } from "./reuse-catalog-repository.ts";
import { ResourceOperationsRepository } from "./resource-operations-repository.ts";
import { RuntimeRepository } from "./runtime-repository.ts";
import { V06ProductRepository } from "./v06-product-repository.ts";
import { WoodpeckerRepository } from "./woodpecker-repository.ts";
import { StoreUnitOfWork } from "./unit-of-work.ts";
import { STORE_SCHEMA_VERSION_HEAD } from "./migrations.ts";
import type { V06SshAccessGrant } from "@ecf/contracts";
import type {
  AcquireResult,
  CheckpointDescriptor,
  CheckpointPublicationAttempt,
  CostBreakdown,
  DurableCheckpointBacking,
  Environment,
  EnvironmentExecution,
  EnvironmentIdleFacts,
  EnvironmentOperation,
  FixedPoolNode,
  JobFromRevisionFingerprint,
  LogEntry,
  NetworkUsage,
  NodeImageRevision,
  PlacementDecision,
  PlacementEvidence,
  RuntimeConsumerReference,
  RuntimeOwner,
  RuntimeRevisionRecord,
  Timestamp,
} from "@ecf/contracts";
import type {
  AgentRecord,
  AllocationRecord,
  ArtifactRecord,
  AssignmentRecord,
  BreakGlassObservedAllocation,
  BreakGlassRecord,
  BreakGlassState,
  CatalogRecord,
  EnforcementBindingRecord,
  EnforcementBindingStatus,
  EnvironmentPlacementRejectionRecord,
  JobRecord,
  LeaseRecord,
  NetworkUsageRecord,
  NodeImageRegistrySnapshot,
  ResourceOperationKind,
  ResourceOperationRecord,
  ResourceOperationStatus,
  RuntimeBuildOperationRecord,
  V06ProductKind,
  V06ProductRecord,
  WoodpeckerLeaseRow,
} from "./records.ts";
import type {
  CheckpointSaveClaimInput,
  CheckpointSaveClaimResult,
  CheckpointSaveFailInput,
  CheckpointSavePublishInput,
  CheckpointSavePublishResult,
  ClaimReuseCatalogPublicationInput,
  ClaimReuseCatalogPublicationResult,
  AgentTaskSuccessPublicationInput,
  ClaimResourceOperationInput,
  ClaimResourceOperationResult,
  ClaimRuntimeBuildOperationInput,
  ClaimRuntimeBuildOperationResult,
  EnvironmentCreateClaimInput,
  EnvironmentCreateClaimResult,
  EnvironmentFence,
  EnvironmentPlacementRejectionInput,
  EnvironmentReadyFacts,
  EnvironmentReleaseClaimInput,
  EnvironmentReleaseClaimResult,
  EnvironmentReleaseCommitInput,
  EnvironmentReleaseEffectInput,
  EnvironmentReleasePublishInput,
  EnvironmentReleasePublishResult,
  EnvironmentReleaseRestoreInput,
  EnvironmentResumeClaimInput,
  EnvironmentResumeClaimResult,
  EnvironmentResumeFailInput,
  EnvironmentResumeReadyCommitInput,
  EvidencePatch,
  GuardedRuntimeOperationTransition,
  ImageReadyPublicationInput,
  ImageReadyPublicationResult,
  JobFilter,
  JobRevisionBindingIdentity,
  JobWithReferenceClaimInput,
  JobWithReferenceClaimResult,
  LeaseFilter,
  LeaseHistoryPage,
  LeaseHistoryQuery,
  LeasePage,
  LeasePageQuery,
  LeaseTerminalArchiveInput,
  LeaseTerminalArchiveResult,
  ResourceOperationListQuery,
  ResourceOperationOutputUpdateInput,
  ResourceOperationTransitionInput,
  ReuseCatalogTransitionInput,
  RuntimeReadyCommitInput,
  RuntimeReferenceCertainty,
  RuntimeReferenceFact,
  Store,
} from "./store-contract.ts";
// T11 (#614): neutral reuse-catalog record types resolve from the dedicated
// leaf (cycle-break; F0 same single definitions).
import type { ReuseCatalogPublicationRecord, ReuseCatalogRecord } from "./reuse-catalog-types.ts";

export {
  EnvironmentStoreError,
  IncompatibleStoreSchemaError,
  ReuseCatalogStoreError,
  RuntimeRevisionStoreError,
  SqliteSingleActiveError,
} from "./errors.ts";
export type {
  AgentRecord,
  AllocationRecord,
  AllocationResourceKind,
  AllocationState,
  ArtifactRecord,
  AssignmentRecord,
  BreakGlassObservedAllocation,
  BreakGlassRecord,
  BreakGlassState,
  CatalogRecord,
  EnforcementBindingRecord,
  EnforcementBindingStatus,
  EnvironmentPlacementRejectionRecord,
  EnvironmentPurgeStatus,
  JobRecord,
  LeaseRecord,
  NetworkUsageRecord,
  NodeImageRegistrySnapshot,
  ResourceOperationKind,
  ResourceOperationRecord,
  ResourceOperationStatus,
  RuntimeBuildOperationRecord,
  RuntimeBuildOperationState,
  V06ProductKind,
  V06ProductRecord,
  WoodpeckerLeaseRow,
} from "./records.ts";
export type {
  CheckpointSaveClaimInput,
  CheckpointSaveClaimResult,
  CheckpointSaveFailInput,
  CheckpointSaveOwnerFacts,
  CheckpointSavePublishInput,
  CheckpointSavePublishResult,
  CheckpointSaveReservation,
  ClaimReuseCatalogPublicationInput,
  ClaimReuseCatalogPublicationResult,
  ClaimResourceOperationInput,
  ClaimResourceOperationResult,
  ClaimRuntimeBuildOperationInput,
  ClaimRuntimeBuildOperationResult,
  EnvironmentCreateClaimInput,
  EnvironmentCreateClaimResult,
  EnvironmentFence,
  EnvironmentPlacementRejectionInput,
  EnvironmentReadyFacts,
  EnvironmentReleaseClaimInput,
  EnvironmentReleaseClaimResult,
  EnvironmentReleaseCommitInput,
  EnvironmentReleaseEffectInput,
  EnvironmentReleaseOwnerFacts,
  EnvironmentReleasePublishInput,
  EnvironmentReleasePublishResult,
  EnvironmentReleaseReservation,
  EnvironmentReleaseRestoreInput,
  EnvironmentResumeClaimInput,
  EnvironmentResumeClaimResult,
  EnvironmentResumeFailInput,
  EnvironmentResumePin,
  EnvironmentResumeReadyCommitInput,
  EnvironmentResumeReadyFacts,
  EnvironmentResumeReleaseTarget,
  EvidencePatch,
  GuardedRuntimeOperationTransition,
  ImageReadyPublicationInput,
  ImageReadyPublicationResult,
  JobFilter,
  JobRevisionBindingIdentity,
  JobWithReferenceClaimConflictCode,
  JobWithReferenceClaimInput,
  JobWithReferenceClaimResult,
  LeaseFilter,
  LeaseHistoryEntry,
  LeaseHistoryPage,
  LeaseHistoryQuery,
  LeasePage,
  LeasePageQuery,
  LeaseTerminalArchiveInput,
  LeaseTerminalArchiveResult,
  ResourceOperationListQuery,
  ResourceOperationOutputUpdateInput,
  ResourceOperationTransitionInput,
  ReuseCatalogTransitionInput,
  ReuseCatalogTransitionPatch,
  RuntimeReadyCommitInput,
  RuntimeReferenceCertainty,
  RuntimeReferenceFact,
  Store,
} from "./store-contract.ts";

// -- Store schema compatibility (single PRAGMA user_version authority) --------
// WIR001 (Q1 Option A): the compatibility gate is now driven by the ordered
// registry in store/migrations.ts. One gate in the existing startup path:
// refuse databases persisted by a NEWER binary, migrate supported
// older/unversioned databases additively inside one transaction, and never
// lower user_version or drop unknown state. The post-helper
// `this.db.exec(SCHEMA_SQL)` stays idempotent.

/**
 * Single schema-version authority — the migration-registry head
 * (store/migrations.ts). The ENV002-era name is kept as the compatibility
 * alias; semantics unchanged (one PRAGMA user_version authority).
 */
export const ENV002_SCHEMA_VERSION = STORE_SCHEMA_VERSION_HEAD;

// Re-exported from the repository modules that now own these definitions —
// same bindings as before the split, so every pre-split import path keeps
// working with identical identity.
export { LOG_LIST_DEFAULT_LIMIT, LOG_LIST_MAX_LIMIT, clampLogListLimit } from "./jobs-repository.ts";
export {
  LEASE_PAGE_DEFAULT_LIMIT,
  LEASE_PAGE_MAX_LIMIT,
  clampLeasePageLimit,
} from "./leases-repository.ts";
export {
  RELEASE_C2_FACT_PREFIX,
  RELEASE_EFFECT_FACT_PREFIX,
  RESUME_RELEASE_FACT_PREFIX,
  environmentReleaseEffectKey,
  environmentResumeReleaseEffectKey,
  releaseC2Fact,
  releaseEffectFact,
  resumeReleaseEffectFact,
} from "./environment-repository.ts";
export {
  RESOURCE_OPERATION_LIST_DEFAULT_LIMIT,
  RESOURCE_OPERATION_LIST_MAX_LIMIT,
  RESOURCE_OPERATION_RECOVERABLE_STATUSES,
  clampResourceOperationListLimit,
} from "./resource-operations-repository.ts";

/**
 * Compatibility facade: one StoreUnitOfWork handle shared by all aggregate
 * repositories. Construction still acquires the file-backed single-active
 * lock before schema/readiness and closes the same handle on failure; the
 * close/error path is the Unit of Work's. No repository opens its own
 * connection or transaction.
 */
export class SqliteStore implements Store {
  private readonly uow: StoreUnitOfWork;
  private readonly v06Products: V06ProductRepository;
  private readonly jobs: JobRepository;
  private readonly leases: LeaseRepository;
  private readonly agents: AgentRepository;
  private readonly registry: RegistryRepository;
  private readonly woodpecker: WoodpeckerRepository;
  private readonly breakglass: BreakGlassRepository;
  private readonly enforcement: EnforcementRepository;
  private readonly runtime: RuntimeRepository;
  private readonly environments: EnvironmentRepository;
  private readonly reuseCatalog: ReuseCatalogRepository;
  private readonly resourceOperations: ResourceOperationsRepository;
  constructor(path: string = ":memory:") {
    this.uow = new StoreUnitOfWork(path);
    this.v06Products = new V06ProductRepository(this.uow);
    this.jobs = new JobRepository(this.uow);
    this.leases = new LeaseRepository(this.uow);
    this.agents = new AgentRepository(this.uow);
    this.registry = new RegistryRepository(this.uow);
    this.woodpecker = new WoodpeckerRepository(this.uow);
    this.breakglass = new BreakGlassRepository(this.uow);
    this.enforcement = new EnforcementRepository(this.uow);
    this.runtime = new RuntimeRepository(this.uow, this.jobs);
    this.environments = new EnvironmentRepository(this.uow);
    this.reuseCatalog = new ReuseCatalogRepository(this.uow);
    this.resourceOperations = new ResourceOperationsRepository(this.uow);
  }
  close(): void {
    this.uow.close();
  }

  getV06ProductRecord(input: {
    effective_tenant: string; record_kind: V06ProductKind; record_id: string;
  }): V06ProductRecord | undefined {
    return this.v06Products.getV06ProductRecord(input);
  }
  createV06ProductRecord(input: Omit<V06ProductRecord, "revision" | "create_input_hash">): V06ProductRecord {
    return this.v06Products.createV06ProductRecord(input);
  }
  compareAndSwapV06ProductRecord(input: {
    effective_tenant: string; record_kind: V06ProductKind; record_id: string;
    expected_revision: number; next_state: string; next_payload: unknown; updated_at: string;
  }): V06ProductRecord {
    return this.v06Products.compareAndSwapV06ProductRecord(input);
  }
  getV06SshAccessGrant(grantId: string): V06SshAccessGrant | undefined {
    return this.v06Products.getV06SshAccessGrant(grantId);
  }
  getActiveV06SshAccessGrantByGatewayKey(input: {
    gateway_id: string; client_gateway_key_fingerprint: string;
  }): V06SshAccessGrant | undefined {
    return this.v06Products.getActiveV06SshAccessGrantByGatewayKey(input);
  }
  createV06SshAccessGrant(raw: V06SshAccessGrant): V06SshAccessGrant {
    return this.v06Products.createV06SshAccessGrant(raw);
  }
  transitionV06SshAccessGrant(input: {
    grant_id: string; expected_revision: number;
    terminal_state: "REVOKED" | "EXPIRED"; updated_at: string;
  }): V06SshAccessGrant {
    return this.v06Products.transitionV06SshAccessGrant(input);
  }
  insertJob(job: JobRecord): void {
    return this.jobs.insertJob(job);
  }
  getJob(jobId: string): JobRecord | undefined {
    return this.jobs.getJob(jobId);
  }
  getJobByIdempotencyKey(tenant: string, idempotencyKey: string): JobRecord | undefined {
    return this.jobs.getJobByIdempotencyKey(tenant, idempotencyKey);
  }
  listJobs(filter: JobFilter = {}): JobRecord[] {
    return this.jobs.listJobs(filter);
  }
  listJobsByLease(leaseId: string): JobRecord[] {
    return this.jobs.listJobsByLease(leaseId);
  }
  updateJob(jobId: string, patch: Partial<JobRecord>, updatedAt?: Timestamp): JobRecord | undefined {
    return this.jobs.updateJob(jobId, patch, updatedAt);
  }
  insertLog(entry: LogEntry): boolean {
    return this.jobs.insertLog(entry);
  }
  listLogs(jobId: string, afterSeq?: number, limit?: number): LogEntry[] {
    return this.jobs.listLogs(jobId, afterSeq, limit);
  }
  insertArtifact(artifact: ArtifactRecord): boolean {
    return this.jobs.insertArtifact(artifact);
  }
  listArtifacts(jobId: string): ArtifactRecord[] {
    return this.jobs.listArtifacts(jobId);
  }
  insertEvidence(decision: PlacementDecision): void {
    return this.jobs.insertEvidence(decision);
  }
  updateEvidence(decisionId: string, patch: EvidencePatch): void {
    return this.jobs.updateEvidence(decisionId, patch);
  }
  getEvidence(decisionId: string): PlacementEvidence | undefined {
    return this.jobs.getEvidence(decisionId);
  }
  listEvidenceForJob(jobId: string): PlacementEvidence[] {
    return this.jobs.listEvidenceForJob(jobId);
  }
  insertLease(lease: LeaseRecord): void {
    return this.leases.insertLease(lease);
  }
  getLease(leaseId: string): LeaseRecord | undefined {
    return this.leases.getLease(leaseId);
  }
  listLeases(filter: LeaseFilter = {}): LeaseRecord[] {
    return this.leases.listLeases(filter);
  }
  listLeasesPage(query: LeasePageQuery = {}): LeasePage {
    return this.leases.listLeasesPage(query);
  }
  listLeaseHistoryPage(query: LeaseHistoryQuery = {}): LeaseHistoryPage {
    return this.leases.listLeaseHistoryPage(query);
  }
  archiveTerminalLeases(input: LeaseTerminalArchiveInput): LeaseTerminalArchiveResult {
    return this.leases.archiveTerminalLeases(input);
  }
  findLiveLeaseByIdempotencyKey(idempotencyKey: string, purpose: string): LeaseRecord | undefined {
    return this.leases.findLiveLeaseByIdempotencyKey(idempotencyKey, purpose);
  }
  updateLease(leaseId: string, patch: Partial<LeaseRecord>, updatedAt?: Timestamp): LeaseRecord | undefined {
    return this.leases.updateLease(leaseId, patch, updatedAt);
  }
  claimAllocationIntent(record: AllocationRecord): AllocationRecord {
    return this.leases.claimAllocationIntent(record);
  }
  getAllocation(allocationId: string): AllocationRecord | undefined {
    return this.leases.getAllocation(allocationId);
  }
  findLiveAllocation(
    consumerKind: "environment",
    consumerId: string,
    generation: number,
  ): AllocationRecord | undefined {
    return this.leases.findLiveAllocation(consumerKind, consumerId, generation);
  }
  findAllocationByAcquireEffect(
    consumerKind: "environment",
    consumerId: string,
    generation: number,
    acquireEffectKey: string,
  ): AllocationRecord | undefined {
    return this.leases.findAllocationByAcquireEffect(consumerKind, consumerId, generation, acquireEffectKey);
  }
  updateAllocation(
    allocationId: string,
    patch: Partial<AllocationRecord>,
    updatedAt?: Timestamp,
  ): AllocationRecord | undefined {
    return this.leases.updateAllocation(allocationId, patch, updatedAt);
  }
  listLiveAllocations(consumerKind?: "environment"): AllocationRecord[] {
    return this.leases.listLiveAllocations(consumerKind);
  }
  upsertPoolNode(node: FixedPoolNode, at: Timestamp): void {
    return this.agents.upsertPoolNode(node, at);
  }
  getPoolNode(nodeId: string): FixedPoolNode | undefined {
    return this.agents.getPoolNode(nodeId);
  }
  listPoolNodes(): FixedPoolNode[] {
    return this.agents.listPoolNodes();
  }
  allocatePoolCapacity(nodeId: string, cpu: number, memoryGib: number, at: Timestamp): boolean {
    return this.agents.allocatePoolCapacity(nodeId, cpu, memoryGib, at);
  }
  releasePoolCapacity(nodeId: string, cpu: number, memoryGib: number, at: Timestamp): boolean {
    return this.agents.releasePoolCapacity(nodeId, cpu, memoryGib, at);
  }
  upsertAgent(agent: AgentRecord): void {
    return this.agents.upsertAgent(agent);
  }
  getAgent(agentId: string): AgentRecord | undefined {
    return this.agents.getAgent(agentId);
  }
  listAgents(): AgentRecord[] {
    return this.agents.listAgents();
  }
  findAgentByLease(leaseId: string): AgentRecord | undefined {
    return this.agents.findAgentByLease(leaseId);
  }
  upsertNetworkUsage(usage: NetworkUsageRecord): void {
    return this.agents.upsertNetworkUsage(usage);
  }
  getNetworkUsageByLease(leaseId: string): NetworkUsageRecord | undefined {
    return this.agents.getNetworkUsageByLease(leaseId);
  }
  getNetworkUsageByJob(jobId: string): NetworkUsageRecord | undefined {
    return this.agents.getNetworkUsageByJob(jobId);
  }
  insertAssignment(assignment: AssignmentRecord): void {
    return this.agents.insertAssignment(assignment);
  }
  nextAssignment(leaseKey: string): AssignmentRecord | undefined {
    return this.agents.nextAssignment(leaseKey);
  }
  markAssignmentDelivered(leaseKey: string, jobId: string): void {
    return this.agents.markAssignmentDelivered(leaseKey, jobId);
  }
  deleteAssignmentsForJob(jobId: string): void {
    return this.agents.deleteAssignmentsForJob(jobId);
  }
  findAssignmentsForJob(jobId: string): AssignmentRecord[] {
    return this.agents.findAssignmentsForJob(jobId);
  }
  listAssignments(leaseKey?: string): AssignmentRecord[] {
    return this.agents.listAssignments(leaseKey);
  }
  insertCatalog(entry: CatalogRecord): void {
    return this.registry.insertCatalog(entry);
  }
  getLatestCatalog(): CatalogRecord | undefined {
    return this.registry.getLatestCatalog();
  }
  getNodeImageRegistrySnapshot(): NodeImageRegistrySnapshot {
    return this.registry.getNodeImageRegistrySnapshot();
  }
  seedNodeImageRegistry(
    revisions: readonly NodeImageRevision[],
    activeRevisionId: string | null,
    at: Timestamp,
  ): NodeImageRegistrySnapshot {
    return this.registry.seedNodeImageRegistry(revisions, activeRevisionId, at);
  }
  registerNodeImageRevision(revision: NodeImageRevision, activate: boolean, at: Timestamp): NodeImageRegistrySnapshot {
    return this.registry.registerNodeImageRevision(revision, activate, at);
  }
  activateNodeImageRevision(revisionId: string, at: Timestamp): NodeImageRegistrySnapshot {
    return this.registry.activateNodeImageRevision(revisionId, at);
  }
  insertWoodpeckerLease(row: WoodpeckerLeaseRow): void {
    return this.woodpecker.insertWoodpeckerLease(row);
  }
  getWoodpeckerLease(leaseId: string): WoodpeckerLeaseRow | undefined {
    return this.woodpecker.getWoodpeckerLease(leaseId);
  }
  listWoodpeckerLeases(): WoodpeckerLeaseRow[] {
    return this.woodpecker.listWoodpeckerLeases();
  }
  getAgentNamesByLease(leaseIds: readonly string[]): Map<string, string> {
    return this.woodpecker.getAgentNamesByLease(leaseIds);
  }
  createBreakGlassIntent(record: BreakGlassRecord): void {
    return this.breakglass.createBreakGlassIntent(record);
  }
  claimBreakGlassOperation(input: {
    deployment: string;
    provider: string;
    leaseId: string;
    instanceId: string;
    region: string;
    sshPort: number;
    sourceCidr: string;
    operationIdForGeneration: (generation: number) => string;
    createdAt: Timestamp;
  }): BreakGlassRecord {
    return this.breakglass.claimBreakGlassOperation(input);
  }
  getBreakGlassByOperation(operationId: string): BreakGlassRecord | undefined {
    return this.breakglass.getBreakGlassByOperation(operationId);
  }
  findLiveBreakGlassByTarget(
    deployment: string,
    provider: string,
    leaseId: string,
    instanceId: string,
  ): BreakGlassRecord | undefined {
    return this.breakglass.findLiveBreakGlassByTarget(deployment, provider, leaseId, instanceId);
  }
  listBreakGlassByTarget(
    deployment: string,
    provider: string,
    leaseId: string,
    instanceId: string,
  ): BreakGlassRecord[] {
    return this.breakglass.listBreakGlassByTarget(deployment, provider, leaseId, instanceId);
  }
  updateBreakGlassObservedAllocation(
    operationId: string,
    observed: BreakGlassObservedAllocation,
    at?: Timestamp,
  ): BreakGlassRecord {
    return this.breakglass.updateBreakGlassObservedAllocation(operationId, observed, at);
  }
  updateBreakGlassState(
    operationId: string,
    state: BreakGlassState,
    lastError?: string | null,
    at?: Timestamp,
  ): BreakGlassRecord {
    return this.breakglass.updateBreakGlassState(operationId, state, lastError, at);
  }
  reactivateBreakGlassAfterRacedRelease(
    operationId: string,
    observed: { allocationId: string; providerIdentity?: string | null; publicIp?: string | null },
    reason: string,
    at?: Timestamp,
  ): BreakGlassRecord {
    return this.breakglass.reactivateBreakGlassAfterRacedRelease(operationId, observed, reason, at);
  }
  listNonterminalBreakGlass(): BreakGlassRecord[] {
    return this.breakglass.listNonterminalBreakGlass();
  }
  upsertEnforcementBinding(record: EnforcementBindingRecord): void {
    return this.enforcement.upsertEnforcementBinding(record);
  }
  getEnforcementBinding(jobId: string, leaseId: string, epoch: number): EnforcementBindingRecord | undefined {
    return this.enforcement.getEnforcementBinding(jobId, leaseId, epoch);
  }
  findLiveEnforcementBinding(jobId: string): EnforcementBindingRecord | undefined {
    return this.enforcement.findLiveEnforcementBinding(jobId);
  }
  listLiveEnforcementBindings(leaseId: string): EnforcementBindingRecord[] {
    return this.enforcement.listLiveEnforcementBindings(leaseId);
  }
  transitionEnforcementBinding(
    jobId: string,
    leaseId: string,
    epoch: number,
    status: EnforcementBindingStatus,
    reason?: string | null,
    at?: Timestamp,
  ): EnforcementBindingRecord {
    return this.enforcement.transitionEnforcementBinding(jobId, leaseId, epoch, status, reason, at);
  }
  markLeaseEnforcementBindingsStale(leaseId: string, reason: string, at?: Timestamp): number {
    return this.enforcement.markLeaseEnforcementBindingsStale(leaseId, reason, at);
  }
  claimBuildOperation(input: ClaimRuntimeBuildOperationInput): ClaimRuntimeBuildOperationResult {
    return this.runtime.claimBuildOperation(input);
  }
  transitionBuildOperation(input: GuardedRuntimeOperationTransition): RuntimeBuildOperationRecord {
    return this.runtime.transitionBuildOperation(input);
  }
  getBuildOperation(operationId: string): RuntimeBuildOperationRecord | undefined {
    return this.runtime.getBuildOperation(operationId);
  }
  listRecoverableBuildOperations(): RuntimeBuildOperationRecord[] {
    return this.runtime.listRecoverableBuildOperations();
  }
  commitReady(input: RuntimeReadyCommitInput): RuntimeRevisionRecord {
    return this.runtime.commitReady(input);
  }
  insertPrebuiltReady(input: RuntimeRevisionRecord): RuntimeRevisionRecord {
    return this.runtime.insertPrebuiltReady(input);
  }
  getRevision(revisionId: string): RuntimeRevisionRecord | undefined {
    return this.runtime.getRevision(revisionId);
  }
  listRevisions(tenant?: string): RuntimeRevisionRecord[] {
    return this.runtime.listRevisions(tenant);
  }
  findOciRevisions(repository: string, manifestDigest: string): RuntimeRevisionRecord[] {
    return this.runtime.findOciRevisions(repository, manifestDigest);
  }
  replaceRevision(input: RuntimeRevisionRecord): RuntimeRevisionRecord {
    return this.runtime.replaceRevision(input);
  }
  getJobRevisionBinding(tenant: string, jobId: string): JobRevisionBindingIdentity | undefined {
    return this.runtime.getJobRevisionBinding(tenant, jobId);
  }
  claimJobWithReference(input: JobWithReferenceClaimInput): JobWithReferenceClaimResult {
    return this.runtime.claimJobWithReference(input);
  }
  addConsumerReference(
    input: RuntimeConsumerReference,
    certainty: RuntimeReferenceCertainty,
    createdAt: Timestamp,
  ): RuntimeReferenceFact {
    return this.runtime.addConsumerReference(input, certainty, createdAt);
  }
  removeConsumerReference(input: RuntimeConsumerReference): boolean {
    return this.runtime.removeConsumerReference(input);
  }
  listConsumerReferences(tenant: string, revisionId: string): RuntimeReferenceFact[] {
    return this.runtime.listConsumerReferences(tenant, revisionId);
  }
  claimEnvironmentCreate(input: EnvironmentCreateClaimInput): EnvironmentCreateClaimResult {
    return this.environments.claimEnvironmentCreate(input);
  }
  getEnvironment(envId: string): Environment | undefined {
    return this.environments.getEnvironment(envId);
  }
  listEnvironments(tenant: string, limit: number): Environment[] {
    return this.environments.listEnvironments(tenant, limit);
  }
  getEnvironmentOperation(opId: string): EnvironmentOperation | undefined {
    return this.environments.getEnvironmentOperation(opId);
  }
  getEnvironmentOperationByIdempotencyKey(
    envId: string,
    idempotencyKey: string,
  ): EnvironmentOperation | undefined {
    return this.environments.getEnvironmentOperationByIdempotencyKey(envId, idempotencyKey);
  }
  getEnvironmentOperationToken(opId: string): string | undefined {
    return this.environments.getEnvironmentOperationToken(opId);
  }
  getEnvironmentOwner(ownerId: string): RuntimeOwner | undefined {
    return this.environments.getEnvironmentOwner(ownerId);
  }
  claimEnvironmentOperation(input: {
    environment: Environment;
    operation: EnvironmentOperation;
    operationToken: string;
    admittedByEnv001: true;
    createdAt: Timestamp;
  }): EnvironmentOperation {
    return this.environments.claimEnvironmentOperation(input);
  }
  recordEnvironmentAllocation(input: {
    fence: EnvironmentFence;
    allocationId: string;
    effectId: string;
    updatedAt: Timestamp;
  }): EnvironmentOperation {
    return this.environments.recordEnvironmentAllocation(input);
  }
  advanceEnvironmentOperation(input: {
    fence: EnvironmentFence;
    phase: "RUNNING" | "COMPLETED" | "FAILED";
    result?: unknown;
    error?: string | null;
    updatedAt: Timestamp;
  }): EnvironmentOperation {
    return this.environments.advanceEnvironmentOperation(input);
  }
  commitEnvironmentReady(input: {
    fence: EnvironmentFence;
    facts: EnvironmentReadyFacts;
    updatedAt: Timestamp;
  }): Environment {
    return this.environments.commitEnvironmentReady(input);
  }
  admitEnvironmentExecution(input: {
    fence: EnvironmentFence;
    execution: EnvironmentExecution;
    createdAt: Timestamp;
  }): EnvironmentExecution {
    return this.environments.admitEnvironmentExecution(input);
  }
  recordEnvironmentExecutionOutcome(input: {
    fence: EnvironmentFence;
    executionId: string;
    status: "TERMINAL" | "AMBIGUOUS";
    stdoutRef?: string | null;
    stderrRef?: string | null;
    result?: unknown;
    updatedAt: Timestamp;
  }): EnvironmentExecution {
    return this.environments.recordEnvironmentExecutionOutcome(input);
  }
  finalizeEnvironmentDelete(input: {
    fence: EnvironmentFence;
    closure: { kind: "allocation_released"; allocationId: string } | { kind: "confirmed_absent" };
    purgeStatus: "PENDING" | "DEFERRED";
    deletedAt: Timestamp;
  }): Environment {
    return this.environments.finalizeEnvironmentDelete(input);
  }
  recordEnvironmentPlacementRejection(input: EnvironmentPlacementRejectionInput): void {
    return this.environments.recordEnvironmentPlacementRejection(input);
  }
  listEnvironmentPlacementRejections(envId: string, limit = 100): EnvironmentPlacementRejectionRecord[] {
    return this.environments.listEnvironmentPlacementRejections(envId, limit);
  }
  listEnvironmentHistory(
    envId: string,
    limit: number,
  ): { operations: EnvironmentOperation[]; executions: EnvironmentExecution[] } {
    return this.environments.listEnvironmentHistory(envId, limit);
  }
  claimCheckpointSave(input: CheckpointSaveClaimInput): CheckpointSaveClaimResult {
    return this.environments.claimCheckpointSave(input);
  }
  publishCheckpoint(input: CheckpointSavePublishInput): CheckpointSavePublishResult {
    return this.environments.publishCheckpoint(input);
  }
  failCheckpointSave(input: CheckpointSaveFailInput): EnvironmentOperation {
    return this.environments.failCheckpointSave(input);
  }
  getCheckpoint(checkpointId: string): CheckpointDescriptor | undefined {
    return this.environments.getCheckpoint(checkpointId);
  }
  claimEnvironmentRelease(input: EnvironmentReleaseClaimInput): EnvironmentReleaseClaimResult {
    return this.environments.claimEnvironmentRelease(input);
  }
  publishEnvironmentReleaseCheckpoint(input: EnvironmentReleasePublishInput): EnvironmentReleasePublishResult {
    return this.environments.publishEnvironmentReleaseCheckpoint(input);
  }
  recordEnvironmentReleaseEffect(input: EnvironmentReleaseEffectInput): EnvironmentOperation {
    return this.environments.recordEnvironmentReleaseEffect(input);
  }
  commitEnvironmentRelease(input: EnvironmentReleaseCommitInput): Environment {
    return this.environments.commitEnvironmentRelease(input);
  }
  restoreEnvironmentReleaseReady(input: EnvironmentReleaseRestoreInput): EnvironmentOperation {
    return this.environments.restoreEnvironmentReleaseReady(input);
  }
  claimEnvironmentResume(input: EnvironmentResumeClaimInput): EnvironmentResumeClaimResult {
    return this.environments.claimEnvironmentResume(input);
  }
  commitEnvironmentResumeReady(input: EnvironmentResumeReadyCommitInput): Environment {
    return this.environments.commitEnvironmentResumeReady(input);
  }
  failEnvironmentResume(input: EnvironmentResumeFailInput): EnvironmentOperation {
    return this.environments.failEnvironmentResume(input);
  }
  listNonTerminalEnvironmentOperations(tenant?: string): EnvironmentOperation[] {
    return this.environments.listNonTerminalEnvironmentOperations(tenant);
  }
  claimReuseCatalogPublication(input: ClaimReuseCatalogPublicationInput): ClaimReuseCatalogPublicationResult {
    return this.reuseCatalog.claimReuseCatalogPublication(input);
  }
  getReuseCatalogRecord(fingerprint: string): ReuseCatalogRecord | undefined {
    return this.reuseCatalog.getReuseCatalogRecord(fingerprint);
  }
  transitionReuseCatalog(input: ReuseCatalogTransitionInput): ReuseCatalogRecord {
    return this.reuseCatalog.transitionReuseCatalog(input);
  }
  listUnfinishedReuseCatalog(): ReuseCatalogRecord[] {
    return this.reuseCatalog.listUnfinishedReuseCatalog();
  }
  listReuseCatalogPublications(fingerprint: string): ReuseCatalogPublicationRecord[] {
    return this.reuseCatalog.listReuseCatalogPublications(fingerprint);
  }

  // -- M03 resource-operation journal (#657) -----------------------------------

  claimResourceOperation(input: ClaimResourceOperationInput): ClaimResourceOperationResult {
    return this.resourceOperations.claimResourceOperation(input);
  }
  getResourceOperation(opId: string): ResourceOperationRecord | undefined {
    return this.resourceOperations.getResourceOperation(opId);
  }
  getResourceOperationByRequestKey(tenant: string, requestKey: string): ResourceOperationRecord | undefined {
    return this.resourceOperations.getResourceOperationByRequestKey(tenant, requestKey);
  }
  transitionResourceOperation(input: ResourceOperationTransitionInput): ResourceOperationRecord {
    return this.resourceOperations.transitionResourceOperation(input);
  }
  updateResourceOperationOutput(input: ResourceOperationOutputUpdateInput): ResourceOperationRecord {
    return this.resourceOperations.updateResourceOperationOutput(input);
  }
  listResourceOperations(query: ResourceOperationListQuery = {}): ResourceOperationRecord[] {
    return this.resourceOperations.listResourceOperations(query);
  }
  listRecoverableResourceOperations(kind?: ResourceOperationKind): ResourceOperationRecord[] {
    return this.resourceOperations.listRecoverableResourceOperations(kind);
  }
  publishImageReadyOperation(input: ImageReadyPublicationInput): ImageReadyPublicationResult {
    return this.resourceOperations.publishImageReadyOperation(input);
  }
  publishAgentTaskSuccess(input: AgentTaskSuccessPublicationInput): ResourceOperationRecord {
    return this.resourceOperations.publishAgentTaskSuccess(input);
  }
}

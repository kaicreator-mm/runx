/**
 * WorkerOperations (M04) — operator MCP worker lifecycle over the canonical
 * CP LeaseManager. This service creates no Worker table or parallel state
 * machine: Lease rows, deterministic acquire tokens, TTL/deadman and the
 * existing Sweeper remain the only resource lifecycle authority.
 */
import {
  ComputeRequirementSchema,
  EcfError,
  WorkerLaunchPlanSchema,
  nodeImageFor,
  bindWorkerSshToLaunchPlan,
  offerSatisfies,
  rankOffers,
  signAgentToken,
  stableStringify,
  validateWorkerSshPublicKey,
} from "@ecf/contracts";
import type {
  ComputeOffer,
  ComputeRequirement,
  LeaseState,
  OfferEngine,
  WorkerLaunchPlan,
  WorkerSshAuthorizedKey,
} from "@ecf/contracts";
import { defaultClock, NodeImageRegistry } from "./config.ts";
import type { Clock, ControlPlaneConfig } from "./config.ts";
import { buildLaunchSpec } from "./launch.ts";
import type { LeaseManager } from "./leases.ts";
import type { LeaseRecord, Store } from "./store/sqlite.ts";
import type { AgentBootPublisher } from "./agent-boot.ts";

const WORKER_PURPOSE = "worker";
const DEFAULT_LIST_LIMIT = 50;
/**
 * #830 readiness heartbeat fence: handlers heartbeat every 30s; an ACK whose
 * heartbeat is older than this can no longer prove a live handler, so its
 * `ready=true` is downgraded (stale != ready — a dead handler is NOT_READY).
 */
const MAX_ACK_STALENESS_SECONDS = 300;
const MAX_LIST_LIMIT = 100;
const MAX_WORKER_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface WorkerOperationsDeps {
  store: Store;
  leases: LeaseManager;
  offerEngine: OfferEngine;
  config: ControlPlaneConfig;
  nodeImages: NodeImageRegistry;
  clock?: Clock;
  /** #830: project the staged handler's ACK artifact as worker readiness. */
  agentBoot?: AgentBootPublisher;
}

export interface CreateWorkerInput {
  tenant: string;
  requestKey: string;
  maxSeconds: number;
  interruptible?: boolean;
  /**
   * The request key of an already-SUCCEEDED MCP image build. The CP resolves
   * and validates it against its own tenant-scoped journal; arbitrary image
   * ids, raw provider names and region overrides remain forbidden.
   */
  imageBuildRequestKey?: string;
  /**
   * M05: optional per-worker OpenSSH ssh-ed25519 PUBLIC key for the worker
   * management account. Structurally validated; private-key material and
   * every other malformed form fail closed. The validated key is bound into
   * the immutable persisted WorkerLaunchPlan before provider acquire: the
   * same request key + same key replays, a changed key conflicts.
   */
  sshPublicKey?: string;
}

/**
 * #830: handler-consumed readiness projected from the Cell NFS ACK artifact.
 * `ok=false` carries the traceable reason (missing/invalid/stale ACK).
 */
export interface AgentBootReadinessProjection {
  ok: boolean;
  reason: string;
  ready: boolean | null;
  kind: string | null;
  handler_started_at: string | null;
  heartbeat_at: string | null;
  heartbeat_age_seconds: number | null;
  capabilities: Record<string, string>;
}

export interface WorkerSnapshot {
  lease_id: string;
  state: LeaseState;
  /**
   * #830 automatic readiness: the handler ACK projection (manifest consumed +
   * handler started + probed capabilities). Null = no ACK yet — a provider
   * Running instance is NOT a ready worker.
   */
  readiness: AgentBootReadinessProjection | null;
  certainty: "KNOWN" | "UNKNOWN";
  epoch: number;
  provider: string;
  resource_class: string;
  resource_id: string | null;
  region: string | null;
  zone: string | null;
  expires_at: string;
  interruptible: boolean;
  offer_id: string | null;
  node_image_revision_id: string | null;
  cell_id: string | null;
  cell_config_revision: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkerListPage {
  items: WorkerSnapshot[];
  next_cursor: string | null;
  has_more: boolean;
}

export interface WorkerCreateResult {
  kind: "created" | "replay";
  worker: WorkerSnapshot;
}

export interface WorkerReleaseResult {
  found: boolean;
  released: boolean;
  already_released: boolean;
  certainty: "KNOWN" | "UNKNOWN";
  state: LeaseState | null;
}

function liveIdempotencyKey(tenant: string, requestKey: string): string {
  return "worker:" + tenant.length + ":" + tenant + ":" + requestKey;
}

function leaseSnapshot(lease: LeaseRecord): Omit<WorkerSnapshot, "readiness"> {
  return {
    lease_id: lease.lease_id,
    state: lease.state,
    certainty: lease.state === "Acquiring" || lease.state === "Releasing" ? "UNKNOWN" : "KNOWN",
    epoch: lease.epoch,
    provider: lease.provider,
    resource_class: lease.resource_class,
    resource_id: lease.resource_id ?? null,
    region: lease.region ?? null,
    zone: lease.zone ?? null,
    expires_at: lease.expires_at,
    interruptible: lease.interruptible,
    offer_id: lease.offer?.offer_id ?? null,
    node_image_revision_id: lease.node_image?.revision_id ?? null,
    cell_id: lease.cell_id ?? null,
    cell_config_revision: lease.cell_config_revision ?? null,
    created_at: lease.created_at,
    updated_at: lease.updated_at,
  };
}

function planContent(plan: WorkerLaunchPlan): Record<string, unknown> {
  return {
    configRevision: plan.configRevision,
    backend: plan.backend,
    cellId: plan.cellId,
    topology: plan.topology,
    imageRef: plan.imageRef,
    resources: plan.resources,
    platform: plan.platform,
    arch: plan.arch,
    systemDiskGib: plan.systemDiskGib,
    labels: plan.labels,
    env: plan.env,
    proxies: plan.proxies ?? [],
    routePlan: plan.routePlan,
    sgPlan: plan.sgPlan,
    requiredCapabilities: plan.requiredCapabilities,
    leaseTtlSeconds: plan.leaseTtlSeconds,
    // M05: the per-worker SSH admission key is part of the immutable content
    // identity — same key replays, changed key conflicts.
    ssh: plan.ssh ?? null,
  };
}

function samePlanContent(a: WorkerLaunchPlan, b: WorkerLaunchPlan): boolean {
  return stableStringify(planContent(a)) === stableStringify(planContent(b));
}

function imageSupportsPlan(image: ReturnType<NodeImageRegistry["revision"]>, plan: WorkerLaunchPlan): boolean {
  if (image == null) return false;
  // Legacy revisions may omit OS/architecture metadata; when a revision does
  // carry provider-read facts, they must agree with the immutable Cell plan.
  if (image.platform != null && image.platform !== plan.platform) return false;
  if (image.arch != null && image.arch !== plan.arch) return false;
  const features = new Set<string>(image.agent_capabilities?.features ?? []);
  return plan.requiredCapabilities.every((capability) => features.has(capability));
}

function safeRequirement(plan: WorkerLaunchPlan, input: Pick<CreateWorkerInput, "maxSeconds" | "interruptible">): ComputeRequirement {
  return ComputeRequirementSchema.parse({
    cpu: plan.resources.cpuCount,
    memory_gib: plan.resources.memoryGib,
    disk_gib: plan.systemDiskGib,
    scratch_gib: 0,
    gpu: 0,
    arch: plan.arch,
    interruptible: input.interruptible ?? true,
    max_seconds: input.maxSeconds,
    isolation: "vm",
    regions: [plan.topology.region],
    provider: plan.backend,
    capabilities: [],
    billing: input.interruptible === false ? ["on_demand"] : ["spot"],
  });
}

function billingStages(input: ComputeRequirement, allowOnDemandFallback: boolean): ComputeRequirement[] {
  if (!input.interruptible) return [{ ...input, billing: ["on_demand"] }];
  const stages: ComputeRequirement[] = [{ ...input, billing: ["spot"] }];
  if (allowOnDemandFallback) stages.push({ ...input, billing: ["on_demand"] });
  return stages;
}

export class WorkerOperations {
  private readonly store: Store;
  private readonly leases: LeaseManager;
  private readonly offerEngine: OfferEngine;
  private readonly config: ControlPlaneConfig;
  private readonly nodeImages: NodeImageRegistry;
  private readonly clock: Clock;
  private readonly agentBoot: AgentBootPublisher | undefined;
  constructor(deps: WorkerOperationsDeps) {
    this.store = deps.store;
    this.leases = deps.leases;
    this.offerEngine = deps.offerEngine;
    this.config = deps.config;
    this.nodeImages = deps.nodeImages;
    this.clock = deps.clock ?? defaultClock;
    this.agentBoot = deps.agentBoot;
  }

  /**
   * #830 automatic readiness: project the staged handler's ACK artifact for
   * the provider id of this lease. Only the CP-configured publisher path can
   * produce ok=true; a Running instance without an ACK stays NOT_READY.
   */
  /** Lease snapshot + #830 readiness projection (one composition point). */
  private snapshot(lease: LeaseRecord): WorkerSnapshot {
    return { ...leaseSnapshot(lease), readiness: this.projectReadiness(lease) };
  }

  private projectReadiness(lease: LeaseRecord): AgentBootReadinessProjection | null {
    if (this.agentBoot == null) return null;
    const instanceId = lease.resource_id;
    if (instanceId == null || instanceId === "") {
      return null;
    }
    const notReady = (reason: string): AgentBootReadinessProjection => ({
      ok: false,
      reason,
      ready: null,
      kind: null,
      handler_started_at: null,
      heartbeat_at: null,
      heartbeat_age_seconds: null,
      capabilities: {},
    });
    const ack = this.agentBoot.readiness(instanceId);
    if (ack == null) {
      return notReady("no handler ACK yet (worker not handler-ready)");
    }
    if ("error" in ack) {
      return notReady(`handler ACK unreadable: ${ack.error}`);
    }
    // Stale-identity fence (#830): an ACK another lease wrote — a reused
    // provider instance id or a leftover guest still heartbeating — is never
    // this lease's readiness evidence.
    if (ack.lease_id != null && ack.lease_id !== lease.lease_id) {
      return notReady(`handler ACK names lease ${ack.lease_id}, not this lease ${lease.lease_id}`);
    }
    const heartbeatStale = ack.heartbeat_age_seconds != null && ack.heartbeat_age_seconds > MAX_ACK_STALENESS_SECONDS;
    if (heartbeatStale) {
      return {
        ok: true,
        reason: `handler heartbeat stale (${ack.heartbeat_age_seconds}s > ${MAX_ACK_STALENESS_SECONDS}s)`,
        ready: false,
        kind: ack.kind,
        handler_started_at: ack.handler_started_at,
        heartbeat_at: ack.heartbeat_at,
        heartbeat_age_seconds: ack.heartbeat_age_seconds,
        capabilities: ack.capabilities,
      };
    }
    return {
      ok: true,
      reason: ack.ready ? "handler ready" : "handler reported not-ready capability",
      ready: ack.ready,
      kind: ack.kind,
      handler_started_at: ack.handler_started_at,
      heartbeat_at: ack.heartbeat_at,
      heartbeat_age_seconds: ack.heartbeat_age_seconds,
      capabilities: ack.capabilities,
    };
  }

  private verifiedMcpImageRef(
    tenant: string, imageRequestKey: string, plan: WorkerLaunchPlan,
  ): { revision_id: string; provider_image_id: string } {
    if (imageRequestKey.length < 1 || imageRequestKey.length > 256) {
      throw new EcfError("validation", "MCP image build request key must have 1..256 characters");
    }
    const built = this.store.getResourceOperationByRequestKey(tenant, imageRequestKey);
    if (built == null || built.kind !== "image_build" || built.status !== "SUCCEEDED" ||
        built.tenant !== tenant) {
      throw new EcfError("validation", "image build must be SUCCEEDED in the same trusted tenant before worker launch");
    }
    const output = built.output;
    if (output == null || typeof output !== "object" || Array.isArray(output) ||
        (output as Record<string, unknown>).kind !== "image_ready_publication" ||
        typeof (output as Record<string, unknown>).revision_id !== "string") {
      throw new EcfError("validation", "image build has no atomic READY publication receipt");
    }
    // R8: both MCP build modes are valid, but a SUCCESS journal for one
    // kind cannot launder an unrelated image revision from the other kind.
    const kind = built.input != null && typeof built.input === "object" && !Array.isArray(built.input)
      ? (built.input as Record<string, unknown>).build_kind : null;
    if (kind !== "instance_capture" && kind !== "qualified_build") {
      throw new EcfError("validation", "image build journal has no supported immutable build kind");
    }
    const prefix = `mcp:${kind}:`;
    const revisionId = (output as { revision_id: string }).revision_id;
    const revision = this.nodeImages.revision(revisionId);
    if (revision == null || revision.provider_metadata_verified !== true ||
        !revision.build_source.startsWith(prefix) || revision.build_source.length <= prefix.length ||
        revision.platform !== plan.platform || revision.arch !== plan.arch ||
        !revision.kernel || !revision.node_agent_version || !revision.container_runtime ||
        !imageSupportsPlan(revision, plan)) {
      throw new EcfError("validation", "MCP built image is not qualified for this trusted Cell launch");
    }
    const imageId = nodeImageFor(revision, plan.backend, plan.topology.region);
    if (!imageId) {
      throw new EcfError("validation", "verified image revision has no provider image in the trusted Cell region");
    }
    return { revision_id: revisionId, provider_image_id: imageId };
  }

  /**
   * Create or replay one worker lease. The request key is tenant-scoped and
   * checked before the first await. A retry of Requested/Acquiring resumes the
   * exact persisted lease and provider token; response loss never mints a new
   * lease. The Cell, provider, region, image and capabilities are composition
   * authority, not MCP arguments.
   */
  async createWorker(input: CreateWorkerInput): Promise<WorkerCreateResult> {
    const tenant = input.tenant.trim();
    const requestKey = input.requestKey.trim();
    if (tenant === "" || requestKey === "" || requestKey.length > 256) {
      throw new EcfError("validation", "worker create requires a trusted tenant and request key");
    }
    if (!Number.isInteger(input.maxSeconds) || input.maxSeconds < 30 || input.maxSeconds > MAX_WORKER_TTL_SECONDS) {
      throw new EcfError("validation", "worker max_seconds must be an integer from 30 to 604800");
    }
    const interruptible = input.interruptible ?? true;
    const idempotencyKey = liveIdempotencyKey(tenant, requestKey);

    // The lookup and Requested write-ahead reservation are synchronous and
    // complete before the first await. Concurrent retries therefore observe
    // the same durable lease even while offer discovery is still in flight.
    const existing = this.store.findLiveLeaseByIdempotencyKey(idempotencyKey, WORKER_PURPOSE)
      ?? this.findReleasingWorkerLease(tenant, idempotencyKey);
    if (existing !== undefined) {
      if (existing.tenant !== tenant || existing.purpose !== WORKER_PURPOSE) {
        throw new EcfError("not_found", "worker not found");
      }
      if (existing.ttl_seconds !== input.maxSeconds || existing.interruptible !== interruptible) {
        throw new EcfError("conflict", "worker request key was already used with different immutable inputs");
      }
      // M05: the persisted SSH admission key is an immutable input of the
      // idempotent request. Replay requires the EXACT same key — an omitted
      // key against a keyed lease, a keyed call against an unkeyed lease and
      // any different key all conflict (never silently rebind admission).
      const existingPlan = existing.worker_launch_plan == null
        ? null
        : WorkerLaunchPlanSchema.parse(existing.worker_launch_plan);
      const existingKey = existingPlan?.ssh?.authorized_key ?? null;
      const requestedKey = input.sshPublicKey == null ? null : this.validatedSshKey(input.sshPublicKey).authorized_key;
      if (existingKey !== requestedKey) {
        throw new EcfError("conflict", "worker request key was already used with a different SSH public key");
      }
      if (input.imageBuildRequestKey != null) {
        if (existingPlan == null) throw new EcfError("conflict", "replayed worker has no pinned trusted Cell");
        const requested = this.verifiedMcpImageRef(tenant, input.imageBuildRequestKey, existingPlan);
        if (requested.revision_id !== existing.node_image?.revision_id ||
            requested.provider_image_id !== existing.node_image?.provider_image_id) {
          throw new EcfError("conflict", "worker request key is already pinned to another image");
        }
      }
      const resumed = await this.resumeExisting(existing);
      return { kind: "replay", worker: this.snapshot(resumed) };
    }

    // M05: validate the key BEFORE any durable write so a malformed input
    // never mints a write-ahead lease.
    const sshAdmission = input.sshPublicKey == null ? null : this.validatedSshKey(input.sshPublicKey);
    const preview = this.leases.previewWorkerLaunchPlan();
    if (preview == null) {
      throw new EcfError("validation", "worker create requires a trusted effective Cell WorkerLaunchPlan");
    }
    const trustedPlan = WorkerLaunchPlanSchema.parse(preview);
    if (input.maxSeconds > trustedPlan.leaseTtlSeconds) {
      throw new EcfError("validation", "worker max_seconds exceeds the trusted Cell lease TTL");
    }
    const initialImageRef = input.imageBuildRequestKey == null
      ? this.nodeImages.refFor(trustedPlan.backend, trustedPlan.topology.region)
      : this.verifiedMcpImageRef(tenant, input.imageBuildRequestKey, trustedPlan);
    if (initialImageRef == null) {
      throw new EcfError("validation", "no active NodeImageRevision is published for the trusted Cell backend and region");
    }
    const initialImage = this.nodeImages.revision(initialImageRef.revision_id);
    if (!imageSupportsPlan(initialImage, trustedPlan)) {
      throw new EcfError("validation", "active NodeImageRevision does not satisfy the trusted Cell Agent capabilities");
    }

    // Persist the tenant-scoped idempotency identity, trusted Cell snapshot,
    // TTL and pinned image before asynchronous offer collection/stock checks.
    const lease = this.leases.createWriteAhead({
      provider: trustedPlan.backend,
      resource_class: "elastic",
      isolation: "vm",
      enforcement: "both",
      billing: interruptible ? "spot" : "on_demand",
      interruptible,
      ttl_seconds: input.maxSeconds,
      tenant,
      node_image: initialImageRef,
      idempotency_key: idempotencyKey,
      region: trustedPlan.topology.region,
      zone: trustedPlan.topology.zone ?? null,
      purpose: WORKER_PURPOSE,
      // M05: bind the validated key into the immutable lease snapshot. The
      // LeaseManager recomputes the plan revision over the bound content so
      // the persisted digest always covers the admission key.
      ...(sshAdmission == null ? {} : { ssh: { authorized_key: sshAdmission.authorized_key } }),
    });

    const leasePlan = lease.worker_launch_plan == null
      ? null
      : WorkerLaunchPlanSchema.parse(lease.worker_launch_plan);
    // The persisted snapshot must equal the trusted preview EXACTLY, with the
    // validated admission key bound (same bind operation LeaseManager runs at
    // persist time). Any drift between preview and write-ahead is a conflict.
    const expectedPlan = sshAdmission == null
      ? trustedPlan
      : bindWorkerSshToLaunchPlan(trustedPlan, sshAdmission);
    if (leasePlan == null || !samePlanContent(expectedPlan, leasePlan)) {
      this.leases.recordLaunchMaterialError(lease.lease_id, "effective Cell plan changed between preview and write-ahead");
      throw new EcfError("conflict", "trusted Cell configuration changed during worker admission; retry with a new request key");
    }

    const worker = await this.acquireRequested(lease);
    return { kind: "created", worker: this.snapshot(worker) };
  }

  /**
   * Continue a durable Requested reservation. Offer collection and stock
   * checks are read-only; the selected offer is synchronously bound to the
   * same lease before LeaseManager performs the only provider acquire.
   */
  private async acquireRequested(lease: LeaseRecord): Promise<LeaseRecord> {
    let current = this.leases.get(lease.lease_id);
    if (current.state !== "Requested") return current;
    if (current.offer != null) return this.acquirePersistedRequested(current);

    const plan = current.worker_launch_plan == null
      ? null
      : WorkerLaunchPlanSchema.parse(current.worker_launch_plan);
    if (plan == null) {
      this.leases.recordLaunchMaterialError(current.lease_id, "write-ahead lease has no trusted WorkerLaunchPlan");
      return this.leases.get(current.lease_id);
    }
    const pinnedImageRef = current.node_image;
    const pinnedImage = pinnedImageRef == null
      ? undefined
      : this.nodeImages.revision(pinnedImageRef.revision_id);
    if (pinnedImageRef == null || pinnedImage == null || !imageSupportsPlan(pinnedImage, plan)) {
      this.leases.recordLaunchMaterialError(current.lease_id, "write-ahead NodeImageRevision is missing or lacks trusted Cell capabilities");
      return this.leases.get(current.lease_id);
    }
    // Resolve every candidate against the image revision already persisted in
    // Requested. A later active-image rotation must never change this request.
    const pinnedRegistry = new NodeImageRegistry([pinnedImage], pinnedImage.revision_id);
    const requirement = safeRequirement(plan, {
      maxSeconds: current.ttl_seconds,
      interruptible: current.interruptible,
    });
    const failures: string[] = [];

    for (const stage of billingStages(requirement, this.config.allowOnDemandFallback)) {
      let offers: ComputeOffer[];
      try {
        offers = await this.offerEngine.collectOffers(stage);
      } catch {
        failures.push("offer collection unavailable");
        continue;
      }

      // A concurrent retry may already have selected the durable offer or
      // advanced this lease. Always follow the persisted winner.
      current = this.leases.get(lease.lease_id);
      if (current.state !== "Requested") return current;
      if (current.offer != null) return this.acquirePersistedRequested(current);

      const ranked = rankOffers(offers, stage, this.config.costSettings, offerSatisfies);
      for (const estimate of ranked) {
        const offer = estimate.offer;
        if (offer.resource_class !== "elastic" ||
            offer.billing === "fixed" ||
            offer.provider !== plan.backend ||
            offer.region !== plan.topology.region ||
            (plan.topology.zone != null && offer.zone !== plan.topology.zone) ||
            !offerSatisfies(offer, stage)) continue;

        let inStock = false;
        try {
          inStock = await this.offerEngine.checkStock(offer);
        } catch {
          failures.push("offer stock check unavailable");
          continue;
        }
        if (!inStock) continue;

        const imageRef = pinnedRegistry.refFor(offer.provider, offer.region);
        if (imageRef == null || imageRef.provider_image_id !== pinnedImageRef.provider_image_id) continue;

        current = this.leases.get(lease.lease_id);
        if (current.state !== "Requested") return current;
        if (current.offer != null) return this.acquirePersistedRequested(current);

        try {
          const bound = this.leases.bindWorkerOfferWithImage(lease.lease_id, { offer, nodeImage: pinnedImageRef });
          return await this.acquirePersistedRequested(bound, stage);
        } catch (error) {
          const latest = this.leases.get(lease.lease_id);
          if (latest.state !== "Requested") return latest;
          if (latest.offer != null) return this.acquirePersistedRequested(latest);
          throw error;
        }
      }
    }

    current = this.leases.get(lease.lease_id);
    if (current.state !== "Requested") return current;
    return this.leases.failRequestedBeforeAcquire(
      lease.lease_id,
      "no eligible worker offer was available" + (failures.length ? ": " + failures.join("; ") : ""),
    );
  }

  /** Acquire only the already-persisted offer; concurrent callers converge. */
  private async acquirePersistedRequested(
    lease: LeaseRecord,
    requirement?: ComputeRequirement,
  ): Promise<LeaseRecord> {
    const current = this.leases.get(lease.lease_id);
    if (current.state !== "Requested") return current;
    if (current.offer == null || current.node_image == null) return this.acquireRequested(current);

    const plan = current.worker_launch_plan == null
      ? null
      : WorkerLaunchPlanSchema.parse(current.worker_launch_plan);
    const image = this.nodeImages.revision(current.node_image.revision_id);
    if (plan == null || !imageSupportsPlan(image, plan)) {
      this.leases.recordLaunchMaterialError(current.lease_id, "pinned NodeImageRevision is unavailable or lacks trusted Cell capabilities");
      return this.leases.get(current.lease_id);
    }
    const selectedRequirement = requirement ?? {
      ...safeRequirement(plan, {
        maxSeconds: current.ttl_seconds,
        interruptible: current.interruptible,
      }),
      billing: [current.billing],
    };
    const launchSpec = this.buildLaunchSpecForLease(current, selectedRequirement, image);
    if (launchSpec == null) {
      this.leases.recordLaunchMaterialError(current.lease_id, "pinned launch material is unavailable before provider acquire");
      return this.leases.get(current.lease_id);
    }

    try {
      await this.leases.acquire(current.lease_id, launchSpec);
    } catch (error) {
      const latest = this.leases.get(current.lease_id);
      // A concurrent duplicate may have won Requested→Acquiring. Return its
      // durable state rather than dispatching a second provider effect.
      if (latest.state !== "Requested") return latest;
      throw error;
    }
    return this.leases.get(current.lease_id);
  }

  statusWorker(input: { tenant: string; leaseId: string }): WorkerSnapshot | undefined {
    const tenant = input.tenant.trim();
    if (tenant === "") return undefined;
    const lease = this.store.getLease(input.leaseId);
    if (lease === undefined || lease.tenant !== tenant || lease.purpose !== WORKER_PURPOSE) return undefined;
    return this.snapshot(lease);
  }

  listWorkers(input: { tenant: string; limit?: number; cursor?: string | null }): WorkerListPage {
    const tenant = input.tenant.trim();
    if (tenant === "") throw new EcfError("validation", "worker list requires a trusted tenant");
    const requested = input.limit ?? DEFAULT_LIST_LIMIT;
    if (!Number.isInteger(requested) || requested < 1) {
      throw new EcfError("validation", "worker list limit must be a positive integer");
    }
    const page = this.store.listLeasesPage({
      filter: { tenant, purpose: WORKER_PURPOSE },
      limit: Math.min(requested, MAX_LIST_LIMIT),
      cursor: input.cursor ?? null,
    });
    return {
      items: page.items.map((lease) => this.snapshot(lease)),
      next_cursor: page.next_cursor,
      has_more: page.has_more,
    };
  }

  async releaseWorker(input: { tenant: string; leaseId: string }): Promise<WorkerReleaseResult> {
    const tenant = input.tenant.trim();
    if (tenant === "") {
      return { found: false, released: false, already_released: false, certainty: "KNOWN", state: null };
    }
    const lease = this.store.getLease(input.leaseId);
    if (lease === undefined || lease.tenant !== tenant || lease.purpose !== WORKER_PURPOSE) {
      return { found: false, released: false, already_released: false, certainty: "KNOWN", state: null };
    }
    if (lease.state === "Released") {
      return { found: true, released: true, already_released: true, certainty: "KNOWN", state: "Released" };
    }
    if (lease.state === "Acquiring") {
      // F-C07: never release a resource whose acquire response may have been lost.
      return { found: true, released: false, already_released: false, certainty: "UNKNOWN", state: "Acquiring" };
    }
    const result = await this.leases.release(lease.lease_id);
    const current = this.store.getLease(lease.lease_id);
    const released = current?.state === "Released" || result.status === "released" || result.status === "not_found";
    return {
      found: true,
      released,
      already_released: false,
      certainty: current?.state === "Releasing" ? "UNKNOWN" : "KNOWN",
      state: current?.state ?? null,
    };
  }

  /**
   * The Store's canonical live lookup intentionally covers Requested through
   * Active. Releasing is still an in-flight resource outcome, however, and a
   * same-key create must not race it by minting another worker. Search only
   * the tenant's Releasing rows through the existing bounded keyset API.
   */
  private findReleasingWorkerLease(tenant: string, idempotencyKey: string): LeaseRecord | undefined {
    let cursor: string | null = null;
    do {
      const page = this.store.listLeasesPage({
        filter: { tenant, purpose: WORKER_PURPOSE, states: ["Releasing"] },
        limit: MAX_LIST_LIMIT,
        cursor,
      });
      const match = page.items.find((lease) => lease.idempotency_key === idempotencyKey);
      if (match) return match;
      cursor = page.next_cursor;
      if (!page.has_more) break;
    } while (cursor != null);
    return undefined;
  }

  private async resumeExisting(lease: LeaseRecord): Promise<LeaseRecord> {
    const current = this.leases.get(lease.lease_id);
    if (current.state === "Requested") {
      return current.offer == null
        ? this.acquireRequested(current)
        : this.acquirePersistedRequested(current);
    }
    if (current.state !== "Acquiring") return current;

    const launchSpec = this.buildLaunchSpecForLease(current);
    if (launchSpec == null) {
      this.leases.recordLaunchMaterialError(
        current.lease_id,
        "pinned launch material is unavailable; provider outcome remains indeterminate",
      );
      return this.leases.get(current.lease_id);
    }
    await this.leases.resumeAcquire(current.lease_id, launchSpec);
    return this.leases.get(current.lease_id);
  }

  private buildLaunchSpecForLease(
    lease: LeaseRecord,
    requirement?: ComputeRequirement,
    knownImage?: ReturnType<NodeImageRegistry["revision"]>,
  ) {
    const plan = lease.worker_launch_plan == null
      ? null
      : WorkerLaunchPlanSchema.parse(lease.worker_launch_plan);
    const offer = lease.offer;
    const nodeImage = lease.node_image;
    if (plan == null || offer == null || nodeImage == null || lease.region == null) return null;
    const revision = knownImage ?? this.nodeImages.revision(nodeImage.revision_id);
    if (revision == null) return null;
    const pinnedRegistry = new NodeImageRegistry([revision], revision.revision_id);
    const pinnedRef = pinnedRegistry.refFor(lease.provider, lease.region);
    if (pinnedRef == null || pinnedRef.provider_image_id !== nodeImage.provider_image_id) return null;
    if (!imageSupportsPlan(revision, plan)) return null;
    const req = requirement ?? {
      ...safeRequirement(plan, {
        maxSeconds: lease.ttl_seconds,
        interruptible: lease.interruptible,
      }),
      billing: [lease.billing],
    };
    return buildLaunchSpec(
      {
        config: this.config,
        nodeImages: pinnedRegistry,
        clock: this.clock,
        agentTokenSigner: (leaseId, epoch) =>
          signAgentToken({ agent_id: leaseId, lease_id: leaseId, epoch }, this.config.agentSecret),
      },
      {
        leaseId: lease.lease_id,
        epoch: lease.epoch,
        offer,
        req,
        egressClass: plan.topology.egressClass,
        tenant: lease.tenant,
        purpose: WORKER_PURPOSE,
        workerLaunchPlan: plan,
      },
    );
  }

  /**
   * M05 admission boundary for the caller-supplied worker SSH public key.
   * Whitespace is tolerated at the edges; everything else must be exactly
   * one structural OpenSSH ssh-ed25519 PUBLIC key. Private-key material,
   * options, comments-bearing multi-line blobs and other key types fail
   * closed with a typed validation error — never stripped, never coerced.
   */
  private validatedSshKey(raw: string): WorkerSshAuthorizedKey {
    const parsed = validateWorkerSshPublicKey(raw.trim());
    if (parsed == null) {
      throw new EcfError(
        "validation",
        "worker ssh_public_key must be a single-line OpenSSH ssh-ed25519 public key; " +
          "malformed keys and private-key material fail closed",
      );
    }
    return parsed;
  }
}

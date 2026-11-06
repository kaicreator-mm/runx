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
  offerSatisfies,
  rankOffers,
  signAgentToken,
} from "@ecf/contracts";
import type {
  ComputeOffer,
  ComputeRequirement,
  LeaseState,
  OfferEngine,
  WorkerLaunchPlan,
} from "@ecf/contracts";
import { defaultClock, NodeImageRegistry } from "./config.ts";
import type { Clock, ControlPlaneConfig } from "./config.ts";
import { buildLaunchSpec } from "./launch.ts";
import type { LeaseManager } from "./leases.ts";
import type { LeaseRecord, Store } from "./store/sqlite.ts";

const WORKER_PURPOSE = "worker";
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_WORKER_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface WorkerOperationsDeps {
  store: Store;
  leases: LeaseManager;
  offerEngine: OfferEngine;
  config: ControlPlaneConfig;
  nodeImages: NodeImageRegistry;
  clock?: Clock;
}

export interface CreateWorkerInput {
  tenant: string;
  requestKey: string;
  maxSeconds: number;
  interruptible?: boolean;
}

export interface WorkerSnapshot {
  lease_id: string;
  state: LeaseState;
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
  return "worker:" + tenant + ":" + requestKey;
}

function snapshot(lease: LeaseRecord): WorkerSnapshot {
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
    labels: plan.labels,
    env: plan.env,
    proxies: plan.proxies ?? [],
    routePlan: plan.routePlan,
    sgPlan: plan.sgPlan,
    requiredCapabilities: plan.requiredCapabilities,
    leaseTtlSeconds: plan.leaseTtlSeconds,
  };
}

function samePlanContent(a: WorkerLaunchPlan, b: WorkerLaunchPlan): boolean {
  return JSON.stringify(planContent(a)) === JSON.stringify(planContent(b));
}

function imageSupportsPlan(image: ReturnType<NodeImageRegistry["revision"]>, plan: WorkerLaunchPlan): boolean {
  if (image == null) return false;
  const features = new Set<string>(image.agent_capabilities?.features ?? []);
  return plan.requiredCapabilities.every((capability) => features.has(capability));
}

function safeRequirement(plan: WorkerLaunchPlan, input: Pick<CreateWorkerInput, "maxSeconds" | "interruptible">): ComputeRequirement {
  return ComputeRequirementSchema.parse({
    cpu: plan.resources.cpuCount,
    memory_gib: plan.resources.memoryGib,
    disk_gib: 0,
    scratch_gib: 0,
    gpu: 0,
    arch: "x86_64",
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
  // Request coalescing only: durable lease rows remain the sole resource state.
  private readonly inFlightCreates = new Map<string, {
    maxSeconds: number;
    interruptible: boolean;
    promise: Promise<WorkerCreateResult>;
  }>();

  constructor(deps: WorkerOperationsDeps) {
    this.store = deps.store;
    this.leases = deps.leases;
    this.offerEngine = deps.offerEngine;
    this.config = deps.config;
    this.nodeImages = deps.nodeImages;
    this.clock = deps.clock ?? defaultClock;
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
    const key = liveIdempotencyKey(tenant, requestKey);
    const inFlight = this.inFlightCreates.get(key);
    if (inFlight !== undefined) {
      if (inFlight.maxSeconds !== input.maxSeconds || inFlight.interruptible !== interruptible) {
        throw new EcfError("conflict", "worker request key was already used with different immutable inputs");
      }
      const replay = await inFlight.promise;
      return { kind: "replay", worker: replay.worker };
    }
    const normalized: CreateWorkerInput = { tenant, requestKey, maxSeconds: input.maxSeconds, interruptible };
    const promise = this.createWorkerOnce(normalized);
    this.inFlightCreates.set(key, { maxSeconds: input.maxSeconds, interruptible, promise });
    try {
      return await promise;
    } finally {
      if (this.inFlightCreates.get(key)?.promise === promise) this.inFlightCreates.delete(key);
    }
  }

  private async createWorkerOnce(input: CreateWorkerInput): Promise<WorkerCreateResult> {
    const tenant = input.tenant.trim();
    const requestKey = input.requestKey.trim();
    const interruptible = input.interruptible ?? true;
    const idempotencyKey = liveIdempotencyKey(tenant, requestKey);

    // Synchronous durable lookup + write-ahead insert happen before any await.
    const existing = this.store.findLiveLeaseByIdempotencyKey(idempotencyKey, WORKER_PURPOSE);
    if (existing !== undefined) {
      if (existing.tenant !== tenant || existing.purpose !== WORKER_PURPOSE) {
        throw new EcfError("not_found", "worker not found");
      }
      if (existing.ttl_seconds !== input.maxSeconds || existing.interruptible !== interruptible) {
        throw new EcfError("conflict", "worker request key was already used with different immutable inputs");
      }
      const resumed = await this.resumeExisting(existing, input);
      return { kind: "replay", worker: snapshot(resumed) };
    }

    const preview = this.leases.previewWorkerLaunchPlan();
    if (preview == null) {
      throw new EcfError("validation", "worker create requires a trusted effective Cell WorkerLaunchPlan");
    }
    const trustedPlan = WorkerLaunchPlanSchema.parse(preview);
    const initialImageRef = this.nodeImages.refFor(trustedPlan.backend, trustedPlan.topology.region);
    if (initialImageRef == null) {
      throw new EcfError("validation", "no active NodeImageRevision is published for the trusted Cell backend and region");
    }
    const initialImage = this.nodeImages.revision(initialImageRef.revision_id);
    if (!imageSupportsPlan(initialImage, trustedPlan)) {
      throw new EcfError("validation", "active NodeImageRevision does not satisfy the trusted Cell Agent capabilities");
    }

    // Persist the idempotency claim before the first async offer/stock read.
    // A restart can resume this Requested row without minting another lease.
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
    });
    const leasePlan = lease.worker_launch_plan == null
      ? null
      : WorkerLaunchPlanSchema.parse(lease.worker_launch_plan);
    if (leasePlan == null || !samePlanContent(trustedPlan, leasePlan)) {
      this.leases.recordLaunchMaterialError(lease.lease_id, "effective Cell plan changed between preview and write-ahead");
      const cleanup = await this.leases.release(lease.lease_id);
      if (cleanup.status !== "released" && cleanup.status !== "not_found") {
        throw new EcfError("internal", "worker launch-plan mismatch could not be cleaned up");
      }
      throw new EcfError("conflict", "trusted Cell configuration changed during worker admission; retry with a new request key");
    }

    const acquired = await this.resumeRequestedWithoutOffer(lease, {
      maxSeconds: input.maxSeconds,
      interruptible,
    });
    return { kind: "created", worker: snapshot(acquired) };
  }

  private async resumeRequestedWithoutOffer(
    lease: LeaseRecord,
    input: Pick<CreateWorkerInput, "maxSeconds" | "interruptible">,
  ): Promise<LeaseRecord> {
    const plan = lease.worker_launch_plan == null
      ? null
      : WorkerLaunchPlanSchema.parse(lease.worker_launch_plan);
    const nodeImage = lease.node_image == null
      ? undefined
      : this.nodeImages.revision(lease.node_image.revision_id);
    if (plan == null || nodeImage == null || !imageSupportsPlan(nodeImage, plan)) {
      this.leases.recordLaunchMaterialError(lease.lease_id, "trusted Cell plan or pinned NodeImageRevision is unavailable");
      const cleanup = await this.leases.release(lease.lease_id);
      if (cleanup.status !== "released" && cleanup.status !== "not_found") {
        throw new EcfError("internal", "invalid worker launch material could not be cleaned up");
      }
      throw new EcfError("validation", "trusted Cell or pinned NodeImageRevision is unavailable");
    }

    const requirement = safeRequirement(plan, input);
    const failures: string[] = [];
    for (const stage of billingStages(requirement, this.config.allowOnDemandFallback)) {
      let offers: ComputeOffer[];
      try {
        offers = await this.offerEngine.collectOffers(stage);
      } catch {
        failures.push("offer collection unavailable");
        continue;
      }
      const ranked = rankOffers(offers, stage, this.config.costSettings, offerSatisfies);
      for (const estimate of ranked) {
        const offer = estimate.offer;
        if (offer.provider !== lease.provider || offer.region !== lease.region) continue;
        if (plan.topology.zone != null && plan.topology.zone !== offer.zone) continue;
        if (!offerSatisfies(offer, stage)) continue;
        let inStock = false;
        try {
          inStock = await this.offerEngine.checkStock(offer);
        } catch {
          failures.push("offer stock check unavailable");
          continue;
        }
        if (!inStock) continue;

        const bound = this.leases.bindWorkerOffer(lease.lease_id, offer);
        const launchSpec = this.buildLaunchSpecForLease(bound, stage, nodeImage);
        if (launchSpec == null) {
          this.leases.recordLaunchMaterialError(lease.lease_id, "pinned launch material could not be reconstructed");
          const cleanup = await this.leases.release(lease.lease_id);
          if (cleanup.status !== "released" && cleanup.status !== "not_found") {
            throw new EcfError("internal", "worker launch material could not be cleaned up");
          }
          throw new EcfError("validation", "pinned worker launch material is unavailable");
        }
        const acquired = await this.leases.acquire(lease.lease_id, launchSpec);
        const current = this.leases.get(lease.lease_id);
        if (acquired.status === "acquired" || acquired.status === "already_exists" || acquired.status === "retry_later") {
          return current;
        }

        const cleanup = await this.leases.release(lease.lease_id);
        if (cleanup.status !== "released" && cleanup.status !== "not_found") {
          throw new EcfError("internal", "definitively failed worker acquire could not be cleaned up");
        }
        throw new EcfError("provider_error", "provider definitively rejected the worker lease; retry the same request key after cleanup");
      }
    }

    this.leases.recordLaunchMaterialError(
      lease.lease_id,
      failures.length > 0 ? failures.join("; ") : "no eligible offer with available stock",
    );
    const cleanup = await this.leases.release(lease.lease_id);
    if (cleanup.status !== "released" && cleanup.status !== "not_found") {
      throw new EcfError("internal", "worker request with no eligible offer could not be cleaned up");
    }
    throw new EcfError("no_capacity", "no eligible worker offer was available");
  }

  statusWorker(input: { tenant: string; leaseId: string }): WorkerSnapshot | undefined {
    const lease = this.store.getLease(input.leaseId);
    if (lease === undefined || lease.tenant !== input.tenant || lease.purpose !== WORKER_PURPOSE) return undefined;
    return snapshot(lease);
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
      items: page.items.map(snapshot),
      next_cursor: page.next_cursor,
      has_more: page.has_more,
    };
  }

  async releaseWorker(input: { tenant: string; leaseId: string }): Promise<WorkerReleaseResult> {
    const lease = this.store.getLease(input.leaseId);
    if (lease === undefined || lease.tenant !== input.tenant || lease.purpose !== WORKER_PURPOSE) {
      return { found: false, released: false, already_released: false, certainty: "KNOWN", state: null };
    }
    if (lease.state === "Released") {
      return { found: true, released: true, already_released: true, certainty: "KNOWN", state: "Released" };
    }
    if (lease.state === "Acquiring" && lease.resource_class !== "fixed_pool") {
      // F-C07: never release a resource whose acquire response may have been lost.
      return { found: true, released: false, already_released: false, certainty: "UNKNOWN", state: "Acquiring" };
    }
    const result = await this.leases.release(lease.lease_id);
    const current = this.store.getLease(lease.lease_id);
    const released = result.status === "released" || result.status === "not_found";
    return {
      found: true,
      released,
      already_released: result.status === "not_found",
      certainty: current?.state === "Releasing" ? "UNKNOWN" : "KNOWN",
      state: current?.state ?? null,
    };
  }

  private async resumeExisting(lease: LeaseRecord): Promise<LeaseRecord> {
    if (lease.state !== "Requested" && lease.state !== "Acquiring") return lease;
    const launchSpec = this.buildLaunchSpecForLease(lease);
    if (launchSpec == null) {
      if (lease.state === "Acquiring") {
        this.leases.recordLaunchMaterialError(lease.lease_id, "pinned launch material is unavailable; provider outcome remains indeterminate");
      }
      return this.leases.get(lease.lease_id);
    }
    const result = lease.state === "Requested"
      ? await this.leases.acquire(lease.lease_id, launchSpec)
      : await this.leases.resumeAcquire(lease.lease_id, launchSpec);
    if (result.status === "failed") {
      const cleanup = await this.leases.release(lease.lease_id);
      if (cleanup.status !== "released" && cleanup.status !== "not_found") {
        throw new EcfError("internal", "definitively failed worker acquire could not be cleaned up");
      }
    }
    return this.leases.get(lease.lease_id);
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
    const req = requirement ?? safeRequirement(plan, {
      maxSeconds: lease.ttl_seconds,
      interruptible: lease.interruptible,
    });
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
}

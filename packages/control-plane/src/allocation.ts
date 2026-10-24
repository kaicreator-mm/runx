/**
 * ALLOC001 shared allocation adaptation.
 *
 * One concern delegates to the existing PoolManager/LeaseManager authorities.
 * Placement scanning/ranking is shared with Scheduler so Environment never
 * creates a second placement authority or trusts caller-supplied offer order.
 */
import {
  EcfError,
  isolationSatisfies,
  nodeFreeCpu,
  nodeFreeMemoryGib,
  nodeHasCapacity,
  offerSatisfies,
  rankOffers,
  releaseSucceeded,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  AcquireResult,
  AllocationConsumer,
  ComputeOffer,
  ComputeRequirement,
  CostEstimate,
  EnvironmentAllocationPort,
  FixedPoolNode,
  LaunchSpec,
  OfferEngine,
  PlacementStage,
  Rejection,
  ReleaseResult,
  Timestamp,
} from "@ecf/contracts";
import { defaultClock } from "./config.ts";
import type { Clock, ControlPlaneConfig } from "./config.ts";
import type { CreateLeaseInput, LeaseManager } from "./leases.ts";
import { PoolManager, nodeIdFromPoolOffer } from "./pool.ts";
import type { AllocationRecord, LeaseRecord, Store } from "./store/sqlite.ts";

type PlacementConfig = Pick<ControlPlaneConfig, "homeRegion" | "allowOnDemandFallback" | "costSettings">;
type EnvironmentPortConsumer = Parameters<EnvironmentAllocationPort["allocate"]>[0];

/**
 * Acquisition precedes attachment of AllocationRef, so the pre-allocation
 * identity is the exact ENV001 port consumer minus its post-allocation ref.
 */
export type EnvironmentAllocationIdentity = Pick<
  EnvironmentPortConsumer,
  "consumer_kind" | "env_id" | "owner_id" | "generation"
>;

/** Public discriminant authority is the merged ENV001 AllocationConsumer. */
export type SharedAllocationConsumer = AllocationConsumer;

export interface AllocationManagerDeps {
  store: Store;
  leases: LeaseManager;
  pool: PoolManager;
  offerEngine?: OfferEngine;
  config?: PlacementConfig;
  clock?: Clock;
}

export interface EnvironmentElasticMaterial {
  launchSpecFor: (lease: LeaseRecord, offer: ComputeOffer) => LaunchSpec;
}

export interface EnvironmentAcquireInput {
  consumer: EnvironmentAllocationIdentity;
  requirement: ComputeRequirement;
  /** Immutable orchestration effect identity supplied by the Environment op. */
  effectKey: string;
  elastic?: EnvironmentElasticMaterial;
}

export interface SharedPlacementEvidence {
  fallback_chain: PlacementStage[];
  rejections: Rejection[];
  candidates_considered: number;
  catalog_fetched_at: Timestamp | null;
  selected:
    | { kind: "fixed_pool"; stage: "fixed_pool_capacity"; node_id: string }
    | { kind: "elastic"; stage: "elastic_spot" | "elastic_on_demand"; offer_id: string }
    | null;
}

export type EnvironmentAcquireResult =
  | { status: "allocated"; allocation: AllocationRecord; placement?: SharedPlacementEvidence }
  | { status: "pending"; allocation: AllocationRecord; reason: string; placement?: SharedPlacementEvidence }
  | { status: "rejected"; outcome: "unsupported" | "unavailable" | "conflict"; reason: string; placement?: SharedPlacementEvidence };

export interface EnvironmentReleaseInput {
  consumer: EnvironmentAllocationIdentity;
  allocationId: string;
  /** Required for a lease-backed allocation; ignored for fixed-pool ownership. */
  epoch?: number;
  /** Immutable release effect identity supplied by the Environment op. */
  effectKey: string;
}

export type EnvironmentReleaseResult =
  | { status: "RELEASED"; allocation: AllocationRecord }
  | { status: "ALREADY_RELEASED"; allocation: AllocationRecord }
  | { status: "REJECTED_NOT_OWNER"; reason: string; allocation?: AllocationRecord }
  | { status: "AMBIGUOUS"; reason: string; allocation: AllocationRecord };

export interface FixedPlacementScan {
  candidates: Array<{ node: FixedPoolNode; offer: ComputeOffer }>;
  rejections: Rejection[];
  candidatesConsidered: number;
  catalogFetchedAt: Timestamp | null;
}

export interface ElasticPlacementScan {
  estimates: CostEstimate[];
  rejections: Rejection[];
  candidatesConsidered: number;
  catalogFetchedAt: Timestamp | null;
}

function allocationInputHash(input: EnvironmentAcquireInput): string {
  return sha256Hex(stableStringify({
    consumer_kind: input.consumer.consumer_kind,
    env_id: input.consumer.env_id,
    owner_id: input.consumer.owner_id,
    generation: input.consumer.generation,
    effect_key: input.effectKey,
    requirement: input.requirement,
  }));
}

function allocationId(input: EnvironmentAcquireInput): string {
  return `alloc_${sha256Hex(stableStringify({
    consumer_kind: input.consumer.consumer_kind,
    env_id: input.consumer.env_id,
    generation: input.consumer.generation,
    effect_key: input.effectKey,
  })).slice(0, 32)}`;
}

function leaseEffectKey(record: AllocationRecord): string {
  return `environment:${record.allocation_id}:${record.acquire_effect_key}`;
}

function maxTs(current: Timestamp | null, candidate: Timestamp): Timestamp {
  return current === null || candidate > current ? candidate : current;
}

function classifyPoolRejection(
  offer: ComputeOffer,
  node: FixedPoolNode,
  req: ComputeRequirement,
): { stage: PlacementStage; reason: string } | null {
  if (offer.arch !== req.arch) return { stage: "capability_filter", reason: `arch ${offer.arch} != required ${req.arch}` };
  const missing = req.capabilities.filter((c) => !offer.capabilities.includes(c));
  if (missing.length > 0) return { stage: "capability_filter", reason: `missing capabilities: ${missing.join(", ")}` };
  if (offer.gpu < req.gpu) return { stage: "capability_filter", reason: `gpu ${offer.gpu} < required ${req.gpu}` };
  if (!isolationSatisfies(req.isolation, offer.isolation)) {
    return { stage: "isolation_filter", reason: `isolation ${offer.isolation} does not satisfy ${req.isolation}` };
  }
  if (req.regions.length > 0 && !req.regions.includes(offer.region)) {
    return { stage: "home_region_filter", reason: `region ${offer.region} not in [${req.regions.join(", ")}]` };
  }
  if (!nodeHasCapacity(node, req.cpu, req.memory_gib, req.arch)) {
    return {
      stage: "fixed_pool_capacity",
      reason: `insufficient capacity: free ${nodeFreeCpu(node)}cpu/${nodeFreeMemoryGib(node)}GiB < required ${req.cpu}cpu/${req.memory_gib}GiB`,
    };
  }
  return null;
}

function classifyElasticRejection(
  offer: ComputeOffer,
  req: ComputeRequirement,
  stage: PlacementStage,
): { stage: PlacementStage; reason: string } {
  if (offer.arch !== req.arch) return { stage: "capability_filter", reason: `arch ${offer.arch} != required ${req.arch}` };
  const missing = req.capabilities.filter((c) => !offer.capabilities.includes(c));
  if (missing.length > 0) return { stage: "capability_filter", reason: `missing capabilities: ${missing.join(", ")}` };
  if (offer.gpu < req.gpu) return { stage: "capability_filter", reason: `gpu ${offer.gpu} < required ${req.gpu}` };
  if (!isolationSatisfies(req.isolation, offer.isolation)) {
    return { stage: "isolation_filter", reason: `isolation ${offer.isolation} does not satisfy ${req.isolation}` };
  }
  if (req.provider && offer.provider !== req.provider) {
    return { stage: "capability_filter", reason: `provider ${offer.provider} != pinned ${req.provider}` };
  }
  if (req.regions.length > 0 && !req.regions.includes(offer.region)) {
    return { stage: "home_region_filter", reason: `region ${offer.region} not in [${req.regions.join(", ")}]` };
  }
  if (offer.billing === "spot" && !req.interruptible) {
    return { stage, reason: "job not interruptible; spot ineligible (§8.4)" };
  }
  if (!req.billing.includes(offer.billing)) {
    return { stage, reason: `billing ${offer.billing} not allowed by requirement` };
  }
  if (
    req.max_interruption_rate != null &&
    offer.billing === "spot" &&
    offer.interruption_rate != null &&
    offer.interruption_rate > req.max_interruption_rate
  ) {
    return { stage, reason: `interruption rate ${offer.interruption_rate} > max ${req.max_interruption_rate}` };
  }
  if (offer.vcpu < req.cpu || offer.memory_gib < req.memory_gib) {
    return { stage, reason: `too small: ${offer.vcpu}cpu/${offer.memory_gib}GiB < required ${req.cpu}cpu/${req.memory_gib}GiB` };
  }
  return { stage, reason: "does not satisfy requirement" };
}

export class AllocationManager {
  private readonly store: Store;
  private readonly leases: LeaseManager;
  private readonly pool: PoolManager;
  private readonly offerEngine: OfferEngine | undefined;
  private readonly config: PlacementConfig | undefined;
  private readonly clock: Clock;

  constructor(deps: AllocationManagerDeps) {
    this.store = deps.store;
    this.leases = deps.leases;
    this.pool = deps.pool;
    this.offerEngine = deps.offerEngine;
    this.config = deps.config;
    this.clock = deps.clock ?? defaultClock;
  }

  /** Same home-region normalization used by the legacy Job scheduler. */
  normalizeRequirement(requirement: ComputeRequirement): ComputeRequirement {
    if (requirement.regions.length > 0 || !this.config) return requirement;
    return { ...requirement, regions: [this.config.homeRegion] };
  }

  /**
   * Sole fixed-pool placement scan for both Job and Environment. It preserves
   * the legacy rejection strings, evidence counts and least-utilized ranking.
   */
  scanFixedPool(requirement: ComputeRequirement, at?: Timestamp): FixedPlacementScan {
    const now = at ?? this.clock();
    const candidates: Array<{ node: FixedPoolNode; offer: ComputeOffer }> = [];
    const rejections: Rejection[] = [];
    let candidatesConsidered = 0;
    let catalogFetchedAt: Timestamp | null = null;

    for (const offer of this.pool.offers(now)) {
      catalogFetchedAt = maxTs(catalogFetchedAt, offer.fetched_at);
      candidatesConsidered += 1;
      const nodeId = nodeIdFromPoolOffer(offer.offer_id);
      const node = nodeId ? this.pool.get(nodeId) : undefined;
      if (!node) continue;
      const fail = classifyPoolRejection(offer, node, requirement);
      if (fail) {
        rejections.push({ candidate: offer.offer_id, ...fail });
        continue;
      }
      candidates.push({ node, offer });
    }

    for (const node of this.pool.list()) {
      if (node.status !== "online") continue;
      if (nodeFreeCpu(node) < 1 || nodeFreeMemoryGib(node) <= 0) {
        rejections.push({
          candidate: `pool:${node.node_id}`,
          stage: "fixed_pool_capacity",
          reason: `fully allocated: free ${nodeFreeCpu(node)}cpu/${nodeFreeMemoryGib(node)}GiB < required ${requirement.cpu}cpu/${requirement.memory_gib}GiB`,
        });
      }
    }
    if (candidates.length === 0 && !rejections.some((r) => r.stage === "fixed_pool_capacity")) {
      const online = this.pool.stateSnapshot(now).online_nodes;
      rejections.push({
        candidate: "fixed_pool",
        stage: "fixed_pool_capacity",
        reason: online === 0 ? "no online fixed pool nodes" : "no pool node satisfies the requirement",
      });
    }

    candidates.sort((a, b) => PoolManager.byLeastUtilized(a.node, b.node));
    return { candidates, rejections, candidatesConsidered, catalogFetchedAt };
  }

  /** Sole elastic catalog/ranking scan for both Job and Environment. */
  async scanElastic(requirement: ComputeRequirement, stage: PlacementStage): Promise<ElasticPlacementScan> {
    const rejections: Rejection[] = [];
    if (!this.offerEngine || !this.config) {
      return {
        estimates: [],
        rejections: [{ candidate: stage, stage, reason: "elastic placement authority is unavailable" }],
        candidatesConsidered: 0,
        catalogFetchedAt: null,
      };
    }

    let offers: ComputeOffer[];
    try {
      offers = await this.offerEngine.collectOffers(requirement);
    } catch (err) {
      return {
        estimates: [],
        rejections: [{ candidate: stage, stage, reason: `offer collection failed: ${err instanceof Error ? err.message : String(err)}` }],
        candidatesConsidered: 0,
        catalogFetchedAt: null,
      };
    }

    let catalogFetchedAt: Timestamp | null = null;
    for (const offer of offers) {
      catalogFetchedAt = maxTs(catalogFetchedAt, offer.fetched_at);
      if (!offerSatisfies(offer, requirement)) {
        rejections.push({ candidate: offer.offer_id, ...classifyElasticRejection(offer, requirement, stage) });
      }
    }
    return {
      estimates: rankOffers(offers, requirement, this.config.costSettings, offerSatisfies),
      rejections,
      candidatesConsidered: offers.length,
      catalogFetchedAt,
    };
  }

  checkElasticStock(offer: ComputeOffer): Promise<boolean> {
    if (!this.offerEngine) return Promise.resolve(false);
    return this.offerEngine.checkStock(offer);
  }

  // -------------------------------------------------------------------------
  // Generic Job compatibility adapter. Scheduler keeps Job state/evidence and
  // AgentGateway keeps terminal cleanup; these methods own no parallel Job row.
  // -------------------------------------------------------------------------

  reserveJobFixed(nodeId: string, cpu: number, memoryGib: number): boolean {
    return this.pool.allocate(nodeId, cpu, memoryGib);
  }

  createJobLease(input: CreateLeaseInput): LeaseRecord {
    return this.leases.createWriteAhead(input);
  }

  acquireJobLease(leaseId: string, spec: LaunchSpec): Promise<AcquireResult> {
    return this.leases.acquire(leaseId, spec);
  }

  /** F-C01 recovery rerun: the SAME durable lease/token resumes (AD-2). */
  resumeJobLease(leaseId: string, spec: LaunchSpec): Promise<AcquireResult> {
    return this.leases.resumeAcquire(leaseId, spec);
  }

  // -------------------------------------------------------------------------
  // Environment acquisition.
  // -------------------------------------------------------------------------

  async acquireEnvironment(input: EnvironmentAcquireInput): Promise<EnvironmentAcquireResult> {
    if (input.consumer.consumer_kind !== "environment") {
      return { status: "rejected", outcome: "conflict", reason: "allocation consumer must be environment" };
    }
    if (!input.effectKey) {
      return { status: "rejected", outcome: "conflict", reason: "allocation effect key must be non-empty" };
    }
    if (input.consumer.generation < 1) {
      return { status: "rejected", outcome: "conflict", reason: "environment generation must be >= 1" };
    }

    const requirement = this.normalizeRequirement(input.requirement);
    const normalizedInput = { ...input, requirement };
    const hash = allocationInputHash(normalizedInput);
    const prior = this.store.findAllocationByAcquireEffect(
      "environment",
      input.consumer.env_id,
      input.consumer.generation,
      input.effectKey,
    );
    if (prior) {
      if (prior.input_hash !== hash || prior.owner_id !== input.consumer.owner_id) {
        return {
          status: "rejected",
          outcome: "conflict",
          reason: "allocation effect identity already exists with different immutable input",
        };
      }
      return this.resumeEnvironmentAcquire(prior, normalizedInput);
    }

    const placement: SharedPlacementEvidence = {
      fallback_chain: ["fixed_pool_capacity"],
      rejections: [],
      candidates_considered: 0,
      catalog_fetched_at: null,
      selected: null,
    };
    const fixed = this.scanFixedPool(requirement, this.clock());
    this.mergeScan(placement, fixed);

    let preparedElastic:
      | { stage: "elastic_spot" | "elastic_on_demand"; scan: ElasticPlacementScan }
      | undefined;
    if (fixed.candidates.length === 0) {
      preparedElastic = await this.firstEligibleElasticScan(requirement, placement);
      if (!preparedElastic || preparedElastic.scan.estimates.length === 0) {
        return {
          status: "rejected",
          outcome: "unsupported",
          reason: "no fixed-pool or elastic candidate satisfies the compute requirement",
          placement,
        };
      }
    }

    const at = this.clock();
    const record = this.store.claimAllocationIntent({
      allocation_id: allocationId(normalizedInput),
      consumer_kind: "environment",
      consumer_id: input.consumer.env_id,
      generation: input.consumer.generation,
      owner_id: input.consumer.owner_id,
      acquire_effect_key: input.effectKey,
      input_hash: hash,
      resource_kind: null,
      node_id: null,
      cpu: null,
      memory_gib: null,
      lease_id: null,
      lease_epoch: null,
      state: "intent",
      release_effect_key: null,
      release_outcome: null,
      last_error: null,
      created_at: at,
      updated_at: at,
    });

    if (record.input_hash !== hash || record.owner_id !== input.consumer.owner_id) {
      return {
        status: "rejected",
        outcome: "conflict",
        reason: "a different live allocation already owns this Environment generation",
        placement,
      };
    }
    if (record.state !== "intent" || record.resource_kind !== null) {
      return this.resumeEnvironmentAcquire(record, normalizedInput);
    }

    for (const { node } of fixed.candidates) {
      if (!this.pool.allocate(node.node_id, requirement.cpu, requirement.memory_gib)) {
        placement.rejections.push({
          candidate: `pool:${node.node_id}`,
          stage: "fixed_pool_capacity",
          reason: "allocation race: capacity taken concurrently",
        });
        continue;
      }
      const live = this.store.updateAllocation(record.allocation_id, {
        resource_kind: "fixed_pool",
        node_id: node.node_id,
        cpu: requirement.cpu,
        memory_gib: requirement.memory_gib,
        state: "live",
        last_error: null,
      }, this.clock());
      if (!live) {
        this.pool.release(node.node_id, requirement.cpu, requirement.memory_gib);
        throw new EcfError("internal", `allocation vanished after fixed-pool reservation: ${record.allocation_id}`);
      }
      placement.selected = { kind: "fixed_pool", stage: "fixed_pool_capacity", node_id: node.node_id };
      return { status: "allocated", allocation: live, placement };
    }

    let elastic = preparedElastic ?? await this.firstEligibleElasticScan(requirement, placement);
    while (elastic) {
      if (!input.elastic) {
        this.recordPlacementOutcome(record, "rejected", "elastic launch material is absent", placement);
        return { status: "rejected", outcome: "unsupported", reason: "elastic launch material is absent", placement };
      }
      const result = await this.tryEnvironmentElasticStage(record, normalizedInput, elastic, placement);
      if (result) return result;

      if (elastic.stage !== "elastic_spot" ||
          !this.config?.allowOnDemandFallback ||
          !requirement.billing.includes("on_demand")) {
        break;
      }
      placement.fallback_chain.push("elastic_on_demand");
      const onDemand = await this.scanElastic({ ...requirement, billing: ["on_demand"] }, "elastic_on_demand");
      this.mergeScan(placement, onDemand);
      elastic = onDemand.estimates.length > 0 ? { stage: "elastic_on_demand", scan: onDemand } : undefined;
    }

    this.recordPlacementOutcome(record, "rejected", "all ranked placement candidates were unavailable", placement);
    return {
      status: "rejected",
      outcome: "unavailable",
      reason: "all ranked placement candidates were unavailable",
      placement,
    };
  }

  private async firstEligibleElasticScan(
    requirement: ComputeRequirement,
    placement: SharedPlacementEvidence,
  ): Promise<{ stage: "elastic_spot" | "elastic_on_demand"; scan: ElasticPlacementScan } | undefined> {
    if (requirement.interruptible && requirement.billing.includes("spot")) {
      placement.fallback_chain.push("elastic_spot");
      const scan = await this.scanElastic({ ...requirement, billing: ["spot"] }, "elastic_spot");
      this.mergeScan(placement, scan);
      if (scan.estimates.length > 0) return { stage: "elastic_spot", scan };
    }
    if (this.config?.allowOnDemandFallback && requirement.billing.includes("on_demand")) {
      placement.fallback_chain.push("elastic_on_demand");
      const scan = await this.scanElastic({ ...requirement, billing: ["on_demand"] }, "elastic_on_demand");
      this.mergeScan(placement, scan);
      if (scan.estimates.length > 0) return { stage: "elastic_on_demand", scan };
    }
    return undefined;
  }

  private async tryEnvironmentElasticStage(
    record: AllocationRecord,
    input: EnvironmentAcquireInput,
    elastic: { stage: "elastic_spot" | "elastic_on_demand"; scan: ElasticPlacementScan },
    placement: SharedPlacementEvidence,
  ): Promise<EnvironmentAcquireResult | undefined> {
    for (const estimate of elastic.scan.estimates) {
      const offer = estimate.offer;
      let inStock = false;
      try {
        inStock = await this.checkElasticStock(offer);
      } catch (err) {
        placement.rejections.push({
          candidate: offer.offer_id,
          stage: elastic.stage,
          reason: `stock check failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }
      if (!inStock) {
        placement.rejections.push({
          candidate: offer.offer_id,
          stage: elastic.stage,
          reason: "out of stock at launch check (P6: provider API is final truth)",
        });
        continue;
      }
      placement.selected = { kind: "elastic", stage: elastic.stage, offer_id: offer.offer_id };
      return this.acquireEnvironmentElastic(record, input, offer, placement);
    }
    return undefined;
  }

  private mergeScan(
    placement: SharedPlacementEvidence,
    scan: Pick<FixedPlacementScan, "rejections" | "candidatesConsidered" | "catalogFetchedAt">,
  ): void {
    placement.rejections.push(...scan.rejections);
    placement.candidates_considered += scan.candidatesConsidered;
    if (scan.catalogFetchedAt) placement.catalog_fetched_at = maxTs(placement.catalog_fetched_at, scan.catalogFetchedAt);
  }

  /**
   * Lifecycle-Convergence #8 (#230): durably record a rejected/pending
   * placement outcome on the allocation row itself (last_error), so a
   * stranded intent is diagnosable from the durable ALLOC001 truth alone.
   * Bounded, best-effort before the return — the typed result is unchanged.
   */
  private recordPlacementOutcome(
    record: AllocationRecord,
    status: EnvironmentAcquireResult["status"],
    reason: string,
    placement?: SharedPlacementEvidence,
  ): void {
    const rejections = (placement?.rejections ?? [])
      .slice(0, 8)
      .map((entry) => `${entry.candidate}[${entry.stage}]: ${entry.reason}`)
      .join(" | ");
    const text = `placement ${status}: ${reason}${rejections === "" ? "" : ` (${rejections})`}`.slice(0, 1000);
    try {
      this.store.updateAllocation(record.allocation_id, { last_error: text }, this.clock());
    } catch {
      // Diagnostics only; the typed acquire result is the authority.
    }
  }

  private async resumeEnvironmentAcquire(
    record: AllocationRecord,
    input: EnvironmentAcquireInput,
  ): Promise<EnvironmentAcquireResult> {
    if (record.state === "live") return { status: "allocated", allocation: record };
    if (record.state === "released") {
      return {
        status: "rejected",
        outcome: "conflict",
        reason: "the acquire effect is terminally consumed by a released allocation",
      };
    }
    if (record.state === "releasing" || record.state === "ambiguous") {
      const reason = `allocation is ${record.state}; reconciliation owns progress`;
      this.recordPlacementOutcome(record, "pending", reason);
      return { status: "pending", allocation: record, reason };
    }
    if (record.resource_kind === "fixed_pool") {
      const reason = "fixed-pool intent requires reconciliation; allocation is not replayed";
      this.recordPlacementOutcome(record, "pending", reason);
      return { status: "pending", allocation: record, reason };
    }
    if (record.lease_id) {
      const lease = this.store.getLease(record.lease_id);
      if (!lease) {
        const reason = "allocation references a missing lease; fail-closed reconciliation required";
        this.recordPlacementOutcome(record, "pending", reason);
        return { status: "pending", allocation: record, reason };
      }
      if (lease.epoch !== record.lease_epoch) {
        const reason = "lease epoch drifted from durable allocation fence";
        this.recordPlacementOutcome(record, "pending", reason);
        return { status: "pending", allocation: record, reason };
      }
      if (lease.state === "Bound" || lease.state === "Active") {
        const live = this.store.updateAllocation(record.allocation_id, { state: "live", last_error: null }, this.clock()) ?? record;
        return { status: "allocated", allocation: live };
      }
      if (lease.state === "Requested" || lease.state === "Acquiring") {
        const offer = lease.offer;
        if (!offer || !input.elastic) {
          const reason = "elastic resume lacks the pinned offer/launch material";
          this.recordPlacementOutcome(record, "pending", reason);
          return { status: "pending", allocation: record, reason };
        }
        const launch = input.elastic.launchSpecFor(lease, offer);
        const result = lease.state === "Requested"
          ? await this.leases.acquire(lease.lease_id, launch)
          : await this.leases.resumeAcquire(lease.lease_id, launch);
        return this.finishElasticAcquire(record.allocation_id, result);
      }
      const reason = `lease is ${lease.state}; allocation is not reminted`;
      this.recordPlacementOutcome(record, "pending", reason);
      return { status: "pending", allocation: record, reason };
    }
    const reason = "durable allocation intent has no committed resource identity";
    this.recordPlacementOutcome(record, "pending", reason);
    return { status: "pending", allocation: record, reason };
  }

  private async acquireEnvironmentElastic(
    record: AllocationRecord,
    input: EnvironmentAcquireInput,
    offer: ComputeOffer,
    placement: SharedPlacementEvidence,
  ): Promise<EnvironmentAcquireResult> {
    if (!input.elastic) {
      return { status: "rejected", outcome: "unsupported", reason: "elastic launch material is absent", placement };
    }
    const idempotencyKey = leaseEffectKey(record);
    let lease = this.store.findLiveLeaseByIdempotencyKey(idempotencyKey, "environment");
    if (!lease) {
      // F-C07: environment leases carry the environment's REAL tenant — never
      // a hardcoded default. "default" remains only for direct ALLOC001 port
      // use with no environment identity in the store (compat fallback).
      const environmentTenant = this.store.getEnvironment(record.consumer_id)?.tenant ?? "default";
      lease = this.leases.createWriteAhead({
        provider: offer.provider,
        account: offer.account,
        resource_class: "elastic",
        isolation: "vm",
        enforcement: "both",
        billing: offer.billing,
        interruptible: input.requirement.interruptible,
        ttl_seconds: Math.max(1_800, input.requirement.max_seconds + 900),
        tenant: environmentTenant,
        offer,
        idempotency_key: idempotencyKey,
        region: offer.region,
        zone: offer.zone === "" ? null : offer.zone,
        purpose: "environment",
      });
    }

    const boundIntent = this.store.updateAllocation(record.allocation_id, {
      resource_kind: "lease",
      lease_id: lease.lease_id,
      lease_epoch: lease.epoch,
      last_error: null,
    }, this.clock());
    if (!boundIntent) throw new EcfError("internal", `allocation vanished before provider acquire: ${record.allocation_id}`);

    const launch = input.elastic.launchSpecFor(lease, offer);
    const result = lease.state === "Acquiring"
      ? await this.leases.resumeAcquire(lease.lease_id, launch)
      : await this.leases.acquire(lease.lease_id, launch);
    return this.finishElasticAcquire(record.allocation_id, result, placement);
  }

  private finishElasticAcquire(
    allocationId: string,
    result: AcquireResult,
    placement?: SharedPlacementEvidence,
  ): EnvironmentAcquireResult {
    const current = this.store.getAllocation(allocationId);
    if (!current) throw new EcfError("internal", `allocation vanished after provider acquire: ${allocationId}`);
    if (result.status === "acquired" || result.status === "already_exists") {
      const live = this.store.updateAllocation(allocationId, { state: "live", last_error: null }, this.clock());
      if (!live) throw new EcfError("internal", `allocation vanished while promoting live: ${allocationId}`);
      return { status: "allocated", allocation: live, placement };
    }
    if (result.status === "retry_later") {
      const pending = this.store.updateAllocation(allocationId, { last_error: result.message ?? "provider asked to retry later" }, this.clock()) ?? current;
      return { status: "pending", allocation: pending, reason: result.message ?? "provider asked to retry later", placement };
    }
    const ambiguous = this.store.updateAllocation(allocationId, {
      state: "ambiguous",
      last_error: result.message ?? "provider acquire failed without durable no-resource proof",
    }, this.clock()) ?? current;
    return {
      status: "pending",
      allocation: ambiguous,
      reason: result.message ?? "provider acquire outcome requires reconciliation",
      placement,
    };
  }

  // -------------------------------------------------------------------------
  // Environment release.
  // -------------------------------------------------------------------------

  async releaseEnvironment(input: EnvironmentReleaseInput): Promise<EnvironmentReleaseResult> {
    const current = this.store.getAllocation(input.allocationId);
    if (!current) return { status: "REJECTED_NOT_OWNER", reason: "allocation does not exist" };
    if (input.consumer.consumer_kind !== "environment" ||
        current.consumer_kind !== "environment" ||
        current.consumer_id !== input.consumer.env_id ||
        current.owner_id !== input.consumer.owner_id ||
        current.generation !== input.consumer.generation) {
      return { status: "REJECTED_NOT_OWNER", reason: "environment owner/generation fence does not match", allocation: current };
    }
    if (current.resource_kind === "lease" &&
        (input.epoch == null || current.lease_epoch == null || input.epoch !== current.lease_epoch)) {
      return { status: "REJECTED_NOT_OWNER", reason: "lease epoch fence does not match", allocation: current };
    }
    if (current.state === "released") return { status: "ALREADY_RELEASED", allocation: current };
    if (current.release_effect_key != null && current.release_effect_key !== input.effectKey) {
      return { status: "AMBIGUOUS", reason: "a different release effect already owns this allocation", allocation: current };
    }

    const releasing = this.store.updateAllocation(current.allocation_id, {
      state: "releasing",
      release_effect_key: input.effectKey,
      release_outcome: null,
      last_error: null,
    }, this.clock());
    if (!releasing) throw new EcfError("internal", `allocation vanished before release: ${current.allocation_id}`);

    if (releasing.resource_kind === "fixed_pool") {
      if (!releasing.node_id || releasing.cpu == null || releasing.memory_gib == null) {
        return this.markReleaseAmbiguous(releasing, "fixed-pool allocation lacks durable reservation facts");
      }
      if (!this.pool.release(releasing.node_id, releasing.cpu, releasing.memory_gib)) {
        return this.markReleaseAmbiguous(releasing, "fixed-pool capacity release could not be proven");
      }
      return this.markReleased(releasing, "released");
    }

    if (releasing.resource_kind === "lease" && releasing.lease_id) {
      let result: ReleaseResult;
      try {
        result = await this.leases.release(releasing.lease_id);
      } catch (err) {
        return this.markReleaseAmbiguous(releasing, err instanceof Error ? err.message : String(err));
      }
      if (releaseSucceeded(result)) return this.markReleased(releasing, result.status);
      return this.markReleaseAmbiguous(releasing, result.message ?? `provider release ${result.status}`);
    }

    return this.markReleaseAmbiguous(releasing, "allocation has no exact releasable resource identity");
  }

  private markReleased(record: AllocationRecord, outcome: string): EnvironmentReleaseResult {
    const released = this.store.updateAllocation(record.allocation_id, {
      state: "released",
      release_outcome: outcome,
      last_error: null,
    }, this.clock());
    if (!released) throw new EcfError("internal", `allocation vanished while committing release: ${record.allocation_id}`);
    return { status: "RELEASED", allocation: released };
  }

  private markReleaseAmbiguous(record: AllocationRecord, reason: string): EnvironmentReleaseResult {
    const ambiguous = this.store.updateAllocation(record.allocation_id, {
      state: "ambiguous",
      release_outcome: "ambiguous",
      last_error: reason,
    }, this.clock()) ?? record;
    return { status: "AMBIGUOUS", reason, allocation: ambiguous };
  }
}

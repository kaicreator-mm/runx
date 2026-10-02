/**
 * Scheduler — rule-based placement (§8.3) with full placement evidence (§19).
 *
 * Frozen rule order:
 *   1. capability filter → 2. isolation filter → 3. home region filter →
 *   4. fixed pool capacity (P4 fixed-first) → 5. elastic spot →
 *   6. on-demand fallback (only when policy allows).
 *
 * Every placement attempt records ONE PlacementDecision row carrying all §19
 * fields so the system can answer: why not the fixed pool, why this instance,
 * why fallback, expected runtime cache hit, network budget and estimated cost.
 */
import {
  estimateNetworkCost,
  fixedPoolHourlyCost,
  hashJobSpec,
  isolationSatisfies,
  newId,
  nodeFreeCpu,
  nodeFreeMemoryGib,
  nodeHasCapacity,
  nodeUtilization,
  offerSatisfies,
  parseBytes,
  rankOffers,
  requirementHours,
  spotEligible,
  sumBreakdown,
} from "@ecf/contracts";
import type {
  ComputeOffer,
  ComputeRequirement,
  CostBreakdown,
  CostEstimate,
  FixedPoolNode,
  FixedPoolState,
  JobSpec,
  NetworkCostModel,
  OfferEngine,
  PlacementDecision,
  PlacementStage,
  Rejection,
  Timestamp,
} from "@ecf/contracts";
import { AllocationManager } from "./allocation.ts";
import { NodeImageRegistry, defaultClock } from "./config.ts";
import type { Clock, ControlPlaneConfig } from "./config.ts";
import type { EvidenceService } from "./evidence.ts";
import type { JobService } from "./jobs.ts";
import { buildLaunchSpec, launchTtlMinutes } from "./launch.ts";
import type { LeaseManager } from "./leases.ts";
import { PoolManager, nodeIdFromPoolOffer } from "./pool.ts";
import type { JobRecord, Store } from "./store/sqlite.ts";

export type PlacementOutcome =
  | { status: "placed"; via: PlacementStage; decisionId: string; leaseId?: string; nodeId?: string }
  | { status: "requeued"; decisionId: string; reason: string }
  | { status: "skipped"; reason: string };

export interface SchedulerDeps {
  store: Store;
  jobs: JobService;
  leases: LeaseManager;
  pool: PoolManager;
  evidence: EvidenceService;
  offerEngine: OfferEngine;
  config: ControlPlaneConfig;
  nodeImages?: NodeImageRegistry;
  clock?: Clock;
  /** Signs the bootstrap agent token embedded in elastic user_data (§16). */
  agentTokenSigner?: (leaseId: string, epoch: number) => string;
}

/** Mutable per-attempt evidence context. */
interface PlacementContext {
  decisionId: string;
  start: Timestamp;
  rejections: Rejection[];
  fallbackChain: PlacementStage[];
  candidatesConsidered: number;
  catalogFetchedAt: Timestamp | null;
  poolState: FixedPoolState;
}

export class Scheduler {
  private readonly store: Store;
  private readonly jobs: JobService;
  private readonly leases: LeaseManager;
  private readonly pool: PoolManager;
  private readonly allocation: AllocationManager;
  private readonly evidence: EvidenceService;
  private readonly offerEngine: OfferEngine;
  private readonly config: ControlPlaneConfig;
  private readonly nodeImages: NodeImageRegistry;
  private readonly clock: Clock;
  private readonly agentTokenSigner: ((leaseId: string, epoch: number) => string) | undefined;
  private running = false;

  constructor(deps: SchedulerDeps) {
    this.store = deps.store;
    this.jobs = deps.jobs;
    this.leases = deps.leases;
    this.pool = deps.pool;
    this.evidence = deps.evidence;
    this.offerEngine = deps.offerEngine;
    this.config = deps.config;
    this.nodeImages = deps.nodeImages ?? new NodeImageRegistry(deps.config.nodeImages, deps.config.activeNodeImageRevision);
    this.clock = deps.clock ?? defaultClock;
    this.allocation = new AllocationManager({ store: deps.store, leases: deps.leases, pool: deps.pool, clock: this.clock });
    this.agentTokenSigner = deps.agentTokenSigner;
  }

  /** Place every Queued job whose backoff has elapsed (FIFO by created_at). */
  async tick(now?: Timestamp): Promise<PlacementOutcome[]> {
    if (this.running) return [];
    this.running = true;
    try {
      const at = now ?? this.clock();
      const queued = this.store
        .listJobs({ state: "Queued" })
        .filter((j) => j.not_before === null || j.not_before <= at);
      const outcomes: PlacementOutcome[] = [];
      for (const job of queued) {
        outcomes.push(await this.placeJob(job.job_id, at));
      }
      return outcomes;
    } finally {
      this.running = false;
    }
  }

  async placeJob(jobId: string, at?: Timestamp): Promise<PlacementOutcome> {
    const start = at ?? this.clock();
    const job = this.jobs.get(jobId);
    if (job.state !== "Queued") return { status: "skipped", reason: `job in state ${job.state}` };

    const spec = job.spec;
    const ctx: PlacementContext = {
      decisionId: newId("pdc"),
      start,
      rejections: [],
      fallbackChain: [],
      candidatesConsidered: 0,
      catalogFetchedAt: null,
      poolState: this.pool.stateSnapshot(start),
    };
    const req: ComputeRequirement = {
      ...spec.compute,
      // §8.3 stage 3: home region filter — empty regions means home region only.
      regions: spec.compute.regions.length > 0 ? spec.compute.regions : [this.config.homeRegion],
    };

    this.jobs.transition(jobId, "Placing");

    // -- Stage 4 (after 1-3 filters): fixed pool capacity (P4) --------------
    ctx.fallbackChain.push("fixed_pool_capacity");
    const poolOutcome = this.tryFixedPool(jobId, job, req, ctx);
    if (poolOutcome) return poolOutcome;

    // -- Stage 5: elastic spot (§8.3, §8.4 restrictions) ---------------------
    if (spotEligible(spec) && req.billing.includes("spot")) {
      ctx.fallbackChain.push("elastic_spot");
      const spotOutcome = await this.tryElasticStage(jobId, req, { ...req, billing: ["spot"] }, "elastic_spot", ctx);
      if (spotOutcome) return spotOutcome;
    } else {
      ctx.rejections.push({
        candidate: "elastic_spot",
        stage: "elastic_spot",
        reason: `spot ineligible: interruptible=${String(spec.compute.interruptible)}, side_effects=${spec.execution.side_effects} (§8.4)`,
      });
    }

    // -- Stage 6: on-demand fallback, only when policy allows (§8.3) ---------
    if (this.config.allowOnDemandFallback && req.billing.includes("on_demand")) {
      ctx.fallbackChain.push("elastic_on_demand");
      const odOutcome = await this.tryElasticStage(jobId, req, { ...req, billing: ["on_demand"] }, "elastic_on_demand", ctx);
      if (odOutcome) return odOutcome;
    } else {
      ctx.rejections.push({
        candidate: "elastic_on_demand",
        stage: "elastic_on_demand",
        reason: this.config.allowOnDemandFallback
          ? "on_demand not in requirement billing"
          : "on-demand fallback disabled by policy (allowOnDemandFallback=false)",
      });
    }

    // -- Nothing placed: requeue with backoff, persist the full story (§19) --
    const reason = `no placement candidates (${ctx.rejections.length} rejections across ${ctx.fallbackChain.join(" → ")})`;
    this.jobs.requeueNoCapacity(jobId, reason, this.config.requeueBackoffSeconds * job.attempt);
    const decision = this.buildDecision(this.jobs.get(jobId), req, ctx, {
      selected: null,
      computeRegion: null,
      nodeImageRevision: null,
      estimatedCost: null,
      cacheHitExpected: null,
    });
    this.evidence.record(decision);
    this.evidence.update(decision.decision_id, { outcome_state: "Queued", updated_at: this.clock() });
    return { status: "requeued", decisionId: decision.decision_id, reason };
  }

  // ---------------------------------------------------------------------------
  // Stage 4: fixed pool
  // ---------------------------------------------------------------------------

  private tryFixedPool(jobId: string, job: JobRecord, req: ComputeRequirement, ctx: PlacementContext): PlacementOutcome | null {
    const now = ctx.start;
    const poolOffers = this.pool.offers(now);
    const fitting: { node: FixedPoolNode; offer: ComputeOffer }[] = [];

    for (const offer of poolOffers) {
      ctx.catalogFetchedAt = maxTs(ctx.catalogFetchedAt, offer.fetched_at);
      ctx.candidatesConsidered += 1;
      const nodeId = nodeIdFromPoolOffer(offer.offer_id);
      const node = nodeId ? this.pool.get(nodeId) : undefined;
      if (!node) continue;
      const fail = classifyPoolRejection(offer, node, req);
      if (fail) {
        ctx.rejections.push({ candidate: offer.offer_id, ...fail });
        continue;
      }
      fitting.push({ node, offer });
    }
    // Fully-allocated online nodes produce no offer; reject them explicitly so
    // evidence answers "why not the fixed pool?" (AC2 semantics, §19).
    for (const node of this.pool.list()) {
      if (node.status !== "online") continue;
      if (nodeFreeCpu(node) < 1 || nodeFreeMemoryGib(node) <= 0) {
        ctx.rejections.push({
          candidate: `pool:${node.node_id}`,
          stage: "fixed_pool_capacity",
          reason: `fully allocated: free ${nodeFreeCpu(node)}cpu/${nodeFreeMemoryGib(node)}GiB < required ${req.cpu}cpu/${req.memory_gib}GiB`,
        });
      }
    }
    if (fitting.length === 0 && !ctx.rejections.some((r) => r.stage === "fixed_pool_capacity")) {
      ctx.rejections.push({
        candidate: "fixed_pool",
        stage: "fixed_pool_capacity",
        reason: ctx.poolState.online_nodes === 0 ? "no online fixed pool nodes" : "no pool node satisfies the requirement",
      });
    }

    // §8.3: least utilized node wins.
    fitting.sort((a, b2) => PoolManager.byLeastUtilized(a.node, b2.node));
    for (const { node } of fitting) {
      if (!this.allocation.reserveJobFixed(node.node_id, req.cpu, req.memory_gib)) {
        ctx.rejections.push({
          candidate: `pool:${node.node_id}`,
          stage: "fixed_pool_capacity",
          reason: "allocation race: capacity taken concurrently",
        });
        continue;
      }
      const region = node.region ?? this.config.homeRegion;
      this.jobs.transition(jobId, "Acquiring", { placement_id: ctx.decisionId });
      // Assignment queue for gateway pickup; for pool nodes the "lease key" is the node id.
      this.store.insertAssignment({ lease_id: node.node_id, job_id: jobId, issued_at: this.clock(), delivered: false });
      const finishedAt = this.clock();
      const estNetwork = this.estimatedExternalBytes(job.spec);
      const hours = requirementHours(req);
      const compute = fixedPoolHourlyCost(req.cpu, nodeUtilization(node), this.config.fixedPoolCostPolicy) * hours;
      const cost: CostBreakdown = sumBreakdown({
        compute, // §20: congestion-priced, never "always zero"
        disk: 0,
        storage: 0,
        network: estimateNetworkCost(estNetwork ?? 0, 0, this.config.networkCostModel),
        runtime_materialization: 0,
        retry: 0,
      });
      const decision = this.buildDecision(this.jobs.get(jobId), req, ctx, {
        selected: { kind: "fixed_pool", node_id: node.node_id, vcpu: req.cpu, memory_gib: req.memory_gib, region },
        computeRegion: region,
        nodeImageRevision: node.node_image_revision ?? null,
        estimatedCost: cost,
        cacheHitExpected: this.nodeImages.expectsCacheHit(node.node_image_revision, job.spec.runtime.digest),
      });
      this.evidence.record(decision);
      this.evidence.update(decision.decision_id, { outcome_state: "Acquiring", updated_at: finishedAt });
      return { status: "placed", via: "fixed_pool_capacity", decisionId: decision.decision_id, nodeId: node.node_id };
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Stages 5/6: elastic
  // ---------------------------------------------------------------------------

  private async tryElasticStage(
    jobId: string,
    req: ComputeRequirement,
    stageReq: ComputeRequirement,
    stage: PlacementStage,
    ctx: PlacementContext,
  ): Promise<PlacementOutcome | null> {
    let offers: ComputeOffer[];
    try {
      offers = await this.offerEngine.collectOffers(stageReq);
    } catch (err) {
      ctx.rejections.push({ candidate: stage, stage, reason: `offer collection failed: ${err instanceof Error ? err.message : String(err)}` });
      return null;
    }
    for (const offer of offers) {
      ctx.catalogFetchedAt = maxTs(ctx.catalogFetchedAt, offer.fetched_at);
      ctx.candidatesConsidered += 1;
      if (!offerSatisfies(offer, stageReq)) {
        ctx.rejections.push({ candidate: offer.offer_id, ...classifyElasticRejection(offer, stageReq, stage) });
      }
    }
    // §20 ranking: cheapest expected total (incl. spot rerun factor) first.
    const estimates = rankOffers(offers, stageReq, this.config.costSettings, offerSatisfies);
    for (const est of estimates) {
      const offer = est.offer;
      let inStock = false;
      try {
        inStock = await this.offerEngine.checkStock(offer);
      } catch (err) {
        ctx.rejections.push({ candidate: offer.offer_id, stage, reason: `stock check failed: ${err instanceof Error ? err.message : String(err)}` });
        continue;
      }
      if (!inStock) {
        ctx.rejections.push({ candidate: offer.offer_id, stage, reason: "out of stock at launch check (P6: provider API is final truth)" });
        continue;
      }
      const attempt = await this.tryAcquireElastic(jobId, req, offer, est, stage, ctx);
      if (attempt.outcome) return attempt.outcome;
      ctx.rejections.push({ candidate: offer.offer_id, stage, reason: attempt.reason ?? "acquire failed" });
    }
    return null;
  }

  private async tryAcquireElastic(
    jobId: string,
    req: ComputeRequirement,
    offer: ComputeOffer,
    est: CostEstimate,
    stage: PlacementStage,
    ctx: PlacementContext,
  ): Promise<{ outcome: PlacementOutcome | null; reason?: string }> {
    const job = this.jobs.get(jobId);
    const nodeImage = this.nodeImages.refFor(offer.provider, offer.region) ?? null;
    // §17.4 deadman TTL: job runtime + padding, ≥30min (Aliyun auto-release lead).
    const ttlMinutes = launchTtlMinutes(req, this.config);

    const lease = this.allocation.createJobLease({
      provider: offer.provider,
      account: offer.account,
      resource_class: "elastic",
      isolation: "vm",
      enforcement: "both",
      billing: offer.billing,
      interruptible: req.interruptible,
      ttl_seconds: ttlMinutes * 60,
      tenant: job.spec.job.tenant,
      offer,
      node_image: nodeImage,
      // Deterministic per job attempt (AC8: retried acquires never duplicate).
      idempotency_key: `job:${job.job_id}:attempt:${job.attempt}`,
      region: offer.region,
      zone: offer.zone === "" ? null : offer.zone,
    });

    // Job enters Acquiring BEFORE the provider call (§17.1 write-ahead).
    this.jobs.transition(jobId, "Acquiring", { lease_id: lease.lease_id, placement_id: ctx.decisionId });

    const launch = buildLaunchSpec(
      { config: this.config, nodeImages: this.nodeImages, clock: this.clock, agentTokenSigner: this.agentTokenSigner },
      {
        leaseId: lease.lease_id,
        epoch: lease.epoch,
        offer,
        req,
        egressClass: job.spec.network.egress_class,
        tenant: job.spec.job.tenant,
        purpose: "job",
        sshKey: job.spec.job.ssh_key || undefined,
      },
    );

    const result = await this.allocation.acquireJobLease(lease.lease_id, launch);
    if (result.status !== "acquired" && result.status !== "already_exists") {
      return { outcome: null, reason: `acquire ${result.status}: ${result.message ?? "no detail"}` };
    }

    const bound = this.leases.get(lease.lease_id);
    const finishedAt = this.clock();
    const estNetwork = this.estimatedExternalBytes(job.spec);
    const hours = requirementHours(req);
    const compute = est.hourly * hours;
    const cost: CostBreakdown = sumBreakdown({
      compute,
      disk: 0,
      storage: 0,
      network: estimateNetworkCost(estNetwork ?? 0, 0, this.config.networkCostModel),
      runtime_materialization: 0,
      retry: Math.max(0, est.total - compute), // spot rerun exposure (§20)
    });
    const revisionId = nodeImage?.revision_id ?? offer.node_image_revision ?? null;
    const decision = this.buildDecision(this.jobs.get(jobId), req, ctx, {
      selected: { kind: "elastic", offer_id: offer.offer_id, offer },
      computeRegion: offer.region,
      nodeImageRevision: revisionId,
      estimatedCost: cost,
      cacheHitExpected: this.nodeImages.expectsCacheHit(revisionId, job.spec.runtime.digest),
      acquireResult: result,
      leaseId: bound.lease_id,
      outcomeState: bound.state,
    });
    this.evidence.record(decision);
    this.evidence.update(decision.decision_id, {
      acquire_result: result,
      lease_id: bound.lease_id,
      outcome_state: bound.state,
      updated_at: finishedAt,
    });
    return { outcome: { status: "placed", via: stage, decisionId: decision.decision_id, leaseId: bound.lease_id } };
  }

  // ---------------------------------------------------------------------------
  // Evidence assembly (§19: every field)
  // ---------------------------------------------------------------------------

  private estimatedExternalBytes(spec: JobSpec): number | null {
    return spec.network.max_external_bytes != null ? parseBytes(spec.network.max_external_bytes) : null;
  }

  private buildDecision(
    job: JobRecord,
    req: ComputeRequirement,
    ctx: PlacementContext,
    extras: {
      selected: PlacementDecision["selected"];
      computeRegion: string | null;
      nodeImageRevision: string | null;
      estimatedCost: CostBreakdown | null;
      cacheHitExpected: boolean | null;
      acquireResult?: unknown;
      leaseId?: string;
      outcomeState?: string;
    },
  ): PlacementDecision {
    const storageRegion = this.config.storage.region ?? this.config.homeRegion;
    const sameRegion = extras.computeRegion !== null && extras.computeRegion === storageRegion;
    const estNetwork = this.estimatedExternalBytes(job.spec);
    return {
      decision_id: ctx.decisionId,
      job_id: job.job_id,
      job_attempt: job.attempt,
      at: this.clock(),
      catalog_fetched_at: ctx.catalogFetchedAt,
      spec_hash: hashJobSpec(job.spec),
      candidates_considered: ctx.candidatesConsidered,
      rejections: ctx.rejections,
      selected: extras.selected,
      fallback_chain: ctx.fallbackChain,
      fixed_pool_state: ctx.poolState,
      // §19 storage locality: storage region vs compute region (P10 single-region ideal)
      storage_locality: {
        storage_region: storageRegion,
        compute_region: extras.computeRegion,
        same_region: sameRegion,
        internal_endpoints_available: sameRegion,
      },
      network: {
        egress_class: job.spec.network.egress_class,
        max_external_bytes: estNetwork,
        max_external_cost: job.spec.network.max_external_cost ?? null,
        estimated_external_bytes: estNetwork,
      },
      estimated_cost: extras.estimatedCost,
      node_image_revision: extras.nodeImageRevision,
      runtime: {
        digest: job.spec.runtime.digest,
        image: job.spec.runtime.image,
        cache_hit_expected: extras.cacheHitExpected,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Rejection classification (stages 1-3 named per §8.3)
// ---------------------------------------------------------------------------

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
  // Provider pin (compute.provider): elastic offers from other clouds are
  // rejected under capability_filter — the stage enum is frozen (§8.3), the
  // reason string carries the explanation. The fixed pool is unaffected.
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

function maxTs(current: Timestamp | null, candidate: Timestamp): Timestamp {
  return current === null || candidate > current ? candidate : current;
}

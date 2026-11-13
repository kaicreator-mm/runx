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
  EcfError,
  estimateNetworkCost,
  fixedPoolHourlyCost,
  hashJobSpec,
  newId,
  nodeUtilization,
  parseBytes,
  requirementHours,
  spotEligible,
  sumBreakdown,
} from "@ecf/contracts";
import type {
  ComputeOffer,
  ComputeRequirement,
  CostBreakdown,
  CostEstimate,
  FixedPoolState,
  JobSpec,
  LaunchSpec,
  NetworkCostModel,
  OfferEngine,
  PlacementDecision,
  PlacementStage,
  Rejection,
  Timestamp,
} from "@ecf/contracts";
import { AllocationManager } from "./allocation.ts";
import { AcquireCoordinator } from "./acquire-recovery.ts";
import type { RecoveryOutcome } from "./acquire-recovery.ts";
import { NodeImageRegistry, defaultClock } from "./config.ts";
import type { Clock, ControlPlaneConfig } from "./config.ts";
import type { EvidenceService } from "./evidence.ts";
import type { JobService } from "./jobs.ts";
import { buildLaunchSpec, launchTtlMinutes } from "./launch.ts";
import type { LeaseManager } from "./leases.ts";
import { PoolManager } from "./pool.ts";
import type { JobRecord, LeaseRecord, Store } from "./store/sqlite.ts";

export type PlacementOutcome =
  | { status: "placed"; via: PlacementStage; decisionId: string; leaseId?: string; nodeId?: string }
  | { status: "requeued"; decisionId: string; reason: string }
  /** F-C01: an indeterminate acquire left the job attached to a recoverable lease. */
  | { status: "recovering"; decisionId: string; leaseId: string; reason: string }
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
  /** F-C01: set when an indeterminate acquire stopped placement for this job. */
  recoveringLeaseId: string | null;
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
  private readonly coordinator: AcquireCoordinator;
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
    this.allocation = new AllocationManager({
      store: deps.store,
      leases: deps.leases,
      pool: deps.pool,
      offerEngine: deps.offerEngine,
      config: deps.config,
      clock: this.clock,
    });
    this.agentTokenSigner = deps.agentTokenSigner;
    this.coordinator = new AcquireCoordinator({
      store: deps.store,
      jobs: deps.jobs,
      leases: deps.leases,
      clock: this.clock,
      launchMaterial: (job, lease) => this.rebuildLaunchMaterial(job, lease),
    });
  }

  private buildJobLaunchMaterial(
    job: JobRecord,
    lease: LeaseRecord,
    offer: ComputeOffer,
    req: ComputeRequirement,
  ): LaunchSpec {
    return buildLaunchSpec(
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
        workerLaunchPlan: lease.worker_launch_plan ?? undefined,
      },
    );
  }

  /**
   * F-C01: deterministic launch-material rebuild from the durable Job + Lease
   * (its PINNED offer — never a fresh scan result) so a resumed acquire sends
   * the identical provider request under the identical deterministic token.
   * Validation errors are settled according to the lease's provider-effect
   * state and contained to this job rather than escaping the recovery loop.
   */
  private rebuildLaunchMaterial(job: JobRecord, lease: LeaseRecord): LaunchSpec | null {
    const offer = lease.offer;
    if (!offer) return null;
    try {
      return this.buildJobLaunchMaterial(job, lease, offer, this.allocation.normalizeRequirement(job.spec.compute));
    } catch (err) {
      this.leases.recordLaunchMaterialError(lease.lease_id, err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  /** Maps AcquireCoordinator recovery outcomes onto the placement union. */
  private toPlacementOutcome(outcome: RecoveryOutcome): PlacementOutcome {
    switch (outcome.result) {
      case "resumed": {
        const billing = this.store.getLease(outcome.lease_id)?.offer?.billing;
        return {
          status: "placed",
          via: billing === "on_demand" ? "elastic_on_demand" : "elastic_spot",
          decisionId: `rec:${outcome.lease_id}`,
          leaseId: outcome.lease_id,
        };
      }
      case "requeued":
      case "interrupted":
        return {
          status: "requeued",
          decisionId: `rec:${outcome.lease_id}`,
          reason: outcome.reason ?? `lease ${outcome.lease_id} settled (${outcome.result})`,
        };
      default:
        return {
          status: "recovering",
          decisionId: `rec:${outcome.lease_id}`,
          leaseId: outcome.lease_id,
          reason: outcome.reason ?? "recoverable",
        };
    }
  }

  /**
   * Place every Queued job whose backoff has elapsed (FIFO by created_at),
   * after recovering jobs left in Acquiring (F-C01: restarts and transient
   * unknown outcomes resume the SAME durable lease/token through admission).
   */
  async tick(now?: Timestamp): Promise<PlacementOutcome[]> {
    if (this.running) return [];
    this.running = true;
    try {
      const at = now ?? this.clock();
      const outcomes: PlacementOutcome[] = [];
      for (const recovered of await this.coordinator.recoverAcquiringJobs(at)) {
        outcomes.push(this.toPlacementOutcome(recovered));
      }
      const queued = this.store
        .listJobs({ state: "Queued" })
        .filter((j) => j.not_before === null || j.not_before <= at);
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
      recoveringLeaseId: null,
    };
    // ALLOC001: both Generic Job and Environment consume the same placement
    // normalization/scanning authority; Job-specific lifecycle/evidence stays here.
    const req = this.allocation.normalizeRequirement(spec.compute);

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
      if (ctx.recoveringLeaseId) return this.recordRecovering(jobId, req, ctx); // F-C01: stop, keep the lease recoverable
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
      if (ctx.recoveringLeaseId) return this.recordRecovering(jobId, req, ctx); // F-C01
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
    const scan = this.allocation.scanFixedPool(req, ctx.start);
    this.mergeScan(ctx, scan.rejections, scan.candidatesConsidered, scan.catalogFetchedAt);

    for (const { node } of scan.candidates) {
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

  /** F-C01: durably record the indeterminate stop; job stays attached to the lease. */
  private recordRecovering(jobId: string, req: ComputeRequirement, ctx: PlacementContext): PlacementOutcome {
    const leaseId = ctx.recoveringLeaseId!;
    const reason = "acquire outcome indeterminate (retry_later); lease stays recoverable and is resumed by recovery";
    ctx.rejections.push({ candidate: leaseId, stage: "elastic_spot", reason });
    const decision = this.buildDecision(this.jobs.get(jobId), req, ctx, {
      selected: null,
      computeRegion: null,
      nodeImageRevision: null,
      estimatedCost: null,
      cacheHitExpected: null,
    });
    this.evidence.record(decision);
    this.evidence.update(decision.decision_id, { outcome_state: "Acquiring", updated_at: this.clock() });
    return { status: "recovering", decisionId: decision.decision_id, leaseId, reason };
  }

  private async tryElasticStage(
    jobId: string,
    req: ComputeRequirement,
    stageReq: ComputeRequirement,
    stage: PlacementStage,
    ctx: PlacementContext,
  ): Promise<PlacementOutcome | null> {
    const scan = await this.allocation.scanElastic(stageReq, stage);
    this.mergeScan(ctx, scan.rejections, scan.candidatesConsidered, scan.catalogFetchedAt);

    for (const est of scan.estimates) {
      const offer = est.offer;
      let inStock = false;
      try {
        inStock = await this.allocation.checkElasticStock(offer);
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
      // F-C01: an indeterminate outcome stops the whole candidate loop —
      // every further candidate would mint another lease for the same attempt.
      if (ctx.recoveringLeaseId) return null;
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

    // F-C01: a live lease for THIS job attempt (same idempotency key) is
    // resumed — never a second lease row under the same key. Same lease id +
    // epoch ⇒ same deterministic acquire token ⇒ the provider dedupes.
    const idempotencyKey = `job:${job.job_id}:attempt:${job.attempt}`;
    let lease = this.store.findLiveLeaseByIdempotencyKey(idempotencyKey, "job");
    if (!lease) {
      try {
        lease = this.allocation.createJobLease({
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
          idempotency_key: idempotencyKey,
          region: offer.region,
          zone: offer.zone === "" ? null : offer.zone,
        });
      } catch (err) {
        if (err instanceof EcfError && err.code === "validation") {
          return { outcome: null, reason: `lease write-ahead validation failed: ${err.message}` };
        }
        throw err;
      }
    }
    // Launch material always rebuilds from the LEASE's pinned offer and is
    // validated before the job enters Acquiring or any provider call is made.
    const launchOffer = lease.offer ?? offer;
    let launch: LaunchSpec;
    try {
      launch = this.buildJobLaunchMaterial(job, lease, launchOffer, req);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.leases.recordLaunchMaterialError(lease.lease_id, message);
      return { outcome: null, reason: `launch material validation failed: ${message}` };
    }

    // Job enters Acquiring BEFORE the provider call (§17.1 write-ahead).
    this.jobs.transition(jobId, "Acquiring", { lease_id: lease.lease_id, placement_id: ctx.decisionId });

    const result = lease.state === "Acquiring"
      ? await this.allocation.resumeJobLease(lease.lease_id, launch)
      : await this.allocation.acquireJobLease(lease.lease_id, launch);
    if (result.status !== "acquired" && result.status !== "already_exists") {
      if (result.status === "retry_later") {
        // F-C01/F-C04: indeterminate — the provider effect may exist. No
        // further candidate may run for this attempt; recovery owns the lease.
        ctx.recoveringLeaseId = lease.lease_id;
        return { outcome: null, reason: `acquire retry_later: ${result.message ?? "no detail"}` };
      }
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
    const revisionId = nodeImage?.revision_id ?? launchOffer.node_image_revision ?? null;
    const decision = this.buildDecision(this.jobs.get(jobId), req, ctx, {
      selected: { kind: "elastic", offer_id: launchOffer.offer_id, offer: launchOffer },
      computeRegion: launchOffer.region,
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

  private mergeScan(
    ctx: PlacementContext,
    rejections: Rejection[],
    candidatesConsidered: number,
    catalogFetchedAt: Timestamp | null,
  ): void {
    ctx.rejections.push(...rejections);
    ctx.candidatesConsidered += candidatesConsidered;
    if (catalogFetchedAt) ctx.catalogFetchedAt = maxTs(ctx.catalogFetchedAt, catalogFetchedAt);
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

function maxTs(current: Timestamp | null, candidate: Timestamp): Timestamp {
  return current === null || candidate > current ? candidate : current;
}

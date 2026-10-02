/**
 * ALLOC001 shared allocation adaptation.
 *
 * One concern delegates to the existing PoolManager/LeaseManager authorities.
 * Environment allocations add durable ownership/effect truth; Generic Jobs use
 * the same primitive adapter without creating a second Job lifecycle record.
 */
import {
  EcfError,
  offerSatisfies,
  releaseSucceeded,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  AcquireResult,
  ComputeOffer,
  ComputeRequirement,
  LaunchSpec,
  ReleaseResult,
} from "@ecf/contracts";
import { defaultClock } from "./config.ts";
import type { Clock } from "./config.ts";
import type { CreateLeaseInput, LeaseManager } from "./leases.ts";
import { PoolManager, nodeIdFromPoolOffer } from "./pool.ts";
import type { AllocationRecord, LeaseRecord, Store } from "./store/sqlite.ts";

export interface AllocationManagerDeps {
  store: Store;
  leases: LeaseManager;
  pool: PoolManager;
  clock?: Clock;
}

export interface EnvironmentAllocationIdentity {
  envId: string;
  ownerId: string;
  generation: number;
}

export interface EnvironmentElasticCandidates {
  offers: readonly ComputeOffer[];
  launchSpecFor: (lease: LeaseRecord, offer: ComputeOffer) => LaunchSpec;
}

export interface EnvironmentAcquireInput {
  consumer: EnvironmentAllocationIdentity;
  requirement: ComputeRequirement;
  /** Immutable orchestration effect identity supplied by the Environment op. */
  effectKey: string;
  elastic?: EnvironmentElasticCandidates;
}

export type EnvironmentAcquireResult =
  | { status: "allocated"; allocation: AllocationRecord }
  | { status: "pending"; allocation: AllocationRecord; reason: string }
  | { status: "rejected"; outcome: "unsupported" | "unavailable" | "conflict"; reason: string };

export interface EnvironmentReleaseInput extends EnvironmentAllocationIdentity {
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

function allocationInputHash(input: EnvironmentAcquireInput): string {
  return sha256Hex(stableStringify({
    consumer_kind: "environment",
    env_id: input.consumer.envId,
    owner_id: input.consumer.ownerId,
    generation: input.consumer.generation,
    effect_key: input.effectKey,
    requirement: input.requirement,
  }));
}

function allocationId(input: EnvironmentAcquireInput): string {
  return `alloc_${sha256Hex(stableStringify({
    consumer_kind: "environment",
    env_id: input.consumer.envId,
    generation: input.consumer.generation,
    effect_key: input.effectKey,
  })).slice(0, 32)}`;
}

function leaseEffectKey(record: AllocationRecord): string {
  return `environment:${record.allocation_id}:${record.acquire_effect_key}`;
}

export class AllocationManager {
  private readonly store: Store;
  private readonly leases: LeaseManager;
  private readonly pool: PoolManager;
  private readonly clock: Clock;

  constructor(deps: AllocationManagerDeps) {
    this.store = deps.store;
    this.leases = deps.leases;
    this.pool = deps.pool;
    this.clock = deps.clock ?? defaultClock;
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

  // -------------------------------------------------------------------------
  // Environment acquisition.
  // -------------------------------------------------------------------------

  async acquireEnvironment(input: EnvironmentAcquireInput): Promise<EnvironmentAcquireResult> {
    if (!input.effectKey) {
      return { status: "rejected", outcome: "conflict", reason: "allocation effect key must be non-empty" };
    }
    if (input.consumer.generation < 1) {
      return { status: "rejected", outcome: "conflict", reason: "environment generation must be >= 1" };
    }

    const hash = allocationInputHash(input);
    const prior = this.store.findAllocationByAcquireEffect(
      "environment",
      input.consumer.envId,
      input.consumer.generation,
      input.effectKey,
    );
    if (prior) {
      if (prior.input_hash !== hash || prior.owner_id !== input.consumer.ownerId) {
        return {
          status: "rejected",
          outcome: "conflict",
          reason: "allocation effect identity already exists with different immutable input",
        };
      }
      return this.resumeEnvironmentAcquire(prior, input);
    }

    const fixedCandidates = this.fixedCandidates(input.requirement);
    const elasticCandidates = (input.elastic?.offers ?? []).filter((offer) => offerSatisfies(offer, input.requirement));
    if (fixedCandidates.length === 0 && elasticCandidates.length === 0) {
      return {
        status: "rejected",
        outcome: "unsupported",
        reason: "no fixed-pool or elastic candidate satisfies the compute requirement",
      };
    }

    const at = this.clock();
    const record = this.store.claimAllocationIntent({
      allocation_id: allocationId(input),
      consumer_kind: "environment",
      consumer_id: input.consumer.envId,
      generation: input.consumer.generation,
      owner_id: input.consumer.ownerId,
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

    if (record.input_hash !== hash || record.owner_id !== input.consumer.ownerId) {
      return {
        status: "rejected",
        outcome: "conflict",
        reason: "a different live allocation already owns this Environment generation",
      };
    }
    if (record.state !== "intent" || record.resource_kind !== null) {
      return this.resumeEnvironmentAcquire(record, input);
    }

    for (const nodeId of fixedCandidates) {
      if (!this.pool.allocate(nodeId, input.requirement.cpu, input.requirement.memory_gib)) continue;
      const live = this.store.updateAllocation(record.allocation_id, {
        resource_kind: "fixed_pool",
        node_id: nodeId,
        cpu: input.requirement.cpu,
        memory_gib: input.requirement.memory_gib,
        state: "live",
        last_error: null,
      }, this.clock());
      if (!live) {
        // Allocation truth disappeared after capacity mutation. Compensate on
        // the same sole capacity authority and fail closed.
        this.pool.release(nodeId, input.requirement.cpu, input.requirement.memory_gib);
        throw new EcfError("internal", `allocation vanished after fixed-pool reservation: ${record.allocation_id}`);
      }
      return { status: "allocated", allocation: live };
    }

    const elasticCandidate = elasticCandidates[0];
    if (!elasticCandidate || !input.elastic) {
      return {
        status: "rejected",
        outcome: "unavailable",
        reason: "fixed-pool candidates lost their capacity race and no elastic candidate is available",
      };
    }

    return this.acquireEnvironmentElastic(record, input, elasticCandidate);
  }

  private fixedCandidates(requirement: ComputeRequirement): string[] {
    return this.pool.offers(this.clock())
      .filter((offer) => offerSatisfies(offer, requirement))
      .map((offer) => nodeIdFromPoolOffer(offer.offer_id))
      .filter((nodeId): nodeId is string => nodeId !== undefined)
      .map((nodeId) => this.pool.get(nodeId))
      .filter((node): node is NonNullable<typeof node> => node !== undefined)
      .sort(PoolManager.byLeastUtilized)
      .map((node) => node.node_id);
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
      return { status: "pending", allocation: record, reason: `allocation is ${record.state}; reconciliation owns progress` };
    }
    if (record.resource_kind === "fixed_pool") {
      // Never replay a persisted fixed-pool mutation after a crash; doing so can
      // double-count aggregate capacity. Reconciliation must use durable truth.
      return { status: "pending", allocation: record, reason: "fixed-pool intent requires reconciliation; allocation is not replayed" };
    }
    if (record.lease_id) {
      const lease = this.store.getLease(record.lease_id);
      if (!lease) {
        return { status: "pending", allocation: record, reason: "allocation references a missing lease; fail-closed reconciliation required" };
      }
      if (lease.epoch !== record.lease_epoch) {
        return { status: "pending", allocation: record, reason: "lease epoch drifted from durable allocation fence" };
      }
      if (lease.state === "Bound" || lease.state === "Active") {
        const live = this.store.updateAllocation(record.allocation_id, { state: "live", last_error: null }, this.clock()) ?? record;
        return { status: "allocated", allocation: live };
      }
      if (lease.state === "Requested" || lease.state === "Acquiring") {
        const offer = lease.offer;
        if (!offer || !input.elastic) {
          return { status: "pending", allocation: record, reason: "elastic resume lacks the pinned offer/launch material" };
        }
        const launch = input.elastic.launchSpecFor(lease, offer);
        const result = lease.state === "Requested"
          ? await this.leases.acquire(lease.lease_id, launch)
          : await this.leases.resumeAcquire(lease.lease_id, launch);
        return this.finishElasticAcquire(record.allocation_id, result);
      }
      return { status: "pending", allocation: record, reason: `lease is ${lease.state}; allocation is not reminted` };
    }
    return { status: "pending", allocation: record, reason: "durable allocation intent has no committed resource identity" };
  }

  private async acquireEnvironmentElastic(
    record: AllocationRecord,
    input: EnvironmentAcquireInput,
    offer: ComputeOffer,
  ): Promise<EnvironmentAcquireResult> {
    if (!input.elastic) {
      return { status: "rejected", outcome: "unsupported", reason: "elastic launch material is absent" };
    }
    const idempotencyKey = leaseEffectKey(record);
    let lease = this.store.findLiveLeaseByIdempotencyKey(idempotencyKey, "environment");
    if (!lease) {
      lease = this.leases.createWriteAhead({
        provider: offer.provider,
        account: offer.account,
        resource_class: "elastic",
        isolation: "vm",
        enforcement: "both",
        billing: offer.billing,
        interruptible: input.requirement.interruptible,
        ttl_seconds: Math.max(1_800, input.requirement.max_seconds + 900),
        tenant: "default",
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
    return this.finishElasticAcquire(record.allocation_id, result);
  }

  private finishElasticAcquire(allocationId: string, result: AcquireResult): EnvironmentAcquireResult {
    const current = this.store.getAllocation(allocationId);
    if (!current) throw new EcfError("internal", `allocation vanished after provider acquire: ${allocationId}`);
    if (result.status === "acquired" || result.status === "already_exists") {
      const live = this.store.updateAllocation(allocationId, { state: "live", last_error: null }, this.clock());
      if (!live) throw new EcfError("internal", `allocation vanished while promoting live: ${allocationId}`);
      return { status: "allocated", allocation: live };
    }
    if (result.status === "retry_later") {
      const pending = this.store.updateAllocation(allocationId, { last_error: result.message ?? "provider asked to retry later" }, this.clock()) ?? current;
      return { status: "pending", allocation: pending, reason: result.message ?? "provider asked to retry later" };
    }
    const ambiguous = this.store.updateAllocation(allocationId, {
      state: "ambiguous",
      last_error: result.message ?? "provider acquire failed without durable no-resource proof",
    }, this.clock()) ?? current;
    return {
      status: "pending",
      allocation: ambiguous,
      reason: result.message ?? "provider acquire outcome requires reconciliation",
    };
  }

  // -------------------------------------------------------------------------
  // Environment release.
  // -------------------------------------------------------------------------

  async releaseEnvironment(input: EnvironmentReleaseInput): Promise<EnvironmentReleaseResult> {
    const current = this.store.getAllocation(input.allocationId);
    if (!current) return { status: "REJECTED_NOT_OWNER", reason: "allocation does not exist" };
    if (current.consumer_kind !== "environment" ||
        current.consumer_id !== input.envId ||
        current.owner_id !== input.ownerId ||
        current.generation !== input.generation) {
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

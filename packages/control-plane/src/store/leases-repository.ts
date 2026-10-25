/**
 * LeaseRepository (T10) — the leases aggregate plus ALLOC001 durable
 * environment ownership (allocations). All statements route through the
 * shared Unit of Work; this module holds no handle and no transaction.
 */
import { EcfError } from "@ecf/contracts";
import type { Timestamp } from "@ecf/contracts";
import { rowToAllocation, rowToLease } from "./row-codecs.ts";
import type { AllocationRecord, LeaseRecord } from "./records.ts";
import type { LeaseFilter } from "./store-contract.ts";
import { StoreUnitOfWork, b } from "./unit-of-work.ts";
import type { Bind, Row } from "./unit-of-work.ts";

export class LeaseRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }
  // -- leases ---------------------------------------------------------------

  insertLease(lease: LeaseRecord): void {
    this.uow.run(
      `INSERT INTO leases (lease_id, tenant, epoch, provider, account, resource_class, resource_id, region, zone, isolation, enforcement, billing, state, expires_at, idle_until, interruptible, idempotency_key, ttl_seconds, node_image_json, offer_json, created_at, updated_at, last_error, deployment, purpose) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      lease.lease_id,
      lease.tenant,
      lease.epoch,
      lease.provider,
      lease.account,
      lease.resource_class,
      lease.resource_id ?? null,
      lease.region ?? null,
      lease.zone ?? null,
      lease.isolation,
      lease.enforcement,
      lease.billing,
      lease.state,
      lease.expires_at,
      lease.idle_until ?? null,
      b(lease.interruptible),
      lease.idempotency_key,
      lease.ttl_seconds,
      lease.node_image == null ? null : JSON.stringify(lease.node_image),
      lease.offer == null ? null : JSON.stringify(lease.offer),
      lease.created_at,
      lease.updated_at,
      lease.last_error ?? null,
      lease.deployment,
      lease.purpose,
    );
  }
  getLease(leaseId: string): LeaseRecord | undefined {
    const row = this.uow.get(`SELECT * FROM leases WHERE lease_id = ?`, leaseId);
    return row ? rowToLease(row) : undefined;
  }
  listLeases(filter: LeaseFilter = {}): LeaseRecord[] {
    const where: string[] = [];
    const params: Bind[] = [];
    const states = filter.states ?? (filter.state ? [filter.state] : undefined);
    if (states !== undefined) {
      where.push(`state IN (${states.map(() => "?").join(",")})`);
      params.push(...states);
    }
    if (filter.tenant !== undefined) {
      where.push(`tenant = ?`);
      params.push(filter.tenant);
    }
    if (filter.purpose !== undefined) {
      where.push(`purpose = ?`);
      params.push(filter.purpose);
    }
    return this.uow.all(
      `SELECT * FROM leases ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, lease_id ASC`,
      ...params,
    ).map(rowToLease);
  }
  findLiveLeaseByIdempotencyKey(idempotencyKey: string, purpose: string): LeaseRecord | undefined {
    const row = this.uow.get(
      `SELECT * FROM leases WHERE idempotency_key = ? AND purpose = ? AND state IN ('Requested','Acquiring','Bound','Active') ORDER BY created_at ASC, lease_id ASC LIMIT 1`,
      idempotencyKey,
      purpose,
    );
    return row ? rowToLease(row) : undefined;
  }
  updateLease(leaseId: string, patch: Partial<LeaseRecord>, updatedAt?: Timestamp): LeaseRecord | undefined {
    const sets: string[] = [];
    const params: Bind[] = [];
    const setStr = (col: string, v: string | null | undefined) => {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        params.push(v);
      }
    };
    const setNum = (col: string, v: number | null | undefined) => {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        params.push(v);
      }
    };
    if (patch.epoch !== undefined) setNum("epoch", patch.epoch);
    if (patch.provider !== undefined) setStr("provider", patch.provider);
    if (patch.account !== undefined) setStr("account", patch.account);
    if (patch.resource_class !== undefined) setStr("resource_class", patch.resource_class);
    if (patch.resource_id !== undefined) setStr("resource_id", patch.resource_id);
    if (patch.region !== undefined) setStr("region", patch.region);
    if (patch.zone !== undefined) setStr("zone", patch.zone);
    if (patch.isolation !== undefined) setStr("isolation", patch.isolation);
    if (patch.enforcement !== undefined) setStr("enforcement", patch.enforcement);
    if (patch.billing !== undefined) setStr("billing", patch.billing);
    if (patch.state !== undefined) setStr("state", patch.state);
    if (patch.expires_at !== undefined) setStr("expires_at", patch.expires_at);
    if (patch.idle_until !== undefined) setStr("idle_until", patch.idle_until);
    if (patch.interruptible !== undefined) setNum("interruptible", patch.interruptible ? 1 : 0);
    if (patch.idempotency_key !== undefined) setStr("idempotency_key", patch.idempotency_key);
    if (patch.ttl_seconds !== undefined) setNum("ttl_seconds", patch.ttl_seconds);
    if (patch.node_image !== undefined)
      setStr("node_image_json", patch.node_image == null ? null : JSON.stringify(patch.node_image));
    if (patch.offer !== undefined) setStr("offer_json", patch.offer == null ? null : JSON.stringify(patch.offer));
    if (patch.last_error !== undefined) setStr("last_error", patch.last_error);
    if (patch.deployment !== undefined) setStr("deployment", patch.deployment);
    if (patch.purpose !== undefined) setStr("purpose", patch.purpose);
    setStr("updated_at", updatedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    params.push(leaseId);
    const changes = this.uow.run(`UPDATE leases SET ${sets.join(", ")} WHERE lease_id = ?`, ...params);
    return changes > 0 ? this.getLease(leaseId) : undefined;
  }

  // -- logs -----------------------------------------------------------------
  // -- ALLOC001 allocations ---------------------------------------------------
  claimAllocationIntent(record: AllocationRecord): AllocationRecord {
    this.uow.run(
      `INSERT OR IGNORE INTO allocations (allocation_id, consumer_kind, consumer_id, generation, owner_id, acquire_effect_key, input_hash, resource_kind, node_id, cpu, memory_gib, lease_id, lease_epoch, state, release_effect_key, release_outcome, last_error, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      record.allocation_id,
      record.consumer_kind,
      record.consumer_id,
      record.generation,
      record.owner_id,
      record.acquire_effect_key,
      record.input_hash,
      record.resource_kind,
      record.node_id,
      record.cpu,
      record.memory_gib,
      record.lease_id,
      record.lease_epoch,
      record.state,
      record.release_effect_key,
      record.release_outcome,
      record.last_error,
      record.created_at,
      record.updated_at,
    );
    const byEffect = this.findAllocationByAcquireEffect(
      record.consumer_kind,
      record.consumer_id,
      record.generation,
      record.acquire_effect_key,
    );
    if (byEffect) {
      if (byEffect.input_hash !== record.input_hash || byEffect.owner_id !== record.owner_id)
        throw new EcfError(
          "conflict",
          `allocation effect ${record.acquire_effect_key} already exists with different immutable input`,
        );
      return byEffect;
    }
    const live = this.findLiveAllocation(record.consumer_kind, record.consumer_id, record.generation);
    if (live)
      throw new EcfError(
        "conflict",
        `live allocation ${live.allocation_id} already owns ${record.consumer_id} generation ${record.generation}`,
      );
    throw new EcfError(
      "internal",
      `allocation intent insert failed without a discoverable conflicting row: ${record.allocation_id}`,
    );
  }
  getAllocation(allocationId: string): AllocationRecord | undefined {
    const row = this.uow.get(`SELECT * FROM allocations WHERE allocation_id = ?`, allocationId);
    return row ? rowToAllocation(row) : undefined;
  }
  findLiveAllocation(
    consumerKind: "environment",
    consumerId: string,
    generation: number,
  ): AllocationRecord | undefined {
    const row = this.uow.get(
      `SELECT * FROM allocations WHERE consumer_kind = ? AND consumer_id = ? AND generation = ? AND state IN ('intent','live','releasing','ambiguous') ORDER BY created_at ASC, allocation_id ASC LIMIT 1`,
      consumerKind,
      consumerId,
      generation,
    );
    return row ? rowToAllocation(row) : undefined;
  }
  findAllocationByAcquireEffect(
    consumerKind: "environment",
    consumerId: string,
    generation: number,
    acquireEffectKey: string,
  ): AllocationRecord | undefined {
    const row = this.uow.get(
      `SELECT * FROM allocations WHERE consumer_kind = ? AND consumer_id = ? AND generation = ? AND acquire_effect_key = ? LIMIT 1`,
      consumerKind,
      consumerId,
      generation,
      acquireEffectKey,
    );
    return row ? rowToAllocation(row) : undefined;
  }
  updateAllocation(
    allocationId: string,
    patch: Partial<AllocationRecord>,
    updatedAt?: Timestamp,
  ): AllocationRecord | undefined {
    const sets: string[] = [];
    const params: Bind[] = [];
    const setStr = (col: string, v: string | null | undefined) => {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        params.push(v);
      }
    };
    const setNum = (col: string, v: number | null | undefined) => {
      if (v !== undefined) {
        sets.push(`${col} = ?`);
        params.push(v);
      }
    };
    if (patch.owner_id !== undefined) setStr("owner_id", patch.owner_id);
    if (patch.resource_kind !== undefined) setStr("resource_kind", patch.resource_kind);
    if (patch.node_id !== undefined) setStr("node_id", patch.node_id);
    if (patch.cpu !== undefined) setNum("cpu", patch.cpu);
    if (patch.memory_gib !== undefined) setNum("memory_gib", patch.memory_gib);
    if (patch.lease_id !== undefined) setStr("lease_id", patch.lease_id);
    if (patch.lease_epoch !== undefined) setNum("lease_epoch", patch.lease_epoch);
    if (patch.state !== undefined) setStr("state", patch.state);
    if (patch.release_effect_key !== undefined) setStr("release_effect_key", patch.release_effect_key);
    if (patch.release_outcome !== undefined) setStr("release_outcome", patch.release_outcome);
    if (patch.last_error !== undefined) setStr("last_error", patch.last_error);
    setStr("updated_at", updatedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    params.push(allocationId);
    const changes = this.uow.run(`UPDATE allocations SET ${sets.join(", ")} WHERE allocation_id = ?`, ...params);
    return changes > 0 ? this.getAllocation(allocationId) : undefined;
  }
  listLiveAllocations(consumerKind?: "environment"): AllocationRecord[] {
    if (consumerKind)
      return this.uow.all(
        `SELECT * FROM allocations WHERE consumer_kind = ? AND state IN ('intent','live','releasing','ambiguous') ORDER BY created_at ASC, allocation_id ASC`,
        consumerKind,
      ).map(rowToAllocation);
    return this.uow.all(
      `SELECT * FROM allocations WHERE state IN ('intent','live','releasing','ambiguous') ORDER BY created_at ASC, allocation_id ASC`,
    ).map(rowToAllocation);
  }
}

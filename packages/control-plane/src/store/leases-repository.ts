/**
 * LeaseRepository (T10) — the leases aggregate plus ALLOC001 durable
 * environment ownership (allocations). All statements route through the
 * shared Unit of Work; this module holds no handle and no transaction.
 */
import { EcfError } from "@ecf/contracts";
import type { Timestamp } from "@ecf/contracts";
import { rowToAllocation, rowToLease } from "./row-codecs.ts";
import type { AllocationRecord, LeaseRecord } from "./records.ts";
import type {
  LeaseFilter,
  LeaseHistoryEntry,
  LeaseHistoryPage,
  LeaseHistoryQuery,
  LeasePage,
  LeasePageQuery,
  LeaseTerminalArchiveInput,
  LeaseTerminalArchiveResult,
} from "./store-contract.ts";
import { StoreUnitOfWork, b } from "./unit-of-work.ts";
import type { Bind, Row } from "./unit-of-work.ts";

/** Default bounded page for listLeasesPage/listLeaseHistoryPage (B02 #647). */
export const LEASE_PAGE_DEFAULT_LIMIT = 500;
/** Hard ceiling for an explicit page limit; larger requests are clamped. */
export const LEASE_PAGE_MAX_LIMIT = 2000;

/** Clamp an explicit (possibly garbage) page limit into [1, LEASE_PAGE_MAX_LIMIT]. */
export function clampLeasePageLimit(limit?: number): number {
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) return LEASE_PAGE_DEFAULT_LIMIT;
  return Math.min(limit, LEASE_PAGE_MAX_LIMIT);
}

export class LeaseRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }
  // -- leases ---------------------------------------------------------------

  insertLease(lease: LeaseRecord): void {
    this.uow.run(
      `INSERT INTO leases (lease_id, tenant, epoch, provider, account, resource_class, resource_id, region, zone, isolation, enforcement, billing, state, expires_at, idle_until, interruptible, idempotency_key, ttl_seconds, node_image_json, offer_json, created_at, updated_at, last_error, deployment, purpose, cell_id, cell_config_revision, worker_launch_plan_revision, worker_launch_plan_digest, worker_launch_plan_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
      lease.cell_id ?? null,
      lease.cell_config_revision ?? null,
      lease.worker_launch_plan_revision ?? null,
      lease.worker_launch_plan_digest ?? null,
      lease.worker_launch_plan == null ? null : JSON.stringify(lease.worker_launch_plan),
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
  /**
   * B02 (#647): stable keyset page over the leases table. Same filter and
   * ordering semantics as listLeases (created_at ASC, lease_id ASC); the SQL
   * LIMIT is unconditional so no caller can pull the full history in one call.
   */
  listLeasesPage(query: LeasePageQuery = {}): LeasePage {
    const limit = clampLeasePageLimit(query.limit);
    const { where, params } = leaseFilterWhere(query.filter);
    const cursor = decodeLeaseCursor(query.cursor);
    if (cursor) {
      where.push(`(created_at > ? OR (created_at = ? AND lease_id > ?))`);
      params.push(cursor.created_at, cursor.created_at, cursor.lease_id);
    }
    // one extra row decides has_more without a second COUNT query
    const rows = this.uow.all(
      `SELECT * FROM leases ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, lease_id ASC LIMIT ?`,
      ...params,
      limit + 1,
    );
    const hasMore = rows.length > limit;
    const items = (hasMore ? rows.slice(0, limit) : rows).map(rowToLease);
    const last = items[items.length - 1];
    return {
      items,
      next_cursor: hasMore && last ? encodeLeaseCursor(last.created_at, last.lease_id) : null,
      has_more: hasMore,
    };
  }

  /**
   * B02 (#647): paged audit cursor over TERMINAL woodpecker leases — hot rows
   * (Released/Failed/Lost, not yet GC'd) UNION the archive — one continuous
   * (created_at, lease_id) stream. Live states are never returned.
   */
  listLeaseHistoryPage(query: LeaseHistoryQuery = {}): LeaseHistoryPage {
    const limit = clampLeasePageLimit(query.limit);
    const cursor = decodeLeaseCursor(query.cursor);
    const whereHot = [`l.state IN ('Released','Failed','Lost')`];
    const params: Bind[] = [];
    if (query.purpose !== undefined) {
      whereHot.push(`l.purpose = ?`);
      params.push(query.purpose);
    }
    if (cursor) {
      whereHot.push(`(l.created_at > ? OR (l.created_at = ? AND l.lease_id > ?))`);
      params.push(cursor.created_at, cursor.created_at, cursor.lease_id);
    }
    const whereArch = [`1=1`];
    const archParams: Bind[] = [];
    if (query.purpose !== undefined) {
      whereArch.push(`a.purpose = ?`);
      archParams.push(query.purpose);
    }
    if (cursor) {
      whereArch.push(`(a.created_at > ? OR (a.created_at = ? AND a.lease_id > ?))`);
      archParams.push(cursor.created_at, cursor.created_at, cursor.lease_id);
    }
    const sql = `
      SELECT l.*, NULL AS agent_name, NULL AS archived_at
        FROM leases l WHERE ${whereHot.join(" AND ")}
      UNION ALL
      SELECT a.* FROM lease_terminal_archive a WHERE ${whereArch.join(" AND ")}
      ORDER BY created_at ASC, lease_id ASC
      LIMIT ?`;
    const rows = this.uow.all(sql, ...params, ...archParams, limit + 1);
    const hasMore = rows.length > limit;
    const items: LeaseHistoryEntry[] = (hasMore ? rows.slice(0, limit) : rows).map((row) => ({
      lease: rowToLease(row),
      agent_name: strOrNullColumn(row, "agent_name"),
      archived_at: strOrNullColumn(row, "archived_at"),
    }));
    const last = items[items.length - 1];
    return {
      items,
      next_cursor: hasMore && last ? encodeLeaseCursor(last.lease.created_at, last.lease.lease_id) : null,
      has_more: hasMore,
    };
  }

  /**
   * B02 (#647) retention GC: in ONE transaction copy contracts-terminal
   * (Released) rows of `purpose` older than the cutoff into lease_terminal_archive
   * (freezing the woodpecker agent_name for audit) and delete them from the hot
   * table together with their woodpecker side rows (release() short-circuits on
   * Released, so the side row has no remaining functional reader). Rows that can
   * still transition (Failed/Lost/…) and every live/idempotency state stay put.
   */
  archiveTerminalLeases(input: LeaseTerminalArchiveInput): LeaseTerminalArchiveResult {
    if (!Number.isInteger(input.maxRows) || input.maxRows < 1) {
      throw new EcfError("validation", `archiveTerminalLeases: maxRows must be a positive integer, got ${String(input.maxRows)}`);
    }
    return this.uow.immediate(() => {
      const candidates = this.uow.all(
        `SELECT * FROM leases WHERE purpose = ? AND state = 'Released' AND updated_at <= ? ORDER BY updated_at ASC, lease_id ASC LIMIT ?`,
        input.purpose,
        input.olderThanUpdatedAt,
        input.maxRows,
      );
      if (candidates.length === 0) return { archived: 0 };
      const insert = this.uow.prepare(
        `INSERT INTO lease_terminal_archive (
           lease_id, tenant, epoch, provider, account, resource_class, resource_id, region, zone,
           isolation, enforcement, billing, state, expires_at, idle_until, interruptible,
           idempotency_key, ttl_seconds, node_image_json, offer_json, created_at, updated_at,
           last_error, deployment, purpose, cell_id, cell_config_revision, worker_launch_plan_revision,
           worker_launch_plan_digest, worker_launch_plan_json, agent_name, archived_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );
      for (const row of candidates) {
        const wp = this.uow.get(`SELECT agent_name FROM woodpecker_leases WHERE lease_id = ?`, bindCol(row["lease_id"]));
        insert.run(
          bindCol(row["lease_id"]), bindCol(row["tenant"]), bindCol(row["epoch"]), bindCol(row["provider"]), bindCol(row["account"]), bindCol(row["resource_class"]),
          bindCol(row["resource_id"]), bindCol(row["region"]), bindCol(row["zone"]), bindCol(row["isolation"]),
          bindCol(row["enforcement"]), bindCol(row["billing"]), bindCol(row["state"]), bindCol(row["expires_at"]), bindCol(row["idle_until"]),
          bindCol(row["interruptible"]), bindCol(row["idempotency_key"]), bindCol(row["ttl_seconds"]), bindCol(row["node_image_json"]),
          bindCol(row["offer_json"]), bindCol(row["created_at"]), bindCol(row["updated_at"]), bindCol(row["last_error"]),
          bindCol(row["deployment"]), bindCol(row["purpose"]),
          bindCol(row["cell_id"]), bindCol(row["cell_config_revision"]),
          bindCol(row["worker_launch_plan_revision"]), bindCol(row["worker_launch_plan_digest"]),
          bindCol(row["worker_launch_plan_json"]), bindCol(wp?.["agent_name"] ?? null), input.archivedAt,
        );
      }
      const ids = candidates.map((row) => String(row["lease_id"]));
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        const marks = chunk.map(() => "?").join(",");
        const delLeases = this.uow.run(`DELETE FROM leases WHERE lease_id IN (${marks})`, ...chunk);
        const delSide = this.uow.run(`DELETE FROM woodpecker_leases WHERE lease_id IN (${marks})`, ...chunk);
        if (delLeases !== chunk.length) {
          throw new EcfError("internal", `archiveTerminalLeases: expected ${chunk.length} hot-row deletes, got ${delLeases}`);
        }
        // side rows are optional (elastic leases may legitimately miss them in
        // failure paths); assert only that we never delete more than archived
        if (delSide > chunk.length) {
          throw new EcfError("internal", `archiveTerminalLeases: side-row deletes ${delSide} exceed archived rows ${chunk.length}`);
        }
      }
      return { archived: candidates.length };
    });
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
    if (patch.cell_id !== undefined || patch.cell_config_revision !== undefined ||
        patch.worker_launch_plan_revision !== undefined || patch.worker_launch_plan_digest !== undefined ||
        patch.worker_launch_plan !== undefined) {
      throw new EcfError("conflict", "per-lease Cell launch-plan snapshot is immutable after write-ahead insert");
    }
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

// -- B02 (#647) page/cursor helpers -----------------------------------------

function leaseFilterWhere(filter: LeaseFilter | undefined): { where: string[]; params: Bind[] } {
  const where: string[] = [];
  const params: Bind[] = [];
  const states = filter?.states ?? (filter?.state ? [filter.state] : undefined);
  if (states !== undefined) {
    where.push(`state IN (${states.map(() => "?").join(",")})`);
    params.push(...states);
  }
  if (filter?.tenant !== undefined) {
    where.push(`tenant = ?`);
    params.push(filter.tenant);
  }
  if (filter?.purpose !== undefined) {
    where.push(`purpose = ?`);
    params.push(filter.purpose);
  }
  return { where, params };
}

interface LeaseCursor {
  created_at: string;
  lease_id: string;
}

/** Opaque keyset cursor: base64url(JSON {c,l}) with typed rejection of garbage. */
function encodeLeaseCursor(createdAt: string, leaseId: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt, l: leaseId }), "utf8").toString("base64url");
}

function decodeLeaseCursor(cursor: string | null | undefined): LeaseCursor | null {
  if (cursor == null || cursor === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new EcfError("validation", "invalid lease page cursor");
  }
  const c = (raw as { c?: unknown; l?: unknown }) ?? {};
  if (typeof c.c !== "string" || typeof c.l !== "string" || c.c === "" || c.l === "") {
    throw new EcfError("validation", "invalid lease page cursor");
  }
  return { created_at: c.c, lease_id: c.l };
}

function strOrNullColumn(row: Row, key: string): string | null {
  const v = row[key];
  return typeof v === "string" ? v : null;
}

/** Coerce a raw sqlite row value into a bind parameter (B02 GC archive insert). */
function bindCol(v: unknown): Bind {
  if (v == null) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number") return v;
  return String(v);
}

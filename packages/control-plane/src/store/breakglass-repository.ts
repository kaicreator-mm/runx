/**
 * BreakGlassRepository (T10) — D001 break-glass SSH ownership rows. The
 * atomic single-live claim (BEGIN IMMEDIATE) executes on the shared Unit of
 * Work; this module holds no handle and issues no transaction statements.
 */
import { EcfError } from "@ecf/contracts";
import type { Timestamp } from "@ecf/contracts";
import { rowToBreakGlass } from "./row-codecs.ts";
import type { BreakGlassObservedAllocation, BreakGlassRecord, BreakGlassState } from "./records.ts";
import { StoreUnitOfWork } from "./unit-of-work.ts";
import type { Bind, Row } from "./unit-of-work.ts";

export class BreakGlassRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }
  // -- break-glass SSH ownership (D001) ---------------------------------------

  createBreakGlassIntent(record: BreakGlassRecord): void {
    const existing = this.getBreakGlassByOperation(record.operation_id);
    if (existing) {
      // Identity columns must match byte-for-byte; any drift is a rebind attempt.
      const same =
        existing.deployment === record.deployment &&
        existing.provider === record.provider &&
        existing.region === record.region &&
        existing.lease_id === record.lease_id &&
        existing.instance_id === record.instance_id &&
        existing.ssh_port === record.ssh_port &&
        existing.source_cidr === record.source_cidr;
      if (!same)
        throw new EcfError(
          "conflict",
          `break-glass operation ${record.operation_id} already exists with different content (D001 fail-closed)`,
        );
      return;
    }
    this.insertBreakGlassRow(record);
  }
  private insertBreakGlassRow(record: BreakGlassRecord): void {
    this.uow.run(
      `INSERT INTO breakglass_ssh (operation_id, deployment, provider, region, lease_id, instance_id, ssh_port, source_cidr, provider_identity, allocation_id, public_ip, ownership_source, state, last_error, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      record.operation_id,
      record.deployment,
      record.provider,
      record.region,
      record.lease_id,
      record.instance_id,
      record.ssh_port,
      record.source_cidr,
      record.provider_identity ?? null,
      record.allocation_id ?? null,
      record.public_ip ?? null,
      record.ownership_source,
      record.state,
      record.last_error ?? null,
      record.created_at,
      record.updated_at,
    );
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
    // BEGIN IMMEDIATE takes the write lock up front, so find-live + generation
    // read + intent insert is one atomic step even across processes sharing
    // the SQLite file — two racing openers converge on one record (P1-06).
    this.uow.beginImmediate();
    try {
      const live = this.findLiveBreakGlassByTarget(input.deployment, input.provider, input.leaseId, input.instanceId);
      if (live) {
        if (live.region !== input.region)
          throw new EcfError(
            "conflict",
            `break-glass 目标 ${input.instanceId} 的持久化记录绑定 region ${live.region}，拒绝以 ${input.region} 重开/漂移（D001 fail-closed）`,
          );
        // #77: source CIDR is part of the durable open intent just like region.
        // A retry/resume may reuse the same operation only when the requested
        // network exposure is byte-for-byte identical; fail before provider I/O.
        if (live.source_cidr !== input.sourceCidr)
          throw new EcfError(
            "conflict",
            `break-glass 目标 ${input.instanceId} 的持久化记录绑定 source_cidr ${live.source_cidr}，拒绝以 ${input.sourceCidr} 重开/漂移（D001 fail-closed）`,
          );
        this.uow.commit();
        return live;
      }
      const generation =
        this.listBreakGlassByTarget(input.deployment, input.provider, input.leaseId, input.instanceId).length + 1;
      const record: BreakGlassRecord = {
        operation_id: input.operationIdForGeneration(generation),
        deployment: input.deployment,
        provider: input.provider,
        region: input.region,
        lease_id: input.leaseId,
        instance_id: input.instanceId,
        ssh_port: input.sshPort,
        source_cidr: input.sourceCidr,
        provider_identity: null,
        allocation_id: null,
        public_ip: null,
        ownership_source: "ecf_allocated",
        state: "requested",
        last_error: null,
        created_at: input.createdAt,
        updated_at: input.createdAt,
      };
      const existing = this.getBreakGlassByOperation(record.operation_id);
      if (existing) {
        if (existing.state === "released")
          throw new EcfError(
            "conflict",
            `break-glass operation ${record.operation_id} already exists in terminal state; refusing to reuse the identity (D001 fail-closed)`,
          );
        this.uow.commit();
        return existing;
      }
      this.insertBreakGlassRow(record);
      this.uow.commit();
      return record;
    } catch (err) {
      this.uow.rollbackQuietly();
      throw err;
    }
  }
  getBreakGlassByOperation(operationId: string): BreakGlassRecord | undefined {
    const row = this.uow.get(`SELECT * FROM breakglass_ssh WHERE operation_id = ?`, operationId);
    return row ? rowToBreakGlass(row) : undefined;
  }
  findLiveBreakGlassByTarget(
    deployment: string,
    provider: string,
    leaseId: string,
    instanceId: string,
  ): BreakGlassRecord | undefined {
    const row = this.uow.get(
      `SELECT * FROM breakglass_ssh WHERE deployment = ? AND provider = ? AND lease_id = ? AND instance_id = ? AND state != 'released' ORDER BY created_at DESC, operation_id DESC LIMIT 1`,
      deployment,
      provider,
      leaseId,
      instanceId,
    );
    return row ? rowToBreakGlass(row) : undefined;
  }
  listBreakGlassByTarget(
    deployment: string,
    provider: string,
    leaseId: string,
    instanceId: string,
  ): BreakGlassRecord[] {
    return this.uow.all(
      `SELECT * FROM breakglass_ssh WHERE deployment = ? AND provider = ? AND lease_id = ? AND instance_id = ? ORDER BY created_at ASC, operation_id ASC`,
      deployment,
      provider,
      leaseId,
      instanceId,
    ).map(rowToBreakGlass);
  }
  updateBreakGlassObservedAllocation(
    operationId: string,
    observed: BreakGlassObservedAllocation,
    at?: Timestamp,
  ): BreakGlassRecord {
    const current = this.getBreakGlassByOperation(operationId);
    if (!current) throw new EcfError("not_found", `break-glass operation ${operationId} has no durable record`);
    if (
      observed.allocationId != null &&
      current.allocation_id != null &&
      current.allocation_id !== observed.allocationId
    )
      throw new EcfError(
        "conflict",
        `break-glass operation ${operationId} is bound to allocation ${current.allocation_id}; refusing to rebind to ${observed.allocationId}`,
      );
    if (
      observed.providerIdentity != null &&
      current.provider_identity != null &&
      current.provider_identity !== observed.providerIdentity
    )
      throw new EcfError(
        "conflict",
        `break-glass operation ${operationId} is bound to provider identity ${current.provider_identity}; refusing to rebind to ${observed.providerIdentity}`,
      );
    const sets: string[] = [];
    const params: Bind[] = [];
    if (observed.allocationId != null) {
      sets.push("allocation_id = ?");
      params.push(observed.allocationId);
    }
    if (observed.publicIp != null) {
      sets.push("public_ip = ?");
      params.push(observed.publicIp);
    }
    if (observed.providerIdentity != null) {
      sets.push("provider_identity = ?");
      params.push(observed.providerIdentity);
    }
    if (sets.length === 0) return current;
    sets.push("updated_at = ?");
    params.push(at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    params.push(operationId);
    this.uow.run(`UPDATE breakglass_ssh SET ${sets.join(", ")} WHERE operation_id = ?`, ...params);
    return this.getBreakGlassByOperation(operationId) as BreakGlassRecord;
  }
  updateBreakGlassState(
    operationId: string,
    state: BreakGlassState,
    lastError?: string | null,
    at?: Timestamp,
  ): BreakGlassRecord {
    // Compare-and-set (D001 review P1-06): 'released' is terminal (only the
    // idempotent released → released re-set is accepted) and a 'releasing'
    // record (close in flight) may not be driven back into an open state — a
    // raced open must fail closed instead of overrunning the close.
    const changes = this.uow.run(
      `UPDATE breakglass_ssh SET state = ?, last_error = ?, updated_at = ? WHERE operation_id = ? AND (state = ? OR (state != 'released' AND NOT (state = 'releasing' AND ? NOT IN ('releasing', 'released', 'error'))))`,
      state,
      lastError !== undefined ? lastError : null,
      at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      operationId,
      state,
      state,
    );
    if (changes === 0) {
      const current = this.getBreakGlassByOperation(operationId);
      if (!current) throw new EcfError("not_found", `break-glass operation ${operationId} has no durable record`);
      if (current.state === "released")
        throw new EcfError(
          "conflict",
          `break-glass operation ${operationId} is terminal 'released'; refusing transition to '${state}' (D001 fail-closed)`,
        );
      if (current.state === "releasing")
        throw new EcfError(
          "conflict",
          `break-glass operation ${operationId} is 'releasing' (close in flight); refusing open-side transition to '${state}' (D001 fail-closed)`,
        );
      throw new EcfError("internal", `break-glass state transition ${current.state} -> ${state} was rejected`);
    }
    return this.getBreakGlassByOperation(operationId) as BreakGlassRecord;
  }
  reactivateBreakGlassAfterRacedRelease(
    operationId: string,
    observed: { allocationId: string; providerIdentity?: string | null; publicIp?: string | null },
    reason: string,
    at?: Timestamp,
  ): BreakGlassRecord {
    const current = this.getBreakGlassByOperation(operationId);
    if (!current) throw new EcfError("not_found", `break-glass operation ${operationId} has no durable record`);
    if (current.state !== "released")
      throw new EcfError(
        "conflict",
        `break-glass operation ${operationId} is '${current.state}', not terminal 'released'; raced-release reactivation does not apply`,
      );
    if (current.allocation_id != null && current.allocation_id !== observed.allocationId)
      throw new EcfError(
        "conflict",
        `break-glass operation ${operationId} is bound to allocation ${current.allocation_id}; refusing to rebind to ${observed.allocationId}`,
      );
    const ts = at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    this.uow.run(
      `UPDATE breakglass_ssh SET state = 'error', allocation_id = ?, public_ip = COALESCE(?, public_ip), provider_identity = COALESCE(?, provider_identity), last_error = ?, updated_at = ? WHERE operation_id = ?`,
      observed.allocationId,
      observed.publicIp ?? null,
      observed.providerIdentity ?? null,
      reason,
      ts,
      operationId,
    );
    return this.getBreakGlassByOperation(operationId) as BreakGlassRecord;
  }
  listNonterminalBreakGlass(): BreakGlassRecord[] {
    return this.uow.all(
      `SELECT * FROM breakglass_ssh WHERE state != 'released' ORDER BY created_at ASC, operation_id ASC`,
    ).map(rowToBreakGlass);
  }

}

/**
 * EnforcementRepository (T10) — N002 enforcement bindings (per-job network
 * enforcement state). All statements route through the shared Unit of Work;
 * this module holds no handle and no transaction.
 */
import { EcfError } from "@ecf/contracts";
import type { Timestamp } from "@ecf/contracts";
import { rowToEnforcementBinding } from "./row-codecs.ts";
import type { EnforcementBindingRecord, EnforcementBindingStatus } from "./records.ts";
import { StoreUnitOfWork } from "./unit-of-work.ts";
import type { Bind, Row } from "./unit-of-work.ts";

export class EnforcementRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }
  // -- enforcement bindings (N002 F1) -----------------------------------------

  private insertEnforcementBindingRow(record: EnforcementBindingRecord): void {
    this.uow.run(
      `INSERT INTO enforcement_bindings (job_id, lease_id, epoch, policy_revision, enforcer_id, enforcer_revision, netns_name, veth_host, veth_job, job_addr_cidr, job_gateway, status, last_reason, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      record.job_id,
      record.lease_id,
      record.epoch,
      record.policy_revision,
      record.enforcer_id,
      record.enforcer_revision,
      record.netns_name,
      record.veth_host,
      record.veth_job,
      record.job_addr_cidr,
      record.job_gateway,
      record.status,
      record.last_reason,
      record.created_at,
      record.updated_at,
    );
  }
  upsertEnforcementBinding(record: EnforcementBindingRecord): void {
    const existing = this.getEnforcementBinding(record.job_id, record.lease_id, record.epoch);
    if (existing) {
      // Identity columns must match byte-for-byte; any drift is a rebind of an
      // existing gate to different enforcement content — fail closed.
      const same =
        existing.policy_revision === record.policy_revision &&
        existing.enforcer_id === record.enforcer_id &&
        existing.enforcer_revision === record.enforcer_revision &&
        existing.netns_name === record.netns_name &&
        existing.veth_host === record.veth_host &&
        existing.veth_job === record.veth_job &&
        existing.job_addr_cidr === record.job_addr_cidr &&
        existing.job_gateway === record.job_gateway;
      if (!same)
        throw new EcfError(
          "conflict",
          `enforcement binding ${record.job_id}/${record.lease_id}/${record.epoch} already exists with different enforcement content (N002 fail-closed)`,
        );
      if (existing.status === record.status) return;
      this.transitionEnforcementBinding(
        record.job_id,
        record.lease_id,
        record.epoch,
        record.status,
        record.last_reason,
        record.updated_at,
      );
      return;
    }
    this.insertEnforcementBindingRow(record);
  }
  getEnforcementBinding(jobId: string, leaseId: string, epoch: number): EnforcementBindingRecord | undefined {
    const row = this.uow.get(
      `SELECT * FROM enforcement_bindings WHERE job_id = ? AND lease_id = ? AND epoch = ?`,
      jobId,
      leaseId,
      epoch,
    );
    return row ? rowToEnforcementBinding(row) : undefined;
  }
  findLiveEnforcementBinding(jobId: string): EnforcementBindingRecord | undefined {
    const row = this.uow.get(
      `SELECT * FROM enforcement_bindings WHERE job_id = ? AND status IN ('installing','ready') ORDER BY epoch DESC LIMIT 1`,
      jobId,
    );
    return row ? rowToEnforcementBinding(row) : undefined;
  }
  listLiveEnforcementBindings(leaseId: string): EnforcementBindingRecord[] {
    return this.uow.all(
      `SELECT * FROM enforcement_bindings WHERE lease_id = ? AND status IN ('installing','ready') ORDER BY job_id ASC, epoch ASC`,
      leaseId,
    ).map(rowToEnforcementBinding);
  }
  transitionEnforcementBinding(
    jobId: string,
    leaseId: string,
    epoch: number,
    status: EnforcementBindingStatus,
    reason?: string | null,
    at?: Timestamp,
  ): EnforcementBindingRecord {
    const ALLOWED: Record<EnforcementBindingStatus, readonly EnforcementBindingStatus[]> = {
      installing: ["ready", "failed", "unavailable"],
      ready: ["stale", "failed"],
      unavailable: ["failed"],
      stale: ["failed"],
      failed: ["failed"],
    };
    const current = this.getEnforcementBinding(jobId, leaseId, epoch);
    if (!current) throw new EcfError("not_found", `no enforcement binding for ${jobId}/${leaseId}/${epoch}`);
    if (current.status === status) {
      // idempotent re-set — but still record WHY (reconciliation evidence)
      if (reason != null)
        this.uow.run(
          `UPDATE enforcement_bindings SET last_reason = ?, updated_at = ? WHERE job_id = ? AND lease_id = ? AND epoch = ?`,
          reason,
          at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
          jobId,
          leaseId,
          epoch,
        );
      return this.getEnforcementBinding(jobId, leaseId, epoch) as EnforcementBindingRecord;
    }
    if (!ALLOWED[current.status].includes(status))
      throw new EcfError(
        "conflict",
        `enforcement binding ${jobId}/${leaseId}/${epoch}: illegal transition ${current.status} -> ${status} (N002 fail-closed)`,
      );
    const ts = at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    this.uow.run(
      `UPDATE enforcement_bindings SET status = ?, last_reason = COALESCE(?, last_reason), updated_at = ? WHERE job_id = ? AND lease_id = ? AND epoch = ?`,
      status,
      reason ?? null,
      ts,
      jobId,
      leaseId,
      epoch,
    );
    return this.getEnforcementBinding(jobId, leaseId, epoch) as EnforcementBindingRecord;
  }
  markLeaseEnforcementBindingsStale(leaseId: string, reason: string, at?: Timestamp): number {
    const ts = at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const live = this.listLiveEnforcementBindings(leaseId);
    for (const binding of live) {
      // ready → stale; installing (never admitted) → failed is NOT legal from
      // installing... installing → failed IS legal. Use the CAS per record.
      const target = binding.status === "ready" ? "stale" : "failed";
      this.uow.run(
        `UPDATE enforcement_bindings SET status = ?, last_reason = ?, updated_at = ? WHERE job_id = ? AND lease_id = ? AND epoch = ?`,
        target,
        reason,
        ts,
        binding.job_id,
        leaseId,
        binding.epoch,
      );
    }
    return live.length;
  }

}

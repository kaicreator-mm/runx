/**
 * JobRepository (T10) — the jobs aggregate: job rows, bounded job logs
 * (T06 F-G02: LOG_LIST_DEFAULT_LIMIT/LOG_LIST_MAX_LIMIT/clampLogListLimit),
 * artifacts and placement evidence. All statements route through the shared
 * Unit of Work; this module holds no handle and no transaction.
 */
import type { LogEntry, PlacementDecision, PlacementEvidence, Timestamp } from "@ecf/contracts";
import { rowToArtifact, rowToEvidence, rowToJob, rowToLog } from "./row-codecs.ts";
import type { ArtifactRecord, JobRecord } from "./records.ts";
import type { EvidencePatch, JobFilter } from "./store-contract.ts";
import { StoreUnitOfWork, b } from "./unit-of-work.ts";
import type { Bind, Row } from "./unit-of-work.ts";

// Bounded log reads (T06 F-G02)
// ---------------------------------------------------------------------------

/**
 * Default log page size for listLogs — every read is bounded, including calls
 * that omit `limit` (e.g. the gateway job.logs surface and API calls without
 * an explicit limit). The Admin log view pages forward from here.
 */
export const LOG_LIST_DEFAULT_LIMIT = 200;
/** Hard ceiling for an explicit listLogs limit; larger requests are clamped. */
export const LOG_LIST_MAX_LIMIT = 1000;

/** Clamp an explicit (possibly garbage) limit into [1, LOG_LIST_MAX_LIMIT]. */
export function clampLogListLimit(limit?: number): number {
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) return LOG_LIST_DEFAULT_LIMIT;
  return Math.min(limit, LOG_LIST_MAX_LIMIT);
}

export class JobRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }
  // -- jobs -----------------------------------------------------------------

  insertJob(job: JobRecord): void {
    this.uow.run(
      `INSERT INTO jobs (id, tenant, idempotency_key, state, attempt, lease_id, placement_id, cancel_requested, spec_json, result_json, created_at, updated_at, queued_at, started_at, finished_at, last_error, not_before) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      job.job_id,
      job.spec.job.tenant,
      job.spec.job.idempotency_key,
      job.state,
      job.attempt,
      job.lease_id ?? null,
      job.placement_id ?? null,
      b(job.cancel_requested),
      JSON.stringify(job.spec),
      job.result == null ? null : JSON.stringify(job.result),
      job.created_at,
      job.updated_at,
      job.queued_at ?? null,
      job.started_at ?? null,
      job.finished_at ?? null,
      job.last_error ?? null,
      job.not_before ?? null,
    );
  }
  getJob(jobId: string): JobRecord | undefined {
    const row = this.uow.get(`SELECT * FROM jobs WHERE id = ?`, jobId);
    return row ? rowToJob(row) : undefined;
  }
  getJobByIdempotencyKey(tenant: string, idempotencyKey: string): JobRecord | undefined {
    const row = this.uow.get(`SELECT * FROM jobs WHERE tenant = ? AND idempotency_key = ?`, tenant, idempotencyKey);
    return row ? rowToJob(row) : undefined;
  }
  listJobs(filter: JobFilter = {}): JobRecord[] {
    const where: string[] = [];
    const params: Bind[] = [];
    if (filter.state !== undefined) {
      const states = Array.isArray(filter.state) ? filter.state : [filter.state];
      where.push(`state IN (${states.map(() => "?").join(",")})`);
      params.push(...states);
    }
    if (filter.tenant !== undefined) {
      where.push(`tenant = ?`);
      params.push(filter.tenant);
    }
    return this.uow.all(
      `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, id ASC`,
      ...params,
    ).map(rowToJob);
  }
  listJobsByLease(leaseId: string): JobRecord[] {
    return this.uow.all(`SELECT * FROM jobs WHERE lease_id = ? ORDER BY created_at ASC, id ASC`, leaseId).map(rowToJob);
  }
  updateJob(jobId: string, patch: Partial<JobRecord>, updatedAt?: Timestamp): JobRecord | undefined {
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
    if (patch.state !== undefined) setStr("state", patch.state);
    if (patch.attempt !== undefined) setNum("attempt", patch.attempt);
    if (patch.lease_id !== undefined) setStr("lease_id", patch.lease_id);
    if (patch.placement_id !== undefined) setStr("placement_id", patch.placement_id);
    if (patch.cancel_requested !== undefined) setNum("cancel_requested", patch.cancel_requested ? 1 : 0);
    if (patch.spec !== undefined) setStr("spec_json", JSON.stringify(patch.spec));
    if (patch.result !== undefined) setStr("result_json", patch.result == null ? null : JSON.stringify(patch.result));
    if (patch.queued_at !== undefined) setStr("queued_at", patch.queued_at);
    if (patch.started_at !== undefined) setStr("started_at", patch.started_at);
    if (patch.finished_at !== undefined) setStr("finished_at", patch.finished_at);
    if (patch.last_error !== undefined) setStr("last_error", patch.last_error);
    if (patch.not_before !== undefined) setStr("not_before", patch.not_before);
    setStr("updated_at", updatedAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    params.push(jobId);
    const changes = this.uow.run(`UPDATE jobs SET ${sets.join(", ")} WHERE id = ?`, ...params);
    return changes > 0 ? this.getJob(jobId) : undefined;
  }

  // -- artifacts --------------------------------------------------------------
  insertLog(entry: LogEntry): boolean {
    return (
      this.uow.run(
        `INSERT OR IGNORE INTO jobs_logs (job_id, seq, stream, text, at) VALUES (?,?,?,?,?)`,
        entry.job_id,
        entry.seq,
        entry.stream,
        entry.text,
        entry.at,
      ) > 0
    );
  }
  listLogs(jobId: string, afterSeq?: number, limit?: number): LogEntry[] {
    // T06 F-G02: every read is a bounded page — SQL LIMIT is unconditional so
    // no caller (Admin pagination included) can pull the full history.
    const bounded = clampLogListLimit(limit);
    return afterSeq === undefined
      ? this.uow.all(`SELECT * FROM jobs_logs WHERE job_id = ? ORDER BY seq ASC LIMIT ?`, jobId, bounded).map(rowToLog)
      : this.uow.all(`SELECT * FROM jobs_logs WHERE job_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`, jobId, afterSeq, bounded).map(
          rowToLog,
        );
  }
  insertArtifact(artifact: ArtifactRecord): boolean {
    return (
      this.uow.run(
        `INSERT OR IGNORE INTO artifacts (id, job_id, kind, uri, size_bytes, sha256, content_type, created_at) VALUES (?,?,?,?,?,?,?,?)`,
        artifact.id,
        artifact.job_id,
        artifact.kind,
        artifact.uri,
        artifact.size_bytes,
        artifact.sha256,
        artifact.content_type,
        artifact.created_at,
      ) > 0
    );
  }
  listArtifacts(jobId: string): ArtifactRecord[] {
    return this.uow.all(`SELECT * FROM artifacts WHERE job_id = ? ORDER BY created_at ASC, id ASC`, jobId).map(
      rowToArtifact,
    );
  }

  // -- evidence ---------------------------------------------------------------

  insertEvidence(decision: PlacementDecision): void {
    this.uow.run(
      `INSERT OR REPLACE INTO evidence (decision_id, job_id, payload_json, acquire_result_json, lease_id, runtime_cache_hit, usage_json, cost_json, outcome_state, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      decision.decision_id,
      decision.job_id,
      JSON.stringify(decision),
      null,
      null,
      null,
      null,
      null,
      null,
      decision.at,
    );
  }
  updateEvidence(decisionId: string, patch: EvidencePatch): void {
    const sets: string[] = [];
    const params: Bind[] = [];
    if (patch.acquire_result !== undefined) {
      sets.push("acquire_result_json = ?");
      params.push(patch.acquire_result == null ? null : JSON.stringify(patch.acquire_result));
    }
    if (patch.lease_id !== undefined) {
      sets.push("lease_id = ?");
      params.push(patch.lease_id);
    }
    if (patch.runtime_cache_hit !== undefined) {
      sets.push("runtime_cache_hit = ?");
      params.push(patch.runtime_cache_hit == null ? null : patch.runtime_cache_hit ? 1 : 0);
    }
    if (patch.usage !== undefined) {
      sets.push("usage_json = ?");
      params.push(patch.usage == null ? null : JSON.stringify(patch.usage));
    }
    if (patch.cost !== undefined) {
      sets.push("cost_json = ?");
      params.push(patch.cost == null ? null : JSON.stringify(patch.cost));
    }
    if (patch.outcome_state !== undefined) {
      sets.push("outcome_state = ?");
      params.push(patch.outcome_state);
    }
    sets.push("updated_at = ?");
    params.push(patch.updated_at ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));
    params.push(decisionId);
    this.uow.run(`UPDATE evidence SET ${sets.join(", ")} WHERE decision_id = ?`, ...params);
  }
  getEvidence(decisionId: string): PlacementEvidence | undefined {
    const row = this.uow.get(`SELECT * FROM evidence WHERE decision_id = ?`, decisionId);
    return row ? rowToEvidence(row) : undefined;
  }
  listEvidenceForJob(jobId: string): PlacementEvidence[] {
    return this.uow.all(
      `SELECT * FROM evidence WHERE job_id = ? ORDER BY json_extract(payload_json, '$.at') ASC, decision_id ASC`,
      jobId,
    ).map(rowToEvidence);
  }
}

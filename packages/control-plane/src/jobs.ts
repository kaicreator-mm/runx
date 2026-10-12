/**
 * JobService — Job API domain logic (§15 lifecycle, §21 M6).
 * State-transition guards use canTransitionJob from contracts; idempotent
 * submission by (tenant, idempotency_key) implements AC8 at the API level.
 * K01 (#274) adds the successor Job-from-Revision admission: typed C01
 * request, atomic Job+binding+reference commit owned by the SqliteStore
 * (L2 §8 A03), replay without redispatch, typed conflicts otherwise.
 */
import { EcfError, canAutoRetry, canTransitionJob, isTerminalJobState, newId } from "@ecf/contracts";
import type {
  Job,
  JobFromRevisionRequest,
  JobResult,
  JobSpec,
  JobState,
  Timestamp,
} from "@ecf/contracts";
import { defaultClock, addSeconds } from "./config.ts";
import type { Clock } from "./config.ts";
import type { JobFilter, JobRecord, Store } from "./store/sqlite.ts";

export interface SubmitResult {
  job: JobRecord;
  /** False when an existing job with the same (tenant, idempotency_key) was replayed (AC8). */
  created: boolean;
}

export interface SubmitJobForRevisionInput {
  /** Verified principal tenant from the authenticated adapter (never body-asserted). */
  tenant: string;
  /** C01 typed accepted request (parseJobFromRevisionRequest output). */
  request: JobFromRevisionRequest;
}

export interface JobServiceDeps {
  store: Store;
  clock?: Clock;
  /** Backoff base for requeued jobs; multiplied by the attempt number. */
  requeueBackoffSeconds?: number;
}

export class JobService {
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly requeueBackoffSeconds: number;

  constructor(deps: JobServiceDeps) {
    this.store = deps.store;
    this.clock = deps.clock ?? defaultClock;
    this.requeueBackoffSeconds = deps.requeueBackoffSeconds ?? 15;
  }

  /**
   * Submit a job. Idempotency (AC8): a spec whose (tenant, idempotency_key)
   * already exists returns that job unchanged — replays never create twins.
   */
  submit(spec: JobSpec): SubmitResult {
    const tenant = spec.job.tenant;
    const key = spec.job.idempotency_key;
    const existing = this.store.getJobByIdempotencyKey(tenant, key);
    if (existing) return { job: existing, created: false };
    const now = this.clock();
    const job: JobRecord = {
      job_id: newId("job"),
      spec,
      state: "Queued",
      attempt: 1,
      lease_id: null,
      placement_id: null,
      cancel_requested: false,
      created_at: now,
      updated_at: now,
      queued_at: now,
      started_at: null,
      finished_at: null,
      result: null,
      last_error: null,
      not_before: null,
    };
    try {
      this.store.insertJob(job);
    } catch {
      // UNIQUE(tenant, idempotency_key) race: the other writer won; replay it.
      const raced = this.store.getJobByIdempotencyKey(tenant, key);
      if (raced) return { job: raced, created: false };
      throw new EcfError("idempotency_conflict", `duplicate idempotency key ${key} for tenant ${tenant}`);
    }
    return { job, created: true };
  }

  get(jobId: string): JobRecord {
    const job = this.store.getJob(jobId);
    if (!job) throw new EcfError("not_found", `job not found: ${jobId}`);
    return job;
  }

  /**
   * K01 (#274) successor Job-from-Revision admission — thin delegation to the
   * SqliteStore atomic claim (L2 §8 A03): the store re-verifies the READY
   * publication, derives the runtime from stored immutable bytes, recomputes
   * the fingerprint from persisted JobSpec + Revision, and commits Job +
   * binding + one retained reference in a single transaction. Replay returns
   * the SAME Job with created=false and never redispatches; a changed
   * canonical intent under the same key is a typed conflict; a same-key
   * legacy Job without a binding is `unbound_existing`. Reference release has
   * no path here (L2 §9 D-REF-01: disabled in this version).
   */
  submitForRevision(input: SubmitJobForRevisionInput): SubmitResult {
    // Fast-fail existence precheck (no mutation): the authoritative re-read
    // happens again inside the store transaction. A foreign or guessed
    // revision gets the same not-found response (existence hiding).
    const revision = this.store.getRevision(input.request.revision_id);
    if (!revision || revision.tenant !== input.tenant) {
      throw new EcfError("not_found", "runtime revision not found", { revision_id: input.request.revision_id });
    }
    const claim = this.store.claimJobWithReference({
      tenant: input.tenant,
      request: input.request,
      createdAt: this.clock(),
    });
    if (claim.kind === "created") return { job: claim.job, created: true };
    if (claim.kind === "replay") return { job: claim.job, created: false };
    switch (claim.code) {
      case "not_visible":
        throw new EcfError("not_found", "runtime revision not found", {
          revision_id: input.request.revision_id,
          code: claim.code,
        });
      case "unbound_existing":
      case "conflict":
        throw new EcfError("idempotency_conflict", `revision job claim conflict: ${claim.code}`, {
          revision_id: input.request.revision_id,
          code: claim.code,
        });
      case "invalid_revision":
        throw new EcfError("conflict", `revision job claim conflict: ${claim.code}`, {
          revision_id: input.request.revision_id,
          code: claim.code,
        });
      case "unknown_state":
        throw new EcfError("internal", `revision job claim blocked: ${claim.code}`, {
          revision_id: input.request.revision_id,
          code: claim.code,
        });
    }
  }

  maybeGet(jobId: string): JobRecord | undefined {
    return this.store.getJob(jobId);
  }

  list(filter: JobFilter = {}): JobRecord[] {
    return this.store.listJobs(filter);
  }

  /**
   * Guarded transition (§15): persists the new state plus lifecycle
   * timestamps. Illegal transitions throw EcfError("conflict").
   */
  transition(jobId: string, to: JobState, patch: Partial<JobRecord> = {}): JobRecord {
    const job = this.get(jobId);
    if (!canTransitionJob(job.state, to)) {
      throw new EcfError("conflict", `illegal job transition ${job.state} -> ${to}`, { job_id: jobId });
    }
    const now = this.clock();
    const next: Partial<JobRecord> = { ...patch, state: to };
    if (to === "Queued" && next.queued_at === undefined) next.queued_at = now;
    if ((to === "Preparing" || to === "Running") && next.started_at === undefined && !job.started_at) {
      next.started_at = now;
    }
    if (isTerminalJobState(to) && next.finished_at === undefined && !job.finished_at) {
      next.finished_at = now;
    }
    const updated = this.store.updateJob(jobId, next, now);
    if (!updated) throw new EcfError("internal", `job vanished mid-transition: ${jobId}`);
    return updated;
  }

  /** Direct store patch without a state-machine guard (bookkeeping fields). */
  patch(jobId: string, patch: Partial<JobRecord>): JobRecord {
    const updated = this.store.updateJob(jobId, patch, this.clock());
    if (!updated) throw new EcfError("not_found", `job not found: ${jobId}`);
    return updated;
  }

  /**
   * Cancel (§15): Queued/Placing die immediately; once a lease/agent is
   * involved the flag is picked up by the gateway heartbeat path, which turns
   * it into drain → Cancelled (or the lease release does).
   */
  cancel(jobId: string): JobRecord {
    const job = this.get(jobId);
    if (isTerminalJobState(job.state)) return job;
    const now = this.clock();
    if (job.state === "Queued" || job.state === "Placing") {
      this.store.deleteAssignmentsForJob(jobId);
      return this.transition(jobId, "Cancelled", {
        cancel_requested: true,
        result: {
          state: "Cancelled",
          exit_code: null,
          message: "cancelled before placement completed",
          artifacts: [],
          attempts: job.attempt,
          finished_at: now,
        },
      });
    }
    return this.patch(jobId, { cancel_requested: true });
  }

  recordResult(jobId: string, result: JobResult): JobRecord {
    const now = this.clock();
    const updated = this.store.updateJob(jobId, { result, finished_at: result.finished_at ?? now }, now);
    if (!updated) throw new EcfError("not_found", `job not found: ${jobId}`);
    return updated;
  }

  /**
   * §8.4 retry after interruption/requeue: only side_effects none|idempotent
   * may automatically re-run (canAutoRetry); the job becomes a fresh attempt
   * of the same logical job (attempt+1, lease cleared, backoff applied).
   *
   * Note: contracts JOB_TRANSITIONS has no worker-side → Queued edges; the
   * retry semantics of §8.4 take precedence, so this resets the state
   * directly instead of walking the guard. Flagged in the package report.
   */
  requeueForRetry(jobId: string, opts: { notBefore?: Timestamp; reason?: string } = {}): JobRecord {
    const job = this.get(jobId);
    if (isTerminalJobState(job.state)) {
      throw new EcfError("conflict", `cannot requeue terminal job in state ${job.state}`, { job_id: jobId });
    }
    if (!canAutoRetry(job.spec)) {
      // §8.4: external side effects must NEVER be automatically repeated.
      throw new EcfError("conflict", "job has external side effects; automatic retry forbidden (§8.4)", { job_id: jobId });
    }
    const now = this.clock();
    this.store.deleteAssignmentsForJob(jobId);
    const updated = this.store.updateJob(
      jobId,
      {
        state: "Queued",
        attempt: job.attempt + 1,
        lease_id: null,
        queued_at: now,
        not_before: opts.notBefore ?? addSeconds(now, this.requeueBackoffSeconds * (job.attempt + 1)),
        last_error: opts.reason ?? null,
      },
      now,
    );
    if (!updated) throw new EcfError("internal", `job vanished mid-requeue: ${jobId}`);
    return updated;
  }

  /** Requeue after a failed placement round (legal Placing/Acquiring → Queued walk). */
  requeueNoCapacity(jobId: string, reason: string, backoffSeconds?: number): JobRecord {
    const job = this.get(jobId);
    const now = this.clock();
    if (job.state === "Acquiring") this.transition(jobId, "Placing");
    const notBefore = addSeconds(now, backoffSeconds ?? this.requeueBackoffSeconds * job.attempt);
    return this.transition(jobId, "Queued", { not_before: notBefore, lease_id: null, last_error: reason });
  }

  asJob(record: JobRecord): Job {
    const { not_before: _notBefore, ...job } = record;
    return job;
  }
}

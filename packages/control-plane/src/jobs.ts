/**
 * JobService — Job API domain logic (§15 lifecycle, §21 M6).
 * State-transition guards use canTransitionJob from contracts; idempotent
 * submission by (tenant, idempotency_key) implements AC8 at the API level.
 */
import { EcfError, canAutoRetry, canTransitionJob, isTerminalJobState, newId } from "@ecf/contracts";
import { JobSpecSchema, isPublicationReady, sha256Hex, stableStringify } from "@ecf/contracts";
import type { Job, JobResult, JobSpec, JobState, Timestamp } from "@ecf/contracts";
import { defaultClock, addSeconds } from "./config.ts";
import type { Clock } from "./config.ts";
import type {
  JobFilter,
  JobRecord,
  SafeReleaseJobReferenceResult,
  SafeReleaseRetentionProof,
  Store,
} from "./store/sqlite.ts";

export interface SubmitResult {
  job: JobRecord;
  /** False when an existing job with the same (tenant, idempotency_key) was replayed (AC8). */
  created: boolean;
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

  // -- SPIKE_ONLY_NOT_PRODUCTION (#253 U03 research branch) -------------------
  // Owner-coordinated successor admission (R2 §3.2 candidate `submitJobForRevision`)
  // and fenced safe reference release (F251-03 candidate). Research evidence
  // only — NOT an approved production surface; this branch is forbidden to
  // merge. Legacy `submit`, old `POST /v1/jobs` idempotency and wire shapes
  // are untouched; this is a NEW Job construction coordination surface.

  /**
   * Submit a Job bound to a verified READY Revision with Job + owner binding
   * + exactly one consumer reference committed in ONE store transaction.
   * OCI identity is never accepted from the caller: the runtime is derived
   * solely from the stored publication, re-verified inside the transaction.
   * Idempotency: same key + identical canonical accepted input replays the
   * committed Job (created=false); same key + changed revision/spec/limits is
   * a typed conflict with zero new rows; a legacy Job holding the key with no
   * binding is `unbound_existing` (never silently bound).
   */
  submitForRevision(input: SubmitJobForRevisionInput): SubmitResult {
    // Service-level precheck (fast fail, no mutation): the authoritative
    // re-read happens again inside the store transaction.
    const revision = this.store.getRevision(input.revisionId);
    if (!revision || revision.tenant !== input.tenant) {
      // Existence-hiding: a foreign or unknown revision is the same outcome.
      throw new EcfError("not_found", "runtime revision not found", {
        revision_id: input.revisionId,
      });
    }
    if (!isPublicationReady(revision)) {
      throw new EcfError("conflict", "runtime revision is not a complete verified READY publication", {
        revision_id: input.revisionId,
        state: revision.state,
      });
    }
    if (revision.repository == null || revision.manifest_digest == null) {
      throw new EcfError("conflict", "READY revision lacks its immutable publication identity", {
        revision_id: input.revisionId,
      });
    }

    // Build the standard JobSpec from TRUSTED stored publication + normalized
    // execution inputs; schema enforcement happens here (JobSpecSchema.parse).
    const spec: JobSpec = JobSpecSchema.parse({
      job: {
        idempotency_key: input.idempotencyKey,
        tenant: input.tenant,
        source: input.source ?? "revision",
      },
      compute: input.compute,
      runtime: { image: revision.repository, digest: revision.manifest_digest },
      execution: {
        command: input.command,
        timeout_seconds: input.timeoutSeconds,
        side_effects: input.sideEffects,
        env: input.env ?? {},
        workdir: input.workdir ?? null,
      },
    });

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
    const fingerprint = sha256Hex(stableStringify({ revision_id: input.revisionId, spec }));

    const claim = this.store.claimJobWithReference({
      job,
      revisionId: input.revisionId,
      fingerprint,
      expected: {
        tenant: input.tenant,
        repository: revision.repository,
        manifestDigest: revision.manifest_digest,
        platform: revision.platform,
      },
      reference: {
        tenant: input.tenant,
        revision_id: input.revisionId,
        consumer_kind: "job",
        consumer_id: job.job_id,
      },
      createdAt: now,
    });

    if (claim.kind === "created") return { job: claim.job, created: true };
    if (claim.kind === "replay") return { job: claim.job, created: false };
    throw new EcfError(
      claim.code === "fingerprint_mismatch" || claim.code === "revision_mismatch" || claim.code === "unbound_existing"
        ? "idempotency_conflict"
        : "conflict",
      `revision job claim conflict: ${claim.code}`,
      { revision_id: input.revisionId, code: claim.code },
    );
  }

  /**
   * Fenced safe reference release (F251-03 candidate): the store operation
   * re-verifies binding/revision/job/lease/reference state inside one
   * transaction and only releases with terminal Job + free lease + proven
   * retention completion + non-uncertain certainty. Repeat is idempotent.
   */
  releaseRevisionReference(input: {
    tenant: string;
    revisionId: string;
    jobId: string;
    retentionProof: SafeReleaseRetentionProof | null;
  }): SafeReleaseJobReferenceResult {
    return this.store.safeReleaseJobReference(input);
  }
}

export interface SubmitJobForRevisionInput {
  tenant: string;
  revisionId: string;
  idempotencyKey: string;
  command: string[];
  timeoutSeconds: number;
  sideEffects: "none" | "idempotent" | "external";
  /** Schema-enforced on construction; omitted fields take JobSpec defaults. */
  compute: Partial<JobSpec["compute"]>;
  env?: Record<string, string>;
  workdir?: string | null;
  source?: string;
}

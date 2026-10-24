/**
 * AcquireCoordinator (AD-2) — bounded recovery semantics for the recoverable
 * write-ahead lease states (F-C01/F-C02).
 *
 * The write-ahead lease (`Requested → Acquiring → Bound`) stays the single
 * authority. This module owns exactly three things and nothing more:
 *
 * 1. Outcome classification (F-C04): a committed acquire (acquired /
 *    already_exists) without the exact owned resource id is INDETERMINATE,
 *    never success; a transport-level throw is INDETERMINATE (the provider
 *    effect may exist); only caller/config validation errors are definitive.
 * 2. Recovery reruns for jobs left in `Acquiring` (F-C01): the SAME durable
 *    job/lease/epoch/provider token is resumed through the ordinary admission
 *    surface (LeaseManager.acquire / resumeAcquire) — no second lease row, no
 *    second provider effect, no side-channel state machine. Launch material is
 *    rebuilt deterministically from the durable Job + Lease offer via the
 *    injected `launchMaterial` port (the scheduler supplies it).
 * 3. §8.4 settlement for leases that reached a DEFINITIVE failure: auto-retry
 *    specs requeue (a fresh attempt may mint a fresh lease — the failed lease
 *    provably has no effect), external-side-effect specs terminalize.
 *
 * No new durable state, no second idempotency mechanism (forbidden by the
 * task pack): every durable fact lives in the existing Job/Lease rows.
 */
import { EcfError, canAutoRetry, canTransitionJob } from "@ecf/contracts";
import type { AcquireResult, LaunchSpec, Timestamp } from "@ecf/contracts";
import { defaultClock } from "./config.ts";
import type { Clock } from "./config.ts";
import type { JobService } from "./jobs.ts";
import type { LeaseManager } from "./leases.ts";
import type { JobRecord, LeaseRecord, Store } from "./store/sqlite.ts";

/** A committed acquire result carries the exact owned resource id — or nothing. */
export function committedAcquireResourceId(result: AcquireResult): string | null {
  if (result.status !== "acquired" && result.status !== "already_exists") return null;
  const id = result.resource_id?.trim();
  return id ? id : null;
}

/**
 * F-C04 classification of engine.acquire throws: validation errors are
 * caller/config bugs where no provider call was attempted → definitive;
 * everything else (transport, timeouts, SDK faults) is INDETERMINATE because
 * the provider effect may exist — the lease stays recoverable (Acquiring).
 */
export function isDefinitiveAcquireError(err: unknown): boolean {
  return err instanceof EcfError && err.code === "validation";
}

export interface RecoveryOutcome {
  job_id: string;
  lease_id: string;
  result: "resumed" | "pending" | "requeued" | "interrupted" | "skipped";
  reason?: string;
}

export interface AcquireCoordinatorDeps {
  store: Store;
  jobs: JobService;
  leases: LeaseManager;
  clock?: Clock;
  /**
   * Deterministic launch-material rebuild from the durable Job + Lease (+ its
   * pinned offer). Returns null when the lease carries no offer (nothing to
   * resume against — reported as skipped, never re-minted from a new offer).
   */
  launchMaterial: (job: JobRecord, lease: LeaseRecord) => LaunchSpec | null;
}

export class AcquireCoordinator {
  private readonly store: Store;
  private readonly jobs: JobService;
  private readonly leases: LeaseManager;
  private readonly clock: Clock;
  private readonly launchMaterial: AcquireCoordinatorDeps["launchMaterial"];

  constructor(deps: AcquireCoordinatorDeps) {
    this.store = deps.store;
    this.jobs = deps.jobs;
    this.leases = deps.leases;
    this.clock = deps.clock ?? defaultClock;
    this.launchMaterial = deps.launchMaterial;
  }

  /**
   * Recover every job left in `Acquiring` whose job-purpose lease is still in
   * a recoverable state (Requested/Acquiring) or definitively failed. Runs
   * inside the scheduler tick so a resumed lease converges through normal
   * admission — including after a process restart (the coordinator is
   * stateless; the durable rows are the only truth).
   */
  async recoverAcquiringJobs(now?: Timestamp): Promise<RecoveryOutcome[]> {
    const at = now ?? this.clock();
    const outcomes: RecoveryOutcome[] = [];
    for (const job of this.store.listJobs({ state: "Acquiring" })) {
      if (job.cancel_requested) continue; // the cancellation reaper owns it
      if (!job.lease_id) continue; // fixed-pool assignment path (agent gateway owns)
      const lease = this.store.getLease(job.lease_id);
      if (!lease || lease.purpose !== "job") continue;
      if (lease.state === "Bound" || lease.state === "Active") continue; // waiting for its agent — normal
      if (lease.state === "Failed") {
        this.settleDefinitiveFailure(job, lease, at, outcomes);
        continue;
      }
      if (lease.state !== "Requested" && lease.state !== "Acquiring") continue;

      const spec = this.launchMaterial(job, lease);
      if (!spec) {
        outcomes.push({
          job_id: job.job_id,
          lease_id: lease.lease_id,
          result: "skipped",
          reason: "durable lease carries no pinned offer; launch material cannot be rebuilt",
        });
        continue;
      }
      // SAME lease, SAME epoch ⇒ SAME deterministic acquire token (AC8): the
      // provider dedupes, never a second effect.
      const result = lease.state === "Requested"
        ? await this.leases.acquire(lease.lease_id, spec)
        : await this.leases.resumeAcquire(lease.lease_id, spec);
      if (result.status === "retry_later") {
        outcomes.push({
          job_id: job.job_id,
          lease_id: lease.lease_id,
          result: "pending",
          reason: result.message ?? "acquire outcome indeterminate; lease stays recoverable",
        });
        continue;
      }
      if (result.status === "failed") {
        const fresh = this.store.getLease(lease.lease_id);
        if (fresh && fresh.state === "Failed") this.settleDefinitiveFailure(job, fresh, at, outcomes);
        else {
          outcomes.push({ job_id: job.job_id, lease_id: lease.lease_id, result: "pending", reason: result.message ?? undefined });
        }
        continue;
      }
      outcomes.push({ job_id: job.job_id, lease_id: lease.lease_id, result: "resumed" });
    }
    return outcomes;
  }

  /** §8.4: definitive no-effect failure → policy-gated fresh attempt or terminal. */
  private settleDefinitiveFailure(
    job: JobRecord,
    lease: LeaseRecord,
    at: Timestamp,
    outcomes: RecoveryOutcome[],
  ): void {
    if (canAutoRetry(job.spec)) {
      this.jobs.requeueForRetry(job.job_id, {
        reason: `lease ${lease.lease_id}: acquire failed definitively (${lease.last_error ?? "no detail"})`,
      });
      outcomes.push({ job_id: job.job_id, lease_id: lease.lease_id, result: "requeued" });
      return;
    }
    const result = {
      state: "Interrupted" as const,
      exit_code: null,
      message: `lease ${lease.lease_id}: acquire failed definitively (${lease.last_error ?? "no detail"})`,
      artifacts: [],
      attempts: job.attempt,
      finished_at: at,
    };
    if (canTransitionJob(job.state, "Interrupted")) {
      this.jobs.transition(job.job_id, "Interrupted", { result, lease_id: null });
    } else {
      this.jobs.transition(job.job_id, "Failed", { result: { ...result, state: "Failed" }, lease_id: null });
    }
    outcomes.push({ job_id: job.job_id, lease_id: lease.lease_id, result: "interrupted" });
  }
}

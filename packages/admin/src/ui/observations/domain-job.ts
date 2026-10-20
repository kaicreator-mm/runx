/** CQ06B job: mechanically moved pure domain projector (no owner I/O). */
import type { ConsoleObservation, ReadOutcome } from "./types.ts";
import { OWNER_DOMAIN_JOB_SUMMARY } from "./types.ts";
import { projectReadOutcome, observation, provenanceOf, timestampTrust, resolveFreshness, incompleteWindowObservation } from "./core.ts";

// ---------------------------------------------------------------------------
// 概览 — Job summary (modeled on `GET /api/v1/summary` + `cp.listJobs`)
// ---------------------------------------------------------------------------

/** Minimal structural mirror of the legacy `JobLike` rows the admin reads. */
export interface JobSummaryRow {
  job_id?: string;
  state?: string;
}

export interface JobSummaryValue {
  jobs_total: number;
  by_state: Record<string, number>;
}

/**
 * F289-02: the ONLY job-state keys a projection may emit — the frozen CP
 * job state machine vocabulary (contracts/src/job.ts `JobStateSchema`,
 * mirrored here so this leaf module stays import-free). Any other reported
 * state — including attacker-shaped strings like "token=<secret>" — folds
 * into the fixed `other` bucket with its COUNT preserved; an arbitrary
 * source-controlled string can never become an output key. A missing state
 * folds the same way (it previously produced a raw "?" key).
 */
const FROZEN_JOB_STATES: ReadonlySet<string> = new Set([
  "Queued",
  "Placing",
  "Acquiring",
  "Preparing",
  "Running",
  "Collecting",
  "Completed",
  "Failed",
  "Interrupted",
  "Cancelled",
]);
const NON_ENUM_STATE_BUCKET = "other";

export interface JobSummaryProjectionInput {
  tenant: string | null;
  outcome: ReadOutcome<JobSummaryRow[]>;
  now?: Date | string;
  maxAgeSeconds?: number;
}

/** Overview Job counts: failed/denied CP reads are never `jobs_total: 0`. */
export function projectJobSummary(input: JobSummaryProjectionInput): ConsoleObservation<JobSummaryValue | null> {
  const source = "control-plane:/v1/jobs";
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — success reads fail closed to UNKNOWN with the
  // caller expiry preserved; failed reads keep UNAVAILABLE/DENIED.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  if (incomplete && input.outcome.kind === "ok") {
    return incompleteWindowObservation<JobSummaryValue>(
      "overview/jobs",
      OWNER_DOMAIN_JOB_SUMMARY,
      source,
      input.tenant,
      input.outcome.observedAt,
      "owner_api",
    );
  }
  if (input.outcome.kind !== "ok") {
    return projectReadOutcome<JobSummaryRow[]>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source,
      tenant: input.tenant,
      outcome: input.outcome,
      freshness,
    }) as ConsoleObservation<JobSummaryValue | null>;
  }
  const rows = input.outcome.value;
  // F273-04: a successful complete authorized empty read is EMPTY (or STALE
  // past the freshness window), never KNOWN — with the legitimate zero count
  // preserved as data.
  if (rows.length === 0) {
    const emptyValue: JobSummaryValue = { jobs_total: 0, by_state: {} };
    const provenance = provenanceOf(source, input.tenant, input.outcome.observedAt, "owner_api");
    // F284-02: an untrustworthy timestamp fails closed to UNKNOWN (no
    // zero-count value is disclosed from an unverifiable read).
    const trust = timestampTrust(input.outcome.observedAt, freshness);
    if (trust === "untrusted") {
      return observation(
        "overview/jobs",
        OWNER_DOMAIN_JOB_SUMMARY,
        "unknown",
        null,
        "observation timestamp is malformed, non-finite or in the future; untrusted timestamps are not fresh evidence",
        provenance,
      );
    }
    // F273-04: a successful complete authorized empty read is EMPTY (or STALE
    // past the freshness window), never KNOWN — with the legitimate zero count
    // preserved as data.
    if (trust === "stale") {
      return observation(
        "overview/jobs",
        OWNER_DOMAIN_JOB_SUMMARY,
        "stale",
        emptyValue,
        `observation is older than ${freshness?.maxAgeSeconds}s`,
        provenance,
      );
    }
    return observation("overview/jobs", OWNER_DOMAIN_JOB_SUMMARY, "empty", emptyValue, null, provenance);
  }
  const byState: Record<string, number> = {};
  for (const row of rows) {
    // F289-02: bounded key taxonomy — non-enum/missing states fold into the
    // fixed `other` bucket; the row count stays truthful either way.
    const rawState = row.state ?? "";
    const state = FROZEN_JOB_STATES.has(rawState) ? rawState : NON_ENUM_STATE_BUCKET;
    byState[state] = (byState[state] ?? 0) + 1;
  }
  const value: JobSummaryValue = { jobs_total: rows.length, by_state: byState };
  return projectReadOutcome<JobSummaryValue>({
    objectId: "overview/jobs",
    ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
    source,
    tenant: input.tenant,
    outcome: { kind: "ok", value, observedAt: input.outcome.observedAt },
    freshness,
  });
}


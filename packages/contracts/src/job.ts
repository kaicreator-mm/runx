/**
 * Job contracts (§7.1 JobSpec, §15 lifecycle, §8.4 spot restrictions).
 * MVP is Job-first (P1): clear start, clear end. No agent sessions.
 */
import { z } from "zod";
import { ByteSizeSchema, TimestampSchema } from "./common.ts";
import { ComputeRequirementSchema } from "./compute.ts";
import { NetworkSpecSchema } from "./network.ts";
import { RuntimeRefSchema } from "./runtime.ts";
import { CostBreakdownSchema } from "./cost.ts";
import { ArtifactRefSchema, NetworkUsageSchema, StorageRefsSchema } from "./io.ts";
import type { NetworkUsage } from "./network.ts";

export const SideEffectsSchema = z.enum(["none", "idempotent", "external"]);
export type SideEffects = z.infer<typeof SideEffectsSchema>;

export const ExecutionSpecSchema = z.object({
  command: z.array(z.string()).min(1),
  timeout_seconds: z.number().int().positive(),
  side_effects: SideEffectsSchema.default("none"),
  env: z.record(z.string(), z.string()).default({}),
  workdir: z.string().nullish(),
});
export type ExecutionSpec = z.infer<typeof ExecutionSpecSchema>;

/** Full JobSpec as declared by an application (§7.1). */
export const JobSpecSchema = z.object({
  job: z.object({
    idempotency_key: z.string().min(1),
    tenant: z.string().default("default"),
    /** Free-form application label (e.g. "woodpecker", "generic"). */
    source: z.string().default("generic"),
    /**
     * Break-glass SSH key NAME (§10.1): bind this key's keypair on the elastic
     * instance. Empty = the platform default key; resolved at launch time.
     */
    ssh_key: z.string().default(""),
  }),
  compute: ComputeRequirementSchema,
  runtime: RuntimeRefSchema,
  storage: StorageRefsSchema.prefault({}),
  network: NetworkSpecSchema.prefault({}),
  execution: ExecutionSpecSchema,
});
export type JobSpec = z.infer<typeof JobSpecSchema>;

/**
 * Spot restriction (§8.4): only `none`/`idempotent` side effects may be
 * automatically retried after an interruption. `external` must never repeat
 * automatically.
 */
export function canAutoRetry(spec: JobSpec): boolean {
  return spec.execution.side_effects !== "external";
}

/** A spot-eligible job must tolerate interruption within provider policy. */
export function spotEligible(spec: JobSpec): boolean {
  return spec.compute.interruptible && canAutoRetry(spec);
}

// ---------------------------------------------------------------------------
// Lifecycle (§15)
// ---------------------------------------------------------------------------

export const JobStateSchema = z.enum([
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
export type JobState = z.infer<typeof JobStateSchema>;

export const JOB_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  Queued: ["Placing", "Cancelled", "Failed"],
  Placing: ["Acquiring", "Queued", "Failed", "Cancelled"],
  Acquiring: ["Preparing", "Placing", "Failed", "Cancelled", "Interrupted"],
  Preparing: ["Running", "Failed", "Cancelled", "Interrupted"],
  Running: ["Collecting", "Failed", "Cancelled", "Interrupted"],
  Collecting: ["Completed", "Failed", "Interrupted"],
  Completed: [],
  Failed: [],
  Interrupted: [],
  Cancelled: [],
};

export const JOB_TERMINAL_STATES: readonly JobState[] = ["Completed", "Failed", "Interrupted", "Cancelled"];

export function canTransitionJob(from: JobState, to: JobState): boolean {
  if (from === to) return true;
  return JOB_TRANSITIONS[from].includes(to);
}

export function isTerminalJobState(state: JobState): boolean {
  return JOB_TERMINAL_STATES.includes(state);
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export const JobResultSchema = z.object({
  state: z.enum(["Completed", "Failed", "Interrupted", "Cancelled"]),
  exit_code: z.number().int().nullish(),
  message: z.string().nullish(),
  artifacts: z.array(ArtifactRefSchema).default([]),
  network_usage: NetworkUsageSchema.nullish(),
  cost: CostBreakdownSchema.nullish(),
  attempts: z.number().int().nonnegative().default(1),
  started_at: TimestampSchema.nullish(),
  finished_at: TimestampSchema.nullish(),
});
export type JobResult = z.infer<typeof JobResultSchema>;

export const JobSchema = z.object({
  job_id: z.string(),
  spec: JobSpecSchema,
  state: JobStateSchema.default("Queued"),
  attempt: z.number().int().min(1).default(1),
  lease_id: z.string().nullish(),
  placement_id: z.string().nullish(),
  cancel_requested: z.boolean().default(false),
  created_at: TimestampSchema,
  updated_at: TimestampSchema,
  queued_at: TimestampSchema.nullish(),
  started_at: TimestampSchema.nullish(),
  finished_at: TimestampSchema.nullish(),
  result: JobResultSchema.nullish(),
  last_error: z.string().nullish(),
});
export type Job = z.infer<typeof JobSchema>;

/** Wire shape returned by GET /v1/jobs/:id (job + evidence links). */
export const JobStatusResponseSchema = z.object({
  job: JobSchema,
  lease: z.unknown().nullish(),
  placement: z.unknown().nullish(),
});
export type JobStatusResponse = z.infer<typeof JobStatusResponseSchema>;

/** Log line as stored/served by the control plane. */
export const LogEntrySchema = z.object({
  job_id: z.string(),
  seq: z.number().int().nonnegative(),
  stream: z.enum(["stdout", "stderr", "system"]),
  text: z.string(),
  at: TimestampSchema,
});
export type LogEntry = z.infer<typeof LogEntrySchema>;

/** Network usage carried on results — re-export for job consumers. */
export type { NetworkUsage };
export { ByteSizeSchema };

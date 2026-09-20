/**
 * ComputeLease (§7.3) and the provider lifecycle operations (§17).
 *
 * A Lease is NOT bound to a single Execution. It carries an epoch for fencing
 * (§17.3) and an idempotency key + deterministic acquire token (§17.1, AC8).
 */
import { z } from "zod";
import { deterministicAcquireToken, TimestampSchema } from "./common.ts";
import { BillingSchema, ComputeOfferSchema, IsolationSchema, ResourceClassSchema } from "./compute.ts";
import { NodeImageRevisionRefSchema } from "./runtime.ts";

export const LeaseStateSchema = z.enum([
  "Requested",
  "Acquiring",
  "Bound",
  "Active",
  "Releasing",
  "Released",
  "Lost",
  "Interrupted",
  "Failed",
]);
export type LeaseState = z.infer<typeof LeaseStateSchema>;

export const LEASE_TRANSITIONS: Readonly<Record<LeaseState, readonly LeaseState[]>> = {
  Requested: ["Acquiring", "Failed"],
  Acquiring: ["Bound", "Failed"],
  Bound: ["Active", "Releasing", "Failed", "Lost", "Interrupted"],
  Active: ["Releasing", "Interrupted", "Lost", "Failed"],
  Releasing: ["Released", "Failed"],
  Interrupted: ["Releasing", "Released", "Lost"],
  Lost: ["Released", "Failed"],
  Failed: ["Releasing", "Released"],
  Released: [],
};

export const TERMINAL_LEASE_STATES: readonly LeaseState[] = ["Released"];

export function canTransitionLease(from: LeaseState, to: LeaseState): boolean {
  if (from === to) return true;
  return LEASE_TRANSITIONS[from].includes(to);
}

export function isTerminalLeaseState(state: LeaseState): boolean {
  return TERMINAL_LEASE_STATES.includes(state);
}

export const EnforcementSchema = z.enum(["provider_ttl", "local_reaper", "both"]);
export type Enforcement = z.infer<typeof EnforcementSchema>;

export const ComputeLeaseSchema = z.object({
  lease_id: z.string(),
  tenant: z.string().default("default"),
  /** Fencing token; bumped on every re-bind of the same logical lease (§17.3). */
  epoch: z.number().int().min(1),
  provider: z.string(),
  account: z.string().default(""),
  resource_class: ResourceClassSchema,
  /** Provider-side resource id once acquired (ECS instance id, pool node id…). */
  resource_id: z.string().nullish(),
  region: z.string().nullish(),
  zone: z.string().nullish(),
  failure_domain: z.string().nullish(),
  isolation: IsolationSchema.default("vm"),
  enforcement: EnforcementSchema.default("both"),
  billing: BillingSchema.default("spot"),
  expires_at: TimestampSchema,
  idle_until: TimestampSchema.nullish(),
  interruptible: z.boolean().default(true),
  idempotency_key: z.string(),
  node_image: NodeImageRevisionRefSchema.nullish(),
  offer: ComputeOfferSchema.nullish(),
  state: LeaseStateSchema.default("Requested"),
  created_at: TimestampSchema,
  updated_at: TimestampSchema,
  last_error: z.string().nullish(),
});
export type ComputeLease = z.infer<typeof ComputeLeaseSchema>;

/** The deterministic provider client token for this lease/epoch (§17.1). */
export function leaseAcquireToken(lease: Pick<ComputeLease, "lease_id" | "epoch">): string {
  return deterministicAcquireToken(lease.lease_id, lease.epoch);
}

// ---------------------------------------------------------------------------
// Lifecycle operation results (implemented by providers, driven by the engine)
// ---------------------------------------------------------------------------

export const AcquireStatusSchema = z.enum(["acquired", "already_exists", "retry_later", "failed"]);
export const AcquireResultSchema = z.object({
  status: AcquireStatusSchema,
  resource_id: z.string().nullish(),
  private_ip: z.string().nullish(),
  public_ip: z.string().nullish(),
  expires_at: TimestampSchema.nullish(),
  message: z.string().nullish(),
});
export type AcquireResult = z.infer<typeof AcquireResultSchema>;

export const ObserveStatusSchema = z.enum([
  "starting",
  "running",
  "stopped",
  "not_found",
  "interrupt_scheduled",
  "interrupted",
  "unknown",
]);
export const ObserveResultSchema = z.object({
  status: ObserveStatusSchema,
  observed_at: TimestampSchema,
  private_ip: z.string().nullish(),
  public_ip: z.string().nullish(),
  /** Provider-announced reclamation time, if any. */
  interrupt_at: TimestampSchema.nullish(),
  message: z.string().nullish(),
});
export type ObserveResult = z.infer<typeof ObserveResultSchema>;

export const RenewStatusSchema = z.enum(["renewed", "not_found", "unsupported", "failed"]);
export const RenewResultSchema = z.object({
  status: RenewStatusSchema,
  expires_at: TimestampSchema.nullish(),
  message: z.string().nullish(),
});
export type RenewResult = z.infer<typeof RenewResultSchema>;

export const ReleaseStatusSchema = z.enum(["released", "not_found", "failed"]);
export const ReleaseResultSchema = z.object({
  status: ReleaseStatusSchema,
  message: z.string().nullish(),
});
export type ReleaseResult = z.infer<typeof ReleaseResultSchema>;

/** Release is idempotent: not_found counts as success (§17.6, AC8). */
export function releaseSucceeded(result: ReleaseResult): boolean {
  return result.status === "released" || result.status === "not_found";
}

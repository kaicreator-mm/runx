/**
 * ECF control-plane side of the autoscaler (§14): the lease client interface.
 *
 * Defined HERE as local structural types (CONVENTIONS rule 4: cross-package
 * imports only from @ecf/contracts — the control-plane package is not
 * importable). The integrator wires a real client; `src/ecf-http.ts` provides
 * the HTTP implementation against the documented control-plane REST contract
 * and is the single place to adjust paths.
 */
import { z } from "zod";
import { IsolationSchema, ResourceClassSchema } from "@ecf/contracts";
import { BootstrapSpecSchema } from "./bootstrap.ts";

/**
 * Lease states visible to the autoscaler. Same names as contracts' LeaseState
 * minus "Requested" (control-plane internal, pre-write-ahead).
 */
export const AgentLeaseStateSchema = z.enum([
  "Acquiring",
  "Bound",
  "Active",
  "Releasing",
  "Released",
  "Failed",
  "Lost",
  "Interrupted",
]);
export type AgentLeaseState = z.infer<typeof AgentLeaseStateSchema>;

/** States that count as live agent capacity (provisioned or provisioning). */
export const COUNTED_LEASE_STATES: readonly AgentLeaseState[] = ["Acquiring", "Bound", "Active"];

export const AgentLeaseInfoSchema = z.object({
  lease_id: z.string().min(1),
  state: AgentLeaseStateSchema,
  /**
   * Authoritative idle signal: set by the control plane from node-agent
   * heartbeats (contracts HeartbeatRequest.idle_since) while the agent is
   * idle; absent while busy/booting.
   */
  idle_since: z.iso.datetime().nullish(),
  created_at: z.iso.datetime(),
  /** Woodpecker agent hostname bound to this lease (= WOODPECKER_HOSTNAME). */
  agent_name: z.string().nullish(),
  resource_class: ResourceClassSchema,
});
export type AgentLeaseInfo = z.infer<typeof AgentLeaseInfoSchema>;

export const LeasePurposeSchema = z.literal("woodpecker");
export type LeasePurpose = z.infer<typeof LeasePurposeSchema>;

export const AcquireAgentLeaseRequestSchema = z.object({
  /** Deterministic per acquire window+slot; control plane dedupes on it (§17.1). */
  idempotency_key: z.string().min(1),
  agent_name: z.string().min(1),
  cpu: z.number().int().min(1),
  memory_gib: z.number().positive(),
  /** Lease TTL in seconds (§17: provider-side expiry / deadman). */
  max_seconds: z.number().int().positive(),
  interruptible: z.boolean().default(true),
  isolation: IsolationSchema.nullish(),
  purpose: LeasePurposeSchema,
  bootstrap: BootstrapSpecSchema,
});
export type AcquireAgentLeaseRequest = z.infer<typeof AcquireAgentLeaseRequestSchema>;

export interface EcfLeaseClient {
  /** All leases the control plane tracks for the given purpose. */
  listAgentLeases(purpose: LeasePurpose): Promise<AgentLeaseInfo[]>;
  /** Idempotent by idempotency_key (§17.1): retries return the same lease. */
  acquireAgentLease(req: AcquireAgentLeaseRequest): Promise<{ lease_id: string }>;
  /** Idempotent (§17.6): releasing an unknown/already-released lease succeeds. */
  releaseLease(leaseId: string, reason: string): Promise<void>;
}

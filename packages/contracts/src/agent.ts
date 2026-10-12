/**
 * Node Agent protocol (§11, §17.3 fencing, §17.4 deadman).
 *
 * The agent is outbound-only: it polls/heartbeats the control plane over
 * (m)TLS and never exposes inbound endpoints. Every message carries the lease
 * epoch; both sides reject stale epochs.
 */
import { z } from "zod";
import { createHmac, timingSafeEqual } from "node:crypto";
import { TimestampSchema } from "./common.ts";
import { JobSpecSchema, JobStateSchema } from "./job.ts";
import { NetworkSpecSchema } from "./network.ts";
import { OciDigestSchema, RuntimeRevisionSchema } from "./runtime.ts";
import { StorageCredentialsSchema } from "./io.ts";

export const AgentRoleSchema = z.enum(["pool", "elastic"]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AgentStateSchema = z.enum(["booting", "idle", "busy", "draining", "stopping", "lost"]);
export type AgentState = z.infer<typeof AgentStateSchema>;

export const HeartbeatRequestSchema = z.object({
  agent_id: z.string(),
  lease_id: z.string().nullish(),
  epoch: z.number().int().min(1),
  role: AgentRoleSchema,
  state: AgentStateSchema,
  running_job_id: z.string().nullish(),
  idle_since: TimestampSchema.nullish(),
  node_image_revision: z.string().nullish(),
  resources: z
    .object({
      cpu_free: z.number().nonnegative().nullish(),
      memory_free_gib: z.number().nonnegative().nullish(),
      disk_free_gib: z.number().nonnegative().nullish(),
    })
    .nullish(),
  observed_at: TimestampSchema,
  agent_version: z.string().default("0.1.0"),
});
export type HeartbeatRequest = z.infer<typeof HeartbeatRequestSchema>;

export const AgentDirectiveSchema = z.enum(["continue", "drain", "release", "shutdown"]);
export type AgentDirective = z.infer<typeof AgentDirectiveSchema>;

/**
 * Q03 repair (#375): the immutable revision-backed execution identity — the
 * four durable READY revision bytes an assignment needs to execute
 * digest-pinned. Deliberately carries NO libc and NO arch (R3 forbids
 * fabricating them for a record that honestly established neither) and no
 * mutable tag; it decouples "which immutable bytes run" from the full legacy
 * RuntimeRevision description, whose projector intentionally refuses a
 * libc-less revision. Job/K01 identity authority is untouched: the spec
 * runtime ref stays the sole job-side identity source.
 */
export const RuntimeExecutionIdentitySchema = z.object({
  revision_id: z.string().min(1),
  repository: z.string().min(1),
  manifest_digest: OciDigestSchema,
  platform: z.string().min(1),
});
export type RuntimeExecutionIdentity = z.infer<typeof RuntimeExecutionIdentitySchema>;

export const JobAssignmentSchema = z.object({
  assignment_id: z.string(),
  job_id: z.string(),
  job_attempt: z.number().int().min(1),
  lease_id: z.string(),
  epoch: z.number().int().min(1),
  issued_at: TimestampSchema,
  spec: JobSpecSchema,
  runtime: RuntimeRevisionSchema.nullish(),
  /**
   * Q03 repair (#375): immutable execution identity derived ONLY from durable
   * READY revision bytes matching the immutable spec.runtime ref. Additive to
   * `runtime`: the node revision lane consumes this BEFORE the legacy
   * full-runtime projection, so a truthful build-created revision with
   * requirements.libc=null still executes digest-pinned instead of starving
   * on the legacy lane. Null/absent when no READY revision matches the ref
   * (fail-closed) — never a mutable tag, never a fabricated libc.
   */
  execution_identity: RuntimeExecutionIdentitySchema.nullish(),
  /** Task-scoped, short-lived storage access (§16.3). */
  storage_credentials: StorageCredentialsSchema.nullish(),
  /** Where logs/artifacts go; keys are relative to this prefix. */
  artifact_prefix: z.string(),
  network: NetworkSpecSchema,
  /**
   * N002 F1 gate intent (additive, optional): the worker topology + enforcer
   * identity the agent's DETERMINISTIC compiler (@ecf/network compileJobGate
   * over spec.network + this intent) must reproduce the policy_revision from.
   * Null/absent = this deployment does not gate (legacy CP); a gated agent
   * refuses assignments without intent (fail-closed).
   */
  gate: z
    .object({
      topology: z.object({
        /** Per-worker ordinal allocating veth/IP/ports deterministically. */
        seq: z.number().int().min(1).max(250),
        /** Approved DNS resolvers (VPC-internal). Anything else is dropped. */
        resolverIps: z.array(z.string().min(1)).min(1),
        /** Per-job scoped egress proxy endpoints (ip:port) — the only external path. */
        proxyEndpoints: z.array(z.object({ ip: z.string().min(1), port: z.number().int().min(1).max(65535) })).default([]),
        /** VPC/platform internal CIDRs reachable when the class allows internal. */
        internalCidrs: z.array(z.string()).default([]),
        /** Additional provider metadata deny endpoints (NEVER a replacement for the frozen set). */
        metadataEndpoints: z.array(z.string()).default([]),
      }),
      enforcer: z.object({
        enforcerId: z.string().min(1),
        enforcerRevision: z.string().min(1),
        /** Heartbeat staleness budget the watchdog enforces (ms). */
        heartbeatTimeoutMs: z.number().int().min(100).default(3000),
      }),
    })
    .nullish(),
});
export type JobAssignment = z.infer<typeof JobAssignmentSchema>;

export const HeartbeatResponseSchema = z.object({
  ack: z.boolean().default(true),
  /** False when the agent's epoch is stale — the agent MUST stop and exit (§17.3). */
  epoch_ok: z.boolean().default(true),
  server_time: TimestampSchema,
  lease_expires_at: TimestampSchema.nullish(),
  assignment: JobAssignmentSchema.nullish(),
  directives: z.array(AgentDirectiveSchema).default([]),
});
export type HeartbeatResponse = z.infer<typeof HeartbeatResponseSchema>;

/** Phases the agent reports; mirrors the job state machine's worker-side half. */
export const AgentPhaseSchema = z.enum(["Preparing", "Running", "Collecting", "Completed", "Failed", "Interrupted"]);
export type AgentPhase = z.infer<typeof AgentPhaseSchema>;

export const AgentStatusEventSchema = z.object({
  job_id: z.string(),
  job_attempt: z.number().int().min(1),
  lease_id: z.string(),
  epoch: z.number().int().min(1),
  phase: AgentPhaseSchema,
  exit_code: z.number().int().nullish(),
  message: z.string().nullish(),
  runtime_cache_hit: z.boolean().nullish(),
  at: TimestampSchema,
});
export type AgentStatusEvent = z.infer<typeof AgentStatusEventSchema>;

export const LogChunkSchema = z.object({
  job_id: z.string(),
  job_attempt: z.number().int().min(1),
  lease_id: z.string(),
  epoch: z.number().int().min(1),
  /** Monotonic per job; the control plane drops duplicates/reorders by seq. */
  seq: z.number().int().nonnegative(),
  stream: z.enum(["stdout", "stderr", "system"]),
  text: z.string(),
  at: TimestampSchema,
});
export type LogChunk = z.infer<typeof LogChunkSchema>;

export const ArtifactReadyEventSchema = z.object({
  job_id: z.string(),
  lease_id: z.string(),
  epoch: z.number().int().min(1),
  artifact_id: z.string(),
  uri: z.string(),
  size_bytes: z.number().int().nonnegative().nullish(),
  sha256: z.string().nullish(),
  at: TimestampSchema,
});
export type ArtifactReadyEvent = z.infer<typeof ArtifactReadyEventSchema>;

/** Network accounting reported by the agent / gateway (§10.2 byte accounting). */
export const NetworkReportSchema = z.object({
  job_id: z.string().nullish(),
  lease_id: z.string(),
  epoch: z.number().int().min(1),
  external_bytes: z.number().int().nonnegative().default(0),
  internal_bytes: z.number().int().nonnegative().default(0),
  at: TimestampSchema,
});
export type NetworkReport = z.infer<typeof NetworkReportSchema>;

/** Fencing helper: messages with an epoch older than current are rejected. */
export function isStaleEpoch(messageEpoch: number, currentEpoch: number): boolean {
  return messageEpoch < currentEpoch;
}

// ---------------------------------------------------------------------------
// Agent tokens: issued by the control plane at bootstrap, verified on every
// request. HMAC-based so any component with the secret can verify statelessly.
// ---------------------------------------------------------------------------

export interface AgentTokenPayload {
  agent_id: string;
  /** Pool agents may have no lease until one is bound. */
  lease_id: string;
  epoch: number;
}

export function signAgentToken(payload: AgentTokenPayload, secret: string): string {
  const body = `${payload.agent_id}:${payload.lease_id}:${payload.epoch}`;
  const mac = createHmac("sha256", secret).update(body).digest("hex");
  return `${body}:${mac}`;
}

export function verifyAgentToken(token: string, secret: string): AgentTokenPayload | undefined {
  const parts = token.split(":");
  if (parts.length !== 4) return undefined;
  const [agentId, leaseId, epochStr, mac] = parts as [string, string, string, string];
  // Strict hex check: Buffer.from(x, "hex") silently truncates at invalid
  // chars, which would let tampered tokens compare equal.
  if (!/^[0-9a-f]{64}$/.test(mac)) return undefined;
  const body = `${agentId}:${leaseId}:${epochStr}`;
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  const a = Buffer.from(mac, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
  const epoch = Number(epochStr);
  if (!Number.isInteger(epoch) || epoch < 1) return undefined;
  return { agent_id: agentId, lease_id: leaseId, epoch };
}

export { JobStateSchema };

/**
 * Node Agent protocol (§11, §17.3 fencing, §17.4 deadman).
 *
 * The agent is outbound-only: it polls/heartbeats the control plane over
 * (m)TLS and never exposes inbound endpoints. Every message carries the lease
 * epoch; both sides reject stale epochs.
 */
import { z } from "zod";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { TimestampSchema } from "./common.ts";
import { JobSpecSchema, JobStateSchema } from "./job.ts";
import { NetworkSpecSchema } from "./network.ts";
import { OciDigestSchema, RuntimeRevisionSchema } from "./runtime.ts";
import { QualifiedOciRuntimeAssignmentSchema } from "./runtime-revision.ts";
import { StorageCredentialsSchema } from "./io.ts";

export const AgentRoleSchema = z.enum(["pool", "elastic"]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const AgentStateSchema = z.enum(["booting", "idle", "busy", "draining", "stopping", "lost"]);
export type AgentState = z.infer<typeof AgentStateSchema>;

/** Single-line OpenSSH ssh-ed25519 PUBLIC key ("ssh-ed25519 <blob>" plus an
 *  optional trailing comment). Anything else — options, multi-line, PEM or
 *  private-key material — is malformed and rejected, never coerced. */
export const WorkerSshHostKeySchema = z
  .string()
  .max(512)
  .refine((value) => parseSshEd25519PublicKey(value) !== null, {
    message: "worker SSH host key must be a single-line OpenSSH ssh-ed25519 public key",
  });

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
  /** Protocol negotiation only. Absent on legacy agents: never dispatch a
   *  qualified RT003 OCI ticket to a worker that would drop the new field
   *  and execute via the legacy host-process lane. */
  oci_runtime_protocol: z.literal("rt003_dockerfile_oci_v1").optional(),
  /** M05 Worker SSH trust path: the runtime OpenSSH Ed25519 PUBLIC host key
   *  ("ssh-ed25519 <base64 blob>"), read only from the host key's .pub file.
   *  Private host key bytes are never read, stored or transported. Absent on
   *  agents that cannot prove a runtime host key — Worker SSH info then fails
   *  closed. The control plane binds the key to the authenticated
   *  agent_id + lease_id + epoch AFTER the existing token/epoch fencing. */
  worker_ssh_host_key: WorkerSshHostKeySchema.optional(),
});
export type HeartbeatRequest = z.infer<typeof HeartbeatRequestSchema>;

/**
 * Strictly parse one OpenSSH ssh-ed25519 public key line and derive its
 * SHA256 fingerprint ("SHA256:<unpadded base64>"). The 51-byte wire blob is
 * verified field-by-field (key type + 32-byte Ed25519 point) so a malformed,
 * truncated or re-encoded key never yields a trusted fingerprint. Private key
 * material (PEM headers, openssh-key-v1 bodies, options prefixes) fails the
 * structural checks and returns null.
 */
export function parseSshEd25519PublicKey(
  raw: string,
): { type: "ssh-ed25519"; base64: string; fingerprint: string } | null {
  if (!raw.includes("\n") && !raw.includes("\r")) {
    const match = /^ssh-ed25519 ([A-Za-z0-9+/]{68})(?: ([!-~]{1,128}))?$/.exec(raw.trim());
    if (match) {
      const encoded = match[1]!;
      let blob: Buffer;
      try {
        blob = Buffer.from(encoded, "base64");
      } catch {
        return null;
      }
      // 4-byte length + "ssh-ed25519" + 4-byte length + 32-byte point = 51.
      if (blob.length !== 51 || blob.readUInt32BE(0) !== 11 ||
          blob.toString("utf8", 4, 15) !== "ssh-ed25519" ||
          blob.readUInt32BE(15) !== 32) {
        return null;
      }
      // Round-trip guard: reject non-canonical base64 (trailing bits set).
      if (blob.toString("base64") !== encoded) return null;
      const fingerprint = "SHA256:" +
        createHash("sha256").update(blob).digest("base64").replace(/=+$/, "");
      return { type: "ssh-ed25519", base64: encoded, fingerprint };
    }
  }
  return null;
}

/** The exact authorized_keys payload installed on a worker: the parsed
 *  ssh-ed25519 public key without any caller comment (comments are caller
 *  controlled text and never reach the management account). */
export function workerSshAuthorizedKeyLine(raw: string): string | null {
  const parsed = parseSshEd25519PublicKey(raw);
  return parsed === null ? null : `${parsed.type} ${parsed.base64}`;
}

export const AgentDirectiveSchema = z.enum(["continue", "drain", "release", "shutdown"]);
export type AgentDirective = z.infer<typeof AgentDirectiveSchema>;

/** Immutable READY-revision identity needed by the gated OCI execution lane.
 * This is deliberately narrower than RuntimeRevisionSchema: libc/kernel
 * compatibility facts are NOT required to materialize an already verified
 * repository@manifest_digest. Never fabricate missing libc merely to classify
 * a revision-backed assignment. */
export const RuntimeRevisionExecutionIdentitySchema = z.object({
  revision_id: z.string().min(1),
  repository: z.string().min(1),
  manifest_digest: OciDigestSchema,
  platform: z.string().min(1),
});
export type RuntimeRevisionExecutionIdentity = z.infer<typeof RuntimeRevisionExecutionIdentitySchema>;

export const JobAssignmentSchema = z.object({
  assignment_id: z.string(),
  job_id: z.string(),
  job_attempt: z.number().int().min(1),
  lease_id: z.string(),
  epoch: z.number().int().min(1),
  issued_at: TimestampSchema,
  spec: JobSpecSchema,
  runtime: RuntimeRevisionSchema.nullish(),
  /** Additive RT003 execution identity. Unlike runtime, this never requires
   * fabricated libc/kernel facts; it is derived only from a durable READY
   * revision matching the immutable JobSpec RuntimeRef. */
  runtime_revision: RuntimeRevisionExecutionIdentitySchema.nullish(),
  /** v0.6 CJ1 Docker-only, verified RT003 identity. No fabricated native libc.
   *  Job/Lease/epoch and gate remain assigned by the existing CP authority.
   *  Absence preserves legacy prebuilt compatibility; never a bypass signal. */
  oci_runtime: QualifiedOciRuntimeAssignmentSchema.nullish(),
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

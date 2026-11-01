/**
 * AGT001 Agent State Snapshot Contract (v0.6.3 A02, Issue #651).
 *
 * Pure, versioned contracts and predicates only — deliberately no filesystem,
 * SQLite, mount or network I/O (same discipline as CHK001). This module models
 * the NFS-side durable state of one ZCode session: an append-only JSONL
 * manifest of snapshot / tally-task / tally-result / tally-audit records, the
 * torn-tail recovery semantics of that journal, the NFS mount-capability
 * fence, and the key-material ban for anything persisted on the NFS root.
 *
 * The storage engine (AgentStateManifestStore) and the snapshot engine
 * (createAgentStateSnapshot / restoreLastConsistentSnapshot) live in
 * @ecf/node-agent src/agent-state. Single-writer is enforced by strict
 * `sequence` serialization — never by a lock file. Real-NFS E3 validation is a
 * separate qualification lane.
 */
import { z } from "zod";
import { IdSchema, TimestampSchema } from "./common.ts";

export const AGENT_STATE_CONTRACT_VERSION = "0.6.3-agent-state-r1" as const;

// ---------------------------------------------------------------------------
// Error identity
// ---------------------------------------------------------------------------

export type AgentStateErrorCode =
  | "SCHEMA_INVALID"
  | "MONOTONIC_VIOLATION"
  | "KEY_MATERIAL_FORBIDDEN"
  | "MOUNT_CAPABILITY_FAILED"
  | "TORN_TAIL"
  | "NO_CONSISTENT_SNAPSHOT"
  | "ARTIFACT_MISSING"
  | "ARTIFACT_CORRUPT";

export class AgentStateContractError extends Error {
  readonly code: AgentStateErrorCode;

  constructor(code: AgentStateErrorCode, message: string) {
    super(message);
    this.name = "AgentStateContractError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Field-level schemas
// ---------------------------------------------------------------------------

const AgentStateSha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "must be lowercase sha256 hex");
const AgentStateByteCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const AgentStateSequenceSchema = z.number().int().positive();

/** Digest placeholder of an INCOMPLETE record: "no artifact exists yet", by convention. */
export const UNKNOWN_ARTIFACT_SHA256 = "0".repeat(64);
/** Byte-count placeholder of an INCOMPLETE record. */
export const UNKNOWN_ARTIFACT_BYTES = 0;

function artifactPathProblem(path: string): string | null {
  if (path.length === 0) return "path must not be empty";
  if (path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(path)) {
    return "path must be relative to the NFS root";
  }
  if (path.includes("\\")) return "NFS artifact paths use POSIX separators only";
  const parts = path.split("/");
  if (parts.some((part) => part === "..")) return "parent traversal is forbidden";
  if (parts.some((part) => part === "" || part === ".")) return "path must already be canonical";
  return null;
}

export const AgentStateArtifactPathSchema = z.string().superRefine((path, ctx) => {
  const problem = artifactPathProblem(path);
  if (problem != null) ctx.addIssue({ code: "custom", message: problem });
});
export type AgentStateArtifactPath = z.infer<typeof AgentStateArtifactPathSchema>;

// ---------------------------------------------------------------------------
// Snapshot records: INCOMPLETE lands before capture, COMPLETE only after the
// artifact is durably renamed into place. lastConsistentSnapshot() trusts
// COMPLETE records exclusively.
// ---------------------------------------------------------------------------

export const AgentStateSnapshotStatusSchema = z.enum(["COMPLETE", "INCOMPLETE"]);
export type AgentStateSnapshotStatus = z.infer<typeof AgentStateSnapshotStatusSchema>;

export const AgentStateSnapshotRecordSchema = z
  .object({
    kind: z.literal("snapshot"),
    snapshot_id: IdSchema,
    session_id: IdSchema,
    sequence: AgentStateSequenceSchema,
    status: AgentStateSnapshotStatusSchema,
    artifact_path: AgentStateArtifactPathSchema.optional(),
    artifact_sha256: AgentStateSha256Schema,
    artifact_bytes: AgentStateByteCountSchema,
    started_at: TimestampSchema,
    completed_at: z.union([TimestampSchema, z.literal(null)]),
    writer_id: IdSchema,
  })
  .strict()
  .superRefine((record, ctx) => {
    if (record.status === "COMPLETE") {
      if (record.completed_at == null) {
        ctx.addIssue({ code: "custom", message: "COMPLETE snapshot requires completed_at" });
      }
      if (record.artifact_path == null) {
        ctx.addIssue({ code: "custom", message: "COMPLETE snapshot requires artifact_path" });
      }
      if (record.artifact_sha256 === UNKNOWN_ARTIFACT_SHA256) {
        ctx.addIssue({ code: "custom", message: "COMPLETE snapshot requires a real artifact_sha256, not the unknown placeholder" });
      }
      if (record.artifact_bytes <= 0) {
        ctx.addIssue({ code: "custom", message: "COMPLETE snapshot requires non-empty artifact_bytes" });
      }
    } else {
      if (record.completed_at !== null) {
        ctx.addIssue({ code: "custom", message: "INCOMPLETE snapshot must carry completed_at=null" });
      }
      if (record.artifact_path != null) {
        ctx.addIssue({ code: "custom", message: "INCOMPLETE snapshot must not carry artifact_path" });
      }
      if (record.artifact_sha256 !== UNKNOWN_ARTIFACT_SHA256) {
        ctx.addIssue({ code: "custom", message: "INCOMPLETE snapshot must carry the unknown-artifact sha256 placeholder" });
      }
      if (record.artifact_bytes !== UNKNOWN_ARTIFACT_BYTES) {
        ctx.addIssue({ code: "custom", message: "INCOMPLETE snapshot must carry artifact_bytes=0" });
      }
    }
  });
export type AgentStateSnapshotRecord = z.infer<typeof AgentStateSnapshotRecordSchema>;

/** A COMPLETE snapshot record: the artifact fields are known to be present. */
export type AgentStateCompleteSnapshotRecord = AgentStateSnapshotRecord & {
  status: "COMPLETE";
  artifact_path: string;
};

export function isCompleteSnapshotRecord(record: AgentStateSnapshotRecord): record is AgentStateCompleteSnapshotRecord {
  return record.status === "COMPLETE" && typeof record.artifact_path === "string";
}

// ---------------------------------------------------------------------------
// Independent Tally task / result / audit records
// ---------------------------------------------------------------------------

export const TallyTaskStateSchema = z.enum(["OPEN", "DELIVERED", "RESULT_CAPTURED", "FAILED"]);
export type TallyTaskState = z.infer<typeof TallyTaskStateSchema>;

export const TallyTaskRecordSchema = z
  .object({
    kind: z.literal("task"),
    sequence: AgentStateSequenceSchema,
    task_id: IdSchema,
    session_id: IdSchema,
    task_state: TallyTaskStateSchema,
    updated_at: TimestampSchema,
  })
  .strict();
export type TallyTaskRecord = z.infer<typeof TallyTaskRecordSchema>;

export const TallyResultRecordSchema = z
  .object({
    kind: z.literal("result"),
    sequence: AgentStateSequenceSchema,
    task_id: IdSchema,
    session_id: IdSchema,
    result_sha256: AgentStateSha256Schema,
    result_bytes: AgentStateByteCountSchema,
    recorded_at: TimestampSchema,
  })
  .strict();
export type TallyResultRecord = z.infer<typeof TallyResultRecordSchema>;

export const TallyAuditRecordSchema = z
  .object({
    kind: z.literal("audit"),
    sequence: AgentStateSequenceSchema,
    actor: IdSchema,
    action: IdSchema,
    at: TimestampSchema,
    /** Any JSON-safe value; screened by assertNoKeysInNfsRecord before persisting. */
    detail: z.unknown().optional(),
  })
  .strict();
export type TallyAuditRecord = z.infer<typeof TallyAuditRecordSchema>;

// ---------------------------------------------------------------------------
// Manifest: one JSONL document model; every record kind shares a strictly
// increasing `sequence`.
// ---------------------------------------------------------------------------

export const AgentStateManifestRecordSchema = z.discriminatedUnion("kind", [
  AgentStateSnapshotRecordSchema,
  TallyTaskRecordSchema,
  TallyResultRecordSchema,
  TallyAuditRecordSchema,
]);
export type AgentStateManifestRecord = z.infer<typeof AgentStateManifestRecordSchema>;

export const AgentStateManifestSchema = z
  .object({
    contract_version: z.literal(AGENT_STATE_CONTRACT_VERSION),
    session_id: IdSchema,
    records: z.array(AgentStateManifestRecordSchema),
  })
  .strict();
export type AgentStateManifest = z.infer<typeof AgentStateManifestSchema>;

// ---------------------------------------------------------------------------
// Pure predicates
// ---------------------------------------------------------------------------

/** Strictly increasing sequence; any positive start is allowed. */
export function isManifestSequenceMonotonic(records: readonly AgentStateManifestRecord[]): boolean {
  for (let i = 1; i < records.length; i += 1) {
    const previous = records[i - 1];
    const current = records[i];
    if (previous == null || current == null) return false;
    if (current.sequence <= previous.sequence) return false;
  }
  return true;
}

/**
 * The resumable snapshot: the highest-sequence COMPLETE snapshot record.
 * INCOMPLETE records (including a later, higher-sequence one) never affect the
 * recoverability of an earlier COMPLETE snapshot.
 */
export function lastConsistentSnapshot(records: readonly AgentStateManifestRecord[]): AgentStateCompleteSnapshotRecord | null {
  let best: AgentStateCompleteSnapshotRecord | null = null;
  for (const record of records) {
    if (record.kind !== "snapshot" || !isCompleteSnapshotRecord(record)) continue;
    if (best == null || record.sequence > best.sequence) best = record;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Key-material ban for the NFS root
// ---------------------------------------------------------------------------

/**
 * Field names that must never appear (with a non-null value) inside a record
 * persisted on the NFS root. The `(.*_)?` prefix admits prefixed spellings
 * such as `aws_secret` or `deepseek_api_key`.
 */
const SECRET_FIELD_NAME_PATTERN = /^(.*_)?(api[_-]?key|secret|token|password|private[_-]?key|access[_-]?key)$/i;
/** SSH host key fields are banned by substring — every spelling is sensitive. */
const HOST_KEY_FIELD_NAME_PATTERN = /host_key/i;
/**
 * String-value scanning is deliberately narrow (PEM block markers and the AWS
 * access-key id shape only) to keep false positives off ordinary prose.
 */
const STRING_KEY_MATERIAL_PATTERNS: readonly RegExp[] = [
  /BEGIN PRIVATE KEY/,
  /BEGIN RSA/,
  /BEGIN OPENSSH/,
  /\bAKIA[0-9A-Z]{16}\b/,
];

function isSecretFieldName(name: string): boolean {
  return SECRET_FIELD_NAME_PATTERN.test(name) || HOST_KEY_FIELD_NAME_PATTERN.test(name);
}

function stringHasKeyMaterial(text: string): boolean {
  return STRING_KEY_MATERIAL_PATTERNS.some((pattern) => pattern.test(text));
}

function scanKeyMaterial(value: unknown, seen: Set<unknown>): boolean {
  if (typeof value === "string") return stringHasKeyMaterial(value);
  if (typeof value !== "object" || value === null) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => scanKeyMaterial(item, seen));
  }
  for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretFieldName(name) && item !== null && item !== undefined) return true;
    if (scanKeyMaterial(item, seen)) return true;
  }
  return false;
}

/** Deep scan of objects/arrays/strings for suspected key material. */
export function containsKeyMaterial(value: unknown): boolean {
  return scanKeyMaterial(value, new Set<unknown>());
}

/** Fence: refuse to persist any record carrying key material onto the NFS root. */
export function assertNoKeysInNfsRecord(record: AgentStateManifestRecord): void {
  if (containsKeyMaterial(record)) {
    throw new AgentStateContractError(
      "KEY_MATERIAL_FORBIDDEN",
      "agent-state manifest records must never carry key material onto the NFS root",
    );
  }
}

// ---------------------------------------------------------------------------
// NFS mount capability fence
// ---------------------------------------------------------------------------

/**
 * The observed capability of the NFS mount at `path`. `path` is probe context
 * only (POSIX or Windows absolute); the authoritative UID/RW check runs on the
 * real Linux NFS cell in the E3 lane. `writable_by_uid` reports the uid the
 * mount mapping claims write access for; writability itself is carried by
 * `readonly` (a probe write may refine it).
 */
export const NfsMountCapabilitySchema = z
  .object({
    path: z.string().min(1),
    uid: z.number().int().min(0),
    gid: z.number().int().min(0),
    readonly: z.boolean(),
    writable_by_uid: z.number().int().min(0),
  })
  .strict();
export type NfsMountCapability = z.infer<typeof NfsMountCapabilitySchema>;

export interface NfsMountExpectation {
  /** null skips the uid-equality fence (hosts without a uid concept); the non-root fence always applies. */
  expectedUid: number | null;
}

export function assertNfsMountCapability(capability: NfsMountCapability, expected: NfsMountExpectation): void {
  const violations: string[] = [];
  if (capability.readonly) violations.push("mount is read-only");
  if (capability.uid === 0) violations.push("mount is owned by root (uid=0); a non-root mount identity is required");
  if (expected.expectedUid != null && capability.uid !== expected.expectedUid) {
    violations.push(`mount uid ${capability.uid} !== expected uid ${expected.expectedUid}`);
  }
  if (violations.length > 0) {
    throw new AgentStateContractError(
      "MOUNT_CAPABILITY_FAILED",
      `NFS mount ${capability.path} failed capability preflight: ${violations.join("; ")}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Torn-tail semantics of the append-only JSONL journal
// ---------------------------------------------------------------------------

/**
 * Split a JSONL manifest text into complete lines plus a torn-tail verdict.
 *
 * - A final non-empty line that fails JSON.parse is a torn write: `tornTail`
 *   is true and that line is NOT counted in `lines`.
 * - A file that does not end with a newline is interrupted mid-write even when
 *   the final line parses: `tornTail` is true (the record stays in `lines`).
 * - An empty (or all-newline) text is a fresh manifest, not a torn one.
 */
export function describeManifestTornTail(text: string): { lines: string[]; tornTail: boolean } {
  const raw = text.split("\n");
  const endsWithNewline = text.endsWith("\n");
  if (raw[raw.length - 1] === "") raw.pop();
  const nonEmpty = raw.filter((line) => line.trim() !== "");
  if (nonEmpty.length === 0) return { lines: [], tornTail: false };

  let lines = nonEmpty;
  let tornTail = !endsWithNewline;
  const lastLine = nonEmpty[nonEmpty.length - 1];
  if (lastLine != null) {
    try {
      JSON.parse(lastLine);
    } catch {
      tornTail = true;
      lines = nonEmpty.slice(0, -1);
    }
  }
  return { lines, tornTail };
}

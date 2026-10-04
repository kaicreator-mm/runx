/**
 * CHK001 Checkpoint Contract (v0.4 Wave 0).
 *
 * Pure, versioned contracts and predicates only. This module deliberately has
 * no filesystem, tar/PAX, object-store, SQLite, runtime-process or network I/O.
 * CHK002/CHK003 own capture/storage/restore implementations; ENV001 owns
 * Environment lifecycle/owner/currentness authority; RT001 owns runtime identity.
 */
import { z } from "zod";
import { IdSchema, TimestampSchema, sha256Hex, stableStringify } from "./common.ts";
import { ManifestDigestSchema } from "./runtime-revision.ts";
import { isEnvironmentIdle } from "./environment.ts";
import type {
  Environment,
  EnvironmentIdleFacts,
  EnvironmentOperation,
  RuntimeOwner,
} from "./environment.ts";

export const CHK001_CONTRACT_VERSION = "0.4.0-chk001-r1" as const;
export const WORKSPACE_CONTRACT_VERSION = "0.4.0-workspace-r1" as const;
export const WORKSPACE_ROOT = "/workspace" as const;

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, "must be lowercase sha256 hex");
const ByteCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const PosixModeSchema = z.number().int().min(0).max(0o777);

export const WorkspaceEntryKindSchema = z.enum(["directory", "file", "symlink"]);
export type WorkspaceEntryKind = z.infer<typeof WorkspaceEntryKindSchema>;

function relativePathProblem(path: string): string | null {
  if (path.length === 0) return "path must not be empty";
  if (path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(path)) {
    return "path must be relative to /workspace";
  }
  if (path.includes("\\")) return "workspace paths use POSIX separators only";
  const parts = path.split("/");
  if (parts.some((part) => part === "..")) return "parent traversal is forbidden";
  if (parts.some((part) => part === "" || part === ".")) return "path must already be canonical";
  return null;
}

export const WorkspaceRelativePathSchema = z.string().min(1).superRefine((path, ctx) => {
  const problem = relativePathProblem(path);
  if (problem != null) ctx.addIssue({ code: "custom", message: problem });
});
export type WorkspaceRelativePath = z.infer<typeof WorkspaceRelativePathSchema>;

export const WorkspaceDirectoryEntrySchema = z
  .object({
    kind: z.literal("directory"),
    path: WorkspaceRelativePathSchema,
    mode: PosixModeSchema,
  })
  .strict();

export const WorkspaceFileEntrySchema = z
  .object({
    kind: z.literal("file"),
    path: WorkspaceRelativePathSchema,
    mode: PosixModeSchema,
    size_bytes: ByteCountSchema,
    sha256: Sha256HexSchema,
  })
  .strict();

export const WorkspaceSymlinkEntrySchema = z
  .object({
    kind: z.literal("symlink"),
    path: WorkspaceRelativePathSchema,
    /** Opaque link text. CHK001 never dereferences it. */
    target: z.string().min(1),
  })
  .strict();

export const WorkspaceManifestEntrySchema = z.discriminatedUnion("kind", [
  WorkspaceDirectoryEntrySchema,
  WorkspaceFileEntrySchema,
  WorkspaceSymlinkEntrySchema,
]);
export type WorkspaceManifestEntry = z.infer<typeof WorkspaceManifestEntrySchema>;

export const WorkspaceManifestSchema = z
  .object({
    contract_version: z.literal(WORKSPACE_CONTRACT_VERSION),
    root: z.literal(WORKSPACE_ROOT),
    entries: z.array(WorkspaceManifestEntrySchema),
  })
  .strict();
export type WorkspaceManifest = z.infer<typeof WorkspaceManifestSchema>;

declare const validatedWorkspaceManifestBrand: unique symbol;
/** Opaque proof that structural and bounded-layout validation both succeeded. */
export type ValidatedWorkspaceManifest = WorkspaceManifest & {
  readonly [validatedWorkspaceManifestBrand]: true;
};

export const WorkspaceManifestLimitsSchema = z
  .object({
    max_entries: z.number().int().positive(),
    max_file_bytes: ByteCountSchema,
    max_total_file_bytes: ByteCountSchema,
  })
  .strict();
export type WorkspaceManifestLimits = z.infer<typeof WorkspaceManifestLimitsSchema>;

export const DEFAULT_WORKSPACE_MANIFEST_LIMITS: WorkspaceManifestLimits = {
  max_entries: 100_000,
  max_file_bytes: 16 * 1024 ** 3,
  max_total_file_bytes: 64 * 1024 ** 3,
};

export const WorkspaceManifestRejectionCodeSchema = z.enum([
  "invalid_schema",
  "unsupported_workspace_version",
  "unsupported_entry_kind",
  "unsafe_path",
  "duplicate_path",
  "link_ancestor_write",
  "entry_count_overflow",
  "file_size_overflow",
  "total_size_overflow",
]);
export type WorkspaceManifestRejectionCode = z.infer<typeof WorkspaceManifestRejectionCodeSchema>;

export type WorkspaceManifestValidation =
  | { ok: true; manifest: ValidatedWorkspaceManifest; canonical_json: string; identity_sha256: string }
  | { ok: false; code: WorkspaceManifestRejectionCode; reason: string };

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function canonicalEntries(entries: readonly WorkspaceManifestEntry[]): WorkspaceManifestEntry[] {
  return [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Canonicalization accepts only a manifest carrying validateWorkspaceManifest's opaque proof. */
export function canonicalWorkspaceManifest(manifest: ValidatedWorkspaceManifest): string {
  return stableStringify({
    contract_version: manifest.contract_version,
    root: manifest.root,
    entries: canonicalEntries(manifest.entries),
  });
}

/** Identity is unavailable until complete semantic validation has succeeded. */
export function workspaceManifestIdentity(manifest: ValidatedWorkspaceManifest): string {
  return sha256Hex(canonicalWorkspaceManifest(manifest));
}

/**
 * Validate the complete manifest before producing a canonical identity.
 * Unsupported/special entries and any bounded-layout violation reject the whole
 * operation; there is no partial/truncated success representation.
 */
export function validateWorkspaceManifest(
  input: unknown,
  limits: WorkspaceManifestLimits = DEFAULT_WORKSPACE_MANIFEST_LIMITS,
): WorkspaceManifestValidation {
  const raw = recordOf(input);
  if (raw == null) return { ok: false, code: "invalid_schema", reason: "manifest must be an object" };
  if (raw.contract_version !== WORKSPACE_CONTRACT_VERSION) {
    return { ok: false, code: "unsupported_workspace_version", reason: "unsupported workspace contract version" };
  }
  if (!Array.isArray(raw.entries)) {
    return { ok: false, code: "invalid_schema", reason: "entries must be an array" };
  }
  for (const entryValue of raw.entries) {
    const entry = recordOf(entryValue);
    if (entry == null) return { ok: false, code: "invalid_schema", reason: "manifest entry must be an object" };
    if (typeof entry.kind !== "string" || !["directory", "file", "symlink"].includes(entry.kind)) {
      return { ok: false, code: "unsupported_entry_kind", reason: `unsupported workspace entry kind ${String(entry.kind)}` };
    }
    if (typeof entry.path === "string") {
      const problem = relativePathProblem(entry.path);
      if (problem != null) return { ok: false, code: "unsafe_path", reason: `${entry.path}: ${problem}` };
    }
  }

  const parsed = WorkspaceManifestSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_schema", reason: parsed.error.issues[0]?.message ?? "invalid manifest" };
  const manifest = parsed.data;

  if (manifest.entries.length > limits.max_entries) {
    return { ok: false, code: "entry_count_overflow", reason: "workspace entry count exceeds configured limit" };
  }

  const seen = new Set<string>();
  const symlinks = new Set(manifest.entries.filter((entry) => entry.kind === "symlink").map((entry) => entry.path));
  let totalFileBytes = 0;
  for (const entry of manifest.entries) {
    if (seen.has(entry.path)) return { ok: false, code: "duplicate_path", reason: `duplicate path ${entry.path}` };
    seen.add(entry.path);

    const parts = entry.path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i).join("/");
      if (symlinks.has(ancestor)) {
        return { ok: false, code: "link_ancestor_write", reason: `${entry.path} is below symlink ${ancestor}` };
      }
    }

    if (entry.kind === "file") {
      if (entry.size_bytes > limits.max_file_bytes) {
        return { ok: false, code: "file_size_overflow", reason: `${entry.path} exceeds configured file limit` };
      }
      totalFileBytes += entry.size_bytes;
      if (totalFileBytes > limits.max_total_file_bytes) {
        return { ok: false, code: "total_size_overflow", reason: "workspace file bytes exceed configured total limit" };
      }
    }
  }

  const validatedManifest = manifest as ValidatedWorkspaceManifest;
  const canonical_json = canonicalWorkspaceManifest(validatedManifest);
  return {
    ok: true,
    manifest: validatedManifest,
    canonical_json,
    identity_sha256: workspaceManifestIdentity(validatedManifest),
  };
}

/** Source seeding uses exactly the same safe layout and permits no hook/ENTRYPOINT semantics. */
export const WorkspaceSeedSchema = z.object({ manifest: WorkspaceManifestSchema }).strict();
export type WorkspaceSeed = z.infer<typeof WorkspaceSeedSchema>;

export function validateWorkspaceSeed(
  input: unknown,
  limits: WorkspaceManifestLimits = DEFAULT_WORKSPACE_MANIFEST_LIMITS,
): WorkspaceManifestValidation {
  const parsed = WorkspaceSeedSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "invalid_schema", reason: parsed.error.issues[0]?.message ?? "invalid seed" };
  return validateWorkspaceManifest(parsed.data.manifest, limits);
}

export const ImmutableObjectRefSchema = z
  .object({
    storage_key: z.string().min(1),
    version_id: z.string().min(1).nullish(),
  })
  .strict();
export type ImmutableObjectRef = z.infer<typeof ImmutableObjectRefSchema>;

export const CheckpointDescriptorSchema = z
  .object({
    contract_version: z.literal(CHK001_CONTRACT_VERSION),
    checkpoint_id: IdSchema,
    tenant: z.string().min(1),
    env_id: IdSchema,
    checkpoint_revision: z.number().int().positive(),
    workspace_contract_version: z.literal(WORKSPACE_CONTRACT_VERSION),
    runtime: z
      .object({
        revision_id: IdSchema,
        platform: z.string().min(1),
        manifest_digest: ManifestDigestSchema,
      })
      .strict(),
    archive: z
      .object({
        sha256: Sha256HexSchema,
        size_bytes: ByteCountSchema,
        object_ref: ImmutableObjectRefSchema,
      })
      .strict(),
    manifest: z
      .object({
        sha256: Sha256HexSchema,
        size_bytes: ByteCountSchema,
        entry_count: z.number().int().nonnegative(),
        object_ref: ImmutableObjectRefSchema,
      })
      .strict(),
    produced_by: z
      .object({
        op_id: IdSchema,
        owner_id: IdSchema,
        generation: z.number().int().positive(),
        state_version: z.number().int().nonnegative(),
      })
      .strict(),
    committed_at: TimestampSchema,
  })
  .strict();
export type CheckpointDescriptor = z.infer<typeof CheckpointDescriptorSchema>;

export const DurableCheckpointBackingSchema = z
  .object({
    object_present: z.boolean(),
    put_completed: z.boolean(),
    readback_completed: z.boolean(),
    expected_archive_sha256: Sha256HexSchema,
    observed_archive_sha256: Sha256HexSchema,
    expected_archive_size_bytes: ByteCountSchema,
    observed_archive_size_bytes: ByteCountSchema,
    expected_manifest_sha256: Sha256HexSchema,
    observed_manifest_sha256: Sha256HexSchema,
    expected_manifest_size_bytes: ByteCountSchema,
    observed_manifest_size_bytes: ByteCountSchema,
  })
  .strict();
export type DurableCheckpointBacking = z.infer<typeof DurableCheckpointBackingSchema>;

export function isDurableCheckpointBacking(backing: DurableCheckpointBacking): boolean {
  return (
    backing.object_present &&
    backing.put_completed &&
    backing.readback_completed &&
    backing.expected_archive_sha256 === backing.observed_archive_sha256 &&
    backing.expected_archive_size_bytes === backing.observed_archive_size_bytes &&
    backing.expected_manifest_sha256 === backing.observed_manifest_sha256 &&
    backing.expected_manifest_size_bytes === backing.observed_manifest_size_bytes
  );
}

export const CheckpointPublicationAttemptSchema = z
  .object({
    tenant: z.string().min(1),
    env_id: IdSchema,
    expected_generation: z.number().int().positive(),
    expected_state_version: z.number().int().nonnegative(),
    expected_owner_id: IdSchema,
    expected_op_id: IdSchema,
    reserved_revision: z.number().int().positive(),
    current_published_revision: z.number().int().nonnegative(),
    expected_archive_sha256: Sha256HexSchema,
    expected_archive_size_bytes: ByteCountSchema,
    expected_manifest_sha256: Sha256HexSchema,
    expected_manifest_size_bytes: ByteCountSchema,
    idempotency_key: z.string().min(1),
    input_hash: z.string().min(1),
  })
  .strict();
export type CheckpointPublicationAttempt = z.infer<typeof CheckpointPublicationAttemptSchema>;

export const CheckpointPublicationDenialCodeSchema = z.enum([
  "tenant_mismatch",
  "environment_mismatch",
  "environment_not_saving",
  // RES001 (CONTROLLER_ADJUDICATION 5979682447 Q1-A): the release-internal
  // Save publication scope is denied with its own typed codes.
  "environment_not_releasing",
  "operation_not_release",
  "generation_mismatch",
  "state_version_mismatch",
  "owner_not_current",
  "owner_not_live",
  "operation_not_current",
  "operation_not_save",
  "operation_fence_mismatch",
  "owner_not_idle",
  "descriptor_mismatch",
  "backing_not_durable",
  "revision_not_monotonic",
]);
export type CheckpointPublicationDenialCode = z.infer<typeof CheckpointPublicationDenialCodeSchema>;

declare const checkpointPublicationAuthorizationBrand: unique symbol;

export interface CheckpointPublicationBinding {
  descriptor: CheckpointDescriptor;
  expected_current_revision: number;
  next_current: { checkpoint_id: string; checkpoint_revision: number };
}

/** Opaque fenced authority for exactly one descriptor + current-pointer mutation. */
export type CheckpointPublicationAuthorization = CheckpointPublicationBinding & {
  readonly binding_sha256: string;
  readonly [checkpointPublicationAuthorizationBrand]: true;
};

export type CheckpointPublicationDecision =
  | { allowed: true; authorization: CheckpointPublicationAuthorization }
  | { allowed: false; code: CheckpointPublicationDenialCode; reason: string };

function publicationDenied(code: CheckpointPublicationDenialCode, reason: string): CheckpointPublicationDecision {
  return { allowed: false, code, reason };
}

function checkpointPublicationBindingSha256(binding: CheckpointPublicationBinding): string {
  return sha256Hex(stableStringify(binding));
}

/**
 * A publication adapter must re-check this immediately inside the short metadata
 * transaction. It detects any mutation/substitution after authorization.
 */
export function isCheckpointPublicationAuthorizationIntact(
  authorization: CheckpointPublicationAuthorization,
): boolean {
  return (
    authorization.binding_sha256 ===
      checkpointPublicationBindingSha256({
        descriptor: authorization.descriptor,
        expected_current_revision: authorization.expected_current_revision,
        next_current: authorization.next_current,
      }) &&
    authorization.next_current.checkpoint_id === authorization.descriptor.checkpoint_id &&
    authorization.next_current.checkpoint_revision === authorization.descriptor.checkpoint_revision
  );
}

function descriptorMatchesPublicationReservation(
  descriptor: CheckpointDescriptor,
  attempt: CheckpointPublicationAttempt,
  backing: DurableCheckpointBacking,
): boolean {
  return (
    descriptor.tenant === attempt.tenant &&
    descriptor.env_id === attempt.env_id &&
    descriptor.checkpoint_revision === attempt.reserved_revision &&
    descriptor.produced_by.op_id === attempt.expected_op_id &&
    descriptor.produced_by.owner_id === attempt.expected_owner_id &&
    descriptor.produced_by.generation === attempt.expected_generation &&
    descriptor.produced_by.state_version === attempt.expected_state_version &&
    descriptor.archive.sha256 === attempt.expected_archive_sha256 &&
    descriptor.archive.size_bytes === attempt.expected_archive_size_bytes &&
    descriptor.manifest.sha256 === attempt.expected_manifest_sha256 &&
    descriptor.manifest.size_bytes === attempt.expected_manifest_size_bytes &&
    backing.expected_archive_sha256 === attempt.expected_archive_sha256 &&
    backing.expected_archive_size_bytes === attempt.expected_archive_size_bytes &&
    backing.expected_manifest_sha256 === attempt.expected_manifest_sha256 &&
    backing.expected_manifest_size_bytes === attempt.expected_manifest_size_bytes
  );
}

/**
 * Pure fenced publication decision. A caller may insert the authorized
 * descriptor + advance its bound current pointer in one metadata transaction
 * only after this returns allowed.
 */
export function decideCheckpointPublication(input: {
  attempt: CheckpointPublicationAttempt;
  descriptor: CheckpointDescriptor;
  environment: Pick<
    Environment,
    "env_id" | "tenant" | "state" | "generation" | "state_version" | "current_owner_id" | "active_operation_id"
  >;
  owner: Pick<RuntimeOwner, "owner_id" | "env_id" | "generation" | "ended_at">;
  operation: Pick<
    EnvironmentOperation,
    "op_id" | "env_id" | "expected_generation" | "expected_state_version" | "kind" | "phase" | "pinned_owner_id"
  >;
  idle: EnvironmentIdleFacts;
  backing: DurableCheckpointBacking;
  /**
   * RES001 release-internal Save scope (CONTROLLER_ADJUDICATION 5979682447
   * Q1-A). Present only when the caller holds durable proof that the active
   * RELEASE operation has begun its internal Save phase under its own token —
   * i.e. the op row is `kind='RELEASE'` with the bound checkpoint reservation.
   * Absent ⇒ the historical SAVING+SAVE authority applies byte-identically
   * (a RELEASING/RELEASE attempt without this fact is denied).
   */
  release_internal_save?: { release_op_id: string };
}): CheckpointPublicationDecision {
  const { attempt, environment, owner, operation, idle, backing } = input;
  const descriptor = CheckpointDescriptorSchema.parse(input.descriptor);
  if (environment.tenant !== attempt.tenant) return publicationDenied("tenant_mismatch", "tenant changed before publication");
  if (environment.env_id !== attempt.env_id || owner.env_id !== attempt.env_id || operation.env_id !== attempt.env_id) {
    return publicationDenied("environment_mismatch", "environment membership changed before publication");
  }
  if (input.release_internal_save != null) {
    // Release-internal Save publication: the internal Save runs under the SAME
    // RELEASE op token with the environment in RELEASING. Never admits a public
    // SAVE and never admits a SAVING environment.
    if (environment.state !== "RELEASING") return publicationDenied("environment_not_releasing", "release-internal save publication requires the RELEASING Release authority");
    if (operation.kind !== "RELEASE") return publicationDenied("operation_not_release", "release-internal save publication requires the active RELEASE operation");
    if (input.release_internal_save.release_op_id !== attempt.expected_op_id) {
      return publicationDenied("operation_not_current", "release-internal save must run under the same RELEASE op token");
    }
  } else {
    if (environment.state !== "SAVING") return publicationDenied("environment_not_saving", "save publication requires the SAVING Save authority");
  }
  if (environment.generation !== attempt.expected_generation || owner.generation !== attempt.expected_generation) {
    return publicationDenied("generation_mismatch", "owner generation is stale");
  }
  if (environment.state_version !== attempt.expected_state_version) {
    return publicationDenied("state_version_mismatch", "environment state_version is stale");
  }
  if (environment.current_owner_id !== attempt.expected_owner_id || owner.owner_id !== attempt.expected_owner_id) {
    return publicationDenied("owner_not_current", "runtime owner is not current");
  }
  if (owner.ended_at != null) return publicationDenied("owner_not_live", "runtime owner already ended");
  if (environment.active_operation_id !== attempt.expected_op_id || operation.op_id !== attempt.expected_op_id) {
    return publicationDenied("operation_not_current", "save operation is not the active operation");
  }
  if (input.release_internal_save != null) {
    if (operation.kind !== "RELEASE") return publicationDenied("operation_not_release", "release-internal save publication requires the active RELEASE operation");
  } else if (operation.kind !== "SAVE") return publicationDenied("operation_not_save", "active operation is not SAVE");
  if (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING") {
    return publicationDenied("operation_not_current", "save operation is not active");
  }
  if (
    operation.expected_generation !== attempt.expected_generation ||
    operation.expected_state_version !== attempt.expected_state_version ||
    operation.pinned_owner_id !== attempt.expected_owner_id
  ) {
    return publicationDenied("operation_fence_mismatch", "save operation fence no longer matches authority");
  }
  if (!isEnvironmentIdle(idle)) return publicationDenied("owner_not_idle", "runtime owner is not truly idle");
  if (attempt.reserved_revision <= attempt.current_published_revision) {
    return publicationDenied("revision_not_monotonic", "published checkpoint revision must strictly increase");
  }
  if (!descriptorMatchesPublicationReservation(descriptor, attempt, backing)) {
    return publicationDenied("descriptor_mismatch", "checkpoint descriptor does not match the reserved publication and verified backing expectations");
  }
  if (!isDurableCheckpointBacking(backing)) {
    return publicationDenied("backing_not_durable", "durable completed backing verification is incomplete");
  }

  const binding: CheckpointPublicationBinding = {
    descriptor,
    expected_current_revision: attempt.current_published_revision,
    next_current: {
      checkpoint_id: descriptor.checkpoint_id,
      checkpoint_revision: descriptor.checkpoint_revision,
    },
  };
  const authorization = {
    ...binding,
    binding_sha256: checkpointPublicationBindingSha256(binding),
  } as CheckpointPublicationAuthorization;
  return { allowed: true, authorization };
}

export interface CheckpointSaveOperationRecord {
  idempotency_key: string;
  input_hash: string;
  checkpoint_id: string | null;
}

export type CheckpointSaveIdempotencyVerdict =
  | { kind: "admit_new" }
  | { kind: "observe_existing"; existing: CheckpointSaveOperationRecord }
  | { kind: "conflict"; existing: CheckpointSaveOperationRecord };

/** Response loss retry observes the same durable op; it never authorizes recapture. */
export function resolveCheckpointSaveIdempotency(
  existing: CheckpointSaveOperationRecord | undefined,
  request: Pick<CheckpointSaveOperationRecord, "idempotency_key" | "input_hash">,
): CheckpointSaveIdempotencyVerdict {
  if (existing == null) return { kind: "admit_new" };
  if (existing.idempotency_key === request.idempotency_key && existing.input_hash === request.input_hash) {
    return { kind: "observe_existing", existing };
  }
  return { kind: "conflict", existing };
}

export const CurrentCheckpointRefSchema = z
  .object({ checkpoint_id: IdSchema, checkpoint_revision: z.number().int().positive() })
  .strict();
export type CurrentCheckpointRef = z.infer<typeof CurrentCheckpointRefSchema>;

export const CheckpointRestoreRequestSchema = z
  .object({
    tenant: z.string().min(1),
    env_id: IdSchema,
    current_ref: CurrentCheckpointRefSchema.nullable(),
    workspace_contract_version: z.literal(WORKSPACE_CONTRACT_VERSION),
    runtime_revision_id: IdSchema,
    runtime_platform: z.string().min(1),
    runtime_manifest_digest: ManifestDigestSchema,
  })
  .strict();
export type CheckpointRestoreRequest = z.infer<typeof CheckpointRestoreRequestSchema>;

export const RestoreBackingObservationSchema = z
  .object({
    available: z.boolean(),
    archive_sha256: Sha256HexSchema,
    archive_size_bytes: ByteCountSchema,
    manifest_sha256: Sha256HexSchema,
    manifest_size_bytes: ByteCountSchema,
  })
  .strict();
export type RestoreBackingObservation = z.infer<typeof RestoreBackingObservationSchema>;

export const CheckpointRestoreFailureCodeSchema = z.enum([
  "absent_current",
  "missing_descriptor",
  "missing_backing",
  "wrong_checkpoint",
  "wrong_tenant",
  "wrong_environment",
  "wrong_revision",
  "wrong_workspace_version",
  "wrong_runtime_revision",
  "wrong_platform",
  "wrong_runtime_manifest",
  "corrupt_archive",
  "corrupt_manifest",
  "size_mismatch",
]);
export type CheckpointRestoreFailureCode = z.infer<typeof CheckpointRestoreFailureCodeSchema>;
export type CheckpointRestoreCompatibility =
  | { compatible: true; descriptor: CheckpointDescriptor }
  | { compatible: false; code: CheckpointRestoreFailureCode; reason: string };

function restoreRejected(code: CheckpointRestoreFailureCode, reason: string): CheckpointRestoreCompatibility {
  return { compatible: false, code, reason };
}

export function checkCheckpointRestoreCompatibility(
  request: CheckpointRestoreRequest,
  descriptor: CheckpointDescriptor | undefined,
  backing: RestoreBackingObservation | undefined,
): CheckpointRestoreCompatibility {
  if (request.current_ref == null) return restoreRejected("absent_current", "environment has no current checkpoint reference");
  if (descriptor == null) return restoreRejected("missing_descriptor", "referenced checkpoint descriptor is missing");
  if (descriptor.checkpoint_id !== request.current_ref.checkpoint_id) return restoreRejected("wrong_checkpoint", "descriptor is not the pinned current checkpoint");
  if (descriptor.tenant !== request.tenant) return restoreRejected("wrong_tenant", "checkpoint belongs to another tenant");
  if (descriptor.env_id !== request.env_id) return restoreRejected("wrong_environment", "checkpoint belongs to another Environment");
  if (descriptor.checkpoint_revision !== request.current_ref.checkpoint_revision) return restoreRejected("wrong_revision", "checkpoint revision differs from pinned current reference");
  if (descriptor.workspace_contract_version !== request.workspace_contract_version) {
    return restoreRejected("wrong_workspace_version", "workspace contract version is incompatible");
  }
  if (descriptor.runtime.revision_id !== request.runtime_revision_id) return restoreRejected("wrong_runtime_revision", "RuntimeRevision identity is incompatible");
  if (descriptor.runtime.platform !== request.runtime_platform) return restoreRejected("wrong_platform", "runtime platform is incompatible");
  if (descriptor.runtime.manifest_digest !== request.runtime_manifest_digest) {
    return restoreRejected("wrong_runtime_manifest", "runtime manifest digest is incompatible");
  }
  if (backing == null || !backing.available) return restoreRejected("missing_backing", "checkpoint backing object is unavailable");
  if (backing.archive_sha256 !== descriptor.archive.sha256) return restoreRejected("corrupt_archive", "archive hash does not match descriptor");
  if (backing.manifest_sha256 !== descriptor.manifest.sha256) return restoreRejected("corrupt_manifest", "manifest hash does not match descriptor");
  if (backing.archive_size_bytes !== descriptor.archive.size_bytes || backing.manifest_size_bytes !== descriptor.manifest.size_bytes) {
    return restoreRejected("size_mismatch", "checkpoint backing size does not match descriptor");
  }
  return { compatible: true, descriptor };
}

export const StagedRestoreValidationSchema = z
  .object({
    complete: z.boolean(),
    safe_layout: z.boolean(),
    manifest_rechecked: z.boolean(),
    same_filesystem_install: z.boolean(),
  })
  .strict();
export type StagedRestoreValidation = z.infer<typeof StagedRestoreValidationSchema>;

/** Install permission only; this contract intentionally has no Environment READY transition. */
export function canInstallStagedRestore(
  compatibility: CheckpointRestoreCompatibility,
  staging: StagedRestoreValidation,
): boolean {
  return (
    compatibility.compatible &&
    staging.complete &&
    staging.safe_layout &&
    staging.manifest_rechecked &&
    staging.same_filesystem_install
  );
}

// Dependency-inversion ports only. Implementations belong to CHK002/CHK003.
export interface CheckpointCapturePort {
  capture(intent: { env_id: string; owner_id: string; op_id: string; workspace_root: typeof WORKSPACE_ROOT }): Promise<unknown>;
}

export interface CheckpointBackingPort {
  putImmutable(input: { checkpoint_id: string; archive_sha256: string; manifest_sha256: string }): Promise<ImmutableObjectRef>;
  verifyImmutable(input: { object_ref: ImmutableObjectRef }): Promise<DurableCheckpointBacking>;
}

export interface CheckpointPublicationPort {
  /** Implementations re-check isCheckpointPublicationAuthorizationIntact inside the metadata transaction. */
  publishAtomically(input: { authorization: CheckpointPublicationAuthorization }): Promise<CurrentCheckpointRef>;
}

export interface StagedRestorePort {
  stage(input: { descriptor: CheckpointDescriptor }): Promise<StagedRestoreValidation>;
  install(input: { descriptor: CheckpointDescriptor; staging: StagedRestoreValidation }): Promise<unknown>;
}
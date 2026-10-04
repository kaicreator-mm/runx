import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import { TextDecoder } from "node:util";
import {
  CheckpointDescriptorSchema,
  CheckpointRestoreRequestSchema,
  RuntimeRevisionRecordSchema,
  WorkspaceManifestLimitsSchema,
  canInstallStagedRestore,
  checkCheckpointRestoreCompatibility,
  validateWorkspaceManifest,
  type CheckpointDescriptor,
  type CheckpointRestoreCompatibility,
  type CheckpointRestoreRequest,
  type RuntimeRevisionRecord,
  type ValidatedWorkspaceManifest,
  type WorkspaceManifestEntry,
  type WorkspaceManifestLimits,
} from "@ecf/contracts";

const TAR_BLOCK = 512;

export type CheckpointRestoreStatus =
  | "INSTALLED"
  | "CHECKPOINT_MISSING"
  | "CHECKPOINT_CORRUPT"
  | "CHECKPOINT_WRONG_MEMBERSHIP"
  | "CHECKPOINT_INCOMPATIBLE"
  | "UNSAFE_MEMBER"
  | "QUOTA_EXCEEDED"
  | "STAGING_INTERRUPTED";

const OUTCOME_STATUSES = new Set<CheckpointRestoreStatus>([
  "INSTALLED",
  "CHECKPOINT_MISSING",
  "CHECKPOINT_CORRUPT",
  "CHECKPOINT_WRONG_MEMBERSHIP",
  "CHECKPOINT_INCOMPATIBLE",
  "UNSAFE_MEMBER",
  "QUOTA_EXCEEDED",
  "STAGING_INTERRUPTED",
]);

export type CheckpointRestoreOutcome =
  | { status: "INSTALLED"; checkpoint_id: string; target_root: string }
  | {
      status: Exclude<CheckpointRestoreStatus, "INSTALLED">;
      reason: string;
      member?: string;
    };

export interface CheckpointRestoreReadPort {
  getBytes(key: string): Promise<Uint8Array | undefined>;
  head(key: string): Promise<{ size_bytes: number } | undefined>;
}

export interface CheckpointRestoreLimitAuthority {
  policy: WorkspaceManifestLimits;
  worker: WorkspaceManifestLimits;
}

export interface CheckpointRestoreDeps {
  storage: CheckpointRestoreReadPort;
  resolveRuntimeRevision: (
    revisionId: string,
  ) => RuntimeRevisionRecord | undefined | Promise<RuntimeRevisionRecord | undefined>;
  limits: CheckpointRestoreLimitAuthority;
  stagingParent: string;
}

export type CheckpointRestoreInput = CheckpointRestoreRequest & {
  descriptor: CheckpointDescriptor;
  targetRoot: string;
  runtimeLimits: WorkspaceManifestLimits;
};

export interface CheckpointRestorer {
  restore(input: CheckpointRestoreInput): Promise<CheckpointRestoreOutcome>;
}

type InventoryEntry =
  | { kind: "directory"; path: string; mode: number }
  | { kind: "file"; path: string; mode: number; bytes: Uint8Array; size_bytes: number; sha256: string }
  | { kind: "symlink"; path: string; target: string };

declare const validatedArchiveInventoryBrand: unique symbol;
export type ValidatedArchiveInventory = {
  readonly entry_count: number;
  readonly [validatedArchiveInventoryBrand]: true;
};

declare const validatedStagedRestoreBrand: unique symbol;
/**
 * Opaque install-authority proof for a verified staging tree. Minted only by
 * {@link verifyStagedCheckpointRestore} after manifest agreement AND the CHK003
 * install-layout rules ({@link assertStagedInstallLayout}) have passed, so a
 * proof can never exist for a tree the install-scope archive validator would
 * reject as `UNSAFE_MEMBER` (CHK003 SEC1, #200). Package-internal: not part of
 * the public `@ecf/node-agent` API.
 */
export type ValidatedStagedRestore = {
  readonly staging_root: string;
  readonly manifest_digest: string;
  readonly [validatedStagedRestoreBrand]: true;
};

interface InventoryPrivate {
  entries: readonly InventoryEntry[];
  manifest: ValidatedWorkspaceManifest;
  safety: CheckpointArchiveSafetyScope;
}

type StagedSnapshotEntry =
  | { kind: "directory"; path: string; mode: number; size_bytes: number; dev: number; ino: number }
  | { kind: "file"; path: string; mode: number; size_bytes: number; sha256: string; dev: number; ino: number }
  | { kind: "symlink"; path: string; mode: number; size_bytes: number; target: string; dev: number; ino: number };

interface StagedRootIdentity {
  dev: number;
  ino: number;
  uid: number;
  mode: number;
}

type StagedLstat = Awaited<ReturnType<typeof lstat>>;

interface StagedPrivate {
  stagingRoot: string;
  targetRoot: string;
  manifestDigest: string;
  manifestEntries: readonly WorkspaceManifestEntry[];
  rootIdentity: StagedRootIdentity;
  snapshot: readonly StagedSnapshotEntry[];
  validation: {
    complete: true;
    safe_layout: true;
    manifest_rechecked: true;
    same_filesystem_install: true;
  };
}

const inventoryPrivate = new WeakMap<object, InventoryPrivate>();
const stagedPrivate = new WeakMap<object, StagedPrivate>();

class RestoreFault extends Error {
  readonly status: Exclude<CheckpointRestoreStatus, "INSTALLED">;
  readonly member: string | undefined;

  constructor(status: Exclude<CheckpointRestoreStatus, "INSTALLED">, message: string, member?: string) {
    super(message);
    this.status = status;
    this.member = member;
  }
}

function exactObject(value: unknown, name: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedSet.has(key)) throw new TypeError(`${name} contains unsupported key ${key}`);
  }
  return record;
}

function assertExactKeys(record: Record<string, unknown>, name: string, required: readonly string[]): void {
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) throw new TypeError(`${name}.${key} is required`);
  }
}

function strictReadPort(value: unknown): CheckpointRestoreReadPort {
  const record = exactObject(value, "storage", ["getBytes", "head"]);
  assertExactKeys(record, "storage", ["getBytes", "head"]);
  if (typeof record.getBytes !== "function" || typeof record.head !== "function") {
    throw new TypeError("storage must expose only getBytes/head functions");
  }
  return value as CheckpointRestoreReadPort;
}

function canonicalAbsoluteRoot(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || !path.isAbsolute(value)) {
    throw new TypeError(`${name} must be an absolute path`);
  }
  const normalized = path.normalize(value);
  if (normalized !== value || normalized === path.parse(normalized).root) {
    throw new TypeError(`${name} must be canonical and must not be a filesystem root`);
  }
  return normalized;
}

function parseDeps(value: CheckpointRestoreDeps): {
  storage: CheckpointRestoreReadPort;
  resolveRuntimeRevision: CheckpointRestoreDeps["resolveRuntimeRevision"];
  limits: CheckpointRestoreLimitAuthority;
  stagingParent: string;
} {
  const record = exactObject(value, "checkpoint restore deps", ["storage", "resolveRuntimeRevision", "limits", "stagingParent"]);
  assertExactKeys(record, "checkpoint restore deps", ["storage", "resolveRuntimeRevision", "limits", "stagingParent"]);
  if (typeof record.resolveRuntimeRevision !== "function") throw new TypeError("resolveRuntimeRevision must be a function");
  const limitRecord = exactObject(record.limits, "restore limits", ["policy", "worker"]);
  assertExactKeys(limitRecord, "restore limits", ["policy", "worker"]);
  const policy = WorkspaceManifestLimitsSchema.parse(limitRecord.policy);
  const worker = WorkspaceManifestLimitsSchema.parse(limitRecord.worker);
  return {
    storage: strictReadPort(record.storage),
    resolveRuntimeRevision: record.resolveRuntimeRevision as CheckpointRestoreDeps["resolveRuntimeRevision"],
    limits: { policy, worker },
    stagingParent: canonicalAbsoluteRoot(record.stagingParent, "stagingParent"),
  };
}

function parseInput(input: CheckpointRestoreInput): {
  request: CheckpointRestoreRequest;
  descriptor: CheckpointDescriptor;
  targetRoot: string;
  runtimeLimits: WorkspaceManifestLimits;
} {
  const allowed = [
    "tenant",
    "env_id",
    "current_ref",
    "workspace_contract_version",
    "runtime_revision_id",
    "runtime_platform",
    "runtime_manifest_digest",
    "descriptor",
    "targetRoot",
    "runtimeLimits",
  ] as const;
  const record = exactObject(input, "checkpoint restore input", allowed);
  assertExactKeys(record, "checkpoint restore input", allowed);
  const parsedRequest = CheckpointRestoreRequestSchema.safeParse({
    tenant: record.tenant,
    env_id: record.env_id,
    current_ref: record.current_ref,
    workspace_contract_version: record.workspace_contract_version,
    runtime_revision_id: record.runtime_revision_id,
    runtime_platform: record.runtime_platform,
    runtime_manifest_digest: record.runtime_manifest_digest,
  });
  if (!parsedRequest.success) {
    throw new RestoreFault("CHECKPOINT_INCOMPATIBLE", "checkpoint restore request is invalid or incompatible");
  }
  const parsedDescriptor = CheckpointDescriptorSchema.safeParse(record.descriptor);
  if (!parsedDescriptor.success) {
    throw new RestoreFault("CHECKPOINT_CORRUPT", "checkpoint descriptor is invalid");
  }
  const parsedRuntimeLimits = WorkspaceManifestLimitsSchema.safeParse(record.runtimeLimits);
  if (!parsedRuntimeLimits.success) {
    throw new RestoreFault("QUOTA_EXCEEDED", "runtime restore limit authority is missing or invalid");
  }
  return {
    request: parsedRequest.data,
    descriptor: parsedDescriptor.data,
    targetRoot: canonicalAbsoluteRoot(record.targetRoot, "targetRoot"),
    runtimeLimits: parsedRuntimeLimits.data,
  };
}

function effectiveLimits(
  runtime: WorkspaceManifestLimits,
  policy: WorkspaceManifestLimits,
  worker: WorkspaceManifestLimits,
): WorkspaceManifestLimits {
  return {
    max_entries: Math.min(runtime.max_entries, policy.max_entries, worker.max_entries),
    max_file_bytes: Math.min(runtime.max_file_bytes, policy.max_file_bytes, worker.max_file_bytes),
    max_total_file_bytes: Math.min(runtime.max_total_file_bytes, policy.max_total_file_bytes, worker.max_total_file_bytes),
  };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sanitizedEvidence(value: unknown): string {
  let text = typeof value === "string" ? value : "restore operation failed";
  text = text.replace(/https?:\/\/[^\s]+/gi, "[redacted-url]");
  text = text.replace(/(?:token|secret|password|credential|access[_-]?key)\s*[=:]\s*[^\s,;]+/gi, "$1=[redacted]");
  text = text.replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]+/g, "[redacted-uri]");
  text = text.replace(/[\r\n\t]+/g, " ").trim();
  return (text || "restore operation failed").slice(0, 512);
}

function safeMemberEvidence(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value.startsWith("/") || value.includes("\\") || value.includes("\0") || value.split("/").includes("..")) return "[unsafe-member]";
  return value.slice(0, 256);
}

export function createCheckpointRestoreOutcome(input: unknown): CheckpointRestoreOutcome {
  const record = exactObject(input, "checkpoint restore outcome", ["status", "reason", "member", "checkpoint_id", "target_root"]);
  if (typeof record.status !== "string" || !OUTCOME_STATUSES.has(record.status as CheckpointRestoreStatus)) {
    throw new TypeError("unknown checkpoint restore outcome status");
  }
  if (record.status === "INSTALLED") {
    if (typeof record.checkpoint_id !== "string" || typeof record.target_root !== "string") {
      throw new TypeError("INSTALLED requires checkpoint_id and target_root");
    }
    if (record.reason !== undefined || record.member !== undefined) throw new TypeError("INSTALLED must not carry failure evidence");
    return { status: "INSTALLED", checkpoint_id: record.checkpoint_id, target_root: record.target_root };
  }
  if (record.checkpoint_id !== undefined || record.target_root !== undefined) {
    throw new TypeError("failure outcome must not carry installed facts");
  }
  if (typeof record.reason !== "string") throw new TypeError("failure outcome requires a reason");
  if (record.member !== undefined && typeof record.member !== "string") throw new TypeError("failure outcome member evidence must be a string");
  const reason = sanitizedEvidence(record.reason);
  const member = typeof record.member === "string" ? safeMemberEvidence(record.member) : undefined;
  return member === undefined
    ? { status: record.status as Exclude<CheckpointRestoreStatus, "INSTALLED">, reason }
    : { status: record.status as Exclude<CheckpointRestoreStatus, "INSTALLED">, reason, member };
}

function failure(status: Exclude<CheckpointRestoreStatus, "INSTALLED">, reason: string, member?: string): CheckpointRestoreOutcome {
  return createCheckpointRestoreOutcome({ status, reason, ...(member === undefined ? {} : { member }) });
}

function compatibilityFailure(compatibility: Exclude<CheckpointRestoreCompatibility, { compatible: true }>): RestoreFault {
  switch (compatibility.code) {
    case "absent_current":
    case "missing_descriptor":
    case "missing_backing":
      return new RestoreFault("CHECKPOINT_MISSING", compatibility.reason);
    case "wrong_checkpoint":
    case "wrong_tenant":
    case "wrong_environment":
    case "wrong_revision":
      return new RestoreFault("CHECKPOINT_WRONG_MEMBERSHIP", compatibility.reason);
    case "wrong_workspace_version":
    case "wrong_runtime_revision":
    case "wrong_platform":
    case "wrong_runtime_manifest":
      return new RestoreFault("CHECKPOINT_INCOMPATIBLE", compatibility.reason);
    case "corrupt_archive":
    case "corrupt_manifest":
    case "size_mismatch":
      return new RestoreFault("CHECKPOINT_CORRUPT", compatibility.reason);
  }
  return new RestoreFault("CHECKPOINT_INCOMPATIBLE", "unsupported checkpoint compatibility failure");
}

function requirePreBackingCompatibility(request: CheckpointRestoreRequest, descriptor: CheckpointDescriptor): void {
  const compatibility = checkCheckpointRestoreCompatibility(request, descriptor, undefined);
  if (!compatibility.compatible && compatibility.code !== "missing_backing") throw compatibilityFailure(compatibility);
}

function requireRuntimeRevision(recordValue: unknown, request: CheckpointRestoreRequest, descriptor: CheckpointDescriptor): void {
  const parsed = RuntimeRevisionRecordSchema.safeParse(recordValue);
  if (!parsed.success) throw new RestoreFault("CHECKPOINT_INCOMPATIBLE", "runtime revision is absent or invalid");
  const revision = parsed.data;
  const visible = revision.visibility === "shared" || revision.tenant === request.tenant;
  if (
    !visible ||
    revision.revision_id !== request.runtime_revision_id ||
    revision.state !== "READY" ||
    !revision.publication.complete ||
    !revision.publication.platform_verified ||
    revision.platform !== descriptor.runtime.platform ||
    revision.manifest_digest !== descriptor.runtime.manifest_digest
  ) {
    throw new RestoreFault("CHECKPOINT_INCOMPATIBLE", "runtime revision projection does not match checkpoint identity");
  }
}

function decodeUtf8(bytes: Uint8Array, context: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new RestoreFault("CHECKPOINT_CORRUPT", `${context} is not valid UTF-8`);
  }
}

function decodeField(bytes: Uint8Array): string {
  const zero = bytes.indexOf(0);
  const slice = zero >= 0 ? bytes.subarray(0, zero) : bytes;
  return decodeUtf8(slice, "TAR text field").trimEnd();
}

function tarNumber(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0;
  if (((bytes[0] ?? 0) & 0x80) !== 0) {
    const copy = Uint8Array.from(bytes);
    copy[0] = (copy[0] ?? 0) & 0x7f;
    let value = 0n;
    for (const byte of copy) value = (value << 8n) | BigInt(byte);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RestoreFault("CHECKPOINT_CORRUPT", "tar numeric field exceeds safe integer range");
    return Number(value);
  }
  const raw = decodeField(bytes).trim();
  if (raw === "") return 0;
  if (!/^[0-7]+$/.test(raw)) throw new RestoreFault("CHECKPOINT_CORRUPT", "tar numeric field is malformed");
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new RestoreFault("CHECKPOINT_CORRUPT", "tar numeric field is out of range");
  return value;
}

function allZero(block: Uint8Array): boolean {
  for (const byte of block) if (byte !== 0) return false;
  return true;
}

function verifyTarChecksum(header: Uint8Array): void {
  const expected = tarNumber(header.subarray(148, 156));
  let sum = 0;
  for (let i = 0; i < header.length; i += 1) sum += i >= 148 && i < 156 ? 32 : (header[i] ?? 0);
  if (expected !== sum) throw new RestoreFault("CHECKPOINT_CORRUPT", "tar header checksum mismatch");
}

function parsePax(payload: Uint8Array): Map<string, string> {
  const attributes = new Map<string, string>();
  let offset = 0;
  while (offset < payload.length) {
    let space = offset;
    while (space < payload.length && payload[space] !== 0x20) space += 1;
    if (space === payload.length) throw new RestoreFault("CHECKPOINT_CORRUPT", "PAX record has no length delimiter");
    const lengthText = new TextDecoder("ascii").decode(payload.subarray(offset, space));
    if (!/^[1-9][0-9]*$/.test(lengthText)) throw new RestoreFault("CHECKPOINT_CORRUPT", "PAX record length is malformed");
    const length = Number(lengthText);
    if (!Number.isSafeInteger(length) || length <= 0 || offset + length > payload.length) {
      throw new RestoreFault("CHECKPOINT_CORRUPT", "PAX record length exceeds payload");
    }
    const record = decodeUtf8(payload.subarray(space + 1, offset + length), "PAX record");
    if (!record.endsWith("\n")) throw new RestoreFault("CHECKPOINT_CORRUPT", "PAX record is not newline terminated");
    const body = record.slice(0, -1);
    const equals = body.indexOf("=");
    if (equals <= 0) throw new RestoreFault("CHECKPOINT_CORRUPT", "PAX record is malformed");
    attributes.set(body.slice(0, equals), body.slice(equals + 1));
    offset += length;
  }
  return attributes;
}

function paxSize(attributes: Map<string, string>, fallback: number): number {
  const raw = attributes.get("size");
  if (raw === undefined) return fallback;
  if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) throw new RestoreFault("CHECKPOINT_CORRUPT", "PAX size is malformed");
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new RestoreFault("CHECKPOINT_CORRUPT", "PAX size exceeds safe integer range");
  return value;
}

function memberPathProblem(memberPath: string): string | undefined {
  if (memberPath.length === 0) return "empty member path";
  if (memberPath.includes("\0")) return "NUL member path";
  if (memberPath.startsWith("/") || memberPath.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(memberPath)) return "absolute member path";
  if (memberPath.includes("\\")) return "non-POSIX member path";
  const parts = memberPath.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return "noncanonical or traversing member path";
  return undefined;
}

function canonicalTarPath(raw: string, directory: boolean): string {
  const candidate = directory && raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const problem = memberPathProblem(candidate);
  if (problem !== undefined) throw new RestoreFault("UNSAFE_MEMBER", problem, candidate);
  return candidate;
}

function validateSymlinkTarget(memberPath: string, target: string): void {
  if (
    target.length === 0 ||
    target.includes("\0") ||
    target.startsWith("/") ||
    target.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/.test(target) ||
    target.includes("\\")
  ) {
    throw new RestoreFault("UNSAFE_MEMBER", "unsafe symlink target", memberPath);
  }
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(memberPath), target));
  if (resolved === ".." || resolved.startsWith("../") || path.posix.isAbsolute(resolved)) {
    throw new RestoreFault("UNSAFE_MEMBER", "symlink target escapes workspace", memberPath);
  }
}

function compareEntryToManifest(entry: InventoryEntry, expected: WorkspaceManifestEntry): void {
  if (entry.kind !== expected.kind) throw new RestoreFault("CHECKPOINT_CORRUPT", "archive entry kind differs from manifest", entry.path);
  if (entry.kind === "directory" && expected.kind === "directory" && entry.mode !== expected.mode) {
    throw new RestoreFault("CHECKPOINT_CORRUPT", "directory mode differs from manifest", entry.path);
  }
  if (entry.kind === "file" && expected.kind === "file") {
    if (entry.mode !== expected.mode || entry.size_bytes !== expected.size_bytes || entry.sha256 !== expected.sha256) {
      throw new RestoreFault("CHECKPOINT_CORRUPT", "file bytes or mode differ from manifest", entry.path);
    }
  }
  if (entry.kind === "symlink" && expected.kind === "symlink" && entry.target !== expected.target) {
    throw new RestoreFault("CHECKPOINT_CORRUPT", "symlink target differs from manifest", entry.path);
  }
}

/**
 * Safety scope for {@link validateCheckpointArchive}. "install" (default) is
 * the CHK003 restore-time authority, byte-identical to the merged CHK003
 * posture. "capture" is the CHK002 capture self-check scope per
 * CONTROLLER_ADJUDICATION Q7 (#124): symlink target text is opaque (L2 §7),
 * so install-safety of the link text is deferred to CHK003 restore time.
 * The scope is bound into the returned proof's private state: only an
 * install-scope proof authorizes {@link extractValidatedCheckpointArchive}
 * (CHK002 R2 P1-01, #198).
 */
export type CheckpointArchiveSafetyScope = "install" | "capture";

/**
 * One archive parser, one rule set, two safety scopes. Everything except the
 * symlink target-text install rule is byte-identical in both scopes: manifest
 * revalidation, member path canonicality, duplicate detection, unsupported
 * member kinds, quota limits, end markers, trailing bytes, the
 * symlink-ancestor write rule, and full membership/kind/mode/size/sha256/
 * target-text agreement with the manifest. No forked interpretation exists.
 */
export function validateCheckpointArchive(
  archiveBytes: Uint8Array,
  manifest: ValidatedWorkspaceManifest,
  limits: WorkspaceManifestLimits,
  safety: CheckpointArchiveSafetyScope = "install",
): ValidatedArchiveInventory {
  const revalidatedManifest = validateWorkspaceManifest(manifest, limits);
  if (!revalidatedManifest.ok) throw mapManifestValidationFailure(revalidatedManifest.code, revalidatedManifest.reason);
  const trustedManifest = revalidatedManifest.manifest;
  if (archiveBytes.length === 0 || archiveBytes.length % TAR_BLOCK !== 0) {
    throw new RestoreFault("CHECKPOINT_CORRUPT", "archive is not a complete uncompressed TAR stream");
  }
  const archive = Uint8Array.from(archiveBytes);
  const entries: InventoryEntry[] = [];
  const seen = new Set<string>();
  let totalFileBytes = 0;
  let offset = 0;
  let zeroBlocks = 0;
  let pendingPax = new Map<string, string>();
  let globalPax = new Map<string, string>();

  while (offset + TAR_BLOCK <= archive.length) {
    const header = archive.subarray(offset, offset + TAR_BLOCK);
    if (allZero(header)) {
      zeroBlocks += 1;
      offset += TAR_BLOCK;
      if (zeroBlocks >= 2) break;
      continue;
    }
    if (zeroBlocks !== 0) throw new RestoreFault("CHECKPOINT_CORRUPT", "non-zero TAR header follows end marker");
    verifyTarChecksum(header);
    const rawName = decodeField(header.subarray(0, 100));
    const prefix = decodeField(header.subarray(345, 500));
    const headerPath = prefix ? `${prefix}/${rawName}` : rawName;
    const rawSize = tarNumber(header.subarray(124, 136));
    const mode = tarNumber(header.subarray(100, 108)) & 0o777;
    const typeByte = header[156] ?? 0;
    const type = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const linkName = decodeField(header.subarray(157, 257));
    const dataStart = offset + TAR_BLOCK;

    if (type === "x" || type === "g") {
      const dataEnd = dataStart + rawSize;
      if (dataEnd > archive.length) throw new RestoreFault("CHECKPOINT_CORRUPT", "PAX payload exceeds archive bounds");
      const parsed = parsePax(archive.subarray(dataStart, dataEnd));
      if (type === "g") globalPax = new Map([...globalPax, ...parsed]);
      else pendingPax = parsed;
      offset = dataStart + Math.ceil(rawSize / TAR_BLOCK) * TAR_BLOCK;
      continue;
    }

    const attrs = new Map([...globalPax, ...pendingPax]);
    pendingPax = new Map();
    const size = paxSize(attrs, rawSize);
    const dataEnd = dataStart + size;
    if (dataEnd > archive.length) throw new RestoreFault("CHECKPOINT_CORRUPT", "archive member exceeds archive bounds");
    const effectiveName = attrs.get("path") ?? headerPath;
    const directory = type === "5";
    const memberPath = canonicalTarPath(effectiveName, directory);
    if (seen.has(memberPath)) throw new RestoreFault("UNSAFE_MEMBER", "duplicate archive member", memberPath);
    seen.add(memberPath);

    let entry: InventoryEntry;
    if (type === "0") {
      if (size > limits.max_file_bytes) throw new RestoreFault("QUOTA_EXCEEDED", "archive member exceeds effective per-file limit", memberPath);
      totalFileBytes += size;
      if (totalFileBytes > limits.max_total_file_bytes) throw new RestoreFault("QUOTA_EXCEEDED", "archive exceeds effective total-file-byte limit");
      const bytes = Uint8Array.from(archive.subarray(dataStart, dataEnd));
      entry = { kind: "file", path: memberPath, mode, bytes, size_bytes: size, sha256: sha256(bytes) };
    } else if (type === "5") {
      if (size !== 0) throw new RestoreFault("CHECKPOINT_CORRUPT", "directory member carries data", memberPath);
      entry = { kind: "directory", path: memberPath, mode };
    } else if (type === "2") {
      if (size !== 0) throw new RestoreFault("CHECKPOINT_CORRUPT", "symlink member carries data", memberPath);
      const target = attrs.get("linkpath") ?? linkName;
      // Capture scope (CONTROLLER_ADJUDICATION Q7): target text is opaque, so
      // install-safety of the link text is CHK003 restore-time authority only.
      if (safety === "install") validateSymlinkTarget(memberPath, target);
      entry = { kind: "symlink", path: memberPath, target };
    } else {
      throw new RestoreFault("UNSAFE_MEMBER", "unsupported member kind", memberPath);
    }
    entries.push(entry);
    if (entries.length > limits.max_entries) throw new RestoreFault("QUOTA_EXCEEDED", "archive exceeds effective entry-count limit");
    offset = dataStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }

  if (zeroBlocks < 2) throw new RestoreFault("CHECKPOINT_CORRUPT", "archive is missing the two-block TAR end marker");
  for (; offset < archive.length; offset += 1) {
    if (archive[offset] !== 0) throw new RestoreFault("CHECKPOINT_CORRUPT", "archive has non-zero trailing bytes");
  }

  const symlinks = new Set(entries.filter((entry) => entry.kind === "symlink").map((entry) => entry.path));
  for (const entry of entries) {
    const parts = entry.path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      const ancestor = parts.slice(0, i).join("/");
      if (symlinks.has(ancestor)) throw new RestoreFault("UNSAFE_MEMBER", "archive writes below symlink ancestor", entry.path);
    }
  }

  const expected = new Map(trustedManifest.entries.map((entry) => [entry.path, entry] as const));
  if (entries.length !== expected.size) throw new RestoreFault("CHECKPOINT_CORRUPT", "archive member count differs from manifest");
  for (const entry of entries) {
    const manifestEntry = expected.get(entry.path);
    if (manifestEntry === undefined) throw new RestoreFault("CHECKPOINT_CORRUPT", "archive contains member absent from manifest", entry.path);
    compareEntryToManifest(entry, manifestEntry);
    expected.delete(entry.path);
  }
  if (expected.size !== 0) throw new RestoreFault("CHECKPOINT_CORRUPT", "archive is missing manifest members");

  const proof = { entry_count: entries.length } as ValidatedArchiveInventory;
  inventoryPrivate.set(proof as object, { entries, manifest: trustedManifest, safety });
  return proof;
}

async function requireRealCanonicalDirectory(root: string): Promise<void> {
  const real = await realpath(root);
  if (real !== root) throw new Error("path contains a symlink or noncanonical component");
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("path must be a real directory");
}

export async function extractValidatedCheckpointArchive(
  inventory: ValidatedArchiveInventory,
  stagingRoot: string,
): Promise<void> {
  const privateInventory = inventoryPrivate.get(inventory as object);
  if (privateInventory === undefined) throw new TypeError("validated archive inventory proof is required");
  // Scope-bound proof (CHK002 R2 P1-01, #198): the safety scope is part of the
  // private proof state, so a capture-scope self-check proof is not an install
  // authority. Its symlink target text was never install-checked (Q7 defers
  // that to CHK003 restore time), so extraction — the only proof-consuming
  // filesystem-effect entry — refuses any non-install proof BEFORE any
  // filesystem effect (before the staging root is even probed).
  if (privateInventory.safety !== "install") {
    throw new TypeError("validated archive inventory proof is not install-authorized (capture-scope proofs are capture self-check only)");
  }
  const root = canonicalAbsoluteRoot(stagingRoot, "stagingRoot");
  await requireRealCanonicalDirectory(root);

  const directories = privateInventory.entries.filter((entry): entry is Extract<InventoryEntry, { kind: "directory" }> => entry.kind === "directory");
  const files = privateInventory.entries.filter((entry): entry is Extract<InventoryEntry, { kind: "file" }> => entry.kind === "file");
  const links = privateInventory.entries.filter((entry): entry is Extract<InventoryEntry, { kind: "symlink" }> => entry.kind === "symlink");

  for (const entry of [...directories].sort((a, b) => a.path.split("/").length - b.path.split("/").length)) {
    await mkdir(path.join(root, ...entry.path.split("/")), { mode: 0o700 });
  }
  for (const entry of files) {
    const destination = path.join(root, ...entry.path.split("/"));
    const handle = await open(destination, "wx", 0o600);
    try {
      await handle.writeFile(entry.bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(destination, entry.mode);
  }
  for (const entry of links) {
    const destination = path.join(root, ...entry.path.split("/"));
    await symlink(entry.target, destination);
  }
  for (const entry of [...directories].sort((a, b) => b.path.split("/").length - a.path.split("/").length)) {
    await chmod(path.join(root, ...entry.path.split("/")), entry.mode);
  }
}

function rootIdentity(info: StagedLstat): StagedRootIdentity {
  return { dev: Number(info.dev), ino: Number(info.ino), uid: Number(info.uid), mode: Number(info.mode) & 0o777 };
}

function rootIdentityEqual(left: StagedRootIdentity, right: StagedRootIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.uid === right.uid && left.mode === right.mode;
}

function assertPrivateStagingRoot(info: StagedLstat): void {
  if (!info.isDirectory() || info.isSymbolicLink()) throw new RestoreFault("STAGING_INTERRUPTED", "staging root is not a real directory");
  if ((Number(info.mode) & 0o777) !== 0o700) throw new RestoreFault("STAGING_INTERRUPTED", "staging root permissions are not private");
  const getuid = Reflect.get(process, "getuid");
  if (typeof getuid === "function") {
    const uid = (getuid as () => number).call(process);
    if (Number(info.uid) !== uid) throw new RestoreFault("STAGING_INTERRUPTED", "staging root is not owned by the process user");
  }
}

function copyManifestEntry(entry: WorkspaceManifestEntry): WorkspaceManifestEntry {
  if (entry.kind === "directory") return { kind: "directory", path: entry.path, mode: entry.mode };
  if (entry.kind === "file") {
    return { kind: "file", path: entry.path, mode: entry.mode, size_bytes: entry.size_bytes, sha256: entry.sha256 };
  }
  return { kind: "symlink", path: entry.path, target: entry.target };
}

async function collectStagedTree(root: string): Promise<Map<string, StagedSnapshotEntry>> {
  const out = new Map<string, StagedSnapshotEntry>();
  const visit = async (relative: string): Promise<void> => {
    const absolute = relative === "" ? root : path.join(root, ...relative.split("/"));
    const children = await readdir(absolute, { withFileTypes: true });
    for (const child of children) {
      const member = relative === "" ? child.name : `${relative}/${child.name}`;
      const problem = memberPathProblem(member);
      if (problem !== undefined) throw new Error(problem);
      const absoluteMember = path.join(root, ...member.split("/"));
      const info = await lstat(absoluteMember);
      const common = { path: member, mode: info.mode & 0o777, size_bytes: info.size, dev: info.dev, ino: info.ino };
      if (info.isSymbolicLink()) {
        out.set(member, { kind: "symlink", ...common, target: await readlink(absoluteMember) });
      } else if (info.isDirectory()) {
        out.set(member, { kind: "directory", ...common });
        await visit(member);
      } else if (info.isFile()) {
        const bytes = await readFile(absoluteMember);
        out.set(member, { kind: "file", ...common, size_bytes: bytes.byteLength, sha256: sha256(bytes) });
      } else {
        throw new Error("staged tree contains unsupported member kind");
      }
    }
  };
  await visit("");
  return out;
}

function stagedEntryMatchesManifest(observed: StagedSnapshotEntry, expected: WorkspaceManifestEntry): boolean {
  if (observed.kind !== expected.kind || observed.path !== expected.path) return false;
  if (observed.kind === "directory" && expected.kind === "directory") return observed.mode === expected.mode;
  if (observed.kind === "file" && expected.kind === "file") {
    return observed.mode === expected.mode && observed.size_bytes === expected.size_bytes && observed.sha256 === expected.sha256;
  }
  if (observed.kind === "symlink" && expected.kind === "symlink") return observed.target === expected.target;
  return false;
}

function stagedSnapshotEntryEqual(observed: StagedSnapshotEntry, expected: StagedSnapshotEntry): boolean {
  if (
    observed.kind !== expected.kind ||
    observed.path !== expected.path ||
    observed.mode !== expected.mode ||
    observed.size_bytes !== expected.size_bytes ||
    observed.dev !== expected.dev ||
    observed.ino !== expected.ino
  ) {
    return false;
  }
  if (observed.kind === "file" && expected.kind === "file") return observed.sha256 === expected.sha256;
  if (observed.kind === "symlink" && expected.kind === "symlink") return observed.target === expected.target;
  return observed.kind === "directory" && expected.kind === "directory";
}

function normalizeManifestDigest(value: string | undefined, manifest: ValidatedWorkspaceManifest): string {
  const digest = value ?? sha256(Buffer.from(JSON.stringify(manifest)));
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new TypeError("manifestDigest must be lowercase SHA-256 hex");
  return digest;
}

/**
 * One canonical CHK003 install-layout rule set for staged trees, applied by
 * {@link verifyStagedCheckpointRestore} BEFORE any install authority is minted
 * (CHK003 SEC1, #200). It calls the archive validator's own
 * {@link validateSymlinkTarget} helper — the same function object, so the
 * staged path and the default {@link validateCheckpointArchive} path cannot
 * drift — and applies the identical descendant-under-symlink-ancestor rule.
 * Any tree this function accepts is exactly as install-safe as one accepted by
 * install-scope archive validation; any tree it rejects fails with the same
 * typed `UNSAFE_MEMBER` outcome, before any filesystem effect.
 */
function assertStagedInstallLayout(entries: readonly StagedSnapshotEntry[]): void {
  const symlinks = new Set(entries.filter((entry) => entry.kind === "symlink").map((entry) => entry.path));
  for (const entry of entries) {
    const parts = entry.path.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      if (symlinks.has(parts.slice(0, i).join("/"))) {
        throw new RestoreFault("UNSAFE_MEMBER", "staged tree writes below symlink ancestor", entry.path);
      }
    }
    if (entry.kind === "symlink") validateSymlinkTarget(entry.path, entry.target);
  }
}

/**
 * Verify a caller-built staging tree and mint its install-authority proof.
 * Beyond staging-root identity/privacy, exact manifest agreement, and the
 * same-filesystem check, proof minting now enforces the CHK003 install-layout
 * rules via {@link assertStagedInstallLayout} (shared canonical helper with
 * archive validation): an absolute or root-escaping staged symlink — even with
 * a matching CHK001-validated manifest, whose link text CHK001 deliberately
 * treats as opaque (Q7, #124) — can never yield a `ValidatedStagedRestore`.
 * The proof therefore never exists for a tree the CHK003 default archive path
 * would reject as `UNSAFE_MEMBER`, and rejection happens before any filesystem
 * effect. Package-internal: not callable through the public package API; the
 * authorized flows are {@link createCheckpointRestorer} and the direct-construction
 * adversarial tests.
 */
export async function verifyStagedCheckpointRestore(
  stagingRoot: string,
  manifest: ValidatedWorkspaceManifest,
  targetRoot: string,
  manifestDigest?: string,
): Promise<ValidatedStagedRestore> {
  const root = canonicalAbsoluteRoot(stagingRoot, "stagingRoot");
  const target = canonicalAbsoluteRoot(targetRoot, "targetRoot");
  await requireRealCanonicalDirectory(root);
  const rootInfo = await lstat(root);
  assertPrivateStagingRoot(rootInfo);
  const observed = await collectStagedTree(root);
  if (observed.size !== manifest.entries.length) throw new RestoreFault("CHECKPOINT_CORRUPT", "staged tree member count differs from manifest");
  for (const expected of manifest.entries) {
    const actual = observed.get(expected.path);
    if (actual === undefined || !stagedEntryMatchesManifest(actual, expected)) {
      throw new RestoreFault("CHECKPOINT_CORRUPT", "staged tree differs from manifest", expected.path);
    }
  }
  // CHK003 SEC1 (#200): install-layout enforcement precedes proof minting —
  // a proof (and therefore `safe_layout:true`) cannot exist for a tree whose
  // symlink targets or layout the CHK003 install authority rejects.
  assertStagedInstallLayout(Array.from(observed.values()));
  const targetParent = path.dirname(target);
  await requireRealCanonicalDirectory(targetParent);
  const targetParentInfo = await stat(targetParent);
  if (Number(rootInfo.dev) !== targetParentInfo.dev) throw new RestoreFault("STAGING_INTERRUPTED", "staging and target are on different filesystems");
  const boundManifestDigest = normalizeManifestDigest(manifestDigest, manifest);
  const proof = { staging_root: root, manifest_digest: boundManifestDigest } as ValidatedStagedRestore;
  stagedPrivate.set(proof as object, {
    stagingRoot: root,
    targetRoot: target,
    manifestDigest: boundManifestDigest,
    manifestEntries: manifest.entries.map(copyManifestEntry),
    rootIdentity: rootIdentity(rootInfo),
    snapshot: Array.from(observed.values()),
    validation: { complete: true, safe_layout: true, manifest_rechecked: true, same_filesystem_install: true },
  });
  return proof;
}

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function staleProof(member?: string): RestoreFault {
  return new RestoreFault("STAGING_INTERRUPTED", "validated staging changed before checkpoint install", member);
}

/**
 * Atomically install a proven staging tree. Only a proof minted by
 * {@link verifyStagedCheckpointRestore} is accepted (module-private
 * capability), and that proof exists only for a tree that passed the CHK003
 * install-layout rules at mint time; the pre-commit re-walk below then
 * requires byte-identical path/type/mode/size/dev/ino/target agreement with
 * that layout-safe snapshot, so no layout-unsafe tree can reach the rename.
 * Package-internal: not part of the public `@ecf/node-agent` API.
 */
export async function installValidatedCheckpointRestore(
  staged: ValidatedStagedRestore,
  targetRoot: string,
  compatibility: CheckpointRestoreCompatibility,
): Promise<void> {
  const privateStaged = stagedPrivate.get(staged as object);
  if (privateStaged === undefined) throw new TypeError("validated staged-restore proof is required");
  if (staged.manifest_digest !== privateStaged.manifestDigest) throw new TypeError("validated staged-restore proof manifest binding is invalid");
  if (!canInstallStagedRestore(compatibility, privateStaged.validation)) throw new TypeError("staged restore is not install-authorized");
  const target = canonicalAbsoluteRoot(targetRoot, "targetRoot");
  if (target !== privateStaged.targetRoot) throw new TypeError("validated staged-restore proof is bound to another target");
  if (await exists(target)) throw new RestoreFault("STAGING_INTERRUPTED", "restore target already exists; no replacement/copy fallback is permitted");
  const targetParent = path.dirname(target);
  await requireRealCanonicalDirectory(targetParent);

  await requireRealCanonicalDirectory(privateStaged.stagingRoot);
  const rootInfo = await lstat(privateStaged.stagingRoot);
  assertPrivateStagingRoot(rootInfo);
  if (!rootIdentityEqual(rootIdentity(rootInfo), privateStaged.rootIdentity)) throw staleProof();
  const parentInfo = await stat(targetParent);
  if (Number(rootInfo.dev) !== parentInfo.dev) throw new RestoreFault("STAGING_INTERRUPTED", "cross-filesystem checkpoint install is forbidden");

  const observed = await collectStagedTree(privateStaged.stagingRoot);
  if (observed.size !== privateStaged.snapshot.length || observed.size !== privateStaged.manifestEntries.length) throw staleProof();
  const expectedSnapshot = new Map(privateStaged.snapshot.map((entry) => [entry.path, entry] as const));
  const expectedManifest = new Map(privateStaged.manifestEntries.map((entry) => [entry.path, entry] as const));
  for (const [member, actual] of observed) {
    const snapshotEntry = expectedSnapshot.get(member);
    const manifestEntry = expectedManifest.get(member);
    if (
      snapshotEntry === undefined ||
      manifestEntry === undefined ||
      !stagedSnapshotEntryEqual(actual, snapshotEntry) ||
      !stagedEntryMatchesManifest(actual, manifestEntry)
    ) {
      throw staleProof(member);
    }
  }

  if (await exists(target)) throw new RestoreFault("STAGING_INTERRUPTED", "restore target appeared before atomic install");
  await rename(privateStaged.stagingRoot, target);
}

export async function cleanupCheckpointStaging(stagingRoot: string): Promise<void> {
  const root = canonicalAbsoluteRoot(stagingRoot, "stagingRoot");
  await rm(root, { recursive: true, force: true });
}

function mapManifestValidationFailure(code: string, reason: string): RestoreFault {
  if (["entry_count_overflow", "file_size_overflow", "total_size_overflow"].includes(code)) {
    return new RestoreFault("QUOTA_EXCEEDED", reason);
  }
  if (["unsafe_path", "duplicate_path", "link_ancestor_write", "unsupported_entry_kind"].includes(code)) {
    return new RestoreFault("UNSAFE_MEMBER", reason);
  }
  return new RestoreFault("CHECKPOINT_CORRUPT", reason);
}

export function createCheckpointRestorer(rawDeps: CheckpointRestoreDeps): CheckpointRestorer {
  const deps = parseDeps(rawDeps);
  return {
    async restore(rawInput: CheckpointRestoreInput): Promise<CheckpointRestoreOutcome> {
      let stagingRoot: string | undefined;
      try {
        const { request, descriptor, targetRoot, runtimeLimits } = parseInput(rawInput);
        if (path.dirname(targetRoot) !== deps.stagingParent) {
          throw new TypeError("targetRoot must be a direct child of the configured stagingParent");
        }
        requirePreBackingCompatibility(request, descriptor);
        const revision = await deps.resolveRuntimeRevision(request.runtime_revision_id);
        requireRuntimeRevision(revision, request, descriptor);
        const limits = effectiveLimits(runtimeLimits, deps.limits.policy, deps.limits.worker);

        const [archiveHead, manifestHead] = await Promise.all([
          deps.storage.head(descriptor.archive.object_ref.storage_key),
          deps.storage.head(descriptor.manifest.object_ref.storage_key),
        ]);
        if (archiveHead === undefined || manifestHead === undefined) throw new RestoreFault("CHECKPOINT_MISSING", "checkpoint backing is unavailable");
        if (archiveHead.size_bytes !== descriptor.archive.size_bytes || manifestHead.size_bytes !== descriptor.manifest.size_bytes) {
          throw new RestoreFault("CHECKPOINT_CORRUPT", "checkpoint backing size does not match descriptor");
        }
        const [archiveBytes, manifestBytes] = await Promise.all([
          deps.storage.getBytes(descriptor.archive.object_ref.storage_key),
          deps.storage.getBytes(descriptor.manifest.object_ref.storage_key),
        ]);
        if (archiveBytes === undefined || manifestBytes === undefined) throw new RestoreFault("CHECKPOINT_MISSING", "checkpoint backing is unavailable");
        if (!(archiveBytes instanceof Uint8Array) || !(manifestBytes instanceof Uint8Array)) {
          throw new RestoreFault("CHECKPOINT_CORRUPT", "checkpoint backing returned a non-byte payload");
        }
        const compatibility = checkCheckpointRestoreCompatibility(request, descriptor, {
          available: true,
          archive_sha256: sha256(archiveBytes),
          archive_size_bytes: archiveBytes.byteLength,
          manifest_sha256: sha256(manifestBytes),
          manifest_size_bytes: manifestBytes.byteLength,
        });
        if (!compatibility.compatible) throw compatibilityFailure(compatibility);

        let manifestValue: unknown;
        try {
          manifestValue = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
        } catch {
          throw new RestoreFault("CHECKPOINT_CORRUPT", "checkpoint manifest is not valid UTF-8 JSON");
        }
        const manifestValidation = validateWorkspaceManifest(manifestValue, limits);
        if (!manifestValidation.ok) throw mapManifestValidationFailure(manifestValidation.code, manifestValidation.reason);
        if (manifestValidation.manifest.entries.length !== descriptor.manifest.entry_count) {
          throw new RestoreFault("CHECKPOINT_CORRUPT", "manifest entry count differs from descriptor");
        }
        const inventory = validateCheckpointArchive(archiveBytes, manifestValidation.manifest, limits);

        await requireRealCanonicalDirectory(deps.stagingParent);
        if (await exists(targetRoot)) throw new RestoreFault("STAGING_INTERRUPTED", "restore target already exists");
        stagingRoot = await mkdtemp(path.join(deps.stagingParent, ".runx-chk003-"));
        await chmod(stagingRoot, 0o700);
        await extractValidatedCheckpointArchive(inventory, stagingRoot);
        const staged = await verifyStagedCheckpointRestore(
          stagingRoot,
          manifestValidation.manifest,
          targetRoot,
          descriptor.manifest.sha256,
        );
        await installValidatedCheckpointRestore(staged, targetRoot, compatibility);
        stagingRoot = undefined;
        return createCheckpointRestoreOutcome({ status: "INSTALLED", checkpoint_id: descriptor.checkpoint_id, target_root: targetRoot });
      } catch (error) {
        if (stagingRoot !== undefined) {
          try {
            await cleanupCheckpointStaging(stagingRoot);
          } catch {
            // Cleanup is explicitly idempotent/retryable; never replace the primary sanitized outcome.
          }
        }
        if (error instanceof RestoreFault) return failure(error.status, error.message, error.member);
        if (error instanceof TypeError) throw error;
        return failure("STAGING_INTERRUPTED", "checkpoint restore filesystem or backing operation was interrupted");
      }
    },
  };
}

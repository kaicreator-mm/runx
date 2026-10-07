/**
 * CHK002 Workspace Save capture codec.
 *
 * Walks the ENV003-bound owner Workspace Root with no-follow semantics and
 * produces a CHK001-valid canonical manifest plus a bounded deterministic PAX
 * archive. Special entries fail the whole capture; foreign-device directories
 * and regular files are excluded and never traversed/read; symlink text is
 * opaque. The generated archive is
 * self-validated through the existing CHK003 archive validator in the capture
 * safety scope (CONTROLLER_ADJUDICATION Q7: symlink target text is opaque at
 * capture time and install-safety is deferred to CHK003 restore time) — this
 * module never forks archive-safety interpretation. No restore, release, shell,
 * GC or arbitrary-root capability exists here.
 */
import { createHash } from "node:crypto";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  EcfError,
  IdSchema,
  WORKSPACE_CONTRACT_VERSION,
  WORKSPACE_ROOT,
  WorkspaceManifestLimitsSchema,
  validateWorkspaceManifest,
} from "@ecf/contracts";
import type {
  DurableCheckpointBacking,
  ImmutableObjectRef,
  ValidatedWorkspaceManifest,
  WorkspaceManifestEntry,
  WorkspaceManifestLimits,
} from "@ecf/contracts";
import { validateCheckpointArchive } from "./checkpoint-restore.ts";

const TAR_BLOCK = 512;
const USTAR_NAME_BYTES = 100;
const USTAR_PREFIX_BYTES = 155;
const USTAR_LINK_BYTES = 100;
/** Max octal payload that fits the 12-byte size field without a PAX size record. */
const USTAR_MAX_SIZE = 0o77777777777;

export const DEFAULT_CHECKPOINT_CAPTURE_LIMITS: WorkspaceManifestLimits = {
  max_entries: 100_000,
  max_file_bytes: 16 * 1024 ** 3,
  max_total_file_bytes: 64 * 1024 ** 3,
};

/** CHK002-DC-MN-*: the strict constructor admits only limits — never a
 * restore/release/shell/GC callback or a caller-chosen workspace root. */
const CAPTURE_DEPS_KEYS: readonly string[] = ["limits"];

export interface CheckpointCaptureDeps {
  limits?: WorkspaceManifestLimits;
}

export interface CheckpointCapturedFacts {
  manifest: ValidatedWorkspaceManifest;
  canonical_json: string;
  identity_sha256: string;
  archive: { bytes: Uint8Array; sha256: string; size_bytes: number };
  manifest_object: { bytes: Uint8Array; sha256: string; size_bytes: number };
  entry_count: number;
  root_device: number;
  excluded_foreign_paths: string[];
}

export type CheckpointCaptureResult =
  | { kind: "CAPTURED"; facts: CheckpointCapturedFacts }
  | { kind: "UNSUPPORTED_ENTRY"; path: string; detail: string }
  | { kind: "QUOTA_EXCEEDED"; path: string | null; detail: string }
  | { kind: "IO_FAILURE"; path: string | null; detail: string };

export interface CheckpointCapture {
  capture(boundOwnerRoot: string, limits?: WorkspaceManifestLimits): Promise<CheckpointCaptureResult>;
}

// ---------------------------------------------------------------------------
// Typed checkpoint_save_capture seam (node side). The S0 Environment wire is
// untouched; this strict schema rejects any command carrying a workspace root,
// raw storage key, release/restore hook or other unsupported field.
// ---------------------------------------------------------------------------

export const CheckpointSaveCaptureCommandSchema = z
  .object({
    command_kind: z.literal("checkpoint_save_capture"),
    command_id: IdSchema,
    tenant: z.string().min(1),
    env_id: IdSchema,
    generation: z.number().int().min(1),
    owner_id: IdSchema,
    agent_incarnation_id: z.string().min(1),
    op_id: IdSchema,
    operation_token: z.string().min(1),
    checkpoint_id: IdSchema,
    checkpoint_revision: z.number().int().min(1),
    allocation: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("lease"), lease_id: z.string().min(1), epoch: z.number().int().min(1) }).strict(),
      z.object({ kind: z.literal("fixed_pool"), allocation_id: z.string().min(1) }).strict(),
    ]),
    storage: z.object({ op_prefix: z.string().min(1) }).strict(),
    limits: WorkspaceManifestLimitsSchema,
  })
  .strict();
export type CheckpointSaveCaptureCommand = z.infer<typeof CheckpointSaveCaptureCommandSchema>;

/** Node put authority (structural; the @ecf/storage transport satisfies this). */
export interface CheckpointPutAuthority {
  putCheckpointObjects(input: {
    tenant: string;
    op_id: string;
    checkpoint_id: string;
    archive_bytes: Uint8Array;
    manifest_bytes: Uint8Array;
  }): Promise<{
    archive_object_ref: ImmutableObjectRef;
    manifest_object_ref: ImmutableObjectRef;
    archive_key: string;
    manifest_key: string;
    backing: DurableCheckpointBacking;
  }>;
}

export type CheckpointSaveCaptureOutcome =
  | {
      disposition: "CAPTURED";
      checkpoint_id: string;
      manifest_identity_sha256: string;
      entry_count: number;
      archive: { sha256: string; size_bytes: number };
      manifest_object: { sha256: string; size_bytes: number };
      archive_object_ref: ImmutableObjectRef;
      manifest_object_ref: ImmutableObjectRef;
      backing: DurableCheckpointBacking;
    }
  | { disposition: "UNSUPPORTED_ENTRY" | "QUOTA_EXCEEDED" | "IO_FAILURE"; path: string | null; detail: string }
  | { disposition: "STALE_FENCE"; detail: string }
  | { disposition: "NOT_QUIESCENT"; detail: string };

export function sanitizeOutcome(result: CheckpointCaptureResult): CheckpointSaveCaptureOutcome {
  if (result.kind === "CAPTURED") {
    throw new EcfError("internal", "capture success is handled by the caller");
  }
  return { disposition: result.kind, path: "path" in result ? result.path : null, detail: result.detail };
}

function strictCaptureDeps(deps: CheckpointCaptureDeps): WorkspaceManifestLimits {
  for (const key of Object.keys(deps)) {
    if (!CAPTURE_DEPS_KEYS.includes(key)) {
      throw new EcfError("validation", `checkpoint capture deps reject unsupported capability key ${JSON.stringify(key)}`);
    }
  }
  return deps.limits == null
    ? DEFAULT_CHECKPOINT_CAPTURE_LIMITS
    : WorkspaceManifestLimitsSchema.parse(deps.limits);
}

function sanitizeRelative(root: string, absolute: string): string {
  const rel = path.relative(root, absolute).split(path.sep).join("/");
  return rel === "" ? "." : rel;
}

/** CHK002-K5: metadata is lstat-only; symlink targets are recorded, never opened. */
async function walkTree(
  root: string,
  limits: WorkspaceManifestLimits,
): Promise<
  | { ok: true; entries: WorkspaceManifestEntry[]; files: Map<string, Uint8Array>; rootDevice: number; excludedForeignPaths: string[] }
  | { ok: false; result: CheckpointCaptureResult }
> {
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory()) {
    return { ok: false, result: { kind: "IO_FAILURE", path: null, detail: "bound owner root is not a real directory" } };
  }
  const rootDevice = Number(rootStat.dev);
  const entries: WorkspaceManifestEntry[] = [];
  const files = new Map<string, Uint8Array>();
  const excludedForeignPaths: string[] = [];

  const visit = async (absoluteDir: string): Promise<void> => {
    const names = (await readdir(absoluteDir)).sort();
    for (const name of names) {
      const absolute = path.join(absoluteDir, name);
      const relative = sanitizeRelative(root, absolute);
      const stats = await lstat(absolute);
      if (stats.isDirectory()) {
        if (Number(stats.dev) !== rootDevice) {
          // CHK002-K5: a foreign mount is excluded and never traversed.
          excludedForeignPaths.push(relative);
          continue;
        }
        entries.push({ kind: "directory", path: relative, mode: Number(stats.mode) & 0o777 });
        await visit(absolute);
        continue;
      }
      if (stats.isSymbolicLink()) {
        entries.push({ kind: "symlink", path: relative, target: await readlink(absolute) });
        continue;
      }
      if (!stats.isFile()) {
        const detail = stats.isFIFO()
          ? "FIFO entry"
          : stats.isSocket()
            ? "socket entry"
            : stats.isCharacterDevice() || stats.isBlockDevice()
              ? "device entry"
              : "unsupported entry kind";
        throw new CaptureHalt({ kind: "UNSUPPORTED_ENTRY", path: relative, detail });
      }
      if (Number(stats.dev) !== rootDevice) {
        // CHK002-K5 (R2 P1-02, #198): a regular file on a foreign device is
        // excluded exactly like a foreign mount — never opened, never read,
        // never captured, before any quota or open/read step.
        excludedForeignPaths.push(relative);
        continue;
      }
      if (Number(stats.size) > limits.max_file_bytes) {
        throw new CaptureHalt({ kind: "QUOTA_EXCEEDED", path: relative, detail: "file exceeds configured size limit" });
      }
      const handle = await open(absolute, "r");
      let bytes: Uint8Array;
      try {
        bytes = await handle.readFile();
      } finally {
        await handle.close();
      }
      if (bytes.byteLength !== Number(stats.size)) {
        throw new CaptureHalt({ kind: "IO_FAILURE", path: relative, detail: "file changed size during capture" });
      }
      files.set(relative, bytes);
      entries.push({
        kind: "file",
        path: relative,
        mode: Number(stats.mode) & 0o777,
        size_bytes: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
  };

  try {
    await visit(root);
  } catch (error) {
    if (error instanceof CaptureHalt) return { ok: false, result: error.result };
    throw error;
  }
  return { ok: true, entries, files, rootDevice, excludedForeignPaths };
}

class CaptureHalt extends Error {
  readonly result: CheckpointCaptureResult;
  constructor(result: CheckpointCaptureResult) {
    super(result.kind);
    this.result = result;
  }
}

function assertQuotas(entries: WorkspaceManifestEntry[], limits: WorkspaceManifestLimits): void {
  if (entries.length > limits.max_entries) {
    throw new CaptureHalt({ kind: "QUOTA_EXCEEDED", path: null, detail: "workspace entry count exceeds configured limit" });
  }
  let total = 0;
  for (const entry of entries) {
    if (entry.kind !== "file") continue;
    total += entry.size_bytes;
    if (total > limits.max_total_file_bytes) {
      throw new CaptureHalt({ kind: "QUOTA_EXCEEDED", path: null, detail: "workspace file bytes exceed configured total limit" });
    }
  }
}

// ---------------------------------------------------------------------------
// Deterministic bounded PAX encoding (validated by the CHK003 validator).
// ---------------------------------------------------------------------------

function tarField(block: Buffer, offset: number, length: number, value: string): void {
  const encoded = Buffer.from(value, "utf8");
  if (encoded.byteLength > length) throw new EcfError("internal", "tar field overflow");
  block.fill(0, offset, offset + length);
  encoded.copy(block, offset);
}

function tarOctal(block: Buffer, offset: number, length: number, value: number): void {
  tarField(block, offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
}

function tarChecksum(block: Buffer): void {
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  block[154] = 0;
  block[155] = 0x20;
}

function ustarHeader(input: {
  name: string;
  prefix?: string;
  mode: number;
  size: number;
  type: "0" | "5" | "2" | "x";
  linkname?: string;
}): Buffer {
  const block = Buffer.alloc(TAR_BLOCK);
  tarField(block, 0, USTAR_NAME_BYTES, input.name);
  tarOctal(block, 100, 8, input.mode & 0o777);
  tarOctal(block, 108, 8, 0);
  tarOctal(block, 116, 8, 0);
  tarOctal(block, 124, 12, input.size);
  tarOctal(block, 136, 12, 0); // timestamps are excluded from canonical output
  block[156] = input.type.charCodeAt(0);
  if (input.linkname !== undefined) tarField(block, 157, USTAR_LINK_BYTES, input.linkname);
  tarField(block, 257, 6, "ustar");
  tarField(block, 263, 2, "00");
  if (input.prefix !== undefined) tarField(block, 345, USTAR_PREFIX_BYTES, input.prefix);
  tarChecksum(block);
  return block;
}

/** Exact-length PAX payload: CHK003's parser walks records back to back. */
function paxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`, "utf8");
  const digits = (candidate: number): number => Buffer.byteLength(`${candidate}${body}`, "utf8");
  let length = digits(1);
  while (Buffer.byteLength(`${length}${body}`, "utf8") !== length) length += 1;
  return Buffer.concat([Buffer.from(`${length}`, "ascii"), body]);
}

/**
 * Fixed ASCII USTAR header placeholders (#199). When a PAX `path`/`linkpath`
 * record carries the authoritative value, the USTAR header field can no longer
 * hold the real (multibyte, over-field) text, so it gets a bounded
 * deterministic placeholder that always fits its field byte-wise. The PAX
 * record is the only name a conforming reader resolves (CHK003:
 * `attrs.get("path") ?? headerPath`), so decode(encode(x)) === x byte-for-byte
 * and the placeholder never leaks into manifest identity.
 */
const PAX_PATH_PLACEHOLDER = "runx-path";
const PAX_PATH_PLACEHOLDER_DIRECTORY = "runx-path/"; // canonical trailing slash for typeflag '5'
const PAX_LINK_PLACEHOLDER = "runx-link";

/**
 * UTF-8 byte-correct USTAR prefix/name split (#199). Fit is judged in UTF-8
 * bytes (never JS code units): the whole path must fit 100 bytes for a
 * prefix-less header, otherwise a "/" cut is valid only when the suffix is
 * ≤100 bytes and the prefix ≤155 bytes. Cuts happen at ASCII "/" so a code
 * point is never split. The rightmost valid cut wins (deterministic); walking
 * left from a cut can only grow the name, so the first name-fitting cut that
 * also fits the prefix is final.
 */
function splitUstarName(entryPath: string): { name: string; prefix: string } | null {
  if (Buffer.byteLength(entryPath, "utf8") <= USTAR_NAME_BYTES) return { name: entryPath, prefix: "" };
  if (Buffer.byteLength(entryPath, "utf8") > USTAR_NAME_BYTES + USTAR_PREFIX_BYTES + 1) return null;
  for (let cut = entryPath.lastIndexOf("/"); cut > 0; cut = entryPath.lastIndexOf("/", cut - 1)) {
    const name = entryPath.slice(cut + 1);
    if (Buffer.byteLength(name, "utf8") > USTAR_NAME_BYTES) return null;
    const prefix = entryPath.slice(0, cut);
    if (Buffer.byteLength(prefix, "utf8") <= USTAR_PREFIX_BYTES) return { name, prefix };
  }
  return null;
}

export function encodeCheckpointArchiveWithFiles(
  entries: readonly WorkspaceManifestEntry[],
  files: ReadonlyMap<string, Uint8Array>,
): Uint8Array {
  const chunks: Buffer[] = [];
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const entry of sorted) {
    const isDirectory = entry.kind === "directory";
    const archivePath = isDirectory ? `${entry.path}/` : entry.path;
    const target = entry.kind === "symlink" ? entry.target : undefined;
    const size = entry.kind === "file" ? entry.size_bytes : 0;

    const paxRecords: Buffer[] = [];
    let headerName = archivePath;
    let headerPrefix: string | undefined;
    let headerLinkname = target;
    let headerSize = size;
    // USTAR fit is judged on the slash-stripped path; a directory's trailing
    // slash is re-appended to the (non-empty) name field, never consumed as a
    // split point (#199 canonical slash handling). The re-appended slash lives
    // in the 100-byte name field, so a directory fits only when the split name
    // plus that slash stays within the field — an exactly-100-byte name would
    // otherwise produce a 101-byte field and a deterministic tar-field
    // overflow on legal input (v0.4-CHK002-UTF8-R2, review #203 P1).
    const split = splitUstarName(isDirectory ? entry.path : archivePath);
    const dirNameOverflowsField =
      split != null && isDirectory && Buffer.byteLength(split.name, "utf8") + 1 > USTAR_NAME_BYTES;
    if (split == null || dirNameOverflowsField) {
      // #199: the authoritative path travels in the PAX `path` record; the
      // USTAR header carries a fixed ASCII placeholder that always fits its
      // field byte-wise. Never slice the Unicode string by JS code units —
      // a code-unit slice can still exceed the 100-byte field.
      paxRecords.push(paxRecord("path", archivePath));
      headerName = isDirectory ? PAX_PATH_PLACEHOLDER_DIRECTORY : PAX_PATH_PLACEHOLDER;
    } else {
      headerName = isDirectory ? `${split.name}/` : split.name;
      headerPrefix = split.prefix === "" ? undefined : split.prefix;
    }
    if (target !== undefined && Buffer.byteLength(target, "utf8") > USTAR_LINK_BYTES) {
      paxRecords.push(paxRecord("linkpath", target));
      headerLinkname = PAX_LINK_PLACEHOLDER;
    }
    if (size > USTAR_MAX_SIZE) {
      paxRecords.push(paxRecord("size", String(size)));
      headerSize = 0;
    }
    if (paxRecords.length > 0) {
      const payload = Buffer.concat(paxRecords);
      chunks.push(ustarHeader({ name: "runx-pax", mode: 0o644, size: payload.byteLength, type: "x" }));
      chunks.push(payload);
      const padding = (TAR_BLOCK - (payload.byteLength % TAR_BLOCK)) % TAR_BLOCK;
      if (padding > 0) chunks.push(Buffer.alloc(padding));
    }
    chunks.push(
      ustarHeader({
        name: headerName,
        prefix: headerPrefix,
        mode: entry.kind === "symlink" ? 0o777 : entry.mode,
        size: headerSize,
        type: isDirectory ? "5" : entry.kind === "symlink" ? "2" : "0",
        linkname: headerLinkname,
      }),
    );
    if (entry.kind === "file") {
      const bytes = files.get(entry.path);
      if (bytes == null || bytes.byteLength !== entry.size_bytes) {
        throw new EcfError("internal", `captured bytes for ${entry.path} are unavailable`);
      }
      chunks.push(Buffer.from(bytes));
      const padding = (TAR_BLOCK - (bytes.byteLength % TAR_BLOCK)) % TAR_BLOCK;
      if (padding > 0) chunks.push(Buffer.alloc(padding));
    }
  }
  chunks.push(Buffer.alloc(2 * TAR_BLOCK));
  return Uint8Array.from(Buffer.concat(chunks));
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Capture the bound owner Workspace Root. The root is supplied by the ENV003
 * runner seam, never by a wire field. Only {dir, regular, symlink} succeed;
 * any special entry, quota overflow or I/O failure fails the whole capture.
 */
export function createCheckpointCapture(deps: CheckpointCaptureDeps = {}): CheckpointCapture {
  const defaultLimits = strictCaptureDeps(deps);
  return {
    async capture(boundOwnerRoot: string, limits?: WorkspaceManifestLimits): Promise<CheckpointCaptureResult> {
      const effective = limits == null ? defaultLimits : WorkspaceManifestLimitsSchema.parse(limits);
      let walk: Awaited<ReturnType<typeof walkTree>>;
      try {
        walk = await walkTree(boundOwnerRoot, effective);
      } catch (error) {
        return {
          kind: "IO_FAILURE",
          path: null,
          detail: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        };
      }
      if (!walk.ok) return walk.result;

      const manifestInput = {
        contract_version: WORKSPACE_CONTRACT_VERSION,
        root: WORKSPACE_ROOT,
        entries: walk.entries,
      };
      try {
        assertQuotas(walk.entries, effective);
        const validation = validateWorkspaceManifest(manifestInput, effective);
        if (!validation.ok) {
          const quotaCodes = ["entry_count_overflow", "file_size_overflow", "total_size_overflow"];
          if (quotaCodes.includes(validation.code)) {
            return { kind: "QUOTA_EXCEEDED", path: null, detail: validation.reason };
          }
          return { kind: "IO_FAILURE", path: null, detail: `manifest validation failed: ${validation.code}` };
        }
        const archive = encodeCheckpointArchiveWithFiles(validation.manifest.entries, walk.files);
        // Self-check the generated archive through the existing CHK003
        // validator; a mismatch is an implementation defect, never a success.
        // Capture scope per CONTROLLER_ADJUDICATION Q7: symlink target text is
        // opaque here (install-safety is CHK003 restore-time authority); every
        // other validator rule is byte-identical to the default scope.
        validateCheckpointArchive(archive, validation.manifest, effective, "capture");
        const manifestBytes = Buffer.from(validation.canonical_json, "utf8");
        return {
          kind: "CAPTURED",
          facts: {
            manifest: validation.manifest,
            canonical_json: validation.canonical_json,
            identity_sha256: validation.identity_sha256,
            archive: { bytes: archive, sha256: sha256(archive), size_bytes: archive.byteLength },
            manifest_object: { bytes: Uint8Array.from(manifestBytes), sha256: sha256(manifestBytes), size_bytes: manifestBytes.byteLength },
            entry_count: validation.manifest.entries.length,
            root_device: walk.rootDevice,
            excluded_foreign_paths: walk.excludedForeignPaths,
          },
        };
      } catch (error) {
        if (error instanceof CaptureHalt) return error.result;
        return {
          kind: "IO_FAILURE",
          path: null,
          detail: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        };
      }
    },
  };
}

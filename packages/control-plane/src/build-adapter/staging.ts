/**
 * RT002-K3 — staging containment.
 *
 * Bounded in-module ustar/pax reader (no new dependency, no archive hooks).
 * Validation runs as a full first pass over the archive; extraction is a
 * second pass that writes only validated members, so a rejected archive
 * leaves zero extracted bytes behind. `.dockerignore` is passed through as an
 * ordinary member — the backend owns ignore semantics.
 *
 * Bounded format choices (narrowing, recorded in the L3): ustar/pax only;
 * GNU longname/longlink ('L'/'K'), base-256 numeric fields, hardlinks and all
 * device/FIFO/socket members are rejected; backslashes are treated as path
 * separators for containment; every symlink member's target must resolve
 * inside the staging root — absolute, drive-prefixed or `..`-escaping targets
 * are rejected in the validation pass for EVERY member, not only the
 * Dockerfile (R1 review repair R4); symlink members with in-staging targets
 * are created on extraction but no member may be written through a symlink
 * ancestor, and the Dockerfile path may contain no symlink component at all
 * (no link is followed).
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, sep } from "node:path";

export class StagingRejection extends Error {
  readonly code: "UNSAFE_CONTEXT" | "DOCKERFILE_PATH_UNSAFE";
  constructor(code: "UNSAFE_CONTEXT" | "DOCKERFILE_PATH_UNSAFE", message: string) {
    super(message);
    this.name = "StagingRejection";
    this.code = code;
  }
}

export interface StagingQuotas {
  max_context_bytes: number;
  max_context_members: number;
}

/** Verify the fetched context object bytes against the authorized context_hash. */
export function verifyContextHash(bytes: Uint8Array, expected: string): boolean {
  const normalized = expected.trim().toLowerCase().replace(/^sha256:/, "");
  if (!/^[0-9a-f]{64}$/.test(normalized)) return false;
  const actual = createHash("sha256").update(bytes).digest("hex");
  return actual === normalized;
}

/** Fresh private per-operation staging directory with a `context/` subdir. */
export async function createStaging(stagingRoot: string): Promise<string> {
  await mkdir(stagingRoot, { recursive: true });
  const dir = await mkdtemp(join(stagingRoot, "runx-rt002-"), { encoding: "utf8" });
  chmodSync(dir, 0o700);
  mkdirSync(join(dir, "context"));
  return dir;
}

export function stagingContextDir(stagingDir: string): string {
  return join(stagingDir, "context");
}

/** Remove the per-operation staging directory (idempotent; every outcome). */
export async function removeStaging(stagingDir: string): Promise<void> {
  await rm(stagingDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Bounded tar parsing
// ---------------------------------------------------------------------------

type MemberKind = "file" | "dir" | "symlink";

interface TarMember {
  /** normalized posix-style relative path (no trailing slash) */
  name: string;
  kind: MemberKind;
  linkname?: string;
  mode: number;
  size: number;
  /** file payload offset within the archive bytes */
  dataOffset: number;
}

const BLOCK = 512;

function isZeroBlock(bytes: Uint8Array, offset: number): boolean {
  for (let i = 0; i < BLOCK; i += 1) {
    if (bytes[offset + i] !== 0) return false;
  }
  return true;
}

function readOctal(bytes: Uint8Array, offset: number, length: number, field: string): number {
  const first = bytes[offset] ?? 0;
  if ((first & 0x80) !== 0) {
    throw new StagingRejection("UNSAFE_CONTEXT", `unsupported base-256 ${field} field in archive header`);
  }
  let text = "";
  for (let i = 0; i < length; i += 1) {
    const c = bytes[offset + i] ?? 0;
    if (c === 0 || c === 0x20) {
      if (text !== "") break;
      continue;
    }
    text += String.fromCharCode(c);
  }
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new StagingRejection("UNSAFE_CONTEXT", `corrupt octal ${field} field in archive header`);
  }
  return Number.parseInt(text, 8);
}

function readString(bytes: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const limit = offset + length;
  while (end < limit && bytes[end] !== 0) end += 1;
  return new TextDecoder().decode(bytes.subarray(offset, end));
}

function verifyChecksum(bytes: Uint8Array, offset: number): void {
  const stored = readOctal(bytes, offset + 148, 8, "checksum");
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : (bytes[offset + i] ?? 0);
  }
  if (sum !== stored) {
    throw new StagingRejection("UNSAFE_CONTEXT", "corrupt archive header checksum");
  }
}

function parsePaxData(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  let pos = 0;
  const text = new TextDecoder().decode(data);
  while (pos < text.length) {
    const space = text.indexOf(" ", pos);
    if (space === -1) throw new StagingRejection("UNSAFE_CONTEXT", "corrupt pax record");
    const length = Number.parseInt(text.slice(pos, space), 10);
    if (!Number.isFinite(length) || length <= 0 || pos + length > text.length) {
      throw new StagingRejection("UNSAFE_CONTEXT", "corrupt pax record length");
    }
    const record = text.slice(space + 1, pos + length - 1);
    const eq = record.indexOf("=");
    if (eq > 0) records.set(record.slice(0, eq), record.slice(eq + 1));
    pos += length;
  }
  return records;
}

function parseTarMembers(bytes: Uint8Array): TarMember[] {
  const members: TarMember[] = [];
  let pos = 0;
  let paxOverride: Map<string, string> | null = null;
  while (pos + BLOCK <= bytes.length) {
    if (isZeroBlock(bytes, pos)) break;
    verifyChecksum(bytes, pos);
    const magic = readString(bytes, pos + 257, 6).trimEnd();
    if (magic !== "ustar") {
      throw new StagingRejection("UNSAFE_CONTEXT", "unsupported archive format (ustar/pax only)");
    }
    const typeflag = bytes[pos + 156] ?? 0;
    const rawName = readString(bytes, pos + 0, 100);
    const prefix = readString(bytes, pos + 345, 155);
    let name = prefix === "" ? rawName : `${prefix}/${rawName}`;
    let linkname = readString(bytes, pos + 157, 100) || undefined;
    let size = readOctal(bytes, pos + 124, 12, "size");
    const mode = readOctal(bytes, pos + 100, 8, "mode") & 0o777;
    const dataOffset = pos + BLOCK;
    pos = dataOffset + Math.ceil(size / BLOCK) * BLOCK;

    if (typeflag === 0x67) {
      // 'g' global pax header: parsed and ignored (no per-entry effect here).
      parsePaxData(bytes.subarray(dataOffset, dataOffset + size));
      continue;
    }
    if (typeflag === 0x78) {
      // 'x' pax extended header applies to the next member.
      paxOverride = parsePaxData(bytes.subarray(dataOffset, dataOffset + size));
      continue;
    }
    if (paxOverride != null) {
      const p = paxOverride.get("path");
      if (p != null) name = p;
      const l = paxOverride.get("linkpath");
      if (l != null) linkname = l;
      const s = paxOverride.get("size");
      if (s != null) {
        if (!/^\d+$/.test(s)) throw new StagingRejection("UNSAFE_CONTEXT", "corrupt pax size record");
        const paxSize = Number.parseInt(s, 10);
        pos = dataOffset + Math.ceil(paxSize / BLOCK) * BLOCK;
        size = paxSize;
      }
      paxOverride = null;
    }
    if (size > bytes.length - dataOffset) {
      throw new StagingRejection("UNSAFE_CONTEXT", "corrupt archive member size");
    }

    let kind: MemberKind;
    if (typeflag === 0x30 || typeflag === 0x00) {
      kind = "file";
    } else if (typeflag === 0x35) {
      kind = "dir";
    } else if (typeflag === 0x32) {
      kind = "symlink";
    } else {
      throw new StagingRejection(
        "UNSAFE_CONTEXT",
        `special or unsupported archive member type '${String.fromCharCode(typeflag)}' for ${name}`,
      );
    }
    members.push({ name, kind, linkname, mode, size, dataOffset });
  }
  return members;
}

// ---------------------------------------------------------------------------
// Containment validation (pass 1) and extraction (pass 2)
// ---------------------------------------------------------------------------

/** Split a member name into containment-checked segments (posix + backslash aware). */
function nameSegments(name: string): string[] {
  const trimmed = name.replace(/[\\/]+$/, "");
  if (trimmed === "") {
    throw new StagingRejection("UNSAFE_CONTEXT", "empty archive member name");
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new StagingRejection("UNSAFE_CONTEXT", `absolute archive member path rejected: ${name}`);
  }
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || /^[A-Za-z]:$/.test(trimmed)) {
    throw new StagingRejection("UNSAFE_CONTEXT", `absolute drive-prefixed archive member path rejected: ${name}`);
  }
  const segments = trimmed.split(/[\\/]+/);
  for (const segment of segments) {
    if (segment === "" || segment === ".") {
      throw new StagingRejection("UNSAFE_CONTEXT", `malformed archive member path: ${name}`);
    }
    if (segment === "..") {
      throw new StagingRejection("UNSAFE_CONTEXT", `parent-traversal archive member path rejected: ${name}`);
    }
  }
  return segments;
}

/**
 * RT002-K3 realpath containment for EVERY member (R1 review repair R4): a
 * symlink member's target must resolve inside the staging root — absolute,
 * drive-prefixed and `..`-escaping targets are rejected here in the
 * validation pass, before any byte or link is created on disk. In-staging
 * targets stay allowed; chained links cannot escape because every single
 * hop's target is itself root-contained.
 */
function validateSymlinkTarget(memberName: string, dirSegments: readonly string[], linkname: string): void {
  if (/^[\\/]/.test(linkname) || /^[A-Za-z]:/.test(linkname)) {
    throw new StagingRejection(
      "UNSAFE_CONTEXT",
      `symlink member ${memberName} has an absolute target rejected: ${linkname}`,
    );
  }
  const depth = [...dirSegments];
  for (const segment of linkname.split(/[\\/]+/)) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (depth.pop() === undefined) {
        throw new StagingRejection(
          "UNSAFE_CONTEXT",
          `symlink member ${memberName} target escapes the staging root: ${linkname}`,
        );
      }
    } else {
      depth.push(segment);
    }
  }
}

function validateMembers(members: readonly TarMember[], quotas: StagingQuotas): void {
  if (members.length > quotas.max_context_members) {
    throw new StagingRejection(
      "UNSAFE_CONTEXT",
      `archive member count ${members.length} over configured quota ${quotas.max_context_members}`,
    );
  }
  const table = new Map<string, MemberKind>();
  let totalBytes = 0;
  for (const member of members) {
    const segments = nameSegments(member.name);
    // ancestor chain: nothing may be written through a file or a symlink
    for (let depth = 1; depth < segments.length; depth += 1) {
      const ancestor = segments.slice(0, depth).join("/");
      const kind = table.get(ancestor);
      if (kind === "symlink") {
        throw new StagingRejection(
          "UNSAFE_CONTEXT",
          `archive member ${member.name} writes through a symlink ancestor`,
        );
      }
      if (kind === "file") {
        throw new StagingRejection(
          "UNSAFE_CONTEXT",
          `archive member ${member.name} writes through a non-directory ancestor`,
        );
      }
      if (kind === undefined) table.set(ancestor, "dir"); // implicit directory
    }
    const normalized = segments.join("/");
    const existing = table.get(normalized);
    if (existing !== undefined) {
      if (member.kind === "dir" && existing === "dir") continue;
      throw new StagingRejection("UNSAFE_CONTEXT", `duplicate archive member rejected: ${member.name}`);
    }
    if (member.kind === "symlink" && (member.linkname == null || member.linkname === "")) {
      throw new StagingRejection("UNSAFE_CONTEXT", `symlink member without a target rejected: ${member.name}`);
    }
    if (member.kind === "symlink") {
      validateSymlinkTarget(member.name, segments.slice(0, -1), member.linkname as string);
    }
    if (member.kind === "file") {
      totalBytes += member.size;
      if (totalBytes > quotas.max_context_bytes) {
        throw new StagingRejection(
          "UNSAFE_CONTEXT",
          `archive size over configured quota ${quotas.max_context_bytes} bytes`,
        );
      }
    }
    table.set(normalized, member.kind);
  }
}

/** Extract a validated archive into the staging context directory. */
export async function extractContextTar(
  bytes: Uint8Array,
  contextDir: string,
  quotas: StagingQuotas,
): Promise<void> {
  const members = parseTarMembers(bytes);
  validateMembers(members, quotas);
  for (const member of members) {
    const target = join(contextDir, ...nameSegments(member.name));
    if (member.kind === "dir") {
      mkdirSync(target, { recursive: true });
    } else if (member.kind === "file") {
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, bytes.subarray(member.dataOffset, member.dataOffset + member.size), {
        mode: member.mode === 0 ? 0o644 : member.mode,
        flag: "wx",
      });
    } else {
      // symlink: created as a link, never traversed by this module afterwards
      mkdirSync(join(target, ".."), { recursive: true });
      symlinkSync(member.linkname as string, target);
    }
  }
}

/**
 * Resolve the Dockerfile inside staging: every path component must be a real
 * directory (no symlink component is ever followed) and the final component a
 * regular file; the realpath must stay inside the staging context root.
 */
export async function resolveDockerfilePath(contextDir: string, dockerfilePath: string): Promise<string> {
  let segments: string[];
  try {
    segments = nameSegments(dockerfilePath);
  } catch {
    throw new StagingRejection(
      "DOCKERFILE_PATH_UNSAFE",
      `dockerfile path ${dockerfilePath} is not a safe relative path`,
    );
  }
  let current = contextDir;
  for (let depth = 0; depth < segments.length; depth += 1) {
    const segment = segments[depth] as string;
    const candidate = join(current, segment);
    const isLast = depth === segments.length - 1;
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch {
      throw new StagingRejection(
        "DOCKERFILE_PATH_UNSAFE",
        `dockerfile path ${dockerfilePath} does not resolve to a regular file inside staging`,
      );
    }
    if (stat.isSymbolicLink()) {
      throw new StagingRejection(
        "DOCKERFILE_PATH_UNSAFE",
        `dockerfile path ${dockerfilePath} contains a symlink component (no link is followed)`,
      );
    }
    if (isLast) {
      if (!stat.isFile()) {
        throw new StagingRejection(
          "DOCKERFILE_PATH_UNSAFE",
          `dockerfile path ${dockerfilePath} does not resolve to a regular file inside staging`,
        );
      }
      const rootReal = realpathSync(contextDir);
      const fileReal = realpathSync(candidate);
      if (fileReal !== rootReal && !fileReal.startsWith(`${rootReal}${sep}`)) {
        throw new StagingRejection(
          "DOCKERFILE_PATH_UNSAFE",
          `dockerfile path ${dockerfilePath} resolves outside the staging root`,
        );
      }
      return candidate;
    }
    if (!stat.isDirectory()) {
      throw new StagingRejection(
        "DOCKERFILE_PATH_UNSAFE",
        `dockerfile path ${dockerfilePath} traverses a non-directory component`,
      );
    }
    current = candidate;
  }
  throw new StagingRejection(
    "DOCKERFILE_PATH_UNSAFE",
    `dockerfile path ${dockerfilePath} does not resolve to a regular file inside staging`,
  );
}

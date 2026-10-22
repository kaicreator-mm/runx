/** CQ07B — finite, async, fd-pinned and secret-scrubbed report inspection.
 * No request authority or tenant context enters here. Caller authenticates first.
 * Linux /proc/self/fd + O_NOFOLLOW pins the trusted configured root.
 */
import { open, opendir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve } from "node:path";
import { redactCredentialMaterial } from "../ui/observations/redaction.ts";

export interface ReportLimits {
  maxEntries?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  deadlineMs?: number;
}
export interface ReportEntry {
  name: string;
  summary: string;
}
export interface ReportListResult {
  state: "complete" | "truncated" | "unavailable";
  reports: ReportEntry[];
  examined: number;
  reason: string | null;
}
export interface ReportDetailResult {
  state: "complete" | "not_found" | "invalid" | "too_large" | "unavailable";
  name: string | null;
  content: string | null;
  reason: string | null;
}
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
// O_NONBLOCK is essential: an attacker-controlled *.json may be a FIFO.
// Opening O_RDONLY first would hang indefinitely before fstat/deadline checks.
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const DEFAULT = { maxEntries: 500, maxFileBytes: 262_144, maxTotalBytes: 4_194_304, deadlineMs: 800 };
type Effective = typeof DEFAULT;

function limitsOf(input: ReportLimits): Effective | null {
  const result = {
    maxEntries: input.maxEntries ?? DEFAULT.maxEntries,
    maxFileBytes: input.maxFileBytes ?? DEFAULT.maxFileBytes,
    maxTotalBytes: input.maxTotalBytes ?? DEFAULT.maxTotalBytes,
    deadlineMs: input.deadlineMs ?? DEFAULT.deadlineMs,
  };
  if (!Object.values(result).every(Number.isSafeInteger) ||
      result.maxEntries < 1 || result.maxEntries > 10_000 ||
      result.maxFileBytes < 1 || result.maxFileBytes > 1_048_576 ||
      result.maxTotalBytes < 1 || result.maxTotalBytes > 16_777_216 ||
      result.deadlineMs < 1 || result.deadlineMs > 60_000) return null;
  return result;
}
// CQ07B F4: report filenames and JSON keys need stronger confidentiality
// classification than the shared value scrubber's digit-bearing-token heuristic.
// Local to the report inspector: shared CQ06A semantics/write set stay frozen.
const REPORT_SENSITIVE_KEY = /token|secret|password|passwd|authorization|authentication|cookie|private[-_]?key|api[-_]?key|access[-_]?key(?:[-_]?id)?|credential|signature|session[-_]?id|sid|bearer|(?:^|[-_])auth(?:$|[-_:=.])/i;
const BARE_REPORT_KEY = /^[A-Za-z0-9_-]+$/;

function safeName(name: string): boolean {
  return name.length > 0 && name.length <= 255 &&
    // Reject any dots beyond .json, '=' / quotes and whitespace by grammar.
    /^[A-Za-z0-9][A-Za-z0-9_-]*\.json$/.test(name) &&
    !REPORT_SENSITIVE_KEY.test(name) && redactCredentialMaterial(name) === name;
}

async function pinnedRoot(path: string | null | undefined): Promise<FileHandle> {
  if (!path || path.trim() === "") throw new Error("root-unavailable");
  // Relative configured paths are resolved once from the trusted composition
  // root, never from a browser-controlled parameter.
  if (process.platform !== "linux") throw new Error("safe-report-scanning-requires-linux");
  const dir = await open(resolve(path), DIR_FLAGS);
  try {
    if (!(await dir.stat()).isDirectory()) throw new Error("not-directory");
    return dir;
  } catch (error) {
    await dir.close();
    throw error;
  }
}
// CQ07B owns finite *per-field* work, keeping the shared CQ06A scrubber unchanged.
// The existing credential regex is quadratic for a separator-free long string;
// calling it on a whole 256KiB JSON leaf defeats a wall-clock check made later.
// Scrub one bounded key/leaf at a time, checking the request deadline between
// units. Refuse excessive value/key complexity instead of showing raw content.
const MAX_SCRUB_SCALAR_CHARS = 512;
const MAX_SCRUB_DEPTH = 48;
const MAX_SCRUB_NODES = 10_000;

// CQ07B F4 policy: regex-denylist cannot certify arbitrary JSON secrets.
// Publish only finite known-state tokens and bounded counters. Unknown text,
// key names and values remain hidden under stable placeholders.
const SAFE_REPORT_KEYS = new Set([
  "verification", "RESULT", "status", "state", "count", "examined",
  "errors", "details", "nested", "fields", "notes", "description",
  "info", "uri", "url", "payload",
]);
const SAFE_REPORT_STATES = new Set([
  "PASS", "FAIL", "WARN", "WARNING", "UNKNOWN", "BLOCK", "BLOCKED",
  "NOT_RUN", "PENDING", "SKIPPED", "ERROR",
]);
const SAFE_REPORT_STATE_KEYS = new Set(["verification", "RESULT", "status", "state"]);
const SAFE_REPORT_COUNTER_KEYS = new Set(["count", "examined", "errors"]);

class ReportProcessingLimit extends Error {
  readonly kind: "too_large" | "unavailable";
  constructor(kind: "too_large" | "unavailable") {
    super("report-processing-limit");
    this.kind = kind;
  }
}

function redactBoundedReport(
  value: unknown,
  deadlineAt: number,
  budget: { nodes: number },
  depth = 0,
  field: string | null = null,
): unknown {
  if (Date.now() >= deadlineAt) throw new ReportProcessingLimit("unavailable");
  if (++budget.nodes > MAX_SCRUB_NODES || depth > MAX_SCRUB_DEPTH) {
    throw new ReportProcessingLimit("too_large");
  }
  if (typeof value === "string") {
    if (value.length > MAX_SCRUB_SCALAR_CHARS) throw new ReportProcessingLimit("too_large");
    return field && SAFE_REPORT_STATE_KEYS.has(field) && SAFE_REPORT_STATES.has(value)
      ? value : "[REDACTED]";
  }
  if (value === null) return null;
  if (typeof value === "number") {
    return field && SAFE_REPORT_COUNTER_KEYS.has(field) &&
      Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000
      ? value : "[REDACTED]";
  }
  if (typeof value !== "object") return "[REDACTED]";
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(redactBoundedReport(item, deadlineAt, budget, depth + 1, null));
    return out;
  }
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (Date.now() >= deadlineAt) throw new ReportProcessingLimit("unavailable");
    if (key.length > MAX_SCRUB_SCALAR_CHARS) throw new ReportProcessingLimit("too_large");
    // Traverse before replacing unknowns: existing depth, work and scalar
    // limits still apply to the original untrusted JSON structure.
    const allowed = SAFE_REPORT_KEYS.has(key);
    const transformed = redactBoundedReport(
      child, deadlineAt, budget, depth + 1, allowed ? key : null,
    );
    out[allowed ? key : "[REDACTED_KEY]"] = allowed ? transformed : "[REDACTED]";
  }
  return out;
}

async function readPinnedJson(
  root: FileHandle,
  name: string,
  maxFileBytes: number,
  deadlineAt: number,
): Promise<{ kind: "valid"; value: unknown; bytes: number } |
            { kind: "invalid" | "too_large" | "unavailable" | "not_found"; bytes: number }> {
  if (!safeName(name)) return { kind: "unavailable", bytes: 0 };
  let file: FileHandle | undefined;
  try {
    file = await open("/proc/self/fd/" + root.fd + "/" + name, FILE_FLAGS);
    const [rs, stat] = await Promise.all([root.stat(), file.stat()]);
    if (!stat.isFile() || rs.dev !== stat.dev) return { kind: "unavailable", bytes: 0 };
    if (stat.size > maxFileBytes) return { kind: "too_large", bytes: stat.size };
    const bytes = Buffer.alloc(stat.size);
    let position = 0;
    while (position < stat.size) {
      if (Date.now() >= deadlineAt) return { kind: "unavailable", bytes: position };
      const read = await file.read(bytes, position, stat.size - position, position);
      if (read.bytesRead === 0) return { kind: "unavailable", bytes: position };
      position += read.bytesRead;
    }
    // If an adversary rewrote the file during the read, refuse to
    // present the snapshot as complete; no unbounded retry.
    const after = await file.stat();
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) {
      return { kind: "unavailable", bytes: position };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
    } catch {
      return { kind: "invalid", bytes: position };
    }
    try {
      const value = redactBoundedReport(parsed, deadlineAt, { nodes: 0 });
      return { kind: "valid", value, bytes: position };
    } catch (error) {
      return { kind: error instanceof ReportProcessingLimit ? error.kind : "unavailable", bytes: position };
    }
  } catch (error) {
    return { kind: ((error as NodeJS.ErrnoException).code === "ENOENT" ? "not_found" : "unavailable"), bytes: 0 };
  } finally {
    if (file) await file.close();
  }
}

export async function listLocalReports(
  path: string | null | undefined,
  configured: ReportLimits = {},
): Promise<ReportListResult> {
  const absent = (reason: string): ReportListResult =>
    ({ state: "unavailable", reports: [], examined: 0, reason });
  const limits = limitsOf(configured);
  if (!limits) return absent("invalid report inspection bounds");
  let root: FileHandle;
  try { root = await pinnedRoot(path); }
  catch { return absent("report directory is unavailable or unsafe"); }
  const started = Date.now();
  const reports: ReportEntry[] = [];
  let examined = 0;
  let totalBytes = 0;
  let reason: string | null = null;
  try {
    const directory = await opendir("/proc/self/fd/" + root.fd);
    for await (const entry of directory) {
      if (Date.now() - started >= limits.deadlineMs) {
        reason = "report scan deadline exhausted"; break;
      }
      if (examined >= limits.maxEntries) {
        reason = "report entry limit exhausted"; break;
      }
      examined += 1;
      if (!entry.name.endsWith(".json")) continue;
      if (!safeName(entry.name) || entry.isSymbolicLink() || !entry.isFile()) {
        reason = "unsafe report entry encountered"; break;
      }
      const remaining = limits.maxTotalBytes - totalBytes;
      if (remaining <= 0) { reason = "report total byte limit exhausted"; break; }
      const read = await readPinnedJson(root, entry.name, Math.min(limits.maxFileBytes, remaining), started + limits.deadlineMs);
      if (read.kind !== "valid") {
        reason = read.kind === "too_large" ? "report byte limit exhausted"
          : read.kind === "invalid" ? "invalid report JSON" : "report file unavailable or changed";
        break;
      }
      totalBytes += read.bytes;
      const record = read.value != null && typeof read.value === "object"
        ? read.value as Record<string, unknown> : {};
      const raw = record["verification"] ?? record["RESULT"] ?? "";
      // Values already pass CQ06A scrubbing under per-field limits.
      // Never stringify an unbounded array/object back into a regex input.
      const summary = typeof raw === "string" ? raw.slice(0, 80)
        : typeof raw === "boolean" || typeof raw === "number" ? String(raw).slice(0, 80) : "";
      reports.push({ name: entry.name, summary });
    }
    if (Date.now() - started >= limits.deadlineMs && reason === null) {
      reason = "report scan deadline exhausted";
    }
  } catch {
    reason = "report directory changed or became unreadable";
  } finally {
    await root.close();
  }
  // Partial results may aid diagnostics, but MUST carry explicit truncated
  // status; the caller may not label their count an authoritative total.
  reports.sort((a, b) => b.name.localeCompare(a.name));
  return {
    state: reason == null ? "complete" : "truncated",
    reports, examined, reason,
  };
}

export async function readLocalReport(
  path: string | null | undefined,
  name: string,
  configured: ReportLimits = {},
): Promise<ReportDetailResult> {
  const failure = (state: Exclude<ReportDetailResult["state"], "complete">, reason: string): ReportDetailResult =>
    ({ state, name: null, content: null, reason });
  if (!safeName(name)) return failure("not_found", "report name rejected");
  const limits = limitsOf(configured);
  if (!limits) return failure("unavailable", "invalid report bounds");
  let root: FileHandle;
  try { root = await pinnedRoot(path); }
  catch { return failure("unavailable", "report directory is unavailable or unsafe"); }
  const start = Date.now();
  try {
    const result = await readPinnedJson(root, name, limits.maxFileBytes, start + limits.deadlineMs);
    if (Date.now() - start >= limits.deadlineMs) return failure("unavailable", "report deadline exhausted");
    if (result.kind === "not_found") return failure("not_found", "report does not exist");
    if (result.kind === "too_large") return failure("too_large", "report file exceeds byte limit");
    if (result.kind === "invalid") return failure("invalid", "report JSON invalid or unreadable");
    if (result.kind !== "valid") {
      // Explicit valid discriminant also satisfies the TypeScript 5.9 union gate.
      return failure("unavailable", "report file unavailable or unsafe");
    }
    return { state: "complete", name, content: JSON.stringify(result.value, null, 1), reason: null };
  } catch {
    return failure("unavailable", "report read unavailable");
  } finally {
    await root.close();
  }
}

/** CQ07A: fd-pinned, bounded, Admin-only local storage inventory.
 * Caller MUST authorize deployment admin BEFORE invoking this helper.
 * Linux /proc/self/fd is required; on hosts without it, fail CLOSED.
 */
import { open, opendir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export type StorageKind = "artifacts" | "logs" | "source" | "evidence";
export interface StorageKindCount { files: number; bytes: number }
export interface StorageTotals {
  totalBytes: number;
  jobDirs: number;
  byKind: Record<StorageKind, StorageKindCount>;
}
export interface StorageInspection {
  state: "complete" | "truncated" | "unavailable";
  totals: StorageTotals | null;
  scannedEntries: number;
  errors: number;
  reason: string | null;
}
export interface StorageInspectionLimits {
  maxEntries?: number;
  maxDepth?: number;
  deadlineMs?: number;
}
const DEFAULTS = { maxEntries: 2_000, maxDepth: 6, deadlineMs: 800 };
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;
type Scope = "root" | "jobs" | "job" | StorageKind | "other";

export async function inspectLocalStorage(
  root: string | null | undefined,
  limits: StorageInspectionLimits = {},
): Promise<StorageInspection> {
  const unavailable = (reason: string): StorageInspection => ({
    state: "unavailable", totals: null, scannedEntries: 0, errors: 1, reason,
  });
  if (!root || !isAbsolute(root) || resolve(root) !== root || root === "/") {
    return unavailable("trusted absolute storage root is not configured");
  }
  const maxEntries = limits.maxEntries ?? DEFAULTS.maxEntries;
  const maxDepth = limits.maxDepth ?? DEFAULTS.maxDepth;
  const deadlineMs = limits.deadlineMs ?? DEFAULTS.deadlineMs;
  if (![maxEntries, maxDepth, deadlineMs].every(Number.isSafeInteger) ||
      maxEntries < 1 || maxEntries > 100_000 ||
      maxDepth < 1 || maxDepth > 16 ||
      deadlineMs < 1 || deadlineMs > 60_000) {
    return unavailable("invalid bounded storage inspection limits");
  }
  // Native openat2 is unavailable in Node's TS surface. A pinned Linux
  // directory fd, referenced through /proc/self/fd, plus O_NOFOLLOW on EACH
  // component ensures a renamed/symlink-swapped child cannot escape the
  // already opened ancestor. Fail CLOSED if /proc or flags are unsupported.
  if (process.platform !== "linux") return unavailable("safe fd inspection requires Linux");
  const aggregate: StorageTotals = {
    totalBytes: 0, jobDirs: 0,
    byKind: {
      artifacts: { files: 0, bytes: 0 },
      logs: { files: 0, bytes: 0 },
      source: { files: 0, bytes: 0 },
      evidence: { files: 0, bytes: 0 },
    },
  };
  let scannedEntries = 0;
  let errors = 0;
  let partialReason: string | null = null;
  const startedAt = Date.now();
  const markPartial = (reason: string) => {
    errors += 1;
    if (partialReason == null) partialReason = reason;
  };
  const exhausted = () => {
    if (Date.now() - startedAt > deadlineMs) {
      markPartial("storage inspection deadline exceeded");
      return true;
    }
    if (scannedEntries >= maxEntries) {
      markPartial("storage inspection entry budget exhausted");
      return true;
    }
    return false;
  };
  let rootHandle: FileHandle;
  try {
    rootHandle = await open(root, DIR_FLAGS);
    if (!(await rootHandle.stat()).isDirectory()) {
      await rootHandle.close();
      return unavailable("configured storage root is not a directory");
    }
  } catch {
    return unavailable("configured storage root is unavailable or unsafe");
  }
  const rootDevice = (await rootHandle.stat()).dev;
  async function visit(handle: FileHandle, depth: number, scope: Scope): Promise<void> {
    try {
      if (exhausted()) return;
      // Only the pinned fd identifies this directory, not a mutable path.
      const directory = await opendir("/proc/self/fd/" + handle.fd);
      try {
        for await (const entry of directory) {
          if (partialReason !== null) break;
          if (exhausted()) break;
          scannedEntries += 1;
          if (entry.name === "." || entry.name === ".." || entry.name.includes("/")) {
            markPartial("invalid local storage entry name"); break;
          }
          if (entry.isSymbolicLink()) {
            markPartial("unsafe symbolic link encountered"); break;
          }
          let nextScope: Scope = "other";
          if (scope === "root") {
            if (entry.name === "jobs") nextScope = "jobs";
            if (entry.name === "evidence") nextScope = "evidence";
          } else if (scope === "jobs") {
            nextScope = "job";
          } else if (scope === "job") {
            if (entry.name === "artifacts" || entry.name === "logs" || entry.name === "source") nextScope = entry.name;
          } else if (scope === "artifacts" || scope === "logs" || scope === "source" || scope === "evidence") {
            nextScope = scope;
          }
          if (nextScope === "other") continue;
          const child = "/proc/self/fd/" + handle.fd + "/" + entry.name;
          if (entry.isDirectory()) {
            if (depth >= maxDepth) { markPartial("storage inspection depth budget exhausted"); break; }
            let opened: FileHandle | undefined;
            try {
              opened = await open(child, DIR_FLAGS);
              if ((await opened.stat()).dev !== rootDevice) {
                markPartial("storage mount/device boundary encountered");
              } else {
                if (scope === "jobs") aggregate.jobDirs += 1;
                await visit(opened, depth + 1, nextScope);
              }
            } catch {
              markPartial("storage directory changed or is unreadable");
            } finally {
              if (opened) await opened.close();
            }
          } else if (entry.isFile()) {
            // Count only recognized file families, never infer tenant from names.
            if (nextScope !== "artifacts" && nextScope !== "logs" &&
                nextScope !== "source" && nextScope !== "evidence") continue;
            let opened: FileHandle | undefined;
            try {
              opened = await open(child, FILE_FLAGS);
              const st = await opened.stat();
              if (!st.isFile() || st.dev !== rootDevice) {
                markPartial("untrusted file identity or mount boundary");
              } else {
                aggregate.byKind[nextScope].files += 1;
                aggregate.byKind[nextScope].bytes += st.size;
                aggregate.totalBytes += st.size;
              }
            } catch {
              markPartial("storage file changed or is unreadable");
            } finally {
              if (opened) await opened.close();
            }
          } else {
            markPartial("unsupported storage entry type");
          }
        }
      } finally {
        // async iteration closes the directory on break; explicit close
        // only if still open after exceptional termination.
        // Do not close the caller-owned FileHandle here.
      }
    } catch {
      markPartial("storage traversal unavailable");
    }
  }
  try {
    await visit(rootHandle, 0, "root");
  } finally {
    await rootHandle.close();
  }
  return partialReason === null
    ? { state: "complete", totals: aggregate, scannedEntries, errors, reason: null }
    : { state: "truncated", totals: null, scannedEntries, errors, reason: partialReason };
}

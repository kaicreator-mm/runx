/**
 * AGT001 Agent-state snapshot engine (v0.6.3 A02, Issue #651).
 *
 * Online-consistent snapshots of one LIVE local ZCode SQLite database (WAL
 * mode) onto the NFS root, driven by node:sqlite's backup() — the source
 * connection stays open and serving while the snapshot is taken.
 *
 * Interruption semantics (the crash model this module is built around):
 * - INCOMPLETE record lands BEFORE backup starts; a crash at any later point
 *   is discoverable in the manifest (placeholder digest, null completed_at).
 * - backup interrupted / staging incomplete ⇒ the final artifact never exists;
 *   the staging tmp is cleaned best-effort.
 * - rename done but COMPLETE record lost ⇒ the final file exists but is
 *   INERT: lastConsistentSnapshot() still points at the earlier COMPLETE
 *   snapshot and restore never references a file without a COMPLETE record.
 *   recoverStagingOrphans() sweeps `.staging`; unreferenced final artifacts
 *   are left alone (harmless, unlinked by NFS-side GC policy, never restored).
 *
 * Mount fence: capability preflight (non-root uid, rw, uid match) runs before
 * any byte is written anywhere. The default probe is a POSIX best-effort
 * (stat uid/gid + probe write); the authoritative UID/RW check runs on the
 * real Linux NFS cell in the E3 lane. On hosts without process.getuid (e.g.
 * Windows dev) the uid-equality fence is skipped but the non-root and
 * read-only fences stay fail-closed — dev hosts use injected probes.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, open, readdir, rename as fsRename, stat as fsStat, unlink as fsUnlink } from "node:fs/promises";
import path from "node:path";
import { backup } from "node:sqlite";
import type { DatabaseSync } from "node:sqlite";
import { nowIso } from "@ecf/contracts";
import type { Id } from "@ecf/contracts";
import { AgentStateContractError, NfsMountCapabilitySchema, assertNfsMountCapability } from "../../../contracts/src/agent-state.ts";
import type { AgentStateCompleteSnapshotRecord, NfsMountCapability } from "../../../contracts/src/agent-state.ts";
import { AgentStateManifestStore } from "./manifest.ts";

const SNAPSHOT_DIR = "snapshots";
const STAGING_DIR = ".staging";

/** Injectable filesystem surface of the snapshot engine. */
export interface AgentStateSnapshotFs {
  mkdir(path: string, options: { recursive: true }): Promise<string | undefined>;
  rename(from: string, to: string): Promise<void>;
  copyFile(from: string, to: string): Promise<void>;
  stat(path: string): Promise<{ size: number } | null>;
  unlink(path: string): Promise<void>;
  readdir(path: string): Promise<string[]>;
}

export type SqliteBackupFn = (db: DatabaseSync, destinationPath: string) => Promise<void>;
export type StatMountFn = (root: string) => Promise<NfsMountCapability>;
export type Sha256FileFn = (path: string) => Promise<{ sha256: string; bytes: number }>;

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

const defaultSnapshotFs: AgentStateSnapshotFs = {
  mkdir: (dir, options) => mkdir(dir, options),
  rename: (from, to) => fsRename(from, to),
  copyFile: (from, to) => copyFile(from, to),
  stat: async (path) => {
    try {
      return await fsStat(path);
    } catch (error) {
      if (isEnoent(error)) return null;
      throw error;
    }
  },
  unlink: (path) => fsUnlink(path),
  readdir: (path) => readdir(path),
};

const defaultBackupFn: SqliteBackupFn = async (db, destinationPath) => {
  await backup(db, destinationPath);
};

const defaultSha256File: Sha256FileFn = (filePath) =>
  new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let bytes = 0;
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve({ sha256: hash.digest("hex"), bytes }));
  });

/**
 * Default POSIX probe: stat uid/gid of the mount point plus a probe write for
 * writability. On Windows stat.uid is undefined → reported as 0, which the
 * non-root fence deliberately rejects (fail-closed; inject a probe in dev).
 */
const defaultStatMount: StatMountFn = async (root) => {
  const stats = await fsStat(root);
  const uid = typeof stats.uid === "number" ? stats.uid : 0;
  const gid = typeof stats.gid === "number" ? stats.gid : 0;
  let writable = false;
  const probe = path.join(root, `.agt001-mount-probe-${process.pid}`);
  try {
    const handle = await open(probe, "w");
    await handle.close();
    writable = true;
  } catch {
    writable = false;
  } finally {
    if (writable) {
      try {
        await fsUnlink(probe);
      } catch {
        // probe leftovers are harmless
      }
    }
  }
  return NfsMountCapabilitySchema.parse({ path: root, uid, gid, readonly: !writable, writable_by_uid: uid });
};

export interface AgentStateSnapshotOptions {
  /** The LIVE local session database connection (WAL mode expected). */
  sessionDb: DatabaseSync;
  sessionId: Id;
  nfsRoot: string;
  manifest: AgentStateManifestStore;
  /** null (or omitted on hosts without process.getuid) skips the uid-equality fence. */
  expectedUid?: number | null;
  fs?: AgentStateSnapshotFs;
  backupFn?: SqliteBackupFn;
  statMount?: StatMountFn;
  sha256File?: Sha256FileFn;
}

/**
 * Take one online-consistent snapshot of the live session DB onto the NFS
 * root. Failure at any stage leaves the previous COMPLETE snapshot intact and
 * resumable; see the module-header crash model.
 */
export async function createAgentStateSnapshot(options: AgentStateSnapshotOptions): Promise<AgentStateCompleteSnapshotRecord> {
  const fs = options.fs ?? defaultSnapshotFs;
  const backupFn = options.backupFn ?? defaultBackupFn;
  const statMount = options.statMount ?? defaultStatMount;
  const sha256File = options.sha256File ?? defaultSha256File;

  // 1. Mount capability preflight — before any byte is written anywhere.
  const capability = await statMount(options.nfsRoot);
  const expectedUid =
    options.expectedUid !== undefined ? options.expectedUid : typeof process.getuid === "function" ? process.getuid() : null;
  assertNfsMountCapability(capability, { expectedUid });

  // 2. INCOMPLETE first: a crash at any later point is discoverable in the
  //    manifest (placeholder digest, null completed_at, no artifact_path).
  const startedAt = nowIso();
  const incomplete = await options.manifest.recordSnapshotIncomplete({
    session_id: options.sessionId,
    started_at: startedAt,
  });

  const stagingDir = `${options.nfsRoot}/${STAGING_DIR}`;
  const snapshotsDir = `${options.nfsRoot}/${SNAPSHOT_DIR}`;
  const stagingPath = `${stagingDir}/${incomplete.snapshot_id}.db.tmp`;
  // The COMPLETE record (and therefore the artifact name) takes the next
  // sequence; computed before the rename so the artifact path can be recorded.
  const completeSequence = incomplete.sequence + 1;
  const artifactPath = `${SNAPSHOT_DIR}/${completeSequence}-${incomplete.snapshot_id}.db`;
  const finalPath = `${options.nfsRoot}/${artifactPath}`;

  let staged = false;
  try {
    // 3. Online backup into staging.
    await fs.mkdir(stagingDir, { recursive: true });
    await backupFn(options.sessionDb, stagingPath);
    staged = true;

    // 4. Hash, then atomically move staging into its final name.
    const digest = await sha256File(stagingPath);
    await fs.mkdir(snapshotsDir, { recursive: true });
    await fs.rename(stagingPath, finalPath);
    staged = false;

    // 5. COMPLETE record: same snapshot_id, next sequence. Only now does the
    //    artifact become resumable state.
    const complete = await options.manifest.recordSnapshotComplete({
      session_id: options.sessionId,
      snapshot_id: incomplete.snapshot_id,
      artifact_path: artifactPath,
      artifact_sha256: digest.sha256,
      artifact_bytes: digest.bytes,
      started_at: startedAt,
    });
    if (complete.artifact_path == null) {
      throw new AgentStateContractError("SCHEMA_INVALID", "recordSnapshotComplete produced a record without artifact_path");
    }
    const completeRecord: AgentStateCompleteSnapshotRecord = {
      ...complete,
      status: "COMPLETE",
      artifact_path: complete.artifact_path,
    };
    return completeRecord;
  } catch (error) {
    // 6. Best-effort staging cleanup. A renamed-but-unrecorded final artifact
    //    stays in place (inert; restore never references it).
    if (staged) {
      try {
        await fs.unlink(stagingPath);
      } catch {
        // already gone
      }
    }
    throw error;
  }
}

export interface AgentStateRestoreOptions {
  nfsRoot: string;
  manifest: AgentStateManifestStore;
  /** Absolute path the snapshot is restored to (the live DB path on resume). */
  targetDbPath: string;
  fs?: AgentStateSnapshotFs;
  /** Override only for deterministic testing; production hashes the copied local temp. */
  sha256File?: Sha256FileFn;
}

export interface AgentStateRestoreResult {
  record: AgentStateCompleteSnapshotRecord;
  restoredTo: string;
}

/**
 * Resume support: copy the last CONSISTENT (COMPLETE) snapshot to the target
 * DB path via a temp file + atomic rename. On Windows a lock held on the
 * target makes the rename fail and the error surfaces unchanged.
 */
export async function restoreLastConsistentSnapshot(options: AgentStateRestoreOptions): Promise<AgentStateRestoreResult> {
  const fs = options.fs ?? defaultSnapshotFs;
  const hashFile = options.sha256File ?? defaultSha256File;
  const record = options.manifest.lastConsistentSnapshot();
  if (record == null) {
    throw new AgentStateContractError("NO_CONSISTENT_SNAPSHOT", "manifest carries no COMPLETE snapshot to resume from");
  }
  const artifactPath = `${options.nfsRoot}/${record.artifact_path}`;
  const observed = await fs.stat(artifactPath);
  if (observed == null) {
    throw new AgentStateContractError(
      "ARTIFACT_MISSING",
      `snapshot artifact ${record.artifact_path} (snapshot ${record.snapshot_id}) is recorded in the manifest but missing on the NFS root`,
    );
  }
  // Copy-then-rename: a partial restore is never visible under the live path.
  const tempPath = `${options.targetDbPath}.${process.pid}.tmp`;
  try {
    await fs.copyFile(artifactPath, tempPath);
    // Verify what will actually be promoted, not the mutable remote source:
    // checking NFS before the copy would introduce a TOCTOU integrity hole.
    const measured = await hashFile(tempPath);
    if (measured.bytes !== record.artifact_bytes || measured.sha256 !== record.artifact_sha256) {
      throw new AgentStateContractError(
        "ARTIFACT_CORRUPT",
        `snapshot artifact ${record.snapshot_id} failed copied-byte integrity verification`,
      );
    }
    await fs.rename(tempPath, options.targetDbPath);
  } catch (error) {
    try {
      await fs.unlink(tempPath);
    } catch {
      // best effort
    }
    throw error;
  }
  return { record, restoredTo: options.targetDbPath };
}

export interface AgentStateStagingRecoveryOptions {
  nfsRoot: string;
  /** Reserved for manifest reconciliation of swept staging files. */
  manifest: AgentStateManifestStore;
  fs?: AgentStateSnapshotFs;
}

export interface AgentStateStagingRecoveryResult {
  removed: string[];
}

/**
 * Crash-recovery sweep: remove leftover `.staging/*.db.tmp` files. Never
 * touches final artifacts — even unreferenced ones — because restore only
 * ever follows COMPLETE manifest records.
 */
export async function recoverStagingOrphans(options: AgentStateStagingRecoveryOptions): Promise<AgentStateStagingRecoveryResult> {
  const fs = options.fs ?? defaultSnapshotFs;
  const stagingDir = `${options.nfsRoot}/${STAGING_DIR}`;
  let names: string[];
  try {
    names = await fs.readdir(stagingDir);
  } catch {
    return { removed: [] };
  }
  const removed: string[] = [];
  for (const name of names) {
    if (!name.endsWith(".tmp")) continue;
    try {
      await fs.unlink(`${stagingDir}/${name}`);
      removed.push(name);
    } catch {
      // already gone or briefly busy; the next recovery pass retries
    }
  }
  return { removed };
}

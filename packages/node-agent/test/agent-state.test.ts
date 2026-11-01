/**
 * AGT001 agent-state snapshot contract + engine tests (v0.6.3 A02, #651).
 *
 * Deterministic only: real `node:sqlite` (file-backed WAL session DB plus
 * real backup()) against local temp directories standing in for the NFS root;
 * the mount capability is always injected (the real NFS UID/RW check is a
 * separate E3 lane). Interruption negatives are scripted through the
 * injected backup/append seams — no process kills, no real network, no cloud.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rename as fsRename, rm, stat as fsStat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { nowIso, stableStringify } from "@ecf/contracts";
import {
  AGENT_STATE_CONTRACT_VERSION,
  AgentStateContractError,
  AgentStateManifestRecordSchema,
  AgentStateManifestSchema,
  NfsMountCapabilitySchema,
  UNKNOWN_ARTIFACT_SHA256,
  assertNfsMountCapability,
  containsKeyMaterial,
  describeManifestTornTail,
  isManifestSequenceMonotonic,
  lastConsistentSnapshot,
} from "../../contracts/src/agent-state.ts";
import type {
  AgentStateErrorCode,
  AgentStateManifestRecord,
  NfsMountCapability,
} from "../../contracts/src/agent-state.ts";
import { AgentStateManifestStore } from "../src/agent-state/manifest.ts";
import type { AgentStateManifestFs } from "../src/agent-state/manifest.ts";
import {
  createAgentStateSnapshot,
  recoverStagingOrphans,
  restoreLastConsistentSnapshot,
} from "../src/agent-state/snapshot.ts";
import type { SqliteBackupFn, StatMountFn } from "../src/agent-state/snapshot.ts";

const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const SESSION = "session-a";
const WRITER = "writer-a";
const UID = 4242;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  root: string;
  nfsRoot: string;
  manifestPath: string;
  db: DatabaseSync;
  manifest: AgentStateManifestStore;
}

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "runx-agt001-"));
  const nfsRoot = path.join(root, "nfs");
  const manifestPath = path.join(nfsRoot, "agent-state-manifest.jsonl");
  await mkdir(nfsRoot, { recursive: true });
  const db = new DatabaseSync(path.join(root, "session.db"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)");
  const manifest = new AgentStateManifestStore({ manifestPath, writerId: WRITER });
  try {
    await fn({ root, nfsRoot, manifestPath, db, manifest });
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
}

function insertRow(db: DatabaseSync, v: string): void {
  db.prepare("INSERT INTO t (v) VALUES (?)").run(v);
}

/** Rows of a snapshot/restore db file, read through a fresh connection. */
function readValues(dbPath: string): string[] {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare("SELECT v FROM t ORDER BY id").all().map((row) => (row as { v: string }).v);
  } finally {
    db.close();
  }
}

function sha256FileSync(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function capability(overrides: Partial<NfsMountCapability> = {}): NfsMountCapability {
  return NfsMountCapabilitySchema.parse({
    path: "nfs-root",
    uid: UID,
    gid: UID,
    readonly: false,
    writable_by_uid: UID,
    ...overrides,
  });
}

function statMountOk(nfsRoot: string): StatMountFn {
  return async (observed) => capability({ path: observed === nfsRoot ? nfsRoot : observed });
}

interface TakeOptions {
  backupFn?: SqliteBackupFn;
  statMount?: StatMountFn;
  expectedUid?: number | null;
  manifest?: AgentStateManifestStore;
  nfsRoot?: string;
}

function takeSnapshot(h: Harness, options: TakeOptions = {}): ReturnType<typeof createAgentStateSnapshot> {
  const nfsRoot = options.nfsRoot ?? h.nfsRoot;
  return createAgentStateSnapshot({
    sessionDb: h.db,
    sessionId: SESSION,
    nfsRoot,
    manifest: options.manifest ?? h.manifest,
    expectedUid: options.expectedUid ?? UID,
    backupFn: options.backupFn ?? (async (source, destination) => void (await sqliteBackup(source, destination))),
    statMount: options.statMount ?? statMountOk(nfsRoot),
  });
}

function freshStore(manifestPath: string): AgentStateManifestStore {
  return new AgentStateManifestStore({ manifestPath, writerId: "reader" });
}

type SnapshotRecord = Extract<AgentStateManifestRecord, { kind: "snapshot" }>;

function isSnapshot(record: AgentStateManifestRecord): record is SnapshotRecord {
  return record.kind === "snapshot";
}

async function loadRecords(manifestPath: string): Promise<AgentStateManifestRecord[]> {
  const { manifest } = await freshStore(manifestPath).load();
  return manifest.records;
}

async function stagingNames(nfsRoot: string): Promise<string[]> {
  try {
    return await readdir(path.join(nfsRoot, ".staging"));
  } catch {
    return [];
  }
}

async function expectAgentStateError<T>(promise: Promise<T>, code: AgentStateErrorCode): Promise<AgentStateContractError> {
  let caught: unknown;
  let rejected = false;
  try {
    await promise;
  } catch (error) {
    caught = error;
    rejected = true;
  }
  if (!rejected) throw new Error(`expected AgentStateContractError ${code}, but the promise resolved`);
  expect(caught).toBeInstanceOf(AgentStateContractError);
  const error = caught as AgentStateContractError;
  expect(error.code).toBe(code);
  return error;
}

/** Real-fs manifest fs whose Nth appendFile throws (COMPLETE-record death). */
function appendFailingFs(failOnCall: number): AgentStateManifestFs & { appendCalls: () => number } {
  let appendCalls = 0;
  return {
    appendCalls: () => appendCalls,
    readFile: async (path) => {
      try {
        return await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    appendFile: async (path, data) => {
      appendCalls += 1;
      if (appendCalls === failOnCall) throw new Error("manifest append failure injected (fake)");
      await appendFile(path, data, "utf8");
    },
    rename: (from, to) => fsRename(from, to),
    writeFile: (path, data) => writeFile(path, data, "utf8"),
    stat: async (path) => {
      try {
        return await fsStat(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    unlink: (path) => unlink(path),
  };
}

// ---------------------------------------------------------------------------
// 1. Contract positives / negatives (pure)
// ---------------------------------------------------------------------------

function validSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "snapshot",
    snapshot_id: "snap-1",
    session_id: SESSION,
    sequence: 1,
    status: "COMPLETE",
    artifact_path: "snapshots/1-snap-1.db",
    artifact_sha256: HEX_A,
    artifact_bytes: 128,
    started_at: nowIso(),
    completed_at: nowIso(),
    writer_id: WRITER,
    ...overrides,
  };
}

function incompleteSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return validSnapshot({
    status: "INCOMPLETE",
    artifact_path: undefined,
    artifact_sha256: UNKNOWN_ARTIFACT_SHA256,
    artifact_bytes: 0,
    completed_at: null,
    ...overrides,
  });
}

describe("AGT001 contracts", () => {
  it("parses a valid manifest envelope with all four record kinds and round-trips through JSONL", () => {
    const task = {
      kind: "task",
      sequence: 3,
      task_id: "task-1",
      session_id: SESSION,
      task_state: "OPEN",
      updated_at: nowIso(),
    };
    const result = {
      kind: "result",
      sequence: 4,
      task_id: "task-1",
      session_id: SESSION,
      result_sha256: HEX_B,
      result_bytes: 16,
      recorded_at: nowIso(),
    };
    const audit = {
      kind: "audit",
      sequence: 5,
      actor: "agent-a",
      action: "op-1",
      at: nowIso(),
      detail: { rows: 3 },
    };
    const parsed = AgentStateManifestSchema.parse({
      contract_version: AGENT_STATE_CONTRACT_VERSION,
      session_id: SESSION,
      records: [validSnapshot(), task, result, audit],
    });
    expect(parsed.records).toHaveLength(4);
    expect(parsed.contract_version).toBe(AGENT_STATE_CONTRACT_VERSION);
    // Every record survives the exact JSONL byte round-trip.
    for (const record of parsed.records) {
      const roundTripped = AgentStateManifestRecordSchema.safeParse(JSON.parse(stableStringify(record)));
      expect(roundTripped.success).toBe(true);
    }
  });

  it("rejects invalid snapshot records", () => {
    const negatives: { name: string; record: Record<string, unknown> }[] = [
      { name: "sequence=0", record: validSnapshot({ sequence: 0 }) },
      { name: "non-integer sequence", record: validSnapshot({ sequence: 1.5 }) },
      { name: "uppercase sha256", record: validSnapshot({ artifact_sha256: HEX_A.toUpperCase() }) },
      { name: "short sha256", record: validSnapshot({ artifact_sha256: "a".repeat(63) }) },
      { name: "absolute artifact_path", record: validSnapshot({ artifact_path: "/abs/snap.db" }) },
      { name: "drive-letter artifact_path", record: validSnapshot({ artifact_path: "C:/x/snap.db" }) },
      { name: "backslash artifact_path", record: validSnapshot({ artifact_path: "snapshots\\snap.db" }) },
      { name: "parent traversal artifact_path", record: validSnapshot({ artifact_path: "../snap.db" }) },
      { name: "empty artifact_path segment", record: validSnapshot({ artifact_path: "snapshots//snap.db" }) },
      { name: "COMPLETE missing completed_at", record: validSnapshot({ completed_at: null }) },
      { name: "COMPLETE with placeholder sha256", record: validSnapshot({ artifact_sha256: UNKNOWN_ARTIFACT_SHA256 }) },
      { name: "COMPLETE with zero bytes", record: validSnapshot({ artifact_bytes: 0 }) },
      {
        name: "INCOMPLETE with completed_at",
        record: incompleteSnapshot({ completed_at: nowIso() }),
      },
      { name: "INCOMPLETE with artifact_path", record: incompleteSnapshot({ artifact_path: "snapshots/x.db" }) },
      { name: "INCOMPLETE with real sha256", record: incompleteSnapshot({ artifact_sha256: HEX_A }) },
      { name: "INCOMPLETE with non-zero bytes", record: incompleteSnapshot({ artifact_bytes: 12 }) },
      { name: "unknown status", record: validSnapshot({ status: "PARTIAL" }) },
      { name: "unknown extra field", record: validSnapshot({ extra: 1 }) },
    ];
    for (const { name, record } of negatives) {
      const parsed = AgentStateManifestRecordSchema.safeParse(record);
      expect(parsed.success, name).toBe(false);
    }
  });

  it("rejects invalid tally records", () => {
    const negatives: Record<string, unknown>[] = [
      { kind: "task", sequence: 1, task_id: "task-1", session_id: SESSION, task_state: "LOST", updated_at: nowIso() },
      { kind: "task", sequence: 0, task_id: "task-1", session_id: SESSION, task_state: "OPEN", updated_at: nowIso() },
      { kind: "task", sequence: 1, task_id: "task-1", session_id: SESSION, task_state: "OPEN" },
      {
        kind: "result",
        sequence: 1,
        task_id: "task-1",
        session_id: SESSION,
        result_sha256: HEX_B.toUpperCase(),
        result_bytes: 16,
        recorded_at: nowIso(),
      },
      { kind: "audit", sequence: 1, actor: "agent-a", action: "op-1", at: "not-a-timestamp" },
    ];
    for (const record of negatives) {
      expect(AgentStateManifestRecordSchema.safeParse(record).success).toBe(false);
    }
  });

  it("isManifestSequenceMonotonic requires strict increase from any positive start", () => {
    const audit = (sequence: number) => ({ kind: "audit", sequence, actor: "a", action: "b", at: nowIso() });
    expect(isManifestSequenceMonotonic([])).toBe(true);
    expect(isManifestSequenceMonotonic([audit(7) as AgentStateManifestRecord])).toBe(true);
    expect(isManifestSequenceMonotonic([audit(7), audit(8), audit(9)] as AgentStateManifestRecord[])).toBe(true);
    expect(isManifestSequenceMonotonic([audit(7), audit(7)] as AgentStateManifestRecord[])).toBe(false);
    expect(isManifestSequenceMonotonic([audit(9), audit(8)] as AgentStateManifestRecord[])).toBe(false);
  });

  it("lastConsistentSnapshot picks the highest COMPLETE and is immune to later INCOMPLETE records", () => {
    const records = [
      AgentStateManifestRecordSchema.parse(incompleteSnapshot({ sequence: 1, snapshot_id: "snap-0" })),
      AgentStateManifestRecordSchema.parse(validSnapshot({ sequence: 2, snapshot_id: "snap-1" })),
      AgentStateManifestRecordSchema.parse(validSnapshot({ sequence: 5, snapshot_id: "snap-2", artifact_sha256: HEX_B })),
      AgentStateManifestRecordSchema.parse(incompleteSnapshot({ sequence: 6, snapshot_id: "snap-3" })),
    ] satisfies AgentStateManifestRecord[];
    const best = lastConsistentSnapshot(records);
    expect(best?.snapshot_id).toBe("snap-2");
    expect(best?.sequence).toBe(5);
    expect(lastConsistentSnapshot([])).toBeNull();
    expect(lastConsistentSnapshot([records[0] as SnapshotRecord])).toBeNull();
  });

  it("containsKeyMaterial screens field names, host keys, PEM blocks and AWS ids without false positives", () => {
    expect(containsKeyMaterial({ api_key: "x" })).toBe(true);
    expect(containsKeyMaterial({ apiKey: "x" })).toBe(true);
    expect(containsKeyMaterial({ AUTH_TOKEN: "x" })).toBe(true);
    expect(containsKeyMaterial({ deepseek_api_key: "x" })).toBe(true);
    expect(containsKeyMaterial({ password: "x" })).toBe(true);
    expect(containsKeyMaterial({ private_key: "x" })).toBe(true);
    expect(containsKeyMaterial({ accessKey: "x" })).toBe(true);
    expect(containsKeyMaterial({ host_key: "ssh-ed25519 AAAA" })).toBe(true);
    expect(containsKeyMaterial({ nested: { aws_secret: ["x"] } })).toBe(true);
    expect(containsKeyMaterial("-----BEGIN PRIVATE KEY-----")).toBe(true);
    expect(containsKeyMaterial("-----BEGIN RSA PRIVATE KEY-----")).toBe(true);
    expect(containsKeyMaterial("-----BEGIN OPENSSH PRIVATE KEY-----")).toBe(true);
    expect(containsKeyMaterial(`id ${`AKIA${"IOSFODNN7EXAMPLE"}`}`)).toBe(true);
    // Restrained string scanning: ordinary prose never trips it.
    expect(containsKeyMaterial({ rows: 3 })).toBe(false);
    expect(containsKeyMaterial({ token_bucket: "ok" })).toBe(false);
    expect(containsKeyMaterial("the token expires soon")).toBe(false);
    expect(containsKeyMaterial(null)).toBe(false);
    expect(containsKeyMaterial(42)).toBe(false);
  });

  it("assertNfsMountCapability enforces rw, non-root and uid match", () => {
    expect(() => assertNfsMountCapability(capability(), { expectedUid: UID })).not.toThrow();
    expect(
      expectAgentStateErrorCode(() => assertNfsMountCapability(capability({ readonly: true }), { expectedUid: UID })),
    ).toBe("MOUNT_CAPABILITY_FAILED");
    expect(
      expectAgentStateErrorCode(() =>
        assertNfsMountCapability(capability({ uid: 0, gid: 0, writable_by_uid: 0 }), { expectedUid: 0 }),
      ),
    ).toBe("MOUNT_CAPABILITY_FAILED");
    expect(expectAgentStateErrorCode(() => assertNfsMountCapability(capability(), { expectedUid: 999 }))).toBe("MOUNT_CAPABILITY_FAILED");
    // expectedUid=null (hosts without getuid) skips equality but keeps non-root.
    expect(() => assertNfsMountCapability(capability({ uid: 7, writable_by_uid: 7 }), { expectedUid: null })).not.toThrow();
    expect(
      expectAgentStateErrorCode(() => assertNfsMountCapability(capability({ uid: 0, writable_by_uid: 0 }), { expectedUid: null })),
    ).toBe("MOUNT_CAPABILITY_FAILED");
  });

  it("assertNfsMountCapability lists every violation in the message", () => {
    try {
      assertNfsMountCapability(capability({ readonly: true, uid: 0, gid: 0, writable_by_uid: 0 }), { expectedUid: UID });
      throw new Error("expected throw");
    } catch (error) {
      expect(error).toBeInstanceOf(AgentStateContractError);
      const message = (error as AgentStateContractError).message;
      expect(message).toContain("read-only");
      expect(message).toContain("uid=0");
      expect(message).toContain(`expected uid ${UID}`);
    }
  });

  it("describeManifestTornTail classifies complete, unterminated and torn files", () => {
    const line1 = stableStringify(validSnapshot({ sequence: 1 }));
    const line2 = stableStringify(validSnapshot({ sequence: 2, snapshot_id: "snap-2" }));
    expect(describeManifestTornTail("")).toEqual({ lines: [], tornTail: false });
    expect(describeManifestTornTail(`${line1}\n${line2}\n`)).toEqual({ lines: [line1, line2], tornTail: false });
    // Unterminated but parseable final line: counted, flagged.
    expect(describeManifestTornTail(`${line1}\n${line2}`)).toEqual({ lines: [line1, line2], tornTail: true });
    // Torn (unparseable) final line: dropped and flagged.
    expect(describeManifestTornTail(`${line1}\n${line2}\n{"kind":"snap`)).toEqual({
      lines: [line1, line2],
      tornTail: true,
    });
  });
});

function expectAgentStateErrorCode(fn: () => unknown): AgentStateErrorCode | "no-throw" {
  try {
    fn();
    return "no-throw";
  } catch (error) {
    expect(error).toBeInstanceOf(AgentStateContractError);
    return (error as AgentStateContractError).code;
  }
}

// ---------------------------------------------------------------------------
// 2. Online consistency with a real WAL-mode SQLite session DB
// ---------------------------------------------------------------------------

describe("online-consistent snapshots (real node:sqlite WAL)", () => {
  it("captures committed rows into an independent snapshot file and records the real digest", async () => {
    await withHarness(async (h) => {
      insertRow(h.db, "one");
      const snap1 = await takeSnapshot(h);
      expect(snap1.status).toBe("COMPLETE");
      expect(snap1.snapshot_id.startsWith("snap-")).toBe(true);
      expect(snap1.completed_at).not.toBeNull();

      const artifact = path.join(h.nfsRoot, snap1.artifact_path);
      expect(existsSync(artifact)).toBe(true);
      expect(readValues(artifact)).toEqual(["one"]);
      expect(await stagingNames(h.nfsRoot)).toEqual([]);

      const records = await loadRecords(h.manifestPath);
      const complete = records.filter(isSnapshot).find((r) => r.status === "COMPLETE");
      expect(complete?.artifact_sha256).toBe(sha256FileSync(artifact));
      expect(complete?.artifact_bytes).toBe(statSync(artifact).size);
      expect(complete?.writer_id).toBe(WRITER);
      expect(complete?.session_id).toBe(SESSION);
    });
  });

  it("a second snapshot observes rows committed after the first (online, not a cold copy)", async () => {
    await withHarness(async (h) => {
      insertRow(h.db, "one");
      const snap1 = await takeSnapshot(h);
      insertRow(h.db, "two");
      const snap2 = await takeSnapshot(h);
      expect(snap2.sequence).toBe(snap1.sequence + 2);
      expect(readValues(path.join(h.nfsRoot, snap1.artifact_path))).toEqual(["one"]);
      expect(readValues(path.join(h.nfsRoot, snap2.artifact_path))).toEqual(["one", "two"]);
    });
  });
});

// ---------------------------------------------------------------------------
// 3. SQLite checkpoint interruption (injected backup failure)
// ---------------------------------------------------------------------------

describe("SQLite checkpoint interruption", () => {
  it("falls back to the last COMPLETE snapshot and resumes after recovery", async () => {
    await withHarness(async (h) => {
      let backupCalls = 0;
      const backupFn: SqliteBackupFn = async (db, destination) => {
        backupCalls += 1;
        if (backupCalls === 2) throw new Error("checkpoint interrupted (fake)");
        await sqliteBackup(db, destination);
      };

      insertRow(h.db, "one");
      const snap1 = await takeSnapshot(h, { backupFn });
      insertRow(h.db, "two");
      await expect(takeSnapshot(h, { backupFn })).rejects.toThrow("checkpoint interrupted");
      expect(await stagingNames(h.nfsRoot)).toEqual([]);

      const records = await loadRecords(h.manifestPath);
      const incompletes = records.filter(isSnapshot).filter((r) => r.status === "INCOMPLETE");
      const incomplete = incompletes[incompletes.length - 1];
      expect(incomplete?.completed_at).toBeNull();
      expect(incomplete?.artifact_sha256).toBe(UNKNOWN_ARTIFACT_SHA256);
      expect(incomplete?.artifact_bytes).toBe(0);
      expect(incomplete?.artifact_path).toBeUndefined();
      expect(incomplete?.sequence).toBe(snap1.sequence + 1);

      expect(h.manifest.lastConsistentSnapshot()?.snapshot_id).toBe(snap1.snapshot_id);

      const restoredPath = path.join(h.root, "restored.db");
      const restored = await restoreLastConsistentSnapshot({ nfsRoot: h.nfsRoot, manifest: h.manifest, targetDbPath: restoredPath });
      expect(restored.record.snapshot_id).toBe(snap1.snapshot_id);
      expect(readValues(restored.restoredTo)).toEqual(["one"]);

      const snap3 = await takeSnapshot(h, { backupFn });
      expect(h.manifest.lastConsistentSnapshot()?.snapshot_id).toBe(snap3.snapshot_id);
      expect(backupCalls).toBe(3);
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Rename-then-crash (COMPLETE record append dies)
// ---------------------------------------------------------------------------

describe("rename-then-crash", () => {
  it("keeps the previous COMPLETE resumable when the COMPLETE record append dies", async () => {
    await withHarness(async (h) => {
      insertRow(h.db, "one");
      const snap1 = await takeSnapshot(h);

      insertRow(h.db, "two");
      const failing = appendFailingFs(2); // 1st append = INCOMPLETE, 2nd = COMPLETE
      const interrupted = new AgentStateManifestStore({ manifestPath: h.manifestPath, writerId: WRITER, fs: failing });
      await expect(takeSnapshot(h, { manifest: interrupted })).rejects.toThrow("manifest append failure injected");
      expect(failing.appendCalls()).toBe(2);

      const records = await loadRecords(h.manifestPath);
      const snapshots = records.filter(isSnapshot);
      expect(snapshots).toHaveLength(3);
      const orphanedIncomplete = snapshots[2];
      expect(orphanedIncomplete?.status).toBe("INCOMPLETE");
      const orphanId = orphanedIncomplete?.snapshot_id ?? "";
      const orphanArtifact = path.join(h.nfsRoot, "snapshots", `${(orphanedIncomplete?.sequence ?? 0) + 1}-${orphanId}.db`);
      // The final artifact exists but nothing records it as COMPLETE.
      expect(existsSync(orphanArtifact)).toBe(true);
      expect(h.manifest.lastConsistentSnapshot()?.snapshot_id).toBe(snap1.snapshot_id);
      expect((await loadRecords(h.manifestPath)).filter(isSnapshot).every((r) => r.snapshot_id !== orphanId || r.status === "INCOMPLETE")).toBe(true);

      expect(await recoverStagingOrphans({ nfsRoot: h.nfsRoot, manifest: h.manifest })).toEqual({ removed: [] });
      expect(await stagingNames(h.nfsRoot)).toEqual([]);

      const restoredPath = path.join(h.root, "restored.db");
      const restored = await restoreLastConsistentSnapshot({ nfsRoot: h.nfsRoot, manifest: h.manifest, targetDbPath: restoredPath });
      expect(restored.record.snapshot_id).toBe(snap1.snapshot_id);
      expect(readValues(restored.restoredTo)).toEqual(["one"]);
    });
  });
});

// ---------------------------------------------------------------------------
// 5. INCOMPLETE semantics
// ---------------------------------------------------------------------------

describe("INCOMPLETE semantics", () => {
  it("skips INCOMPLETE records until the paired COMPLETE lands", async () => {
    await withHarness(async (h) => {
      const incomplete = await h.manifest.recordSnapshotIncomplete({ session_id: SESSION });
      expect(incomplete.status).toBe("INCOMPLETE");
      expect(incomplete.sequence).toBe(1);
      expect((await freshStore(h.manifestPath).load()).manifest.records).toHaveLength(1);
      expect(h.manifest.lastConsistentSnapshot()).toBeNull();
      expect(await restoreAgentStateError(h)).toBe("NO_CONSISTENT_SNAPSHOT");

      await h.manifest.recordSnapshotComplete({
        session_id: SESSION,
        snapshot_id: incomplete.snapshot_id,
        artifact_path: `snapshots/${incomplete.sequence + 1}-${incomplete.snapshot_id}.db`,
        artifact_sha256: HEX_A,
        artifact_bytes: 32,
      });
      const best = h.manifest.lastConsistentSnapshot();
      expect(best?.snapshot_id).toBe(incomplete.snapshot_id);
      expect(best?.status).toBe("COMPLETE");
    });
  });
});

async function restoreAgentStateError(h: Harness): Promise<AgentStateErrorCode | "resolved"> {
  try {
    await restoreLastConsistentSnapshot({ nfsRoot: h.nfsRoot, manifest: h.manifest, targetDbPath: path.join(h.root, "x.db") });
    return "resolved";
  } catch (error) {
    expect(error).toBeInstanceOf(AgentStateContractError);
    return (error as AgentStateContractError).code;
  }
}

// ---------------------------------------------------------------------------
// 6. Torn tail
// ---------------------------------------------------------------------------

describe("torn tail", () => {
  it("loads prior records, restores normally, and repairs on the next append", async () => {
    await withHarness(async (h) => {
      insertRow(h.db, "one");
      const snap1 = await takeSnapshot(h);
      appendFileSync(h.manifestPath, '{"kind":"snap');

      const loader = freshStore(h.manifestPath);
      const loaded = await loader.load();
      expect(loaded.tornTail).toBe(true);
      expect(loaded.manifest.records).toHaveLength(2);
      await expect(loader.load({ strict: true })).rejects.toThrowError(AgentStateContractError);

      const restoredPath = path.join(h.root, "restored.db");
      const restored = await restoreLastConsistentSnapshot({ nfsRoot: h.nfsRoot, manifest: loader, targetDbPath: restoredPath });
      expect(restored.record.snapshot_id).toBe(snap1.snapshot_id);
      expect(readValues(restored.restoredTo)).toEqual(["one"]);

      await loader.recordAudit({ actor: "agent-a", action: "resume" });
      const after = await freshStore(h.manifestPath).load();
      expect(after.tornTail).toBe(false);
      expect(after.manifest.records).toHaveLength(3);
      for (const line of (await readFile(h.manifestPath, "utf8")).split("\n")) {
        if (line.trim() === "") continue;
        expect(() => JSON.parse(line)).not.toThrow();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 7. Monotonic manifest negatives
// ---------------------------------------------------------------------------

describe("monotonic manifest", () => {
  it("rejects equal/lower sequences without writing a single byte", async () => {
    await withHarness(async (h) => {
      await h.manifest.recordAudit({ actor: "agent-a", action: "op-1" });
      await h.manifest.recordAudit({ actor: "agent-a", action: "op-2" });
      const baseline = await readFile(h.manifestPath, "utf8");

      const stale = (sequence: number): AgentStateManifestRecord =>
        AgentStateManifestRecordSchema.parse({ kind: "audit", sequence, actor: "agent-a", action: "op-stale", at: nowIso() });
      await expectAgentStateError(h.manifest.append(stale(2)), "MONOTONIC_VIOLATION");
      await expectAgentStateError(h.manifest.append(stale(1)), "MONOTONIC_VIOLATION");
      expect(await readFile(h.manifestPath, "utf8")).toBe(baseline);
    });
  });

  it("rejects an already-stored non-monotonic chain at load", async () => {
    await withHarness(async (h) => {
      const audit = stableStringify({ kind: "audit", sequence: 1, actor: "agent-a", action: "op-1", at: nowIso() });
      await writeFile(h.manifestPath, `${audit}\n${audit}\n`, "utf8");
      await expectAgentStateError(freshStore(h.manifestPath).load(), "MONOTONIC_VIOLATION");
    });
  });

  it("a second writer racing for the same sequence fails after the first writer won", async () => {
    await withHarness(async (h) => {
      const writerA = new AgentStateManifestStore({ manifestPath: h.manifestPath, writerId: "writer-a" });
      const writerB = new AgentStateManifestStore({ manifestPath: h.manifestPath, writerId: "writer-b" });
      await writerA.recordAudit({ actor: "writer-a", action: "op-1" });
      // writerB's own (stale) counter says sequence 1 — the explicit-sequence
      // append is the single-writer fence that rejects it there and then.
      const stale: AgentStateManifestRecord = AgentStateManifestRecordSchema.parse({
        kind: "audit",
        sequence: 1,
        actor: "writer-b",
        action: "op-1",
        at: nowIso(),
      });
      await expectAgentStateError(writerB.append(stale), "MONOTONIC_VIOLATION");
      const records = await loadRecords(h.manifestPath);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ sequence: 1, actor: "writer-a" });
    });
  });
});

// ---------------------------------------------------------------------------
// 8. No key material on the NFS root
// ---------------------------------------------------------------------------

describe("no keys on NFS", () => {
  it("refuses audit records carrying key material and writes nothing", async () => {
    await withHarness(async (h) => {
      await h.manifest.recordAudit({ actor: "agent-a", action: "op-1" });
      const baseline = await readFile(h.manifestPath, "utf8");

      await expectAgentStateError(
        h.manifest.recordAudit({ actor: "agent-a", action: "note", detail: { apiKey: "AKIAIOSFODNN7EXAMPLE" } }),
        "KEY_MATERIAL_FORBIDDEN",
      );
      await expectAgentStateError(
        h.manifest.recordAudit({ actor: "agent-a", action: "note", detail: { blob: "-----BEGIN OPENSSH PRIVATE KEY-----" } }),
        "KEY_MATERIAL_FORBIDDEN",
      );
      expect(await readFile(h.manifestPath, "utf8")).toBe(baseline);

      await h.manifest.recordAudit({ actor: "agent-a", action: "note", detail: { rows_written: 3 } });
      const records = await loadRecords(h.manifestPath);
      expect(records).toHaveLength(2);
      expect(records[1]).toMatchObject({ kind: "audit", detail: { rows_written: 3 } });
    });
  });
});

// ---------------------------------------------------------------------------
// 9. Mount UID/RW fence
// ---------------------------------------------------------------------------

describe("mount UID/RW fence", () => {
  async function expectMountRejected(h: Harness, options: TakeOptions, messagePart: string): Promise<void> {
    const error = await expectAgentStateError(takeSnapshot(h, options), "MOUNT_CAPABILITY_FAILED");
    expect(error.message).toContain(messagePart);
    expect(existsSync(h.nfsRoot)).toBe(false);
    expect(existsSync(path.join(h.root, "manifest.jsonl"))).toBe(false);
  }

  async function withUntouchedRoot(fn: (h: Harness) => Promise<void>): Promise<void> {
    const root = await mkdtemp(path.join(tmpdir(), "runx-agt001-mount-"));
    const harness: Harness = {
      root,
      nfsRoot: path.join(root, "nfs"),
      manifestPath: path.join(root, "manifest.jsonl"),
      db: new DatabaseSync(":memory:"),
      manifest: new AgentStateManifestStore({ manifestPath: path.join(root, "manifest.jsonl"), writerId: WRITER }),
    };
    try {
      await fn(harness);
    } finally {
      harness.db.close();
      await rm(root, { recursive: true, force: true });
    }
  }

  it("rejects a read-only mount with zero writes", async () => {
    await withUntouchedRoot((h) =>
      expectMountRejected(h, { nfsRoot: h.nfsRoot, statMount: async (r) => capability({ path: r, readonly: true }) }, "read-only"),
    );
  });

  it("rejects a root-owned mount with zero writes", async () => {
    await withUntouchedRoot((h) =>
      expectMountRejected(
        h,
        {
          nfsRoot: h.nfsRoot,
          statMount: async (r) => capability({ path: r, uid: 0, gid: 0, writable_by_uid: 0 }),
          expectedUid: 0,
        },
        "uid=0",
      ),
    );
  });

  it("rejects a uid mismatch with zero writes", async () => {
    await withUntouchedRoot((h) =>
      expectMountRejected(h, { nfsRoot: h.nfsRoot, statMount: statMountOk(h.nfsRoot), expectedUid: 999 }, "expected uid 999"),
    );
  });
});

// ---------------------------------------------------------------------------
// 10. Restore end-to-end + negatives
// ---------------------------------------------------------------------------

describe("restore end-to-end", () => {
  it("resumes the last COMPLETE snapshot across an interruption and a torn tail", async () => {
    await withHarness(async (h) => {
      let backupCalls = 0;
      const backupFn: SqliteBackupFn = async (db, destination) => {
        backupCalls += 1;
        if (backupCalls === 3) throw new Error("checkpoint interrupted (fake)");
        await sqliteBackup(db, destination);
      };

      insertRow(h.db, "one");
      const snap1 = await takeSnapshot(h, { backupFn });
      insertRow(h.db, "two");
      const snap2 = await takeSnapshot(h, { backupFn });
      insertRow(h.db, "three");
      await expect(takeSnapshot(h, { backupFn })).rejects.toThrow("checkpoint interrupted");
      appendFileSync(h.manifestPath, '{"kind":"snap');

      const loader = freshStore(h.manifestPath);
      const loaded = await loader.load();
      expect(loaded.tornTail).toBe(true);

      const restoredPath = path.join(h.root, "resumed-session.db");
      const restored = await restoreLastConsistentSnapshot({ nfsRoot: h.nfsRoot, manifest: loader, targetDbPath: restoredPath });
      expect(restored.record.snapshot_id).toBe(snap2.snapshot_id);
      expect(restored.record.snapshot_id).not.toBe(snap1.snapshot_id);
      expect(readValues(restored.restoredTo)).toEqual(["one", "two"]);
    });
  });

  it("rejects truncated or same-size tampered COMPLETE artifacts without replacing the live DB", async () => {
    for (const mode of ["truncated", "same-size-modified"] as const) {
      await withHarness(async (h) => {
        insertRow(h.db, "original snapshot");
        const snapshot = await takeSnapshot(h);
        const remotePath = path.join(h.nfsRoot, snapshot.artifact_path);
        const original = await readFile(remotePath);
        if (mode === "truncated") {
          await writeFile(remotePath, original.subarray(0, Math.max(1, original.length - 32)));
        } else {
          const changed = Buffer.from(original);
          const offset = Math.floor(changed.length / 2);
          changed[offset] = (changed[offset] ?? 0) ^ 1;
          await writeFile(remotePath, changed);
          expect((await fsStat(remotePath)).size).toBe(original.length);
        }

        const liveDbPath = path.join(h.root, "resume-target.db");
        const previous = Buffer.from("existing live database is never overwritten");
        await writeFile(liveDbPath, previous);
        await expectAgentStateError(
          restoreLastConsistentSnapshot({ nfsRoot: h.nfsRoot, manifest: h.manifest, targetDbPath: liveDbPath }),
          "ARTIFACT_CORRUPT",
        );
        expect(await readFile(liveDbPath)).toEqual(previous);
        expect(existsSync(`${liveDbPath}.${process.pid}.tmp`)).toBe(false);
      });
    }
  });

  it("rejects with NO_CONSISTENT_SNAPSHOT when only INCOMPLETE records exist", async () => {
    await withHarness(async (h) => {
      expect(await restoreAgentStateError(h)).toBe("NO_CONSISTENT_SNAPSHOT");
      await h.manifest.recordSnapshotIncomplete({ session_id: SESSION });
      expect(await restoreAgentStateError(h)).toBe("NO_CONSISTENT_SNAPSHOT");
    });
  });

  it("rejects with ARTIFACT_MISSING when the recorded artifact vanished", async () => {
    await withHarness(async (h) => {
      insertRow(h.db, "one");
      const snap1 = await takeSnapshot(h);
      await unlink(path.join(h.nfsRoot, snap1.artifact_path));
      expect(await restoreAgentStateError(h)).toBe("ARTIFACT_MISSING");
    });
  });
});

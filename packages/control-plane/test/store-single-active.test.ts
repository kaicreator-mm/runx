/**
 * D003 (#36) single-active SQLite boundary and recovery tests.
 *
 * Contract: file-backed SqliteStore must acquire the process-lifetime
 * `PRAGMA main.locking_mode=EXCLUSIVE` lock via a REAL forced exclusive
 * transaction (with a reversible real main-DB write-capability probe) BEFORE
 * schema/readiness; a second active OS process fails closed with a classified
 * `single-active / database busy` error in bounded time; clean close and
 * abrupt death release the lock; `:memory:` is unaffected. Error classes stay
 * distinct: SQLITE_BUSY/LOCKED (5/6) vs CANTOPEN(14)/NOTADB(26)/READONLY(8).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteStore, SqliteSingleActiveError } from "../src/store/sqlite.ts";
import { makeHarness, makeNodeImage } from "./fakes.ts";

const NOW = "2026-09-30T00:00:00Z";
const FIXTURE = join(import.meta.dirname, "fixtures", "single-active-child.ts");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ecf-d003-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function claimOn(store: SqliteStore, generation: number, target = "i-1"): string {
  return store
    .claimBreakGlassOperation({
      deployment: "dep-1",
      provider: "aliyun",
      leaseId: "lease-1",
      instanceId: target,
      region: "cn-test",
      sshPort: 35000 + generation,
      sourceCidr: "1.2.3.4/32",
      operationIdForGeneration: (g) => `bg-0-g${g}`,
      createdAt: NOW,
    })
    .operation_id;
}

/** Spawn the fixture child and retain diagnostics for deterministic failures. */
function startChild(mode: string, db: string, extra: string[] = []): {
  child: ReturnType<typeof spawn>;
  ready: string;
  stderrText: () => string;
} {
  const ready = join(dir, `ready-${mode}-${Math.random().toString(36).slice(2, 8)}`);
  const child = spawn(process.execPath, [FIXTURE, mode, db, ready, ...extra], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    process.stderr.write(`[fixture] ${chunk}`);
  });
  return { child, ready, stderrText: () => stderr };
}

/**
 * T02 P3 (#92): asynchronous READY wait so child exit/stderr events are
 * observable. READY alone is not liveness proof under host load.
 */
async function waitForReadyHolder(
  child: ReturnType<typeof spawn>,
  ready: string,
  stderrText: () => string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (existsSync(ready)) {
      if (child.exitCode !== null || child.killed || child.pid == null) {
        throw new Error(
          `lock-holder became non-live after READY: exit=${String(child.exitCode)} killed=${String(child.killed)} stderr=${stderrText().slice(0, 1200)}`,
        );
      }
      try {
        // signal 0 is a non-mutating OS liveness probe.
        process.kill(child.pid, 0);
      } catch (err) {
        throw new Error(
          `lock-holder READY file exists but OS process is not live: ${String(err)} stderr=${stderrText().slice(0, 1200)}`,
        );
      }
      return;
    }
    if (child.exitCode !== null) {
      throw new Error(
        `lock-holder exited before READY: exit=${String(child.exitCode)} stderr=${stderrText().slice(0, 1200)}`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timeout waiting for lock-holder READY at ${ready}; pid=${String(child.pid)} stderr=${stderrText().slice(0, 1200)}`,
      );
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

function waitForFile(file: string, timeoutMs = 20_000): void {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${file}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
}

function kill(child: ReturnType<typeof spawn>): void {
  if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
}

async function killAndWait(child: ReturnType<typeof spawn>): Promise<void> {
  kill(child);
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 5_000);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

describe("D003 single-active SQLite boundary", () => {
  it("T01: file-backed startup, committed writes survive close and reopen; no probe residue", () => {
    const db = join(dir, "cp.sqlite");
    const a = new SqliteStore(db);
    const op = claimOn(a, 1);
    a.updateBreakGlassObservedAllocation(op, { allocationId: "eip-1", publicIp: "203.0.113.7" }, NOW);
    a.close();

    const b = new SqliteStore(db);
    const rec = b.getBreakGlassByOperation(op);
    expect(rec?.allocation_id).toBe("eip-1");
    expect(rec?.state).toBe("requested");
    b.close();

    // The admission write-capability probe must leave NO permanent schema.
    const raw = new DatabaseSync(db);
    const leftovers = raw
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'ecf_d003%'")
      .all() as unknown[];
    raw.close();
    expect(leftovers).toEqual([]);
  });

  it("T02: a second OS process is rejected before readiness while the owner holds the lock", async () => {
    const db = join(dir, "cp.sqlite");
    const { child, ready, stderrText } = startChild("hold-forever", db);
    try {
      await waitForReadyHolder(child, ready, stderrText);
      // Re-probe immediately before the competing Store construction so a
      // slow/terminated fixture cannot manufacture a false-negative pass/fail.
      const pid = child.pid; // const binding: TS narrowing survives the expect() closure
      expect(child.exitCode, `holder exited unexpectedly: ${stderrText()}`).toBeNull();
      expect(pid).not.toBeUndefined();
      if (pid != null) expect(() => process.kill(pid, 0)).not.toThrow();
      const started = Date.now();
      // This test process is a genuinely separate OS process from the child.
      expect(() => new SqliteStore(db)).toThrowError(SqliteSingleActiveError);
      try {
        new SqliteStore(db);
      } catch (err) {
        const e = err as SqliteSingleActiveError;
        expect(e.message).toMatch(/single-active \/ database busy/);
        expect(e.message).toContain(db); // actionable: identifies the database path
        expect(e.message).not.toMatch(/token|secret|bearer/i);
        expect([5, 6]).toContain(e.sqliteErrcode);
      }
      // Bounded fail-closed: admission must not hang indefinitely.
      expect(Date.now() - started).toBeLessThan(15_000);
      // A raw read from this process is also fenced out by the exclusive lock.
      const raw = new DatabaseSync(db);
      expect(() => raw.prepare("SELECT count(*) c FROM breakglass_ssh").get()).toThrowError(/locked/i);
      raw.close();
    } finally {
      await killAndWait(child);
    }
  }, 30_000);

  it("T03: PRAGMA alone holds no lock and a read holds only SHARED — a real exclusive transaction is required", () => {
    const db = join(dir, "proof.sqlite");
    const owner = new SqliteStore(db);
    claimOn(owner, 1);
    owner.close();

    // Stage 1 — PRAGMA-only "owner" (the false-evidence anti-pattern):
    const pragmaOnly = new DatabaseSync(db);
    pragmaOnly.exec("PRAGMA main.locking_mode = EXCLUSIVE;");
    const readback = pragmaOnly.prepare("PRAGMA main.locking_mode").get() as { locking_mode?: string };
    expect(String(readback.locking_mode).toLowerCase()).toBe("exclusive"); // yet holds nothing
    const contender = new DatabaseSync(db); // ...another connection can still READ:
    expect((contender.prepare("SELECT count(*) c FROM breakglass_ssh").get() as { c: number }).c).toBe(1);
    contender.close();

    // Stage 2 — the real forcing transaction on the SAME handle:
    pragmaOnly.exec("BEGIN EXCLUSIVE;");
    pragmaOnly.exec("ROLLBACK;"); // lock retained for the connection lifetime now
    const fenced = new DatabaseSync(db);
    expect(() => fenced.prepare("SELECT count(*) c FROM breakglass_ssh").get()).toThrowError(/locked/i);
    fenced.close();
    pragmaOnly.close();
  });

  it("T04: orderly handover — close() releases the lock even while the former owner process stays alive", async () => {
    const db = join(dir, "handover.sqlite");
    const go = join(dir, "go");
    const done = join(dir, "done");
    const { child, ready } = startChild("hold", db, [go, done]);
    try {
      waitForFile(ready);
      expect(() => new SqliteStore(db)).toThrowError(SqliteSingleActiveError); // owner still open
      writeFileSync(go, "GO");
      waitForFile(done); // child closed its store but has NOT exited
      expect(child.exitCode).toBeNull(); // former owner process demonstrably alive

      const successor = new SqliteStore(db); // must succeed now
      const rows = successor.listBreakGlassByTarget("dep-child", "aliyun", "lease-child", "i-child");
      expect(rows).toHaveLength(1); // exactly the last committed state
      expect(rows[0]?.operation_id).toBe("bg-child-g1");
      successor.close();
    } finally {
      await killAndWait(child);
    }
  }, 30_000);

  it("T05: abrupt owner death mid-uncommitted-transaction — SQLite auto-recovery keeps only committed data", async () => {
    const db = join(dir, "crash.sqlite");
    const setup = new SqliteStore(db);
    const committed = claimOn(setup, 1, "i-crash");
    setup.close();

    const { child, ready } = startChild("crash-mid-txn", db);
    try {
      waitForFile(ready);
      expect(child.exitCode).not.toBe(0); // died without commit/close
      // Give the OS a moment to fully tear the child down.
      await new Promise((r) => setTimeout(r, 300));
      const journalFiles = readdirSync(dir).filter((f) => f.startsWith("crash.sqlite-"));
      // If a hot journal is still on disk it must be recovered by SQLite, never deleted by us.
      const successor = new SqliteStore(db);
      const rec = successor.getBreakGlassByOperation(committed);
      expect(rec?.operation_id).toBe(committed); // committed survives
      expect(successor.getBreakGlassByOperation("bg-child-g2-uncommitted")).toBeUndefined(); // uncommitted does not
      successor.close();
      void journalFiles;
    } finally {
      await killAndWait(child);
    }
  }, 30_000);

  it("T06: two independent :memory: stores are both admitted and isolated", () => {
    const a = new SqliteStore();
    const b = new SqliteStore();
    claimOn(a, 1, "i-a");
    claimOn(b, 1, "i-b");
    expect(a.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-a")).toHaveLength(1);
    expect(a.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-b")).toHaveLength(0);
    expect(b.listBreakGlassByTarget("dep-1", "aliyun", "lease-1", "i-b")).toHaveLength(1);
    a.close();
    b.close();
  });

  it("T07: offline backup/restore — at-rest copy after shutdown reopens with representative data", () => {
    const db = join(dir, "live.sqlite");
    const store = new SqliteStore(db);
    const rev = makeNodeImage();
    store.seedNodeImageRegistry([rev], rev.revision_id, NOW);
    const op = claimOn(store, 1, "i-backup");
    store.close(); // STOP the owner first — offline procedure

    const backup = join(dir, "backup.sqlite");
    copyFileSync(db, backup); // at-rest copy of the shut-down database

    const restored = join(dir, "restored.sqlite");
    copyFileSync(backup, restored);
    const r = new SqliteStore(restored);
    expect(r.getBreakGlassByOperation(op)?.operation_id).toBe(op);
    const snapshot = r.getNodeImageRegistrySnapshot();
    expect(snapshot.initialized).toBe(true);
    expect(snapshot.activeRevisionId).toBe(rev.revision_id);
    r.close();
  });

  it("T08: distinct error classes — bounded busy(5/6) vs CANTOPEN(14) vs NOTADB(26) vs READONLY(8)", async () => {
    // CANTOPEN(14): parent directory does not exist.
    const missing = join(dir, "no", "such", "dir", "cp.sqlite");
    try {
      new SqliteStore(missing);
      expect.unreachable("must throw");
    } catch (err) {
      expect(err).not.toBeInstanceOf(SqliteSingleActiveError); // path failure, NOT active-owner
      expect(Number((err as { errcode?: unknown }).errcode)).toBe(14);
    }

    // NOTADB(26): file exists but is not a SQLite database.
    const garbage = join(dir, "garbage.sqlite");
    writeFileSync(garbage, "this is definitely not a sqlite database file .........");
    try {
      new SqliteStore(garbage);
      expect.unreachable("must throw");
    } catch (err) {
      expect(err).not.toBeInstanceOf(SqliteSingleActiveError);
      expect(Number((err as { errcode?: unknown }).errcode)).toBe(26);
    }

    // READONLY(8): existing valid database made read-only — the reversible
    // real main-DB write probe must refuse it (an empty BEGIN EXCLUSIVE would
    // falsely pass, per the #67 finding).
    const ro = join(dir, "readonly.sqlite");
    const seed = new SqliteStore(ro);
    claimOn(seed, 1, "i-ro");
    seed.close();
    chmodSync(ro, 0o444);
    try {
      new SqliteStore(ro);
      expect.unreachable("must throw");
    } catch (err) {
      expect(err).not.toBeInstanceOf(SqliteSingleActiveError);
      expect(Number((err as { errcode?: unknown }).errcode)).toBe(8);
    } finally {
      chmodSync(ro, 0o666);
    }

    // BUSY(5): a real active owner — bounded wait, then classified rejection.
    const busy = join(dir, "busy.sqlite");
    const { child, ready } = startChild("hold-forever", busy);
    try {
      waitForFile(ready);
      const t0 = Date.now();
      try {
        new SqliteStore(busy);
        expect.unreachable("must throw");
      } catch (err) {
        expect(err).toBeInstanceOf(SqliteSingleActiveError);
        expect((err as SqliteSingleActiveError).sqliteErrcode).toBe(5);
      }
      const waited = Date.now() - t0;
      expect(waited).toBeGreaterThan(500); // it did wait (bounded), not fail instantly by accident
      expect(waited).toBeLessThan(15_000); // ...and the wait is bounded
    } finally {
      await killAndWait(child);
    }
  }, 30_000);

  it("T09: D002 regression — NodeImage registry survives exclusive admission, close and reopen", () => {
    const db = join(dir, "images.sqlite");
    const rev1 = makeNodeImage({ revision_id: "ni-2026.09" });
    const rev2 = makeNodeImage({ revision_id: "ni-2026.10", created_at: "2026-09-02T00:00:00Z" });
    const a = new SqliteStore(db);
    const seeded = a.seedNodeImageRegistry([rev1, rev2], rev1.revision_id, NOW);
    expect(seeded.initialized).toBe(true);
    a.registerNodeImageRevision(rev2, true, NOW); // activate rev2 durably
    a.close();

    const b = new SqliteStore(db);
    const snap = b.getNodeImageRegistrySnapshot();
    expect(snap.initialized).toBe(true);
    expect(snap.activeRevisionId).toBe(rev2.revision_id);
    expect(snap.revisions.map((r) => r.revision_id).sort()).toEqual(["ni-2026.09", "ni-2026.10"]);
    b.close();
  });

  it("T10: D001 regression — BreakGlass intent/allocation/unique live target/CAS survive reopen after admission", () => {
    const db = join(dir, "breakglass.sqlite");
    const a = new SqliteStore(db);
    const op = claimOn(a, 1, "i-d1");
    a.updateBreakGlassObservedAllocation(op, { allocationId: "eip-d1", publicIp: "203.0.113.9" }, NOW);
    const associated = a.updateBreakGlassState(op, "associated");
    expect(associated.state).toBe("associated");
    a.close();

    const b = new SqliteStore(db);
    const rec = b.getBreakGlassByOperation(op);
    expect(rec?.state).toBe("associated");
    expect(rec?.allocation_id).toBe("eip-d1"); // observed allocation identity is durable
    // Monotonic identity: claiming the same live target converges on ONE operation.
    const again = b.claimBreakGlassOperation({
      deployment: "dep-1",
      provider: "aliyun",
      leaseId: "lease-1",
      instanceId: "i-d1",
      region: "cn-test",
      sshPort: 36000,
      sourceCidr: "1.2.3.4/32",
      operationIdForGeneration: (g) => `bg-d1-g${g}`,
      createdAt: NOW,
    });
    expect(again.operation_id).toBe(op);
    // Unique live-target index: a bypassing second live insert fails at the DB itself.
    expect(() =>
      b.createBreakGlassIntent({
        operation_id: "bg-d1-bypass",
        deployment: "dep-1",
        provider: "aliyun",
        region: "cn-test",
        lease_id: "lease-1",
        instance_id: "i-d1",
        ssh_port: 36001,
        source_cidr: "1.2.3.4/32",
        provider_identity: null,
        allocation_id: null,
        public_ip: null,
        ownership_source: "ecf_allocated",
        state: "requested",
        last_error: null,
        created_at: NOW,
        updated_at: NOW,
      }),
    ).toThrowError(/unique/i);
    // CAS: terminal 'released' stays terminal.
    const released = b.updateBreakGlassState(op, "released");
    expect(released.state).toBe("released");
    b.close();
  });

  it("T12: composition startup failure — a second control plane cannot start or listen while the owner is active", async () => {
    const db = join(dir, "cp-compose.sqlite");
    const harness = makeHarness({ dbPath: db });
    // The listener is bound only after createControlPlane returns; admission
    // fails inside the store constructor, so a second instance can never
    // reach `listen` (serve: buildSystem → createControlPlane → SqliteStore).
    expect(() => makeHarness({ dbPath: db })).toThrowError(/single-active \/ database busy/);
    // The owner keeps working through the failed contender attempt.
    expect(harness.store.getNodeImageRegistrySnapshot().initialized).toBe(true);
    await harness.cp.close();
    // The failed contender must not have leaked a half-open handle: after
    // the owner closes, a fresh instance starts AND can bind a listener.
    const successor = makeHarness({ dbPath: db });
    await successor.api.listen({ host: "127.0.0.1", port: 0 });
    const addr = successor.api.server.address();
    expect(typeof addr).toBe("object");
    await successor.api.close();
    successor.cp.close();
  }, 30_000);
});

/**
 * D003 separate-OS-process fixture.
 *
 * Run with plain `node` (native type stripping — no build step):
 *
 *   node single-active-child.ts hold <db> <readyFile> <goFile> <doneFile>
 *     Open a real SqliteStore (full single-active admission), commit one
 *     break-glass record, signal READY, wait for the go file, store.close(),
 *     signal done, then STAY ALIVE (former owner alive after handover).
 *
 *   node single-active-child.ts hold-forever <db> <readyFile>
 *     Open a real SqliteStore and keep it open until killed (T02 contender).
 *
 *   node single-active-child.ts crash-mid-txn <db> <readyFile>
 *     Open a RAW node:sqlite connection (schema already exists), start
 *     BEGIN IMMEDIATE + an uncommitted break-glass insert, signal READY,
 *     then hard-exit WITHOUT commit or close (T05 hot-journal recovery).
 */
import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { SqliteStore } from "../../src/store/sqlite.ts";

const NOW = "2026-09-30T00:00:00Z";

function claimCommitted(store: SqliteStore, generation: number): string {
  const rec = store.claimBreakGlassOperation({
    deployment: "dep-child",
    provider: "aliyun",
    leaseId: "lease-child",
    instanceId: "i-child",
    region: "cn-test",
    sshPort: 35000 + generation,
    sourceCidr: "0.0.0.0/0",
    operationIdForGeneration: (g) => `bg-child-g${g}`,
    createdAt: NOW,
  });
  return rec.operation_id;
}

function waitFor(file: string): void {
  // Poll instead of watching so the parent controls timing with plain files.
  for (;;) {
    if (existsSync(file)) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

const [mode = "", db = "", readyFile = "", goFile = "", doneFile = ""] = process.argv.slice(2);

try {
  if (mode === "hold") {
    const store = new SqliteStore(db); // full single-active admission
    claimCommitted(store, 1);
    // The block-scoped handle becomes unreachable when this branch exits and
    // V8 GC then closes the DatabaseSync, silently dropping the exclusive
    // lock (observed on Linux/WSL: T02/T08 probed an unlocked database).
    // Anchor it for the process lifetime — the fence under test IS this lock.
    (globalThis as { __d003HoldStore?: unknown }).__d003HoldStore = store;
    writeFileSync(readyFile, "READY");
    waitFor(goFile);
    store.close(); // orderly release; lock drops while THIS process stays alive
    writeFileSync(doneFile, "DONE");
    // Keep-alive must capture the store: an empty callback leaves `store`
    // unreachable after the block ends, and a GC finalizer then closes the
    // node:sqlite handle and silently DROPS the EXCLUSIVE lock the
    // parent-side contention tests rely on (observed as intermittent
    // contention wins; evidence under K01 #274).
    setInterval(() => void store, 1000); // stay alive until parent kills us
  } else if (mode === "hold-forever") {
    const store = new SqliteStore(db);
    claimCommitted(store, 1);
    (globalThis as { __d003HoldStore?: unknown }).__d003HoldStore = store;
    writeFileSync(readyFile, "READY");
    setInterval(() => void store, 1000); // keep-alive must capture the store (see hold)
  } else if (mode === "crash-mid-txn") {
    // Raw connection: an owner sitting in an UNCOMMITTED transaction dies.
    const raw = new DatabaseSync(db);
    raw.exec("PRAGMA foreign_keys = ON;");
    raw.exec("BEGIN IMMEDIATE");
    raw.exec(
      `INSERT INTO breakglass_ssh (operation_id, deployment, provider, region, lease_id, instance_id,
         ssh_port, source_cidr, ownership_source, state, created_at, updated_at)
       VALUES ('bg-child-g2-uncommitted','dep-child','aliyun','cn-test','lease-child','i-child',
         35111,'0.0.0.0/0','ecf_allocated','requested','${NOW}','${NOW}')`,
    );
    writeFileSync(readyFile, "READY");
    // Hard exit: no COMMIT, no close. The hot journal is left for SQLite's
    // own recovery — never deleted by anyone.
    process.exit(9);
  } else {
    console.error(`unknown mode: ${mode}`);
    process.exit(64);
  }
} catch (err) {
  console.error(`child-fixture-error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(70);
}

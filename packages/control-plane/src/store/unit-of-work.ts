/**
 * StoreUnitOfWork (T10, AD-3) — the ONE database handle and the ONE
 * transaction authority for the control-plane store.
 *
 * Exactly one `node:sqlite DatabaseSync` handle exists per store lifetime:
 * construction opens it, acquires the file-backed single-active exclusive
 * lock BEFORE any schema/readiness work (D003), applies the migration
 * registry gate + SCHEMA_SQL, and closes the SAME handle on any startup
 * failure. `close()` releases it. Every statement helper (`run`/`get`/
 * `all`/`exec`) and every transaction (`immediate` = BEGIN IMMEDIATE …
 * COMMIT/ROLLBACK) routes through this module — repository modules never
 * import `node:sqlite` and never issue BEGIN/COMMIT/ROLLBACK themselves.
 * Cross-aggregate atomic operations therefore stay on one connection and
 * one transaction owner, exactly as the pre-split SqliteStore did.
 */
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";
import { IncompatibleStoreSchemaError, SqliteSingleActiveError } from "./errors.ts";
import { SCHEMA_SQL } from "./schema.ts";
import { STORE_MIGRATIONS, STORE_SCHEMA_VERSION_HEAD, assertStoreMigrationRegistry } from "./migrations.ts";

// Row decoding helpers
// ---------------------------------------------------------------------------

export type Row = Record<string, unknown>;
export type Bind = string | number | null;

export function b(v: boolean | undefined | null): Bind {
  return v == null ? 0 : v ? 1 : 0;
}

// Single-active admission (D003)
// ---------------------------------------------------------------------------


/** Bounded startup wait for the exclusive lock before failing closed (ms). */
const SINGLE_ACTIVE_BUSY_TIMEOUT_MS = 2_000;

/**
 * File-backed single-active admission (v0.3 topology: one active Control Plane
 * per local database — explicitly NOT HA/multi-active).
 *
 * Evidence from the #67 disposable host probe (non-binding, verified by tests):
 * `PRAGMA main.locking_mode=EXCLUSIVE` alone acquires no lock and a plain read
 * only holds SHARED, so admission must FORCE a real exclusive transaction on
 * this same long-lived handle. An empty `BEGIN EXCLUSIVE; COMMIT` can falsely
 * succeed on a read-only database, so the forcing transaction also proves real
 * main-DB write capability with a uniquely named probe table that is rolled
 * back — no permanent schema pollution. In EXCLUSIVE locking mode the acquired
 * lock is retained for the connection lifetime (released by `close()`), so
 * admission here covers the whole store lifetime, before `SCHEMA_SQL`.
 */
function acquireSingleActiveLock(db: DatabaseSync, path: string): void {
  db.exec(`PRAGMA busy_timeout = ${SINGLE_ACTIVE_BUSY_TIMEOUT_MS};`);
  db.exec("PRAGMA main.locking_mode = EXCLUSIVE;");
  // Self-check must be schema-qualified: an unqualified readback misreports
  // `normal` after a qualified set.
  const mode = db.prepare("PRAGMA main.locking_mode").get() as { locking_mode?: unknown };
  if (String(mode?.locking_mode).toLowerCase() !== "exclusive")
    throw new Error(`single-active admission failed: could not select exclusive locking mode for ${path}`);
  const probe = `ecf_d003_single_active_probe_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  try {
    db.exec("BEGIN EXCLUSIVE;");
    try {
      // Real main-schema write (NOT temp): proves this database is writable,
      // catching read-only files an empty forcing transaction would miss.
      db.exec(`CREATE TABLE main."${probe}" (probe INTEGER);`);
    } finally {
      // Reversible: DDL is transactional in SQLite, so rollback leaves no
      // permanent D003 table or migration. The exclusive lock acquired by the
      // transaction is retained for the connection lifetime in EXCLUSIVE mode.
      db.exec("ROLLBACK;");
    }
  } catch (err) {
    const errcode = Number((err as { errcode?: unknown }).errcode ?? -1);
    if (errcode === 5 || errcode === 6)
      throw new SqliteSingleActiveError(
        path,
        errcode,
        `single-active / database busy (SQLite errcode ${errcode}): ${path} is already owned by another active control plane process; refusing to start a second instance. Stop the other instance or use a different database path.`,
      );
    throw err;
  }
}

// -- Store schema compatibility (single PRAGMA user_version authority) --------
// WIR001 (Q1 Option A): the compatibility gate is driven by the ordered
// registry in store/migrations.ts. One gate in the existing startup path:
// refuse databases persisted by a NEWER binary, migrate supported
// older/unversioned databases additively inside one transaction, and never
// lower user_version or drop unknown state. The post-helper
// `this.db.exec(SCHEMA_SQL)` stays idempotent.

function prepareCompatibleSchema(db: DatabaseSync): void {
  // Exactly-once / monotonic registry self-check runs at startup
  // (WIR001-DC-MN-MIG-1): a corrupt registry is a typed startup error,
  // never a silent reorder.
  assertStoreMigrationRegistry();
  const row = db.prepare("PRAGMA user_version").get() as Record<string, unknown> | undefined;
  const persisted = Number(row?.["user_version"] ?? 0);
  if (!Number.isInteger(persisted) || persisted < 0) throw new IncompatibleStoreSchemaError(persisted, STORE_SCHEMA_VERSION_HEAD);
  if (persisted > STORE_SCHEMA_VERSION_HEAD) throw new IncompatibleStoreSchemaError(persisted, STORE_SCHEMA_VERSION_HEAD);
  if (persisted === STORE_SCHEMA_VERSION_HEAD) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const migration of STORE_MIGRATIONS) {
      if (migration.version <= persisted) continue;
      migration.up(db);
    }
    db.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION_HEAD}`);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original */ }
    throw error;
  }
}

/**
 * The single handle + Unit-of-Work authority (T10 AD-3). See file doc above;
 * repository modules receive an instance and share it — none opens a second
 * connection and none starts its own transaction statements.
 */
export class StoreUnitOfWork {
  private readonly db: DatabaseSync;
  constructor(path: string = ":memory:") {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec("PRAGMA foreign_keys = ON;");
      // v0.3 single-active boundary: file-backed stores must acquire the
      // process-lifetime exclusive lock before any schema/readiness work.
      // `:memory:` has no cross-process meaning and is not affected.
      if (path !== ":memory:") acquireSingleActiveLock(this.db, path);
      prepareCompatibleSchema(this.db);
      this.db.exec(SCHEMA_SQL);
    } catch (err) {
      // Fail closed without leaking the DB handle (D002 makes construction-time
      // schema/state reads part of startup; a leaked handle would also keep the
      // exclusive file lock held on Windows).
      this.db.close();
      throw err;
    }
  }
  close(): void {
    this.db.close();
  }
  /** BEGIN — deferred transaction start (sole authority). */
  begin(): void {
    this.db.exec("BEGIN");
  }
  /** BEGIN IMMEDIATE — write-lock-up-front transaction start (sole authority). */
  beginImmediate(): void {
    this.db.exec("BEGIN IMMEDIATE");
  }
  /** COMMIT (sole authority). */
  commit(): void {
    this.db.exec("COMMIT");
  }
  /** Raw exec — ONLY for the BEGIN/COMMIT/ROLLBACK authority above. */
  exec(sql: string): void {
    this.db.exec(sql);
  }
  /** Prepared statements are created through (and only through) the UoW. */
  prepare(sql: string): StatementSync {
    return this.db.prepare(sql);
  }
  run(sql: string, ...params: Bind[]): number {
    return Number(this.db.prepare(sql).run(...params).changes);
  }
  get(sql: string, ...params: Bind[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  all(sql: string, ...params: Bind[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  immediate<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.rollbackQuietly();
      throw error;
    }
  }
  rollbackQuietly(): void {
    try {
      this.db.exec("ROLLBACK");
    } catch {
      /* already ended */
      // Transaction already ended (e.g. the error aborted it); nothing to undo.
    }
  }
}

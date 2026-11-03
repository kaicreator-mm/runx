/**
 * WIR001 migration-registry tests (K2: F1, F2, F5, DC-MN-MIG-1/2; #128).
 *
 * F1 provenance = adjudicated Q2-A: the v0.3 fixture is CONSTRUCTED from the
 * frozen v0.3 schema blob 069489bb1ca1c0b8dc3cbc588449e08f8b4dbf56 (tag
 * v0.3.0 = 52428a2, verified at bind). Its exact content is packaged in
 * fixtures/v03-schema.ts so shallow/offline clones never need a lazy git fetch.
 * The v0.3 code writes no PRAGMA user_version, so any real v0.3 DB has
 * user_version=0 (the exact "unversioned" input the driver migrates).
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { IncompatibleStoreSchemaError, SqliteStore, ENV002_SCHEMA_VERSION } from "../src/store/sqlite.ts";
import { STORE_MIGRATIONS, STORE_SCHEMA_VERSION_HEAD, assertStoreMigrationRegistry } from "../src/store/migrations.ts";
import type { StoreMigration } from "../src/store/migrations.ts";
import { SCHEMA_SQL as V03_FIXTURE_SQL } from "./fixtures/v03-schema.ts";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "wir001-mig-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The frozen v0.3 schema SQL, packaged from the Q2-A blob for hermetic tests. */
function v03SchemaSql(): string {
  return V03_FIXTURE_SQL;
}

/** Construct a v0.3-shaped DB (15 tables, user_version=0, seeded v0.3 rows). */
function constructV03Db(file: string): void {
  const sql = v03SchemaSql();
  expect((sql.match(/CREATE TABLE IF NOT EXISTS/g) ?? []).length).toBe(15);
  const db = new DatabaseSync(file);
  try {
    db.exec(sql);
    db.exec(sql); // v0.3 startup ran SCHEMA_SQL idempotently on every open
    // v0.3-shaped rows across the families the pack names (jobs/leases/
    // agents/pool_nodes), in the exact v0.3 column shapes (pool_nodes is a
    // payload-json table at v0.3).
    db.prepare(
      `INSERT INTO jobs (id, tenant, idempotency_key, state, attempt, lease_id, placement_id, cancel_requested, spec_json, result_json, created_at, updated_at, queued_at, started_at, finished_at, last_error, not_before)
       VALUES ('job-v03-1', 'tenant-a', 'idem-1', 'Completed', 1, NULL, NULL, 0, ?, '{"exitCode":0}', '2026-01-01T00:00:00Z', '2026-01-01T00:01:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:05Z', '2026-01-01T00:01:00Z', NULL, NULL)`,
    ).run(JSON.stringify({ job: { name: "v03-job" }, runtime: { image: "busybox", digest: "sha256:" + "a".repeat(64) }, compute: { cpu: 1, memory_gib: 1 }, network: { egress: [] } }));
    db.prepare(
      `INSERT INTO agents (agent_id, lease_id, epoch, token_hash, last_seen, state, idle_since)
       VALUES ('agent-v03-1', NULL, 1, NULL, '2026-01-01T00:00:00Z', 'idle', NULL)`,
    ).run();
    db.prepare(`INSERT INTO pool_nodes (node_id, payload_json, updated_at) VALUES ('node-v03-1', ?, '2026-01-01T00:00:00Z')`).run(
      JSON.stringify({
        node_id: "node-v03-1",
        name: "v03-node",
        cpu_total: 8,
        memory_gib_total: 16,
        disk_gib_total: 100,
        region: "fake-east",
        status: "online",
        capabilities: [],
      }),
    );
    const version = db.prepare("PRAGMA user_version").get() as Record<string, unknown>;
    expect(Number(version["user_version"])).toBe(0); // v0.3 never writes user_version
  } finally {
    db.close();
  }
}

describe("WIR001 migration registry (K2)", () => {
  it("WIR001-DC-MN-MIG-1: the registry itself is exactly-once, monotonic, non-empty (startup self-check)", () => {
    expect(() => assertStoreMigrationRegistry()).not.toThrow();
    const versions = STORE_MIGRATIONS.map((m) => m.version);
    expect(new Set(versions).size).toBe(versions.length);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    expect(STORE_SCHEMA_VERSION_HEAD).toBe(Math.max(...versions));
    // Compat alias: the ENV002-era constant is the registry head.
    expect(ENV002_SCHEMA_VERSION).toBe(STORE_SCHEMA_VERSION_HEAD);

    const dup: StoreMigration[] = [
      { version: 1, owner: "a", description: "", up: () => undefined },
      { version: 1, owner: "b", description: "", up: () => undefined },
    ];
    expect(() => assertStoreMigrationRegistry(dup)).toThrowError(EcfError);
    const nonMonotonic: StoreMigration[] = [
      { version: 2, owner: "a", description: "", up: () => undefined },
      { version: 1, owner: "b", description: "", up: () => undefined },
    ];
    expect(() => assertStoreMigrationRegistry(nonMonotonic)).toThrowError(EcfError);
    expect(() => assertStoreMigrationRegistry([])).toThrowError(EcfError);
    const noUp: StoreMigration[] = [{ version: 1, owner: "a", description: "", up: undefined as never }];
    expect(() => assertStoreMigrationRegistry(noUp)).toThrowError(EcfError);
  });

  it("WIR001-F1: startup on a constructed v0.3 DB migrates additively in one transaction and preserves every v0.3 row", () => {
    const dir = tempDir();
    const file = path.join(dir, "v03.sqlite");
    constructV03Db(file);

    const store = new SqliteStore(file);
    // v0.3 rows stay readable through the CURRENT legacy paths (the job
    // record keeps its durable identity/state; tenant visibility is served by
    // the tenant-filtered list path).
    const job = store.getJob("job-v03-1");
    expect(job?.job_id).toBe("job-v03-1");
    expect(job?.state).toBe("Completed");
    expect((job?.spec as { job?: { name?: string } }).job?.name).toBe("v03-job");
    expect(store.listJobs({ tenant: "tenant-a" }).map((j) => j.job_id)).toContain("job-v03-1");
    expect(store.getAgent("agent-v03-1")?.state).toBe("idle");
    expect(store.getPoolNode("node-v03-1")?.region).toBe("fake-east");
    store.close();

    // Raw inspection only after the store released the single-active lock.
    const db = new DatabaseSync(file);
    try {
      const head = Number((db.prepare("PRAGMA user_version").get() as Record<string, unknown>)["user_version"]);
      expect(head).toBe(STORE_SCHEMA_VERSION_HEAD);
      // The additive v0.4 owner tables exist after migration.
      for (const table of ["runtime_revisions", "environments", "environment_operations", "checkpoints", "allocations", "environment_runtime_owners"]) {
        const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) as Record<string, unknown> | undefined;
        expect(row, `table ${table} after migration`).toBeDefined();
      }
      const v03Tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get() as Record<string, unknown>;
      expect(Number(v03Tables["n"])).toBeGreaterThanOrEqual(15 + 10);
    } finally {
      db.close();
    }

    // Reopen at head is a no-op (WIR001-FAIL-9 restart convergence): no
    // migration re-execution, no state change, rows still readable.
    const reopened = new SqliteStore(file);
    expect(reopened.getJob("job-v03-1")?.state).toBe("Completed");
    reopened.close();
  });

  it("WIR001-F2 + WIR001-DC-MN-MIG-2: an older binary refuses a newer-schema DB and leaves the file unmodified", () => {
    const dir = tempDir();
    const file = path.join(dir, "newer.sqlite");
    const store = new SqliteStore(file); // migrate to head
    store.close();

    // Simulate a DB persisted by a NEWER binary (registry head + 1).
    const db = new DatabaseSync(file);
    db.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION_HEAD + 1}`);
    db.close();
    const bytesBefore = readFileSync(file);

    expect(() => new SqliteStore(file)).toThrowError(IncompatibleStoreSchemaError);
    expect(readFileSync(file).equals(bytesBefore)).toBe(true); // file unmodified

    // An incompatible non-integer version also refuses (same typed error).
    const file2 = path.join(dir, "negative.sqlite");
    const raw = new DatabaseSync(file2);
    raw.exec("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY)");
    raw.close();
    const db2 = new DatabaseSync(file2);
    // user_version cannot be negative in SQLite; exercise the > head refusal
    // once more for the exact persisted-vs-supported message.
    db2.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION_HEAD + 5}`);
    db2.close();
    try {
      new SqliteStore(file2);
      throw new Error("expected IncompatibleStoreSchemaError");
    } catch (error) {
      expect(error).toBeInstanceOf(IncompatibleStoreSchemaError);
      const typed = error as IncompatibleStoreSchemaError;
      expect(typed.persistedVersion).toBe(STORE_SCHEMA_VERSION_HEAD + 5);
      expect(typed.supportedVersion).toBe(STORE_SCHEMA_VERSION_HEAD);
      expect(typed.message).toContain(`schema ${STORE_SCHEMA_VERSION_HEAD + 5} is newer than supported ${STORE_SCHEMA_VERSION_HEAD}`);
    }
  });

  it("WIR001-F5: a migration whose up() throws mid-transaction rolls back — user_version and prior state intact", () => {
    const dir = tempDir();
    const file = path.join(dir, "interrupted.sqlite");
    constructV03Db(file);

    // Make the additive apply FAIL mid-transaction: a pre-existing VIEW with
    // the name of a table the migration creates makes CREATE TABLE IF NOT
    // EXISTS fail inside the single BEGIN IMMEDIATE transaction.
    const saboteur = new DatabaseSync(file);
    saboteur.exec("CREATE VIEW environments AS SELECT 1 AS x");
    saboteur.close();

    const before = new DatabaseSync(file);
    const jobsBefore = before.prepare("SELECT count(*) AS n FROM jobs").get() as Record<string, unknown>;
    const versionBefore = Number((before.prepare("PRAGMA user_version").get() as Record<string, unknown>)["user_version"]);
    before.close();

    expect(() => new SqliteStore(file)).toThrow();

    const after = new DatabaseSync(file);
    try {
      const versionAfter = Number((after.prepare("PRAGMA user_version").get() as Record<string, unknown>)["user_version"]);
      expect(versionAfter).toBe(versionBefore); // still 0 — never partially applied
      const jobsAfter = after.prepare("SELECT count(*) AS n FROM jobs").get() as Record<string, unknown>;
      expect(Number(jobsAfter["n"])).toBe(Number(jobsBefore["n"])); // original state intact
      // Earlier statements of the same transaction rolled back too.
      const revisions = after.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_revisions'").get();
      expect(revisions).toBeUndefined();
    } finally {
      after.close();
    }
  });
});


describe("C02-A schema v7 durable Cell lease-plan migration", () => {
  it("adds snapshot columns to an existing v6 store without rewriting legacy rows", () => {
    const file = path.join(tempDir(), "c02-a-v6.sqlite");
    const seeded = new SqliteStore(file);
    seeded.close();

    const oldDb = new DatabaseSync(file);
    oldDb.exec(`INSERT INTO leases (
      lease_id, tenant, epoch, provider, account, resource_class, resource_id, region, zone,
      isolation, enforcement, billing, state, expires_at, idle_until, interruptible,
      idempotency_key, ttl_seconds, node_image_json, offer_json, created_at, updated_at,
      last_error, deployment, purpose
    ) VALUES (
      'legacy-v6-lease', 'default', 1, 'aliyun', 'acc-test', 'elastic', NULL, 'cn-home', 'cn-home-a',
      'vm', 'both', 'spot', 'Released', '2026-11-05T00:00:00Z', NULL, 1,
      'legacy-v6-key', 3600, NULL, NULL, '2026-11-04T00:00:00Z', '2026-11-04T00:00:00Z',
      NULL, 'runx-migration-test', 'job'
    )`);
    const columns = [
      "cell_id",
      "cell_config_revision",
      "worker_launch_plan_revision",
      "worker_launch_plan_digest",
      "worker_launch_plan_json",
    ];
    for (const table of ["leases", "lease_terminal_archive"]) {
      for (const column of columns) {
        oldDb.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      }
    }
    oldDb.exec("PRAGMA user_version = 6");
    oldDb.close();

    const migrated = new SqliteStore(file);
    try {
      const legacy = migrated.getLease("legacy-v6-lease");
      expect(legacy?.cell_id).toBeNull();
      expect(legacy?.worker_launch_plan).toBeNull();
    } finally {
      migrated.close();
    }

    const check = new DatabaseSync(file);
    try {
      expect(STORE_SCHEMA_VERSION_HEAD).toBe(7);
      const names = (table: string) =>
        (check.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);
      for (const table of ["leases", "lease_terminal_archive"]) {
        for (const column of columns) expect(names(table)).toContain(column);
      }
      const version = check.prepare("PRAGMA user_version").get() as { user_version: number };
      expect(version.user_version).toBe(7);
    } finally {
      check.close();
    }
  });
});

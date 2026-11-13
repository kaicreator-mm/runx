/**
 * WIR001 — ordered store-migration registry (Q1 Option A, #128).
 *
 * One ordered registry of owner-supplied migrations. Every entry is
 * ADDITIVE only (`CREATE TABLE|INDEX IF NOT EXISTS` / additive columns):
 * no entry ever drops, rewrites or reinterprets existing state, and no
 * down-migration exists or may be added (L2 §11 line 263). Each
 * owner-supplied migration is registered EXACTLY ONCE in owner order
 * (WIR001-K2); the exactly-once/monotonic self-check runs at startup
 * (WIR001-DC-MN-MIG-1).
 *
 * The driver lives in sqlite.ts (`prepareCompatibleSchema`, unchanged
 * semantics): refuse `user_version` newer than the registry head
 * (`IncompatibleStoreSchemaError` — an older binary refuses a newer
 * schema, WIR001-F2), apply pending entries additively inside ONE
 * `BEGIN IMMEDIATE` transaction, never lower `user_version`, never drop
 * unknown state. `SCHEMA_SQL` (store/schema.ts) stays the idempotent
 * post-helper the constructor still runs after the gate.
 *
 * Owner attribution (entry 1, the v0.3→v0.4 additive delta): the S1 wave
 * tables in schema.ts carry per-owner families — RT003 (runtime_build_sources,
 * runtime_build_operations, runtime_revisions, runtime_consumer_references),
 * ENV001/ALLOC001 (allocations), ENV002 (environments, environment_operations,
 * environment_executions), CHK001/CHK002/RES002 (environment_runtime_owners,
 * checkpoints), SEC1 (enforcement_bindings, breakglass_ssh), D002
 * (node_image_revisions, node_image_registry_state) — plus the v0.3 baseline
 * tables (15 `CREATE TABLE IF NOT EXISTS` at tag v0.3.0, blob
 * 069489bb1ca1c0b8dc3cbc588449e08f8b4dbf56) which `IF NOT EXISTS` leaves
 * untouched. RES001/RES002/API002 contributed zero DDL (schema.ts diff
 * 0fd7230a..35cbb997 empty; RES001 Q2 zero-DDL adjudication), so they own no
 * entry. S1 merge order RT003 → ALLOC001 → ENV002 → CHK002 is recorded here;
 * future owners append strictly-increasing entries.
 */
import type { DatabaseSync } from "node:sqlite";
import { EcfError } from "@ecf/contracts";
import { SCHEMA_SQL, V063_LEASE_TERMINAL_ARCHIVE_SQL, V063_RESOURCE_OPERATIONS_SQL, V06_PRODUCT_RECORDS_SQL, V06_SSH_ACCESS_GRANTS_SQL } from "./schema.ts";

/** One owner-supplied additive migration. */
export interface StoreMigration {
  /** Strictly increasing schema version (PRAGMA user_version after `up`). */
  readonly version: number;
  /** Owner attribution (task/owner that supplied the migration). */
  readonly owner: string;
  /** Human-readable additive-delta description. */
  readonly description: string;
  /** Executes ADDITIVE DDL only; runs inside the driver's transaction. */
  readonly up: (db: DatabaseSync) => void;
}

function ensureAdditiveTextColumn(
  db: DatabaseSync,
  table: "leases" | "lease_terminal_archive",
  column: "cell_id" | "cell_config_revision" | "worker_launch_plan_revision" | "worker_launch_plan_digest" | "worker_launch_plan_json",
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
  }
}

/**
 * The registry (WIR001-K2: registered exactly once, owner order, static).
 * Entry 1 is the v0.3→v0.4 head: the idempotent additive monolith — the exact
 * DDL the previous single hard-coded gate applied to unversioned (v0.3)
 * databases, semantics preserved byte-for-byte (one transaction, then
 * `PRAGMA user_version = 1`).
 */
export const STORE_MIGRATIONS: readonly StoreMigration[] = [
  {
    version: 1,
    owner: "v0.4-s1-wave (RT003→ALLOC001→ENV002→CHK002; baseline v0.3)",
    description:
      "v0.3→v0.4 additive delta: runtime revision/build tables, allocations, " +
      "environments/operations/executions, runtime owners, checkpoints, " +
      "enforcement bindings, break-glass SSH, node-image registry tables " +
      "(idempotent CREATE TABLE IF NOT EXISTS monolith)",
    up: (db: DatabaseSync): void => {
      db.exec(SCHEMA_SQL);
    },
  },
  {
    // Lifecycle-Convergence #8 (#230): durable placement-rejection records.
    version: 2,
    owner: "v0.4-life (#230, ALLOC001/ENV002 evidence)",
    description:
      "additive environment_placement_rejections table: one durable row per " +
      "rejected/pending Environment placement attempt (the INT001 R3 CREATE " +
      "stranding was undiagnosable — ALLOC001 rejection evidence lived only " +
      "in the acquire response)",
    up: (db: DatabaseSync): void => {
      db.exec(`
CREATE TABLE IF NOT EXISTS environment_placement_rejections (
  record_id       TEXT PRIMARY KEY,
  env_id          TEXT NOT NULL,
  op_id           TEXT,
  allocation_id   TEXT,
  status          TEXT NOT NULL,
  reason          TEXT NOT NULL,
  rejections_json TEXT NOT NULL DEFAULT '[]',
  created_at      TEXT NOT NULL,
  CHECK (status IN ('rejected','pending'))
);
CREATE INDEX IF NOT EXISTS idx_placement_rejections_env
  ON environment_placement_rejections(env_id, created_at);
      `);
    },
  },
  {
    version: 3,
    owner: "runx v0.6 K01 (#346), Product projection persistence",
    description: "Additive bounded records for Workspace/Network/Image/App/Service/Exposure/effect receipts without replacing existing Runtime, Environment or Lease authority",
    up: (db: DatabaseSync): void => { db.exec(V06_PRODUCT_RECORDS_SQL); },
  },
  {
    version: 4,
    owner: "runx v0.6 Gateway SSH S1 (#501), durable access grants",
    description: "Additive CP SSH access grant CAS and unique active Gateway public key; private keys never persisted",
    up: (db: DatabaseSync): void => { db.exec(V06_SSH_ACCESS_GRANTS_SQL); },
  },
  {
    version: 5,
    owner: "runx v0.6.3 B02 (#647, #636), terminal lease archive + GC index",
    description:
      "Additive lease_terminal_archive table (full lease-row audit copy with agent_name and archived_at) " +
      "plus hot-table GC cursor indexes; runtime GC moves only contracts-terminal rows and never touches " +
      "live/idempotency/acquiring rows or the agent mapping of live leases",
    up: (db: DatabaseSync): void => { db.exec(V063_LEASE_TERMINAL_ARCHIVE_SQL); },
  },
  {
    version: 6,
    owner: "runx v0.6.3 M03 (#657), resource-operation journal",
    description:
      "Additive resource_operations journal table (tenant+request_key claim with immutable canonical " +
      "input fingerprint, bounded kinds image_build/agent_task, typed PENDING/RUNNING/OUTCOME_UNKNOWN/" +
      "SUCCEEDED/FAILED statuses); image READY publication is atomic with the journal terminal transition " +
      "on the single StoreUnitOfWork; the journal never controls Cloud acquisition and RT003 " +
      "runtime_build_operations stays unchanged",
    up: (db: DatabaseSync): void => { db.exec(V063_RESOURCE_OPERATIONS_SQL); },
  },
  {
    version: 7,
    owner: "runx v0.6.3 C02-A (#779), durable Cell launch-plan snapshots",
    description:
      "Additive nullable Cell marker/config revision/plan revision/integrity digest/snapshot columns on hot and terminal-archive lease rows; legacy rows remain explicit no-Cell records",
    up: (db: DatabaseSync): void => {
      const columns = [
        "cell_id",
        "cell_config_revision",
        "worker_launch_plan_revision",
        "worker_launch_plan_digest",
        "worker_launch_plan_json",
      ] as const;
      for (const table of ["leases", "lease_terminal_archive"] as const) {
        for (const column of columns) ensureAdditiveTextColumn(db, table, column);
      }
    },
  },
];

/** Registry head (the maximum supported schema version). */
export const STORE_SCHEMA_VERSION_HEAD: number = STORE_MIGRATIONS[STORE_MIGRATIONS.length - 1]!.version;

/**
 * Exactly-once / monotonic self-check (WIR001-DC-MN-MIG-1): duplicate version
 * or non-monotonic order is a startup `EcfError("internal")`, never a silent
 * reorder. Exported for direct-construction adversarial tests.
 */
export function assertStoreMigrationRegistry(migrations: readonly StoreMigration[] = STORE_MIGRATIONS): void {
  if (migrations.length === 0) {
    throw new EcfError("internal", "store migration registry is empty");
  }
  const seen = new Set<number>();
  let previous = 0;
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new EcfError("internal", `store migration version ${String(migration.version)} is not a positive integer`);
    }
    if (seen.has(migration.version)) {
      throw new EcfError("internal", `store migration version ${migration.version} is registered more than once`);
    }
    if (migration.version <= previous) {
      throw new EcfError("internal", `store migration version ${migration.version} is out of order after ${previous}`);
    }
    if (typeof migration.up !== "function") {
      throw new EcfError("internal", `store migration version ${migration.version} has no up() function`);
    }
    seen.add(migration.version);
    previous = migration.version;
  }
}

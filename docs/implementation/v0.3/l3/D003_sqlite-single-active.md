# L3 Implementation Evidence — D003 Single-active SQLite boundary and recovery

Status: **PRE-FREEZE / REFERENCE PACK READY**  
Task Pack: `docs/implementation/v0.3/task-packs/D003_sqlite-single-active.md`  
Product authority: `docs/PRD-v0.3-SCOPE-AUTHORITY.md` (`HA/multi-active = NO for v0.3`)  
Architecture: ADR-005  
Prepared: 2026-09-29

## 1. Task intent

Enforce the already-frozen v0.3 topology:

```text
one active Control Plane
+ one local SQLite database
+ deterministic restart/recovery
!= HA / multi-writer
```

Current `SqliteStore` opens `node:sqlite DatabaseSync`, enables foreign keys and creates the schema, but it does not establish a lifetime single-active lock. A second control-plane process can therefore open the same file and rely only on SQLite's ordinary transaction-level writer serialization, which is weaker than the v0.3 operational contract.

## 2. Selected references

### 2.1 Project-local source of truth

- `packages/control-plane/src/store/sqlite.ts`
  - long-lived `DatabaseSync` connection;
  - `PRAGMA foreign_keys = ON`;
  - no explicit process-lifetime exclusive locking policy today.
- `packages/control-plane/test/store.test.ts`
  - strong data roundtrip/idempotency/atomic-allocation/assignment semantics;
  - currently uses `:memory:` and does not prove competing-process admission or file reopen/recovery.
- `packages/cli/src/compose.ts`
  - `dbPath` is part of Control Plane config;
  - CLI ensures the SQLite parent directory exists and owns lifecycle via `cp.close()`.

### 2.2 Official SQLite reference

Reference: SQLite official locking/WAL/PRAGMA documentation, accessed 2026-09-29.  
License: SQLite is Public Domain.

Relevant authoritative behavior:

- SQLite normally permits multiple processes/connections to open one DB and serializes writes; only one writer may modify at a time.
- WAL improves reader/writer concurrency but still allows only one writer and requires processes using the WAL shared-memory model to be on the same host.
- `PRAGMA locking_mode=EXCLUSIVE` is explicitly intended for applications that want to prevent other processes from accessing a database file.
- In EXCLUSIVE mode, once the connection obtains its file locks, it retains them until the connection closes (or the mode is deliberately changed and the DB accessed again).

Reuse decision: **ADOPT SQLite's own exclusive-locking primitive for the v0.3 single-active admission boundary** rather than introduce an independent distributed lock service.

WAL is **not** selected as an HA mechanism.

## 3. Selected v0.3 implementation contract

For a file-backed Control Plane database:

```text
open DatabaseSync
-> set PRAGMA main.locking_mode=EXCLUSIVE
-> force acquisition of the exclusive database lock before service readiness
-> initialize/verify schema
-> hold the same long-lived connection for Control Plane lifetime
-> close connection during orderly shutdown
```

A deterministic way to force acquisition is an explicit short `BEGIN EXCLUSIVE; COMMIT;` (or an equivalent operation proven by tests) after selecting EXCLUSIVE locking mode and before the server announces readiness.

If another process already owns the database lock:

```text
startup fails closed
-> actionable "another active control plane / database locked" error
-> no API listener marked ready
-> no fallback to a second writable instance
```

For `:memory:` stores, process-level single-active admission is not meaningful and should not add filesystem lock behavior.

The exact busy-timeout/error-wrapping code is an implementation detail; it must not turn an admission conflict into an indefinite wait.

## 4. Tests to emulate / add

Preserve all existing `store.test.ts` behavior and add file-backed/separate-process tests.

Required cases:

1. **Normal file-backed open/reopen**
   - process/store A creates data and closes;
   - process/store B opens the same DB and reads committed state.
2. **Second active process is rejected**
   - child process A opens the DB, acquires the lifetime exclusive lock and signals ready;
   - child process B attempts to start against the same path;
   - B deterministically fails before Control Plane readiness with a classified lock/single-active error.
3. **Orderly handover**
   - after A closes, B can open and continue with persisted data.
4. **Crash handover**
   - terminate A without normal application shutdown after committed data exists;
   - OS/SQLite locks release;
   - successor B opens and SQLite recovery leaves the last committed state readable;
   - uncommitted state must not be asserted as durable.
5. **No network-filesystem/HA claim**
   - docs/config explicitly require supported local filesystem semantics for this v0.3 mode;
   - no test or doc labels WAL/exclusive mode as multi-node HA.
6. **`:memory:` remains usable in unit tests**
   - existing test suite continues without filesystem lock artifacts.
7. **Backup/recovery — v0.3 selected scope is offline**
   - close the active Control Plane/store;
   - copy/retain the SQLite DB as the documented backup artifact;
   - restore/open a copy and verify representative durable records;
   - no hot multi-writer backup guarantee is introduced under D003.
8. **Useful error surface**
   - a lock conflict does not leak secrets or raw internal stack as the only operator guidance;
   - error identifies the database path safely enough for operations and states that another active instance may exist.

## 5. Contract / interface notes

### Preserve

- current `Store` port and `SqliteStore` public data behavior;
- current schema/idempotency/atomic capacity semantics;
- local SQLite default for v0.3;
- clean `close()` as the lifecycle release point.

### New invariant

Before any file-backed Control Plane is considered started:

```text
SINGLE_ACTIVE_DB_LOCK_ACQUIRED == true
```

This is an **admission invariant**, not a transaction-level mutex.

Ordinary SQLite transaction locking remains responsible for database atomicity. The lifetime exclusive mode exists to enforce the stronger product topology that only one Control Plane process owns the database at a time.

### Error classification

The exact type may use the existing `EcfError` vocabulary or a focused store/startup error, but callers must be able to distinguish:

```text
another active owner / database busy
from
invalid path / permissions / schema / corruption
```

Do not automatically delete lock/journal/WAL files as a recovery shortcut.

## 6. Core implementation locations

```text
packages/control-plane/src/store/sqlite.ts
packages/control-plane/test/store.test.ts
packages/control-plane/test/<new separate-process fixture/test>
packages/cli/src/compose.ts or serve/startup surface only if readiness/error mapping requires it
docs/OPERATIONS.md and/or docs/INFRA.md for the single-active/backup/recovery procedure
```

No Postgres work belongs in this Task.

The JIT Execution Pack must record the Node version and verify the exact `node:sqlite DatabaseSync` behavior on the execution baseline.

## 7. Failure patterns / boundaries

| Failure | Required behavior |
|---|---|
| second process starts while owner alive | fail closed before service readiness |
| first process exits cleanly | lock released; successor may start |
| first process crashes | OS/SQLite lock released; successor performs normal SQLite recovery |
| `SQLITE_BUSY` during admission | classify as active-owner/busy; do not silently run a second instance |
| DB on unsupported/shared network filesystem | unsupported for v0.3; do not claim safe multi-host locking |
| corrupt DB / permission error | surface separately; do not misclassify as active owner |
| operator wants HA | architecture/product amendment required; D003 is not a substitute |
| backup requested while live | v0.3 docs use a defined offline procedure unless a separately proven SQLite backup API is explicitly adopted |

## 8. Do / Don't

### Do

- use SQLite's own locking semantics as the authoritative process admission mechanism;
- acquire the lock before readiness;
- test with separate OS processes, not only two objects in one test process;
- test clean close and abrupt process death;
- keep recovery/backup claims narrowly scoped to what is actually exercised.

### Don't

- do not introduce Postgres/distributed consensus;
- do not claim WAL creates HA;
- do not place the DB on NFS/shared network storage and call it supported;
- do not implement a stale PID lockfile as a second authority when SQLite can own the actual database lock;
- do not catch `SQLITE_BUSY` and continue startup;
- do not delete SQLite journal/WAL/SHM files manually to force recovery.

## 9. Reuse / license risk

SQLite documentation/implementation is Public Domain. The task uses documented database behavior; no source-copy dependency is required.

## 10. Acceptance / validation mapping

| Task acceptance | Evidence |
|---|---|
| second active writer/deployment prevented | separate-process lock conflict test |
| local-disk/single-active requirement explicit | operations docs + config/startup error |
| recovery tested | clean reopen + abrupt-death reopen tests |
| no false HA claim | docs assertions + no multi-node/WAL claim |
| durable state preserved | representative persisted job/lease/config records after reopen/restore |
| backup path defined | offline backup/restore test or deterministic documented procedure |

## 11. Model / execution routing

- Storage/recovery semantic authority: **Strong/Web** (this L3 freezes the selected exclusive-locking direction).
- Builder: `F1_BOUNDED_IMPLEMENTATION`; lower-cost/local model is suitable once exact tests and startup paths are mapped in the JIT Execution Pack.
- Review: **required** because persistent state and recovery behavior are affected.
- Any proposal for multi-active, Postgres, distributed lock service, hot multi-node storage or changed durability guarantees is `F3_ARCHITECTURE_REQUIRED` and routes upward.
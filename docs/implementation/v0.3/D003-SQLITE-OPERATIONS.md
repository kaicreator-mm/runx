# D003 — SQLite single-active operations guide (v0.3)

Task: D003 / #36. Scope: the file-backed Control Plane SQLite database
(`dbPath`, default `ecf.sqlite`) as a **local-disk, single-active** authority.
This document intentionally does **not** touch `docs/OPERATIONS.md` (owned by
S001 PR #51 during v0.3); reconcile at closure.

## Single-active contract

- Exactly ONE active Control Plane process may have the database file open.
  Admission (`PRAGMA main.locking_mode=EXCLUSIVE` + a forced real exclusive
  transaction with a reversible write-capability proof) happens in the
  `SqliteStore` constructor, BEFORE the schema is applied and BEFORE the HTTP
  listener is started.
- A second process that starts against the same file fails during startup with:

  ```
  single-active / database busy (SQLite errcode 5): <path> is already owned by
  another active control plane process; refusing to start a second instance.
  ```

  The wait is bounded (default admission busy timeout: 2 s). The failed
  contender exits before binding its API listener — there is never a silent
  second writable instance.
- Lock lifetime = store lifetime: the lock is released only by `close()`
  (graceful shutdown, SIGINT/SIGTERM) or by process death (crash, kill).

## Supported / unsupported deployment

| Deployment | Status |
|---|---|
| Database on a local filesystem (local disk, same host) | Supported |
| Two Control Plane processes on the same database file | Rejected by design |
| Database on NFS / network / shared storage | **Unsupported** — v0.3 makes no multi-host locking claim |
| HA / multi-active / multi-writer | **Not provided** (v0.3 freezes `HA/multi-active = NO`) |
| WAL as an HA mechanism | Not claimed; WAL is not a multi-host solution |

## Recovery

- **Graceful stop:** `ecf serve` shuts down the store on SIGINT/SIGTERM; a
  successor process may start immediately and reads the last committed state.
- **Crash:** the OS releases the file locks when the process dies. A successor
  performs SQLite's own hot-journal rollback automatically; committed records
  survive, uncommitted transactions do not.
- **Never** delete `*-journal`, `*-wal` or `*-shm` files by hand to "fix" a
  database — recovery is SQLite's job.
- Distinct startup failures (do not confuse with an active owner):
  - `errcode 14` (SQLITE_CANTOPEN): bad path / missing directory.
  - `errcode 26` (SQLITE_NOTADB): file is not a SQLite database (corruption).
  - `errcode 8` (SQLITE_READONLY): read-only database file.
  - `errcode 5/6` (SQLITE_BUSY/LOCKED) with the `single-active / database busy`
    message: another instance most likely owns the database.

## Offline backup / restore procedure

v0.3 scope is **offline** backup (no hot multi-writer backup guarantee):

1. Stop the Control Plane that owns the database (graceful stop preferred).
2. Copy the database file at rest, e.g. `cp ecf.sqlite backup-$(date ...).sqlite`.
   Do not copy while an owner is live — the copy can be inconsistent.
3. To restore: place the copied file at the configured `dbPath` (keep the same
   filename or update the config) and start the Control Plane. Representative
   committed records (NodeImage registry state, break-glass intents, jobs)
   survive the restore and are verified by the D003 test suite.

## Sizing note

`:memory:` databases (used by unit tests) bypass file-backed admission
entirely; two in-memory stores coexist by design.

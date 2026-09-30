# D003 Execution Contract — Single-active SQLite boundary

Exact base: `2fad5a229b4a00a2b15721845659ad8ca9fc21b1`

## Selected v0.3 topology

```text
one active Control Plane
+ one local file-backed SQLite DB
+ deterministic restart/recovery
!= HA / multi-active
```

This Task enforces the already-frozen topology; it does not add a new architecture.

## Admission rule

For `dbPath !== ":memory:"`, `SqliteStore` startup must:

```text
open DatabaseSync(path)
-> PRAGMA foreign_keys = ON
-> PRAGMA main.locking_mode = EXCLUSIVE
-> force lock acquisition before schema/readiness (BEGIN EXCLUSIVE; COMMIT or proven equivalent)
-> initialize/verify schema
-> keep the same DatabaseSync connection for process lifetime
```

The acquisition must be bounded/fail-fast. If SQLite reports `SQLITE_BUSY` / `SQLITE_LOCKED` during the admission step, map it to an actionable single-active conflict error stating that another active Control Plane may own the database. Do not classify permission/corruption/path errors as an active-owner conflict.

For `:memory:`, skip filesystem/process admission logic and preserve current unit-test behavior.

## Lifetime / recovery

- `close()` releases the long-lived SQLite connection and therefore the exclusive ownership.
- Abrupt process death relies on OS/SQLite lock release; do not add a PID lockfile as second authority.
- A successor process must be able to open the same file after clean or abrupt predecessor exit and read the last committed state.
- Never delete journal/WAL/SHM files as a recovery shortcut.

## Backup scope

v0.3 backup is **offline**:

```text
stop/close active Control Plane
-> copy/retain the SQLite DB file
-> open restored copy
-> verify representative durable records
```

Do not claim a live/hot or multi-writer backup guarantee.

## Operational scope

Document:

- one active Control Plane only;
- local filesystem semantics required;
- NFS/shared-network DB placement is unsupported for v0.3;
- WAL/exclusive locking is not HA;
- lock-conflict recovery is to identify/stop the other active process, not delete SQLite lock artifacts.

## Scope boundary

Do not change Store domain semantics, D002 NodeImage authority, D001 ownership records, Postgres, distributed consensus, or multi-active behavior.

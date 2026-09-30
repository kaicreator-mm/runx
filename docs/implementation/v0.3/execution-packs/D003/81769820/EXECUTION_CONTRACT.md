# D003 post-D001 exact-base execution contract

**Exact base:** `81769820809df99f6915a22d53a20a6f217e1340`; frozen Task #36 and L3 remain normative. This pack replaces the historical D003/2fad5a22 JIT. No production code has been changed by pack generation.

## Single-active admission

For file-backed `SqliteStore(path)`, on the SAME long-lived `DatabaseSync` handle and before `SCHEMA_SQL` completion or any Control Plane listener readiness: set `PRAGMA main.locking_mode=EXCLUSIVE`; force a real `BEGIN EXCLUSIVE` ownership acquisition, commit or safely roll back the forcing transaction, and verify a read-only database cannot slip through as ready (the disposable Windows #67 probe found empty `BEGIN EXCLUSIVE; COMMIT` can succeed on a read-only DB; choose a reversible real main-DB write probe or other verified write-capability proof). Keep exclusive ownership through normal long-lived store use until `close()`.

Only `:memory:` bypasses file-backed process admission. Never use `PRAGMA` alone or an ordinary read as evidence of exclusive acquisition. If using diagnostic `journal_mode` queries, run them before selecting exclusive mode; `PRAGMA main.locking_mode` is schema-qualified for self-check. Do not infer Linux behavior solely from the Windows #67 probe: rerun tests on the true deployment/build OS.

On exact SQLite `SQLITE_BUSY`/`SQLITE_LOCKED` during admission, reject startup before readiness with actionable `single-active / database busy` classification and bounded wait; maintain distinct `SQLITE_CANTOPEN`, `SQLITE_NOTADB`, `SQLITE_READONLY`, permission/path/corruption handling. Close the partially opened handle on EVERY failure. Do not swallow lock failure, silently start a second CP or infer failure based solely on another PID. No broad new error taxonomy unless frozen L3 demands it.

## Durability, regression and recovery

Second simultaneous process reading or writing the same file must fail admission. After owner `close()` or abrupt OS-process death, successor can acquire lock and read exactly the last committed state; uncommitted data is NOT promised durable. Offline backup means STOP owner/close store, copy at-rest SQLite file, restore then reopen and inspect representative committed records. Never delete -journal/-wal/-shm manually. Keep local-disk single-active only; no NFS/multi-host/HA claim.

D002's NodeImage registry remains a durable SQLite authority after reopen. D001's accepted BreakGlass intent, partial unique live-target index, monotonic identity, and CAS semantics remain intact. Accepted E002 runner behavior is unchanged. D001's pre-D003 two-connection file-backed concurrency fixture is incompatible by design with the new single-active contract: adapt only that fixture so a second simultaneous file-backed Store is REFUSED; retain same-owned-Store concurrent open/open/close race and the DB unique/CAS coverage. Never weaken these D001 invariants simply to achieve green tests.

## Cross-lane coordination

S001 PR #51 remains unmerged and owns `docs/OPERATIONS.md` plus admin/CLI tests; put focused D003 operations guidance in new `docs/implementation/v0.3/D003-SQLITE-OPERATIONS.md` for later closure reconciliation, not the concurrently edited operations document. E002 has already merged. N002 mechanism probe is isolated to network/verify. If live base moves into D003 Store or required fixture paths, stop and request Controller currentness refresh; disjoint merge does not by itself require a rebase.

Stop after exact-head tests and a focused PR for REQUIRED Fresh Independent Review; Builder must not approve, merge, run Version Closure or claim release readiness.

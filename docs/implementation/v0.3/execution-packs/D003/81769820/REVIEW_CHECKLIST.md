# D003 mandatory Fresh Independent review checklist

Review new exact HEAD against frozen Task #36/L3 and exact post-D001 base `81769820809df99f6915a22d53a20a6f217e1340`. Reviewer must be a genuinely new high-capability READ-ONLY session independent of Builder/Controller.

- Verify true file-backed SQLite lock admission on long-lived `DatabaseSync`, before readiness, `PRAGMA main.locking_mode=EXCLUSIVE` PLUS real forced exclusive transaction—not a PRAGMA-only/read-only false positive.
- Existing read-only DB cannot pass misleading empty BEGIN EXCLUSIVE startup; no retained probe schema/data.
- Same file second OS process fails closed in bounded time for both attempted read and write; normal clean close and crash release lock; no raw lockfile deletion.
- SQLITE_BUSY/LOCKED classification during admission is distinct from NOTADB/CANTOPEN/READONLY/permissions; sanitized actionable error, partial handle cleanup and no listener readiness after failure.
- `:memory:` remains independent; last committed data survives reopen and offline restore, uncommitted data is not falsely promised; no NFS/WAL/HA claim.
- Accepted D001 SQLite Store index, CAS, immutable allocation identity and ownership survive; D002 NodeImage registry initialized/active state survive; no duplicate Store authority, D001 two-handle obsolete test updated only as intended.
- #67 Windows experiment used as non-binding external evidence; Linux/build-target tests must be actual not asserted by analogy; raw exact-SHA test/typecheck logs and OS/SQLite version recorded.
- Write set remains focused, no S001 overlapping `docs/OPERATIONS.md`, no D001 #70 P3 issue unexpectedly absorbed, no E002/N002/INT001/VAL001/Version Closure claim.

Required disposition: `D003_REVIEW_INDEPENDENCE`, `EXACT_HEAD`, `BASE_CURRENTNESS`, `FILE_BACKED_EXCLUSIVE_ACQUIRED_BEFORE_READY`, `SEPARATE_PROCESS_CONTENTION`, `READONLY_AND_ERROR_CLASSIFICATION`, `CLEAN_AND_CRASH_RECOVERY`, `OFFLINE_BACKUP_RESTORE`, `MEMORY_COMPATIBILITY`, `D001_REGRESSION`, `D002_REGRESSION`, `SCOPE`, `VALIDATION_EVIDENCE`, `FINDINGS=P0/P1/P2/P3`, `WHAT_PROVEN`, `WHAT_NOT_PROVEN`, `FINAL`, `MERGE_AUTHORIZATION`.

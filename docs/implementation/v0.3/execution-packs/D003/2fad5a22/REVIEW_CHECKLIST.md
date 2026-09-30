# D003 Review Checklist

Review is REQUIRED and must be Fresh Independent.

Verify at exact PR HEAD:

- file-backed SqliteStore sets SQLite EXCLUSIVE locking mode before readiness;
- constructor forces actual lock acquisition before schema/service readiness;
- second live process is rejected deterministically;
- SQLITE_BUSY/LOCKED admission error is distinguished from permission/path/corruption failures;
- same long-lived DatabaseSync connection owns the lock until close;
- :memory: behavior is unchanged;
- orderly close permits successor open;
- abrupt process death permits successor open and committed state recovery;
- tests use separate OS processes for the authoritative contention proof;
- offline backup/restore is exercised/documented narrowly;
- D002 durable NodeImage behavior is not regressed;
- no PID lockfile or second lock authority is introduced;
- no WAL/HA/multi-active/network-filesystem safety claim is introduced;
- no Postgres/distributed locking scope drift;
- focused control-plane/CLI tests PASS;
- full pnpm typecheck/test PASS.

P0/P1 findings block merge. Builder must not self-review or self-merge.

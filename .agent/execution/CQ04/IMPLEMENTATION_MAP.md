# CQ04 bounded JIT implementation map

Current store data flow: `resolveV06OciAssignment` calls `store.listRevisions()` and decodes whole table. SqliteStore.listRevisions uses `SELECT record_json` across all revisions; replaceRevision changes `record_json` only, so redundant repository/manifest fields are not source of truth.

Implement `findOciRevisions(repository,manifestDigest): RuntimeRevisionRecord[]` on Store and SqliteStore; index 3 json_extract keys; SQL SELECT only record_json with WHERE triple JSON expressions LIMIT 2. Do not filter by tenant/READY/platform in Store; caller CJ1 unchanged except method name/full-filter removal. Existing mocked test Store should expose bounded method and assert pre-read guard.

Test fake and real SQLite: 0/1/2+, foreign record, prebuilt/source kind, corrupt match, 10k EXPLAIN QUERY PLAN index, startup+old-binary extra-index reopen, no schema version increment; Node24 real tests required. Preserve exact error classification OCI_STORE_UNAVAILABLE. Explicit diagnostic behavior: unrelated corrupt noncandidate old full-table decode might signal unavailable; new bounded lookup may not detect it, index construction itself rejects structurally invalid JSON at startup.

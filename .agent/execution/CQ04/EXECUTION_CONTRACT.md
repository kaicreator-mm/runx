# CQ04 exact-source execution contract

Frozen Task Pack `08d23d732db490fb3e9dd5682059803237be20ca`; current version base `752912801fc96353f057afd7c90b209921ca6b55`; native #564 CLOSED. Historical PR #549 remains open, but its implementation is explicitly not merge-qualified and is not a competing writer in this v0.6.1 lane. Controller source/currentness disposition #565@6291965841 completed.

**Goal:** preserve CJ1 admission and bounded SQLite OCI candidate reads. One nonunique expression index using authoritative JSON stored in record_json; `json_extract(record_json,'$.source_kind')`, `'$.repository'`, `'$.manifest_digest'`, candidate SELECT LIMIT 2 including cross-tenant/state, decode <=2; guard before any Store read, 0/1/2+ and fail-closed errors.

Allowed: Store interface in store-contract.ts, store/schema.ts, store/sqlite.ts, v06-oci-assignment-owner.ts, direct tests/benchmark and six JIT files. No migrations/schema-head bump, reaper/gateway/Job behavior mutation, extra indexes, CI, lockfiles or bundled scripts outside acceptance. F1. New method is only bounded OCI candidate lookup, not a new authorization grant. PR to version only. CQ11 separately owns release.

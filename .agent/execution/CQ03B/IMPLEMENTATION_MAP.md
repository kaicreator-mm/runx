# CQ03B source map and build plan

Pinned version HEAD: `eaab8464d2179305c556797793f10c44656637d2`. Frozen input `08d23d732db490fb3e9dd5682059803237be20ca`, native predecessor #563 CLOSED. Do not take stale line-number anchors as implementation authority.

Start with basic str/num/bool/json and Job/Lease/Agent/Allocation/Log/Artifact/Evidence/Assignment/NodeImage/BreakGlass/Enforcement row mappers. Retain b SQL bind, DatabaseSync/SQL/CAS/migrations in sqlite; no codec imports from sqlite.

Implementation order: (1) inspect each source helper and read-site/import DAG, (2) move only pure code / existing route code with explicit minimum dependencies, (3) implement direct failure/identity negative tests, (4) run true local tests with recorded command/exits, (5) independent review at exact PR head, (6) serial controller version integration. pnpm -r typecheck; packages/control-plane store, environment-store, runtime-revisions, single-active, store-breakglass, store-enforcement; direct malformed/null/NaN/JSON/error identity tests; Linux nonroot cross-domain SQLite; review required.

# CQ10 Web-first Execution Pack — v0.6.1

## Authority

- Native work item: #575 CQ10; integration target version/v0.6.1.
- Pinned source baseline: 59702cda85c684f332dfbcb82e498850bf399466 (CQ07B #572 merged).
- Native predecessors CLOSED: #561, #562, #565, #570, #572, #573, #574.
- Allowed source: scripts/quality/** and v0.6.1 docs; no runtime/CI/lock/dependency changes.

## Web-authored deliverables

- cq10-storage-integrity.mjs is a NEW v0.6.1 final-product Admin /storage parser, not a rewrite of frozen CQ00 aggregate baseline. It distinguishes complete, truncated and unavailable, refuses unknown route/status, checks Admin-role evidence, masks raw HTML/path/secrets and never infers unknown totals as zero.
- cq10-runtime-graph.mjs separates erased type-only TS edges from potential runtime ESM imports/reexports, captures deterministic SCC cycles, and records alias/dynamic/unresolved imports UNKNOWN rather than claiming a proven absence of cycles.
- cq10-source-quality.mjs reuses existing CQ00 AST metric branchSites (NOT cyclomatic complexity), reports actual git HEAD, source-size/function/hotspot deltas only with an explicit real CQ00 baseline inventory and SHA; no fictional owner migration or performance PASS.
- Adjacent node:test cases cover final parser positive/negative role, completeness, type-only false cycles, value reexport cycles, unknown edges and baseline-not-run semantics.

## Cheap source-validation commands (only claim PASS with actual output)

    node --test scripts/quality/cq10-storage-integrity.test.mjs scripts/quality/cq10-runtime-graph.test.mjs scripts/quality/cq10-source-quality.test.mjs
    node scripts/quality/cq10-source-quality.mjs

Run from a clean pinned Node24.21.0/pnpm10.15.1 source checkout after frozen install; record actual exit codes. GitHub CI is not assumed to discover these scripts automatically.

## Physical-only LOCAL validator scope (ADS #1241 remaining-only)

1. Nonroot Ubuntu/ext4 on exact PR head, clean detached checkout; capture Node/pnpm/uid/OS and source/base SHA.
2. For actual Store SQLite source baseline and final, run each CQ00_SCALE=100,1000,10000 independently:
       CQ00_SCALE=100 node node_modules/vitest/vitest.mjs run --config scripts/quality/vitest.config.ts scripts/quality/cq00-sqlite.test.ts
   Repeat for each scale and exact checkout. Capture CQ00_SQLITE_BASELINE observations[].raw_ms / p50_ms / p95_ms and CQ00_SQLITE_QUERY_PLAN indexes/plan, record counts, first-call-vs-warm samples and database/schema bytes. Do NOT fake a SQL table instead of SqliteStore.
3. Real FS/HTTP: use CQ00_IO_SCALE=10000 (or 10001) with the scoped cq00-io.test.ts fixture, and separately probe actual Admin /storage, /reports and CP endpoints on a real local nonroot process. CQ00 loopback 75ms EXTERNAL harness timeout is NOT a 30s product deadline.
4. Check final /storage with the new CQ10 parser and independent Admin role/session. Cover complete/truncated/unavailable, viewer denial, no secret echo, and explicitly unknown partial aggregates. CQ00 old-heading parser remains baseline-only.
5. Capture at least three repeated process samples per comparable tuple where available, actual raw milliseconds, median/p95/variance, fixture scale, FS profile, indexes, sample counts and exact commands/exits. Missing equivalent source/environment tuple must be UNKNOWN/NOT_RUN, never invented performance improvement.
6. Validator makes no product/CI/dependency/source changes or PR merge. Any failure is a bounded finding on #575 with repro/exit/SHA and severity. Full version regression, source installation/upgrade/rollback and hidden gates belong to CQ11 #576.

## Closure

One CQ10 concern PR to version/v0.6.1 only. Review recommended, not automatically a new mandatory gate. Only close #575 after actual scoped script checks + nonroot physical benchmark evidence are qualified; then admit #576 CQ11 from new exact version SHA. Main/tag/Release HOLD.

# D003 exact-base implementation map — AFTER merged D001 and E002

**Frozen base** `version/v0.3.0@81769820809df99f6915a22d53a20a6f217e1340`; base tree `23d28d0dcd730d8dc9630e472a34d50bc3fe6a7e`. Old task branch `task/v0.3-D003-sqlite-single-active` and old `2fad5a22` pack are historical references only; new branch `task/v0.3-D003-post-D001-81769820` is the ONLY Builder authorization.

## Actual source seams at this exact base

- `packages/control-plane/src/store/sqlite.ts`, `SqliteStore` constructor near line 557: `new DatabaseSync(path)` -> `PRAGMA foreign_keys = ON` -> `SCHEMA_SQL` in try/catch with `db.close()` on schema failure. **NO exclusive admission** yet. Add only focused file-backed admission/verified writable guard in this constructor; retain its existing guaranteed failure cleanup and all methods. `close()` closes the same private `DatabaseSync` handle.
- `packages/control-plane/src/store/schema.ts` now contains BOTH D002 NodeImage durability and D001 `breakglass_ssh` plus partial unique live-target index. Do not rewrite the schema or index; a reversible temporary main-DB write-admission probe MUST leave no permanent D003 table or migration.
- `packages/cli/src/compose.ts` remains the composition boundary (CLI makes database parent dir, delegates `createControlPlane`); `packages/control-plane/src/server.ts` owns the single long-lived `SqliteStore(config.dbPath)`. Only minimally adjust compose/server error mapping if a real CLI pre-readiness test proves it necessary.
- `packages/control-plane/test/store.test.ts`: legacy `:memory:` tests MUST stay green; add focused new separate-process fixture under `packages/control-plane/test/fixtures/**` and focused tests rather than rewrite large existing tests.
- `packages/control-plane/test/store-breakglass.test.ts`: accepted D001 claim, monotonic identity, CAS, unique-target tests. Protect all. `packages/cli/test/ssh-access-durable.test.ts` currently contains a test near lines 397-416 that simultaneously opens TWO `new SqliteStore(path)` handles for one file-backed DB. This assumption becomes intentionally invalid after D003; change only that test to assert second concurrent file-backed open rejects, preserve same-Store simultaneous open/open coverage and dedicated unique/CAS tests. No bulk replacement of D001 tests.
- S001 unmerged PR #51 modifies `docs/OPERATIONS.md`, CLI/admin tests; D003 writes a NEW focused operations document rather than modifying these live-doc paths until S001 is integrated/closure reconciles.

## #67 host behavioral reference (NON-BINDING)

Windows 11, Node 26.8.1, bundled SQLite 3.53.4 separate-process disposable proof comment `5909311708`: `PRAGMA main.locking_mode=EXCLUSIVE` alone does not lock; first read only holds SHARED so another process can read; forced `BEGIN EXCLUSIVE` holds exclusive for connection lifetime; SQLite busy admission throws `ERR_SQLITE_ERROR` with numeric `errcode=5`, while CANTOPEN=14, NOTADB=26, READONLY=8. `PRAGMA journal_mode` instrumentation can acquire SHARED after exclusive-mode selection, so collect it before; schema-qualified pragma readback required. Empty forcing transaction may not detect an existing read-only DB; add verified reversible write capability (e.g. uniquely named main-schema CREATE TABLE under transaction then ROLLBACK) before readiness, not a write to TEMP schema. Treat this as a selected test hypothesis subject to actual Node/Linux verification and frozen L3. Busy timeout 0 is immediate; Windows 2000ms produced >3000ms due busy backoff. Use a bounded startup policy with test-backed timing, not a long hidden wait.

## Minimal Builder implementation order

1. Run host version/scratch behavior check against baseline incl Node `node:sqlite`; inspect existing constructor/CLI startup and D001/D002 tables on exact base.
2. Add file-backed-only `main.locking_mode=EXCLUSIVE` and forced transaction with durable same-handle ownership; robust rollback/close on errors; verify actual write capability without permanent schema pollution. No network FS or HA claims.
3. Add distinct classified lock vs path/corruption/read-only startup errors by observed Node/SQLite code and bounded wait, fail BEFORE HTTP listener readiness. Do not wrap unrelated schema errors as owner-busy.
4. Add child process fixture proving real file lock, second process rejection, normal close-while-process-alive, crash/hot-journal rollback, at-rest backup/restore; use scratch files per test, no production DB.
5. Add D002 registry and D001 BreakGlass live/terminal/restart representative regressions. Adapt ONLY D001's now-invalid two-file-handles fixture to single-active; retain same-handle concurrent CAS and unique index tests.
6. Add focused ops guide `docs/implementation/v0.3/D003-SQLITE-OPERATIONS.md`; avoid S001's `docs/OPERATIONS.md`.
7. Run focused/full gates on final exact HEAD and archive sanitized raw logs; create focused PR to `version/v0.3.0`; no merge/self-review.

## Hard exclusions

Do not modify D001 `claimBreakGlassOperation`/`reactivateBreakGlassAfterRacedRelease` as part of D003 or silently resolve #70 P3 here; those are separate D001 follow-up concerns. Do not change admin DB bootstrap concurrency semantics, E002 agent runner or N002 network architecture. If a verified conflict requires shared source, stop and request Controller-specific currentness/re-scope authorization.

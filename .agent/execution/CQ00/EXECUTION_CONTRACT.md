# CQ00 — JIT Execution Contract (candidate; NOT ADMITTED)

## Authority and exact binding
- Task: [#560](https://github.com/kaicreator-mm/runx/issues/560); version [#559](https://github.com/kaicreator-mm/runx/issues/559); preparation [#558](https://github.com/kaicreator-mm/runx/issues/558).
- Durable WHAT: [Task Pack CQ00](https://github.com/kaicreator-mm/runx/blob/08d23d732db490fb3e9dd5682059803237be20ca/docs/implementation/v0.6.1/TASK-PACKS.md), approved planning DAG and validation plan at `08d23d732db490fb3e9dd5682059803237be20ca`.
- Frozen planning admission: [controller #557@6284697741](https://github.com/kaicreator-mm/runx/pull/557#issuecomment-6284697741). This does not admit CQ00 implementation.
- Binding: `version/v0.6.1@08d23d732db490fb3e9dd5682059803237be20ca`; ADS `584512e8566408bed479192753c12a036309d277`, A1 manual. Implementation branch `task/runx-i560-cq00` is a **future JIT proposal**, not an existing branch. Never cherry-pick onto main or edit a historical v0.6 branch.
- This candidate six-file pack currently exists only on activation PR and is **not a live integration artifact**. Until controller reviews pack/currentness and dependency readback, status is `QUEUED / NOT READY`.

## Outcome
Prepare repeatable baseline source tools and an evidence format for the current real runx product, before refactoring CQ01–CQ11; **no product logic repair**. Web Builder authors portable AST inventory, SQLite-aware real-product oracle/benchmark runner, disk-scanning load fixture and local HTTP deadline/probe test tooling, plus direct source tests. Local Codex/Validator alone collects real Linux nonroot / Node24 / pnpm10.15.1 baseline, SQLite and disk/socket samples, and command exits.

## Write contract (F1_BOUNDED_IMPLEMENTATION)
Allowed: `scripts/quality/**` (read-only measurement/drivers), `verify/v0.6.1-baseline/**` (redacted evidence + reproducible fixtures), direct harness tests confined to CQ00 if necessary; **minimal root script wiring requires separate controller authorization**. No write to product packages, Runtime/Store/Admin behavior, lockfiles, CI/workflows, cloud configs, ADS standard, unrelated version snapshots or any real deployment. No package installation during activation; future local worktree may install exact frozen lock dependencies without modifying lock.

## Implementation order, once READY is explicitly granted
1. Re-read live #560, #559, exact version HEAD, native predecessors and controller dispatch; classify PACK_CURRENT/STALE_NONMATERIAL/STALE_MATERIAL/INVALID before touching code. If integration moved due to activation PR, do NOT silently rewrite `base_sha`. Record exact old/new identities; rebind only by explicit controller action with positive material-path coverage or regenerate the pack.
2. Record clean checkout SHA/tree, `node -v`, `pnpm -v`, lock identity, OS/kernel/uid, and test profile; on local Linux capture the actual child Node resolved through PATH, not merely shell parent.
3. Portable TS AST inventory on `packages/*/src/**/*.ts`: count files, lines, function branchSites (`if/for/while/do/switch case/catch/?:` in function itself, excluding nested functions; no claim of cyclomatic complexity), direct imports and dependency graph. Compare baseline with final using identical extraction definitions.
4. Real-product SQLite fixture/runner: use actual `SqliteStore` and its validated revision creation paths, R=100/1,000/10,000, matching 0/1/2/3 candidates incl. foreign tenant, other platform, pending/prebuilt, ambiguous/failed Store. A=1/100 acquiring jobs; use *actual* OCI resolver/reaper to record decisions, `listRevisions`/decode counts, and EXPLAIN on an actual schema. A toy array-filter benchmark is forbidden as performance authority. Compare old/final only on equivalent workloads.
5. Filesystem/HTTP baseline harness: empty/1k/10k and >10k entries, depth33, EACCES/symlink/rename/remove, 100 reports/large report; response responsiveness via authenticated `/api/v1/me` while scanning in same Admin process; real local HTTP listener responses/connection-refused/slow headers/slow body; mutation dispatch count and truthful UNKNOWN semantics. No cloud/network qualification inferred.
6. Measure comparable cold/warm p50/p95, RSS/heap, query/decode/IO counts; recommended three rounds 5 warmups and 30 samples each with interleaved baseline/final when CQ11 is ready. No fabricated times/ratio, best-of cherry-picking, timings from fakes, unsafe account credentials, or secret-bearing logs.
7. Web can validate source harness syntax/portable unit checks; local Validator executes real nonroot Linux and product baseline commands and publishes exact SHA/tree × real OS/uid/runtime × declared profile, commands, exits, negative cases and redacted raw data. Missing local work remains `NOT_RUN`/ `BLOCKED`.
8. One concern = one Task PR to `version/v0.6.1`; review policy recommended. Do not merge or mark task done based on scripts alone.

## Stop/failure handling
If current source or pack inputs materially differ, native Issue Dependencies cannot be reconstructed, same tenant/Store semantics are uncertain, PATH differs, SqliteStore fixture invalid, or real-host test unavailable: stop the affected action, file `PACK_STALE_MATERIAL`, `EXECUTION_PACK_INVALID`, `TASK_PACK_DEFECT` or `BLOCKED` accurately on #560/#559; route architectural contradictions to controller. Never reduce negative-test strength to force PASS.

## Completion boundary
Complete only when source harness is actually implemented and narrowly tested, real Validator evidence exists on exact tested SHA or declared environment blocker accepted by controller, applicable Review Policy resolved and task PR merged to version integration. This preparation task #558 has not executed any of those steps.

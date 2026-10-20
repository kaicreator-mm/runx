# CQ03A — Store declaration/interface/error-only extraction without behavior drift

**Status: PROPOSAL / NOT_ADMITTED / NOT_RUN.** This is a non-executable preparation pack created under [#580](https://github.com/kaicreator-mm/runx/issues/580). It does not create a READY intent or authorize CQ03A product work.

## Exact authority
- Canonical leaf: [#563](https://github.com/kaicreator-mm/runx/issues/563); version [#559](https://github.com/kaicreator-mm/runx/issues/559); predecessor [#560](https://github.com/kaicreator-mm/runx/issues/560) CQ00; frozen durable WHAT [Task Pack CQ03A](https://github.com/kaicreator-mm/runx/blob/08d23d732db490fb3e9dd5682059803237be20ca/docs/implementation/v0.6.1/TASK-PACKS.md?plain=1#L60-L65); 17-leaf/23-edge [Task DAG](https://github.com/kaicreator-mm/runx/blob/08d23d732db490fb3e9dd5682059803237be20ca/docs/implementation/v0.6.1/TASK-DAG.md).
- Source binding: `version/v0.6.1@60c442f9cf4e897e16965ba867303ea2f1cae42c`, tree `5652f96bb818b8c36281856d7da48fbc2b1f5a28`. Frozen planning input `08d23d732db490fb3e9dd5682059803237be20ca`; pinned ADS v4.14.0@`584512e8566408bed479192753c12a036309d277`. Current preparation branch `task/runx-i580-preflight` is **not** the leaf implementation branch.
- Controller #559/#560 and native predecessor/currentness/architecture rulings prevail over queued historical prose. No inherited CQ00 local Linux PASS. Execution packs do not supersede Task Packs, DAG or original authority.
- Builder freedom ceiling: `F0_MECHANICAL`; independent code review: **required**; risk: medium-high. `review:not-required` (CQ01) does not waive ordinary controller gate/currentness.

## Allowed and forbidden concern
Allowed **upon future JIT admission only**: packages/control-plane/src/store/sqlite.ts; packages/control-plane/src/store/records.ts; packages/control-plane/src/store/store-contract.ts; packages/control-plane/src/store/errors.ts; packages/control-plane/src/index.ts; directly necessary type and Store tests.

Forbidden now: all source/test edits, docs implementation, Test PASS, leaf branch/claim, Ready/admission, dependency changes, main merge/tag/release. Forbidden after future admission without separate authority: product scope outside allowed writes; package/lock/CI/cloud changes; security, DB-schema or public contract expansion; edits to historical frozen PRD/L2/Task Pack/DAG; sibling PR writes.

## Acceptance oracles (not yet executed)
1. Move only type-only records and interface to records.ts/store-contract.ts; errors.ts owns each runtime error class once; sqlite.ts remains the legacy re-export boundary.
2. Preserve direct sqlite.ts imports and package index public exports, including Store, JobRecord/LeaseRecord and SqliteStore / SqliteSingleActiveError / IncompatibleStoreSchemaError class identity.
3. Keep SqliteStore constructor, DatabaseSync lifetime, exclusive file lock, migration head, SCHEMA_SQL execution, BEGIN/COMMIT/ROLLBACK, CAS SQL and SQL parameter sequencing byte-/semantic-equivalent.
4. Forbid a second DB owner, generic repository abstraction, new cyclic runtime import and CQ03B/04 row-codec or lookup optimizations.
5. Compile direct consumers and run unchanged Store, single-active, environment and runtime revisions suites; independent exact-HEAD review before controller admission/merge.

## Proposed future execution order
1. Controller reads live #559/#560/#563, native predecessors and architecture disposition (where required); verifies predecessor CQ00 is *completed and integrated*, not merely under validation.
2. Re-read live integration SHA/tree, AGENTS/overrides, task contract, test and failure matrices. **This candidate base does not automatically become an implementation base**. Compare material paths; reject stale material, record a positive nonmaterial classification with evidence or regenerate at exact actual JIT HEAD.
3. Controller grants distinct builder JIT branch/dispatch after write-conflict and parallel plan decision. Separate source ownership per PR; no unmerged sibling dependency.
4. Builder implements only the bounded leaf, keeps negative oracles intact, runs only genuine available targeted tests/typecheck and posts exact-HEAD evidence. Local validator provides real Linux nonroot/SQLite/disk/HTTP tuple if applicable.
5. Required independent reviewer (for CQ03A: required) reviews *the actual implementation PR SHA*; architecture preflight approval is not implementation review. Controller serially integrates after classification/revalidation; CQ11 retains Release closure authority.

## Failure / stop rules
- Predecessor not completed, architecture undecided, no controller JIT authorization, or material AGENTS/override/source drift => remain **BLOCKED / NOT_ADMITTED**, never improvise a READY claim.
- Any contract/interface or permission change outside leaf freedom => route to controller as TASK_PACK_DEFECT / ARCHITECTURE_REQUIRED; do not hide in a mechanical refactor.
- Tests not run are **NOT_RUN**; local environment unavailable is **BLOCKED** with actual tuple. Independent Review and Release gates are not inherited from a metadata PR.
- CQ01 affects shared AGENTS/overrides; controller should ordinarily merge it last or explicitly reclassify/rebind every affected active sibling pack after its merge.

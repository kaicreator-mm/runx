# v0.6.1 — activation checkpoint / controller review entry (Issue #558)

**Activation preparation state: PENDING_CONTROLLER_REVIEW (not frozen execution READY).** Created against the existing `version/v0.6.1@08d23d732db490fb3e9dd5682059803237be20ca` fork of accepted `main@08d23d732db490fb3e9dd5682059803237be20ca`. This is a **new successor checkpoint**, not a rewrite of the historical PROPOSED / NOT_RUN paragraphs in the #557 planning sources.

## Authority / decisions
- #556 [R-PLAN](https://github.com/kaicreator-mm/runx/pull/557#issuecomment-6284467612): P0=0/P1=0, P2 advisory at reviewed HEAD `fc3a26904c33bfc91bf8e0e6790c896e278a00f5`.
- [Controller adoption](https://github.com/kaicreator-mm/runx/pull/557#issuecomment-6284697741): actual root verifier+immutable standard resolution PASS; diff-check+docs-only task-check EXIT=0 at reviewed HEAD; accepted 17-leaf scope, approved CQ07 exception and Version Branch Mode. Planning merge `08d23d732db490fb3e9dd5682059803237be20ca`, source was documentation only; local product/Linux/performance tests not proven.
- ADS v4.14.0 pin `584512e8566408bed479192753c12a036309d277`, A1 manual. Current effective planning authority is accepted TASK-PACKS/TASK-DAG at `08d23d732db490fb3e9dd5682059803237be20ca` + controller evidence; the original DRAFT markers are historical.
- Version tracker [#559](https://github.com/kaicreator-mm/runx/issues/559), activation work item [#558](https://github.com/kaicreator-mm/runx/issues/558); target `version/v0.6.1`, no product implementation under this PR.

## Static identity recovery / planned graph
Materialized `state:planned` Issues (one per accepted leaf; IDs must always be re-read as live GitHub facts; this **mapping is not a live status board**):

| Leaf | Issue | Planning predecessors |
| --- | --- | --- |
| CQ00 | #560 | — |
| CQ01 | #561 | CQ00 |
| CQ02 | #562 | CQ00 |
| CQ03A | #563 | CQ00 |
| CQ03B | #564 | CQ03A |
| CQ04 | #565 | CQ03B |
| CQ05A | #566 | CQ00 |
| CQ05B | #567 | CQ05A |
| CQ05C | #568 | CQ05B |
| CQ06A | #569 | CQ05C |
| CQ06B | #570 | CQ06A |
| CQ07A | #571 | CQ06B |
| CQ07B | #572 | CQ07A |
| CQ08 | #573 | CQ06B |
| CQ09 | #574 | CQ02, CQ05C |
| CQ10 | #575 | CQ01, CQ02, CQ04, CQ06B, CQ07B, CQ08, CQ09 |
| CQ11 | #576 | CQ10 |

Graph size: **17 nodes / 23 directed predecessors**, acyclic in #557 planning review. **DO NOT mistake the table or this document for native GitHub Issue Dependencies**. The connected GitHub plugin provides Issue/PR/branch operations, but neither write nor read of blocked-by Issue Dependencies or creation/list of Milestones. Native dependency materialization/readback remains **BLOCKED**, not PASS; local controller must complete with supported GitHub REST/GraphQL or UI and write its exact results. Sub-Issues/PR links/comments cannot substitute.

### Exact native dependency import checklist (source→blocked-by)
```text
#561 <- #560
#562 <- #560
#563 <- #560
#564 <- #563
#565 <- #564
#566 <- #560
#567 <- #566
#568 <- #567
#569 <- #568
#570 <- #569
#571 <- #570
#572 <- #571
#573 <- #570
#574 <- #562
#574 <- #568
#575 <- #561
#575 <- #562
#575 <- #565
#575 <- #570
#575 <- #572
#575 <- #573
#575 <- #574
#576 <- #575
```

Requested mutation rule for an authorized native-GitHub controller: each dependent Issue has one `blocked_by` relation to each source; idempotently add missing ones, never duplicate, then read back exact 23 edges and verify no cycle/dangling refs. If API action is unavailable, record `BLOCKED` and do not emit a READY dispatch. If native Milestone creation is unavailable, maintain only the version tracker #559 fallback; do not claim a Milestone exists.

## Security/architecture/currentness gate ledger
- **CQ07 security exception approved and carried forward**: deployment-wide storage summary deployment-admin only; viewer/operator/anonymous denied in API+HTML+JSON. Reports authorization remains untouched. Root path must be trusted; bounded async, symlink/rename/EACCES errors fail truthfully. CQ07A/B still require local tests and independent security review before implementation admission.
- **CQ04 / #565** waits for exact live #549 disposition (still OPEN draft at `ab07e884c2c6b383a903bafc3ba96c9f91b16a62` when prepared), JSON `record_json` identity, all tenants/platforms/states with tenant guard *before any Store read*, LIMIT2, nonunique expression index and old-source reopen. Do not equate #549 redundant-column/no-limit query to CQ04 solution.
- **CQ02 / #562** waits for exact live #553 imports disposition (still OPEN draft at `92b630a0ffb820ee704ac113e87d772198ff33ab` when prepared); independent literal signing bytes/UTF-8 vectors; do not shift nonce/tenant currentness authority to contracts.
- R-ARCH-SIGN (CQ02), R-ARCH-STORE (CQ03/04), R-ARCH-ADMIN (CQ05–07), R-ARCH-DEADLINE (CQ09) are all **NOT_RUN**. Scheduling next CQ00 pack does not clear them.
- CQ09 mutation deadline: headers+body coverage, 30s controlled default, no auto-retry; timeout is outcome UNKNOWN and not evidence CP did not execute.
- CQ11 does source-only nonroot Linux, actual Store/perf/runbook/rollback on final integrated exact candidate, not on planning PR SHA. Old v0.6 release HOLD/qualification evidence cannot auto-transfer.

## First Task / dispatch
- CQ00 = [#560](https://github.com/kaicreator-mm/runx/issues/560); durable Task Pack at `08d23d732db490fb3e9dd5682059803237be20ca`.
- Candidate six-file JIT pack: `.agent/execution/CQ00/{MANIFEST.yaml,EXECUTION_CONTRACT.md,TEST_MATRIX.yaml,FAILURE_MATRIX.yaml,IMPLEMENTATION_MAP.md,REVIEW_CHECKLIST.md}`.
- Initial base pin: `08d23d732db490fb3e9dd5682059803237be20ca`, which **really exists** in version branch as of generation. This activation PR changes branch once merged; a future caller must classify pack currentness and explicitly rebind or regenerate if required. Until then: `PENDING_CONTROLLER_REVIEW`.
- QUEUED Web Builder dispatch *proposal*, not canonical READY: `docs/implementation/v0.6.1/CQ00-QUEUED-DISPATCH.yaml`. Schema currently lacks a WEB_BUILDER execution_profile; controller must resolve exact profile without asserting false LOCAL environment or forged READY.
- No JIT implementation branch exists; no source changes, lockfile/CI edits, real probes, local tests, cloud calls, implementation Issue READY, main merge, tag or release.

## Local controller preflight (handoff)
1. Inspect activation PR at actual HEAD and read back 17 planned Issues, source branch and exact merge. Check v3 work-item contracts and allowed labels; verify no version change/other PR merge after base.
2. Use native GitHub dependency-capable API to import and read back exact 23 blocked_by relations and optionally create/use v0.6.1 milestone. If unsupported, keep activation `BLOCKED`, never pretend native completion.
3. Check six files/manifest against pinned execution-pack-manifest schema; check dispatch queue intent for currentness and field compatibility (Web Builder vs present schema enum), Controller must create admitted canonical dispatch after it resolves the profile.
4. If activation PR is approved and merged into version, recompute JIT pack staleness against actual new integration HEAD and record material_paths impact; never auto rebind. Only then may controller admit CQ00, set READY and dispatch Builder.
5. Independently review this planning activation exact HEAD. Required review P0/P1/P2 + gate; this PR must NOT be auto-merged into main. No implementation on #558.

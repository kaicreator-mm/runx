# v0.6.1 — activation checkpoint / controller review entry (Issue #558)

**Activation preparation state: CHANGES_SUBMITTED_FOR_INDEPENDENT_DELTA_REVIEW (not execution READY).** Created against the existing `version/v0.6.1@08d23d732db490fb3e9dd5682059803237be20ca` fork of accepted `main@08d23d732db490fb3e9dd5682059803237be20ca`. This is a **new successor checkpoint**, not a rewrite of the historical PROPOSED / NOT_RUN paragraphs in the #557 planning sources.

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

Graph size: **17 nodes / 23 directed predecessors**. **NATIVE DEPENDENCY GATE: PASS per local controller evidence** [#558@6285282093](https://github.com/kaicreator-mm/runx/issues/558#issuecomment-6285282093). Controller used authenticated gh to write and independently read back exactly 23 canonical blocked_by relations on #560–#576, with no dangling/duplicate/cycle; CQ00 has zero predecessors. Native milestone **v0.6.1 #2** [GitHub Milestone](https://github.com/kaicreator-mm/runx/milestone/2) linked and read back for version #559 and all 17 leaves. The previous Web connector capability BLOCKED was a **historical snapshot only**, superseded by this controller event. Currentness still must be rechecked at dispatch time. This table remains a non-authoritative recovery index; native GitHub facts are authoritative.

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

**Readback completed:** exact 23 relations and native milestone #2 are confirmed by controller #558@6285282093 (mutation/readback exit 0). The list above remains a durable comparison/repair inventory, **not** an instruction to recreate completed edges. Subsequent controller scheduling should re-read native dependencies and milestone, update only demonstrated drift, and never infer READY from edges alone.

## R1 bounded repair ledger (source checkpoint; independent delta-review still required)

- Original independent R0 [FAIL](https://github.com/kaicreator-mm/runx/pull/577#issuecomment-6285273206) at `c974ef83fd062f8d33ceee4d88c77abce511a1a6`: ACT-01 (17 incomplete Task v3 contracts), ACT-02 (baseline vs post-fix oracles), ACT-03 (immutable refs/material paths) plus profile disposition. Do not interpret the old R0 FAIL as superseded by author-side assertions alone.
- **ACT-01 repair:** updated existing #560–#576 `data.contract` to include pinned `task_id`, `integration_target`, `baseline_sha`, matching `review_policy`, `required_gates`, immutable source link, task dependencies, scope, role and acceptance. Recommended/not-required Reviews are **not** smuggled into required gates. Also repaired #559 `type:version` schema profile to `version/goal/closure_criteria` while retaining all source history in prose. Author-side readback checked all 18 current v3 envelopes, required shape/labels/milestone; actual pinned full Draft202012 validator = **NOT_RUN by Web**, required from local independent controller.
- **ACT-02 repair:** CQ00 `EXECUTION_CONTRACT`, `TEST_MATRIX` T04/T05 and `FAILURE_MATRIX` F08/F09 now distinguish driver correctness/safe bounded isolated fixtures from observed unmodified product defects. Known CQ07/08/09 failures must be preserved as `BASELINE_EXPECTED_KNOWN_FAIL`, not cause CQ00 harness FAIL or be claimed as post-fix PASS. CQ11 owns future corrected-behavior oracles; new security/data-integrity breaches still escalate without waiver.
- **ACT-03 repair:** manifest and queued intent use immutable [Task Pack CQ00 L40–47](https://github.com/kaicreator-mm/runx/blob/08d23d732db490fb3e9dd5682059803237be20ca/docs/implementation/v0.6.1/TASK-PACKS.md?plain=1#L40-L47) URL. Manifest coverage now includes AGENTS.md, `.dev-standard/`, DAG, planning/validation, current activation/queued metadata plus product/lock/tooling. Approved `LOCAL_BUILDER` role authority + `WEB` physical execution environment + `LOCAL` scheduler-origin, distinct Web operator attribution; queued is **not** an executable canonical dispatch.
- All 23 native blocked_by edges and milestone #2 were genuinely completed by controller [#558@6285282093](https://github.com/kaicreator-mm/runx/issues/558#issuecomment-6285282093). No second import or fake GitHub graph. User's #558 has `state:changes-requested` until actual independent R1 pass; no READY, source PR merge or product run authorized by author.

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
- QUEUED Web Builder dispatch *proposal*, not canonical READY: `docs/implementation/v0.6.1/CQ00-QUEUED-DISPATCH.yaml`. [Controller disposition](https://github.com/kaicreator-mm/runx/pull/577#issuecomment-6285273206): use existing `execution_profile=LOCAL_BUILDER` **solely for bounded builder authority** with `role=builder`, `execution_environment=WEB`, `scheduler_origin=LOCAL` and distinct actual Web operator attribution. The profile name is not evidence that code/tests ran locally. No enum extension, READY or worker claim has occurred.
- No JIT implementation branch exists; no source changes, lockfile/CI edits, real probes, local tests, cloud calls, implementation Issue READY, main merge, tag or release.

## Local controller preflight (handoff)
1. Independently delta-review repaired activation PR at its **new exact HEAD** against review FAIL at `c974ef83fd062f8d33ceee4d88c77abce511a1a6`. **ACT-01:** every #560–#576 work item now has `task_id/integration_target/baseline_sha/review_policy/required_gates` in `data.contract` plus other exact-linked routing and current v3 wrapper; controller must validate all 17 full v3 envelopes with pinned schema and confirm labels/milestone. Do not treat our author-side field check as full Draft202012 validation.
2. Reconfirm the completed native 23 blocked_by relations and [v0.6.1 milestone #2](https://github.com/kaicreator-mm/runx/milestone/2) per [controller #558@6285282093](https://github.com/kaicreator-mm/runx/issues/558#issuecomment-6285282093); **do not recreate** existing edges. Check current source branch HEAD/version integration exact base and 17 planned states.
3. Check six files/manifest against pinned execution-pack-manifest schema, immutable Task Pack [CQ00 permalink](https://github.com/kaicreator-mm/runx/blob/08d23d732db490fb3e9dd5682059803237be20ca/docs/implementation/v0.6.1/TASK-PACKS.md?plain=1#L40-L47) and positive `material_paths`. **ACT-02:** CQ00 records unfixed baseline CQ07/08/09 known-fail observations; harness driver safety/measurement gate separate from final CQ11 fixed-product oracle. **ACT-03:** confirm `LOCAL_BUILDER` authority with `execution_environment=WEB`, never imply local measurement or invent `WEB_BUILDER`.
4. If activation PR is approved and merged into version, recompute JIT pack staleness against actual new integration HEAD and record material_paths impact; never auto rebind. Only then may controller admit CQ00, set READY and dispatch Builder.
5. Bind a genuine required independent delta-review PASS (P0/P1/P2 at current PR HEAD) after ACT-01/02/03. Earlier #577 R0 FAIL is historical and not an approval. This PR must NOT be self-merged to main. No implementation on #558.

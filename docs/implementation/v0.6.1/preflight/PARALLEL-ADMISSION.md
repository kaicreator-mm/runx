# v0.6.1 #580 — parallel preparation, conflict/currentness and handoff

**Status:** planning-only; NOT_ADMITTED; NOT_RUN; controller review required. Source `version/v0.6.1@60c442f9cf4e897e16965ba867303ea2f1cae42c` tree `5652f96bb818b8c36281856d7da48fbc2b1f5a28`, frozen `TASK-PACKS/TASK-DAG@08d23d732db490fb3e9dd5682059803237be20ca`, ADS `584512e8566408bed479192753c12a036309d277`. #560 CQ00 PR #579 may move integration HEAD; this document does not silently rebind it. Self-declared Web operator `chatgpt-web:runx-i580-preflight`, logical session `runx-580-preflight-r1`; GitHub login is transport only.

## Inventory and separate authority
- CQ01 #561: `.agent/execution/CQ01/` (6 candidate core files); docs-only leaf, Review not-required, CQ00 predecessor.
- CQ03A #563: `.agent/execution/CQ03A/` (6); Store **F0 mechanical** declaration/error movement, required R-ARCH-STORE + independent code review, CQ00 predecessor.
- CQ05A #566: `.agent/execution/CQ05A/` (6); Admin public-type/minimal read capabilities, required R-ARCH-ADMIN + independent code review, CQ00 predecessor.
- Preflight decision proposals: `R-ARCH-STORE.md`, `R-ARCH-ADMIN.md`; this file controls write conflict and admission checks. These are recommendations to an independent controller, not a frozen L2 or new DAG edges.

## Explicit write/read conflict matrix

| Pair | Proposed implementation writes | Material reads / latent conflict | Concurrency and merge decision |
|---|---|---|---|
| CQ03A × CQ05A | CP store/{sqlite,records,store-contract,errors}.ts + CP index vs Admin server/server-types/routes/read-context + direct tests | Shared monorepo CP/Admin public exported types; integration HEAD, AGENTS and overrides are common material inputs; Admin CP client may read changed type exports | **Parallel isolated branches allowed only after CQ00 completion, architecture approval, controller JIT admission and initial exact binding.** No shared file writes; CI checks must include consumers. Merge serially with post-first-merge materiality decision, rebase/rebind/targeted revalidation if affected. |
| CQ01 × CQ03A | Root README, AGENTS, docs and project overrides vs CP Store sources | **AGENTS/overrides are material** for CQ03A; CQ01 can alter execution constraints without touching CP products | Parallel authoring on disjoint branches is possible; **prefer CQ03A integration first, CQ01 merge last**. If docs merge earlier, stop Store until explicit positive material-impact classification and pack regeneration/rebinding/affected tests. |
| CQ01 × CQ05A | Root README, AGENTS, docs and overrides vs Admin source | **AGENTS/overrides are material** for CQ05A, and CQ01 might alter access/qualification language | Same: isolated work possible, but CQ01 merge last by default; any earlier material write requires controller impact assessment + rebind/revalidation. |
| CQ03A × CQ03B/CQ04 | Store/sqlite overlap | Same SQL owner, schema, revision query; CQ03B/CQ04 depend serially on predecessor and CQ04 requires #549 disposition | **Not parallel**. No CQ03B/04 admission under #580. |
| CQ05A × CQ05B/C / CQ06/07/08 | Admin/server read/route ownership overlaps | Security authority and shared server.ts; future changes depend on prior types/capability boundary | **Not parallel** before successor native gates. |
| #580 × CQ00 #560/#579 | Only metadata under three new pack directories and `preflight/` vs CQ00 scripts/quality + verify/v0.6.1-baseline | Integration may advance on CQ00 merge; material paths for candidate packs include scripts/quality or package data indirectly | **Concurrent preparation only**; CQ00 owns its implementation branch; #580 never edits its pack/branch. Any version HEAD drift remains recorded, not silently rebound. |

## Serial merge + validation sequence
1. Controller independently reviews this metadata PR and R-ARCH decisions; holds PR, no self-merge. Confirm exact changed-files allowlist and no leaf product implementation. Current base `60c442f9cf4e897e16965ba867303ea2f1cae42c` is a generation reference, **not** claim-time authority.
2. CQ00 #560 must actually complete, be reviewed/validated and integrated by controller, then native blocked-by edges for #561/#563/#566 and gates reread. Preparation does not satisfy or relax that dependency.
3. At actual JIT admission read current `version/v0.6.1` SHA/tree, issue/task contract, AGENTS/overrides, and material paths for **each leaf separately**. If candidate base changed, compare exact diffs. Classify `PACK_CURRENT` only on identical exact binding; `PACK_STALE_NONMATERIAL` only with positive material-path evidence and explicit controller decision; otherwise `PACK_STALE_MATERIAL` or `INVALID`, regenerate pack and base_sha. No automatic promotion from this preflight.
4. Approve and dispatch Store/Admin in parallel **only after** R-ARCH-STORE/R-ARCH-ADMIN independent decisions, write set verification, no cross-leaf dependency and separate JIT branches. Never consume an unmerged sibling's source. CQ01 can be authored on its own isolated branch, but merge it last by default when it edits AGENTS/overrides.
5. After first Store/Admin PR passes its own exact HEAD targeted tests + required independent review, controller serially merges to integration. For each other open PR, compare new integration vs its frozen JIT base, classify changed material paths, rebind/retest affected consumers/permission negatives, repeat on **new exact PR HEAD**. No umbrella merge that bypasses review.
6. CQ01 merge is serialized after remaining Store/Admin merge, or controller explicitly declares and records materiality/revalidation for any earlier AGENTS/overrides changes. CQ03B/04 and CQ05B/C are separately admitted only at their own graph positions. CQ11 owns final Linux nonroot, regression, performance, source packaging and release qualifications.

## Gate truth / controller handoff
- **Now:** `CQ01/CQ03A/CQ05A = NOT_ADMITTED`; `READY_DISPATCH=NO`; `TESTS=NOT_RUN`; `LOCAL_LINUX=NOT_RUN`; `PERFORMANCE=NOT_RUN`; `ARCH_REVIEW=NOT_RUN`; `LEAF_REVIEW=NOT_RUN`; `CQ11=NOT_RUN`.
- Exact pinned source/read check was performed through connected GitHub. No local checkout/Node install/SQLite runs, no docs link checker or static lint runner executed for this metadata tree before PR creation. Object/write-set inspection and manifest textual consistency can be run against resulting PR HEAD without upgrading runtime gates.
- Controller to decide: bound classes/errors export graph; exact Admin principal/capability interface, tenant-after-result filtering, CQ01 AGENTS merge order, future CQ00 drift disposition and JIT regeneration.
- No product/source/test/lock/CI/AGENTS/overrides/Issue-body/native DAG edits, no cloud resources, no main merge/release/tag under #580.

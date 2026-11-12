# runx v0.6.3 — Current Release Gates R1

> Status snapshot 2026-11-12. **Not a release authorization, not a substitute for original Product authority or native task receipts.** The documents `VALIDATION.md`, `TASK-DAG.md`, `TASK-PACKS.md`, `PLANNING-STATUS.md` and `PRODUCT-RECONCILIATION.md` are historical **R0 planning snapshots**. Their `DRAFT / NOT FROZEN` and `NOT_RUN` language describes their original creation time and MUST NOT be interpreted as the live status. Their exact blobs remain unmodified to preserve provenance.

## Frozen authority and exact inputs

- Product/version: [#631](https://github.com/kaicreator-mm/runx/issues/631); scoped standard MCP Product [#632](https://github.com/kaicreator-mm/runx/issues/632), Agent [#633](https://github.com/kaicreator-mm/runx/issues/633), image provenance [#634](https://github.com/kaicreator-mm/runx/issues/634). Original Product/L2/DAG freeze: [#644](https://github.com/kaicreator-mm/runx/issues/644). Native graph receipt: [#666](https://github.com/kaicreator-mm/runx/issues/666) (47/47 edges, seven roots, zero cycles).
- Original native tasks #645–#665: **21/21 CLOSED**. These are implementation task states; they do not automatically satisfy #632's full MCP Product acceptance or grant Release.
- Current integrated version baseline **before support PR #859**: `version/v0.6.3@d0981f0e1cdac247b82a0085fb0d85a2cf3c978c`, tree `7b7a831b0e41ba813c0baac85fabc755d669fa1c`. This is an evidence pin, not a promise that the branch will remain there.
- Latest proven Linux **at that version SHA only**: self-hosted Woodpecker [#400 SUCCESS](https://ci.kaicreator.com/repos/29/pipeline/400/1). No GitHub Actions.
- Independent integrated physical [#637 E0–E4 PASS](https://github.com/kaicreator-mm/runx/issues/637#issuecomment-6783720271), source `4b157164f1e501670efb65d16cc7abdd8a9e8426`, sanitized evidence `evidence/i637-e0e4-raw-r2@82e14972`, 186/186 manifest hashes verified. Includes original Cell/private NFS/real Tally + ZCode worker A→B recovery and trusted SSH. **Do not reuse this as evidence of building a newly captured/qualified image through MCP.**
- Support source [#858](https://github.com/kaicreator-mm/runx/issues/858) / [PR #859](https://github.com/kaicreator-mm/runx/pull/859) is at `60f89b52ece9bde0e15b48ba70c91e4955ebf788`, tree `1adae3f02aa089ff8286b67db13b5114af3e46fb` **on the separate unmerged Draft branch**, not the integrated version. Its 2-file R2 pre-effect fix has exact-SHA Windows/native evidence and a distinct read-only reviewer; neither qualifies a newly built VM image nor changes the version CI.
- Final integrated [PR #857](https://github.com/kaicreator-mm/runx/pull/857): **OPEN / DRAFT**, targets main; no main merge, tag, GitHub Release or deployment.

## Incremental R4–R7 support readback (2026-11-12, after R2 baseline)

- **R4 native proved**: PR #859 `a3b6f4abdfea1f5fc8dfe7e30003365d53d1a090` / tree `20fcaec71c51342e0e8c78641ea98add9d3b2c18`; Node 24.21.0 touched syntax **12/12 PASS**, recursive typecheck **15/15 packages PASS**, focused CP **67**, CLI **39 PASS / 2 OS skips**, MCP **9 PASS**; full Windows changed-package regressions CP **1,135**, CLI **299**, MCP **31** PASS (see [R4 native receipt](https://github.com/kaicreator-mm/runx/pull/859#issuecomment-6820607992)). Distinct R4 source review exists; do not apply R4 PASS to later hashes.
- **Latest support candidate**: PR #859 `cb738c9003b3ff4245639b08fefd2c0c47f16ec9` still **DRAFT / unmerged**. New R5 enforces CP-authenticated heartbeat in addition to guest ACK. R6 adds a trusted, fixed-recipe, operator-budgeted `qualified_build` temporary builder + cleanup/UNKNOWN policy. R7 adds a narrow, exact signed-image/CP-lease exception for the new candidate VM/verified Worker identity while retaining normal deployment image allowlists. **R5–R7 Node24 typecheck/native, separate latest-SHA review and new-image physical E3 are NOT yet proven** in the source receipts checked here.
- The R2 rows below are **historical scoped receipts**. Their original bytes/claims remain intact for audit, not the newest branch status. `qualified_build` is now a **source candidate, not physically accepted**. Support source cannot be merged to the version merely because the old R4 tests passed.
- Historical E0–E4 #637 and integrated Linux #400 remain valid for their frozen prior inputs only. The current version branch stays `d0981f0e1cdac247b82a0085fb0d85a2cf3c978c`; no main/tag/release/production authority has been exercised.

## Live gate matrix

| Gate | Verified evidence | Live state / next proof |
| --- | --- | --- |
| Product/L2/DAG | #644 Owner freeze; #666 native 47/47 dependencies | **PASS** for frozen plan |
| Native implementation DAG | #645–#665, 21/21 closed | **PASS** for task closure only |
| Original combined cloud E0–E4 | #637 independent changed-evidence receipt | **PASS** within its exact exercised scope; do not repeat the full paid campaign |
| Integrated Linux baseline | Woodpecker #400 at `d0981f0` | **PASS on old version SHA**; refresh after support merge |
| Standard MCP new image build | #632, #858, [PR #859](https://github.com/kaicreator-mm/runx/pull/859) | **SOURCE CANDIDATE @ cb738c9 / ACCEPTANCE BLOCKED**: R5–R7 provide provisional qualified builder, candidate-VM qualification and verified READY→worker selection; the latest candidate still requires native tests, independent Exact-SHA review, real create→READY→worker, builder cleanup and physical acceptance. R2 safe refusal is historic, not current implementation availability |
| Support source validation | #858 / PR #859 R2 exact `60f89b52`: Node v24.21.0 recursive typecheck EXIT=0, 33 focused CLI tests EXIT=0, `pnpm test:windows` under system Node v26.13.0 EXIT=0, **3,896 passed / 130 platform skips** | **PASS for this unmerged support HEAD only** (receipt PR #859 comment `6807818488`); does NOT cover final integrated version or native Linux CI |
| Independent support review | PR #859 comment `6807914508` at exact `60f89b52` / tree `1adae3f0` | **SOURCE-FIRST REVIEW COMPLETED (bounded)**: P0=0/P1=0/P2=1 mixed-composition race hardening; independent written analysis and focused 33 tests, but **formal GitHub APPROVE not attested**; original Product #632 remains blocked |
| Final Windows deterministic profile | `pnpm -r typecheck` + `pnpm run test:windows` required by #631 | **PENDING** at final post-merge version Exact SHA; old pre-merge Windows PASS does not transfer |
| Final integrated release review | PR #857 + #631 release verdict | **BLOCKED**, requires P0/P1 zero, exact Linux/Windows and Product authority reconciliation |
| Main/tag/release/production | no release authority exercised | **NOT AUTHORIZED / NOT DONE** |

## Remaining bounded critical path

1. **#858 / PR #859:** R4 CP quarantine and MCP READY→Worker plumbing is natively tested on its SHA; R5–R7 implement candidate authenticated-heartbeat, qualified builder and identity exception. First finish actual Node>=24 syntax/typecheck/impacted native suites and repair on **latest** R7 HEAD, then independent exact-SHA review. Do not substitute OCI BuildKit or claim Product PASS on source alone. No cloud spend until the bounded account/cost/cleanup plan is ready.
2. **Reuse exact R2 and R4 receipts** only for unchanged paths. R5–R7 changed native boundaries, so inspect final diff and run only affected Node24/Windows regression, including qualification/candidate image identity and provider cleanup/UNKNOWN negatives. R4 PASS must not be attached to R7 HEAD.
3. Merge support PR into **version only** after qualified review. Run canonical self-hosted Woodpecker Linux profile and final Windows `pnpm -r typecheck` / `pnpm run test:windows` **on the final integrated exact SHA**, recording commands, exit codes and actual test totals.
4. Physically qualify the **new** MCP image-build → immutable READY → fresh Worker/cleanup path under explicitly bounded real cloud budget and account authority. Reuse #637 evidence for unchanged components; do not count PENDING journal output as a completed image build or substitute a fake provider for physical E3.
5. Perform fresh independent exact-SHA integrated Product/security/Release review on [PR #857](https://github.com/kaicreator-mm/runx/pull/857), record P0/P1/P2 and explicit `RELEASE_ELIGIBLE` in #631. Only a qualified release decision can consider main/tag/GitHub Release/deployment.

## Non-blocking follow-ups / interpretation

- Old R0 `DRAFT/NOT_RUN` tables are **historical**, not live qualification. Preserve original blob IDs referenced by the frozen DAG/Task Pack and use this R1 matrix for current status. Do **not** claim that creating this document fixes an outstanding source, CI or physical Product gate.
- Closed issue state-label drift (#637/#650/#655/#658–#665) was normalized in #631 progress receipt. Do not alter historical Task claims to fake fresh completion.
- A generated-unit systemd **255** host-smoke follow-up remains separate from PR #856's source fix and prior product E3. Other accepted #637 P3 backlog is tracked without reclassifying it as release blocking absent fresh evidence.
- Shared cloud campaign approximate CNY 20.38/21 from #637, billing readback `NotAuthorized`: estimate only, **not** a live invoice or permission to spend. Never repeat the full campaign by default.

### Current verdict

`NATIVE_DAG=21/21 CLOSED` · `PRODUCT_E0_E4=#637 PASS (historical scope)` · `SUPPORT_R4_NATIVE=PASS@a3b6f4ab` · `SUPPORT_R5_R7=SOURCE_CANDIDATE@cb738c9` · `SUPPORT_R5_R7_NATIVE_AND_REVIEW=PENDING` · `MCP_NEW_IMAGE_PHYSICAL_E3=PENDING` · `EXACT_FINAL_WINDOWS=PENDING` · `INDEPENDENT_FINAL_RELEASE_REVIEW=PENDING` · `RELEASE_ELIGIBLE=NO`.

Authority: [#631](https://github.com/kaicreator-mm/runx/issues/631) and the cited source Issues/PRs. Update this matrix after exact-head material changes; **this file is a readback, not a competing Product/L2/DAG authority.**

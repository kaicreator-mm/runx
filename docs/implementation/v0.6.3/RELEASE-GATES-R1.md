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

## Live gate matrix

| Gate | Verified evidence | Live state / next proof |
| --- | --- | --- |
| Product/L2/DAG | #644 Owner freeze; #666 native 47/47 dependencies | **PASS** for frozen plan |
| Native implementation DAG | #645–#665, 21/21 closed | **PASS** for task closure only |
| Original combined cloud E0–E4 | #637 independent changed-evidence receipt | **PASS** within its exact exercised scope; do not repeat the full paid campaign |
| Integrated Linux baseline | Woodpecker #400 at `d0981f0` | **PASS on old version SHA**; refresh after support merge |
| Standard MCP new image build | #632, #858, [PR #859](https://github.com/kaicreator-mm/runx/pull/859) | **BLOCKED**: `qualified_build` / trusted VM qualification host still absent. R2 source **prevents** CreateImage before proof capability is composed and forbids READY without fresh-boot/agent/toolchain receipt; real create→READY→worker, builder cleanup and physical acceptance remain unproven |
| Support source validation | #858 / PR #859 R2 exact `60f89b52`: Node v24.21.0 recursive typecheck EXIT=0, 33 focused CLI tests EXIT=0, `pnpm test:windows` under system Node v26.13.0 EXIT=0, **3,896 passed / 130 platform skips** | **PASS for this unmerged support HEAD only** (receipt PR #859 comment `6807818488`); does NOT cover final integrated version or native Linux CI |
| Independent support review | PR #859 comment `6807914508` at exact `60f89b52` / tree `1adae3f0` | **SOURCE-FIRST REVIEW COMPLETED (bounded)**: P0=0/P1=0/P2=1 mixed-composition race hardening; independent written analysis and focused 33 tests, but **formal GitHub APPROVE not attested**; original Product #632 remains blocked |
| Final Windows deterministic profile | `pnpm -r typecheck` + `pnpm run test:windows` required by #631 | **PENDING** at final post-merge version Exact SHA; old pre-merge Windows PASS does not transfer |
| Final integrated release review | PR #857 + #631 release verdict | **BLOCKED**, requires P0/P1 zero, exact Linux/Windows and Product authority reconciliation |
| Main/tag/release/production | no release authority exercised | **NOT AUTHORIZED / NOT DONE** |

## Remaining bounded critical path

1. **#858 / PR #859:** the R2 provider pre-effect and READY publication safety defects are repaired and locally validated at `60f89b52`, but this is **safe unavailability, not Product completion**. Implement an actually composed CP-trusted fresh-boot/agent/toolchain qualification host and `qualified_build` path, plus bounded temporary-builder/snapshot cleanup, with fail-closed restart and ambiguous outcome negatives. Do not substitute the OCI BuildKit host for VM qualification. No new paid cloud effect pending a safe budget/billing boundary.
2. The **R2 support Exact HEAD `60f89b52`** already has native TypeScript/focused/full Windows evidence and a separate source-first review. **Reuse it; do not re-run that same gate merely for status.** A future functional qualification-host change must receive new exact-SHA typecheck/affected tests, fresh independent review and any necessary CI; no prior SHA's PASS transfers to changed code.
3. Merge support PR into **version only** after qualified review. Run canonical self-hosted Woodpecker Linux profile and final Windows `pnpm -r typecheck` / `pnpm run test:windows` **on the final integrated exact SHA**, recording commands, exit codes and actual test totals.
4. Physically qualify the **new** MCP image-build → immutable READY → fresh Worker/cleanup path under explicitly bounded real cloud budget and account authority. Reuse #637 evidence for unchanged components; do not count PENDING journal output as a completed image build or substitute a fake provider for physical E3.
5. Perform fresh independent exact-SHA integrated Product/security/Release review on [PR #857](https://github.com/kaicreator-mm/runx/pull/857), record P0/P1/P2 and explicit `RELEASE_ELIGIBLE` in #631. Only a qualified release decision can consider main/tag/GitHub Release/deployment.

## Non-blocking follow-ups / interpretation

- Old R0 `DRAFT/NOT_RUN` tables are **historical**, not live qualification. Preserve original blob IDs referenced by the frozen DAG/Task Pack and use this R1 matrix for current status. Do **not** claim that creating this document fixes an outstanding source, CI or physical Product gate.
- Closed issue state-label drift (#637/#650/#655/#658–#665) was normalized in #631 progress receipt. Do not alter historical Task claims to fake fresh completion.
- A generated-unit systemd **255** host-smoke follow-up remains separate from PR #856's source fix and prior product E3. Other accepted #637 P3 backlog is tracked without reclassifying it as release blocking absent fresh evidence.
- Shared cloud campaign approximate CNY 20.38/21 from #637, billing readback `NotAuthorized`: estimate only, **not** a live invoice or permission to spend. Never repeat the full campaign by default.

### Current verdict

`NATIVE_DAG=21/21 CLOSED` · `PRODUCT_E0_E4=#637 PASS (bounded scope)` · `SUPPORT_R2_WINDOWS=PASS@60f89b52` · `SUPPORT_R2_SOURCE_REVIEW=COMPLETED (P2=1; formal approve not attested)` · `MCP_NEW_IMAGE_BUILD=BLOCKED` · `EXACT_FINAL_WINDOWS=PENDING` · `INDEPENDENT_FINAL_RELEASE_REVIEW=PENDING` · `RELEASE_ELIGIBLE=NO`.

Authority: [#631](https://github.com/kaicreator-mm/runx/issues/631) and the cited source Issues/PRs. Update this matrix after exact-head material changes; **this file is a readback, not a competing Product/L2/DAG authority.**

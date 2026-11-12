# runx v0.6.3 — Current Release Gates R1

> Readback as of **2026-11-12**. This file is a LIVE status overlay, not Product authority or release authorization. Do not rewrite the immutable original `TASK-DAG.md`, `TASK-PACKS.md`, `VALIDATION.md`, `PLANNING-STATUS.md` or `PRODUCT-RECONCILIATION.md`; their original DRAFT/NOT_RUN content is historically pinned and is **not** the current task state.

## Authority and provenance

- Version/Product: [#631](https://github.com/kaicreator-mm/runx/issues/631), standard MCP [#632](https://github.com/kaicreator-mm/runx/issues/632), Agent [#633](https://github.com/kaicreator-mm/runx/issues/633), provenance [#634](https://github.com/kaicreator-mm/runx/issues/634), original freeze [#644](https://github.com/kaicreator-mm/runx/issues/644), native DAG receipt [#666](https://github.com/kaicreator-mm/runx/issues/666).
- **Original Task DAG: 21/21 CLOSED, 47/47 edges**, seven roots, no cycles. Task closure alone does not certify Product #632 or Release.
- Previous version HEAD `d0981f0e1cdac247b82a0085fb0d85a2cf3c978c`: self-hosted [Woodpecker #400 SUCCESS](https://ci.kaicreator.com/repos/29/pipeline/400/1); only that *historical exact SHA* is green.
- [PR #859](https://github.com/kaicreator-mm/runx/pull/859) merged **only into** `version/v0.6.3` from source exact `640e20286044b4ceb677724b3bd3c0b1b47f1c74` (tree `5b3715423f37e08b53ccb6f737281ab8b861d4e7`) at merge commit `bc315d2e3e32f199dc53bc2b90ec95d7e352babd`. [PR #857](https://github.com/kaicreator-mm/runx/pull/857) remains **OPEN / DRAFT**, targets `main`; main, tag, release and production remain untouched.
- Existing independent cloud [#637 E0–E4 PASS](https://github.com/kaicreator-mm/runx/issues/637#issuecomment-6783720271) on old source `4b157164f1e501670efb65d16cc7abdd8a9e8426`, evidence `evidence/i637-e0e4-raw-r2@82e14972`, 186/186 manifest hashes; this proves Cell/private NFS/Tally/ZCode/SSH exercised there, **NOT** MCP creating a new certified VM image. Reuse only unchanged-scope proof.
- This docs-only PR [#860](https://github.com/kaicreator-mm/runx/pull/860) remains separate/unmerged until the final version gate is reconciled; do not trigger a second Linux CI merely for a status-file change.

## Current gate matrix

| Gate | Current scoped evidence | Status / remaining proof |
| --- | --- | --- |
| Product/L2/DAG | #644 / #666 47/47 | **PASS** original freeze |
| Native root tasks | #645–#665 | **21/21 CLOSED** (implementation only) |
| Prior integrated physical E0–E4 | #637 independent evidence | **PASS historical scope**, not new-image acceptance |
| Prior Linux CI | Woodpecker #400 @ `d0981f0` | **PASS old SHA** |
| R4 support source | [native R4 receipt](https://github.com/kaicreator-mm/runx/pull/859#issuecomment-6820607992) @ `a3b6f4ab` | Node v24.21.0 syntax 12/12, typecheck 15/15, scoped CP 67, CLI 39+2 skips, MCP 9, Windows CP 1135 / CLI 299 / MCP 31 **PASS at R4 only** |
| **R5–R8 final support source** | [native R5–R8 receipt](https://github.com/kaicreator-mm/runx/pull/859#issuecomment-6822525698) @ `640e20286044b4ceb677724b3bd3c0b1b47f1c74` | **PASS source SHA only**: Node v24.21.0 syntax 11/11, typecheck 15/15, scoped CP 61 / CLI 49+2 skips / MCP 9; Windows CP 1140 / CLI 309 / MCP 31 passed |
| Independent source-first review | [R5–R8 review](https://github.com/kaicreator-mm/runx/pull/859#issuecomment-6823148734) + [disposition](https://github.com/kaicreator-mm/runx/pull/859#issuecomment-6823163599) | **P0=0, P1=0, P2=4** at `640e20286044b4ceb677724b3bd3c0b1b47f1c74`; no Product/Release PASS |
| Support integration | PR #859 → `version/v0.6.3` | **MERGED version-only** `bc315d2e3e32f199dc53bc2b90ec95d7e352babd`, not into main |
| **New version Linux CI** | [Woodpecker #401](https://ci.kaicreator.com/repos/29/pipeline/401/1), `ci/woodpecker/push/v06-release-regression` | **PENDING at `bc315d2e3e32f199dc53bc2b90ec95d7e352babd`** when this snapshot was authored; read final status before claiming PASS |
| **Final Windows profile** | `pnpm -r typecheck` + `pnpm run test:windows` | **PENDING at integrated final exact SHA**, prior support-native PASS is not sufficient |
| **MCP newly-built image E3** | Product #632: MCP client create→qualified READY→worker→SSH→release/cleanup | **NOT_RUN / RELEASE BLOCKED**. No physical proof of new-image build/secret hygiene/zero temporary resources |
| Final integration Review | #857 / #631, after actual exact Linux/Windows and E3 | **PENDING**, `RELEASE_ELIGIBLE=NO` |
| main / tag / GitHub Release / production | no authorization exercised | **NOT DONE**, no GitHub Actions |

## Four accepted P2 findings: follow-ups and E3 fence

1. **Guest ACK is not cryptographic capability evidence.** R5 also requires CP-authenticated lease/epoch/last_seen heartbeat. For physical E3, independently inspect capability health and use authenticated agent-task checks; a freshly written NFS ACK alone is insufficient.
2. **Fixed-recipe builder scrub has no full quiescence/cleanliness proof.** Physical E3 MUST use a throwaway nonproduction Cell; after the builder has been *provider-confirmed destroyed*, cold-boot the captured image in a distinct private quarantine VM, prove SSH host keys were regenerated (and differ), no long-lived agent tokens/SSH secrets, unexpected files, persistence units or listeners, and private-network policy. A guest READY_MARKER or provider AVAILABLE is insufficient. Any failure blocks further paid builds and release.
3. **Six negative-coverage gaps:** prior Released/Failed builder lease, qualified RUNNING restart without image id, qualified CAS loser, real spot-offer budget-split filters, provider `failed` cleanup, cleanup polling exhaustion. Implement only if changed-product/physical scope actually needs the tests; keep the underlying P2s visible, do not silently mark them passed.
4. **Strict image system disk equality** can reject provider-normalized sizes (fail-closed). No relaxation without trusted backend-specific fact and negative regression.

## Bounded remaining critical path

1. Observe exact integrated `bc315d2e3e32f199dc53bc2b90ec95d7e352babd` [Woodpecker #401](https://ci.kaicreator.com/repos/29/pipeline/401/1). If red, **repair and validate in the original Writer source/Version lane**, then re-pin the new SHA. Avoid blind re-run.
2. Run final **Windows** recursive typecheck and deterministic profile at the **latest integrated exact SHA**, reusing R5–R8 native results where identical but not relabeling them as version-integrated proof.
3. Plan **ONE new incremental nonproduction E3** for the standard MCP client `initialize → tools/list → image_build_create(qualified_build) → image_build_status(SUCCEEDED/READY) → worker_create(image_build_request_key) → real readiness → ssh_info/SSH → release → provider census`. Include the P2 scrub/keys/persistence checks above, provider-confirmed builder + quarantine VM deletion, immutable image retention and no orphan firewall/security rules. Allow no second paid attempt without examining the first result. Cloud spend requires a demonstrable account/offer/billing ceiling; previous campaign estimate CNY20.38/CNY21 with billing `NotAuthorized` is **not** a fresh budget or invoice. Code's operator budget is capped at 20 CNY for one request, but this does **not** authorize any new spend.
4. After E3 passes (or accurately blocks), update this document to the new exact SHA and merge the **docs-only** PR #860 into version once. The docs merge itself changes the version SHA: run only the necessary final exact-head checks; preserve prior proof on unchanged source blobs.
5. Final distinct Source-First integrated #857 review (including P2 disposition, exact Windows/Linux/E3, Product L2 reconciliation), explicit #631 Release eligibility. **Only then** consider main, tag, GitHub Release or production; no autopilot promotion.

### Current verdict

`ORIGINAL_DAG=21/21` · `OLD_E3=#637_PASS` · `R5_R8_NATIVE=PASS@640e2028` · `R5_R8_REVIEW=P0_0_P1_0_P2_4` · `VERSION_SOURCE_INTEGRATED=bc315d2e3e32f199dc53bc2b90ec95d7e352babd` · `VERSION_LINUX_CI=PENDING_PIPELINE_401` · `INTEGRATED_WINDOWS=PENDING` · `NEW_MCP_IMAGE_E3=NOT_RUN` · `RELEASE_ELIGIBLE=NO`.

All status statements are SHA-scoped. This document never overwrites frozen Task DAG receipts or independently grants Product/Release qualification.

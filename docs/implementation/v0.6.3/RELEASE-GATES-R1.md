# runx v0.6.3 — Current Release Gates R1

> Readback 2026-11-13. **Release is HOLD until independent acceptance and cloud snapshot reconciliation.** This is a current-status overlay, NOT a new Product/L2/DAG authority and NOT authorization to merge main, tag, release, or deploy. The original R0 `TASK-DAG.md`, `TASK-PACKS.md`, `VALIDATION.md`, `PLANNING-STATUS.md`, `PRODUCT-RECONCILIATION.md` are intentionally immutable historical evidence; their old DRAFT/NOT_RUN labels must not be misread as today's task states.

## Immutable scope and evidence anchors

- Product/version [#631](https://github.com/kaicreator-mm/runx/issues/631), standard MCP [#632](https://github.com/kaicreator-mm/runx/issues/632), Agent #633, image #634. Original Product/L2/DAG freeze [#644](https://github.com/kaicreator-mm/runx/issues/644), native DAG [#666](https://github.com/kaicreator-mm/runx/issues/666): **21/21 tasks CLOSED**, 47/47 dependency edges, no cycles. This is implementation completion, not independent release qualification.
- Prior combined physical E0–E4 [#637 independent PASS](https://github.com/kaicreator-mm/runx/issues/637#issuecomment-6783720271) at source `4b157164f1e501670efb65d16cc7abdd8a9e8426`, `evidence/i637-e0e4-raw-r2@82e14972`, 186/186 manifest pins. Reuse private Cell, NFS, official ZCode, Tally A→B recovery, CP-trusted SSH and cleanup receipts for their unchanged scope. This is not evidence of NEW MCP image generation.
- Source [PR #859](https://github.com/kaicreator-mm/runx/pull/859) HEAD `640e20286044b4ceb677724b3bd3c0b1b47f1c74` merged **version-only** at `bc315d2e3e32f199dc53bc2b90ec95d7e352babd` (Woodpecker #401 SUCCESS).
- Six actual physical-composition defects were fixed in version-only PRs [#861](https://github.com/kaicreator-mm/runx/pull/861) through [#866](https://github.com/kaicreator-mm/runx/pull/866). Latest **`version/v0.6.3@95bf409c39557a2817c78ebad518359c81c55b07`**, tree `25ad61afacd2547b8915d7443ebea50536798edc`, is the subject of [PR #857](https://github.com/kaicreator-mm/runx/pull/857) (**OPEN/DRAFT, targets main**). The only source changes since the #859 integration are the six merged, test-covered real-environment repairs.
- New raw R9 E3 evidence Git branch: `evidence/i863-r9-raw-r1@6a1fa1bc4b8696ddb9ec8a21730b871caf7f46c8`, `MANIFEST.md`, `SHA256SUMS`, `events-driver.ndjson` (351 parseable JSON lines), `r5-receipt.json`, raw Cell-side compressed archive and executed drivers. Builder summary [#858 comment 6839273275](https://github.com/kaicreator-mm/runx/issues/858#issuecomment-6839273275). **Builder executed, NOT independently signed.**

## Exact-SHA gate matrix

| Gate | Pin / evidence | Status |
| --- | --- | --- |
| Original Task DAG | #644 / #666 | **PASS 21/21, 47/47** |
| Prior Product E0–E4 | #637 independent E3 | **PASS historically**, unchanged-scope only |
| Support R5–R8 native | `640e2028`, [native receipt](https://github.com/kaicreator-mm/runx/pull/859#issuecomment-6822525698) | Node24 syntax, 15/15 packages typecheck, changed CP/CLI/MCP Windows **PASS** at its own SHA |
| Support Source-First | `640e2028`, [independent review](https://github.com/kaicreator-mm/runx/pull/859#issuecomment-6823148734) | P0=0, P1=0, P2=4, no physical Product PASS |
| Version integrated + six physical repairs | PR #859 + PRs #861–#866 → `95bf409c39557a2817c78ebad518359c81c55b07` | **MERGED ONLY to version**, not main |
| Final self-hosted Linux | [Woodpecker #409](https://ci.kaicreator.com/repos/29/pipeline/409/1) `ci/woodpecker/push/v06-release-regression` | **SUCCESS on exact `95bf409c39557a2817c78ebad518359c81c55b07`**; #407 was clone transient, #408 wall-clock rerun, #409 definitive green |
| Final Windows integrated | Node v24.21.0, `pnpm -r typecheck`, `pnpm run test:windows`, #858 E3 receipt | **PASS at `95bf409c39557a2817c78ebad518359c81c55b07`**, 3,926 passed, 130 platform skips, 0 failed |
| Real MCP new image | official SDK 13 tools, qualified_build → image READY → new Worker with pinned revision → trusted strict SSH → release | **BUILDER EXECUTED at `95bf409c39557a2817c78ebad518359c81c55b07`, INDEPENDENT REVIEW PENDING** |
| Real E3 secure image/cleanup | [Git raw R9 archive](https://github.com/kaicreator-mm/runx/tree/6a1fa1bc4b8696ddb9ec8a21730b871caf7f46c8/evidence/i863-r9-raw-r1) + live census | **MATERIAL RESIDUE QUESTION** below; do not sign ZERO_RESIDUE |
| Independent original #632 Product acceptance | source-first reviewer, primary raw E3 evidence, P2s, provider census | **PENDING**, no automatic PASS |
| Final distinct PR #857 review | exact version HEAD, product/CI/Windows/privacy/cleanup | **PENDING**, `RELEASE_ELIGIBLE=NO` |
| main, Tag, GitHub Release, production | no qualified Release verdict | **NOT DONE**, GH Actions not used |

## Fresh raw-evidence discrepancy: orphan snapshot

The original R9 Builder reports zero **temporary VM/EIP/ingress** residue and the logs substantiate these scopes. However the **actual** `events-driver.ndjson` `final-census` at **2026-11-12T23:25:29Z** lists two fresh ECS snapshots:

1. `s-t4ndh2y00hy5rmrivdmf` from the successfully qualified builder image `m-t4ndh2y00hy5rmrmp2wr`. Keep as intentionally retained Product image backing, cost estimated ~CNY0.02/day, until an explicit retention/deletion disposition.
2. **`s-t4nb4a0xvq6bbo63etur`** from an earlier failed attempt's image. The related image `m-t4nb4a0xvq6bbo64avsx` was `orphan-image-deleted confirmed_absent=true` at 20:47:23Z, but this snapshot **still appears** in a real `DescribeSnapshots` call at 23:25:29Z. Builder cost receipt does not account for this second snapshot. This is a P1 **release/cost acceptance** cleanup-evidence blocker, not a proven actual invoice (BSS billing API is `NotAuthorized`).

Required **one narrow provider-side reconciliation**: in the same nonproduction account and `ap-southeast-1`, read back both snapshots/images and associations. If the old snapshot still exists and is unreferenced, delete **only** `s-t4nb4a0xvq6bbo63etur` without Force, then read back until `NOT_FOUND`. Never touch the retained qualified image/snapshot. If permissions/ownership or association are ambiguous, record `SNAPSHOT_CLEANUP_BLOCKED`, not PASS. Record billable retention separately. [Independent findings](https://github.com/kaicreator-mm/runx/issues/858#issuecomment-6839499451). No new VM or paid E3 rerun is required.

## Physical chain evidence and remaining P2 dispositions

- Real MCP used the **same** CP-owned loopback listener, 13 tools via SDK client; one budget-pinned `qualified_build` journal wrote source identity before CreateImage, Provider Available, **builder deletion before candidate quarantine fresh boot**, CP-authenticated lease/epoch heartbeat, READY immutable `mcp-3bc138a860134bc11016b861` inactive. The provider-image visibility window caused an actual `OUTCOME_UNKNOWN`, followed by same-image-id restart recovery to SUCCEEDED; no duplicate CreateImage in successful chain.
- `worker_create.image_build_request_key` pinned new image ID, not active default; raw `consumer-one-shot-r4g exit=0` shows `strict_login=true`, `tamper_refused=true`, `inspection_done=true`; worker released, provider ABSENT; Cell returned to Stopped. Authenticated SSH host key and anti-tamper are evidenced in the Cell-side archive.
- Four scoped R5–R8 P2 items are *not* silently passed: (1) guest-authored NFS ACK capability content versus genuine CP-authenticated heartbeat, (2) fixed recipe/secret scrub and no full guest-quiescence proof (physical inspection is compensating evidence, not cryptographic cleanliness), (3) six named negative-test coverage gaps, (4) provider system-disk exact equality brittleness (fail-closed).
- R9 Builder estimated **CNY1.53** short-run spend (instance-time×published prices), separate from ongoing retained image/snapshot charges. Official billing readback was `NotAuthorized`, not an audited invoice. No new paid attempt is justified merely to repeat green functional checks.

## Remaining bounded path

1. Close the **one orphan snapshot** issue by real provider readback and, if unreferenced, one minimal cleanup; post sanitized proof under #858/#632/#631. Retained qualified image/snapshot are explicitly billable or should receive a separate retention decision.
2. Different source-first Product reviewer adjudicates #632 from raw R9 evidence + final six repair diffs, the four P2s and clean-image proof. Never assume the Builder's success headline is independent PASS.
3. Update this Gate snapshot with any new exact SHA and independent verdict; merge this **docs-only** PR #860 to `version/v0.6.3` once factual gates are accepted, minimizing useless extra CI iterations. Doc-only merge does not justify re-running physical E3; record source-blob equivalence and whatever final exact-head CI is mandatory.
4. Distinct independent #857 version review + final #631 Release verdict. Until all acceptance gates hold, **no main merge, tag, GitHub Release, production deployment, or GH Actions**.

### Verdict

`ORIGINAL_DAG=21/21` · `LINUX=PASS#409@95bf409c` · `WINDOWS=PASS@95bf409c` · `MCP_NEW_IMAGE_E3=BUILDER_EXECUTED` · `ZERO_ORPHAN_SNAPSHOTS=UNVERIFIED` · `PRODUCT_REVIEW=PENDING` · `RELEASE_ELIGIBLE=NO`.

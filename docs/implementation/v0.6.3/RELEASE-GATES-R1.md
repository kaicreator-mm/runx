# runx v0.6.3 — Current Release Gates R1

> Readback 2026-11-13, before docs-only PR #860 merges: **Product #632 independently accepted; support #858 completed; final version PR #857 still requires separate release review.** This is a current-status overlay, NOT new Product/L2/DAG authority or automatic permission for main/tag/GitHub Release/prod deployment. Original R0 Task DAG and validation snapshots remain immutable.

## Immutable scope and evidence anchors

- Product/version [#631](https://github.com/kaicreator-mm/runx/issues/631), standard MCP [#632](https://github.com/kaicreator-mm/runx/issues/632), Agent #633, image #634. Original Product/L2/DAG freeze [#644](https://github.com/kaicreator-mm/runx/issues/644), native DAG [#666](https://github.com/kaicreator-mm/runx/issues/666): **21/21 tasks CLOSED**, 47/47 dependency edges, no cycles. This is implementation completion, not independent release qualification.
- Prior combined physical E0–E4 [#637 independent PASS](https://github.com/kaicreator-mm/runx/issues/637#issuecomment-6783720271) at source `4b157164f1e501670efb65d16cc7abdd8a9e8426`, `evidence/i637-e0e4-raw-r2@82e14972`, 186/186 manifest pins. Reuse private Cell, NFS, official ZCode, Tally A→B recovery, CP-trusted SSH and cleanup receipts for their unchanged scope. This is not evidence of NEW MCP image generation.
- Source [PR #859](https://github.com/kaicreator-mm/runx/pull/859) HEAD `640e20286044b4ceb677724b3bd3c0b1b47f1c74` merged **version-only** at `bc315d2e3e32f199dc53bc2b90ec95d7e352babd` (Woodpecker #401 SUCCESS).
- Six actual physical-composition defects were fixed in version-only PRs [#861](https://github.com/kaicreator-mm/runx/pull/861) through [#866](https://github.com/kaicreator-mm/runx/pull/866). Latest **`version/v0.6.3@95bf409c39557a2817c78ebad518359c81c55b07`**, tree `25ad61afacd2547b8915d7443ebea50536798edc`, is the subject of [PR #857](https://github.com/kaicreator-mm/runx/pull/857) (**OPEN/DRAFT, targets main**). The only source changes since the #859 integration are the six merged, test-covered real-environment repairs.
- Real R9 new-image MCP E3 evidence is Git `evidence/i863-r9-raw-r1@6a1fa1bc4b8696ddb9ec8a21730b871caf7f46c8` (SHA256SUMS 16/16 verified; events 351/351 valid JSON), followed by R10 `evidence/i863-r10-snapshot-closeout@3f55efb930514a47b75f09672419392b52905297`. Independent [R10 Product Review](https://github.com/kaicreator-mm/runx/issues/858#issuecomment-6840817692) examined unpacked Cell logs, independently queried provider and graded E3 PASS, P0=0/P1=0, remaining P2 nonblocking. #858/#632 both CLOSED.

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
| Real MCP new image | Official SDK 13 tools; qualified_build → READY → new pinned Worker → trusted strict SSH → release | **PASS**, independently reviewed from R9 primary evidence and R10 provider readback at exact source SHA |
| Real E3 image/cleanup | [R10 independent Product Review](https://github.com/kaicreator-mm/runx/issues/858#issuecomment-6840817692) | **PASS** — orphan snapshot was deleted and independently rechecked NOT_FOUND, 17→16 count; only protected qualified image/snapshot deliberately retained |
| Independent original #632 Product acceptance | [#632 final acceptance](https://github.com/kaicreator-mm/runx/issues/632#issuecomment-6840887641) + #858 R10 review | **ACCEPTED, CLOSED**; P0=0, P1=0, P2 hardening nonblocking |
| Final distinct PR #857 review | exact version HEAD, Product #631, CI, Windows, E3, P2 | **PENDING**, release verdict not yet signed at docs-integrated final SHA |
| main, Tag, GitHub Release, production | no qualified Release verdict | **NOT DONE**, GH Actions not used |

## R10 cleanup discrepancy — resolved and independently accepted

Original R9 full-region snapshot census exposed an extra unaccounted `s-t4nb4a0xvq6bbo63etur` from a deleted incident image. R10 read-only provider check found `usage=none`; a fresh six-condition gate allowed one non-force `DeleteSnapshot` (RequestId `01A1D265-BF28-3FAA-876C-4860924E5A50` at 2026-11-13T00:54:17Z); provider confirmed NOT_FOUND 10 seconds later. Independent Reviewer then queried the same account at 01:08:28Z and confirmed NOT_FOUND again and the retained image/snapshot intact. **The prior P1 is CLOSED.** [Primary closeout](https://github.com/kaicreator-mm/runx/issues/858#issuecomment-6840580329). No E3 rerun or VM creation.

## Qualified Product E3 and bounded P2 carry-forward

- Real MCP used the **same** CP-owned loopback listener, 13 tools via SDK client; one budget-pinned `qualified_build` journal wrote source identity before CreateImage, Provider Available, **builder deletion before candidate quarantine fresh boot**, CP-authenticated lease/epoch heartbeat, READY immutable `mcp-3bc138a860134bc11016b861` inactive. The provider-image visibility window caused an actual `OUTCOME_UNKNOWN`, followed by same-image-id restart recovery to SUCCEEDED; no duplicate CreateImage in successful chain.
- `worker_create.image_build_request_key` pinned new image ID, not active default; raw `consumer-one-shot-r4g exit=0` shows `strict_login=true`, `tamper_refused=true`, `inspection_done=true`; worker released, provider ABSENT; Cell returned to Stopped. Authenticated SSH host key and anti-tamper are evidenced in the Cell-side archive.
- The four R5–R8 P2s (guest-authored ACK versus CP-authenticated heartbeat, scrub/quiescence hardening, six negative coverage gaps, strict system-disk equality) remain explicitly tracked as **nonblocking hardening**, because the real R9 physical compensating checks were independently inspected. R10 reviewer added two evidence-hygiene P2s (missing literal EXIT= console marker; post-delete outcome predicate presence versus explicit usage=image). These are follow-up debt, not falsely marked fixed.
- R9 incremental cost is estimated CNY 1.53; R10 old-orphan storage ≤CNY 0.02 derived, not invoiced (BSS NotAuthorized). Protected qualified image `m-t4ndh2y00hy5rmrmp2wr` and backing snapshot `s-t4ndh2y00hy5rmrivdmf` are **deliberately retained** (~CNY 0.02/day) through evidence/release adjudication, with separate post-release retention decision; no other R9 temporary resources remain.

## Remaining bounded critical path

1. **Complete in this sequence:** bring docs PR #860 current (this commit), independently review docs-only diff, then merge **version-only**. No source changes, no physical E3 repeat.
2. Re-pin the new exact version HEAD after docs merge; check Woodpecker status and preserve the prior **source-equal** Windows 3926 PASS / R9 E3 evidence rather than re-running unchanged source paths.
3. Complete a fresh independent **full-version** Source-First review on PR #857 against original #631/L2, latest exact HEAD/Tree/CI, #632 Product acceptance, all six real-environment source repairs, four bounded P2s, docs and retained nonproduction image cost. Write explicit VERSION_SOURCE_AND_PRODUCT_QUALIFIED and RELEASE_ELIGIBLE with P0/P1/P2.
4. Only after that final version review passes, perform authorized release actions (main integration/tag/release as appropriate); keep production deployment separate. Close #631 when actual release completion receipts exist. No GitHub Actions.

### Verdict

`ORIGINAL_DAG=21/21` · `LINUX=PASS#409@95bf409c` · `WINDOWS=PASS@95bf409c` · `PRODUCT_632=ACCEPTED_CLOSED` · `SUPPORT_858=CLOSED` · `E3_INDEPENDENT=PASS` · `ORPHAN_SNAPSHOT=DELETED_CONFIRMED` · `FULL_VERSION_REVIEW=PENDING` · `FINAL_RELEASE=HOLD`.

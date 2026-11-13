# evidence/i863-r10-snapshot-closeout — RUNX_V063_R10 orphan snapshot P1 closeout (raw evidence)

Task lane: #858 R10 P1 closeout (parents #632 / #631; PR #857 release review chain).
Exact version HEAD under test: `95bf409c39557a2817c78ebad518359c81c55b07` (version/v0.6.3, UNCHANGED — this closeout is zero-diff to product source; evidence branch only).
Raw base evidence audited by R10: `evidence/i863-r9-raw-r1@6a1fa1bc4b8696ddb9ec8a21730b871caf7f46c8`.
Executed: 2026-11-13T00:45:00Z..00:54:27Z, account/region: same nonproduction lane as R9, `ap-southeast-1`, credentials ONLY from `ALIBABA_CLOUD_ACCESS_KEY_*` env (prefix `LTAI5t****`).

## What this closes

R10 review (#858 comment 2026-11-12T23:57:02Z) found the R9 final census contained TWO snapshots: the intentionally retained qualified pair (`m-t4ndh2y00hy5rmrmp2wr` + backing `s-t4ndh2y00hy5rmrivdmf`) plus an unaccounted `s-t4nb4a0xvq6bbo63etur` — the backing snapshot of the incident-orphan image `m-t4nb4a0xvq6bbo64avsx` (first qualified_build attempt, journal wiped by the R9 r2 `rm -rf` operator error; image deleted 2026-11-12T20:47:23Z but its snapshot retained by Aliyun DeleteImage semantics).

## Actions taken (two scripts, both included under `drivers/`)

1. **Phase A — READ-ONLY verification** (`drivers/read-only-verify.mjs`, exit 0): full-region `DescribeSnapshots` (17 snapshots), targeted `DescribeImages` for both image IDs, self-owned image census (6), full-region `DescribeInstances` (only the Stopped Cell). Result: orphan snapshot still present, `status=accomplished`, **`usage=none`** (provider-authoritative: referenced by NO image and NO disk), source instance absent, deleted image NOT_FOUND, qualified pair intact and identity-matched to R9 evidence.
2. **Phase B — gated single deletion** (`drivers/delete-orphan-snapshot.mjs`, exit 0): re-derived all six gate conditions from FRESH readback (case-insensitive `usage=none`), then ONE `DeleteSnapshot` for `s-t4nb4a0xvq6bbo63etur` ONLY (no Force parameter exists / none passed; RequestId `01A1D265-BF28-3FAA-876C-4860924E5A50` at 00:54:17.160Z), polled to **NOT_FOUND** at 00:54:27.269Z, then protection re-check: qualified image still `Available`, its snapshot still `usage=image`, region snapshot count 17→16 (delta exactly −1).

## Cost attribution (derived; billing API NotAuthorized per R9 re-probe)

Orphan lifetime 2026-11-12T18:55:34Z → 2026-11-13T00:54:17Z (5h58m43s), 5 GiB standard snapshot, campaign = #632 R9 i863 first build attempt (op `rop-622858f4…`, request key `r863-qb-33e2207f6f54149d`, builder lease `lease-eb4ec764…`, instance `i-t4nb4a0xvq6bbo67it1c`). Derived ≈ USD 0.0007 (doc-example unit price USD 0.0173/GiB·mo; conservative upper bound USD 0.05/GiB·mo → ≈ CNY 0.015). Bounded ≤ CNY 0.02 either way.

## Files

| file | content |
|---| ---|
| `events.ndjson` | incremental driver journal, one JSON line per step (append-only, no secrets) |
| `r10-receipt.json` | machine-readable closeout receipt (API results, gates, timestamps, cost, protections, incidents) |
| `drivers/read-only-verify.mjs` | Phase A script as executed |
| `drivers/delete-orphan-snapshot.mjs` | Phase B script as executed |
| `phase-a-result.json` / `phase-b-result.json` | script-emitted summaries |
| `phase-a-console.log` / `phase-b-console.log` | raw console output incl. `EXIT=` capture |

## Disclosed incidents (honest reporting)

- `scripts/smoke-aliyun.cjs` could not run in the read-only main worktree (`MODULE_NOT_FOUND @alicloud/ecs20140526`; deps not installed by policy). Credential presence/prefix confirmed anyway; the R9-lane dependency-free RPC V1 helper (`_tmp/i637-e3/aliyun.mjs`, credentials from env only) was used — the same call path the R9 evidence drivers used.
- Phase A summary printed `delete_gate=BLOCKED` from a case-sensitivity bug (`'None'` literal vs API-returned `'none'`). Provider facts were unambiguous; Phase B re-derived the gate from fresh readback (case-insensitive) with all six conditions true before any mutation. No decision ever relied on cached state.

## Explicitly NOT done

No new cloud resources, no VM/Cell start, no E3 rerun, no Force, no deletion of or change to the qualified image `m-t4ndh2y00hy5rmrmp2wr` / snapshot `s-t4ndh2y00hy5rmrivdmf` (intentional billable retention ≈ CNY 0.02/day pair, pending separate release-policy adjudication), no main/tag/release/production effect, no GitHub Actions. **Builder does NOT sign Release PASS** — handed to a fresh independent Product Reviewer per R10 instruction #4.

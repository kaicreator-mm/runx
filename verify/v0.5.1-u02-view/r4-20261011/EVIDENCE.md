# U02 EVIDENCE — v0.5.1-u02-view r4-20261011 (#265 R4 rework on PR #267)

## Identity

```ini
TASK_ID=U02
ISSUE=265
PR=267 (same branch, append-only commits; no force-push, no new PR)
BRANCH=task/v0.5.1-u02-265
BASE=version/v0.5.1
JIT_VERSION_BASE=version/v0.5.1@d96f40438f3ff18f3f1a5715020942a806405a34
FIX_BEFORE_HEAD=fec22b41f04a45a25ac117f33c644e28594096cd  (== live PR #267 head reviewed in #289)
WORKTREE=C:\xDev\kAiCreator\runx\runx-i265-r4
R4_CLAIM=issuecomment-6105412365 (session zcode-r4-u02-20261011-mainpar, exclusive)
SOURCE_REVIEW=#289 (terminal 6105225611): CHANGES_REQUIRED P0=0 P1=1 F289-01, P2=2 F289-02 F289-03
CONTROLLER_ADMISSION=CONTROLLER U02 R4 REWORK comment on #265 (ONE_NEW_R4_CLAIM=AUTHORIZED)
MERGE=NOT_PERFORMED (CONTROLLER_ONLY_AFTER_FRESH_EXACT_HEAD_REVIEW)
```

A commit cannot embed its own hash: the exact final branch HEAD sha and tree
sha are published in the issue #265 R4 terminal comment (verifiable with
`git rev-parse HEAD` / `git rev-parse HEAD^{tree}` on `task/v0.5.1-u02-265`).
Source/test blob SHAs of the final committed bytes are listed below.

## Changed paths (exactly the exclusive write set)

```text
M packages/admin/src/ui/console-observations.ts
M packages/admin/test/console-observations.test.ts
A verify/v0.5.1-u02-view/r4-20261011/EVIDENCE.md
A verify/v0.5.1-u02-view/r4-20261011/F289-03-CORRECTION.md
A verify/v0.5.1-u02-view/r4-20261011/COMMITTED-BYTES-VERIFICATION.md
A verify/v0.5.1-u02-view/r4-20261011/RUN-LOG.md
A verify/v0.5.1-u02-view/r4-20261011/SHA256SUMS
A verify/v0.5.1-u02-view/r4-20261011/raw/fail-first-red.out.txt
A verify/v0.5.1-u02-view/r4-20261011/raw/test-green.out.txt
A verify/v0.5.1-u02-view/r4-20261011/raw/typecheck.out.txt
```

No `server.ts`, no `pages.ts`/nav, no `ui/environment-pages.ts`, no
control-plane source, no CP resource APIs, no frozen S0/Product/L2 files, no
`pnpm-lock.yaml` (verified unchanged after `pnpm install --frozen-lockfile`),
no W01 integration code. r1/r2/r3 evidence directories untouched (F289-03 is
corrected by honest record here, not by history rewrite).

## Findings closed

- **F289-01 (P1)**: `timestampTrust` now judges a PRESENT stamp's
  parseability BEFORE any freshness short-circuit and fails a FUTURE stamp
  closed even with NO declared window (real wall clock is the remaining
  reference; it can only reduce trust). Missing stamps keep call-site
  semantics (authorized no-window current observations may stay KNOWN);
  malformed stamps are untrusted on every path. 7 new RED→GREEN oracles:
  probe / provider KNOWN promotion / generic read / job summary with future
  stamps and no window; relative real-clock boundary now+60s UNKNOWN,
  now-60s KNOWN; malformed-no-window on generic and empty-read paths.
- **F289-02 (P2)**: job `by_state` keys are the bounded frozen CP job-state
  taxonomy (non-enum/missing states fold into the fixed `other` bucket,
  counts preserved); every projected map key passes `sanitizeProjectedKey`
  at the single output boundary (`token=…`-shaped keys → `[REDACTED_KEY]`,
  bare field names like `api_key` survive with `[REDACTED]` values). Canary
  tests assert the `U02_CANARY` string appears in NO output key or value
  (review oracle `by_state["token=U02_CANARY_key"]`, plus by_kind and
  direct-scrubber oracles).
- **F289-03 (P2)**: r1 manifest mismatch acknowledged and corrected by
  honest record (history untouched): r1 committed bytes hash to
  `06234a22c331c0c18b03475fee3d042d0850de6b9132aba122fef205fdeac581`
  (blob `65b20be3881081891f9afc3dc9ddada4813fb579`), not the recorded
  `d6cbd47b…`; see F289-03-CORRECTION.md. r2 5/5 and r3 5/5 manifest
  matches re-verified and preserved. The r4 manifest is generated last from
  final bytes and re-verified post-commit/post-push.
- **W01 handoff retained**: `REUSE_OWNER_PROVENANCE_W01_GATE` contract
  export unchanged — W01 must later authenticate tenant + telemetry owner
  before KNOWN reuse metrics are treated as owner-proven; no fake KNOWN
  from caller-declared provenance.

## Fail-first → green tallies

```ini
BASELINE fec22b4 = 207 passed / 4 skipped (211), EXIT=0
RED     (source untouched) = 11 failed / 210 passed / 4 skipped (225), EXIT=1  (7 F289-01 + 4 F289-02, zero pre-existing failures)
GREEN   (final bytes)      = 221 passed / 4 skipped (225), EXIT=0; focused 95/95
FLAKE_RECHECK              = 3 further full-suite runs, all EXIT=0, identical tallies
TYPECHECK                  = pnpm --filter @ecf/admin typecheck EXIT=0; pnpm -r typecheck EXIT=0
LOCKFILE                   = pnpm-lock.yaml unchanged (frozen install)
```

## Git blob SHAs of touched source/test files (final committed bytes)

```text
25f9dea0c58bac1442efe97d7aee1dcbefe990ca  packages/admin/src/ui/console-observations.ts
5cdadfd9635ea5581d5a21cb0ef8aea10ae5cc9b  packages/admin/test/console-observations.test.ts
```

## Unproven / out of scope (unchanged from r3)

- Q02 browser E3 remains NOT_RUN (separate node).
- W01 integration (authenticating tenant + telemetry owner) remains a W01
  gate; this leaf still performs no I/O and claims no owner authenticity.

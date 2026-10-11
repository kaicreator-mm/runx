# U02 RUN-LOG — r5-20261011 (LOCAL R5 rework, session zcode-u02-r5-20261011-fixpar)

Chronological record of the R5 rework run in `runx-i265-r4`
(branch `task/v0.5.1-u02-265`, PR #267, base `version/v0.5.1`). All times are
local wall-clock on 2026-10-11; all command exit codes are recorded verbatim.

## §1 JIT context (before any write)

- `git -C C:/xDev/kAiCreator/runx/main fetch --quiet origin` → EXIT=0.
- Worktree `runx-i265-r4`: HEAD `c3fa9a2ed10adf6a32abb17ed681493b1e4fa468`
  == EXPECTED_PR_HEAD == `git ls-remote origin task/v0.5.1-u02-265`;
  `git status --porcelain` → empty (clean).
- Issue #265 comments re-read live: the newest comment at claim time was the
  Controller EXACT-HEAD RENEWED FIX ADMISSION (2026-10-11T05:48:37Z); NO
  LOCAL_REWORK_CLAIM existed after it. Review #296 terminal re-read: PASS
  with bounded P2-1 (r1 manifest residue) + P2-2 (half-declared-window
  fail-open) + P2-3 (W01 gate, NOT this issue's to close).
- `LOCAL_REWORK_CLAIM` posted → issuecomment-6106081210 (before any source
  write; body file `C:\xDev\kAiCreator\_tmp\i265-r5\claim.md`).

## §2 Dependencies + baseline

- node v24.21.0 / pnpm 10.15.1. `node_modules` already present in the
  worktree (no install needed, no lockfile touch: `pnpm-lock.yaml` never
  appears in `git status`). Pre-edit green baseline = the r4 terminal state
  (221 passed / 4 skipped, typecheck 0), independently confirmed by the #296
  reviewer at this exact head.

## §3 Fail-first RED (source module untouched)

- 13 new tests appended to `packages/admin/test/console-observations.test.ts`
  ONLY, in one describe `F296-P2-2: a half-declared freshness window
  (maxAgeSeconds without now) fails closed` (header oracle list extended):
  - 10 expected-RED oracles: review oracle (probe, far-past stamp +
    `maxAgeSeconds: 60`, no `now` → UNKNOWN, never KNOWN/healthy);
    real-clock relative probe (now−3h with maxAge 60 → UNKNOWN, neither
    KNOWN nor STALE — no trusted reference to judge staleness); job summary
    (no counts disclosed); verified empty job read (UNKNOWN, not EMPTY);
    provider live verification; compute cost (no price disclosed); node
    images; runtime revision detail; symmetric `now`-without-`maxAgeSeconds`
    on probe + jobs (both-or-neither); expiry-not-silently-dropped (detail
    names the incomplete window, observation kept in provenance).
  - 3 green controls: both-absent keeps authorized no-window KNOWN;
    both-present keeps exact window semantics (fresh KNOWN / past STALE);
    failed reads keep UNAVAILABLE/DENIED under an incomplete window.
- Run: `pnpm exec vitest run --project @ecf/admin
  packages/admin/test/console-observations.test.ts` → **EXIT=1, 10 failed /
  98 passed / 0 skipped (108)**; the 10 failures are exactly the new
  F296-P2-2 fail-closed oracles, zero pre-existing failures. Raw:
  `raw/fail-first-red.out.txt` (header carries the source HEAD).

## §4 Fix A fail-first — manifests vs committed Git blobs

- New read-only verifier committed as evidence:
  `verify-manifests.mjs` (digests from `git cat-file blob <rev>:<path>`,
  plus a worktree-vs-blob transform check per entry).
- Run at pre-correction HEAD `c3fa9a2e…` → **EXIT=1, 21/22 match, exactly 1
  git-blob-sourced failure**:
  `r1-20261010/raw/fail-first-test.out.txt` — manifest
  `d6cbd47b32ba…` vs committed blob `06234a22c331c0c18b03475fee3d042d0850de
  6b9132aba122fef205fdeac581` (== the Controller-pinned digest). r2 5/5,
  r3 5/5, r4 7/7 — already correct, NOT assumed. `worktree==blob` for EVERY
  committed entry (`* -text`), disproving the text-transform hypothesis and
  confirming the r4 correction-record account (phantom stale value).
  Raw: `raw/manifest-git-blob-precorrection.out.txt`.
- Adding-commit stability: every raw evidence file blob at its adding commit
  == its blob at HEAD (r1 fail-first blob `65b20be3…` identical at `9ff5966`
  and `HEAD`); the r2 manifest legitimately differs from its adding commit
  (the known in-place R3 F284-03 correction) and verifies 5/5 at HEAD.

## §5 Fixes implemented

- **Fix B** (`packages/admin/src/ui/console-observations.ts`): new
  `resolveFreshness()` helper — window DECLARED only when BOTH inputs are
  present, INCOMPLETE (`incomplete: true`) when exactly one is; new fixed
  bounded detail `FRESHNESS_WINDOW_INCOMPLETE …` + `incompleteWindowObservation()`
  fail-closed builder; all six window-capable projectors now fail closed to
  UNKNOWN on success reads under an incomplete window (job summary incl.
  empty path, network probe after the parseability check, compute cost,
  provider live verification after the stamp checks, node images, runtime
  revision detail); failed reads keep UNAVAILABLE/DENIED; module header
  documents the invariant. Wall-clock derivation was deliberately NOT
  chosen: the module's trust model lets the real clock only reduce trust,
  never confer it.
- **Fix A**: r1 `SHA256SUMS` line `raw/fail-first-test.out.txt` corrected
  `d6cbd47b…` → `06234a22…` (one line; raw bytes untouched); append-only
  correction record `../corrections-r5.md` committed (old vs new digest,
  git-blob commands, honest root cause, full r1–r4 verification results).

## §6 GREEN + typecheck

- Focused: same command as §3 → **EXIT=0, 108 passed / 0 failed / 0
  skipped**. Raw: `raw/test-green.out.txt`.
- Full admin suite: `pnpm vitest run --project @ecf/admin` → **EXIT=0, 234
  passed / 4 skipped (238)**; Test Files 7 passed / 2 skipped (9). r4
  baseline 221+4 + 13 new = exact match, zero regressions. Raw:
  `raw/test-green-full-suite.out.txt`.
- Typecheck: `pnpm exec tsc --noEmit -p tsconfig.json` (packages/admin) →
  **EXIT=0, zero errors**; `pnpm -r typecheck` (workspace) → **EXIT=0**.
  Raw: `raw/typecheck.out.txt`.
- No retries were needed (no port collisions).

## §7 Manifests + commit + push

- r5 `SHA256SUMS` generated from final bytes of every file in this run
  (`* -text` keeps staged blobs byte-identical; excludes itself) and covers
  `../corrections-r5.md` as `../corrections-r5.md`.
- Commits (append-only on `task/v0.5.1-u02-265`, no force-push): (1)
  source+tests, (2) evidence incl. the r1 one-line manifest correction.
- Post-commit: `verify-manifests.mjs --rev HEAD` re-run at the final R5 HEAD
  — expected ALL r1..r5 entries OK (self-hash + final HEAD/tree published in
  the #265 R5 terminal comment); `git push origin HEAD` (no --force);
  `git ls-remote origin task/v0.5.1-u02-265` == local `git rev-parse HEAD`.

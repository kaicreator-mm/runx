# S01 (#275) — F299-01 web-authored fix — LOCAL real-security-validation evidence (r3-20261011)

- SESSION: zcode-s01-webval-20261011 (LOCAL_VALIDATION_CLAIM, same PR #292, append-only)
- WORKTREE: C:\xDev\kAiCreator\runx\runx-i275-s01 (clean exclusive)
- BRANCH: task/v0.5.1-s01-275
- BASE: version/v0.5.1@485a3579099cc0a7133cbb89e77f3058de1fd783 (unchanged; NOT rebased)
- PR: #292 (open)
- PRE_FIX_HEAD: 00f2a1c3f71729145be1e5d7ad5ac5ec39b12c5a (S01 r2 terminal HEAD; local branch sat here before this run)
- PR_HEAD (WEB, ff-merged into the branch): 632425367e5e3e56be126e447162b37bec4b3474
  - WEB_SOURCE_COMMIT=4ca753510925f7832e2d276a93424c58caed382a (fix: pin remaining legacy lease/job views + image-build authority)
  - WEB_TEST_COMMIT=632425367e5e3e56be126e447162b37bec4b3474 (mixed-tenant topo/network/images + forged image-build oracles)
  - merged with `git merge --ff-only FETCH_HEAD` after fetching the explicit GitHub URL (local bare origin mirror is stale); 00f2a1c → 632425367e5e3e56be126e447162b37bec4b3474, no force/reset

## What this run evidences (scope F299-01, issue #299 finding P1-299-01)

The WEB-authored fix + negative tests (authored remotely, never run by the
author) were validated for real on the build host:

1. Fail-first RED on the PRE-FIX source: the 7 NEW F299-01 oracles (from
   632425367e5e3e56be126e447162b37bec4b3474) were overlaid onto 00f2a1c
   (`git show <webhead>:packages/admin/test/security-tenant-scope.test.ts >
   packages/admin/test/security-tenant-scope.test.ts`, branch NOT moved) and
   the focused suite ran against the unfixed server — exit code 1,
   7 failed | 45 passed (52). The 45 pre-existing r1/r2 rows stayed green.
2. Each of the 7 failures is for the vulnerability-specific reason:
   - GET /topo + GET /network (viewer, mixed-tenant CP feed): pre-fix page
     body CONTAINS the foreign instance id `i-feed-fgn` (and foreign
     provider/region/job identifiers) — cross-tenant read leak.
   - GET /images (admin): pre-fix page offers the foreign lease target
     `i-feed-fgn` as a build candidate.
   - POST /images/build with attacker-controlled
     `provider|region|instance_id` = `aws-overseas|cn-foreign-9|i-feed-fgn`
     and `aws-overseas|cn-foreign-9|i-nonexistent`: pre-fix server answered
     302 SUCCESS `构建已发起（aws-overseas/cn-foreign-9…）` — a cloud image
     build was actually dispatched against a foreign instance (and a guessed
     absent id) instead of being denied pre-effect.
   - GET /topo|/network|/images on a CP lease-feed outage: pre-fix server
     answered 200 (silent false-success page) instead of failing closed.
3. GREEN after the ff-only merge: the same focused suite is 52 passed (52),
   exit 0 — all 7 new oracles green (foreign metadata hidden for
   viewer/operator/admin mixed roles, guessed foreign AND absent image-build
   targets denied with the SAME denial and ZERO `buildFromInstance` effects,
   same-tenant `aliyun|cn-own-1|i-feed-own` build still dispatched, CP
   outages fail closed with no `（弹性为 0）` false success).
4. Full regression: @ecf/admin 192 passed | 4 skipped (196) = r2 baseline
   189 + exactly the 7 new rows; @ecf/cli 77 passed | 1 skipped (78)
   (unchanged from r2 baseline; CLI not impacted, run as guard).
5. Workspace typecheck `pnpm -r typecheck` exit 0 (all packages Done).
6. All 15 existing r1+r2 manifest entries re-verified from committed git
   blobs at the validation HEAD (see "Manifest re-verification" below).

No protocol-allowance correction commit was needed: no new /topo or /network
test failed on missing CP stubs or TypeScript test-setup issues, and no S01
source correction was made by this session. The ONLY commit this session
appends is the r3 evidence commit itself.

## Fail-first evidence (raw/)

- fail-first-f299-legacy-views.log — the 7 new F299-01 oracles run against
  the PRE-FIX source (fix absent), exit code 1: 7 failed | 45 passed (52).
  All 45 pre-existing rows green. Failures quoted above.
- green-security-test.log — same focused suite after the ff-only merge to
  the WEB head, exit 0: 52 passed (52).
- green-admin-full.log — full @ecf/admin suite, exit 0:
  192 passed | 4 skipped (196) (= r2 baseline 185+4 plus the 7 new rows).
- green-cli-regression.log — @ecf/cli regression, exit 0:
  77 passed | 1 skipped (78) (unchanged; run as guard).
- typecheck.log — `pnpm -r typecheck`, exit 0 (all packages Done).
- diff-stat.txt — `git diff --stat 00f2a1c3f71729145be1e5d7ad5ac5ec39b12c5a..632425367e5e3e56be126e447162b37bec4b3474 -- packages/`:
  ONLY packages/admin/src/server.ts (+47/-11 lines context) and
  packages/admin/test/security-tenant-scope.test.ts; the `packages/contracts`
  section is ABSENT — frozen S0 API001 schema byte-identical.

## Commands (Windows, Git Bash, node v24.21.0, pnpm 10.15.1)

- red:   pnpm vitest run --project @ecf/admin packages/admin/test/security-tenant-scope.test.ts   (WEB test file overlaid onto 00f2a1c, branch unmoved)  -> EXIT_CODE=1
- green: git merge --ff-only FETCH_HEAD                                                            (00f2a1c -> 632425367e5e3e56be126e447162b37bec4b3474)
- green: pnpm vitest run --project @ecf/admin packages/admin/test/security-tenant-scope.test.ts   -> EXIT_CODE=0
- green: pnpm vitest run --project @ecf/admin                                                     -> EXIT_CODE=0
- green: pnpm vitest run --project @ecf/cli                                                       -> EXIT_CODE=0
- green: pnpm -r typecheck                                                                        -> EXIT_CODE=0

## Sanitization

Before commit, all five raw logs were scanned for API keys, bearer/JWT
tokens, session ids, DEEPSEEK_API_KEY, private-key blocks and long
secret-like strings; nothing real is present (the only password-shaped
strings are the synthetic in-fixture `pw-12345678` login fixtures of the
in-memory test store). Logs are committed unmodified otherwise.

## Manifest rule + re-verification of r1+r2

SHA256SUMS digests are computed over GIT BLOB bytes (under `* -text` the
worktree bytes are stored verbatim), re-verified post-commit with
`git cat-file blob "$(git rev-parse <commit>:<path>)" | sha256sum`.

At validation HEAD 632425367e5e3e56be126e447162b37bec4b3474, ALL 15 existing
manifest entries across r1-20261011 (8 entries incl. DISCREPANCY.md) and
r2-20261011 (7 entries) were re-verified from their committed git blobs via
`git cat-file blob HEAD:verify/v0.5.1-s01/<r>/<path> | sha256sum` — 15/15
digests match (see terminal comment). The r3 manifest below adds 7 new
entries verified the same way after commit.

## Local validation statement

All tests/typecheck above ran locally on Windows (Git Bash, node v24.21.0).
This is LOCAL_VALIDATED evidence only — it does NOT claim real ST-SEC01,
CJ02, Hidden or Release gates, and takes no W01 central server ownership.

# A01 (#282) — LOCAL validation of the WEB-authored Admin Job-from-Revision facade (r1-20261011)

- TASK_ID: A01 | ISSUE: #282 | PR: #302 (base `version/v0.5.1`)
- WORKTREE: runx-i282-validator | BRANCH: task/v0.5.1-a01-282 (created by
  `tools/task-new.sh runx runx-i282-validator origin/task/v0.5.1-a01-282 task/v0.5.1-a01-282`,
  i.e. checked out AT the PR head, never rebased/reset/force-moved)
- PR_HEAD_UNDER_TEST: 1190890e2f0bfbba1284ab052d32b970d18116d2
  (tree ed100029c3d0359481566577e56ef03de7fab716) = WEB_TEST_COMMIT
  `1190890` "test(v0.5.1 A01): genuine signed Admin facade and fail-first tenant,
  role, CSRF, tamper matrices (#282)"; parent `84d7619` adds the facade source.
- BASE_PIN: `git merge-base --is-ancestor origin/version/v0.5.1 HEAD` → YES
  (merge-base c6973917057d655d5543b8e6d1fa790fca9cd2e5), so the tests ran on top
  of the current LIVE version/v0.5.1 baseline.
- SCOPE of the WEB diff (`git diff --stat origin/version/v0.5.1...HEAD`): ONLY
  `packages/admin/src/job-from-revision-api.ts` (+210) and
  `packages/admin/test/job-from-revision-api.test.ts` (+229), 439 insertions,
  0 deletions, 0 file modifications — no server.ts / application-api.ts /
  environment-pages.ts / frozen S0 / CP / UI writes (raw/head-pin.txt).
  Central production route wiring remains W01, as declared.
- EVIDENCE_COMMIT: recorded as the append-only commit of this directory on
  PR #302; its exact final HEAD + tree are to be posted in the terminal comment
  on #282 (a file cannot contain its own commit SHA).
- ENVIRONMENT: Windows MINGW64 (MINGW64_NT-10.0-26300), node v24.21.0,
  pnpm 10.15.1; deps via `pnpm install --frozen-lockfile` (13.6s, lockfile
  untouched, no package.json/lock change in the PR).

## What was validated

The WEB Controller authored (without ever running them locally) a standalone
Admin leaf facade `createAdminJobFromRevisionFacade` + its adversarial test
matrix. Validation asserts: (a) the claimed behavior is real on this exact
HEAD/tree — genuine API002 subject-bound HMAC signing, deny-BEFORE-sign/HTTP
ordering, C01 strict parse, CP response re-validation (no terminal state, no
fingerprint/revision/idempotency drift), safe fixed error taxonomy with no
secret echo; (b) the negative oracles actually bind (fail-first mutation);
(c) no regression in Admin old routes / S0 / C01 / C02 / full monorepo.

## Fail-first RED (oracle-sensitivity mutation on the PR source)

To prove the negative oracles are not vacuously green, the session CSRF guard
in the PR source was TEMPORARILY neutralized (single working-tree mutation,
branch never moved):

`if (!request.csrfVerified || !auth.csrf || !isRecord(request.body) || request.body["_csrf"] !== auth.csrf)` → `if (false)`

Command: `pnpm vitest run --project @ecf/admin packages/admin/test/job-from-revision-api.test.ts`
(cwd: repo root) — EXIT=1, raw/red-fail-first-csrf.log

Result: Tests `3 failed | 25 passed (28)`. Exactly the three oracles pinned to
the removed guard failed, for the right reason (request wrongly admitted past
the CSRF gate instead of being rejected):

- `denies unverified CSRF before signing and CP HTTP effects`
- `denies forged CSRF before signing and CP HTTP effects`
- `denies unexpected array body before signing and CP HTTP effects` (the
  mutation also removed the guard's `!isRecord(body)` term; array bodies then
  fall through to the 400 parse-reject path instead of 403 — test pins 403)

The source was then restored with `git checkout --` and verified byte-identical
to the pre-mutation worktree file (raw/restore-verify.txt, sha256
a0ba12af… before == after; worktree-vs-blob difference is EOL normalization
only). All other 25 oracles stayed green under the mutation, including every
positive signing case.

## GREEN (exact PR head, no source changes)

| Command (cwd: repo root) | Exit | Evidence |
| --- | --- | --- |
| `pnpm vitest run --project @ecf/admin packages/admin/test/job-from-revision-api.test.ts` | 0 | raw/green-focused-a01.log — Test Files 1 passed (1); Tests **28 passed (28)** |
| `pnpm test` (full monorepo `vitest run`) | 0 | raw/green-full-suite.log — Test Files **145 passed \| 6 skipped (151)**; Tests **2428 passed \| 87 skipped (2516)**, 0 failed |
| `pnpm typecheck` (`pnpm -r typecheck`, tsc --noEmit per package) | 0 | raw/typecheck-root-all.log — all packages Done incl. @ecf/admin, @ecf/contracts, @ecf/control-plane |
| `tools/task-check.sh .` (workspace gate: lint→typecheck→test via npm scripts; repo defines no lint script) | 0 | raw/task-check.log — task-check: 全绿 |

- No minimal source fix was required: the WEB-authored source and tests pass
  typecheck and the full suite as-is on Windows/node v24. This validator made
  ZERO edits to `packages/admin/src/**` or `packages/admin/test/**` (the only
  mutation above was injected and byte-identically reverted).
- Old-route / S0 / predecessor regressions (all ✓ in raw/green-full-suite.log):
  @ecf/admin 12 files incl. admin.test.ts (40), application-api.test.ts (18),
  application-api-subject-binding.test.ts (7), security-tenant-scope.test.ts
  (52), console-nav (14), console-observations (108), ui-environments (29),
  ui-execution (19); @ecf/contracts job-from-revision.test.ts (74, C01);
  @ecf/control-plane full project incl. job-from-revision-endpoint (C02).
- Skipped tests: 87 skipped across the monorepo (browser/UI-e2e and host-bound
  suites skipped by their own guards, same as prior v0.5.1 verifications).
  Real ST-SEC01, CJ02, browser, Hidden, Release remain NOT_RUN, as declared.

## Negative oracle inventory (28 focused tests)

2 positive session (operator + admin, real `applicationAssertionProof` HMAC
recomputed over the wire envelope, `authorization` header absent, no `_csrf`
in signed body) + 1 positive stored-token bearer (machine subject
`token:a01-bot`, no CSRF) + 18 deny-BEFORE-sign/CP cases (unauthenticated,
viewer, foreign session/bearer tenant, unverified CSRF, forged CSRF, foreign
AND same-tenant query selector, GET, wrong path, forged tenant/role/isAdmin
body, raw OCI digest, forged runtime image, empty revision_id, wrong
api_version, array body) + 7 CP-response adversarial cases (missing assertion
secret → 503 with zero HTTP, forged fingerprint → 503, CP conflict message
leak suppressed to fixed taxonomy, foreign/hidden revision stays not_visible
without existence oracle echo, unreachable CP → 503, mismatched
revision_id success → 503, untrusted terminal `job_state` rejected by strict
C01 result schema). Every deny case asserts `calls` length 0 (no CP HTTP) and
that the response never contains the channel secret.

## Side-effect note

The full-suite vitest run rewrote line endings (LF/CRLF, zero content change)
of `packages/network/test/__snapshots__/gateway-config.test.ts.snap` in the
worktree; `git diff` on it was empty and it was restored via `git checkout --`
before committing. This is a local Windows EOL artifact of the test run, not a
PR defect (the PR touches no network files).

## Raw files

SHA256SUMS covers EVIDENCE.md and every raw file below (the reverify log
records the successful `sha256sum -c` of that manifest):

- raw/head-pin.txt — exact HEAD/tree under test, base-ancestor check,
  diff --stat/name-status vs `origin/version/v0.5.1`, environment versions
- raw/green-focused-a01.log — focused A01 suite, 28/28, EXIT=0
- raw/green-full-suite.log — full monorepo regression, 2428 passed, EXIT=0
- raw/typecheck-root-all.log — `pnpm -r typecheck`, EXIT=0
- raw/task-check.log — workspace gate `tools/task-check.sh`, 全绿, EXIT=0
- raw/red-fail-first-csrf.log — mutation RED run, 3 failed | 25 passed, EXIT=1
- raw/mutation-before.sha — sha256 of the facade source immediately before the
  mutation (equals post-restore sha256 in raw/restore-verify.txt)
- raw/restore-verify.txt — before/after-restore/HEAD-blob sha256 of the facade
  source + clean `git status` after restore
- raw/r1-manifest-reverify.log — `sha256sum -c SHA256SUMS`, all OK

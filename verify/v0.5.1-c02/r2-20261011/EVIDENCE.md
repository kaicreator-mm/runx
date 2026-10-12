# C02 (#281) — LOCAL validation of the WEB security fix (r2-20261011)

- TASK_ID: C02 | ISSUE: #281 | PR: #297 (base `version/v0.5.1`)
- SESSION: zcode-c02-webval-20261011 (LOCAL_VALIDATION_CLAIM posted before any run)
- WORKTREE: runx-i281-c02 | BRANCH: task/v0.5.1-c02-281
- PRE_FIX_HEAD: e2ec35bde6d831a5eb5a467ad1a1bab61e51c4c2 (r1 evidence commit; local
  branch was exactly 2 commits behind origin)
- PR_HEAD_UNDER_TEST: f7a7c4f99824004fd62d2e1e5ee188cc2cc65318 (tree
  c6c173f09688edb990f44a090b432265440a022e) = WEB_TEST_COMMIT; the branch was
  moved e2ec35b -> f7a7c4f with `git merge --ff-only FETCH_HEAD` only (never
  force/reset). FETCH_HEAD verified == f7a7c4f after fetching the branch
  directly from https://github.com/kaicreator-mm/runx.git (the local `origin`
  fetch URL is a stale bare mirror; push goes straight to GitHub).
- EVIDENCE_COMMIT: recorded as the append-only commit of this directory on
  PR #297; its exact final HEAD + tree are posted in the LOCAL_VALIDATED
  terminal comment on #281 (a file cannot contain its own commit SHA).
- SCOPE of the WEB diff (verified `git diff --stat e2ec35b..f7a7c4f`): ONLY
  `packages/control-plane/src/job-from-revision-endpoint.ts` (+11) and
  `packages/control-plane/test/job-from-revision-endpoint.test.ts` (+30),
  41 insertions, 0 deletions. No package.json / pnpm-lock.yaml change, so the
  pre-existing node_modules were used as-is (no dependency install performed).

## What was validated

F298 finding P1-298-01 (Issue #298): `JobFromRevisionInvokeEnvelopeSchema` only
checked that `envelope.request.path` was absolute and without `?`, while the
HMAC signed assertion binds the constant `JOB_FROM_REVISION_INVOKE_PATH` — so a
request whose TRANSPORT path was swapped (signed payload/proof byte-identical)
was wrongly ADMITTED and its valid nonce consumed. The WEB fix adds a gate
`envelope.request.path !== JOB_FROM_REVISION_INVOKE_PATH -> forbidden` BEFORE
signed admission / nonce consumption / any Store effect, plus two oracles:
a path-only tamper-matrix case (signed assertion/proof untouched) and
`C02-F298-01` valid-nonce-preservation regression (denied path-only forgery
must NOT burn the nonce; restoring the true path afterwards admits).

## Fail-first RED (pre-fix source e2ec35b, WEB test file overlaid)

Before the merge, the WEB test blob
(sha256 5b0eccb2167bd7e021652826884d2ce4cf2202797ea490c5242d62c5c3c78714,
verified identical via `git show f7a7c4f...:... | sha256sum` vs worktree file)
was overlaid onto the pre-fix worktree WITHOUT moving the branch, and the
focused suite was run against pre-fix source. After capture the file was
restored byte-identical with `git checkout --` before the ff-only merge.

Command: `pnpm vitest run --project @ecf/control-plane packages/control-plane/test/job-from-revision-endpoint.test.ts` (cwd: repo root) — EXIT=1, raw/red-fail-first-path-pinning.log

Result: 1 file failed; Tests `2 failed | 29 passed (31)`. Exactly the two NEW
path-pinning oracles failed, both for the RIGHT reason — the pre-fix endpoint
ADMITTED the request-path-only swap and created a Job
(`AssertionError: expected rejection, got: {"ok":true,"result":{...,"created":true,...}}`,
via the `failureOf` helper at test file line 358):

- `C02-TAMPER: rejects forwarded request.path swapped while signed assertion remains valid as forbidden with zero Job/binding/ref mutations` — failed at test line 479.
- `C02-F298-01: a path-only forged transport route does not consume a valid nonce` — failed at test line 495.

ALL 29 pre-existing r1 oracles still passed on pre-fix source.

## GREEN (post ff-merge to f7a7c4f)

| Command (cwd: repo root) | Exit | Evidence |
| --- | --- | --- |
| `pnpm vitest run --project @ecf/control-plane --reporter=verbose packages/control-plane/test/job-from-revision-endpoint.test.ts` | 0 | raw/green-focused-path-pinning.log |
| `pnpm vitest run --project @ecf/control-plane` (full CP suite) | 0 | raw/green-full-cp-suite.log |
| `pnpm vitest run --project @ecf/contracts` (contracts suite) | 0 | raw/green-contracts-suite.log |
| `pnpm typecheck` (repo root = `pnpm -r typecheck`, 13 workspace projects) | 0 | raw/typecheck-root-all.log |

Counts:

- Focused file: 31 passed / 31 (both new oracles visibly PASS in the verbose log;
  r1 had 29, +2 new = 31).
- Full CP suite: Test Files `40 passed | 1 skipped (41)`; Tests
  `625 passed | 32 skipped (658)`; 0 failed. r1 baseline was 623 passed |
  32 skipped — delta is exactly the 2 new oracles; the 32 skips are the SAME
  pre-existing environment-gated ones (build-adapter-real.test.ts file-skipped 7,
  build-adapter.test.ts 2, environment-store.test.ts 22, runtime-revisions.test.ts 1).
- Contracts suite: 9 files passed, 314 passed / 314, 0 failed, 0 skipped.
- Root typecheck: exit 0, `tsc --noEmit` Done for all 13 workspace projects
  (contracts, network, provider-tencent, provider-aliyun, admin, relay-npm,
  relay-pypi, spotpick, woodpecker, storage, control-plane, node-agent, cli),
  0 errors.

## r1 evidence integrity re-verification

Every entry of `verify/v0.5.1-c02/r1-20261011/SHA256SUMS` was re-verified from
COMMITTED git blobs (not working-tree files): for each manifest path,
`git cat-file blob HEAD:verify/v0.5.1-c02/r1-20261011/<path> | sha256sum` was
compared against the recorded hash, at HEAD f7a7c4f (the merge head). Result:
**6 OK, 0 MISMATCH** — transcript: raw/r1-manifest-reverify.log. The r2 evidence
commit adds only files under `verify/v0.5.1-c02/r2-20261011/**`, so the r1 blobs
are byte-identical at the final evidence commit HEAD as well (re-confirmed at
the final HEAD in the #281 LOCAL_VALIDATED terminal).

## Sanitization

All raw logs are unmodified command output (vitest/pnpm, ANSI codes preserved,
same convention as r1). Before commit every log was scanned for credentials
(`DEEPSEEK|password|BEGIN (RSA|EC|OPENSSH|PRIVATE) KEY|sk-...` and generic
`secret|token|api key` review): 0 credential hits; the only "secret"/"token"
occurrences are oracle test NAMES describing rejection behavior, not key
material. No redaction was necessary.

## Honest limitations

- No production route registration exists (W01 owns it); this validation covers
  the endpoint module + its negative oracles only.
- These are local task-scope runs: NOT ST-SEC01 / CJ02 / Hidden / Release PASS;
  no CI/E3 claims.
- The RED run mutates only the working tree test file (restored byte-identical
  before merge); no production source was edited locally — the fix under test is
  exactly the WEB commits already on PR #297.
- The r1 focused green log used the default reporter for its first capture in
  this session; the retained r2 focused green log is a verbose-reporter rerun
  (same command family as r1's focused evidence) so per-test PASS lines for the
  new oracles are visible.

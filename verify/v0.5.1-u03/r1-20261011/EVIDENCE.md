# U03 EVIDENCE — v0.5.1-u03 r1-20261011 (#283, PR #303 local validation)

## Identity

```ini
TASK_ID=U03
ISSUE=283
PR=303 (append-only evidence commit on task/v0.5.1-u03-283; no force-push, no new PR)
BRANCH=task/v0.5.1-u03-283
BASE=version/v0.5.1
JIT_VERSION_BASE=version/v0.5.1@203459561bf3569ff7c4a465fc4b8bc55d34e302 (== Controller terminal BASE)
PR_HEAD_AT_CLAIM=9475d28cf68d70bb78d43c3b0302a5967ff23693 (== Controller terminal HEAD; mirror refs/pull/303/head == gh headRefOid)
WORKTREE=C:\xDev\kAiCreator\runx\runx-i283-verifier (isolated; sole holder of the branch)
VALIDATION_CLAIM=issuecomment-6109740976 (LOCAL_VALIDATION_CLAIM, one unique agent)
SCOPE=LOCAL_VALIDATION_ONLY — tests/typecheck/evidence; no development. No bug surfaced, so no source/test file was changed.
MERGE=NOT_PERFORMED (CONTROLLER_ONLY_AFTER_FRESH_EXACT_HEAD_REVIEW)
```

A commit cannot embed its own hash: the exact final branch HEAD sha and tree
sha (after the evidence commit) are published in the issue #283 terminal
comment (`git rev-parse HEAD` / `git rev-parse HEAD^{tree}` on
`task/v0.5.1-u03-283`). Source/test blob SHAs of the validated committed
bytes are listed below.

## Write set of the validated head (relative to BASE 2034595)

```text
A packages/admin/src/ui/console-workload-create.ts
A packages/admin/test/console-workload-create.test.ts
```

`git diff --name-status 203459561bf3569ff7c4a465fc4b8bc55d34e302..HEAD`
shows exactly two NEW files and nothing else: no `server.ts`, no
`pages.ts`/`menu.ts`, no `ui/environment-pages.ts`, no control-plane/Store/API
source, no frozen S0/Product/L2 files, and no `pnpm-lock.yaml` change
(verified empty `git status --porcelain -- pnpm-lock.yaml` after
`pnpm install --frozen-lockfile`).

## Git blob SHAs of the validated source/test files

```text
49e22c5d49642e2d947cdd154bf7f9a520f5eaa1  packages/admin/src/ui/console-workload-create.ts
882ecfb6982d2079edec809e61122818f9c6ddb9  packages/admin/test/console-workload-create.test.ts
```

(`git rev-parse HEAD:<path>` == `git hash-object <worktree file>` — the
worktree was byte-identical to the commit at every recorded run; the RED
mutation was applied on top and restored to this blob afterwards.)

## Fail-first RED (bounded control mutation, byte-identical restore)

```ini
RUN_AT_HEAD=9475d28cf68d70bb78d43c3b0302a5967ff23693
MUTATION=verifiedReadyRevision: the CP-tenant/READY-state guard
  (`candidate["tenant"] !== tenant || candidate["state"] !== "READY"`)
  replaced by `false || false` — ONE bounded control probe
EXIT=1
FAILED=5 (4 fail-closed unit oracles — state=BUILDING, state=FAILED,
  state=PUBLICATION_AMBIGUOUS, tenant=tenant-foreign — plus 1 route oracle:
  POST with a stale/unready Revision was admitted 202 instead of 409)
PASSED=27
TOTAL=32
PRE_EXISTING_FAILURES=0 (all 5 failures are the mutated guard's oracles)
RESTORE=`git checkout -- <file>` → `git status --porcelain` clean →
  worktree blob re-hash == committed blob 49e22c5d… (byte-identical)
RAW=raw/fail-first-red.out.txt (header records HEAD/TREE at run time)
```

## GREEN focused

```ini
CMD=pnpm vitest run --project @ecf/admin packages/admin/test/console-workload-create.test.ts
EXIT=0
PASSED=32/32 (Test Files 1 passed)
RAW=raw/test-green.out.txt
```

## Full regression

```ini
CMD=pnpm test  (vitest run, all workspace projects)
EXIT=0
PASSED=2460 / SKIPPED=87 (2548 total); Test Files 146 passed / 6 skipped (152)
RAW=raw/test-full.out.txt
```

The PR adds only the two files above, so every pre-existing suite file ran
unchanged: zero old-route/S0 regressions at the validated head.

## Typecheck

```ini
CMD=pnpm -r typecheck
EXIT=0 (all workspace packages Done, incl. @ecf/admin tsc --noEmit)
RAW=raw/typecheck.out.txt
```

## Oracle checklist (asserted by the committed test file, all GREEN)

- CP-derived readiness only: BUILDING/FAILED/PUBLICATION_AMBIGUOUS, incomplete
  publication, unverified platform, invalid `verified_at`, foreign tenant all
  fail closed (the RED probe proved these oracles actually bind).
- CP unavailable (503 or thrown) → `unavailable`, never a false READY nor a
  false empty success; 401/403/404 → `not_visible` without owner-identity leak.
- Cross-tenant revisions invisible; untrusted revision-id paths make zero CP
  calls.
- Viewer gets zero mutation DOM (not merely hidden); unready revision disables
  all submit controls (`data-submit-blocked`).
- No tenant/digest/runtime/role/image form fields; forged extra POST fields
  rejected as `invalid_request`.
- HTML escaping: `<script>`, `<svg>`, `<img onerror>` canaries never become
  active HTML in any rendered field.
- True no-JS POST (`method="post" action="/workloads/new"` + CSRF field);
  idempotency key preserved on retry and surfaced on A01 conflict (409).
- POST rechecks the live READY owner immediately before A01; stale → 409 with
  ZERO A01 calls.
- A01 receives only the strict C01 JobFromRevision body; accepted 202 renders
  `data-job-state="Queued" data-job-terminal="false"` — never terminal.
- CP outage → 503 with no `data-job-accepted` (result unknown, retry-safe).
- Responsive 390px-safe wrapping (`flex-wrap:wrap`) present; no mandatory JS.

## Manifest discipline

- `verify/v0.5.1-u03/.gitattributes` = `* -text`: all evidence under this
  directory is byte-exact (no EOL conversion), so committed blob bytes ==
  fresh-checkout worktree bytes and the manifest verifies from either.
- All four raw logs verified 0 CR bytes before hashing (already pure LF);
  sanitization scan found no credentials — the only "password/bearer/token"
  matches are synthetic negative-test names from the suite output.
- `SHA256SUMS` generated LAST from the final file bytes and does not include
  itself; `sha256sum -c` result recorded in RUN-LOG §7.
- Post-commit: every manifest entry re-hashed from
  `git cat-file blob HEAD:<path>`; post-push repeated from
  `origin/task/v0.5.1-u03-283` blobs. Results in the issue #283 terminal
  comment.

## NOT_RUN (not waived, no fake qualification)

Real central route registration + Admin `server.ts` mount (W01 obligation),
real browser E3 at 390px (Q02), CJ02 worker E3, real
BuildContext→registry→READY→Worker terminal flow (Q03), ST-SEC01, Hidden
validation, Release Qualification. No CI PASS is claimed (no checks reported
on this branch). This is a task-level local validation, NOT a Release PASS.

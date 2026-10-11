# U03 RUN-LOG — r1-20261011 (LOCAL_VALIDATION_ONLY, one unique agent)

Chronological record of the local validation run on `runx-i283-verifier`
(branch `task/v0.5.1-u03-283`, PR #303, base `version/v0.5.1`). All times are
local wall-clock on 2026-10-11; all command exit codes recorded verbatim.
Scope: validate PR #303 per the Controller terminal "LOCAL VALIDATION ONLY"
admission — no development; a source fix would have been applied only if a
real test uncovered a bug (none did).

## §1 JIT live recheck (before any write)

- `gh pr view 303 --repo kaicreator-mm/runx --json headRefOid` →
  `9475d28cf68d70bb78d43c3b0302a5967ff23693`; mergeStateStatus=CLEAN,
  mergeable=MERGEABLE; no checks reported on the branch (Woodpecker runs
  main/tag only).
- `tools/mirror-update.sh` fetched direct from GitHub:
  `refs/pull/303/head -> 9475d28cf68d70bb78d43c3b0302a5967ff23693`
  (== Controller terminal HEAD) and `version/v0.5.1 ->
  203459561bf3569ff7c4a465fc4b8bc55d34e302` (== Controller terminal BASE).
- Issue #283 comments enumerated (2 total): WEB_DIRECT_BUILDER_CLAIM +
  Controller LOCAL-VALIDATION terminal. No prior LOCAL_VALIDATION_CLAIM —
  JIT "no existing validation claim" satisfied.
- `git diff --name-status 203459561bf3569ff7c4a465fc4b8bc55d34e302..HEAD`
  → exactly `A packages/admin/src/ui/console-workload-create.ts` +
  `A packages/admin/test/console-workload-create.test.ts`. Write set
  compliant: no server.ts / pages.ts / menu.ts / environment-pages.ts / CP /
  Store / API / S0 files.

## §2 Claim + isolated worktree

- Posted BEFORE validation runs:
  LOCAL_VALIDATION_CLAIM →
  https://github.com/kaicreator-mm/runx/issues/283#issuecomment-6109740976
  (ini style; exact HEAD/BASE, exclusive worktree, scope, W01/Q02/Q03
  obligations restated).
- `git -C runx/main worktree add ../runx-i283-verifier
  task/v0.5.1-u03-283` (sole local holder of the branch; tracking
  origin/task/v0.5.1-u03-283). `git rev-parse HEAD` →
  `9475d28cf68d70bb78d43c3b0302a5967ff23693`; `git status --porcelain`
  clean.

## §3 Dependencies

- `node -v` → v24.21.0 (engines >=24 satisfied; no fnm switch needed).
- `pnpm --version` → 10.15.1 (== packageManager field).
- `pnpm install --frozen-lockfile` at worktree root → EXIT=0
  (`Done in 8.4s using pnpm v10.15.1`; only benign warning: ignored build
  script `@alicloud/openapi-core`, pnpm default policy).
- `git status --porcelain -- pnpm-lock.yaml` → empty (lockfile unchanged).

## §4 Fail-first RED (bounded control mutation → byte-identical restore)

- Mutation (single line, `packages/admin/src/ui/console-workload-create.ts`
  `verifiedReadyRevision`):
  `candidate["tenant"] !== tenant || candidate["state"] !== "READY"`
  → `false || false` (tenant + READY guard disabled).
- Run recorded in `raw/fail-first-red.out.txt` (header carries HEAD/TREE at
  run time): **EXIT=1 — 5 failed / 27 passed (32 total)**.
- Failures are exactly the guard's oracles:
  1. fails closed state=BUILDING
  2. fails closed state=FAILED
  3. fails closed state=PUBLICATION_AMBIGUOUS
  4. fails closed tenant=tenant-foreign
  5. POST with stale/unready Revision has zero A01 calls (got 202, want 409)
- Zero pre-existing failures (27 passes include every non-mutated oracle).
- Restore: `git checkout -- packages/admin/src/ui/console-workload-create.ts`
  → `git status --porcelain` empty →
  `git hash-object <file>` == `git rev-parse HEAD:<path>` ==
  `49e22c5d49642e2d947cdd154bf7f9a520f5eaa1` (byte-identical, proven before
  any GREEN run).

## §5 GREEN focused

- `pnpm vitest run --project @ecf/admin
  packages/admin/test/console-workload-create.test.ts` (recorded in
  `raw/test-green.out.txt`): **EXIT=0 — 32 passed / 32** (Test Files 1
  passed).

## §6 Full regression + typecheck

- `pnpm test` (recorded in `raw/test-full.out.txt`): **EXIT=0 — 2460 passed /
  87 skipped (2548 total); Test Files 146 passed / 6 skipped (152)**.
  The only grep "FAIL" hits are substring matches inside PASSING test names
  ("…resolves FAILED+READY per CHK002…", "…resolves FAILED + RELEASED…").
- `pnpm -r typecheck` (recorded in `raw/typecheck.out.txt`): **EXIT=0** —
  admin, cli, contracts, control-plane, network, node-agent, provider-aliyun,
  provider-tencent, relay-npm, relay-pypi, spotpick, storage, woodpecker all
  `tsc --noEmit` Done.

## §7 Evidence packaging

- `verify/v0.5.1-u03/.gitattributes` = `* -text` (byte-exact evidence).
- Sanitization scan over raw logs (bearer/password/api-key/token/username
  patterns): no credentials present — matches are synthetic negative-test
  names in the suite output.
- All four raw logs verified `0` CR bytes before hashing (already LF).
- `SHA256SUMS` generated LAST from final bytes of EVIDENCE.md, RUN-LOG.md and
  the four raw logs; excludes itself. Pre-commit `sha256sum -c SHA256SUMS`
  output published in the issue #283 terminal comment.

## §8 Commit / push verification procedure

- Append-only commit on `task/v0.5.1-u03-283`; no force-push, no merge, no
  self-merge; worktree preserved (not reclaimed).
- Post-commit: every manifest entry re-hashed from
  `git cat-file blob HEAD:<path>`; results in the issue #283 terminal
  comment.
- Post-push: `git fetch origin task/v0.5.1-u03-283`, every entry re-hashed
  from `git cat-file blob origin/task/v0.5.1-u03-283:<path>`; results in the
  same terminal comment.
- FINAL HEAD/TREE (not embeddable in these committed files) are published in
  the terminal comment: `git rev-parse HEAD` / `git rev-parse HEAD^{tree}`.

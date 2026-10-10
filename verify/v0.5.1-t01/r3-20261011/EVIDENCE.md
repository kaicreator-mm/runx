# T01 (#263) — LOCAL R3 rescue evidence (r3-20261011)

- SESSION: zcode-r3-t01-20261011 (exclusive)
- WORKTREE: runx-i263-r3 (fresh; r2 worktree cleanly recycled, branch and commits retained)
- BRANCH: task/v0.5.1-t01-263 (PR #266 head branch; append-only commits)
- BASE: version/v0.5.1@ac25a9e42e530f953806841b195e12a071fcfd0f
- PREV_HEAD: 6cdf840cd284e5e916853920e7af8cb017262444 (verified == live PR #266 headRefOid at claim time)
- SOURCE_REVIEW: #286 (CHANGES_REQUIRED; P1 x1, P2 x1)
- R3_CLAIM: https://github.com/kaicreator-mm/runx/issues/263#issuecomment-6100689436
- MERGE: NOT_PERFORMED (CONTROLLER_ONLY_AFTER_FRESH_EXACT_HEAD_REVIEW)

## JIT live verification (before any edit)

- `gh pr view 266 --repo kaicreator-mm/runx --json headRefOid` => 6cdf840cd284e5e916853920e7af8cb017262444 == worktree `git rev-parse HEAD`.
- `gh issue view 263 --repo kaicreator-mm/runx --comments`: last comment was the CONTROLLER JIT R3 RESCUE ADMISSION; no other R3_CLAIM after it at claim time.
- `pnpm install --frozen-lockfile` => exit 0; `pnpm-lock.yaml` zero changes (git status clean apart from write-set files, before and after install).

## Finding mapping

### P1-286-01 — resolveEffectiveTenant used !existsSync(dbPath) as proven freshness

Root cause: `fs.existsSync` reports false for every stat error (EACCES; masked-ENOENT on Windows for malformed paths; dangling symlink; empty path), so uninspectable paths were falsely promoted to fresh-default.

Fix (packages/cli/src/config.ts only, minimal and centralized):

- Path-safe absolute normalization: `path.resolve(explicit cwd, dbPath)` before any fs access; new optional `EffectiveTenantResolutionOptions.cwd` (default `process.cwd()`, so prior two-argument call semantics are preserved). Relative dbPath binding is now explicit and testable; a relative-cwd misbinding can no longer silently flip existence, and callers sharing LoadConfigOptions.cwd can pin the binding.
- lstat-based inspection (does not follow a final symlink): a symlink at dbPath — dangling links included — is a placed artifact, never an untouched fresh install => UNPROVEN.
- I/O-error fail closed: any non-ENOENT inspection error (EACCES, ELOOP, EIO, ...) => "unresolved" with the W01 Store evidence handoff diagnostic.
- Masked-ENOENT discrimination: after a final-component ENOENT, every traversed ancestor must be verifiably absent or a real accessible directory (walked up to the root). A parent that is a regular file (reported as ENOENT on Windows, ENOTDIR on POSIX) or an uninspectable ancestor => "unresolved". Only a real ENOENT with a verified accessible parent yields fresh — the true zero-config positive is preserved.
- Empty dbPath resolves onto the cwd directory itself => "unresolved" (never fresh).
- `requireEffectiveTenant` forwards the same options; W01 accessor signatures stay backward compatible (codegraph caller check: only callers are config.ts itself and tenant-config.test.ts; no production callers).
- The plain existing-dbPath unresolved reason is byte-identical to r2; the deployment-identity arm text is untouched.

Tests added (packages/cli/test/tenant-config.test.ts):

1. parent component is a regular file => unresolved (cross-platform uninspectable-path oracle; red under r2).
2. EACCES parent directory => unresolved (POSIX-only; skipped on win32 and root — the same fail-closed branch is exercised on Windows by oracle 1).
3. symlinked dbPath, dangling and resolving (junctions: unprivileged on Windows, plain symlinks on POSIX) => unresolved with symlink-naming diagnostic (red under r2 for the dangling half).
4. relative dbPath bound to an explicit cwd: directory holding the foreign DB => unresolved; provably empty directory => fresh; deterministic per binding (red under r2 — no cwd parameter existed).
5. built-in default dbPath present inside an isolated bound cwd => unresolved (negative oracle, red under r2).
6. empty dbPath => unresolved (red under r2).

The zero-config fresh positive control was rewritten to bind an isolated, provably empty mkdtemp cwd for both loadConfig and resolveEffectiveTenant — same expected resolution (fresh-default / FRESH_DEPLOYMENT_TENANT), no ambient process-cwd dependence.

### P2-286-02 — zero-config fixture isolation

- The fresh positive control no longer depends on ambient default-SQLite absence (see oracle above).
- Negative oracle added for the built-in default path inside the isolated bound cwd.
- All pre-existing published-tenant cases (existing/unknown/mixed/legacy dbPath, explicit tenant:null rejection, precedence, env denial, deployment-ID non-derivation, no-secret diagnostics) retained unchanged and green.

## Fail-first (source unmodified; HEAD 6cdf840cd284e5e916853920e7af8cb017262444)

- `pnpm --filter @ecf/cli test` => EXIT=1; 5 failed / 72 passed / 1 skipped (78 total; 1 file failed, 9 passed).
- Failing tests are exactly the new oracles: built-in default dbPath in bound cwd; parent-is-regular-file; dangling symlink; explicit-cwd relative binding; empty dbPath. The EACCES POSIX-only oracle is skipped on win32 by design.
- Raw: `raw/fail-first-test.log` (header records SOURCE_HEAD_AT_FAIL_FIRST / SOURCE_TREE_AT_FAIL_FIRST).

## Green

- `pnpm --filter @ecf/cli test` => EXIT=0; 77 passed / 1 skipped (78 total; 10 files passed). tenant-config.test.ts: 20 tests | 1 skipped.
- All 72 pre-existing tests green (14 tenant-config incl. 11 pre-r2 + 3 r2, plus the rest of the suite). Test math: 72 + 6 new = 78; 1 new test is POSIX-only (skipped on Windows when green).
- Raw: `raw/green-test.log`.

## Typecheck

- `pnpm --filter @ecf/cli typecheck` (tsc --noEmit -p tsconfig.json) => EXIT=0. Raw: `raw/typecheck.log`.

## Changed paths (git diff --name-only 6cdf840cd284e5e916853920e7af8cb017262444..HEAD)

- packages/cli/src/config.ts
- packages/cli/test/tenant-config.test.ts
- verify/v0.5.1-t01/r3-20261011/EVIDENCE.md
- verify/v0.5.1-t01/r3-20261011/SHA256SUMS
- verify/v0.5.1-t01/r3-20261011/raw/fail-first-test.log
- verify/v0.5.1-t01/r3-20261011/raw/green-test.log
- verify/v0.5.1-t01/r3-20261011/raw/typecheck.log

Note: raw logs are force-added (repo .gitignore line 8 is `*.log`); verify/v0.5.1-t01/.gitattributes `* -text` keeps all evidence bytes byte-stable (LF).

## Hygiene

- pnpm-lock.yaml: UNCHANGED (install --frozen-lockfile).
- Logs sanitized: no credentials; only test names contain the words "secret"/"token".
- Write set respected: compose.ts / commands/admin.ts / CP+Admin server / frozen S0 / main / other branches untouched. `.codegraph/` in the worktree is a local untracked tooling index, never committed.
- SHA256SUMS discipline: hashes computed from Git committed bytes (`git cat-file blob HEAD:<path> | sha256sum`) after the evidence commit; SHA256SUMS itself is excluded from its own manifest and verified by re-running `sha256sum -c` against committed and post-push remote blobs.

## Not run (by design / out of LOCAL scope)

ST-SEC01; CJ02 real E3; Hidden Validation; Release Qualification; GitHub CI check-runs; W01 persisted Store integration (CP/Admin ownership seam). MERGE=NOT_PERFORMED — fresh independent exact-head review requested on NEW_HEAD.

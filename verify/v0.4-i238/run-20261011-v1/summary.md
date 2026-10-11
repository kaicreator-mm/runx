# PR #313 local validation — Issue #238 (run 20261011-v1)

Validator worktree: `runx/i238-validator`, branch `fix/reuse-corrupt-existing-recovery-238`,
created via `tools/task-new.sh runx i238-validator a585ea57… fix/reuse-corrupt-existing-recovery-238`
from the workspace mirror (`refs/pull/313/head` == a585ea57b78c597cafb5d4bffc046014767f13d9, verified).
No source files were modified; only `verify/v0.4-i238/**` evidence is added by the follow-up commit.
Diff scope of a585ea57 vs base 50b52b11 confirmed limited to the declared WRITE_SET (2 files).

## Sequence (all commands run from worktree root / packages/storage)

1. `pnpm install --frozen-lockfile` — OK (raw not kept; no output anomalies).
2. Focused: `vitest run --project @ecf/storage reuse-store` at HEAD a585ea57
   → 2 files / **69 passed** (54 reuse-store.test.ts incl. 7 new T003-RECOVERY-238 + 15 t010-deferred) → `raw/02-focused-reuse-store.log`.
3. Pre-fix RED reproduction (equal-length bitrot), then exact restore:
   - `git checkout --detach 50b52b1152f07c3c64d68e54c53ee14e4d1553d7`
   - `git checkout a585ea57... -- packages/storage/test/reuse-store.test.ts` (overlay PR test file onto pre-fix src d48582e)
   - `vitest run --project @ecf/storage reuse-store -t "same-length bitrot"`
     → **FAIL** `AssertionError: expected 'already_present' to be 'started'` — the defect from #238
     (corrupt existing object accepted as already_present without integrity check) → `raw/01-red-prefix-bitrot.log`.
   - Restore: `git reset --hard` + `git checkout fix/reuse-corrupt-existing-recovery-238`
     → HEAD/tree/blob SHAs re-verified identical to a585ea57/c76d2881/f9f1a11/5ab2971; working tree clean.
4. `pnpm -r typecheck` → exit 0, all packages Done → `raw/03-typecheck.log`.
5. Full: `pnpm test` (vitest run, all projects) → exit 0,
   **Test Files 136 passed | 6 skipped (142); Tests 2039 passed | 86 skipped (2126)**, 31.66s → `raw/04-full-test.log`.

## Result

| Gate | Result |
| --- | --- |
| focused reuse-store suite @ a585ea57 | PASS (69/69) |
| pre-fix RED equal-length bitrot counterexample | RED confirmed on base src, fixed at HEAD |
| `pnpm -r typecheck` | PASS |
| full `pnpm test` | PASS (2039 passed / 86 skipped, 0 failed) |

Failures: none at tested HEAD. No production/release PASS is implied; local Windows validation only.
Logs sanitized: no credentials/patterns; ANSI color codes preserved as captured.

# U02 RUN-LOG — rescue r2-20261010 (#265, PR #267 rework)

All commands executed in worktree `C:\xDev\kAiCreator\runx\runx-i265-r2`,
branch `task/v0.5.1-u02-265`, starting at review-verified HEAD
`9ff5966ddc5383b5a2360fad773817e9e499103d` (tree
`59ff969c41f6f6397a177311cee996158c60f6e1`). Raw outputs are committed
verbatim under `raw/`.

| # | Step | Command | Exit | Raw capture |
| --- | --- | --- | --- | --- |
| 1 | JIT anchor | `git rev-parse HEAD` | 0 | `9ff5966ddc5383b5a2360fad773817e9e499103d` (== expected rescue start) |
| 2 | Deps | `pnpm install --frozen-lockfile` | 0 | lockfile untouched (`git status pnpm-lock.yaml` empty) |
| 3 | Fail-first RED (fixtures authored against current HEAD implementation) | `pnpm --filter @ecf/admin test` | 1 | `raw/fail-first-red.out.txt` — 16 failed / 170 passed / 4 skipped (190); the 16 failures are exactly the new F273-01..05 negatives; zero pre-existing regressions |
| 4 | Implementation fix (single file: `packages/admin/src/ui/console-observations.ts`) | — | — | — |
| 5 | GREEN full suite | `pnpm --filter @ecf/admin test` | 0 | `raw/test-green.out.txt` — 186 passed / 4 skipped (190); `console-observations.test.ts` 60/60 |
| 6 | Typecheck attempt 1 | `pnpm --filter @ecf/admin typecheck` | 2 | one strict-index error in the NEW `transportErrorCode` helper (`match[1]` under `noUncheckedIndexedAccess`); fixed to `match?.[1] ?? "transport_error"` |
| 7 | Typecheck final | `pnpm --filter @ecf/admin typecheck` | 0 | `raw/typecheck.out.txt` — clean |
| 8 | GREEN re-confirm after typecheck fix | `pnpm --filter @ecf/admin test` | 0 | `raw/test-green.out.txt` (final bytes) — 186 passed / 4 skipped |

## RED counterexamples (16, all fail-first)

F273-01 (5): Bearer-canary review oracle; secret key=value generic-code;
probe userinfo+query credentials; errno-survives/credentials-dropped;
credential-bearing `source` query string.
F273-02 (4): stale-success review oracle; missing-observation-timestamp;
max-age boundary; probe 401 DENIED.
F273-03 (4): null-tenant review oracle; foreign tenant DENIED; untrusted
authority; missing telemetry tenant stamp.
F273-04 (1): verified zero-job list EMPTY.
F273-05 (2): `live_verified:true, verified_at:null` UNKNOWN; stale
verification timestamp STALE.

7 further new tests (positive KNOWN controls + guard fixtures) passed at RED
by design, proving they are not implementation-coupled to the fix.

## Not run (out of U02 scope, unchanged disposition)

Browser E3 (Q02), ST-SEC01, CJ02 real E3, hidden validation, Release.

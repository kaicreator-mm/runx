# U02 RUN-LOG — v0.5.1-u02-view r1-20261010

Task: #265 [v0.5.1][W0/U02][LOCAL] Truthful Resource/Overview/Reuse read projections.
Worktree: `C:\xDev\kAiCreator\runx\runx-i265-u02` (branch `task/v0.5.1-u02-265`).
Baseline: `057aaf162389152f91f13e1a49175a979bce9025` (= `version/v0.5.1` HEAD = INITIAL_VERSION_BASE, verified via `git log --oneline -3`: `057aaf1` DAG freeze #258).

All commands executed from the worktree root in Git Bash on Windows, node v24 (fnm default).

| # | Command | Exit code | Result |
| --- | --- | --- | --- |
| 1 | `git -C . status` / `git log --oneline -3` | 0 | Clean tree at baseline `057aaf1` before any write. |
| 2 | `pnpm install --frozen-lockfile` | 0 | `node_modules` was absent; installed from the untouched `pnpm-lock.yaml`. Lockfile unchanged (`git diff 057aaf1 -- pnpm-lock.yaml` empty). |
| 3 | `pnpm --filter @ecf/admin test` (fail-first, BEFORE creating `src/ui/console-observations.ts`) | 1 | EXPECTED RED. New suite `test/console-observations.test.ts` fails: `Error: Cannot find module '../src/ui/console-observations.ts' imported from .../test/console-observations.test.ts`. Legacy admin regression green in the same run: 126 passed / 4 skipped. Raw: `raw/fail-first-test.out.txt`. |
| 4 | (TDD iteration) `pnpm --filter @ecf/admin test` after first module draft | 1 | 37-suite run: 2 failed — `U02-E` (empty detection fixture used `{jobs: []}`; projector treats a top-level empty array as the verified-empty shape) and `U02-NEG-PROVIDER` (unknown-state observation must retain observed configuration facts with `live_verified:false`). Fixed fixture + provider projection; no oracle was weakened. Raw output not captured for this intermediate iteration; both fixes are covered by the final green run. |
| 5 | `pnpm --filter @ecf/admin test` (final) | 0 | GREEN. `Test Files 7 passed / 2 skipped (9)`; `Tests 163 passed / 4 skipped (167)` — includes the new `console-observations.test.ts` (37 tests) plus the full legacy admin suite (regression). Raw: `raw/test-green.out.txt`. |
| 6 | `pnpm --filter @ecf/admin typecheck` (`tsc --noEmit -p tsconfig.json`) | 0 | Clean, no diagnostics. Raw: `raw/typecheck.out.txt`. |
| 7 | `git status --porcelain` / `git diff 057aaf1 -- pnpm-lock.yaml` | 0 | Only the reserved write set is touched: `packages/admin/src/ui/console-observations.ts`, `packages/admin/test/console-observations.test.ts`, `verify/v0.5.1-u02-view/`. No server.ts / pages.ts / environment-pages.ts / CP source / lockfile changes. |
| 8 | `sha256sum` over evidence files; `git hash-object` over touched files | 0 | Identities recorded in `EVIDENCE.md` and `SHA256SUMS` (sums file excluded from itself). |
| 9 | `git add` + `git commit` (conventional, references #265) | 0 | See commit on branch `task/v0.5.1-u02-265`. |
| 10 | `git push -u origin HEAD` | 0 | Pushed to `kaicreator-mm/runx` as `task/v0.5.1-u02-265`. |
| 11 | `gh pr create -R kaicreator-mm/runx --base version/v0.5.1 --head task/v0.5.1-u02-265 ...` | 0 | PR URL recorded on issue #265 terminal comment. |
| 12 | `gh issue comment 265 -R kaicreator-mm/runx ...` | 0 | Terminal status comment posted (PR URL + PASS + evidence summary; does not duplicate the LOCAL_CLAIM). |

## Failure handling honored

- 401/503 (and any non-2xx/transport failure) are never flattened to `[]`/`0` — oracle `U02-NEG-FLATTEN`, `U02-D`, `U02-UA`.
- Local FS `/storage` bytes carry explicit `local_fs_path` scope; partial walk error and missing backend render UNKNOWN, never partial/zero totals — `U02-NEG-LOCAL-ONLY`, `U02-NEG-PARTIAL`, `U02-U`.
- Failed/never-observed network proxy probe can never render healthy (UNREACHABLE / UNKNOWN; elapsed time is not evidence) — `U02-NEG-PROBE`.
- Optional OCI/npm/PyPI reuse without live scoped owner telemetry stays UNKNOWN; `not_measured` is never coerced to zeros; no invented hits/GB savings — `U02-NEG-REUSE`, `U02-U`.
- Offered price is kept strictly separate from real spent cost; configured provider is kept strictly separate from live-verified — `U02-NEG-COST`, `U02-NEG-PROVIDER`.
- NodeImage and RuntimeRevision stay distinct owner domains; no revision inventory without a known ID — `U02-NEG-KINDS`.
- Sensitive joins require equal non-null tenant provenance, else DENIED with zero disclosure — `U02-NEG-TENANT`.
- No secret material in projections (key-based redaction) — `U02-NEG-SECRET`.

## Not run (explicit negatives)

- Browser E3 (SSR rendering, 390px, no-JS): **NOT_RUN** — separate Q02 qualification owns it.
- Real CP/Admin server integration over HTTP: **NOT_RUN by design** — this node ships a pure fixture-tested leaf projector; W01 owns route integration.
- Root `pnpm test` (whole monorepo): **NOT_RUN** per dispatch instruction; `@ecf/admin` full package suite is the legacy regression and is green.
- No real cloud/OSS/proxy/reuse telemetry is claimed by this evidence.

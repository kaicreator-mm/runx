# Q04 (#311) — v0.5.1 Version Closure local validation evidence (r1-20261012)

```ini
TASK=Q04_VERSION_CLOSURE  ISSUE=#311  CONTROLLER=#258  ROLE=REAL_VALIDATION_AGENT
EXACT_SUBJECT=version/v0.5.1@f37de9a1b202f5f486ac3e419b59eec7bd4f8720
EXACT_TREE=c4bd1cce57bc373219d26948f7caeace0b9d0022
CLAIM=<LOCAL_VALIDATION_CLAIM posted before work (issuecomment-6121076651)>
WORKTREE=runx-i311-q04val (branch task/runx-i311-q04val, created from raw SHA, never short-name DWIM)
SESSION=ONE local validation session, source READ_ONLY, evidence-only; ZERO product source edits
RESULT=ALL closure gates real PASS on the exact candidate; findings routed below; RELEASE_PASS not asserted here
```

## 1. Identity and host (measured, not assumed)

| Fact | Value | Evidence |
| --- | --- | --- |
| live ref re-read before claim | `version/v0.5.1` == f37de9a1…/tree c4bd1cce… (mirror fetch fast-forward 332b577→f37de9a observed) | session transcript + claim |
| worktree HEAD == subject | f37de9a1b202f5f486ac3e419b59eec7bd4f8720 (tree c4bd1cce…) byte-verified | raw/00-identity.txt |
| re-pin delta is evidence-only | `git diff --name-only 332b577 f37de9a1` ⊆ verify/ (product sources byte-identical: packages/, package.json, pnpm-lock.yaml diff EMPTY) → Q03 run2 PASS subject (332b577) has identical product bytes to the final candidate | raw/00-identity.txt |
| Windows host | Windows 11 x64 (MINGW64_NT-10.0-26300), node v24.21.0, pnpm 10.15.1 (== packageManager pin), engines node>=24 satisfied | raw/00-identity.txt |
| Ubuntu host | WSL2 Ubuntu 26.04.1 LTS, kernel 6.18.40.1-microsoft-standard-WSL2, node v24.21.0, pnpm 10.15.1 | raw/wsl-02-*.log |
| journey attribution | Q01 subject 7d3e3e8 ✓ancestor; Q02 subject 7d3e3e8 ✓ancestor; Q03 run2 subject 332b577 ✓ancestor (product bytes == candidate); Q03 evidence PR #388 merged AT f37de9a1 (== candidate) | raw/00-identity.txt |

## 2. Gate results (command, exit code, counts)

| # | Gate (JIT item) | Command(s) | Result |
| --- | --- | --- | --- |
| 1 | clean locked install | `pnpm install --frozen-lockfile` (Windows worktree) | EXIT=0, 12.8s, lockfile untouched (raw/01) |
| 2 | full typecheck | `pnpm -r typecheck` | EXIT=0, all 13 packages Done (raw/02) |
| 3 | full regression | `pnpm test` (vitest run) | run1 EXIT=1: 2 timing flakes in @ecf/node-agent assignment-redelivery.regression.test.ts under parallel load (harnessError budget + macrotask budget; isolated rerun 2/2 PASS). run2 EXIT=0: **148 files passed \| 6 skipped (154); 2481 tests passed \| 87 skipped (2569); 0 failed** (raw/03, raw/03b, raw/03c-isolated) |
| 4 | Ubuntu/WSL source-package install + runtime | git-archive tarball (sha256 fe9d66f4…) → `pnpm install --frozen-lockfile` → `--help` → `e2e --json` → real serve 18787: health/pool register/submit/submit-replay/status/logs/artifacts/evidence | ALL EXIT=0 (raw/wsl-02; run1 with wrong pnpm 12.8.1 preserved raw/wsl-01) |
| 5 | Admin surface (Ubuntu) | no-bootstrap boot → exit 1 fail-closed, correct message, no listener; boot with ECF_ADMIN_PORT: root 302, /login 200, bad login 401 | raw/wsl-02, raw/wsl-03 |
| 6 | Windows CLI key paths | `e2e` 26/26 PASS; real serve 18790: pool register, submit (created), submit (replay of existing — AC8), status/logs/artifacts/evidence | ALL EXIT=0 (raw/win-01..05) |
| 7 | SQLite existing-state upgrade/open + rollback/refusal + recovery | real v0.3.0 DB (uv=0, hot rollback journal) → head 2 additively, rows preserved; real v0.5.0 DB (uv=1) → migration 2 applied, rows preserved; uv=3 → `IncompatibleStoreSchemaError`, file byte-identical (sha256 before==after); candidate serve on migrated DB + submit + SIGKILL → reopen integrity ok, both jobs survive | **13/13 PASS** (q04-sqlite.mjs, raw/sqlite-*) |
| 8 | #376 affected delta | focused composition.test.ts 14/14 incl. named "Q03-P1 repair" (exact K01 revision identity, same-digest decoy denied via exact Job↔Revision binding, foreign-tenant legacy-runtime denied, R3 libc unfabricated, heartbeat assignment carries the 4-field immutable identity); main-wiring 3/3 incl. named WIR001-K5/K6; assignment/currentness covered by suite + full run2 | focused-376-*.log, 03b |
| 9 | A01 final-candidate revalidation (NEW Q04 dispatch, no #282 backfill) | real CP+admin processes, real sessions/CSRF: deny-before-signing 401/403 with ZERO CP effects (5 vectors); unsafe/foreign zero-effect (6 vectors, jobs count unchanged); tenant binding (foreign revision 404 no-oracle, foreign session 403); signed C02 positive 202 created=true; **idempotent same-intent created=false same job, no new row**; bearer positive + viewer/foreign/guessed negatives; disabled-user live-session refusal | **20/20 PASS** (q04-a01.mjs, raw/a01-*) |
| 10 | Q02 residuals per approved dispositions | /jobs aria-current="page" count=3 (U01-P2 stays DEFER_WITH_EXPLICIT_RESIDUAL, not critical-journey blocking — /jobs renders and links verified); tokens err= redirect present but flash not rendered (P3 stays deferred); BUILDING capture NOT fabricated (observation gap) | raw/q02-residual-* |
| 11 | fresh Hidden Validation (exact candidate) | private pack `runx/v0.5.1` in kaicreator-mm/hidden-validation, branch `runx-v0.5.1-hidden-pack-r1` @ b26600577471c3b43f5da534c1b364f8ccb4b85b, dir checksum (git-archive) c331771e…; identity gate verifies HEAD==candidate before probes | **PASS 15/15, 0 FAIL, 0 NOT_RUN** (raw/hidden-validation-public-safe.json; private detail stays in the private repo) |
| 12 | packaging / installability | distribution model = **Node>=24 direct-TS source (no build step)** per CLI README/AGENTS; source-package install exercised natively on BOTH intended hosts (Windows worktree; Ubuntu clean tarball extraction). `lint`/`build`/`package` scripts: **NOT_CONFIGURED** in all 14 package.json — recorded as such, no PASS invented; no binary installer invented | raw/wsl-*, raw/01, this file |
| 13 | CI/Woodpecker | remote CI executor NOT_RUN in this dispatch (infrastructure unavailable to validator); local real typecheck/test executed on BOTH platforms instead; any ADS waiver is a Controller decision | NOT_RUN (truthful) |

## 3. Findings routed (validator makes NO product edits)

| ID | Severity | Finding | Disposition |
| --- | --- | --- | --- |
| Q04-OBS-01 | P3 (test infra) | `assignment-redelivery.regression.test.ts` timing-budget flake under full-suite parallel load (run1 2 failed → isolated 2/2 PASS → full run2 clean; macrotask/harnessError budgets load-sensitive) | routed for test-budget tuning; NOT a product defect at this candidate |
| Q04-OBS-02 | P3 (doc) | admin README documents bootstrap failure as "exit 2"; implementation exits 1 (measured; server.ts process.exit(1)) | doc nit, routed |
| Q04-OBS-03 | P3 (UX) | standalone `packages/admin/src/main.ts` parses no args — `--port`/`--host`/`--db` silently ignored (env vars are the documented standalone path; `ecf admin` wrapper parses flags) | observation, routed |
| U01-P2-duplicate-aria-current | P2 (carried) | /jobs aria-current=3 — unchanged on final source, verified live | stays DEFER_WITH_EXPLICIT_RESIDUAL per Controller; must ride release notes |
| q02-tokens-err-flash-dropped | P3 (carried) | err= flash not rendered — unchanged, verified live | stays deferred per Controller |
| A01 #282 provenance gap | P2 (carried) | historical LOCAL claim/terminal absent | preserved exactly; no backfill; behavior revalidated under this Q04 dispatch (gate 9) |

## 4. Raw files

`raw/` — every command log with exit codes; `hidden-validation-public-safe.json` (public-safe only);
SHA256SUMS covers EVIDENCE.md and all committed evidence bytes (see manifest in this directory).

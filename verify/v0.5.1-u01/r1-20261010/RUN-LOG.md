# U01 run log — r1-20261010

Worker: local parallel builder, worktree `C:\xDev\kAiCreator\runx\runx-i264-u01`,
branch `task/v0.5.1-u01-264`, JIT base `057aaf162389152f91f13e1a49175a979bce9025`.
All commands run inside the worktree on Windows / Git Bash, node v24.21.0 (fnm default).

| # | Command | Exit | Result |
|---|---------|------|--------|
| 1 | `pnpm install --frozen-lockfile` | 0 | lockfile up to date, node_modules present (workspace pre-installed) |
| 2 | `pnpm --filter @ecf/admin test` (baseline, before any edit) | 0 | 6 files passed, 2 browser files skipped; **126 passed / 4 skipped** (raw: `raw/baseline-test.txt`) |
| 3 | `npx vitest run --project @ecf/admin test/console-nav.test.ts` (fail-first, new test vs unmodified pages.ts) | 1 | **14/14 failed** as required — old nav lacks the six-menu IA (raw: `raw/failfirst-console-nav.txt`) |
| 4 | same command after implementing NAV_GROUPS in pages.ts | 0 | 14/14 passed (raw: `raw/green-console-nav.txt`) |
| 5 | `pnpm --filter @ecf/admin typecheck` | 2 then 0 | first run flagged two strict-null test issues (fixed in test, not by weakening tsconfig); final exit 0 (raw: `raw/typecheck.txt`) |
| 6 | `pnpm --filter @ecf/admin test` (full package regression, after fixing two stale UX001/UX002 legacy-nav assertions and rewording the 接入 placeholder to avoid CP vocabulary on environment pages) | 0 | **140 passed / 4 skipped** (126 baseline + 14 new; raw: `raw/test-full.txt`) |

Intermediate failures found and fixed during the run (all visible in raw logs):

- `test/console-nav.test.ts` strict-null errors under `noUncheckedIndexedAccess` (test-side fix).
- `ui-environments.test.ts` UX001-P2 Save-then-Release: environment pages must not
  contain CP vocabulary `/\b(lease|leases|provider|incarnation|enforcer)\b/i`; the
  first draft of the 接入 placeholder used the English word "Provider" in the shared
  nav. Reworded to "云接入 / 固定池状态" — nav stays inside the UX001 boundary contract.
- `ui-environments.test.ts` UX001-MN-legacy_regression and `ui-execution.test.ts`
  UX002-MN-legacy_regression asserted the old top-level groups
  (概览/计算/网络/存储/应用/配置) "render exactly as before". U01's frozen authority
  (PRODUCT-FREEZE-v0.5.1 §3) replaces that IA, so both assertions were minimally
  updated to the six-menu IA (old roots checked absent as `nav-summary` labels;
  href uniqueness checks unchanged and still green).

No `pnpm test` at repo root (per task pack). No browser/server started; all
rendered-HTML oracles are unit-level over `layout()` plus the existing fastify
inject stacks. Browser E3 qualification: **NOT_RUN (Q02 scope)**.

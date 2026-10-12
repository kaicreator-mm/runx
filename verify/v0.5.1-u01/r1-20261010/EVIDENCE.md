# U01 evidence — r1-20261010 (terminal PASS, task-level — not a release claim)

## Identity

- Repository: `kaicreator-mm/runx`, Issue #264, Task Pack U01 (W0)
- Branch: `task/v0.5.1-u01-264`, based on JIT `057aaf162389152f91f13e1a49175a979bce9025` (= version/v0.5.1 HEAD)
- Code commit (write set): `c6c7377919c4742e5b6242e46329e72a7b27b795`
- Write-set tree (`git write-tree` at code commit): `55cdaad00d53fcfcf349e4a0565a0406cc60e974`
- Evidence commit: follows this file (see PR for final branch HEAD)
- `git diff --name-status 057aaf1..c6c7377`:

```text
M	packages/admin/src/pages.ts
A	packages/admin/test/console-nav.test.ts
M	packages/admin/test/ui-environments.test.ts
M	packages/admin/test/ui-execution.test.ts
```

- Blob SHAs at code commit:
  - `packages/admin/src/pages.ts` = `e6e2ed626c5dd1e185a7de62f36f7025a3820d28`
  - `packages/admin/test/console-nav.test.ts` = `b362d0b9962d79ab88136086e873bc02b2deb4a7`
  - `packages/admin/test/ui-environments.test.ts` = `18d2474dbf6a0242278ddf76944778cf46c82aaf`
  - `packages/admin/test/ui-execution.test.ts` = `fa6a94ef879ba83afded7d3449f315d0fdc8ced8`

## Deviation from the strict three-path write set (source-backed, required for green)

The issue's own write set allows "existing admin nav/CSS test file **or** NEW
packages/admin/test/console-nav.test.ts". Two existing test files contain admin
nav regression oracles that assert the pre-U01 IA "renders exactly as before";
they necessarily stale out when the frozen six-menu IA replaces NAV_GROUPS:

- `packages/admin/test/ui-environments.test.ts` (UX001-MN-legacy_regression, ~line 1628)
- `packages/admin/test/ui-execution.test.ts` (UX002-MN-legacy_regression, ~line 1321)

Both were updated minimally: new frozen group labels asserted present, old roots
(应用/配置) asserted absent as `nav-summary` labels, all href-uniqueness and
no-collision checks kept verbatim. No production code outside `pages.ts` touched;
`server.ts`, `application-api.ts`, `ui/environment-pages.ts`, `ui/menu.ts` untouched.

## Label source mapping (nav label → authority)

| Nav label (group / subhead / item) | Source |
|---|---|
| 概览 (group), 平台总览 (item → `/`) | PRODUCT-FREEZE-v0.5.1.md §3 #1; L2 R1 §10 row 概览 → 平台总览 |
| 负载 (group); 负载列表 (→`/jobs`), 创建负载 (→`/jobs/new`), 执行记录 (→`/executions`) | PRODUCT-FREEZE §3 #2 "负载列表 / 创建负载 / 执行记录"; L2 R1 §10 负载 rows |
| 资源 (group); 计算 / 存储 / 网络 (subheads); 节点 / 云资源 / 镜像 / 报价； 产物与日志； 拓扑 / 出口与链路 | PRODUCT-FREEZE §3 #3 "计算 / 存储 / 网络, 网关 under 网络"; item labels = legacy pages.ts labels preserved; L2 R1 §10 资源 rows |
| 网关 (placeholder under 网络) | PRODUCT-FREEZE §3 #3 "网关 under 网络 (not another first-level menu)"; no dedicated SSR route exists → honest non-link placeholder |
| 环境 (group); 运行环境 (→`/environments`); 依赖与缓存 (placeholder) | PRODUCT-FREEZE §3 #4; L2 R1 §10 环境 rows; 依赖与缓存 has no owner route (OPTIONAL_GATED, L2 U05) → placeholder |
| 集成 (group); 接入 / 接出 (subheads); CI 集成 (→`/woodpecker`); 云接入 / 固定池状态 (placeholder) | PRODUCT-FREEZE §3 #5 接入/接出; L2 R1 §10 集成 rows; 接入 has no dedicated SSR view → placeholder (worded without CP vocabulary per UX001 boundary contract) |
| 设置 (group); 系统配置 / 用户与权限 / 审计与诊断 (subheads); 设置 (→`/settings`), 用户 (→`/users`), API 令牌 (→`/tokens`), 审计 (→`/audit`), 验证报告 (→`/reports`) | PRODUCT-FREEZE §3 #6; L2 R1 §10 设置 row |

The issue text and PRODUCT-FREEZE agree on every required label; no irreconcilable
conflict found. 负载 sub-destination names come from the Product freeze document
itself (负载列表/创建负载/执行记录), matching L2 R1 §10.

## Contract results

- Six top-level groups exactly 概览/负载/资源/环境/集成/设置, frozen order: PASS (unit SSR oracle)
- Old roots 计算/网络/存储/应用/配置 gone as top-level (计算/存储/网络 survive only as 资源 subheads; 网关 under 网络): PASS
- All legacy GET links preserved exactly once: /jobs /nodes /leases /network /storage /environments /woodpecker /settings /users /tokens (+ /jobs/new /images /market /topo /audit /reports): PASS
- No POST redirect in nav; no-JS GET nav (native `<details>`/`<summary>`, plain anchors, no scripts/handlers in nav region): PASS
- Labels/attributes HTML-escaped (verified with hostile extraNav label + title): PASS
- Keyboard/active focus: real `<a href>` links (tabbable), native disclosure toggle, active item gets `aria-current="page"`, active group renders `<details open>`: PASS (markup-level; real browser focus walk = Q02)
- 390px responsive basic CSS: `@media (max-width:640px)` restyles header nav (full-row, horizontal scroll, in-flow panels): PASS (CSS presence oracle; visual qualification = Q02)
- extraNav seam adaptation: /environments, /executions, /audit dedupe into their groups by href with keys preserved for active mapping; ungrouped entries (/selftest, future module nav) still append: PASS
- Package regression: `pnpm --filter @ecf/admin test` = 140 passed / 4 skipped (baseline 126 + 14 new); typecheck exit 0: PASS

## Explicit negative results / NOT_RUN

- Browser E3 (real rendered nav interaction, 390px drawer, focus order): **NOT_RUN — Q02 scope** per task pack; not claimed.
- 网关 / 依赖与缓存 / 接入 independent SSR views: **NOT_IMPLEMENTED (U-gated)** — no owning route exists and server.ts is outside the write set; rendered as labelled non-link placeholders instead of dead hrefs.
- 验证报告/审计 deep content behavior: unchanged (owned by server.ts, untouched).
- No new state owner, no route-registry edit, no Workload state machine, no auto-success: by construction (pages.ts presentation layer only).

## Raw outputs

`raw/baseline-test.txt`, `raw/failfirst-console-nav.txt`, `raw/green-console-nav.txt`,
`raw/typecheck.txt`, `raw/test-full.txt` — see `SHA256SUMS`.

# Runx v0.6.3 Admin-Web — Feature-Aligned UI / Interaction Design

## R2 — 中文界面与导航去重（2026-11-08）

**本轮仅调整设计原型，不变更 v0.6.3 功能范围、API 或 ADS Task DAG。**

- 用户界面统一使用中文标签，包括主菜单、二级菜单、标题、状态说明、表格列名和常见按钮；保留 Woodpecker、MCP、SSH、API、Dockerfile、ID、vCPU、GiB 以及实际 ID / path / 原始命令等必要技术名词。
- 移除环境、集成、设置中与侧边栏重复的页内 Tab；资源页面同样移除重复 Tab。
- 环境：`环境实例` → `构建运行时` → `执行历史` 由左侧菜单直接访问。环境详情中的状态、生命周期操作、执行历史、检查点改为同页纵向模块，不再通过 Tab 切换。
- 集成：`集成概览` 是导航入口；`Woodpecker 配置`、`MCP 状态`、`能力状态`、`诊断报告`、`验证报告` 都是独立页面。
- 设置：`默认设置`、`用户与权限`、`访问令牌`、`审计日志`、`我的账号` 都是独立页面。
- 资源：`租约管理`、`固定资源池`、`基础镜像`、`SSH 公钥`、`拓扑摘要` 全部通过侧边栏导航，详情不再重复展示这组 Tab。
- 中文状态显示层映射原始后端状态枚举，但不修改枚举值、权限判断或提交契约。
- 修正离线字体未加载时动态按钮图标显示为图标名称的问题。

### R2 菜单树

```text
工作台
  └─ 运行概览
任务
  └─ 任务列表
资源
  ├─ 租约管理
  ├─ 固定资源池
  ├─ 基础镜像
  ├─ SSH 公钥
  └─ 拓扑摘要
环境
  ├─ 环境实例
  ├─ 构建运行时
  └─ 执行历史
集成
  ├─ 集成概览
  ├─ Woodpecker 配置
  ├─ MCP 状态
  ├─ 能力状态
  ├─ 诊断报告
  └─ 验证报告
设置
  ├─ 默认设置
  ├─ 用户与权限
  ├─ 访问令牌
  ├─ 审计日志
  └─ 我的账号
```

## 1. Source baseline

- Repository: `kaicreator-mm/runx`
- Branch: `version/v0.6.3`
- Exact source HEAD inspected: `71159f135f18fad1a2b586cdacf1902a0a614d34`
- Design target: the current Admin-Web feature/API surface at that source revision, not a generic cloud dashboard.
- Prototype: `runx-v063-admin-ui-feature-aligned.html` (R2 revised UI)
- This is a static interactive prototype. It does not call the Runx API, authenticate, mutate GitHub, provision cloud resources, create workers, or execute commands.

Primary source files:
- [Admin-Web route composition](https://github.com/kaicreator-mm/runx/blob/71159f135f18fad1a2b586cdacf1902a0a614d34/packages/admin-web/src/main.ts)
- [Admin-Web JSON client](https://github.com/kaicreator-mm/runx/blob/71159f135f18fad1a2b586cdacf1902a0a614d34/packages/admin-web/src/api.ts)
- [Environment / execution screens](https://github.com/kaicreator-mm/runx/blob/71159f135f18fad1a2b586cdacf1902a0a614d34/packages/admin-web/src/screens/environments/pages/mod.ts)
- [Resource / lease screens](https://github.com/kaicreator-mm/runx/blob/71159f135f18fad1a2b586cdacf1902a0a614d34/packages/admin-web/src/screens/resources/screens.ts)
- [MCP status screen](https://github.com/kaicreator-mm/runx/blob/71159f135f18fad1a2b586cdacf1902a0a614d34/packages/admin-web/src/screens/integrations/mcp.ts)
- [Reports screen](https://github.com/kaicreator-mm/runx/blob/71159f135f18fad1a2b586cdacf1902a0a614d34/packages/admin-web/src/screens/integrations/reports.ts)
- [Verification screen](https://github.com/kaicreator-mm/runx/blob/71159f135f18fad1a2b586cdacf1902a0a614d34/packages/admin-web/src/screens/integrations/verification.ts)

Product authorities:
- [v0.6.3 product tracker #631](https://github.com/kaicreator-mm/runx/issues/631)
- [Standard MCP #632](https://github.com/kaicreator-mm/runx/issues/632)
- [ZCode Agent Runtime #633](https://github.com/kaicreator-mm/runx/issues/633)
- [Admin-Web Product/L2 freeze #725](https://github.com/kaicreator-mm/runx/issues/725)
- [Atomic SSR cutover #732](https://github.com/kaicreator-mm/runx/issues/732)

## 2. Product model: three v0.6.3 delivery lines

1. **Cell / Elastic Compute** — unified Cell-driven worker launch, networking/readiness, and Woodpecker elasticity.
2. **Standard MCP** — a standard MCP server and tool surface for image-build and worker lifecycle operations.
3. **Recoverable Agent Runtime** — ZCode + Tally execution with persistent NFS state and fresh-worker recovery.

These are not three Admin-Web dashboard sections with equal completion status. The parent v0.6.3 tracker and the MCP / Agent Runtime issues remain open at the inspected revision. The Admin UI must expose only capabilities backed by an actual Admin API and authoritative source.

### 2.1 Standard MCP boundary

At the inspected revision, the MCP package contains:
- `image_build_create`, `image_build_status`, `image_build_list`
- `worker_create`, `worker_status`, `worker_list`, `worker_release`
- Official SDK + Streamable HTTP `/mcp` server boundary.

The Admin-Web MCP screen is **read-only status/capability visibility**. It does not become a browser MCP client and does not invoke MCP tools. The product issue also describes SSH connection information and agent SSH flow; do not claim that the complete SSH tool path is delivered solely because the base worker tools exist.

### 2.2 Agent Runtime boundary

ZCode/Tally persistent session recovery is an in-progress product lane, not an Admin-Web task console at this source revision. Do not invent an Agent Task queue, session browser, NFS dashboard, or resume button without an implemented Admin API.

## 3. Implemented Admin-Web capability inventory

| Domain | Source-backed screen/API capability | UI treatment |
|---|---|---|
| Session | Bootstrap, login/logout, current principal and CSRF session | Account context in shell; no client-side authority |
| Overview | `jobs_total`, `by_state`, `at` | Four compact status KPIs, state distribution, observed-at |
| Jobs | List, state filter, detail, attempt, timestamps, lease ID, result, exit code/message, paged logs, cancel request | Jobs list → Job detail → logs / eligible cancel |
| Capabilities | Cell / MCP / Agent capability records with configured, qualification, health and evidence | Read-only evidence table; UNKNOWN stays UNKNOWN |
| Leases | Current-tenant lease inventory; release; WebSSH; temporary SSH allow/close | Lease list → state/role-aware security actions |
| Fixed Pool | Fixed node inventory; registration form; CPU/memory/arch/region/heartbeat | Separate from elastic Cell Worker lifecycle; registration does not mean online |
| Node Images | Image revision inventory and registration of an existing cloud image | Separate NodeImageRevision from RuntimeRevision |
| SSH Keys | Public key list, add, set default, delete; environment-sourced key is read-only | Never request, display or store private keys |
| Topology | Compute topology summary derived from leases and pool evidence; Network and Storage evidence planes | Summary only; no invented graph or healthy status |
| Environment build | Upload build context; Dockerfile path; source revision; platform; target; build args; async build status | Build Operation → publication/READY RuntimeRevision |
| Environment create | READY runtime revision, CPU, memory, max seconds, egress class, provider, regions | Schema-driven form → impact review → async Operation |
| Environment lifecycle | Execute, Save, Save & Release, Resume Current, Delete | State-gated actions, expected generation/state version, explicit confirmation |
| Execution | Execution history by Environment, operation ID, state, result, stdout/stderr refs and logs | Environment → execution history → result/log evidence |
| Checkpoint | Current checkpoint identity/hash/size and short-lived artifact access | Server-issued short-lived link only; never synthesize a URL |
| Woodpecker | Connection settings, write-only secrets, status and scaler start/stop where controllable | Admin-only mutations with confirmation |
| MCP | Authoritative MCP state, health, tools, source and observed time | Read-only; unknown tool catalogue is not zero |
| Reports / Verification | Bounded read-only report and verification lists/details, complete/truncated/unavailable | Evidence viewer only; no self-test/diagnostic trigger |
| Settings | Default provider/regions, schema revision, stale-provider confirmation | Dynamic schema form |
| Identity | Current-tenant user list/create, enable/disable, password reset; own password update | Admin-gated; password reset invalidates sessions |
| Tokens | Issue once, list metadata, revoke | Secret displayed once only |
| Audit | Read-only actor/action/target/detail rows | Evidence view |
| Search | Bounded search over authorized Jobs + Lease feeds | Do not describe as global full-text search |

## 4. Information architecture

Six primary navigation groups; all children map to an existing route or screen family. R2 navigation above supersedes any earlier descriptions of in-page tabs.

### 4.1 Overview
- Actual summary KPIs: total jobs and per-state counts.
- Data timestamp and current tenant scope.
- Recent jobs from the Jobs feed.
- Quick links to Jobs, Environments, Resources and Integrations.
- No CPU/memory/storage gauges or time-series chart without a matching API.

### 4.2 Workloads
- Jobs list.
- Job detail.
- Execution state and paged logs.
- Cancel only when the authoritative job feed says it is eligible and the principal is allowed.

### 4.3 Resources
- Leases.
- Fixed Pool nodes.
- NodeImageRevision registry.
- SSH public keys.
- Compute topology summary / Network / Storage evidence.
- Fixed nodes and elastic leases remain distinct resource concepts.

### 4.4 Environments
- Environment instances.
- Runtime build.
- Environment creation.
- Execution history.
- Environment detail: lifecycle, checkpoint, execution evidence.
- `/executions` is an Environment-scoped execution-history entry, not an invented global DAG explorer.

### 4.5 Integrations
- Woodpecker.
- MCP status.
- Capabilities.
- Reports.
- Verification.

### 4.6 Settings
- Default provider/regions.
- Users and permissions.
- API Tokens.
- Audit.
- My Account.

## 5. Core interaction contracts

### 5.1 List → detail → related evidence → eligible action

Use the object that owns the state as the action context:
- Job list → Job detail → logs/result → cancel request.
- Lease list → lease actions.
- Environment list → Environment detail → lifecycle and execution evidence.
- Report list → report detail.

Do not place global destructive actions in a generic dashboard card.

### 5.2 Schema-driven progressive forms

- Form fields/options/validation are sourced from server schema and current capabilities.
- Preserve values after validation failure or moving between wizard steps.
- Separate normal inputs from advanced settings.
- Show a review/impact summary before mutation.
- Destructive operations require explicit confirmation.
- The server rechecks role, tenant/object ownership, schema revision, state/generation and idempotency.

### 5.3 Asynchronous operation semantics

Keep these states distinct:
- accepted
- queued
- running
- succeeded
- failed
- cancelled
- ambiguous / outcome unknown

HTTP acceptance is not operation completion. After submission, show the operation ID and poll/read back the authoritative state. An ambiguous result must never be rendered as success.

### 5.4 Permission and secret boundaries

- Viewer: read-only.
- Operator: only the server-authorized operational actions.
- Admin: identity, integration and privileged SSH/settings actions.
- UI visibility is not authorization; backend role and tenant checks remain authoritative.
- Secret fields are write-only. Token values appear only once. Private SSH keys never enter the UI.

### 5.5 Unknown and partial data

- UNKNOWN is not healthy, zero, empty, or unavailable.
- Truncated report scans are not complete inventories.
- Missing heartbeat does not mean online.
- Missing topology/network/storage evidence must remain visibly unknown.

## 6. Explicit exclusions from the prototype

The following were intentionally removed from the previous design because the inspected API surface does not support them as Admin-Web functionality:

- CPU / Memory / Storage utilization dashboard.
- 24-hour task trend chart.
- Worker totals / online totals inferred from unrelated records.
- Full network/storage topology graph.
- Job creation wizard.
- Fixed-node start/stop controls.
- Node-image build/bake workflow inside the NodeImageRevision registry.
- Browser-side MCP tool execution.
- ZCode Agent Task / Tally session management console.
- Self-test or diagnostic execution buttons.
- Global full-text search.

## 7. Route-to-screen mapping

| Existing route family | New navigation destination |
|---|---|
| `/`, `/search` | Overview / global bounded search |
| `/jobs` | Workloads → Jobs |
| `/resources` | Resources → Leases / Nodes / Topology |
| `/pool` | Resources → Fixed Pool |
| `/images` | Resources → Node Images |
| `/ssh-keys` | Resources → SSH Public Keys |
| `/environments` | Environments → Instances / Build |
| `/executions` | Environments → Execution History |
| `/capabilities`, `/integrations` | Integrations → Capabilities / Woodpecker / MCP / Reports / Verification |
| `/settings` | Settings → Defaults |
| `/users`, `/account` | Settings → Users / My Account |
| `/tokens`, `/audit` | Settings → API Tokens / Audit |

## 8. Visual direction

Preserve the visual language the user approved:
- Deep navy sidebar.
- White content surfaces on a light neutral canvas.
- Blue primary actions.
- Compact, high-contrast KPI cards.
- Fine borders, restrained shadows and consistent spacing.
- Small, dense operational tables with readable status pills.
- Responsive navigation and stacked content on narrow viewports.

Change the content model, not the visual quality. The Overview remains the visual anchor but its cards are restricted to fields supplied by the summary API.

## 9. Product status / cutover caveat

- v0.6.3 product tracker #631 remains open.
- Standard MCP #632 and Agent Runtime #633 remain open.
- Admin-Web Product/L2 #725 remains open.
- Atomic SSR cutover #732 remains open.
- Therefore this HTML is a feature-aligned design prototype, not evidence that the UI cutover, full version release, production deployment or every v0.6.3 product lane is complete.
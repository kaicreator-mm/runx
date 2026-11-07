# v0.6.3 Admin-Web R2 — 正式 UI 开发基线

> **Owner 审批：2026-11-08** · 关联 [#808](https://github.com/kaicreator-mm/runx/issues/808)、[#696](https://github.com/kaicreator-mm/runx/issues/696)、[#725](https://github.com/kaicreator-mm/runx/issues/725) · **设计状态：R2 ACCEPTED / 原 UI 设计 REJECTED** · **工程状态：NOT IMPLEMENTED**

## 权威顺序

1. v0.6.3 当前 backend API / typed contracts / 安全负例 / 已有产品功能：**功能与行为权威**。
2. 本目录 `prototype.html` 和 `functional-design.md`：**视觉、导航、文案、交互与体验权威**。
3. 本目录 `feature-parity.md` 与 #725 的冻结矩阵：**新旧功能、API、权限和路由迁移验收权威**。
4. 旧版 Fastify SSR、UI-v2 SSR 与此前 standalone Admin-Web 视觉/导航：**仅保留运行兼容及迁移用途，不再作为 UI 设计验收参考**。

此目录是正式的**开发输入及验收规范**。原型中的业务指标、状态、ID、URL 仍是演示数据，不得解释为真实 API 响应。

## 可交付资产

| 文件 | 用途 |
| --- | --- |
| [prototype.html](./prototype.html) | Owner 选定的 R2 单文件交互参考；请通过浏览器预览 |
| [functional-design.md](./functional-design.md) | 功能盘点 / 用户操作路径 / API 约束 |
| [feature-parity.md](./feature-parity.md) | 应实施的 Route / Screen / Action / Authority 验收矩阵 |
| [changelog.md](./changelog.md) | R2 中文统一及菜单去重变更 |
| [design-qa.md](./design-qa.md) | 原型级测试证据；**不是运行时代码测试** |

**R2 原型字节身份：**
- UTF-8 HTML：**81,675 bytes**；SHA256 `5a8368813015ccf162120bb3f5edca09b5cadc381907bb099a48ad7ef5176b5a`；Git blob `ed94d54d4c5bf3e3fcf0d80fce362a66cf0a2506`。
- 提供给 Owner 的 R2 ZIP：394,225 bytes；SHA256 `fe68cbd5d2c4e4ca30655e925570c068dca1c4d7082fef3030420edbddfda86f`；ZIP 包括 PNG 预览及本目录纯文本文件。GitHub 仓库以此 HTML 作为交互源；PNG 只作辅助视觉证据。

## 设计不变项

- 默认中文 UI；原始 Job / Lease / Environment 状态编码、API path、外部产品及协议名称按需保留。
- R2 运行概览的视觉质量与布局为强制验收目标，替换的是无依据的样例数值，不是布局。
- 环境、集成、设置、资源的左侧二级菜单即为独立路由，禁止重复页面 Tab。
- 环境详情单页纵向组织状态、生命周期、执行、Checkpoint。
- 列表→详情→可用操作→影响预览→确认→权威异步状态追踪；所有权限与新鲜度由服务端决定。
- 没有服务端权威证据的项目不能冒充 Ready / Healthy / Zero；部分或未知内容必须如实可见。
- 仅一个正式 Admin-Web UI，`packages/admin-web` 独立构建；后端 `packages/admin` 仅 JSON Gateway / 业务权威；不得有第二套 UI。

## 开发交付边界

1. 新 R2 UI 应实施在现有 Git monorepo `packages/admin-web`，复用已有效的业务实现、单元测试与 typed JSON API，不重新造 Control Plane。
2. **现存 UI 源码暂不物理删除**：旧 SSR 的删除和根路径 / 深链接原子切换交给 #732，须以新 UI 完整验收及所有旧 API 行为安全契约保留为前提。
3. 当前源码的其他 UI 实施任务是否已闭环不代表 **R2** 已通过：需另行完成 R2 的实现验收与 Exact-SHA 证据。
4. 与 #760 的 central writer / #732 的 cutover writer 不得发生并行写集冲突。基于现有 Native Task DAG 补充 R2 的合规实施任务和写集，Owner 本对话已授权该正常开发推进，无需重复授权评论。
5. Node >=24 语法 + typecheck → 测试 → 自建 Woodpecker → 独立审核（有需要）→ 真实浏览器 E2E；无需 GitHub Actions。
6. 未完成的源码、CI、浏览器验收不得标注 PASS；禁止 main 合并、生产部署、真实云资源副作用。

**规范与协议优先级：** 功能与安全契约优于图中示例值；R2 视觉与交互规范优于被拒绝的旧 UI 表现。

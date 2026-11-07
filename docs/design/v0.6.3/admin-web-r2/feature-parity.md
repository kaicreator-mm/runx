# R2 开发与功能对照矩阵（v0.6.3）

本表记录 **已存在的功能/API** 对应 R2 UI 的目标页面、操作和证据。状态代表**设计要求**，不是开发完成声明。

| 功能 | R2 导航/页面 | 真实数据 / 已知 API 来源 | 必须呈现的交互 | 必须保留的约束 |
|---|---|---|---|---|
| 运行概览 | 概览 | `GET /api/v2/admin/summary` | 任务总数/分状态，观测时间，Jobs 快捷入口 | 无 CPU/内存/趋势等未经证实的 KPI |
| Jobs | 负载 / 任务列表 | `GET /api/v2/admin/jobs` | 状态过滤、列表、详情 | 原始状态保持真实性，未知不当空列表 |
| Job 详情 | 任务列表→详情 | `GET /api/v2/admin/jobs/:id`、`/:id/logs` | 尝试次数、Lease、结果、日志分页、取消请求 | `POST /:id/cancel` 仅按服务端允许动作；请求受理≠终态 |
| Leases | 资源 / 租约 | `GET /api/v2/admin/resources/leases` | 列表、释放、WebSSH、SSH 临时放行/关闭 | Role/Tenant/CSRF/确认/审计/凭据保护 |
| Fixed Pool | 资源 / 固定资源池 | `GET /api/v2/admin/pool`、`POST /pool/register` | 资源/心跳观测、登记节点表单 | 登记≠Agent 在线；与 Cell Workers 不混淆 |
| 基础镜像 | 资源 / 基础镜像 | `GET /api/v2/admin/images`、`POST /images/register` | NodeImageRevision 列表和登记 | 与 Dockerfile RuntimeRevision Build 区分 |
| SSH 公钥 | 资源 / SSH 公钥 | `GET/POST /api/v2/admin/ssh-keys`、`/default`、`/delete` | 增加、设默认、删除 | 不展示私钥，环境注入项只读 |
| 拓扑摘要 | 资源 / 拓扑摘要 | `GET /api/v2/admin/resources/topology` | 计算面资源关系/来源证据汇总 | Network/Storage UNKNOWN 不绘虚假图 |
| Runtime 构建 | 环境 / 构建运行时 | `/api/v2/admin/environments/builds/context`、`/builds`、`/builds/:id` | 上传→构建→Operation→READY Revision | 必须展示 build_id、进度、证据及失败 |
| Environment 列表 | 环境 / 环境实例 | `GET /api/v2/admin/environments` | 状态、Generation、State Version、Checkpoint、详情 | READY/CREATING/... 状态分明 |
| Environment 创建 | 环境 / 环境实例→创建 | `GET /api/v2/admin/environments/schema`、`POST /environments` | 动态表单→规格/出站→影响预览→提交 | READY runtime、tenant、配额、Revision/幂等 |
| Environment 生命周期 | 环境实例→详情 | `/environments/:id/{execute,save,release,resume,delete}` | 依状态可用操作、确认、Operation 状态跟踪 | Generation/State Version、Object ownership、不可冒充完成 |
| Executions | 环境 / 执行历史 | `/environments/:id/executions`、结果/日志 | Environment 归属执行→结果/日志 | 不冒充全局 Job DAG |
| Checkpoint | 环境实例→详情 | `/environments/:id/checkpoint`、`/checkpoint/artifact` | 当前检查点、制品短时访问 | 服务端签发安全 URL，不持久化签名 |
| Woodpecker | 集成 / Woodpecker | `/api/v2/admin/woodpecker/{status,settings}`、scaler start/stop | 连接配置、状态、显式启停 | write-only Token、权限与不确定状态 |
| MCP 状态 | 集成 / MCP | `GET /api/v2/admin/integrations/mcp` | 只读 Tool/Source/状态/证据 | 无注册来源时 UNKNOWN，不变成空目录 |
| Capabilities | 集成 / 能力 | `GET /api/v2/admin/capabilities` | 配置/资格/健康/证据 | Agent Runtime 产品规划能力不等于可用 UI |
| Reports | 集成 / 诊断报告 | `GET /api/v2/admin/integrations/reports[/:name]` | 目录与报告详情 | 只读、安全显示；不虚构自检触发 |
| Verification | 集成 / 验证报告 | `GET /api/v2/admin/integrations/verification` | 列表、结果、完整性 | truncated/unavailable 不等于空或 PASS |
| 设置默认值 | 设置 / 默认配置 | `GET/POST /api/v2/admin/settings/defaults` | schema 字段与 revision 绑定，保存确认 | 仅服务端已配置 Provider/Regions |
| 用户与账号 | 设置 / 用户与权限、我的账号 | `/api/v2/admin/users`、`/account/password`、`/identity/forms` | 用户创建/启禁用/重置及修改自身密码 | RBAC/租户归属，会话失效，敏感脱敏 |
| Tokens | 设置 / API Tokens | `/api/v2/admin/tokens`、`/:id/revoke` | 签发、显示一次、吊销 | 明文一次性、角色检查 |
| Audit | 设置 / 审计 | `GET /api/v2/admin/audit` | 事件只读表 | tenant/role/redaction |
| 搜索 | 全局搜索 | `GET /api/v2/admin/jobs` 与 Lease 授权数据投影 | 只搜可访问 Job/Lease | 不称作通用全文索引 |

## R2 与旧 UI 的切换门禁

- **所有现有功能经路由/行为/权限匹配及真实 API 测试通过**；上述表格有明确回执。
- **21 个左侧菜单入口** 与业务详情深链接可达；页面内无重复二级菜单 Tab。
- 中文文案按 R2，状态编码在接口层不更改；无失联误报、重复提交伪成功。
- 1440px、390px、键盘与 a11y 验证；基于 R2 原型的视觉对比。
- #725 原 98 条 legacy route/oracle 需要在 #732 中被显式替换或保留；不可降低历史安全测试。
- 删除旧 SSR + 整合唯一 Admin-Web 仅在最终新 UI 验收完成后执行。
- 每个 gate Node >=24 / typecheck / 自建 Woodpecker / Exact-SHA 实际运行后才可 PASS。

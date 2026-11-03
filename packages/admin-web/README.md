# Admin-Web — runx v0.6.3（唯一新界面）

此包是独立构建的浏览器前端，**不导入任何 `@ecf/admin` SSR、控制面、数据库、Node 服务端或 Provider 源码**。浏览器仅访问同源 `/api/v1/**` 和 `/api/v2/admin/**` JSON API。

## 构建 / 验证（Windows / Linux，Node ≥24）

从 monorepo 根目录运行：

```bash
pnpm install --frozen-lockfile
pnpm --filter @ecf/admin-web typecheck
pnpm --filter @ecf/admin-web test
pnpm --filter @ecf/admin-web build
pnpm --filter @ecf/admin-web dev:serve  # 开发/验收：127.0.0.1:8790，/api/** 同源代理到 127.0.0.1:8788
```

静态资源输出到 `packages/admin-web/dist/`：`index.html`、`main.js`、`api.js`、`form.js`、`app.css`。这是一套新 UI，并没有兼容旧 Admin HTML 的渲染代码。

## 部署契约

- 自带的 `dev:serve` 在本机只监听 127.0.0.1，静态路由仅开放 `/`、`/jobs`、`/resources`、`/environments`、`/executions`、`/capabilities`、`/settings`、`/tokens`、`/integrations`、`/audit`，旧 SSR 页面一律 404；`/api/**` 转发到本机 Admin API，携带同源 Cookie 和严格 CSP。它用于验证，**不是生产 TLS 终结器**。
- 浏览器以一个**同源**站点加载静态资源，并将 `/api/**` 原样反向代理至现有 `@ecf/admin` JSON 后端；不要开启跨域携带 Cookie 的 CORS。
- Admin 后端仅信任 loopback 代理的 `X-Forwarded-For` / `X-Forwarded-Proto`；后端不得绕过可信代理直接暴露。随附 `serve.mjs` 仅是 loopback HTTP 开发/验证服务器：它记录直接 socket peer，并按自身 HTTP 连接写入 protocol，不承担公网 TLS 终止或原始客户端 IP 传递。生产必须使用独立 TLS edge proxy，覆盖并清洗客户端提交的转发头，将可信客户端 IP 与外部 HTTPS scheme 写入转发头，再通过 loopback 连接 Admin 后端。会话 Cookie 的 Secure 属性依赖该可信 HTTPS protocol。
- 对 `/api/**` 不做 SPA 回退，也不返回旧 HTML 或登录跳转：必须是 JSON 401/403/503。
- 上文列出的明确前端路径才允许 SPA 回退到 `index.html`；旧版 HTML 路由必须在正式切换完成后**下线**。
- 为前端配置至少 `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`，并启用 HTTPS、SameSite/HttpOnly/Secure Cookie。源代码没有任何内联事件处理程序或运行时任意 HTML 注入。
- 默认状态未知或 CP 不可用时显示错误，不将其渲染为健康/空集合；未完成 API 的菜单显示不可用，不链接到旧 UI。

## Auth / JSON 边界

- `POST /api/v2/admin/login`：同一 LoginGuard、scrypt 和 HttpOnly 会话，输入 JSON，只返回 `{ok:true}`，不返回密码/会话值；必须提供与可信请求 Host/Protocol 完全匹配的 Origin，缺失或跨源均拒绝。
- `GET /api/v2/admin/bootstrap`：服务端身份、角色、租户、是否具有交互式会话和会话 CSRF；`no-store`。
- `POST /api/v2/admin/logout`：同一会话 CSRF 验证，销毁 session。
- `GET /api/v2/admin/jobs`：控制面只读、租户限定、按状态筛选、CP 响应 schema/归属必须可验证；不可用返回 JSON 503。
- `GET /api/v2/admin/capabilities`：只读、租户匹配的真实 v0.6 投影，UNKNOWN 不能当健康。
- `GET /api/v2/admin/summary`：从真实 CP 列表筛选并校验所有结果的租户归属，未知/失败返回 503，不造零。
- `GET/POST /api/v2/admin/settings/defaults`：动态设置表单描述、已配置 Provider 选项、CSRF/管理员写入、失效 Provider 明确确认及后端审计。
- `GET /api/v2/admin/leases`：只展示当前租户可验证的租约；缺失租户/不完整 CP 响应时拒绝。
- `GET/POST /api/v2/admin/tokens` 和 `POST /api/v2/admin/tokens/:id/revoke`：受控签发、一次性令牌明文和租户内撤销。
- `GET /api/v2/admin/audit`：管理员限定的真实审计列表。
- `GET /api/v2/admin/woodpecker/status`：只读、无密钥的 CI 配置/扩缩容摘要；Lease 状态保持 UNKNOWN。
- `GET /api/v1/environments`（API002）：复用既有签名与 tenant-bound 语义，新前端展示环境及执行入口的只读列表。

用户/角色管理与账号生命周期归 SEP02-03-IDENTITY（#730），不由基础 JSON 网关重复实现。\n\n浏览器仅存储可显示状态和**内存中的** CSRF，不存密码、Session Cookie（HttpOnly）和 Provider Token。后端仍独占用户、租户、鉴权、审计、操作执行及资源状态。

## 尚未满足的正式切换条件（不得发布为完成）

- **已提供只读 / 基础操作的页面不等于完整业务迁移：** 环境构建、创建、执行详情、保存/恢复/释放/删除；Lease 释放与 Node 注册；Images 构建/登记、完整 Woodpecker 设置与扩缩容控制；网络/存储检查、验证报告、账号改密与全部角色管理操作仍待迁移。
- 仍存在服务端 SSR 的旧页面 / CSS / `pages.ts`、`ui/menu.ts`；不能把候选分支称为“旧界面已删除”。
- 跨域安全/反向代理、完整登录与角色/CSRF/tenant/unknown 负例、URL 深链接、可访问性与 390px 浏览器 E3 尚待实测。
- 需先冻结 #725 的 Product/L2/DAG Amendment、正式 Task Claim、全量 Woodpecker 精确 SHA CI、独立审核；才允许一次性切换唯一 UI 并删除旧 SSR。只在全部 Web 代码/CI 完成后交由本地 Agent 做真实浏览器/Host E3。

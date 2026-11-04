# Admin-Web — runx v0.6.3（唯一浏览器界面）

Admin-Web 是独立构建的浏览器前端。它不导入 Admin SSR、控制面、数据库、Node 服务端或 Provider 实现；浏览器通过同源请求访问既有 JSON/API 权限边界。Admin 后端仍独占身份、角色、租户、CSRF、审计、操作执行与资源状态。

## 构建 / 验证（Windows / Linux，Node ≥24）

从 monorepo 根目录运行：

```bash
pnpm install --frozen-lockfile
pnpm --filter @ecf/admin-web typecheck
pnpm --filter @ecf/admin-web test
pnpm --filter @ecf/admin-web build
pnpm --filter @ecf/admin-web dev:serve
```

构建产物位于 `packages/admin-web/dist/`，包含 `index.html`、`app.css`、`main.js` 和其模块依赖。

## Admin 同源生产组合

- Admin 进程设置 `ECF_ADMIN_WEB_JSON=1` 后，同时启用 successor JSON routes 与 Admin-Web 静态 shell。默认静态目录为 `packages/admin-web/dist/`；需要时可通过可信进程配置 `ECF_ADMIN_WEB_DIST_DIR` 指定，不接受请求参数覆盖。
- Admin Fastify 在同一 origin 直接提供静态文件和 SPA shell。启用 shell 时，legacy SSR 页面 GET handler 不再注册，transitional `uiRouter` 也不再注册；仅保留 `/market`、`/nodes`、`/selftest` 三个 JSON-only 兼容读取以及 41 条受原有安全边界约束的 POST 兼容动作。浏览器 GET 由 Admin-Web 接管。
- `/api`、`/api/**` 永不进入 SPA fallback，继续由现有 JSON/API registrars 处理；未知 API 路径保持 API 404。
- `GET /market`、`GET /nodes`、`GET /selftest` 仅在 `Accept: application/json` 时进入受保护的兼容读取；普通浏览器导航返回 Admin-Web shell。对应 POST 仍使用原有 RBAC、session/CSRF 与审计权威，并以 JSON 响应供 Admin-Web 使用。
- `POST /images/build` 与 `POST /images/bake-full` 保留为有明确 sunset 条件的兼容动作。Admin-Web 使用同源表单、会话 CSRF、管理员角色检查和显式费用确认；构建候选仅从当前租户可见的 Bound/Active lease 读取，服务端仍重新验证，不创建第二套云操作 authority。
- `dev:serve` 仍是 loopback 开发/验收服务器，不是生产 TLS 终结器。它只代理 `/api`、`/api/**` 与一组显式 allowlist 的同源兼容请求：`/market`、`/nodes`、`/selftest` 的 JSON 读取，市场轮询/本机节点/selftest 的受保护 POST，以及 `/images/build`、`/images/bake-full` 两个 CSRF 表单动作；普通 HTML 导航仍只返回 Admin-Web shell，不代理旧 SSR 页面或直接访问 CP。生产继续使用受信任的 TLS edge proxy；不得开启跨域携带 Cookie 的 CORS。Admin 后端只信任 loopback 代理的转发头。
- 静态响应使用严格 CSP、`no-store`、`nosniff` 与同源 referrer policy。缺少构建产物时返回明确 503，不回退到旧 SSR。

## 98 条 legacy route disposition

`src/legacy-route-dispositions.ts` 是冻结 98 条 verb/path oracle 的显式一对一处置清单，并由测试与 `packages/admin/test/route-inventory.test.ts` 对账：

| Disposition | 数量 | 含义 |
|---|---:|---|
| `NEW_UI_SCREEN` | 34 | GET 页面及深链接进入 Admin-Web 页面/query 模型 |
| `PRESERVED_PUBLIC_JSON_API` | 23 | 既有 `/api/v1/**` 公共 JSON 契约保持不变 |
| `COMPATIBILITY_API_WITH_SUNSET` | 41 | 既有 POST action 暂时保留，沿用各路由原有 RBAC/session/CSRF/tenant/audit 约束（适用时），待 successor parity、客户端迁移和显式 Owner review 后再退役 |
| `OWNER_APPROVED_RETIREMENT` | 0 | 当前没有推断或代替 Owner 批准任何退役 |

深链接覆盖 Job、Environment、Execution、Operation、Build、Image Revision、Instance 与 Report；非法、越界或 path-traversal 标识符 fail-closed。未知资源不会伪装成空集合或健康状态。

## Dev-only 能力与副作用边界

- 本机 Agent、市场报价轮询和 selftest 的状态通过原有注入 runtime 读取；未注入时显示 `UNKNOWN / unavailable`，不伪造 stopped/healthy。
- 启动/停止本机节点、启动/停止/立即刷新报价轮询、自检都需要明确用户操作；自检不会在页面读取或确定性测试中自动执行。
- Selftest 的兼容 POST 始终返回 JSON，不再生成第二套 SSR 结果页。
- 图片构建、Bake、市场刷新、本机节点控制均不会由 GET、页面加载或确定性测试触发。

## 正式完成门槛

源码实施不等于交付完成。SEP05 仍须在 exact candidate SHA 上完成：

1. Node ≥24 语法/AST 预检、Admin/Web typecheck、focused security/contract tests、完整 package tests 与 build。
2. 自建 Woodpecker Admin parity pipeline SUCCESS；不使用 GitHub Actions。
3. 独立 Exact-SHA Review PASS；审核方发现问题后应在授权写集内完成修复，再对新 SHA 复核。
4. 本地真实浏览器/Host E3；不得把未执行的测试、CI 或 E3 报告为 PASS。

在以上门槛全部完成前，不宣称 SEP05 cutover 完成；不合并 main、不发布、不部署。

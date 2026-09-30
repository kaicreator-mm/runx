# @ecf/admin — ECF 管理后台

面向运维的管理控制台（Web UI + JSON API）。Fastify + 服务端渲染，**零前端构建**（与仓库原生 TS 哲学一致），数据全部来自控制面 HTTP API，用户/会话/Token 存于自带 SQLite。

## 启动

```bash
# 首次启动前必须显式设置非空 bootstrap secret（fail-closed）：
ECF_ADMIN_BOOTSTRAP_PASSWORD=<初始密码> ecf admin            # http://127.0.0.1:8788

# 或直接：
ECF_ADMIN_BOOTSTRAP_PASSWORD=<初始密码> node packages/admin/src/main.ts
```

首个 admin 账号（`admin`）以 `ECF_ADMIN_BOOTSTRAP_PASSWORD` 创建，仅存 scrypt 哈希：**不会**打印在登录页/日志/stdout，也没有默认或随机生成的回退值。库中无用户且未设置该变量时启动直接失败（exit 2）；**已初始化的库重启时无需再设置**（不重复 bootstrap）。之后可在 /account 自助改密。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `ECF_ADMIN_HOST` / `ECF_ADMIN_PORT` | 127.0.0.1 / 8788 | 监听地址 |
| `ECF_ADMIN_DB` | `.ecf/admin.sqlite` | 用户/会话/Token 库 |
| `ECF_CP_URL` | `http://127.0.0.1:8787` | 控制面地址 |
| `ECF_ADMIN_TOKEN` | — | 控制面 admin token（CP 开启鉴权时必填） |
| `ECF_ADMIN_BOOTSTRAP_PASSWORD` | **必填（仅首次启动）** | 首个 admin 的初始密码，须为非空显式值；库中已有用户后可省略 |
| `ECF_REPORTS_DIR` | `verify-reports` | 验证证据目录 |

## 角色与权限（RBAC）

| 角色 | 能力 |
|---|---|
| `viewer` | 只读：Dashboard / Jobs / Leases / Pool / Woodpecker / 验证报告 |
| `operator` | + 提交/取消 Job、释放 Lease、注册池节点、签发 viewer/operator Token |
| `admin` | + 用户管理（建号/禁用/重置密码）、签发 admin Token |

- **租户隔离**：非 admin 角色只能看到本租户（`tenant`）的 Job 与 Lease。
- **CSRF**：所有表单 POST 需会话级 token；API Token 走 Bearer 免 CSRF。
- **会话**：HttpOnly Cookie，8 小时过期；禁用/改密即失效。

## 页面

- **Dashboard**：Job/Lease/池节点计数 + 最近 Jobs（15s 自动刷新）
- **Jobs**：状态/租户筛选、幂等键列、详情页（规格 / 结果 / **Placement Evidence §19** / Artifacts / 日志）
- **Leases**：状态/用途/Provider/资源/过期，operator 可手动释放（§17.6 幂等）
- **Fixed Pool**：容量水位（空闲 vCPU/内存）、节点注册
- **Woodpecker**：agent lease 列表（§14: lease = agent）与空闲状态
- **Verification**：`verify-reports/*.json` 证据浏览
- **Users / API Tokens / Account**：账号管理与自助改密

## JSON API（集成用）

```
GET /api/v1/me        # 当前身份（session 或 Bearer token）
GET /api/v1/summary   # Job 状态计数（租户隔离）
```

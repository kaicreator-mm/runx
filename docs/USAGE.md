# ECF 用户使用手册

> 面向**使用平台跑任务的人**：JobSpec 怎么写、三种提交方式（CLI / 管理后台 / API）、日志与产物怎么拿、网络预算怎么配、调度证据怎么看。
> 部署与运维见 [OPERATIONS.md](OPERATIONS.md)；5 分钟体验见 [GUIDE-quickstart.md](GUIDE-quickstart.md)。

---

## 1. 你需要知道的 6 件事

1. **你只声明"跑什么、要什么资源"**：命令、CPU/内存、Runtime（OCI digest）、存储引用、网络等级。放哪里跑由平台决定（固定池优先，不够再溢出到云 Spot）。
2. **每个 Job 有幂等键**：`idempotency_key` 相同 = 同一个 Job，重复提交不会重复执行（AC8）。
3. **Runtime 是不可变 OCI digest**：`image@sha256:…`，同 digest 重跑环境身份不漂移（G3/AC6）。
4. **Worker 默认无公网 IP，出网被真实强制（v0.3）**：Job 运行在专用 netns 内，默认 `registries` 等级只放行内网与注册依赖源（外部目的地仅经 per-job scoped 代理）；metadata 端点等禁止目标在包层被丢弃并计数——不是仅账面声明。
5. **机器随时会死，你的数据不会**：输入、日志、产物、证据都在独立持久层（P7）。
6. **一切可追溯**：每个 Job 都有 Placement Evidence——为什么这台机器、为什么这个规格、估算成本、实际网络用量（§19/AC10）。

---

## 2. JobSpec 全字段（§7.1）

```yaml
job:
  idempotency_key: "build-2026-09-20-001"   # 必填，幂等键（同键=同 Job）
  tenant: "default"                          # 租户（隔离边界，默认 default）
  source: "generic"                          # 来源标签（generic / woodpecker / …）

compute:
  cpu: 4                    # ≥1，必填
  memory_gib: 8             # >0，必填
  disk_gib: 5               # 系统盘（默认 5）
  scratch_gib: 10           # 工作 scratch（默认 0；Job 结束即清 §11）
  arch: x86_64              # x86_64 | arm64（默认 x86_64）
  gpu: 0                    # MVP 不支持 GPU 调度（预留字段）
  interruptible: true       # 可被打断 → 允许 Spot；false 禁用 Spot（§8.4）
  max_seconds: 1800         # 租约 TTL 基准（必填）
  isolation: vm_or_trusted_pool   # container | trusted_pool | vm | vm_or_trusted_pool（默认）
  regions: []               # 限定 region（默认主地域）
  capabilities: []          # 需要的节点能力标签（如 ["kvm"]）
  billing: [spot, on_demand]# 计费偏好（默认两者皆可；池容量恒优先 P4）
  max_interruption_rate: 0.1      # 可选：Spot 回收率上限
  expected_hours: 0.5       # 可选：成本估算时长（默认 max_seconds/3600）

runtime:
  image: registry.internal/example/node   # OCI 镜像名
  digest: sha256:<64 hex>                 # 必填，精确 digest（AC6）

storage:                        # 全部可选
  source_ref: oss://bucket/source/bundle.tar.gz   # 输入包（执行前下载到 scratch/source）
  cache_ref: oss://bucket/caches/tenant/npm/x     # 租户缓存（P8）
  artifact_ref: oss://bucket/out/                 # 产物额外拷贝目的地

network:
  egress_class: registries    # none | internal | registries(默认) | allowlist | internet
  max_mbps: 10                # 出口带宽上限
  max_external_bytes: 200MiB  # 公网字节硬预算（§10.5）
  max_external_cost: 0.5      # 公网成本硬预算（基币）
  allowlist: ["api.example.com"]          # egress_class=allowlist 时必填
  budget_action: deny         # deny | throttle | terminate（默认 deny）

execution:
  command: ["pnpm", "test"]   # 必填（数组，不经 shell）
  timeout_seconds: 900        # 必填；超时按 Failed 处理
  side_effects: none          # none(默认) | idempotent | external（§8.4 重试规则）
  env: { CI: "true" }         # 注入环境变量（敏感凭证禁止 §P9）
  workdir: /src               # 相对 scratch 的工作目录
```

**副作用与重试（§8.4）**：`none`/`idempotent` 中断后可自动重试（attempt+1）；`external`（如发布、写外部系统）中断后**永不自动重跑**。

**网络等级速查（§10.4）**：

| egress_class | 能访问什么 |
|---|---|
| `none` | 完全不出网 |
| `internal` | 仅平台/云内网服务（OSS/ACR internal、云镜像源、DNS/NTP） |
| `registries`（默认） | internal + ACR/OSS/npm/PyPI/Maven/Git 等注册依赖源 |
| `allowlist` | registries + 你声明的域名 |
| `internet` | 普通公网（**必须**同时给 max_mbps 和字节/成本上限） |

超预算按 `budget_action` 执行：deny（拒连）/ throttle（限速）/ terminate（终止 Job）。云 metadata 端点（169.254.169.254 等）**永远阻断**（§16.6）。

**v0.3 执行语义（真实硬门）**：上述 egress class 与预算不再只是账面策略——它们被编译为 per-job netns 的 nftables 规则真实执行：metadata 端点在**任何**等级下都先于放行规则被丢弃（计数可见，集合不可缩小）；`registries`/`allowlist` 的外部访问仅经 per-job scoped 代理并按字节计量（direct-IP/DNS rebinding 无法绕过）；`max_mbps` 编译为 drop-above-rate；deny/throttle 编译为包规则、terminate 由 gate 监控执行（超预算即终止且 gate 验证断网）；声明 `max_external_cost` 而部署无真实硬成本机制时，Job 在资源创建前被拒（不静默降级）。admission 绑定 policy/enforcer 现时性，心跳过期由独立 watchdog fail-closed 断网（真实 Aliyun 双实例验证，证据 `verify/v0.3-n002/`）。

**Job 产物约定**：命令把工作区里 `ecf-artifacts/` 目录的内容写出来即成为产物（自动上传 + sha256 记录）。日志（stdout/stderr）自动回流。

---

## 3. 方式一：CLI 提交

```bash
# 从文件（JSON）
node packages/cli/src/main.ts submit examples/job.json

# 内联
node packages/cli/src/main.ts submit --spec '{"job":{"idempotency_key":"k1"},"compute":{"cpu":2,"memory_gib":4,"max_seconds":600},"runtime":{"image":"registry.internal/example/node","digest":"sha256:<64hex>"},"execution":{"command":["node","-e","console.log(1)"],"timeout_seconds":300}}'

# 跟踪
ecf status <jobId>          # 状态与结果
ecf logs <jobId> [--follow] # 日志（follow 每秒刷新）
ecf artifacts <jobId>       # 产物列表（sha256）
ecf evidence <jobId>        # 调度证据（漂亮打印：选中者/过滤原因/回退链/成本）
ecf cancel <jobId>          # 取消（任何阶段都会闭环，见下）
ecf jobs [--state Running]  # 列表
```

Job 状态机（§15）：`Queued → Placing → Acquiring → Preparing → Running → Collecting → Completed / Failed / Interrupted / Cancelled`。

> 取消语义：Queued/Placing 立即 Cancelled；Running 由 agent 排空；Acquiring（已分配未运行）由 cancel-reaper 兜底——**任何时刻取消都会终止，不会卡死**。

---

## 4. 方式二：管理后台（推荐日常使用）

`ecf admin` 后打开 `http://127.0.0.1:8788`（部署态为实际地址）：

| 页面 | 能做什么 |
|---|---|
| **Dashboard** | Job/Lease/池节点计数 + 最近 Jobs（15s 自刷） |
| **Jobs** | 按状态/租户筛选；**+ 提交 Job**（粘 JSON spec）；详情页 = 规格 / 结果 / **Placement Evidence** / Artifacts / 日志；取消按钮 |
| **Leases** | 全部租约（用途/Provider/资源/过期）；operator 可手动释放（幂等） |
| **Fixed Pool** | 容量水位（空闲 vCPU/内存）；注册新节点 |
| **Woodpecker** | CI agent 租约与空闲状态 |
| **Verification** | `verify-reports/` 证据浏览 |
| **Users / API Tokens / Account** | 建号、禁用、重置密码；签发 CI Token；自助改密 |

角色：`viewer` 只读 / `operator` 可操作 / `admin` 管用户。非 admin 只见本租户。

---

## 5. 方式三：HTTP API（集成/脚本）

管理端点需 `Authorization: Bearer <adminToken 或 ecf- 开头的 API Token>`。

```bash
# 提交（201 新建；200 = 幂等命中已有 Job，AC8）
curl -X POST http://127.0.0.1:8787/v1/jobs \
  -H 'content-type: application/json' -d @job.json

# 状态 / 日志 / 产物 / 证据 / 取消
curl http://127.0.0.1:8787/v1/jobs/<id>
curl "http://127.0.0.1:8787/v1/jobs/<id>/logs?after_seq=0"
curl http://127.0.0.1:8787/v1/jobs/<id>/artifacts
curl http://127.0.0.1:8787/v1/jobs/<id>/evidence
curl -X POST http://127.0.0.1:8787/v1/jobs/<id>/cancel
```

错误格式：`{"error":{"code":"…","message":"…"}}`（`validation` 400 / `unauthorized` 401 / `not_found` 404 / `conflict` 409 / `stale_epoch` 409）。

---

## 6. 看懂调度证据（Placement Evidence，§19）

详情页/证据接口回答这些问题（以真实 JSON 为准）：

| 问题 | 看哪个字段 |
|---|---|
| 为什么没用固定池？ | `decision.rejections[stage=fixed_pool_capacity]`（如 "fully allocated: free 0cpu < required 4cpu"） |
| 为什么是这个 region/规格？ | `decision.selected` + `rejections`（capability/isolation/home_region 过滤链） |
| 为什么回落按需？ | `decision.fallback_chain`（含 `elastic_on_demand` 即发生过回落） |
| Runtime 命中本地缓存？ | `decision.runtime.cache_hit_expected` / 证据 `runtime_cache_hit` |
| 公网流量多少？ | 证据 `actual_network_usage`（external_bytes） |
| 估算成本多少？ | `decision.estimated_cost`（compute/disk/storage/network/materialization/retry 六项） |

---

## 7. 典型场景配方

**CI 构建（最安全默认）**：`interruptible: true` + `side_effects: none` + `egress_class: registries` + `max_external_bytes: 200MiB`。可重试、无外泄面、有硬预算。

**发布/部署（不可重试）**：`side_effects: "external"`（中断后不自动重跑）+ `interruptible: false`（不用 Spot）+ `egress_class: allowlist` + 精确 `allowlist` 域名。

**纯内网批处理**：`egress_class: internal`（连依赖代理都不通，只有 OSS/ACR/云镜像）+ `source_ref` 指 OSS 内网地址。

**受限公网**：`egress_class: internet` + **必须** `max_mbps` + `max_external_bytes`/`max_external_cost`（缺一拒收，§10.4）。

**Woodpecker CI**：无需关心——autoscaler 按队列自动伸缩 agent（§14），你的 pipeline 照常写 `.woodpecker.yaml`。

---

## 8. FAQ

- **同幂等键改了 spec 会怎样？** 命中已有 Job 直接返回（不会按新 spec 重跑）。换键重新提交。
- **超时怎么算？** 取 `execution.timeout_seconds` 与租约剩余时间的较小值；超时 = Failed(message="timeout")。
- **Spot 被打断怎么办？** `none/idempotent` 自动重试（attempt+1，换新资源）；`external` 标记 Interrupted 不再重跑。阿里 Spot 有 1 小时保护期；腾讯无保护、约 5 分钟预警。
- **产物去哪了？** `jobs/{job_id}/artifacts/`（fs 或 OSS 内网 bucket），带 sha256；页面/CLI/API 均可取。
- **我的命令能用 shell 语法吗？** `command` 是数组直执（无 shell）。需要 shell 时显式 `["/bin/sh","-c","…"]`。
- **敏感凭证？** 永不放进镜像/env（P9）；存储访问走任务级短期凭证（§16.3）。

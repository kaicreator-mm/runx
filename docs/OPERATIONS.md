# ECF 部署与运维手册

> **Current qualification gate:** [docs/README.md](README.md) separates configured, observed health, real-environment qualification and supported modes. v0.6.1 is not released: do not use the legacy manual below as proof of Native/NFS/external-ingress production qualification. CQ07A/B asynchronous inspection, CQ08 listener observation and CQ09 whole-response deadline are **planned until their exact implementation PRs pass**. A timed-out mutation is `OUTCOME_UNKNOWN` and must never be blindly replayed.

> 面向平台运维：安装、配置、组件启停、云服务商接入、可靠性机制、监控证据、故障排查。
> 使用方（提交 Job 的人）请看 [USAGE.md](USAGE.md)；5 分钟跑通看 [GUIDE-quickstart.md](GUIDE-quickstart.md)。

---

## 1. 系统组成

```text
┌──────────────┐   HTTP/JSON    ┌─────────────────────────────┐
│  应用/用户    │ ─────────────▶ │  Control Plane (:8787)      │
│  (CLI/admin) │                │  Job API/调度/Lease管理/证据  │
└──────────────┘                │  Fastify + node:sqlite      │
┌──────────────┐                └──────┬──────────────┬───────┘
│ Admin 后台   │ ─────────────────▶     │              │
│  (:8788)     │                ┌───────▼─────┐   ┌────▼────────┐
└──────────────┘                │ Node Agent  │   │ Providers   │
                                │ (池节点/弹性)│   │ aliyun/     │
                                │ outbound 心跳│   │ tencent/fake│
                                └─────────────┘   └─────────────┘
```

| 组件 | 包 | 角色 |
|---|---|---|
| 控制面 | `@ecf/control-plane` | Job API、规则调度（§8.3）、Lease 状态机、固定池容量、证据、Agent 协议网关、Sweeper/GC、cancel-reaper |
| Node Agent | `@ecf/node-agent` | Worker 内唯一常驻：outbound 心跳、epoch fencing、Job 执行、日志流、artifact 上传、本地 reaper |
| 弹性引擎 | `@ecf/spotpick` + `@ecf/provider-*` | 报价聚合/排序、Lease 生命周期驱动、GC |
| 管理后台 | `@ecf/admin` | Web UI + JSON API（用户/RBAC/租户） |
| CLI | `@ecf/cli` | 组合根与全部操作入口 |

运行要求：**Node ≥ 24**（原生 TS，无构建步骤；推荐 26）。无原生依赖（SQLite 用 `node:sqlite` 内置）。

---

## 2. 安装与目录布局

```bash
git clone <repo> runx && cd runx
pnpm install
```

运行期产生的状态（均可删除重来）：

| 路径 | 内容 |
|---|---|
| `.ecf/ecf.sqlite` | 控制面数据库（jobs/leases/证据/日志/池节点） |
| `.ecf/storage/` | fs 存储后端（artifacts/logs/source） |
| `.ecf/admin.sqlite` | 管理后台用户/会话/API Token |
| `verify-reports/` | 云上验证证据 JSON |
| `ecf.config.json` | 主配置文件（见 §3） |

---

## 3. 配置参考（`ecf.config.json`）

搜索顺序：`--config` 参数 → `./ecf.config.json` → `$ECF_CONFIG`。环境变量可覆盖（见下表）。完整示例见仓库根目录 `ecf.config.example.json`（如不存在可复制本表）。

```jsonc
{
  "deployment": "prod",              // 部署名：资源标签/GC 隔离键（§17.2/§17.5）★必填
  "homeRegion": "cn-wulanchabu",     // 主地域（P10：MVP 单地域）★必填
  "agentSecret": "<随机32+字符>",      // Agent token HMAC 密钥 ★必填（不设则每次启动随机生成并告警）
  "adminToken": "<管理API token>",    // 设置后 admin 端点（注册池节点、woodpecker leases）需 Bearer
  "dbPath": ".ecf/ecf.sqlite",
  "listen": { "host": "127.0.0.1", "port": 8787 },
  "allowOnDemandFallback": false,    // §8.3 第 6 级：spot 无货时是否回落按需
  "retryOnInterrupt": true,          // 中断自动重试（side_effects=external 永不重试 §8.4）
  "providers": {
    "aliyun":  { "defaultRegion": "cn-wulanchabu", "provisionNetwork": false, "dryRun": true },
    "tencent": { "defaultRegion": "ap-chengdu", "spotDiscountFallback": 0.2 },
    "fake": false                    // true = 注入 FakeProvider（dev 用）
  },
  "storage": { "scheme": "fs", "root": ".ecf/storage" },
  // OSS 生产：{ "scheme":"oss", "bucket":"…", "region":"…", "internal":true }
  "network": {                        // 弹性 worker 网络（§10.1 私网默认）
    "vpcId": "vpc-…",
    "subnetByZone": { "cn-wulanchabu-d": "vsw-…" },
    "securityGroupByRegion": { "cn-wulanchabu": "sg-…" },
    "egressGateway": null,
    "publicIp": false                 // 弹性 worker 出网：false=私网走 NAT 网关（§10.1）；true=outbound-only 公网 IP
  },
  "nodeImages": [],                   // NodeImageRevision[]（AC5：生产固定 revision）
  "activeNodeImageRevision": null,
  // ↑ D002（#35）语义：这两个字段只是**首次启动**的一次性种子——数据库里
  // 没有镜像状态时写入一次（含空列表），此后 SQLite（dbPath）是唯一运行时
  // 权威：运行中注册/激活的镜像持久化在库里，重启后原样恢复；改配置里的
  // 旧值不会回滚已激活的 revision。若库中 active id 指向不存在的 revision
  // （状态损坏），启动直接失败（fail-closed），绝不静默回落"最新镜像"。
  "woodpecker": {                     // §14 autoscaler（见 §7）
    "serverUrl": null, "agentServerUrl": null, "token": null,
    "agentImage": "woodpeckerci/woodpecker-agent:vX@sha256:…",  // digest 必填（G3）
    "idleTimeoutSeconds": 300, "leaseTtlSeconds": 3600,
    "scaleIntervalMs": 5000, "minAgents": 0, "maxAgents": 8,
    "agentResources": { "cpu": 2, "memoryGib": 4 }
  },
  "tuning": {
    "intervals": { "schedulerMs": 5000, "renewMs": 5000, "observeMs": 10000,
                   "sweeperMs": 30000, "poolMs": 10000, "catalogMs": 300000 },
    "heartbeatIntervalSeconds": 30,
    "leaseTtlSeconds": 3600, "graceSeconds": 120
  }
}
```

### 环境变量覆盖

| 变量 | 对应配置/用途 |
|---|---|
| `ECF_DEPLOYMENT` / `ECF_HOME_REGION` | deployment / homeRegion |
| `ECF_AGENT_SECRET` | agentSecret（**生产必设**） |
| `ECF_ADMIN_TOKEN` | adminToken（CP 管理端点 + admin 后台访问 CP） |
| `ECF_DB_PATH` / `ECF_STORAGE_ROOT` / `ECF_STORAGE_SCHEME` | 持久化 |
| `ECF_LISTEN_HOST` / `ECF_LISTEN_PORT` | CP 监听 |
| `ECF_ALLOW_ON_DEMAND` | allowOnDemandFallback |
| `ECF_PROVIDER_ALIYUN` / `ECF_PROVIDER_TENCENT` / `ECF_PROVIDER_FAKE` | 启用/禁用 provider（`1/0`） |
| `ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET` | 阿里云凭证（子账号，策略见 §5.1） |
| `TENCENT_CLOUD_ACCESS_KEY_ID/SECRET` | 腾讯云凭证（兼容 `*_SECRET_ID/KEY`） |
| `ECF_WOODPECKER_URL` / `ECF_WOODPECKER_TOKEN` / `ECF_WOODPECKER_AGENT_IMAGE` / `ECF_WOODPECKER_AGENT_SERVER_URL` | woodpecker autoscaler |
| `ECF_PUBLIC_WORKERS` | `network.publicIp`（弹性 worker outbound-only 公网 IP） |
| `ECF_CP_URL` | 客户端类命令默认 CP 地址 |
| `ECF_ADMIN_HOST/PORT/DB/BOOTSTRAP_PASSWORD` | 管理后台（见 §6） |

---

## 4. 组件启停

### 4.1 控制面

```bash
# 生产形态（读 ecf.config.json + env）
node packages/cli/src/main.ts serve

# 开发形态（FakeProvider + 本地存储，忽略 providers 配置）
node packages/cli/src/main.ts serve --dev
```

启动即开启后台循环：scheduler tick / renewDue（TTL 续期）/ observeAll（资源观测→Lost/Interrupted）/ sweeper（过期释放 + 孤儿 GC）/ pool staleness / **cancel-reaper**（§9.4）。

健康检查：`GET /v1/health`。优雅停止：SIGINT/SIGTERM（循环停止 + 关闭 DB；已签发资源由 TTL/Sweeper 兜底，见 §9）。

### 4.2 固定池节点（Node Agent）

每个池节点一台 agent。两种启动方式：

```bash
# A. 运维手动签发 token 并直接运行（推荐调试）
ECF_CONTROL_PLANE_URL=http://<cp-host>:8787 \
ECF_AGENT_SECRET=<同 CP 的 secret> \
  node packages/cli/src/main.ts agent-boot --node-id <nodeId> --agent-id <agentId> --epoch 1 --run

# B. 先注册节点（admin token 若开启则需要）
node packages/cli/src/main.ts pool register --node-id <nodeId> --cpu 8 --mem 16 --region cn-wulanchabu
```

Agent 环境变量（`@ecf/node-agent`）：`ECF_CONTROL_PLANE_URL`*、`ECF_AGENT_TOKEN`*（agent-boot 会签）、`ECF_AGENT_ID`、`ECF_ROLE`（pool/elastic）、`ECF_EPOCH`、`ECF_RUNTIME_BACKEND`（`process|docker|containerd`，默认 process）、`ECF_WORK_DIR`、`ECF_STORAGE_DIR`、`ECF_INTERNAL_CIDRS`、`ECF_HEARTBEAT_INTERVAL_SECONDS`（默认 5）、`ECF_MISSED_HEARTBEAT_LIMIT`（默认 6）、`ECF_GATE_DNS_PROBE_NAME` / `ECF_GATE_DNS_PROBE_EXPECT_A`（部署配置的 DNS readiness 探针；不设则带 resolver 的 gate 拓扑拒绝就绪 fail-closed，绝不猜探针）。

> **v0.3 起真实 worker 宿主必须为 Linux（R001-class）**：agent 真实路径（`ecf agent` /
> `agent-boot --run`）要求宿主具备 **nftables + iproute2**（配置了 DNS readiness 探针时
> 另需 bind-tools/dig）并以 **root/CAP_NET_ADMIN** 运行。启动时 agent 幂等收敛宿主
> 网络状态（`net.ipv4.ip_forward=1` 持久化到 `/etc/sysctl.d/` + job 前缀
> `10.221.0.0/16` 的 MASQUERADE，nft 注释 `ecf:job-nat`），收敛失败即**拒绝启动**
> （fail-closed；刻意不设 opt-out 开关——逃生口即绕过路径）。此后每个 Job 运行在专用
> netns 内（默认拒绝 + metadata 丢弃 + scoped 代理唯一出口，见 ARCHITECTURE §3.3），
> 心跳过期由独立 watchdog 断网。Windows/macOS 开发机请把 agent 放进 WSL2/Linux。
> 注意区分开发自测路径：`ecf e2e` 与单测内嵌的 agent 是**无 gate** 的开发路径
> （不经 `main.ts`），不证明任何 gate 行为；gate 的真实环境证据在
> `verify/v0.3-n002/`（E3 22/22 x2）与 VAL002 包（29/29 x2）。
> 生产 Worker 用 **Docker/Containerd Runtime**（`ECF_RUNTIME_BACKEND=docker|containerd`），Runtime 以 `image@digest` 物化（G3/AC6）；`process` 仅用于 dev/可信池。
> Agent 永不持有云凭证（§16.2）；过期/失联由本地 reaper 自杀（§17.4，exit 3=旧 epoch，exit 4=deadman）。

### 4.3 管理后台

```bash
# 首次启动前必须显式设置非空 bootstrap secret（fail-closed）
ECF_ADMIN_BOOTSTRAP_PASSWORD=<初始密码> node packages/cli/src/main.ts admin   # :8788
# 或独立：ECF_ADMIN_BOOTSTRAP_PASSWORD=<初始密码> ECF_ADMIN_PORT=8788 node packages/admin/src/main.ts
```

首个 admin 账号：首次启动**前**必须显式设置非空 `ECF_ADMIN_BOOTSTRAP_PASSWORD`——库中无用户且未设置时 `ecf admin` 拒绝启动（fail-closed，exit 2）；密码不会被打印在登录页或任何输出中，也没有默认/随机生成的回退值，仅存 scrypt 哈希。已初始化的库重启时无需再设置该变量。详见 §6。

### 4.4 Woodpecker autoscaler

```bash
ECF_WOODPECKER_URL=http://<wp>:8000 ECF_WOODPECKER_TOKEN=<jwt> \
  node packages/cli/src/main.ts woodpecker scale
```

详见 §7（含 woodpecker 3.x 的全部实测差异）。

---

## 5. 云服务商接入

### 5.1 阿里云

**凭证**：RAM 子账号 + env `ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET`。最小权限策略（`deploy/aliyun-ram-policy.json` 同款，spotpick 时期验证过）：

- `ecs:Describe*`、`vpc:Describe*`
- `ecs:RunInstances / DeleteInstance / DeleteInstances / ModifyInstanceAutoReleaseTime / TagResources`
- SG/KeyPair 管理、`vpc:CreateVpc / CreateVSwitch / DeleteVpc / DeleteVSwitch`
- 镜像（可选，Node Image 烘焙用）：`ecs:ImportImage / CreateImage / CreateSnapshot / DeleteImage`
- OSS（M4，当前策略限定 `spotpick-*` 桶）：`oss:PutBucket/GetBucketInfo/ListObjects/PutObject/GetObject/DeleteObject`

> 实测注意（2026-09 已固化进代码）：
> - 新 region（如 cn-wulanchabu）SDK 端点表缺失 → 工厂自动补 `ecs.<region>.aliyuncs.com`；
> - 目录端点偶发 ECONNRESET/ReadTimeout → 自动跨 region 回退 + 瞬态重试；
> - `AutoReleaseTime` 必须 ≥ now+30min（短 TTL 由 Sweeper 兜底）；
> - 幂等：`ClientToken = sha256(lease_id, epoch)`，重试参数必须字节一致（AutoReleaseTime 由 **lease.expires_at** 派生）；`IdempotentParameterMismatch` 自动解析为 already_exists。

**网络（M5）**：每主地域一个专用 VPC + 零入站 SG + 每 zone 一个 vSwitch。用配置 `network.vpcId/subnetByZone/securityGroupByRegion` 注入；或让 provider 自 provisioning（`provisionNetwork: true`，会在默认 VPC 建 `ecf-<zone>` vSwitch + 零入站 SG）。已建好的验证基础设施见 `docs/INFRA.md`。

**验证命令**（只读报价 → 真实实例生命周期）：

```bash
node packages/cli/src/main.ts verify offers --provider aliyun --region cn-wulanchabu
node packages/cli/src/main.ts verify lifecycle --provider aliyun --region cn-wulanchabu \
  --zone cn-wulanchabu-d --instance-type ecs.e-c1m2.large \
  --subnet-id vsw-… --sg-id sg-… --image-id ubuntu_24_04_x64_20G_alibase_20260916.vhd --yes
node packages/cli/src/main.ts verify cleanup --provider aliyun --deployment ecf-verify
```

### 5.2 腾讯云

**凭证**：子账号 + env `TENCENT_CLOUD_ACCESS_KEY_ID/SECRET`（或 `*_SECRET_ID/KEY`）。所需权限：`QcloudCVMFullAccess`、`QcloudVPCFullAccess`、**支付权限**（主账号在 CAM/费用中心授予，否则 `UnauthorizedOperation: no payment rights`）。

> 实测注意（2026-09 已固化）：
> - 报价：`DescribeZoneInstanceConfigInfos`（zone+instance-family 过滤）；`DescribeZones` 返回字段是 `ZoneSet`；`DescribeInstanceTypeConfigs` 无 Limit、Price 为空；
> - 库存枚举为 `NormalStock/UnderStock/EnoughStock/SoldOut`（实现按**非售罄即有货**）；
> - `InstanceMarketOptions.MarketType` **只接受 `"spot"`**；`VirtualPrivateCloud` 必须 VpcId+SubnetId 成对；
> - deadman：`DeleteInstancesActionTimer`（定时销毁，≥now+5min）；**SA4 等特殊实例不支持定时器** → renew 返回 `unsupported`，由 Sweeper+本地 reaper 兜底（§17.4 设计路径）；
> - **已知数据不一致**：`checkStock` 显示 BF1.SPOTPAID 有货，但 `RunInstances` 拒绝（`NoInstanceTypeSupportSpot`）。调度层按失败自然回落下一候选；记录于 INFRA.md。

**网络**：VPC/子网/SG 需显式创建（`docs/INFRA.md` 有现成 ID 与原始 API 调用序列 `scripts/tc-api.cjs`）。

```bash
node packages/cli/src/main.ts verify offers --provider tencent --region ap-chengdu
node packages/cli/src/main.ts verify lifecycle --provider tencent --region ap-chengdu \
  --zone ap-chengdu-1 --instance-type SA4.MEDIUM4 --yes
```

---

## 6. 管理后台（`@ecf/admin`）

- 启动：`ecf admin`（:8788）；库 `.ecf/admin.sqlite`。**首次启动前必须显式设置非空 `ECF_ADMIN_BOOTSTRAP_PASSWORD`**：库中无用户且未设置 → 拒绝启动（fail-closed，exit 2）；不存在"打印在登录页一次"或随机生成的回退密码，secret 仅存 scrypt 哈希、永不回显。已初始化的库重启时无需再设置（不重复 bootstrap）。
- 角色：`viewer`（只读）/ `operator`（+提交/取消/释放/注册节点/签发非 admin Token）/ `admin`（+用户管理）。
- 租户：非 admin 只见本租户 Job/Lease；CSRF 表单防护；会话 8h，禁用/改密即失效。
- API Token：`Authorization: Bearer ecf-…`（仅创建时显示一次，库内只存 SHA-256）。
- JSON：`GET /api/v1/me`、`GET /api/v1/summary`（状态计数，租户隔离）。

**控制台功能（2026-09-28 升级）**：云资源页倒序+分页+每实例费用列（offer 单价×时长，运行中实时累计）；概览/拓扑/节点页展示运行中云实例（实例/区域/规格/费用）并带「⟳ 刷新」手工刷新按钮；CI 集成页连接配置置顶、执行器租约倒序分页；镜像/报价页在独立进程模式（`ecf admin`，非 --dev）同样可用（云能力注入：providers 进程内构建，镜像注册走 CP `/v1/node-images`）；镜像页新增「一键构建」（开临时 Spot 实例→执行定制脚本→固化新镜像→注册激活→实例 TTL 自毁）。注意：**LoongCollector 等 glibc-only 软件无法装进 Alpine（musl）镜像**（官方脚本检测即退出，gcompat 亦不行）——如需实例内日志采集 Agent，先手工登记 glibc 基底镜像（Debian 云镜像）再一键构建。

---

## 7. Woodpecker 集成（§14）

语义：**Lease = Woodpecker Agent**（不是 workflow）。autoscaler：`desired = pending + running`（单并发）→ acquire（幂等键防重）→ 池优先/弹性溢出 → bootstrap digest 锁定 agent → idle timeout → release（`last_work` + 全局运行数判断）。

**Woodpecker 3.x 实测差异（已全部固化进代码/脚本；2026-09 复验至 v3.18.1，wire 形状不变）**：

| 事项 | 2.x 假设 | 3.x 实测（2026-09, v3.8.0） |
|---|---|---|
| Agent 控制通道 | REST :8000 | **gRPC :9000**（`WOODPECKER_GRPC_ADDR`） |
| Agent 认证 env | `WOODPECKER_AGENT_TOKEN` | **`WOODPECKER_AGENT_SECRET`**（唯一注入的 token env；2.x `AGENT_TOKEN` 双写兼容已于 2026-10 v0.3 CHORE53 #53/#71 移除） |
| `WOODPECKER_SERVER` | `http://host:8000` | **`host:9000`（无协议前缀）** |
| `/api/queue/info` | `{pending: n}` | pending/running 为 **任务数组或 null** + `stats.*_count` |
| `/api/agents` 空列表 | `[]` | **`null`** |
| Token API | `POST /api/token` | 不存在（session+CSRF 的 `/api/user/token`）；本项目用本地 HS256+user.hash 自签（`verify/woodpecker-local/sign-wp-token.mjs`） |
| 启用仓库 | `POST /api/repos/{owner}/{name}` | `POST /api/repos?forge_remote_id=<gitea id>`；子路由用数值 `repo_id` |
| Agent 访问 server | `localhost` 可用 | 容器内 localhost=自身 → 用 `agentServerUrl`（docker 网桥/宿主地址） |
| 步骤容器克隆 | forge 域名可解析 | 需容器可达地址（gitea `ROOT_URL` 设为宿主映射地址） |

本地全栈验证（WSL/Linux + docker）：`verify/woodpecker-local/setup.sh` → `run-ac9.sh`（7/7 断言，证据 `verify-reports/v3-woodpecker-ac9.json`）。

生产服务器（`47.79.240.83` / v3.18.1 / GitHub forge）已于 2026-09-27 用同一套代码实测兼容，接入参数见 `docs/INFRA.md`「Woodpecker 服务器」节：REST 走 `https://ci.kaicreator.com` 反代（:8000 被安全组挡），agent gRPC 直连 `47.79.240.83:9000`。

### 生产部署形态（与 Woodpecker 同机，2026-09-27 上线）

服务器上 systemd 三单元常驻：`ecf-serve`（:8787 本机）、`ecf-scale`（autoscaler，woodpecker 走 `http://127.0.0.1:8000`）、`ecf-admin`（:8788 本机，SSH 隧道访问）。代码 `/opt/ecf`、配置 `/etc/ecf/ecf.config.json`、密钥 `/etc/ecf/ecf.env`（600）、状态 `/var/lib/ecf/`。弹性扩容区域 `ap-southeast-1`（与服务器同区域），配置要点：

```jsonc
{
  "deployment": "runx-prod", "homeRegion": "ap-southeast-1",
  "providers": { "aliyun": { "defaultRegion": "ap-southeast-1", "provisionNetwork": true, "dryRun": false } },
  "network": { "publicIp": true },   // 无 NAT 网关部署：outbound-only 公网 IP（SG 仍零入站）
  "nodeImages": [{ /* pin 公共镜像 ID，system_disk_gib ≥ 镜像大小（20G 镜像 → 24G 盘） */ }],
  "woodpecker": { "serverUrl": "http://127.0.0.1:8000", "agentServerUrl": "47.79.240.83:9000", "agentImage": "woodpeckerci/woodpecker-agent:v3.18.1@sha256:…" }
}
```

> 已知边界（联调实测）：acquire 冷启动（报价+库存+建网+RunInstances）可能超过 scaler 客户端 10s 超时，幂等窗口后下个 tick 自愈；服务器级 `WOODPECKER_DEFAULT_CLONE_PLUGIN` 指向本机二进制时，弹性 docker agent 的仓库需 `skip_clone: true` 或覆盖 `clone.image`；woodpecker 3.18 的 `PATCH /api/agents/:id` 是替换语义——更新时必须带全量字段（漏 name 会清空）。

---

## 8. 存储（M4）

| 后端 | 用途 | 配置 |
|---|---|---|
| `fs`（默认） | dev/单节点 | `storage.root` |
| `oss` | 生产（内网 endpoint 优先 §10.3） | `storage.bucket/region/internal/endpoint` |
| `mem` | 测试 | — |

- Artifact 布局：`jobs/{job_id}/artifacts|logs|source/…`、`evidence/{job_id}/…`（P7 独立于机器）。
- Cache：`caches/tenants/{tenant}/…`（私有）vs `caches/shared/…`（**仅不可变公共数据**，API 强制 `immutable:true` + sha256 键，P8）。
- 任务级凭证：`issueTaskCredentials`（前缀最小授权 + TTL；**STS AssumeRole 需 RAM 扩权**，当前以注入 assumer 方式单测，见 VERIFICATION.md RAM 边界）。

---

## 9. 可靠性与回收（§17，运维必须理解）

1. **Write-ahead Lease**：先落库（Acquiring + 幂等键 + 确定性 ClientToken）再调云 API → 重试/超时不产生重复实例（AC8，实测通过）。
2. **TTL deadman 双层**：弹性 = Provider TTL（阿里 `AutoReleaseTime`；腾讯 `DeleteInstancesActionTimer`，SA4 不支持→降级）+ 控制面 renew；池 = agent 本地 reaper（心跳失联 ∧ 过期宽限 → 自杀清理）。
3. **Fencing**：epoch 单调；旧 epoch 心跳/消息被拒（agent exit 3）。
4. **Sweeper/GC**：只删 `managed ∧ deployment 匹配 ∧ 过期 ∧ 宽限已过`；Lease DB 不可达 → **report-only 不删**；删除前核验归属标签（§17.6）。资源标签：`ecf:managed/deployment/lease/expires_at/tenant/purpose`。
5. **cancel-reaper**：取消标志在三种情况下必然闭环——Queued/Placing 即时取消；Running 由 owner 心跳 drain；**Acquiring/Preparing 或 owner 失联时由 cancel-reaper 循环强决**（默认与 scheduler 同周期）。
6. **释放幂等**：`not_found` 视为成功（§17.6）。
7. **Assignment 投递去重（v0.3 E001/E002）**：同一 immutable assignment 的重复投递在
   Agent admission 去重（redelivery ≠ retry 权威；新执行需显式 successor；stale
   attempt/epoch 拒绝）。修复的是协议歧义导致的意外重复执行——不构成 exactly-once，
   `side_effects=external` 仍永不自动重放。

---

## 10. 监控与证据（§19/AC10）

每个 Job 可追溯完整链路（admin 详情页 / `GET /v1/jobs/:id/evidence`）：

- JobSpec 快照（spec_hash）、Catalog 时间戳、候选与**逐条过滤原因**、选中者、fallback 链、固定池水位、存储/网络局部性、估算成本（§20 六项分解）、NodeImage/Runtime revision、acquire 结果、runtime cache 命中、实际网络用量。

系统必须能回答：为什么没用固定池？为什么这个 region/规格？为什么回落按需？runtime 是否命中缓存？公网字节多少？估算成本多少？
（`EvidenceService.whyNotFixedPool / placementHistory` 或 admin 证据区直接看。）

后台循环错误：控制面 `loopErrors`（`GET /v1/health` 不含；查 serve 日志）。

---

## 11. 故障排查（全部来自实测）

| 症状 | 根因 | 处理 |
|---|---|---|
| `NotSupportedEndpoint`（新 region） | SDK 端点表旧 | 已自动补 `ecs.<region>.aliyuncs.com`；或 `endpointFor` 覆盖 |
| 目录 ReadTimeout(3000)/ECONNRESET | SDK 默认 3s 太短/链路抖 | 已加 20s 超时 + 瞬态重试 + 跨 region 目录回退 |
| `IdempotentParameterMismatch` | 重试参数漂移 | 已由 lease.expires_at 派生 AutoReleaseTime；错误自动解析 already_exists |
| 腾讯 `no payment rights` | 子账号无支付权 | CAM/费用中心授权 |
| 腾讯 `MarketType invalid` | 传了 SPOTPAID | 正确值 `"spot"`（已修） |
| 腾讯 `VpcIdMalformed` / VirtualPrivateCloud invalid | VpcId 空/缺 SubnetId | 必须成对提供 |
| 腾讯 spot 有货但 `NoInstanceTypeSupportSpot` | 配额数据 ≠ 开通 | 换规格/区；调度自动回落（INFRA.md 记录） |
| `ActionTimerForSpecialInstance` | SA4 特殊实例无定时器 | renew=unsupported，Sweeper 兜底（设计行为） |
| Job 卡 Acquiring（取消后不变） | 取消标志无人消费（旧版本） | cancel-reaper 已修；升级即可 |
| Agent 401 | token 与 CP 的 `agentSecret` 不一致 | 统一 secret（dev 每次启动随机→告警） |
| Agent exit 3 / exit 4 | 旧 epoch / deadman | 正常 fencing；查 CP 端 lease/epoch |
| woodpecker agent 反复重启 | server 地址带 `http://` 或打到 8000 | `agentServerUrl=host:9000` 无协议前缀 |
| 步骤容器克隆 DNS 失败 | forge 域名容器不可解析 | gitea ROOT_URL 用宿主可达地址 |
| Docker Desktop 启动失败（sailor-ingest.sock） | Win11 26200 AF_UNIX 损坏 | 用 WSL 内 docker.io（docs/INFRA.md 记录） |

---

## 12. 常用运维命令速查

```bash
ecf serve [--dev]                 # 控制面
ecf agent-boot --node-id N --run  # 池节点 agent
ecf admin                         # 管理后台 :8788（首次启动需 ECF_ADMIN_BOOTSTRAP_PASSWORD）
ecf pool list | pool register     # 池管理
ecf leases [--state X]            # Lease 列表
ecf lease-release <id> --reason r # 手动释放（幂等）
ecf offers --cpu 2 --mem 4 [--region r] [--provider p] [--check-stock]
ecf verify offers|lifecycle|cleanup --provider aliyun|tencent …
ecf woodpecker scale              # autoscaler
ecf e2e                           # 本地全链路自测（26 项）
```

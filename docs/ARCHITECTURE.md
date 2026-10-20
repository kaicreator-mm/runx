# ECF 架构：历史 PRD v0.2/v0.3 → 代码映射

> Current v0.6.1 source / Task DAG and capability support status: [docs/README.md](README.md). This file retains historical architectural mapping, **not** current Release PASS or complete current API inventory. `packages/control-plane` is SQLite single-active CP; `packages/node-agent` is the outbound worker; `packages/admin` owns identity, routes and read projections; `packages/cli` is the composition root. v0.6.1 work may refactor these implementation modules but must preserve frozen runtime/auth authority.

> 冻结 PRD：`ephemeral-compute-fabric-prd-v0.2-frozen.md`。本文件回答"PRD 的每一条落在哪个包"。
>
> 注：上述 PRD 文件不在仓库内（L2 §0 记录的规划权威缺口）。v0.3 的产品/范围权威是
> `docs/PRD-v0.3-SCOPE-AUTHORITY.md`；v0.3 变更（真实网络硬门、投递去重、单活
> 边界加固等）已在下文对应小节标注。

## 1. 里程碑 → 包

| PRD 里程碑 | 包 | 关键模块 |
|---|---|---|
| M0 Contract v0 | `@ecf/contracts` | job/compute/lease/runtime/network/io/cost/placement/catalog/pool/agent/engine |
| M1 Spotpick Lifecycle Hardening | `@ecf/spotpick` + `@ecf/provider-*` | registry / offer-engine / lease-engine / sweeper / observations / catalog |
| M2 Control Plane | `@ecf/control-plane` | store(sqlite) / jobs / scheduler / leases / pool / agent-gateway / api / sweeper / catalog / evidence |
| M3 Node Image + Node Agent | `@ecf/node-agent`（镜像构建脚本后续） | agent loop / runner / runtime(process\|docker\|containerd) / reaper / accounting / logs |
| M4 Storage | `@ecf/storage` | fs / mem / oss / artifacts / cache / credentials(STS 任务级) |
| M5 Network | `@ecf/network` | classifier / rate-limit / accountant / gateway-config / policy |
| M6 Generic Job | `@ecf/control-plane` api + `@ecf/cli` | submit/status/cancel/logs/artifacts |
| M7 Woodpecker | `@ecf/woodpecker` | scaler / bootstrap / client / loop |

## 2. 核心契约（contracts）

- **JobSpec（§7.1）**：`JobSpecSchema` — job.idempotency_key / compute / runtime{image,digest} /
  storage refs / network{egress_class,预算} / execution{command,timeout,side_effects}
- **ComputeOffer（§7.2）**：全字段（provider/account/region/zone/resource_class/instance_type/
  vcpu/memory/gpu/arch/billing/price/protection/notice/min_billable/min_lifetime/
  provider_ttl_min_lead/capabilities/startup+availability observation/node_image_revision）
- **ComputeLease（§7.3）**：状态机 Requested→Acquiring→Bound→Active→Releasing→Released
  （+Lost/Interrupted/Failed），`canTransitionLease` 强制；epoch fencing；
  `leaseAcquireToken` = sha256(lease_id, epoch) 格式化 UUID（§17.1 幂等）
- **RuntimeRevision（§7.4）/ NodeImageRevision（§7.5,§12）**：OCI digest 为身份；
  Node OS ≠ Runtime OS；系统盘目标 5 GiB 常量
- **PlacementDecision/Evidence（§19）**：全字段（catalog 时间戳、candidates、rejections、
  fallback_chain、fixed_pool_state、storage_locality、network 预算、estimated_cost、
  node_image/runtime revision）
- **Agent 协议（§11）**：Heartbeat/Assignment/Status/LogChunk/ArtifactReady/NetworkReport，
  全部携带 epoch；`isStaleEpoch`；HMAC AgentToken（sign/verify）

## 3. 关键流程

### 3.1 Job 提交 → 执行 → 回收（AC1/AC2/AC10）

```text
CLI/HTTP POST /v1/jobs (幂等键去重)
  → JobService: Queued
  → Scheduler.tick: Placing
      1 capability filter → 2 isolation filter → 3 home region filter
      → 4 fixed pool capacity (PoolManager.offers, 拥塞计价 §20)
      → 5 elastic spot (OfferEngine.rank + checkStock + LeaseManager.acquire)
      → 6 on-demand fallback (仅 policy 允许)
      每一步写 PlacementEvidence（含 rejections —— 回答"为什么没用固定池"）
  → LeaseManager: write-ahead lease(Acquiring) → Provider.acquire(确定性 ClientToken)
      → Bound(resource_id) → Acquiring(job)
  → Worker 上 Node Agent 心跳 → Lease Active → 心跳响应携带 JobAssignment
  → Agent: Preparing(拉 runtime digest + source_ref) → Running(容器/进程 + 日志流 + 网络计量)
      → Collecting(artifact 上传) → Completed/Failed
  → Job Collecting → Completed；证据聚合（network usage / cost / runtime cache hit）
  → Lease: idle/TTL → Releasing → Released（release 幂等，not_found=成功）
```

### 3.2 可靠性（§17, AC7/AC8）

- **幂等 acquire**：ClientToken = f(lease_id, epoch)，重试/超时不产生重复实例
- **Deadman 双保险**：Elastic = Provider TTL（阿里云 AutoReleaseTime；腾讯云无 →
  enforcement 降级 local_reaper+sweeper，已记录偏差）；Pool = Agent 本地 reaper
  （心跳连续失败 ∧ 过期宽限到 → 杀 Job 清 scratch 退出）
- **Fencing**：epoch 单调；旧 epoch 心跳 → `epoch_ok:false` → Agent 自杀；控制面拒旧 epoch 消息
- **Assignment 投递去重（v0.3，E001/E002）**：同一 immutable assignment 的重复投递在
  Agent admission 去重——redelivery 不是 retry 权威，新执行必须有显式 successor；
  stale attempt/epoch 拒绝；`side_effects=external` 永不自动重放。
  这修复的是"协议歧义导致的意外重复执行"，**不构成**一般 exactly-once 保证（§4.4 边界）
- **Sweeper（独立）**：只删 `managed ∧ deployment 匹配 ∧ 过期 ∧ 宽限已过`；
  Lease DB 不可达 → report-only 不删；删除前核验归属标签（§17.6）

### 3.3 网络（§10, AC3/AC4）

- Worker 默认无公网 IP（Aliyun InternetMaxBandwidthOut=0 / Tencent 同），outbound-only 控制通道
- Egress class：none/internal/registries/allowlist/internet（默认 registries）
- 内网优先：OSS/ACR internal endpoint、provider mirrors、平台代理（npm/PyPI/Maven/Git/OS）
- **v0.3 起 per-job 硬 Gate 为真实执行**（N001 契约冻结 + N002 实现；L2 U-01/ADR-006
  的"机制未冻结"状态已解决）：每个 Job 运行在专用 Linux netns，nftables output
  默认拒绝，仅允许——loopback/established（conntrack）、**不可覆盖的 metadata 端点
  DROP**（100.100.100.200 / 169.254.169.254 等；先于一切放行规则，丢弃计数可见，
  拓扑只能扩大不能缩小该集合）、已批准 resolver 的 DNS（udp/tcp 53）、egress class
  允许的内网 CIDR、per-job scoped 代理端点——后者是到达外部目的地的**唯一**路径，
  direct-IP 与 DNS rebinding 无法绕过域/class 策略
- **admission 前置（fail-closed）**：不可变 policy_revision → 安装/绑定 enforcer →
  对 live `nft -j` readback 逐条精确校验（链挂载/顺序/comment/verdict/限速 burst，
  同 comment 的篡改/重排/注入均不通过）+ enforcer 身份与现时性（心跳）；任一不满足
  即拒绝进入 RUNNING。运行中由**独立 watchdog**（读 GateRuntime 心跳，与 agent 进程
  无关）在心跳过期时将 Job 断网并验证（veth 删除或链首 kill-switch DROP）
- **预算编译为包层规则**：`max_mbps` → drop-above-rate（先于 established accept）；
  budget_action deny/throttle 编译为 nft 规则，terminate 由 gate 监控执行
  （超预算 → abort Job 且 gate 已验证断网）；声明 `max_external_cost` 而部署无真实
  硬成本机制时，Job 在资源创建前被拒绝（不静默降级）。字节计量经 scoped 代理真实进行
- **宿主前置状态由 node-agent 启动时幂等收敛**（INT001/E3-2）：
  `net.ipv4.ip_forward=1`（持久化）+ job 前缀 10.221.0.0/16 的 MASQUERADE；
  无法收敛的宿主拒绝接 gate 工作（fail-closed，无 opt-out 开关）
- Regional Egress Gateway：`@ecf/network` 生成 squid/nftables/env/bootstrap 配置；
  真实环境证据：`verify/v0.3-n002/`（E3 22/22 x2）与 VAL002 包（29/29 x2，
  全程产品 provisioner）

### 3.4 Woodpecker（§14, AC9）

```text
Woodpecker queue(info API) → desired = pending+running（单并发/agent）
  → EcfLeaseClient.acquireAgentLease(幂等键=窗口+槽位) → Lease（=Agent，≠Workflow）
  → bootstrap: user_data/池内命令启动 digest 锁定的 woodpecker-agent
  → idle_since 超阈值 → release；全程审计日志（E6 证据）
```

## 4. 组合根（@ecf/cli）

各包互不依赖，全部经 contracts 接口解耦；CLI 负责装配：

```text
providers = [createAliyunProvider(cfg), createTencentProvider(cfg)]  (按配置/凭证可用性)
registry  = InMemoryProviderRegistry(providers + FakeProvider(dev))
offerEngine = SpotpickOfferEngine(registry, cache)
leaseEngine = SpotpickLeaseEngine(registry)
storage   = FsBackend(dir) | OssBackend(cfg)
cp        = createControlPlane(config, {offerEngine, leaseEngine, storage, ...})
agent     = AgentLoop(HttpControlPlaneClient, JobRunner(runtime, storage), reaper)
woodpecker= AutoScaler(FakeWoodpeckerClient|Http..., HttpEcfLeaseClient(cpUrl))
```

## 5. 未冻结项的处理（§26）

- 发行版（Alpine/Debian/Ubuntu）：Node Image 构建脚本留待 L2 实测（E1/E2），
  contracts 已固定 NodeImageRevision 数据结构
- 控制面数据库：MVP 选 node:sqlite（零原生依赖、单文件）；Store 为接口可替换。
  **单活（single-active）是有意边界而非缺陷**：v0.3 D003 加固后第二个活跃写者
  启动即被拒绝（fail-closed），运行手册见 `docs/implementation/v0.3/D003-SQLITE-OPERATIONS.md`
- Node Agent 语言：PRD 推荐 static Go/Rust；MVP 以 TS 实现（快速纵切片），
  接口/协议已按可移植设计，后续可替换实现
- gVisor/Kata/microVM：isolation 契约已留 `vm`/`trusted_pool` 等级，固定池对外多租户前必须补隔离 Gate（§16.5）

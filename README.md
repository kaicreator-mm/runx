# ECF — Ephemeral Compute Fabric

> Runtime-aware Ephemeral Job Compute Fabric（TypeScript 实现；v0.3 产品/范围权威：
> [docs/PRD-v0.3-SCOPE-AUTHORITY.md](docs/PRD-v0.3-SCOPE-AUTHORITY.md)）
>
> 让应用声明"我要运行什么、需要什么资源"，由平台自动决定在哪里运行、使用什么环境、
> 从哪里取得数据、如何联网，并在任务结束后安全回收资源。

前身：[`kaicreator-mm/spotpick`](https://github.com/kaicreator-mm/spotpick)（Python，已验证 Provider 中立报价、
阿里云/腾讯云 Spot 生命周期、最小化自定义镜像）。本仓库为其 TypeScript 正式实现。
注：历史文档引用的 `ephemeral-compute-fabric-prd-v0.2-frozen.md` 文件不在仓库内
（规划权威缺口记录于 L2 §0）；v0.3 范围以上述 PRD-v0.3-SCOPE-AUTHORITY 为准。

## Current development and qualification status (2026-10-25)

**Source of truth:** [Current documentation and support matrix](docs/README.md), [authorized Singapore real-environment record](docs/implementation/v0.6.2/REAL-ENVIRONMENT.md), [v0.6.2 version Issue #603](https://github.com/kaicreator-mm/runx/issues/603) and the frozen [v0.6.2 Task Packs](docs/implementation/v0.6.2/TASK-PACKS.md). Four independent judgments must not be conflated:

1. **Source completion** — v0.6.2 task packs T01–T12 are implemented on the `version/v0.6.2` integration branch (T12 = quality/CI/docs central wiring: real main + version-branch CI profiles, platform-matched test profiles, contracts import guard, findings regression map).
2. **Deterministic validation** — unit/integration suites run via platform profiles: `pnpm test` (auto-selects), `pnpm run test:linux` (full: restricted launcher + every POSIX-only suite + file-backed SQLite leg), `pnpm run test:windows` (Windows-matching suites; POSIX-only tests are visible declared skips, never deleted). These are deterministic, cloud-free gates; CI (`.woodpecker/v06-release-regression.yaml`) runs the Linux profile on `main` and `version/v0.6.2`.
3. **Real-environment qualification** — the authorized Singapore spot E3 is complete: Tencent BF1/SA2 are PARTIAL PASS (provider/guest/replay/release, with ActionTimer `unsupported`); after balance recovery Aliyun is PARTIAL PASS (provider/guest/replay/AutoReleaseTime renewal/release, with stock-refusal and timestamp fixes verified). All three resource sets have zero residue. See [REAL-ENVIRONMENT](docs/implementation/v0.6.2/REAL-ENVIRONMENT.md). Public ingress/EIP, multi-host NFS/host-route, full privileged SSH composition and the sweeper/reaper fallback remain **NOT_RUN/BLOCKED**.
4. **RELEASE** — a separate controller/release-authority decision; not declared anywhere in this repository.

**Toolchain from package.json:** Node >=24 (24.21.0 pinned in CI), pnpm 10.15.1, pnpm-workspace `packages/*`; `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`. Real cloud credentials are **not** required for offline unit tests. For actual runtime/deployment, check current supported capability/health/qualification separately.

## Monorepo 布局

```text
packages/
├── contracts          M0  契约 v0：JobSpec / ComputeOffer / ComputeLease / RuntimeRevision /
│                          NodeImageRevision / PlacementDecision / JobResult + 全部纯函数域逻辑
├── spotpick           M1  弹性计算引擎：ProviderRegistry / OfferEngine / LeaseEngine /
│                          FakeProvider / Sweeper(GC) / Catalog / Observations
├── provider-aliyun        阿里云 ECS Provider（Spot 报价 + DryRun/ClientToken/AutoReleaseTime
│                          幂等生命周期 + 私网 Worker + VPC/SG 运维 + GC listManaged）
├── provider-tencent       腾讯云 CVM Provider（SPOTPAID + ClientToken 幂等 + 标签防护）
├── control-plane      M2  Job API / Scheduler(规则放置 §8.3) / Lease Manager(§17) /
│                      M6  Fixed Pool / Placement Evidence(§19) / Agent 协议网关 /
│                          Sweeper 循环 / Catalog —— Fastify + node:sqlite
├── node-agent         M3  Worker 内唯一常驻组件：outbound-only 心跳 / epoch fencing /
│                          Job 执行(Process|Docker|Containerd Runtime) / 日志流 /
│                          artifact 上传 / 本地 reaper(deadman) / 网络计量
├── storage            M4  StorageBackend：OSS(内网 endpoint/签名 URL/STS 任务级凭证) /
│                          Fs / Mem + ArtifactManager + CacheManager(P8 租户隔离)
├── network            M5  Egress class 策略引擎 / 目的分类器 / 令牌桶限速 /
│                          字节计量 + 硬预算 / Egress Gateway 配置生成(squid/nftables/env)
├── woodpecker         M7  Woodpecker autoscaler：queue → desired agents → leases →
│                          bootstrap(digest 锁定) → idle timeout → release + 审计
├── admin                  管理后台（Web UI + JSON API）：登录/RBAC(三角色)/租户隔离/
│                          Jobs·Leases·Pool·Woodpecker·验证报告 浏览与操作、用户与
│                          API Token 管理 —— Fastify + 服务端渲染（零前端构建）
└── cli                    组合根：ecf 命令（serve / agent / submit / logs / verify / admin …）
```

## 架构数据流（PRD §6）

```text
Woodpecker / Generic Job API
        │
        ▼
 Control Plane ──── Scheduler(规则放置) ──── Placement Evidence
   │  │  ▲                                        │
   │  │  └── outbound 心跳/日志/artifact (Agent 协议, epoch fencing)
   │  ▼                                          │
   │ Lease Manager ──► Spotpick LeaseEngine ──► Provider(aliyun/tencent)
   │        │              acquire/observe/renew/release（幂等 + TTL deadman）
   │ Fixed Pool ◄── Node Agent（pool 角色, 本地 reaper）
   ▼
 Storage(OSS/Fs: source/artifacts/logs/cache)   Network(egress class/预算/网关)
```

## 快速开始

```bash
pnpm install --frozen-lockfile
pnpm typecheck          # 全仓类型检查
pnpm test               # 平台匹配的确定性测试 profile（scripts/test-profile.mjs：
                        # Linux 全量含 restricted launcher 与文件 SQLite；
                        # Windows 运行匹配套件，POSIX-only 用例为显式可见 skip；
                        # 无真实云调用）

# 本地固定池 + Fake Provider 全链路（无需云凭证）
node packages/cli/src/main.ts serve --dev
node packages/cli/src/main.ts submit --file examples/job.json

# 管理后台（与 serve 同机）：首次启动前必须显式设置非空 bootstrap secret（fail-closed）
ECF_ADMIN_BOOTSTRAP_PASSWORD=<你的初始密码> node packages/cli/src/main.ts admin    # http://127.0.0.1:8788
# 首个 admin 账号即以该 secret 创建（仅存 scrypt 哈希；不打印/不渲染/不生成默认值）；
# 已初始化的库重启时无需再设该变量
```

## 云上验证

见 [docs/VERIFICATION.md](docs/VERIFICATION.md)：V1 市场数据（只读）→ V2 Lease 生命周期
（真实 Spot，双云）→ V3 全链路 Job。证据落盘 `verify-reports/`。

## 关键设计决策

- **P4 固定池优先，弹性溢出**：Scheduler 规则顺序 = capability → isolation → home region →
  fixed pool → Aliyun/Tencent Spot → On-demand fallback（§8.3）
- **P5/§10 网络是硬 Gate（v0.3 起为真实执行，不再只是策略/账面）**：每个 Job 运行在
  专用 Linux netns，nftables 默认拒绝；metadata 端点不可覆盖 DROP（先于一切放行）；
  外部目的地唯一路径是 per-job scoped 代理（按字节计量）；admission 绑定
  policy/enforcer 现时性，心跳过期由独立 watchdog fail-closed 断网。真实 Aliyun
  双实例验证（N002 E3 22/22 x2 + VAL002 29/29 x2，证据 `verify/v0.3-n002/` 与
  VAL002 包）；无 nftables 的宿主拒绝启动 agent（fail-closed，无 opt-out 开关）
- **§17 可靠性**：write-ahead lease、确定性 ClientToken 幂等（AC8）、epoch fencing、
  同一 immutable assignment 的重复投递在 Agent admission 去重（E001/E002：
  redelivery ≠ retry 权威；仍是 at-least-once，非 exactly-once）、
  Provider TTL deadman（阿里云 AutoReleaseTime）+ 本地 reaper 双保险、
  独立 Sweeper（只删 managed ∧ deployment 匹配 ∧ 过期 ∧ 宽限已过；Lease DB 缺失 → report-only）
- **P3/G3 Runtime = 不可变 OCI digest**；Node Image 固定 revision（AC5），~5 GiB 系统盘目标
- **P9 凭据不进镜像**：Worker 无云控制凭证，存储走任务级短期凭证（§16.3）

## v0.3 historical release-candidate record

**v0.3 release candidate `bd4237f`**（tree `f0edcdb5`）：冻结 DAG 全部任务已接受/合并
（S001/D001/D002/D003/W001/I001/V001/E001+E002/N001+N002/INT001 及支持泳道），
exact-SHA 验证 PASS（VAL001 首轮 FAIL → 缺陷修复 PR #101 → VAL002 双真实实例 PASS）。
边界保持不变：**单活控制面（无 HA）· 可信 worker（非敌对多租户沙箱）·
at-least-once（非 exactly-once）· 无持久 Workspace/Snapshot**。
Release Qualification 矩阵见
[docs/implementation/v0.3/RELEASE-QUALIFICATION-v0.3.md](docs/implementation/v0.3/RELEASE-QUALIFICATION-v0.3.md)；
Task/PR PASS ≠ Release PASS，最终 Release 判定归 Version Controller。

## 文档

**当前索引**
- [docs/README.md](docs/README.md) — 版本与支持状态（配置/健康/资格/支持分别陈述）

**上手与使用**
- [docs/GUIDE-quickstart.md](docs/GUIDE-quickstart.md) — 5 分钟跑通最小闭环（dev 全链路）
- [docs/USAGE.md](docs/USAGE.md) — 用户使用手册：JobSpec 全字段、CLI/admin/API、证据解读、场景配方
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — 部署运维手册：配置参考、组件启停、双云接入、可靠性、故障排查

**设计与验证**
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — PRD → 代码映射
- [docs/VERIFICATION.md](docs/VERIFICATION.md) — 双云验证计划与结果（V1/V2/AC9/管理端流程全 PASS）
- [docs/implementation/v0.3/RELEASE-QUALIFICATION-v0.3.md](docs/implementation/v0.3/RELEASE-QUALIFICATION-v0.3.md) — v0.3 Release Qualification 矩阵（评审链/验证证据/边界/打包盘点）
- [docs/INFRA.md](docs/INFRA.md) — 云基础设施清单（VPC/SG/子网 ID、实测 API 形状）
- [docs/CONVENTIONS.md](docs/CONVENTIONS.md) — 编码约定（开发必读）
- [packages/admin/README.md](packages/admin/README.md) — 管理后台说明
- [verify/woodpecker-local/README.md](verify/woodpecker-local/README.md) — Woodpecker 本地验证栈

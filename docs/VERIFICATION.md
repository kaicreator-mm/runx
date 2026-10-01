# ECF 云上验证计划（阿里云 + 腾讯云）

> 对应 PRD §27 Release Qualification。所有验证产出证据文件到 `verify-reports/`（JSON 原始证据 + markdown 摘要）。
> 成本控制：仅使用最小规格 Spot 实例、短 TTL（30–60 分钟 AutoReleaseTime 兜底）、验证结束立即 release。

## v0.3 验证状态（2026-10-01，当前权威）

下文"当前状态"表与 V1/V2/V3 流程是 **v0.2 时代（2026-09-20）的历史记录**，保留不删。
v0.3 的验证证据链如下（每条绑定 exact SHA 与评审 issue/comment，完整矩阵见
[docs/implementation/v0.3/RELEASE-QUALIFICATION-v0.3.md](implementation/v0.3/RELEASE-QUALIFICATION-v0.3.md)）：

- **冻结 DAG 全任务接受/合并**：S001/D001/D002/D003/W001/I001/V001/E001+E002/N001+N002/INT001
  及支持泳道（CHORE52/CHORE53/#79 文档一致性/W-ENV #96），registry：
  `docs/implementation/v0.3/TASK_PACKS.json`（含每任务评审绑定与合并 SHA）。
- **真实网络硬门（v0.3 之前该声明为假——R001 E3 FAIL 已记录；v0.3 起为真）**：
  N002 在真实 Aliyun 双独立实例上 22/22 x2（metadata 丢弃、默认拒绝、scoped 代理
  字节计量、DNS 策略、篡改检测、watchdog 验证断网、teardown），证据
  `verify/v0.3-n002/evidence/e3-20261001T090601Z-aliyun-r{1,2}/`；随后修复评审发现
  E3-1（DNS readiness 探针假阳性，commit 7064634）与 E3-2（宿主前置 provisioning
  归属 node-agent 启动收敛）。
- **INT001 收敛**：产品 wiring（宿主 provisioner + DNS 探针组合 + J1–J3 关键旅程
  测试），证据 `verify/v0.3-int001/`，评审 PR #100 评论 5930924106 PASS。
- **exact-SHA 验证（VAL001/#45）**：首轮 `val001-20261001T121927Z` **FAIL**——
  真实缺陷 VAL001-1（host-provision 的 nft comment 未按 nft 语法加引号，新鲜
  worker 永远无法收敛；fail-closed 保持，无不安全 admission）→ 有界修复 PR #101
  （cafa062 + 强化测试接缝 + 变异验证，修复评审 5932094993 PASS）→ 合并为候选
  `bd4237f`/tree `f0edcdb5` → **VAL002 `val002-20261001T131114Z` PASS**（#45 终端
  评论 5932589370）：双新鲜真实 Aliyun 实例 P+C+N 29/29 x2 全程产品 provisioner
  （零 out-of-band 状态）、本地 81 文件/1018 测试、27 行历史证据 blob 重绑定、
  云上零残留。证据分支 `val002-20261001T131114Z`。
- **W-ENV 保留环境否定验证**：reserved Woodpecker env（SECRET/TOKEN/MAX_WORKFLOWS）
  fail-closed 拒绝 + 池 MAX=1（#96/PR #97），证据 `verify/v0.3-w-env/`。

Task/PR PASS ≠ Release PASS；Release 判定见 RELEASE-QUALIFICATION 矩阵与 Version Controller。

## 历史状态（2026-09-20，v0.2 时代记录，保留）

| 项目 | 状态 | 证据 |
|---|---|---|
| V1 阿里云市场数据 | ✅ PASS（杭州 168 / 乌兰察布 96 offers，spot 最低 ¥0.019/h，库存核验） | `verify-reports/v1-offers-aliyun.json` |
| V1 腾讯云市场数据 | ✅ PASS（广州/上海/北京/成都/重庆 比价，成都最低 ¥0.040/h） | `verify-reports/v1-offers-tencent.json` |
| V2 阿里云 Lease 生命周期（乌兰察布） | ✅ **14/14 PASS**（真实 Spot i-0jl07kl1offvczv7va0j @wlcb-d：幂等 acquire、私网 172.30.1.127 无公网 IP、renew、release 幂等、GC 清理；杭州同型已通过） | `verify-reports/v2-lifecycle-aliyun.json` |
| V2 腾讯云 Lease 生命周期（成都，最便宜区） | ✅ **16/16 PASS**（真实 SPOTPAID ins-ndt0r3dt SA4.MEDIUM4@cd-1：幂等 acquire、私网 172.30.1.17 无公网 IP、renew→unsupported（SA4 特殊实例无定时器 → §17.4 sweeper 兜底，正确降级）、release 幂等、GC 清理） | `verify-reports/v2-lifecycle-tencent.json` |
| V3 本地全链路 E2E | ✅ **26/26 PASS**（AC1 固定池 + AC2 弹性溢出 + 日志/artifact/证据/零泄漏） | `ecf e2e` 命令 |
| 管理端完整流程 | ✅ **17/17 PASS**（admin UI 驱动：提交→固定池完成→日志/artifact/证据→占满池→弹性溢出证据（含"为什么没用固定池"）→弹性完成→取消；`scripts/admin-flow.ts` 可复跑） | 会话输出（2026-09-20） |
| AC9 Woodpecker（本地栈） | ✅ **7/7 PASS**（WSL docker 全链路：queue pending → scaler acquire（幂等）→ digest 锁定 agent 引导 → gRPC 认证 → workflow success → idle timeout release → 容量归还 → 清理） | `verify-reports/v3-woodpecker-ac9.json` |
| AC9 Woodpecker（远程 45.192.138.83） | ⛔ BLOCKED — TCP 全端口对本机出口不可达（诊断见下；**该历史地址已废弃**，生产 Woodpecker 服务器（47.79.240.83）实测兼容与接入参数见 `docs/INFRA.md`「Woodpecker 服务器」节） | — |

### 本轮（乌兰察布/成都/管理端流程）发现并修复的真实缺陷（全部带回归测试）

9. **aliyun**：SDK 端点表不含 cn-wulanchabu（新 region）→ 工厂默认 `ecs.<region>.aliyuncs.com`
10. **aliyun**：目录端点抖动（cn-hangzhou ECONNRESET/ReadTimeout 三连）→ 多 region 目录回退（hangzhou→beijing→shanghai→wulanchabu→shenzhen）
11. **tencent**：库存白名单漏 `EnoughStock` → 改黑名单语义（非售罄即有货；实测枚举 NormalStock/UnderStock/EnoughStock/SoldOut）
12. **tencent**：SA4 特殊实例无定时器（`ActionTimerForSpecialInstance`）→ renew 映射 `unsupported`（§17.4 sweeper 兜底，与 acquire 告警降级一致）
13. **control-plane**：`Acquiring` + agent 忙/未上线时 `cancel_requested` 无人消费 → Job 永久卡死 → 新增 **cancel-reaper 循环**（Acquiring/Preparing 即决；Running 仅 owner 心跳过期才强决；owner 解析：fixed_pool lease.resource_id → assignment(node id) → lease id）
14. **admin**：提交重定向 `/jobs/` 空 id（CP 返回 `{job, created}` 未解包）
15. **admin**：CpClient 空体 POST 带 `content-type: application/json` → Fastify 400 被静默吞掉 → cancel 标志从未到达 CP（空体不再声明 JSON + 回归测试）

### AC9 期间发现并修复的真实缺陷（全部带回归测试）

1. **woodpecker 包**：3.8 队列形状（`pending` 可为 null/任务数组/计数 + `stats.*_count`）三态兼容解析
2. **woodpecker 包**：`/api/agents` 无 agent 时返回 `null` 而非 `[]`
3. **scaler**：`agentServerUrl` 分离（scaler API 地址 vs 容器内 agent 可达地址；容器里 localhost=自身）
4. **bootstrap/CP launcher**：3.x agent 认证 env 是 `WOODPECKER_AGENT_SECRET`（gRPC token），非 2.x 的 `WOODPECKER_AGENT_TOKEN` —— AC9 当时（2026-09）以双写兼容实现；该双写已于 2026-10 v0.3 CHORE53（#53/#71）移除，现仅注入 `WOODPECKER_AGENT_SECRET`
5. **scaler 空闲检测重写**：`last_work`（最后工作流时间戳）+ `queue.running` 全局静默门；`last_contact` 新鲜度不是忙碌信号（健康 agent 持续轮询）；Bound 启动保护时间盒化（池式 lease 永久 Bound，超时未注册视为死重释放）
6. **CP launcher**：docker socket 挂载（agent 以兄弟容器跑 pipeline 步骤；§16.4 边界注释）
7. **基础设施**：woodpecker 3.x agent gRPC 端口 9000（非 REST 8000）；gitea ROOT_URL 须为容器可达地址（172.17.0.1:3000）否则 clone DNS 失败；OAuth consent 页自动授权；3.x token 端点消失 → 本地按 PostToken 算法（HS256+user.hash）自签 JWT

### V2 期间发现并修复的真实缺陷（全部带回归测试）

1. **aliyun**：SDK 方法未 bind → `this` 丢失（describeInstanceTypesWithOptions undefined）
2. **aliyun**：SDK 默认 3s 读超时 → 目录页 ReadTimeout；加 20s 超时 + 连接级瞬态重试
3. **aliyun**：AutoReleaseTime 由 `now+ttl` 计算 → 重试参数漂移触发 `IdempotentParameterMismatch` → 改为由 **lease.expires_at** 派生（确定性）+ 该错误码映射到 already_exists（AC8）
4. **tencent**：`quotaInStock` 只认 `RUNNING`/`WithStock` → 真实 API 是 `SELL`/`NormalStock`/`UnderStock`
5. **tencent**：候选按字母序截断 50 → BF1/BM 裸金属挤掉 S5 系；改为最小满足优先 + 资源上界
6. **tencent**：`MarketType:"SPOTPAID"` → API 只接受 `"spot"`；`VpcId:""` → 必须成对提供 VpcId+SubnetId
7. **tencent**：offers 重复（目录同型多条）→ 按 InstanceType 去重
8. **control-plane**：woodpecker launcher 命令补 docker socket 挂载（agent 以兄弟容器跑 pipeline 步骤；§16.4 边界已注释说明）

## 远程 Woodpecker 服务器访问诊断（45.192.138.83）

- ICMP 通（~12ms）；TCP 22/80/443 + 13 个常见端口全部超时
- 直连（含关沙箱、双 ssh 客户端、6 次重试）✗；本机代理 CONNECT 隧道 ✗（对照组 github.com:22 ✓）
- 自建 xray 实例强制 gz 节点隧道 ✗；服务器真实 IP 92.118.149.133 直连 ✗
- 服务器侧：sshd 监听 0.0.0.0:22，主机防火墙声称全放行；45.192.138.83 → 92.118.149.133 为 NAT 转发
- 本机出口 IP 在 45.192.138.0/24 内动态轮换（实测 .220/.154）
- **推断**：NAT 网关按源过滤或上游对该 IP 段 TCP 干扰；需服务器侧抓包（`tcpdump -ni any host <本机出口IP> and port 22`）确认 SYN 是否到达

## 凭证

| 云 | 环境变量 | 状态 |
|---|---|---|
| 阿里云 | `ALIBABA_CLOUD_ACCESS_KEY_ID` / `ALIBABA_CLOUD_ACCESS_KEY_SECRET` | ✅ 已配置 |
| 腾讯云 | `TENCENT_CLOUD_ACCESS_KEY_ID` / `TENCENT_CLOUD_ACCESS_KEY_SECRET` | ✅ 已配置（Machine 级，验证时注入 shell） |

## V1 — 市场数据（只读，零成本）

对每个 Provider：

- [ ] `listOffers`：真实调用规格目录 / Spot 价格 / 回收率 API，产出 ranked offers（含 `offer_id`、价格、interruption_rate、protection）
- [ ] `checkStock`：对 top-3 offer 做真实库存核验
- [ ] `providerFacts`：字段与真实 API 行为一致
- [ ] CatalogSnapshot 构建并落盘

证据：`verify-reports/v1-offers-{aliyun,tencent}.json`

## V2 — Lease 生命周期（真实 Spot 实例，分钟级成本）

对每个 Provider 依次验证（对应 AC2/AC3/AC5/AC7/AC8）：

1. **Write-ahead + Acquire**：先建 Lease 记录（Acquiring）→ `acquire()`
   - 阿里云：DryRun 先行；`ClientToken = deterministicAcquireToken(lease)`；`AutoReleaseTime = now + ttl`；`InternetMaxBandwidthOut = 0`（私网 Worker）；标签 `ecf:managed/deployment/lease/expires_at`
   - 腾讯云：`ClientToken` 同上；`SPOTPAID`；`InternetMaxBandwidthOut = 0`；TagSpecification 同上
2. **幂等重试（AC8）**：同一 lease+epoch 重复 `acquire()` → `already_exists`，云上不产生第二台实例（用实例数核对）
3. **Observe**：状态映射正确（running / private_ip 获取）
4. **Renew**：阿里云 `ModifyInstanceAutoReleaseTime` 延长成功；腾讯云返回 `unsupported`（由 Sweeper 兜底，记录偏差）
5. **Release 幂等（AC8/§17.6）**：release → `released`；再次 release → `not_found`（视为成功）；非本 deployment 标签的资源拒绝删除
6. **Sweeper/GC（AC7）**：构造"孤儿"标签资源（或 dry-run 模式）验证：只删 managed + deployment 匹配 + 过期 + 宽限已过；Lease DB 不可达 → report-only
7. **私网验证（AC3）**：实例无公网 IP（DescribeInstances 断言 PublicIpAddress 为空）

证据：`verify-reports/v2-lifecycle-{aliyun,tencent}.json`（每步的请求摘要 + 结果 + 时间戳）

## V3 — 全链路 Job（固定池本地 + 云上 Burst）

- **AC1 固定池**（本地即可验证）：Generic Job submit → 本机 ProcessRuntime Node Agent → 命令执行 → artifact 上传 → 日志 → 证据链完整
- **AC2 云上 Burst 控制通道验证**：
  - 方案：在同 VPC 起一台小实例跑 Control Plane（验证专用），Elastic Worker 私网连接（outbound），完成 submit → spot acquire → agent heartbeat → job run → artifact → release 全链路
  - 若时间/预算受限：降级为 V2 + user_data 引导冒烟（实例启动后 Node Agent 成功外连即证明引导链路），全链路留待正式环境
- **AC4 网络预算**：registries 类 Job 访问非允许域被拒；超预算触发 deny/terminate
- **AC6 Runtime 身份**：Evidence 记录 exact digest
- **AC9 Woodpecker**：队列 → desired agents → lease → bootstrap → idle → release（可用 Fake Woodpecker Server + 真 Control Plane 验证语义）
- **AC10 Evidence**：每 Job 可回溯 JobSpec/PlacementDecision/Lease/NodeImage/Runtime/network usage/artifact/result/cost

证据：`verify-reports/v3-*.json` + `verify-reports/SUMMARY.md`（对照 §27 清单逐项 PASS/FAIL/BLOCKED）

## RAM 权限边界（2026-09-20 实测确认）

阿里云子账号当前策略（spotpick 时期）：
- ✅ ECS 全生命周期 + VPC/vSwitch/SG/KeyPair 创建 → V1/V2 计算验证可行
- ✅ `ecs:ImportImage/CreateImage/CreateSnapshot` → 后续 Node Image 烘焙可行
- ⚠️ OSS 权限仅限 `spotpick-*` 桶 → M4 OSS 实测用 `spotpick-ecf-*` 命名桶；正式 `ecf-*` 桶需扩权
- ❌ 无 `sts:AssumeRole` → 任务级 STS 凭证链路保持单测（注入 fake assumer），实测待部署期扩权
- ❌ 无 ACR(cr:*) 权限 → Runtime digest 拉取实测受限，记录为部署前置项

## 安全红线

- 绝不在日志/证据文件中输出凭证；证据只含 key id 前 4 位掩码
- 所有创建的资源必须带 `ecf:managed=true` + deployment 标签 + TTL 兜底
- 验证结束运行 `ecf verify cleanup` 核对两云无残留托管资源

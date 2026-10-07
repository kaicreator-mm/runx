# ECF 快速上手（5 分钟跑通）

> 目标：在本机跑通"提交 Job → 固定池执行 → 日志/产物/证据 → 管理后台查看"的最小闭环。
> 全部命令在仓库根目录（`C:\Dev\xCode\runx`）执行。要求：Node ≥ 24（推荐 26），无需云凭证。
>
> **v0.3 注**：控制面 / submit / admin 仍可跨平台运行；但**真实 worker agent**（`agent-boot --run`）
> 自 v0.3 起要求 Linux 宿主（nftables + iproute2，root/CAP_NET_ADMIN——每个 Job 在
> 专用 netns 内被硬门执行）。Windows/macOS 开发机请把步骤 2 的 agent 放进 WSL2/Linux
> 运行（`ECF_CONTROL_PLANE_URL` 指向宿主可达地址），或跳过步骤 2/3/5（无 agent 则
> Job 不会被执行），仅体验控制面与管理后台。

## 0. 一次性准备

```bash
pnpm install          # 安装依赖（首次）
pnpm -r typecheck     # 可选：全仓类型检查
pnpm test             # 可选：全仓测试（全部离线）
```

## 1. 启动控制面（dev 模式）

dev 模式 = FakeProvider（模拟弹性云）+ 本地文件存储 + SQLite，**零外部依赖**：

```bash
node packages/cli/src/main.ts serve --dev
```

输出：

```text
ECF control plane listening on http://127.0.0.1:8787
  deployment:   dev
  db:           .ecf/ecf.sqlite
  storage:      fs (.ecf/storage)
  admin token:  not set (open API)
```

保持该终端运行（或后台：`... > /tmp/ecf-cp.log 2>&1 &`）。

## 2. 注册固定池节点并启动 Node Agent

```bash
# 注册本机为 4C/8G 池节点
node packages/cli/src/main.ts pool register --node-id my-node --cpu 4 --mem 8

# 签发 agent token 并前台运行 agent（每 2 秒心跳）
ECF_CONTROL_PLANE_URL=http://127.0.0.1:8787 ECF_HEARTBEAT_INTERVAL_SECONDS=2 \
  node packages/cli/src/main.ts agent-boot --node-id my-node --agent-id my-agent --epoch 1 --run
```

看到 `pool node my-node online`（约 2–4 秒）即就绪。agent 负责执行 Job（dev 用 ProcessRuntime 直接跑命令）。

## 3. 提交你的第一个 Job

新开一个终端：

```bash
node packages/cli/src/main.ts submit examples/job.json
```

返回 `job_id` 与状态。跟踪：

```bash
node packages/cli/src/main.ts status <jobId>          # 状态（数秒内 Completed）
node packages/cli/src/main.ts logs <jobId>            # 日志（含 hello from ECF）
node packages/cli/src/main.ts artifacts <jobId>       # 产物（sha256 校验）
node packages/cli/src/main.ts evidence <jobId>        # 调度证据（§19：为什么选了固定池）
```

幂等验证（AC8）：**重复执行同一条 submit**（同 `idempotency_key`）→ 返回同一个 job，不会重复执行。

## 4. 打开管理后台

```bash
# 首次启动前必须显式设置非空 bootstrap secret：库中无用户且未设置时直接拒绝启动（fail-closed）
ECF_ADMIN_BOOTSTRAP_PASSWORD=<你的初始密码> node packages/cli/src/main.ts admin   # http://127.0.0.1:8788
```

浏览器打开 `http://127.0.0.1:8788`：

- 用户名 `admin`，密码即上面显式设置的 `ECF_ADMIN_BOOTSTRAP_PASSWORD`（只存 scrypt 哈希；之后在 /account 修改）
- 该 secret **不会**被打印在登录页、日志或任何输出中，也不存在默认/随机生成的回退值
- 已初始化的库重启时无需再设置该变量（不会重复 bootstrap）
- Dashboard 看实时计数；Jobs 页点进详情 = 规格 / 结果 / Placement Evidence / Artifacts / 日志
- 试一次取消：提交长任务后点详情页"取消 Job"

## 5.（可选）体验弹性溢出（AC2 语义）

```bash
# 占满固定池：提交一个吃满 4 vCPU 的 90 秒任务
node packages/cli/src/main.ts submit --spec '{"job":{"idempotency_key":"occupy-1"},"compute":{"cpu":4,"memory_gib":1,"max_seconds":120},"runtime":{"image":"x","digest":"sha256:0000000000000000000000000000000000000000000000000000000000000000"},"execution":{"command":["node","-e","setTimeout(()=>{},90000)"],"timeout_seconds":100}}'

# 再提交一个 Job → 调度器发现池满 → 走 FakeProvider 弹性
node packages/cli/src/main.ts submit --spec '{"job":{"idempotency_key":"overflow-1"},"compute":{"cpu":4,"memory_gib":2,"max_seconds":300},"runtime":{"image":"x","digest":"sha256:0000000000000000000000000000000000000000000000000000000000000000"},"execution":{"command":["node","-e","console.log(\"on elastic\")"],"timeout_seconds":60}}'
```

第二个 Job 的 evidence 将显示 `fallback_chain: fixed_pool_capacity > elastic_spot`（这就是"为什么没用固定池"的答案）。弹性 worker 需要 agent——用 `agent-boot --lease-id <leaseId> --run` 模拟（`status` 里能看到 lease_id）。

## 6.（可选）本地全链路自测 + Woodpecker

```bash
node packages/cli/src/main.ts e2e          # AC1+AC2 自测，26 项检查全自动（开发自测路径：内嵌 agent 无 per-job gate，v0.3 起 gate 行为以 verify/v0.3-n002 与 VAL002 证据为准）
```

Woodpecker 完整集成验证（gitea + woodpecker-server + ECF 全家桶，需在 WSL/Linux + docker 中）：

```bash
sudo bash verify/woodpecker-local/setup.sh     # 一次性部署
sudo bash verify/woodpecker-local/run-ac9.sh   # AC9 全链路（7/7）
```

## 下一步

- 接真实云：见 [OPERATIONS.md](OPERATIONS.md)（阿里云/腾讯云账号、VPC、凭证、验证命令）
- 日常使用：见 [USAGE.md](USAGE.md)（JobSpec 全字段、CLI/admin/API 用法）

# Woodpecker 3.18.1 本地验证栈（AC9 / §14 / §22-E6）

本目录是 runx v0.3 / W001 的 repository-owned Woodpecker 集成验证入口。默认验证 tuple：

- `woodpeckerci/woodpecker-server:v3.18.1`
- `woodpeckerci/woodpecker-agent:v3.18.1`（setup 时解析为 digest-pinned image）
- W001 上游语义 pin：`woodpecker-ci/woodpecker@128113e5efa7272a057b41288baf1d02f11de57b`

可在授权的 Linux Docker host 上运行；WSL 可以作为测试主机，但**不是**产品/runtime 要求。

```text
gitea (forge, :3000) ──webhook──▶ woodpecker-server 3.18.1 (:8000)
                                      ▲
                     queue info / agents API
                                      │
ecf serve (控制面, :8787) ◀── HttpEcfLeaseClient ── ecf woodpecker scale (autoscaler)
   │  pool lease + launcher job
   ▼
ecf agent (测试主机固定池节点, ProcessRuntime)
   └─ docker run woodpecker-agent:v3.18.1@sha256:…
        └─ WOODPECKER_AGENT_SECRET + MAX_WORKFLOWS=1
        └─ 连接 woodpecker-server → workflow → idle → scaler release lease
```

## 运行

从仓库根目录或直接进入本目录均可。`setup.sh` / `run-ac9.sh` 会使用本目录 state 文件；生成的 `.env`、`state.json`、`.gitea-pass` 含 secrets，必须保持 gitignored。

```bash
cd verify/woodpecker-local
WP_SERVER_IMAGE=woodpeckerci/woodpecker-server:v3.18.1 \
WP_AGENT_TAG=v3.18.1 \
sudo -E bash ./setup.sh

sudo -E bash ./run-ac9.sh
```

环境变量允许显式覆盖 server/agent tag 做对比实验，但任何 W001 PASS 必须记录实际 server image、agent digest、runx exact HEAD；非 3.18.1 tuple 不构成 W001 3.18.1 兼容性 PASS。

## W001 关键断言

1. `/api/queue/info` 的 3.18.1 task-array/null + `stats.*_count` shape 可被 adapter 明确解析；未知/缺失 demand shape fail closed，不能当成 `0` demand。
2. Agent bootstrap 使用 `WOODPECKER_AGENT_SECRET`；不依赖旧 `WOODPECKER_AGENT_TOKEN` alias。
3. `WOODPECKER_MAX_WORKFLOWS=1`，保持 ECF `one lease = one agent = one workflow-at-a-time` 语义。
4. `POST /api/agents` 创建的 token 进入该 lease 的 bootstrap；acquire 明确失败且没有 live lease 时，ECF-created agent record 会回滚。
5. acquire timeout/ambiguous response 后若 live lease 已存在，不删除其 Woodpecker agent record。
6. idle timeout 后 lease 释放；对应 ECF-owned Woodpecker agent record 被清理；重复 tick 不额外扩容。
7. digest-pinned agent 被 ECF launcher job 引导，真实 workflow 成功。
8. 固定池容量完整归还，无运行中的 ECF Woodpecker agent 容器残留。

## Evidence classification

`packages/woodpecker/test/**` 与本地 fake/stub 只能构成 local/integration evidence。

`run-ac9.sh` 在真实 Docker-host + Woodpecker 3.18.1 tuple 上的执行结果可作为 W001 integration evidence，但它不是 R001 E3 网络证据，也不是 v0.3 Release PASS。输出仍需绑定 exact runx HEAD 与 server/agent identity。

## Baseline fixture defect

W001 的 exact execution base `111ba81e9a62cdf1347888fe8ce8ccab901350d7` 中，`run-ac9.sh` 在正常结束的首个 `fi` 之后包含一段重复/残缺的旧尾部。该问题不是 3.18.1 adapter 变更引入，但会使真实 AC9 script 自身不可作为可信验证入口。

因此本地 Validator 在执行 AC9 前必须在 **同一个 W001 task branch** 做最小验证资产修复：仅删除第一个完整 `if [ "$FAIL_COUNT" = "0" ] ... fi` 之后的重复残尾，并运行 `bash -n verify/woodpecker-local/run-ac9.sh`。不得顺手改变 AC9 产品语义/断言。

## 已知边界

- 本栈主要证明 Woodpecker adapter / pool-path integration，不代替 N001/N002 real network hard-gate E3。
- Agent container 生命周期和 lease/agent-record 清理由 ECF/W001 当前契约验证；不在此任务发明新的 drain/runtime architecture。
- 任何生成的 token、OAuth secret、Gitea password、state.json 内容不得提交或复制到验证报告。

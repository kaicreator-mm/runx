# Woodpecker 本地验证栈（AC9 / §14 / §22-E6）

在 WSL Ubuntu（docker 原生）中运行完整的 Woodpecker ↔ ECF 集成验证：

```text
gitea (forge, :3000) ──webhook──▶ woodpecker-server (:8000)
                                      ▲
                     queue info / agents API
                                      │
ecf serve (控制面, :8787) ◀── HttpEcfLeaseClient ── ecf woodpecker scale (autoscaler)
   │  pool lease + launcher job
   ▼
ecf agent (WSL 本机 = 固定池节点, ProcessRuntime)
   └─ docker run woodpecker-agent@sha256:… (digest 锁定, G3)
        └─ 连接 woodpecker-server → 拉取并执行 workflow → idle → scaler release lease
```

## 运行

```bash
# 在 WSL Ubuntu (root) 中：
sudo bash /root/runx/verify/woodpecker-local/setup.sh    # gitea + woodpecker + OAuth + demo 仓库
sudo bash /root/runx/verify/woodpecker-local/run-ac9.sh  # AC9 全链路 + 证据
```

产物：`verify-reports/v3-woodpecker-ac9.json`（断言、时间线、scaler 审计、最终 lease/pool 状态）。

## 断言（AC9）

1. 队列出现 pending workload
2. Scaler 获取 agent lease（幂等键防重复）
3. digest 锁定的 woodpecker-agent 被 ECF launcher job 引导
4. Woodpecker 看到 `ecf-wp-*` agent 且 workflow 执行成功
5. idle timeout 后 lease 释放
6. 固定池容量完整归还
7. 无残留 agent 容器

## 已知边界（记录于验证证据）

- launcher job 以 `docker run -d` 启动 agent 容器后即完成；lease 释放时容器由平台侧显式清理
  （agent drain 指令联动为 post-MVP 强化项）
- woodpecker 侧 agent 记录（`/api/agents`）在 lease 释放后保留 —— 孤儿 agent 清理是已记录的后续项
- 本栈验证 §14 语义与池路径；elastic burst 路径由 control-plane 单测覆盖（woodpecker.test.ts），
  云上全链路依赖 Node Image（L2 E1）

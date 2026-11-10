<!-- ads:github -->
```yaml
schema: ai-dev/event-v2
event: E3_RESULT
actor_role: builder
operator_kind: other
operator_id: zcode-local:runx-v063-i637-minimal-e3-r1
repository: kaicreator-mm/runx
task: "#637"
scope: MINIMAL_E3_PER_USER_DIRECTIVE
deployed_source: version/v0.6.3@c7bdb62c + supplement 3dd70fe8 (PR #846) + 2 documented cell-side deployment patches
cell: "i-t4nd1htrqu17ji83hydq @172.30.0.10 (reused, now Stopped)"
image: "m-t4n26orx0hvo3c2rgj8x (r6-entry-baked, unchanged)"
topology: "star cell, private VPC, no public worker IPs"
result: MINIMAL_E3_LEGS_PASS_FULL_ACCEPTANCE_NOT_QUALIFIED
woodpecker: "#386 SUCCESS (c7bdb62c), #387 SUCCESS (1b0da1f3 merge of #846)"
budget: "≈CNY 13-16 of USD 3 (¥21) incl. prior V01-V03 ≈¥3; billing API not queried, estimate from instance-hours"
main_merge: NOT_PERFORMED_FORBIDDEN
release: NONE
```

## i637 最小增量 E3 收据(按用户指令范围:实际缺少项)

### 通过项(每条有 events.ndjson 逐事件 + 服务端 NFS 证据)

| Leg | 结果 | 关键证据 |
|---|---|---|
| **E0 协议** | PASS | MCP initialize(serverInfo ecf-mcp/0.1.0, 2025-03-26)+tools/list **13 工具**(含 agent_task_create/status/result,#823 生产生效);Bearer 401 无认证拒绝;全 transcript 落 NFS(316 条 JSON-RPC) |
| **#830 生产链** | PASS | worker_create→CP 原子发布 `/export/cell/agent-boot/<iid>.json`(kind=zcode-llm-agent, lease/revision/epoch, 含 M05 公钥);pinned handlers 由 CP staging(0755,sha256 校验);handler 探测 nfs/proxy/ssh/zcode 后写 ACK;**MCP worker_status.readiness={ok:true,ready:true,capabilities 全绿,heartbeat 活}** — ready≠Running 由"无 ACK 时 ok:false"与"代理不可达时 ready:false"双负例佐证 |
| **L1 SSH Host Key/登录** | PASS | 每台 fresh worker:ssh-keyscan TOFU 指纹 == worker 自身 /etc/ssh/ssh_host_ed25519_key.pub(B1/B2/C1/D1/F1 五台各自独立指纹全 match);root 公钥登录 uid=0;NFS RW 实测(touch/rm) |
| **L2 tally + A→B resume** | PASS | task1 真实 DeepSeek API(deepseek-flash,经 Cell 代理 CONNECT):`{"hello":3,"world":3,"session_mark":"A1"}` 与地面真值一致;S1 快照(sha256 manifest);B2 新实例恢复 S1 后 task2 `{"prior_hello":3,"prior_world":3,"runx":1,"session_mark":"B1"}` — **resume 连续性成立,同 session_id**;释放后 provider ABSENT |
| **L2b AgentTask journal** | PASS | 真实 gateway 心跳(epoch token,role=elastic)HTTP 200→租约 Active;MCP agent_task_create→`claim:created, PENDING`(input_fingerprint 冻结 lease+revision);真实 AgentTaskRunner+AgentTaskOperations 原子发布;MCP agent_task_result→**SUCCEEDED + result_ref + result_sha256(42B)** |
| **L3 异常恢复** | PASS | task3 以黑洞代理确保在途→SIGKILL(PROCESS_KILLED,无新产物);销毁 C1(ABSENT);D1 fresh 恢复**最后一致快照 S2**→task4 `{"recovered_hello":3,"recovered_runx":1,"fox":1,"session_mark":"D1"}` — 恢复后上下文召回全对 |
| **L4 外部私有仓库经代理** | PASS | worker→squid CONNECT(TCP_TUNNEL/200 access.log)→github API 带 token:`branch=main private=true pushed_at=2026-11-10T06:44:30Z(5553B)` — 外部私有仓真实读取(非 mini-Cell 镜像) |
| **L5 Sweeper TTL** | PASS | 短 TTL 租约(30s 请求,实际 TTL 来自 Cell profile 3600s)过期+grace(120s)后 serve sweeper 回收:**租约 Released + provider ABSENT**;另有 A2 worker 被 AutoReleaseTime 无值守回收的旁证 |
| **E4 清理** | PASS | 秘密粉碎(Cell ds.env/gh.token/mcp token/ssh 私钥)+OSS 7 对象删除;秘密扫描仅命中运维自身私钥(已删);**全 region census:仅 Cell Stopped,worker 零残留**;正式 NFS tally 状态与 V03 历史产物保留未动 |

### 诚实缺口(不宣称完整 #637 PASS)

1. **ZCode CLI 未在 worker 上运行**:r6 镜像为 Alpine/musl,AppImage 需 glibc 加载器+FUSE(装 gcompat 后明确 "AppImages require FUSE";libfuse2 无包;`--appimage-extract` 报非 squashfs;手动解包后 AppRun 仍 musl 不可执行)。tally 执行以**真实 DeepSeek API 调用驱动**(curl 经 CONNECT 代理,模型 deepseek-flash,温度 0)替代 ZCode CLI — 模型调用/任务语义/快照恢复全部真实,但**非 ZCode 进程**。镜像缺陷已记录:worker 镜像需 glibc 兼容层或 musl 原生构建。
2. **心跳由 E3 驱动代发**:manifest 引导路径尚未向 guest 交付 agent token(user_data 不被 #825 镜像消费)→ guest 无 node-agent 心跳。心跳走的是真实 gateway 协议+签名 token+epoch 检查(HTTP 200 ack/epoch_ok),发送方为 Cell 侧驱动 — 集成缺口已记录。
3. **runner 无跨进程面**:store 单活锁使旁挂 runner 必须停 MCP 独占发布(停→发→启)。A03 runner 的进程拓扑(预期 in-process CP)未产品化 — 已记录。
4. legF 时间线:task1 执行(12:35:16)先于 journal create(12:35:34);发布因单活锁在 MCP 重启间隙完成 — events.ndjson 原序可查,无伪造。
5. 完整 #637 判定仍 **NOT qualified**:需 ZCode 真进程、guest 自主心跳、E2 双机同 session 的官方路径全过。

### E3 期间发现并已修复的产品缺陷(全部入 version/v0.6.3)

- CLI 配置层吞掉 `agentBoot` 块(白名单未透传→serving CP 无 publisher→worker boot budget 死等)— **PR #846 3dd70fe8**,含组合回归测试
- manifest 引导 worker 无 SSH 公钥安装通道 — **PR #846 1146cdbc**(manifest 携带 M05 冻结公钥,handler 安装)
- E3 侧部署补丁(未入 git,Cell /opt/runx637,证据目录有全文):handler 模板加 root 解锁(Alpine 无 PAM,shadow `root:!` 连公钥也拒)+ 诊断日志行

### 环境/运维发现(非产品)

- Cell NFS 内核导出态陈旧:同一 /etc/exports 下 v4 客户端写全部 EROFS(读正常,v3 写正常)——重启 Cell 后干净导出表恢复 v4 RW。根因疑为长时间运行后内核 export 缓存与双导出(/ ro 伪根 + /export/cell rw)不一致;重启即愈,已留 /etc/exports 单行化。
- busybox wget 经 HTTP 代理访问 https 目标走绝对 URI GET 而非 CONNECT → 必须 curl;worker 镜像建议预装 curl。
- worker 无值守寿命 = AutoReleaseTime(下限 40min);驱动必须按窗口设计。

### 预算

沿用 V01-V03 战役 USD 3 上限:本次 ≈¥10-13(Cell ~6.7h + 11 台短时 worker),累计 ≈¥13-16/¥21。未新开预算。无 main 合并、无发布、无生产部署。

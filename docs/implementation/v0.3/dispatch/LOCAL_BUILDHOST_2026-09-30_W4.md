# runx v0.3 / Wave 4 — LOCAL environment ONLY

These are **local real-environment tasks**, never ChatGPT Web independent reviews. Each uses its own authorized local session; coding requires a distinct isolated worktree. At start fetch live GitHub Issue comments and branch HEAD; if exact start SHA moved, stop/rebind before edits. Do not claim tests that were not run, reveal secrets, self-review, merge or trigger INT001/VAL001/C001. I001/#38 and CHORE52/#52 are already being processed elsewhere and are NOT re-dispatched here.

## LOCAL-01 — N002 #43 F3-only repair; no production implementation

执行 `kaicreator-mm/runx` Issue **#43** 最新 Controller comment **5911527795**。使用独立本地 Linux/Build Host worktree，先核对分支 `task/v0.3-N002-network-hardgate` 的当前远端 HEAD（预期 `e4f64b2a9e2104bce93916ac48db2d527c941459`，如已变化先报告并重新绑定）。严格按独立 #78 comment `5911256525` 的 **5 P1、5 P2** 对现有 F3 kernel-real 探测实现最小 test-first 修复：不可覆盖 metadata deny，精确实际规则/权限/策略 enforcer 当前性，安装时 stale heartbeat fail-closed，真实 <=3s monotonic watchdog 证据，counter/rule-install 失败切断，unsupported max_external_cost 在 installer 任意调用路径都必须预 READY 零资源拒绝；同时修正 F3 写集 root 文件越界、45 vs 52 检查计数、dirty-source 摘要和第二次运行证据、全 egress class live negatives、throttle/max_mbps 未证明的真实性分类。仅可变更授权 `packages/network/**`、`verify/v0.3-n002/**`，越界文件需回退或取得明确例外；禁止修改 node-agent/I001 image/CP Store。使用真实 Linux 内核、干净 committed exact HEAD 重新运行独立一次或两次可复验探测，保存脱敏的实际 host tuple、命令退出码、primary raw packet/ruleset、摘要和源代码 identity。回写 #43 新 HEAD/tree、每个 finding 的真实结论并请求全新 F3 独立复审。不得启动 N002 生产 F1 JIT、INT001/VAL001、merge 或将本地探测冒充真实云 E3。

## LOCAL-02 — #86 read-only real deployment operations attestation

执行 `kaicreator-mm/runx` Issue **#86**，使用单独授权的本地运维 READ-ONLY 会话。依据 #80 source triage comment `5911258462`，先确认 #80 尚无充分且最新的真实部署核验，避免重复。只在你合法管理的真实 runx Control Plane 环境检查不涉密的 adminToken 已启用与否、listener/proxy/ZeroTier 曝露类别、CP-wide Bearer 持有者角色类别、可直接调用 `/v1/woodpecker/leases` 的角色类别、保留 env 键覆盖是否有明确授权的 trusted-operator exception，以及安全可观察的 pool/elastic MAX_WORKFLOWS 行为。只记录脱敏 yes/no/UNKNOWN 和环境/时间证据，将结果回写 #86 与 #80；未授权、缺权限或无法观察必须报告 BLOCKED/UNKNOWN，不得猜测安全或漏洞。绝不输出密码/token、精确地址或敏感网络拓扑，不得对生产做任何更改、探测未授权接口、开新云资源、改代码或 merge。

## Coordination

LOCAL-01 and LOCAL-02 are independent of ongoing #38 and #52 and of Web #82–#85. #79 docs remains blocked until both S001 and CHORE53 merge; D001 #76/#77 fixes wait until D003 independently accepted and merged. Never merge partially validated work into `version/v0.3.0`.

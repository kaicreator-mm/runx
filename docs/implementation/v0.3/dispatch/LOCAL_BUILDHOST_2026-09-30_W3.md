# runx v0.3 — LOCAL Build Host / real-environment ONLY dispatch (wave 3, 2026-09-30)

This file contains **only local Codex/Claude Code and real Build Host tasks**, NOT ChatGPT Web independent reviews. Launch each in a **separate isolated worktree and Builder session**. First `git fetch --all --prune`, verify live GitHub Issue body/comments and remote PR exact HEAD, integration branch and effective write set. Never run two Writers on one checkout. Report sanitized raw test/evidence tuples, never secrets or fabricated host/cloud observations. Do not self-review, self-merge, rewrite frozen DAG/contracts, bypass REQUIRED gates or start INT001/VAL001/C001 early.

## LOCAL-01 / #36 D003 bounded SQLite implementation — READY NOW

**Paste in separate LOCAL coding/Build Host session:**

> 执行 `kaicreator-mm/runx` Issue **#36**，仅使用新分支 `task/v0.3-D003-post-D001-81769820` 和**七份全新** `docs/implementation/v0.3/execution-packs/D003/81769820/` 文件；固定基线 `81769820809df99f6915a22d53a20a6f217e1340`，JIT HEAD `837fa39059f6f8874a2498fc3e1b731b25d5bb71`。先核对 live HEAD/write set。用真实 Linux/Build Host 实现文件 SQLite `main.locking_mode=EXCLUSIVE`、实际独占事务和可逆真实写能力探测，必须在 readiness 前 fail closed；验证独立 OS 进程竞争、clean/crash handover、离线备份、只读/path/corrupt 错误分类及 D001/D002 回归。最低限度修正旧 D001 双 Store 同文件测试以符合新单活语义；不得削弱单 Store CAS，不得碰 #76/#77 P3，不得改 S001 当前占用的 `docs/OPERATIONS.md`。执行 focused/full exact-HEAD tests/typecheck，开一个 focused PR，回写 #36，之后停止等待新的独立审核；不得 merge。

This task owns `packages/control-plane/src/store/sqlite.ts` until independently reviewed and merged. Do not concurrently implement D001 #76/#77.

## LOCAL-02 / #33 S001 SAME PR #51 bounded P2 evidence repair — READY NOW

**Paste in separate LOCAL coding/Build Host session:**

> 执行 `kaicreator-mm/runx` Issue **#33**，依据最新修复交接 comment `5909487937`，在 SAME PR #51 分支 `task/v0.3-S001-admin-bootstrap`（上次审核 HEAD `4dcb21d91c046bd9f25155400bbe862dc38feaf5`）只修复 #69 的三个 P2：成功 CLI child 彻底 close/drain stdout+stderr 后做密钥负例、真正并发竞争 `ensureBootstrapAdmin()` 的独立进程/连接测试、干净 exact-HEAD 原始完整 focused/full/typecheck/repeated-stability 日志。保留 #69 已认可的生产认证和现行文档；核对最新 E002/D001 base 和与 CHORE53 的 `control-plane/test/woodpecker.test.ts` 重叠，不得在共享工作树操作。回写新 exact HEAD/tree/验证到 #33/PR #51 并请求 NEW 独立 R2；不得 merge。

S001 owns `docs/OPERATIONS.md`; docs follow-up #79 waits for its merge.

## LOCAL-03 / #38 I001 SAME PR #49 publisher trust + truthful cloud evidence — READY NOW, REAL HOST/CLOUD REQUIRED

**Paste in separate authorized LOCAL Ubuntu/Aliyun Build Host session:**

> 执行 `kaicreator-mm/runx` Issue **#38**，严格按 #74 独立审核 comment `5910733001` 和 #38 本轮 Controller handoff `5910910447`，在 SAME PR #49（旧审核 HEAD `6ed3e69f9583b0caa18b352af725e43a36234f62`，旧 qcow2 生产 HEAD `3419fce6e0b03d07c0f652107474c289a79b0b41`）修复两项 P1/两项 P2。必须用独立可信 Alpine publisher key/签名或等效可信主记录认证 base digest，不能用多个镜像站 sidecar 相互一致来代替；使用真实 CP/OSS/provider/guest 主记录重建唯一 NodeImage→OSS-object SHA256→导入 image→真实 instance/guest 的可审计时序，修复此前 seal/created_at/guest date 前后矛盾与重复 revision。若原 guest 已删除、证据无法核实，就在授权条件下重新执行真实云端 guest 验证并在记录齐全后重新 seal；仅因旧生产 HEAD 到新验证 driver HEAD 的文档变化不必重建 qcow2，但任何实际信任输入/镜像生产字节变化必须重建并重新绑定 digest。执行 clean exact-new-HEAD 验证，安全回写原 PR/#38，之后由 NEW 独立 R2 审核；绝不捏造时间/凭证/验证结果，不得 merge。

User must provide legitimate actual Build Host/provider privileges; unavailable permission or trusted publisher material is `BLOCKED`, not PASS.

## LOCAL-04 / #52 CHORE52 SAME PR #72 post-integration tests — READY NOW

**Paste in separate LOCAL worktree:**

> 执行 `kaicreator-mm/runx` Issue **#52**，按 #75 BLOCKED 结果及本轮 comment `5910900362`，在 SAME PR #72（旧 HEAD `ef6ae31be5442c8958a46be11a4182d2a47979e2`）与当时 live `version/v0.3.0` 对齐后，只保留原 13 文件 Vitest 配置写集；无 force、无 package.json/lockfile/产品测试改动。采集 HEAD/tree/环境和 11 个实际 package-cwd `pnpm test`、root `pnpm test`、root named CLI/CP、full `pnpm typecheck` 的独立原始命令退出码/日志，对齐 root 与 package 测试发现数量并确认 E002 的旧 `it.fails` 已转为普通回归。提交 SAME PR 新 exact HEAD 和原始日志到 #52/#72，等待全新独立 R1；不得自行 merge。

## LOCAL-05 / #53 CHORE53 SAME PR #71 post-integration tests — READY NOW

**Paste in separate LOCAL worktree:**

> 执行 `kaicreator-mm/runx` Issue **#53**，按 #73 BLOCKED 结果及本轮 comment `5910887167`，在 SAME PR #71（旧 HEAD `d4d67cbcf73c55bce411ec72c6f7dfa6965e7dd3`）与最新 live `version/v0.3.0` 对齐，不扩大原 `control-plane/src/woodpecker.ts` 与 `control-plane/test/woodpecker.test.ts` 写集。特别与 S001/#51 的同名 woodpecker 测试文件做 effective-diff 冲突核查；如冲突未释放就报告 BLOCKED，不越权覆盖。重新生成两条普通输出的 TOKEN-negative，执行干净 CP focused tests/typecheck 和全量 root tests/typecheck，保留新 HEAD/tree、原始退出码、E002 正式 R002 test（不再引用过时 quarantine）。新证据回写 #53/#71 并交 NEW 独立 R1；不得自行 merge、假称 `bp.env` 的所有输入已封禁或抢改 #79 文档。

## Local coordination

All five may start in parallel in **different worktrees**. Shared-file writes are not independent: #33 vs #53 potentially `packages/control-plane/test/woodpecker.test.ts`, and D003 vs deferred #76/#77 `store/sqlite.ts`. Re-fetch source currentness before each final PR/review; Controller merges successful PRs **serially** using expected-head SHA and can require refreshed affected test evidence after any overlapping merge. #38 requires real external evidence; lack of credentials/trust source must be reported as BLOCKED. N002 F3 probe is already executed: **do not rerun a duplicate local F3 task or begin its production implementation before Web #78 audit and Controller architecture/JIT authorization**.

# v0.6.1 验证与性能计划

状态：DRAFT；本文件定义拟采用的验收，不是已执行结果。权威与 exact base 见 [README](README.md)。

## 1. 验证分层与身份

| 层 | Owner | 内容 |
|---|---|---|
| L0 | 各 CQ Builder | 触碰面 typecheck、局部单测、直接邻接反例 |
| L1 | 各 required Reviewer | exact HEAD 的协议、授权、事务/效果顺序与 diff |
| L2 | CQ11 | exact integrated SHA 的完整非特权回归与跨组件闭环 |
| L3 | CQ11/对应环境 owner | 隔离真实 Linux、适用真实网络/交付 tuple |
| Release | 版本控制者 | 上游及本版本适用 required gates、独立审查与最终发布判定 |

推荐基础 tuple：`<exact SHA> × Linux nonroot × Node24.21.0/pnpm10.15.1 × declared test profile`。Windows 可做开发回归，但不能替代 netns/nft/文件权限/真实 Linux 交付。Node 的子进程通过 PATH 选择版本，日志首行记录 `node -v`；不用另一个 node 启动 pnpm 就声称其子进程也换了版本。

每次记录 commit/tree、工作区干净状态、OS/uid/kernel、Node/pnpm、profile/env、命令、退出码、时间与已知跳过项。日志不包含 token、私钥、signed URL query、原始敏感请求体。失败输出保留完整的脱敏版本，不只保留最后160字符。

纯文档任务使用工作区 docs-only gate；代码叶子任务跑触碰面。正式 task-done/push 前执行适用 `tools/task-check.sh`。不要把 git commit 链在长测试命令后。

## 2. 行为兼容矩阵

| 路径 | 必须保持/验证的反例 |
|---|---|
| 签名 codec | 固定 payload+subject 向量、无 subject、user/machine、Unicode/换行；旧与新签名字节相同；任一受签名字段被改都拒绝 |
| CP tenant | 缺/foreign deployment tenant 在 Store/provider/secret 前拒绝；HMAC 有效也不能扩大 tenant |
| OCI resolver | 0/1/2+；foreign collision；不同 platform collision；prebuilt；pending/unavailable；不能静默 fallback |
| OCI reconciliation | undelivered retry 必须满足既有策略；delivered/ambiguous 不自动重放；取消、global pending age、Released elastic 收敛保持 |
| Store | 单活第二写者拒绝；schema current/newer拒绝；CAS loser零 mutation；失败 rollback；旧导出/错误类身份 |
| Environment | Save/Release/Resume fence、current checkpoint、effect token、owner generation 及相邻旧测试均不受机械提取影响 |
| Admin routes | 匿名/错误角色/foreign tenant、session与token、CSRF mutation保持、redirect、HTML escaping、重复注册 |
| 观察投影 | partial/unknown/denied；null 不冒充0；secret键和值都脱敏；tenant join必须equal non-null |
| 磁盘检查 | 超限/权限/缺路径/消失/链接/巨大报告；范围不得跨root；未知或部分结果有明确信息 |
| probe | 真实 Response 才listener reachable；快速拒绝、超时、缺配置不能显示健康；不能升级资格 |
| HTTP deadline | body卡住也截止；timer/body释放；mutation网络调用只有一次；timeout不是远端未执行证明 |

局部命令使用当前已安装 workspace runner，例如：

```bash
pnpm --filter @ecf/contracts typecheck
pnpm --filter @ecf/control-plane typecheck
pnpm --filter @ecf/admin typecheck
node node_modules/vitest/vitest.mjs run packages/control-plane/test/v06-oci-assignment-owner.test.ts packages/control-plane/test/v06-oci-blocked-gateway.test.ts packages/control-plane/test/v06-oci-pending-reaper.test.ts
node node_modules/vitest/vitest.mjs run packages/admin/test/console-observations.test.ts packages/admin/test/admin.test.ts
```

这些是范围示例，不是固定全部任务命令。CQ00 先核对实际 runner/profile，env-gated tests 不得因运行文件本身就被写成已执行。`RUNX_ENV002_FILE_SQLITE=1` 等变量需记录其实际启用 profile。

整合时：`pnpm typecheck`、`pnpm test`，再按已有门禁启用 file-backed Environment SQLite 回归。Linux root/Windows READONLY 类失败独立诊断，不 silently skip；也不将 root 真能写文件误判成产品权限绕过。

## 3. 性能基准：共同规则

使用同机、同 runtime、同 profile、同数据规模的 baseline 与 final；推荐三轮交错运行，每轮5次 warmup、30次测量。baseline/final 各自输出原始 samples，统计 median/p95、heapUsed/RSS、query/parse/I/O 次数；数据装载不计查询计时，但记录装载成本。p95 是实测值，不能用平均值替代。

真产品路径与替身计数分开：确定性 fake 可断言次数与并发；时间/内存结论必须来自真实 SQLite/fs/socket。性能报告不承诺固定倍数；尚无基线的数字只作为待验证目标。

以下相对目标作为 CQ00/CQ11 拟采用的接受标准。若共享机器噪声使时间比较不可信，记录原因、隔离重测；不能改阈值或只选择最快一轮。确定性的有界读取/并发/不阻塞断言仍需满足。

### P1 OCI revision 查询与周期准入

数据集：R=100/1,000/10,000 revisions；A=1/100 Acquiring jobs；大部分 repo/digest 无关，分别0、1、2、3条匹配候选；含 foreign tenant、同digest不同platform、prebuilt、未资格化与存储异常。

- 用真实 `SqliteStore` 加载合法记录，对照基线 resolver 与最终 resolver；不得直接插入不满足产品 schema 的 toy 数据冒充真实路径。
- 比较所有决策深度相等；明确语义差异为0。
- 最终候选 JSON 解码<=2/调用，匹配数据重复到3条仍拒绝；代码路径不调用 listRevisions。
- `EXPLAIN QUERY PLAN` 证明候选索引被使用，不依赖SQLite精确整段文案；记录索引定义与统计信息。
- 10k无关记录场景，目标 final median 查询时间<=baseline的50%；记录p95，不以高性能硬件为由跳过操作次数验证。
- R从1k到10k时，最终热路径读取/解析行数保持有界；测量索引建立时间、写入开销和DB尺寸。正常 revision 写入median目标不劣化超过10%；超出时分析是否样本噪声或索引代价。
- integration 层再跑实际 OCI reaper；不要把A个任务并发化来制造吞吐提升。

### P2 管理后台磁盘检查响应性

数据集：空目录、1k与10k entry、超过10k entry、深度33、符号链接、EACCES、途中删除、100份报告、>1MiB报告。目录按实际 fs backend 布局生成，不含真实用户文件。

- 扫描异步进行时持续请求同一 Admin 的轻量已认证 `/api/v1/me`，记录其p95与事件循环延迟；健康请求必须与扫描在同一进程。
- deterministic I/O fake 断言最大并发<=8、entry/depth/deadline都停止新调度、读取报告bytes<=limit+必要边界检测字节。
- 本地正常磁盘上轻量请求p95目标<=无扫描基线的2倍+25ms；超过则记录trace/事件循环与文件I/O证据，不使用sleep伪装为公平调度。
- /storage达到限额返回partial而非假总量；权限/文件消失按原因表达。超时不是OS I/O可强制终止的保证。
- baseline报告响应耗时/阻塞；final同时报告完整率，避免仅靠少扫数据声称同工作量性能提升。

### P3 请求生命周期与资源回收

本地真实HTTP socket分别：快速200、快速400、立即断连、迟迟不发headers、已发headers但body不结束。另用可注入fetch覆盖DNS/TLS错误与fake clock边界。

- probe deadline=2.5s；Admin CP deadline测试可用100ms合法配置加速，实际默认30s另做一次smoke。
- 超时后没有继续读取的无限body/持续timer；信号被传给fetch；失败晚到不产生unhandled rejection。
- mutation接收端实际计数一次；超时后服务端可能已产生效果，UI不得声称未执行或自动补发。
- HTTP 400 的listener reachable与origin健康/资格在展示上区分。

### P4 结构改善

重新生成与CQ00同算法的报告，列出实际移动职责、模块依赖、剩余热点和未处理原因。以下是评审期望，不是按数字刷绿的硬门禁：

- sqlite.ts 中 records/interface/errors/基础codec 不再双定义；事务owner仍唯一。
- createAdminServer 不再内嵌已指定只读域的HTML和检查实现；auth/mutation仍可直接审查。
- console-observations成为显式兼容facade，安全基础与域投影依赖单向。
- 无新增runtime cycle、未声明package依赖、错误类重复定义或被隐藏的同步扫描。

## 4. Linux 源码交付与回滚演练

沿用 `docs/implementation/v0.6/SOURCE-DEPLOY-RUNBOOK-v0.6.md` 的 source-only posture；该文档本身仍需控制者接受，不把草案当已资格化安装器。不新增二进制/自动更新承诺。

在获准的隔离非生产Linux环境验证同一个最终SHA：

1. 允许列表源码归档两次，digest一致；检查无credentials、证据日志、node_modules或Execution Pack泄漏。
2. 新空prefix，校验archive/lock hash，冻结安装、typecheck、CLI help、CP/Admin最小启动/认证/健康读回；默认不启用真实provider/NFS/Native/public exposure。
3. 可写SQLite/artifacts/credentials均在版本目录外。用旧源创建可恢复测试数据，停机后备份，再切新源启动，验证数据与任务/Lease事实。
4. CQ04非唯一索引不提高schema head；新源启动后用旧源reopen同DB验证兼容。一般schema不兼容必须拒绝直接降级，走一致离线备份，不删除/降级SQL。
5. 模拟新源健康失败，服务停止后恢复旧指针/兼容旧数据，确认无双活/重复实例/凭证混入。源码指针回滚不代表外部资源效果回滚。
6. 清理仅演练专用目录/进程/资源，记录census与清理范围；不触碰共享main、用户数据、常驻Docker服务。保留脱敏证据。

磁盘异步、timeout或索引若触及production capability路径，重新建立该路径受影响tuple。本文不凭默认禁用配置豁免冻结需求原本要求的Release gate。

## 5. 最终报告模板

```text
baseline SHA/tree:
candidate/tested SHA/tree:
runtime/OS/uid/kernel/profile:
changes and compatibility exceptions:
commands + real exits:
local / integration / performance / real-host gate matrix:
baseline vs final raw samples and summary:
schema/index and rollback compatibility:
reviewed SHA and independent reviewer identity (where required):
capability tuple / qualification / disabled reasons:
known failures, skips, NOT_RUN and inherited blockers:
QUALITY_CLOSURE:
CAPABILITY_QUALIFICATION:
RELEASE_VERDICT (controller-owned):
cleanup census:
```

报告里的Gate值使用PASS/FAIL/BLOCKED/NOT_RUN/NOT_APPLICABLE。所有PASS绑定tuple；任何版本tag和发布行为均属于后续控制者动作。


## CQ07 权限、安全与错误披露增补（规划 R1）

Issue #556 已批准与旧行为不同的唯一存储广域诊断可见性：在没有可信 tenant 隔离证明时，deployment-wide storage aggregate 只允许经过认证的 deployment admin 查看；viewer 和 operator 从 API/HTML/关联 JSON 中均不得接收该广域数值或路径。报告列表/内容沿用现有角色权限，不得因 storage 检查权限变化而一起扩大或收窄。必要的正反矩阵：管理员获准；viewer/operator 被拒且无字段泄漏；未登录被拒；报告既有同角色规则仍成立；tenant-scoped view 不被错误合并为广域统计。

异步扫描的测试应包含 trusted configured root、符号链接/路径跳出、同时替换、EACCES、文件消失、超时、巨大目录与大报告；结果必须能区分 complete / partial / unavailable / unknown，不能把异常变成健康的 0。若无法证明不可信进程同时替换路径时的边界安全，禁用该诊断是符合安全约束的负例结果，但不能宣称扫描通过。CQ07A 管全盘只读统计与新的鉴权边界；CQ07B 管报告 I/O 与既有权限，两个叶子分别验证。相同权限边界还需 CQ11 集成复核，Review Policy required。

CQ09 额外固定 mutation transport 结果未知的测试断言：在慢 response headers、慢 response body 或 response/read deadline race 后，只能报告 timeout/outcome-unknown（不能断言 CP 未执行），并验证调用方无自动二次 mutation 提交。配置或认证机制的变化不在本版本授权范围。

**阶段事实：** 本文是尚未执行的测试方案；未在本规划 PR 上执行 Linux nonroot、产品回归、负载基准或真实交付演练。v0.6 旧证据不能迁移为 v0.6.1 PASS。

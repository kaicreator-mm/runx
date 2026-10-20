# v0.6.1 — 工程质量与运行收敛

状态：**DRAFT / v0.6.1 Planning R1 / Independent Review pending**。日期：2026-10-20。此版本规划仍未通过审核，没有 Product/L2 Freeze、Builder READY 或 Release PASS。

本目录定义一次以行为兼容为前提的维护版本，供架构负责人拆分、审查，由低成本模型分任务实现。它不是已有 Product/L2 Freeze、Builder dispatch、Release PASS 或发版授权。未创建 GitHub Issue，不虚构 issue id、执行状态或依赖完成情况。

## 1. 版本身份与范围

| 项目 | 约定 |
|---|---|
| 提议版本 | **v0.6.1**，工程质量与运行收敛（Engineering Hardening） |
| 审计源码 | `main@ab0ba86941f3ecd98a129a4e78fe1f193733cc54` |
| 源码确认 | 本次 `task-new.sh` 刷新镜像后，`origin/main` 与该 SHA 相同 |
| 规范 | 审计时是 ADS 4.0.0 / 88aa35a6；本规划 PR **拟**升级至 ADS 4.14.0 / 584512e8566408bed479192753c12a036309d277，A1_MANUAL_PROTOCOL，合并/源验证前不视为 main 已激活 |
| 当前规划分支 | `codex/v0.6.1-quality-plan`，仅文档 |
| 提议集成方式 | Version Branch Mode；控制者在正式执行时建立 `version/v0.6.1`，叶子 Task PR 合入该分支 |
| 支持边界 | 保持所选基线的单活控制面、单 effective tenant、可信 Worker、at-least-once 及条件能力准入 |
| 包版本 | 根及包内 `0.1.0` 不在本次规划提交中机械修改；仓库版本与发布包版本映射由交付清单明确 |

2026-10-20 GitHub 重新核对：main 与审计基线 ab0ba869 相同，v0.6.1 规划分支只包含文档草案（在本次 R1 追加采纳与 Task Packs）；未发现其他 v0.6.1 Issue。同日有未合并的 v0.6 PR #545/#547/#548/#549/#550/#551/#553，特别是 #549 OCI 查询实现与 CQ04 的 record_json/LIMIT2 约束存在实质差异。正式执行前重新读取它们的当前状态并完成架构处分；本次不自动合并。

v0.6 的发布资格不能由本版本“顺带补签”。本次质量收敛可以形成独立结果；若上游发布 blocker 仍适用，v0.6.1 也不得宣称完整产品 Release PASS。仓库保留的 `verify/v0.6-release-qualification/` 是历史证据入口，必须核对其绑定 SHA 和后续事实。

## 2. 要解决的问题

1. 新人和模型容易把过时 README、CONVENTIONS、历史治理条目当作当前规则。
2. Admin 与 CP 各自实现同一签名编码，存在协议漂移风险。
3. Store 的类型、codec、启动保护和跨域事务混在一个 6,111 行文件中；Admin 的路由、视图、探针和配置混在一个 2,937 行文件中。
4. OCI assignment 解析在每次调用时读取全部 RuntimeRevision；周期清理可能把成本放大为 `Acquiring Jobs × Revisions`。
5. Admin 请求路径存在同步磁盘遍历、同步报告读取和无应用层总截止时间的 CP 请求。
6. `/network` 把被吞掉的 fetch 失败按耗时判为健康；它也硬编码了部署地址。
7. 缺乏针对本次改动的性能基线、行为兼容清单和当前提交的交付回归证据。

详见 [源码审计](AUDIT.md)，每项区分源码事实、影响推断和待测量部分。

## 3. 本版本交付物

- 一个可追溯的当前文档索引，保留历史冻结证据，不重写历史 Freeze 内容。
- 一份由 contracts 持有的签名规范编码实现；Admin 签名与 CP 验证继续各自拥有安全职责。
- Store 类型/错误/codec 的内部模块边界，以及行为兼容的有界 OCI 候选查询。
- 按职责注册的 Admin 只读路由，以及独立的观察投影/脱敏模块。
- 有上限的异步存储/报告检查，明确配置来源和不完整结果。
- 正确、可配置的网络监听探针，以及有截止时间、无自动重试的 Admin CP 传输。
- 当前集成 SHA 的回归、性能比较和隔离 Linux 源码交付演练记录。

原草案以 **CQ00–CQ11 共 12 个父 concern** 表示版本范围；R1 把过大的 CQ03/CQ05/CQ06/CQ07 拆为 **17 个叶子 Task Packs、23 条依赖**，仍在原范围内。CQ00 是基线工具与本地测量分工，CQ11 是集成/交付验证。参见 [Planning Gate](PLANNING-GATE.md)、[Task DAG](TASK-DAG.md)、[Task Packs](TASK-PACKS.md)。所有叶子状态为 planned，不存在可执行 dispatch。

## 4. 不纳入本版本

- 不增加 Native/NFS/Ingress 新资格，不新增云厂商或公开 Service 功能。
- 不重做调度、重试、租约、epoch、Checkpoint/Release/Resume 状态机。
- 不把 SQLite 替换为 ORM、PostgreSQL、异步驱动或多控制面架构。
- 不引入 Redis、消息队列、通用 DI 框架、全仓 `utils` 包或统一云 SDK 框架。
- 不合并所有 HTTP 客户端、网络策略或脱敏规则；不自动重试 mutation。
- 不改成流式 Checkpoint/TAR/Build context 协议，不削弱完整性验证以减少读取。
- 不做全仓格式化、全仓强制 lint 修复、依赖升级、锁文件更新或无关重命名。
- 不把历史证据套用到新 SHA，不通过修改测试断言掩盖环境差异。

低收益/高风险候选列入 AUDIT 的后续清单，本版本执行者不得自行加入。

## 5. 目标内部结构

```text
contracts/application-assertion-codec.ts   规范字节编码，零权限/时钟/nonce/I/O
            ↑                    ↑
Admin signer                CP verifier（nonce/currentness/tenant 仍归 CP）

control-plane/store/
  records.ts / errors.ts / row-codecs.ts / store-contract.ts
  sqlite.ts                 一个连接、一个事务所有者、兼容 facade
  runtime-revision-queries.ts 可选纯 SQL 构造，不能新建连接/生命周期

admin/
  server.ts                 启动、hooks、auth、mutations、装配
  server-types.ts            原有导出类型的定义与兼容 re-export
  routes/read-*.ts           注册只读路由，显式传入最小依赖
  observations/*.ts          纯投影、脱敏、freshness，不持有运行权威
  inspection/*.ts            有界异步本地 I/O
  transport/deadline.ts      Admin 包内的总截止时间机制
```

这是本包内聚与既有 contracts 公共协议的收敛，不增加新的 runtime package。公共抽取的标准是“同一职责/同一协议语义有两个以上调用点”，不是函数长得相似。

## 6. 成功标准

| 维度 | 完成条件 |
|---|---|
| 兼容性 | 旧导出路径/错误类身份/路由/JSON 形状保持；新增截止时间、不完整观测及CQ07部署级磁盘诊断权限收窄作为明确例外测试和说明 |
| 安全 | 签名字节与固定向量一致；foreign tenant 在查询前拒绝；相同摘要的跨租户歧义仍被拒绝 |
| 数据 | 一个 DB 连接；原事务边界与 CAS 条件不变；迁移仅追加性能索引且说明回滚兼容性 |
| 结构 | 指定职责离开大文件；禁止只把代码搬进另一个 catch-all；没有新增运行时循环依赖 |
| 性能 | OCI 无全量 revision 解码、候选读取最多 2 条；磁盘检查有 entry/deadline/并发上限；真实性能对照见 VALIDATION |
| 观察真实性 | 配置、健康、资格分别表达；失败/缺配置/权限不足不得显示健康或伪造零占用 |
| 可交付性 | 同 SHA Linux 非 root 回归及隔离安装/升级兼容性/回滚演练；未执行项明确 NOT_RUN |

代码行数与复杂度用于定位和评审，不作为“删到某个数字即通过”的产品门禁。性能目标尚未实测，不能写成已获得的收益。

## 7. 执行与责任

原 12 项分析与工作种子在 [TASKS.md](TASKS.md)；R1 拟采用的叶子契约、依赖、write set、反例与审核政策在 [TASK-PACKS.md](TASK-PACKS.md) 和 [TASK-DAG.md](TASK-DAG.md)，审核与标准采纳入口在 [PLANNING-GATE.md](PLANNING-GATE.md)，验证方案在 [VALIDATION.md](VALIDATION.md)。

架构负责人负责确认版本范围、冻结语义、处理 F3 问题；低成本模型负责已限定的实现、局部测试与报告；敏感任务由独立上下文审查。该分工不要求调用多个模型并行，默认逐项完成，避免低成本模型同时修改共享大文件。

正式执行时，控制者先核对当前 GitHub、上游发布状态与候选基线，再将本草案物化为 Task Issues/Issue Dependencies。Execution Pack 绑定当时 exact integration base；本文件中的审计 SHA 不能直接复制成所有任务的永久执行基线。存在 material drift 时更新计划与受影响任务，而不是让执行模型自行猜测。

方案完成不等于实施完成。本目录的任务状态全部是 **NOT_RUN**。

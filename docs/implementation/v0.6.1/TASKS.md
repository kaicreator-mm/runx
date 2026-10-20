# v0.6.1 实施任务包

状态：DRAFT / 原始 CQ00–CQ11 父 concern 种子，所有任务 NOT_RUN，尚未发布 dispatch。本文件保留原方案供审计；2026-10-20 R1 执行规划应读取 [PLANNING-GATE](PLANNING-GATE.md)、[TASK-DAG](TASK-DAG.md) 与 [17 个叶子 Task Packs](TASK-PACKS.md)。叶子契约优先解释 CQ03/CQ05/CQ06/CQ07 的拆分，不得把本表 12 行重复物化为实施 Issues。审计与边界仍以 [README](README.md)、[AUDIT](AUDIT.md) 为准。

## 1. 共同行为与模型分工

低成本模型收到一个任务后只执行该任务。执行前读 AGENTS、固定规范、当前 Task Issue/Execution Pack、依赖状态、actual source；完成局部任务即报告，不自行处理后续任务或自行合并。

- 默认 F1_BOUNDED_IMPLEMENTATION；机械搬移步骤为 F0。不得改变协议、授权、状态机、数据格式或发布资格。
- 一次只改一个 concern；机械搬移与行为改变分 commit，便于逐项审查和回退。大搬移允许多文件/较大纯移动 diff，不要求为了行数将相关逻辑切碎。
- write set 为下文给定路径与该任务新增测试。测试目录已有断言不可删弱；不因方便更改锁文件、依赖、全仓配置或冻结文档。
- 兼容 facade 必须显式 re-export；不靠双定义、`any`、`as unknown as`、原型补丁、反射调用 private 来维持兼容。
- 任务测试命令只覆盖触碰面及直接邻接；完整集成/真实环境门禁由 CQ11 持有。测试文件名在 dispatch 前重新核对。
- 性能任务先对照 baseline；“调用次数减少”与“实测延迟改善”分开报告。
- 新语义不清、基线 material drift、缺接口需要跨 write set、新增权限/重试/事务边界时停止相关修改并交给架构负责人；可以继续独立、已授权的测试/报告。

执行报告固定包含：base/current/tested SHA、write set、实际命令及真实退出码、行为变化、测试/基准结果、Review Policy、未验证项。Reviewer 独立于 Builder 上下文；Builder 不自行声明 independent PASS。

## 2. 任务总表

| ID | 任务 | 前置 | 风险 / Review | 模型工作量 |
|---|---|---|---|---|
| CQ00 | 建立当前基线、行为清单、性能探针 | 范围确认/基线重核 | 中 / recommended | M |
| CQ01 | 文档入口与当前支持矩阵 | CQ00 | 低 / not-required | S |
| CQ02 | 签名协议 codec 单一实现 | CQ00 | 高 / required | M |
| CQ03 | Store 定义与 codec 分层 | CQ00 | 中高 / required | M，分两步 |
| CQ04 | OCI 候选查询与索引 | CQ03 | 高 / required | M |
| CQ05 | Admin 最小上下文与只读路由分组 | CQ00 | 中高 / required | M，分三步 |
| CQ06 | Admin 观察投影分层 | CQ05 | 高 / required | M，分两步 |
| CQ07 | 有界异步磁盘/报告检查 | CQ05、CQ06 | 中高 / required | M |
| CQ08 | 网络监听探针与配置事实 | CQ05、CQ06 | 中 / recommended | S |
| CQ09 | Admin CP 请求总截止时间 | CQ02、CQ05 | 中高 / required | M |
| CQ10 | 固化轻量结构检查与基准入口 | CQ02–CQ09、CQ01 | 中 / recommended | S–M |
| CQ11 | 集成回归、性能对照与交付演练 | CQ10 | 高 / required | M，真实环境条件决定 |

S：单一局部关注点。M：需要多个邻接文件和行为反例。工作量不是工时承诺，不代表模型可自行扩大范围。

```text
CQ00 ─┬─ CQ01 ─────────────────────────────────────┐
      ├─ CQ02 ──────────────────────┐             │
      ├─ CQ03 → CQ04 ───────────────┼─────────────┤
      └─ CQ05 ─┬─ CQ06 ─┬─ CQ07 ──┼─────────────┤
               │        └─ CQ08 ──┼─────────────┤
               └─ CQ09 ← CQ02 ────┘             │
                                                ↓
                                              CQ10 → CQ11
```

默认执行顺序：CQ00 → CQ02 → CQ03 → CQ04 → CQ05 → CQ06 → CQ08 → CQ07 → CQ09 → CQ01 → CQ10 → CQ11。CQ01 可提前起草，最后更新当前事实。即使依赖图允许并行，同写 `server.ts` 的任务也必须错峰合并；此处不授权自动派生多个 agent。

## CQ00 — 基线与可重复探针

**输入**：重新核对后的 integration base，现有测试/脚本/CI 配置。**输出**：`verify/v0.6.1-baseline/<run-id>/README.md`、结构化结果、可重复探针入口。

允许写：上述 evidence 目录；`scripts/quality/` 下本任务的只读源码分析和 benchmark 工具；如增加工程入口，仅根 package.json 的 scripts。无新增依赖，不改产品源码/锁文件。

步骤：

1. 记录 exact commit/tree、OS、uid、Node、pnpm；核对 Node>=24 与所选环境，默认测试 tuple 为 Linux nonroot / Node24.21.0 / pnpm10.15.1。
2. 运行一次当前基线 typecheck 和完整非特权回归，记录 env-gated skipped 的具体原因。Windows/root 的已知 READONLY 断言若出现，独立复现并分类，不能用历史记录代替当前事实。
3. 从现有测试列出签名、tenant-before-read、OCI ambiguity、assignment delivered、pending timeout、cancel、HTTP errors、Admin route/auth 的行为清单。
4. 创建只读 AST 报告入口，记录文件行数、函数跨度与 branchSites 定义、运行时 import 图；不设置全仓新复杂度红线。
5. 创建 OCI 查询与磁盘/HTTP 响应性的 baseline benchmark，按 VALIDATION 的数据集和输出字段执行。数据只放工作区 `_tmp/<任务名>/`，保留脚本/汇总/校验信息。

验收：可在另一个 clean checkout 重跑；报告明确通过/失败/未跑；基线失败有最小复现及版本影响分类；不改业务代码“修绿”。CQ02/03/05 的机械工作可在已披露、与其无关的环境 blocker 下继续；正式 closure 仍需解决适用 blocker。

Review：recommended，关注基准是否真的调用产品/SQLite，不能只测数组 filter toy benchmark。

## CQ01 — 文档入口与支持范围

允许写：`README.md`、`AGENTS.md`、`.dev-standard/PROJECT_OVERRIDES.md`、`docs/README.md`、`docs/CONVENTIONS.md`、`docs/ARCHITECTURE.md` 的当前入口说明、`docs/OPERATIONS.md`、本版本文档。禁止改旧 frozen PRD/L2/DAG/Task Pack/Validation 原始内容。

步骤：

1. 在 docs/README 建立“当前使用/当前架构/当前执行/历史证据”索引，标注每个入口状态，不复制完整状态报告。
2. 将 README 状态说明改为有 SHA/事实来源的当前能力概览；历史版本链接保留为历史。不得把有源码等同于已资格化。
3. 校正 CONVENTIONS 的 Node/安装/跨包规则：Node 声明以 package/运行环境为准；锁文件安装；CLI 组合根；CP→network、Agent→network/storage 是已有明确边界，不误禁。
4. AGENTS/overrides 当前任务路由指向本版被批准的真实入口；旧版本条目标识历史，不能根据草案提前写“已冻结/已完成”。
5. 支持矩阵至少列配置、运行健康、资格证据与支持范围四列；Native/NFS/Ingress 不能因健康探针而升级资格。新 deadline/检查上限及源码交付限制同步操作文档。

验收：入口无互相冲突的 current 标签；路径/命令能定位；docs-only diff；无秘密/绝对个人路径进入用户指南；GitHub 实时状态无法核对时写 NOT VERIFIED。

验证：文档链接、命令与源配置人工/脚本核对；按工作区规则在干净已提交工位执行 docs-only task-check，不为文字修改跑完整产品测试。Review not-required。

## CQ02 — 共享 assertion codec，保留验证权威

允许写：`contracts/src/application-assertion-codec.ts`、contracts index；`admin/src/application-api.ts` 与 CP `application-gateway.ts` 中**仅 codec/import/re-export 区**；三个包直接相关测试及固定向量 fixture。不得改 nonce、signature verifier admission、auth、tenant、时钟或路由。

接口种子（采用既有名字与参数兼容性）：

```ts
export function applicationAssertionSigningInput(payload: ExistingPayloadShape): string;
export function applicationSubjectBindingInput(subject: ApplicationPrincipalSubject | null | undefined): string;
export function applicationAssertionProof(secret: string, payload: ExistingPayloadShape, subject?: ApplicationPrincipalSubject | null): string;
export const APPLICATION_SUBJECT_BINDING_DOMAIN = "application-assertion-subject-v1";
```

`ExistingPayloadShape` 在实现中定义为与旧签名参数完全一致的类型，不把 wire schema 扩大。contracts 已使用 node:crypto，可继续同样算法；不加第三方 crypto。

实施顺序：先在基线固化序列化字符串/固定 hex proof → 移动 helper 一份 → 原路径兼容导出 → Admin 与 CP 均切到同一实现。CP 的 timingSafeEqual、nonce admission、expires/issued/currentness/tenant 验证完全留在 CP。

验收反例：null/undefined subject 等价；user/machine 的可选显示字段 null 规则不变；subject 增删改、role/tenant/path/body/nonce 改动均验证拒绝；含 Unicode、换行、引号、字段顺序的固定向量逐字节一致；未知 payload 属性仍不进入旧签名输入。

测试：contracts 新 codec vectors；`admin/test/application-api.test.ts`（dispatch 前确认名称）；CP application-gateway/tenant 与 subject binding 相邻测试。必须保留独立固定向量，不能只有共享 helper 自我闭环。

Review required：密码学协议字节和跨服务契约。F1；任何 wire-format 差异都退回架构负责人。

## CQ03 — Store 定义与行表示分离

允许写：`control-plane/src/store/{sqlite,records,store-contract,errors,row-codecs}.ts`，CP index 的兼容导出，相关 Store 测试；新增模块可细分同类文件。禁止 schema/migrations/SQL 字符串/事务体/服务层。

两步分别提交：

1. 抽 record/filter/input/output 类型和 Store interface；错误类移到 errors，只定义一次。原 sqlite 路径与 CP index 显式 re-export；类型依赖用 `import type`。
2. 抽基础 `Row/Bind` 表示、`str/num/bool/json` 与 row-to-record codecs。涉及业务状态规则或 effect 事实的 helper 保留原处。不要为了抽取把领域判断变成跨层 callback。

架构约束：SqliteStore 仍只有一个 DatabaseSync，构造时 single-active/schema 检查与 close 完全保持；`immediate/environmentImmediate` 和所有完整事务仍在 SqliteStore。新模块不得 import sqlite facade，避免运行时回环。

验收：旧导出编译且类身份一致；SQL/WHERE、BEGIN/COMMIT/ROLLBACK、CAS、错误码/消息不变；record decoding 的默认值、null 和异常行为一致。只移动并标注实际移动的定义，不顺手“更严格地校验”历史存量数据。

测试：`store.test.ts`、`store-single-active.test.ts`、`store-enforcement.test.ts`、`store-breakglass.test.ts`、`environment-store.test.ts`（按原 env profile 启用）、runtime-revisions、Checkpoint/Release/Resume 直接相邻测试；无外部效果。

Review required：保证机械 diff 与事务权威无变化；纯类型/codec 提取是 F0，无法保持旧边界时升级给架构负责人。

## CQ04 — OCI 精确候选查询

依赖 CQ03 合入并重新绑定 base。允许写：Store interface、sqlite、可选 `runtime-revision-queries.ts`、schema 的**单个性能索引**、`v06-oci-assignment-owner.ts`、相邻 OCI/Store 测试与 benchmark。`agent-gateway` 的调用适配只在签名必需时允许，不得改 reaper 决策。

内部接口种子：

```ts
findDockerfileRevisionCandidates(ref: { image: string; digest: string }): RuntimeRevisionRecord[];
// 内部 owner-only 读取；长度 0..2，2 代表至少两个。
```

SQL 种子（使用实际解码权威 `record_json`，不依赖可能滞后的冗余列）：

```sql
SELECT record_json FROM runtime_revisions
WHERE json_extract(record_json, '$.source_kind') = 'dockerfile'
  AND json_extract(record_json, '$.repository') = ?
  AND json_extract(record_json, '$.manifest_digest') = ?
LIMIT 2;
CREATE INDEX IF NOT EXISTS idx_runtime_revision_oci_candidate
ON runtime_revisions(
  json_extract(record_json, '$.source_kind'),
  json_extract(record_json, '$.repository'),
  json_extract(record_json, '$.manifest_digest')
);
```

只需区分 0/1/>=2，候选次序不参与决策；不要为排序增加不必要读取。不得给查询加 tenant/platform/READY/qualification 过滤，不能 LIMIT1；仍从当前 record_json 判断资格。`replaceRevision` 只写 JSON，不能假定所有冗余列永远与 JSON 同步；测试必须覆盖通过既有合法 Store 更新形成的 JSON 身份/资格变化。不得为简化索引顺手修改 READY mutation 规则。

兼容域：差分保证覆盖所有由合法 Store 路径产生的 schema-valid records。命中候选存在坏 JSON/schema 时继续 unavailable；新增索引遇到 malformed JSON 必须启动失败且不重写/删除数据。对于无关 revision 的 out-of-band schema 损坏，旧全量读取会整体失败、点查可能不读取它；这是诊断范围变化，必须记录并由 required Reviewer 确认，不声称仍逐请求校验全库。若所选部署要求全库 fail-closed 完整性检查，由控制者先定义启动/恢复检查，不在热点暗加全表扫描或吞错误。

迁移决定：这是非唯一性能索引，不改数据格式/约束/状态机。利用现有 constructor 在 schema version gate 后执行的 `SCHEMA_SQL`，以 idempotent CREATE INDEX 对新/旧数据库生效；**不提高 `STORE_SCHEMA_VERSION_HEAD`**，防止仅加索引就让旧版本拒绝回滚。若当前控制者的 schema policy 禁止该形式，先提出方案裁决，不由低成本模型自行新增 migration/version。

验收：foreign/unknown deployment → 零 Store 调用；0 candidate→not-managed；1 same-tenant qualified→ticket；1 foreign→blocked；2+ 任意混合→ambiguous；non-ready→pending；DB error→unavailable。prebuilt、不匹配 repo/digest、不同 platform 的既有语义保持。不能将“查询失败”当没找到。

性能：真实 SQLite 上与旧全量 resolver 做差分；10k 无关 revisions 下最多解码 2 行，query plan 使用新增索引；无新跨请求缓存。索引写入成本、文件大小与旧源 reopen 在 CQ11 测。

测试：v06-oci-assignment-owner、v06-oci-blocked-gateway、v06-oci-pending-reaper、runtime-revisions、Store 查询集成。Review required：这是准入安全路径。

## CQ05 — Admin 只读路由与最小依赖

允许写：`admin/src/server.ts`、`server-types.ts`、`routes/read-context.ts`、`routes/read-{overview,workloads,operations}.ts`，对应 render helper，相关 Admin 测试。CP/CLI 仅因旧导出兼容必须的 type import 适配可列入当次 Execution Pack，禁止直接越界。

分三次连续小变更：

1. 抽既有 config/runtime/status 接口到 server-types，保留 server/index 旧导出；创建只读 registrar context。
2. 抽 overview、jobs 列表/详情、leases 列表、nodes/topology 只读路由；保持每条 requireRole、tenant 和 page wrapper 的执行顺序。
3. 抽 network/storage/reports 等 operations 只读路由，为 CQ07/CQ08 提供各自模块。不改 I/O 与探针行为，本任务先纯搬移。

context 使用实际最小端口，如 `Pick<CpClient, ...>`、所需 runtime handle、`requireRole`、`tenantFilter`、page/escaped view helper。每个 registrar 只接收其需要的依赖，不传整份 mutable server/global config/Store。

保留在入口：Fastify 构造、hooks、session/CSRF、登录登出、所有 mutation、SSH/open/release、既有 application API 注册。GET 中如包含原有外部读取可原样保留，不引入新效果。

验收：方法/path、权限、redirect/status/content-type、tenant 过滤、导航、HTML escaping 不变；application API 与 v06 路由仍只注册一次。旧 public types 保持。

测试：Admin `admin.test.ts`、console-nav、console-workload-create、v06-convergence、successor-routing，相邻 UI 访问控制测试；针对移动的每类 route 做匿名/错误角色/foreign tenant/CP unavailable 反例。禁止只用 HTML 全量快照验证安全。

Review required：路由搬移可能遗漏鉴权。实现步骤 F0；不在搬移 commit 修复发现的另一问题。

## CQ06 — 观察投影内聚

允许写：`admin/src/ui/console-observations.ts` 与新 `admin/src/observations/{types,redaction,core,job,storage,network,reuse,compute,provider,images,tenant-join}.ts`、对应测试。文件分组可在不混合职责前提下减少，不强制造空文件。

步骤：先提纯 types/redaction/core，再移域投影；旧 console-observations 显式 re-export，避免改全仓调用点。若 core 需要某种域输入，先检查是抽错层，不能通过 circular import 解决。

本版本不移动 CLI capability qualification schema 到 contracts：重复的两个小 union 本身收益不足，不与敏感投影搬移捆绑。CLI 现有 `projectV06OperatorConfig` 继续作为其配置 projection owner。

验收：脱敏键和值、URL query/userinfo、Bearer、循环对象、unknown error taxonomy、freshness 边界、partial/denied/unknown、equal non-null tenant join 的输出均深度相等；保留所有已有 Fxxx 回归反例。UI sanitizer 只输出安全表示，不承接 Store admission。

测试：`console-observations.test.ts`、v06 page/convergence、直接引用旧路径的调用点类型检查；新增模块无运行时回环。Review required：脱敏和租户信息泄露风险。纯搬移 F0。

## CQ07 — 有界异步本地检查与报告读取

允许写：Admin operations read routes、`inspection/local-storage.ts`、`inspection/reports.ts`、server config/runtime 的检查配置；CLI `commands/admin.ts` 中配置传递及必要只读配置解析；相邻测试/benchmark/docs。不得改 CP StorageBackend 或发布/配额规则。

接口种子：

```ts
interface InspectionLimits {
  maxEntries: number; maxDepth: number; maxDurationMs: number; concurrency: number;
}
interface LocalStorageInspection {
  complete: boolean;
  reason: "complete" | "unconfigured" | "entry_limit" | "depth_limit" | "deadline" | "io_error";
  observedAt: string;
  // bytes/files/byKind 是当前可观察范围，complete=false 时不得当精确全量
}
```

版本选定默认值（均可受控配置、正整数校验）：maxEntries=10,000、maxDepth=32、maxDurationMs=2,000、concurrency=8；report maxBytes=1MiB、列表最多100项。entry 为遇到的每个目录项，包含目录/文件/链接，不能只数成功文件；超过上限不继续调度。时间限制停止发起新工作，已发出的 fs I/O 必须观察其完成，不能承诺中断 OS I/O。

路径来自 CLI 解析后的明确本地 storage root；standalone Admin 未配时显示 unconfigured，不回退扫描固定宿主目录。限定在可信 root，使用 lstat，不跟随 symlink，不接受请求参数作为扫描 root；使用 opendir 的异步迭代限制目录枚举，不能先 readdir 整个巨大目录再截断。reports root 继续来自 reportsDir，文件名策略不放宽，不追随报告 symlink；读取按字节有上限，不能先完整 readFile 再检查大小。报告目录枚举同受entry/deadline限制，列表截取100项时必须说明范围并保持稳定排序。

数据布局：先用当前 fs backend/test fixture 核对 artifacts/logs/source/evidence 实际位置，定义唯一分类函数，不凭旧 UI 的 depth 规则猜测目录结构。不能确认的文件归为 unclassified，不能乱记入某租户。

安全：扫描是部署级诊断，不可根据未验证路径名推断 tenant。无可信 tenant 过滤事实时，viewer/operator 不得获得全盘汇总；本方案明确选择限制为经过认证的 deployment admin，并清楚标注 aggregate 范围。这是本版本显式的诊断权限收窄，需在scope确认时接受，并加入用户可见变更清单，不伪装为纯搬移。若上游冻结角色契约禁止该收窄，由控制者先裁决；该任务不能自行扩大权限。reports 权限按既有规则保留，脱敏规则不减。可信 root 下如可能有不可信进程并发替换路径，仅靠 lstat 不能声称消除了TOCTOU；必须在该环境做不跟随链接/路径边界验证，否则此本地诊断保持禁用，不以扫描权限替代数据owner授权。

默认不增加跨请求 TTL cache；如做进行中扫描共享，只能按相同 root/limits/授权 scope 实例隔离，不能保存已完成的跨租户结果。先异步+限额，再由基准决定是否需要缓存。

验收反例：缺目录、EACCES、文件消失、深目录、大目录、symlink escape、大报告、非法 JSON、deadline、多请求同时扫描；输出 complete=false/原因，不能显示健康零值。扫描时 `/api/v1/me` 仍可及时响应。Review required：路径、数据范围与不完整观察语义。

## CQ08 — 修正监听探针与硬编码拓扑

允许写：Admin network read route、`inspection/http-listener.ts`、Admin 配置/CLI admin 装配与相邻测试/docs。不改 job-gate 或网络 enforcement。

实现：用受控配置指定 listener probe URL 和展示拓扑，缺配置显示 UNKNOWN；协议仅 http/https，禁止从 query/body 传探测目标。默认 deadline=2,500ms，fetch/clock 可注入。可采用 AbortController+finally 清 timer，或等价可测试有截止时间机制。

结果是 `reachable | unavailable | unconfigured`，reason 为有限枚举，不输出底层异常中的 credential/URL。只有收到真实 Response 才算 listener reachable；HTTP 400/403 仍表示监听存在，但不能表达 origin 可用/策略正确。取消响应 body，不读取无限正文。

验收：立即 ECONNREFUSED→unavailable；DNS/TLS 拒绝→unavailable；慢超时→unavailable；真实400/200→reachable；未配→UNKNOWN；每种路径不遗留 timer/body。页面不得硬编码服务器 IP、端口或 gRPC/ttyd 拓扑为通用产品事实。

测试：注入 fetch 的确定性单测+本地真实 socket smoke（后者由 CQ11 复核），不连接实际内网地址。Review recommended；不触碰权限和 enforcer。

## CQ09 — Admin 请求 deadline，禁止自动重放

允许写：`admin/src/cp-client.ts`、`application-api.ts` 的传输 I/O 区、`transport/deadline.ts`、server config、CLI admin 装配及相邻测试/docs。不得改签名、授权、CP route、CLI CpClient 行为或错误 taxonomy 全局化。

选定语义：Admin CP 请求默认 **30,000ms 总截止时间**，config 正整数，允许范围100..300,000ms。覆盖 fetch、headers 与 body parse；`finally` 清 timer；必要时 abort response 并释放 body。与调用方 signal 合成时不得覆盖调用方取消。注入 fetch 必须遵守 signal 契约；无法取消的测试 fake 不得制造静默 unhandled rejection。

`CpClient` 保持 `CpError` 与已有 HTTP error code；本任务新增本地 `request_timeout` 分支但不暴露原始凭证/请求体。signed transport 保持 status503 + 既有 unavailable envelope；timeout message 表达“结果未知，请查询操作状态”。现有 body/structured error 默认保持。

**不自动重试 GET 或 POST**；尤其 build/submit/release 超时不代表远端未执行。UI 不新增一键重提，原幂等/查询权威不变。缺 channel secret 继续在任何 fetch 前503。

共享的只有 deadline 机制。Bearer legacy client 与 signed application transport 不合并，两种错误/鉴权/返回体映射分别保留。

验收：headers 永不返回、body 永不返回、caller abort、timeout与成功同边界、HTTP401/403/500、非法JSON、空body、request无body不加JSON content-type；mutation只有一次网络调用。signed path 不附 legacy Bearer，HMAC vectors 不变。

Review required：超时的远端效果歧义与安全传输；不允许低成本模型顺手增加 retry/backoff。

## CQ10 — 轻量质量检查与性能入口固化

允许写：CQ00 的 `scripts/quality/` 工具、根 scripts、工具测试、当前文档；CI 仅在现有分支触发策略中加入低成本检查，变更触发分支需控制者单独决定。禁止装新工具依赖/锁文件改动/全仓格式化。

建议入口：`quality:report`（信息报告）、`quality:check`（明确结构错误）、`bench:quality`（独立性能任务）；沿用现有 TypeScript AST 包，不引入 ESLint/Biome 全仓迁移。

可阻断项：新增非法 workspace 深路径导入/未声明 runtime 包依赖；本次新模块间运行时循环依赖；public facade 丢失必需导出（由类型/导入 smoke 验证）。type-only import 不算运行时边。已有 cycle 如存在必须留具名 baseline allowlist+理由，不能用“允许所有”掩盖新增问题。

报告项：文件规模、函数跨度、branchSites、any/类型断言位置、同步 I/O 调用位置；不把计数变成能靠搬文件/改语法刷绿的强门禁。任何源码读取失败返回非零，不输出伪空报告。

benchmark 不进入每次单测计时红线。脚本记录真实命令退出码、warmup、数据规模、OS/Node/uid、commit/tree、原始采样与汇总；临时数据写工作区 `_tmp/<任务名>/`，不写 repo/main、不保留真实业务数据。

验收：clean checkout 能运行；正常/非法依赖/运行时 cycle/type-only cycle 四类小 fixture 验证 checker；在最终源码生成报告并比较 CQ00；工具只读源码，不改文件或启动云操作。Review recommended。

## CQ11 — 集成、性能与交付闭环

本任务为 validation/integration owner，源码只读。允许写 `verify/v0.6.1-closure/<run-id>/` 与本版本 release/known-limitations 文档；发现产品缺陷应发修复任务，不在 Validator 身份下改源码。

按 VALIDATION 执行：当前 exact SHA 的 typecheck/全回归；签名/租户/OCI/reaper/route/auth 集成；baseline/final 性能对照；Linux nonroot 隔离 source install、停机升级、旧数据 reopen、失败切换/回滚与清理证明。

对适用的真实 Linux Docker/netns/nft、NFS、cloud、ingress 验证使用原 required tuple；只复核触碰的路径，不机械重跑所有云矩阵，也不得从 unit PASS 推断这些 tuple。被修改路径的 required gate 缺失时对应能力保持 blocked/disabled。

输出三栏独立结论：

1. `QUALITY_CLOSURE=PASS/FAIL/BLOCKED`：本版本范围是否通过。
2. `CAPABILITY_QUALIFICATION`：各能力 tuple 与当前适用证据，不升级未验证能力。
3. `RELEASE_VERDICT=PASS/FAIL/BLOCKED`：结合上游适用 required gates，由版本控制者决定；质量通过不自动发 tag。

Review required：最终集成 SHA 的协议/事务/授权/效果语义与证据一致。交付演练如缺可用隔离 Linux 环境，明确 NOT_RUN/BLOCKED，不宣称交付完成。

## 3. 给低成本模型的交接方式

正式执行采用项目既有 Issue-first 协议：控制者用本文件对应 section 建立 Task Issue、依赖、Review Policy 和当时的 Execution Pack；一次只给模型一个真实 Issue 链接。触发提示只要求读取该 Issue 并按契约执行，不把整份版本计划复制成可自行取舍的大任务。

GitHub 暂不可用时，可以先逐项审查本地方案；不得编造 Issue 编号或把本草案当已发布 READY dispatch。用户可以先把 CQxx section 交给模型做设计复核，实施应在控制者明确基线/write set 后进行。

每项的“完成”必须有 actual diff + tested SHA + 退出码；不是模型声称“已优化”。需要独立审查的任务应换 fresh context，避免实现模型同时解释为什么自己一定正确。

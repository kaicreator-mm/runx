# v0.6.1 源码质量审计与取舍

状态：DRAFT。源码身份与版本约束见 [README](README.md)。以下行号均绑定 `ab0ba86941f3ecd98a129a4e78fe1f193733cc54`，后续定位优先使用符号名。

## 1. 方法与证据强度

本次实际执行了：Git 状态/基线检查、源码和测试静态阅读、TypeScript AST 的文件/函数规模扫描。另在 Node24.21.0 的内存 SQLite 上检查了 JSON 表达式索引/query plan 与 LIMIT2 语法：三条同键记录返回两条，query plan 使用表达式索引，命令退出码0。这只是机制可行性小探针，不是产品 Store 行为、性能或迁移资格证明。未运行产品测试、云操作或负载测试，因此不声称当前测试 PASS、实际 p95、内存峰值或吞吐提升。

扫描范围为 `packages/*/src/**/*.ts`：254 文件、82,635 文本行（`split(/\r?\n/)` 计入末尾空行）；历史测试文件统计为 225。下表文件行数采用 PowerShell `Get-Content().Count`，因此有尾换行时比 AST 文本行计数少 1。注释与类型声明计入行数。

AST 的 branchSites 只数当前函数中的 if/循环/case/catch/三元表达式，不含嵌套函数、短路表达式；它**不是完整圈复杂度**，不能拿来设跨仓库阈值。

| 位置 | 静态规模 | 解释 |
|---|---:|---|
| `control-plane/src/store/sqlite.ts` | 6,111 行 | 类型、codec、schema 初始化、多个域的事务写入混合 |
| `admin/src/server.ts` | 2,937 行 | server factory、schema、导出端口、路由、HTML、探针与 I/O |
| `storage/src/reuse-store.ts` | 1,928 行 | 同键队列、pin、staging、发布、回收、计量；复杂度大但安全语义密集 |
| `control-plane/src/application-gateway.ts` | 1,707 行 | 路由分类、签名验证、授权和多类 handler |
| `admin/src/ui/console-observations.ts` | 1,378 行 | 脱敏、freshness、通用状态与多个域投影 |
| `node-agent/src/reuse-oci-seam.ts#resolveOciReuse` | 486 行 / 39 branchSites | 单函数负责多个 reuse/回退/完整性阶段 |
| `control-plane/src/build-adapter/run.ts#executeBuild` | 293 行 / 30 branchSites | 安全准入与外部效果顺序紧密，不适合随意“简化” |
| `control-plane/src/reuse-telemetry.ts#aggregateReuseEvents` | 286 行 / 27 branchSites | 多种分桶、归因、对账和截断规则 |

## 2. 本版本处理的发现

### A01 文档入口维护了冲突的当前事实 — CQ01

证据：根 README 的状态仍以 v0.3 为主；AGENTS 与 overrides 把 v0.4 标为 current；`docs/CONVENTIONS.md:9,21–25` 声明 Node26、只准 contracts 跨包依赖、不得安装依赖，而根 package 声明 Node>=24，当前 CP/Agent 已有明确的 network/storage 依赖，工作区按锁文件装依赖。

影响：模型可能使用错误运行时、拒绝合法装配、误认为所有 v0.6 能力已经可发布。处理：创建当前文档索引和支持矩阵；旧冻结文件保持历史身份；CURRENT 条目引用当前受控工作，而不是覆盖历史内容。不得因这个问题把已有包依赖机械删除。

### A02 同一签名协议被两个包各实现一次 — CQ02

证据：`admin/src/application-api.ts:54–126` 与 `control-plane/src/application-gateway.ts:329–397` 分别定义同名 `applicationAssertionSigningInput`、`applicationSubjectBindingInput`、`applicationAssertionProof` 和 domain 常量。

建议：抽到 `contracts/src/application-assertion-codec.ts`，保持原导出 re-export。这是跨包共享的**同一个协议字节格式**，比抽 sleep/sha256 更有价值。

必须保留：固定域标签、换行分隔、null/undefined subject 规则、对象字段筛选、JSON 转义、HMAC 算法。nonce、防重放、tenant、时间验证、constant-time 比较不进入公共模块。固定向量必须来自基线和独立计算，不能只测试“共用 helper 的 signer 能被 verifier 接受”。

### A03 Store 混合了定义、表示转换与事务权威 — CQ03

证据：`store/sqlite.ts` 在 class 之前已有大量类型、错误、codec、fact helper，class 从约 2,009 行开始；`immediate` 在 3,370 行，`environmentImmediate` 在 4,010 行，跨域操作共享它们。

第一阶段只抽：records/filter/input/output 类型、Store 接口、错误类、基础行解码。保留 `sqlite.ts` 和 `index.ts` 的兼容导出；错误类只定义一次，保持 `instanceof`。

不做：用多个 Repository 各开 DB、将跨域事务拆开、引入 UnitOfWork/ORM、把每个字段写入包装成类。Environment/Checkpoint/Release/Resume 的大事务和 effect fact helper 保持原地；以后需要按完整事务边界再拆。

### A04 OCI 准入热路径反复全量解码 revisions — CQ04，最高性能优先级

证据链：

- `v06-oci-assignment-owner.ts:31` 调用 `listRevisions().filter(...)`。
- `store/sqlite.ts:3571` 读取所有 `record_json` 并逐条转换。
- `agent-gateway.ts:717–722#reapUndeliveredOci` 对 Acquiring job 循环调用 registry。
- schema 现有 revision 索引为 `(tenant, created_at, revision_id)`，未针对此查询键。

复杂度推断：一轮 A 个待准入 Job、R 个历史 revision，可产生 O(A×R) 读取/解析；实际调用频率和耗时尚未测量。

方案：Store 内添加**内部**候选查询，以 `json_extract(record_json, ...)` 的 source_kind/repository/manifest_digest 三个表达式定位，`LIMIT 2`，最多做 2 次完整记录 schema 解码；追加同表达式的非唯一性能索引。0、1、>=2 是现有决策所需全部基数信息。`replaceRevision` 只更新 JSON，不能默认冗余 SQL 列在每种合法更新后都与 JSON 一致，因此本方案不直接索引这些冗余列。

关键陷阱：**不能加 tenant、platform、READY 或 qualification 过滤，也不能 LIMIT 1**。现有规则会拒绝跨租户、跨 platform 或多个同摘要 build；过滤掉冲突会把旧拒绝变为允许。tenant guard 继续在所有查询之前。候选资格继续从 schema-parsed `record_json` 的当前内容判断，不使用可能与 JSON 更新不同步的 SQL state 列替代。兼容性证明覆盖 Store 产生的合法数据；无关行被外部破坏后不再每次被全表解码发现的诊断差异在 CQ04 显式列出，不能隐瞒为全情形行为相同。

### A05 Admin factory 职责过多 — CQ05

证据：`createAdminServer` 位于 `server.ts:461–2895`，包含闭包鉴权、HTML 与几十条路由；既有 `registerApplicationApiRoutes` / UI module 已证明 registrar 模式可用。

方案：类型与依赖接口独立；把只读路由按 overview、workload reads、operations reads 分组注册。保留入口和原有 auth/CSRF/mutation 实现，通过显式 `requireRole`、tenant、CP client、page helper 注入。不要一次把登录、SSH、release、API mutation 同时重写。

评审要看职责与依赖，不以 server.ts 降到 500 行为目标；禁止把整个闭包搬进 `routes/all.ts` 或给 registrar 一个可访问一切的 `any` context。

### A06 观察投影的安全基础与域规则混合 — CQ06

证据：`console-observations.ts:176–256` 是脱敏/错误分类，`284–482` 等是 freshness/结果基础，`572` 以后包含 Job、Storage、Network、Reuse、Compute、Provider、Image 等投影；tenant-sensitive join 在 1,352 行。

方案：Admin 包内分为 `types`、`redaction`、`core` 与明确域投影文件，旧文件作为显式 re-export facade。脱敏纯函数在包内共享，历史 NodeAgent/Store 的拒绝规则不迁入这一 UI sanitizer。健康数据和发布资格仍来自不同权威。

### A07 请求路径执行同步目录遍历与报告读取 — CQ07

证据：`server.ts:1985–2033` 在 `/storage` 请求中递归 `readdirSync/statSync`；`2661–2693` 在 reports 请求中读目录并同步读取/解析报告。存储根还硬编码为 `/var/lib/ecf/storage`。

影响：磁盘 I/O 会阻塞同进程事件循环；遍历规模无总体上限；权限错误被吞可能显示部分甚至零占用。延迟和实际文件规模尚未测量。

方案：异步迭代、文件/深度/总截止时间/并发上限，配置通过组合根传入。结果含 `complete` 与截断/错误原因，不把未知包装成精确统计。不要用 `Promise.all(所有文件)`，也不要仅把 sync 改成 async 后保留无限遍历。

### A08 网络探针可能把快速失败报为健康 — CQ08，正确性修复

证据：`server.ts:1938–1948` 对 fetch 使用 `.catch(() => undefined)`，之后以耗时 <2,500ms 设置 `proxyOk`；立即 ECONNREFUSED 可能被显示“在线”。timeout timer 也没有显式清除，目标地址与展示地址硬编码。

方案：一个可注入的监听探针，只有真实收到 HTTP Response 才报告 listener reachable；拒绝/超时均 unavailable，未配置 unknown。必须取消/释放响应体并清除 timer。它只能证明监听可达，**不能证明网络 gate、上游可用或安全资格**。健康卡片不再包含写死的部署拓扑。

### A09 Admin 的两条 CP 传输均没有应用层总截止时间 — CQ09

证据：`admin/src/cp-client.ts#call` 及 `application-api.ts:268#createApplicationAssertionTransport` 的 fetch/body 读取没有应用层总 deadline。底层 fetch 的系统超时不能替代版本定义的请求上限。CLI 是另一客户端，其错误/返回体语义不同。

方案：Admin 包内共享一个 deadline 机制，覆盖 headers 与完整 body，默认 30s、允许受控配置覆盖、默认零重试；保留两客户端各自错误形状、鉴权和签名字节。不能把所有 CpClient 合为一个 SDK。mutation 超时只表示结果未知，不能判定远端没有执行、不能自动重提。

### A10 缺少可比较的当前基线与收敛证据 — CQ00/CQ10/CQ11

历史 `a3da876` 的 2208/0 不是当前 SHA 的回归证明。新增索引、共享签名编码、路由移动与 deadline 都需要有边界的验证；代码结构改善也需要可重复生成的指标而非评语。

CQ10 固化轻量结构检查/基准入口，CQ11 比较 baseline 与最终集成 SHA，并单独形成 quality closure、能力资格和 release 三种结果。不得把性能计时放进易抖动的每次单元测试强制阈值。

## 3. 公共方法和类的具体决策

| 候选 | 推荐形式/归属 | 本版本决策 |
|---|---|---|
| assertion 编码与 HMAC 输入 | contracts 中的纯函数 + payload 类型；旧包 re-export | 做，CQ02；无时钟/凭证存储/授权状态 |
| Store records/errors/row codecs | CP Store 内部分层模块；单一 SqliteStore facade | 做，CQ03；不需要泛型 Repository 基类 |
| `requireRole`/tenant/page 使用能力 | `AdminReadRouteContext` 最小结构接口 + registrar 函数 | 做，CQ05；鉴权 owner 仍在 server |
| secret redaction/freshness/outcome | Admin 内部纯函数模块 | 做，CQ06；不把 sanitizer 当 validator |
| 磁盘检查 | `LocalStorageInspector` 接口 + `createLocalStorageInspector`，实例持有路径/limits/可选进行中扫描 | 做，CQ07；无持久化权威；类不是强制 |
| 网络监听检查 | `probeHttpListener` 纯端口适配函数 + 注入 fetch/clock | 做，CQ08；只返回观察事实 |
| 请求截止时间 | `withRequestDeadline` Admin 包内函数 | 做，CQ09；无自动重试/无公共 SDK |
| `pin` 与 `acquirePinInternal` 的 Map 修改 | ReuseObjectStore 内部复用现有 pin 方法 | 后续低风险小修候选；不为 20 行新建全仓 lease manager |
| same-key exclusive queue | storage 内部 `KeyedSerialExecutor` 可成为独立类 | 暂缓；必须先证明第二个同语义调用点，保留 publishing reservation 与 pin 语义 |
| 时间戳/哈希/sleep | 先复用 contracts 现有稳定方法或保留局部简短实现 | 不为去重几行引入新依赖或改变字节语义 |

## 4. 有性能嫌疑但本版本暂不直接改的部分

| 项目 | 源码事实 / 可能成本 | 本次取舍与后续触发条件 |
|---|---|---|
| 每次 SQL 都 prepare | `sqlite.ts:2034–2041` 每次 prepare | CQ00 可测；缓存 StatementSync 不是默认任务。只有热点 prepare 占比显著才单列有界缓存任务，处理 schema invalidation、关闭及绑定复用 |
| Reuse 元数据扫描 | `reuse-store.ts:1787–1850` list 后逐 key HEAD，预算/对账路径重复触发 | 测量 list/HEAD 次数和延迟；不默认 TTL 缓存预算或完整性事实。后续可做有界 HEAD 并发，不能弱化错误/额度语义 |
| Reuse 同时首次 reconcile | `ensureReconciled` 用 boolean，不保存 in-flight promise | 有重复扫描可能，未证明正确性缺陷。先造并发探针再考虑 single-flight；失败必须允许重试 |
| CP build.status 查询 | `server.ts:574` 对本租户 revisions filter build_id | 同类点查候选，但对全部匹配做 READY 等 JSON 过滤后才判断基数，不能照搬 OCI LIMIT2。测量并单列后续 Task |
| Scheduler 逐 job await | `scheduler.ts:116–125` FIFO 串行 | 可能是容量/顺序保障，不视为 bug；不改为 Promise.all |
| 日志全量查询 | `sqlite.ts:2540#listLogs` 无 limit；v06 job.logs 无 cursor | 大日志有内存/响应风险，但公开分页契约需要另立版本范围；本版不悄悄截断 API |
| telemetry 多次扫描 | `aggregateReuseEvents` 做排序、分组和多个指标计算 | 未证实 O(N²)；分桶种类有限，多次 O(N) 不等于算法错误。保留计量规则，后续先 profile |
| relay/body/Checkpoint 缓冲 | npm/PyPI 为 Uint8Array；capture 构造 TAR，build fetch context bytes | 现有接口与完整性验证要求，不在维护版本硬改为流式；后续需要内存预算和协议级设计 |

## 5. 复杂但不能机械压缩的安全实现

- `resolveOciReuse`：建议以后分为 identity/admission、shared lookup、origin verification、publication、telemetry 阶段函数；不得把拒绝分支变成“失败就回源”。
- `executeBuild`：已有 staging/registry 模块，下一步是阶段函数与 cleanup 资源作用域；保留先 gate 后 secret/context/process、发布后不依据旧 probe 猜测未发布的顺序。
- `matchApplicationRoute`：93 行中有 33 个 branchSites，许多是有限协议路由；不为了数字漂亮引入宽松 wildcard/table matcher。若重构，必须穷举 methods/segments/extra tail 拒绝。
- `gate-runtime`、checkpoint archive validation、Environment 事务：分支对应安全反例，优先补边界证据，不做通用“简化条件”任务。
- npm/PyPI relay：可各自抽协议阶段；两种协议的身份、私有 origin、hash 和 HTTP 规则不同，不创建 UniversalRelayEngine。

## 6. 优先顺序

先处理可证实的正确性和放大成本（A08、A04），再做有边界的结构抽取；其中先落基线与兼容性反例。代码美观不能压过协议、数据和外部效果安全。后续清单不构成当前实施授权。

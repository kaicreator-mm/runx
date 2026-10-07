# ECF 云基础设施清单（live inventory）

> 验证/运行期间创建的真实云资源登记处。**基础设施资源不打 `ecf:managed` 标签**（Sweeper 永不触碰）；
> 租赁资源（实例）由标签 + TTL + Sweeper 三重回收。

## 目录

1. 阿里云 / 腾讯云资源清单（历史验证地域）
2. [Woodpecker 服务器](#woodpecker-服务器)
3. [ECF 生产部署（systemd 三单元 + 域名）](#ecf-公网域名2026-09-28kaicreatorcom-通配解析已就位)
4. [Worker 网络架构（全内网化）](#worker-网络架构2026-09-28全内网化)
5. [管理控制台升级记录](#管理控制台-2026-09-29-升级导航重组--网页终端--新页面)
6. [自定义镜像体系（3GB 无 docker Alpine）](#自定义镜像kaicreator-builder-体系2026-09-2728)
7. 成本护栏

> 疑难杂症根因记录见 GitHub Issues（label: bug, 已解决）。

## 阿里云（账号：RAM 子账号 LTAI5t****，凭证在环境变量）

### cn-hangzhou（主地域 homeRegion）

| 资源 | ID | 说明 | 创建时间 |
|---|---|---|---|
| VPC | `vpc-bp1sq80dqmi1hsypsx6mm` | `ecf-vpc` 172.30.0.0/16，专用（PRD §21 M5） | 2026-09-20 |
| 安全组 | `sg-bp167v1t8334z41qr54h` | `ecf-worker-sg`：**零入站规则**，outbound-only 私网 Worker（§10.1/§16） | 2026-09-20 |
| vSwitch | `vsw-bp1rmkr2o6uvz6bf3c4jl` | `ecf-hz-f` 172.30.1.0/24 @ cn-hangzhou-f | 2026-09-20 |

### cn-wulanchabu（乌兰察布，V2 验证地域）

| 资源 | ID | 说明 | 创建时间 |
|---|---|---|---|
| VPC | `vpc-0jllpd61rsyl562rrvm02` | `ecf-vpc` 172.30.0.0/16 | 2026-09-20 |
| vSwitch | `vsw-0jl2m0gya1e3o4w8ey02l` | `ecf-wlcb-d` 172.30.1.0/24 @ cn-wulanchabu-d | 2026-09-20 |
| 安全组 | `sg-0jlgbf0ckapyp33it08v` | `ecf-worker-sg`：零入站 | 2026-09-20 |
| 实测 | ecs.e-c1m2.large spot ¥0.019/h（zone-d） | V2 全绿；注：目录端点需 `ecs.<region>.aliyuncs.com` 显式指定（SDK 端点表无此新 region，已在工厂默认补齐） | — |

- RAM 权限（spotpick 时期策略）：ecs:Describe*/RunInstances/DeleteInstance/ModifyInstanceAutoReleaseTime/TagResources、SG/KeyPair 管理、vpc:CreateVpc/CreateVSwitch/Delete*
- 公共镜像候选（V2 生命周期验证用，生产按 AC5 用固定 NodeImageRevision）：
  - `ubuntu_24_04_x64_20G_alibase_20260916.vhd`（2026-09-17）
  - `aliyun_3_x64_20G_pro_alibase_20260827.vhd`
- 侦察结论（2026-09-20）：全地域 0 实例（无泄漏）、0 自定义镜像；cn-hongkong/cn-shenzhen 有历史默认 VPC

### 其他地域现状

- cn-hongkong：默认 VPC `vpc-j6cql9glrd4dd0zv85u1h`（172.31.0.0/16，spotpick 历史遗留）
- cn-shenzhen：默认 VPC `vpc-wz929zagbhuep0wnqpzqo` + 自建 `vpc-wz93fun7t68tafqn5ejxu`（192.168.0.0/16，历史遗留）

## 腾讯云（账号：子用户 CLOUD_ACCESS_TEST / AKID7GF1****，凭证在 Machine 级环境变量）

### ap-guangzhou（候选主地域）

| 资源 | ID | 说明 | 创建时间 |
|---|---|---|---|
| 可用区 | ap-guangzhou-5/6/7 | 全部 AVAILABLE | — |
| 公共镜像 | `img-mmytdhbn` | Ubuntu Server 24.04 LTS 64bit（V2 验证候选） | — |
| VPC | `vpc-k4ib5g9v` | `ecf-vpc` 172.30.0.0/16 | 2026-09-20 |
| 子网 | `subnet-92ly81iq` | `ecf-subnet-gz6` 172.30.1.0/24 @ ap-guangzhou-6 | 2026-09-20 |
| 安全组 | `sg-edu156hz` | `ecf-worker-sg`：**零入站**，出站全放行 | 2026-09-20 |

### ap-chengdu（成都，最便宜区 V2 验证）

| 资源 | ID | 说明 | 创建时间 |
|---|---|---|---|
| VPC | `vpc-iep3xvss` | `ecf-vpc` 172.30.0.0/16 | 2026-09-20 |
| 子网 | `subnet-musnv79h` | `ecf-subnet-cd1` 172.30.1.0/24 @ ap-chengdu-1 | 2026-09-20 |
| 安全组 | `sg-5iht92ff` | `ecf-worker-sg`：零入站，出站全放行 | 2026-09-20 |
| 实测 | SA4.MEDIUM4 spot ¥0.040/h | V2 全绿；注意 SA4 特殊实例无定时器（unsupported → sweeper 兜底）；S5 在该区售罄、BF1 报有货但 RunInstances 拒 SPOTPAID（数据不一致，checkStock 交叉验证局限已记录） | — |

- ✅ 支付权限已于 2026-09-20 由主账号授予（此前 V2 阻塞项 `UnauthorizedOperation: no payment rights` 已解除）
- 实测 API 形状（2026-09-20）：`StatusCategory` 枚举为 `NormalStock/UnderStock/SoldOut`（非文档 WithStock）；
  `InstanceMarketOptions.MarketType` 只接受 `"spot"`；`VirtualPrivateCloud` 必须 VpcId+SubnetId 成对；
  `DescribeSecurityGroupPolicies` 版本号需字符串；新建 SG 策略从 Version "0" 起，修改用 Version+1。

- 侦察结论（2026-09-20）：ap-guangzhou / ap-shanghai / ap-beijing 均 0 实例（无泄漏）
- 价格 API 实测：`DescribeZoneInstanceConfigInfos`（zone+instance-family 过滤；POSTPAID 条目 `Price.UnitPrice` 为小时价）；`DescribeZones` 响应字段为 `ZoneSet`；`DescribeInstanceTypeConfigs` 不接受 Limit、Price 为空
- Provider 侧 deadman：`DeleteInstancesActionTimer`（定时销毁）→ 已交给 provider-tencent 实现为 renew/TTL 支撑

## Woodpecker 服务器

- 地址：`47.79.240.83`（阿里云 ECS，SSH root 公钥免密）· 域名 `ci.kaicreator.com`
- 版面：woodpecker-server **v3.18.1**（原生二进制 + systemd，非 docker）；forge 为 **GitHub OAuth**（非本地栈的 Gitea）；DB sqlite `/var/lib/woodpecker/woodpecker.sqlite`；admin 用户 `kaicreator-mm`
- 端口：REST `:8000` 仅本机（**安全组未对公网放行，直连超时**）→ 走反代 `https://ci.kaicreator.com`（haproxy:443 → Caddy:8443 → 127.0.0.1:8000）；agent gRPC `:9000` **公网可达**
- 服务器本机常驻 agent（backend=local，MAX_WORKFLOWS=1）承接现有 30 个仓库（含 runx）
- 2026-09-27 实测（与本项目代码全兼容）：
  - REST 三端点走公网反代用 `HttpWoodpeckerClient`（真实代码路径）全通：`GET /api/queue/info`、`GET /api/agents`、`POST /api/agents`（per-lease token）、`DELETE /api/agents/:id`
  - 3.18.1 wire 形状与 3.8 一致（queue 数组 + stats 计数；新增 `paused` 字段被 zod 宽松忽略）
  - 管理端 token 铸造：与 `verify/woodpecker-local/sign-wp-token.mjs` 同款（HS256，secret=users.hash）
  - 弹性路径实弹验证：外部机器用 per-lease token 起 woodpecker-agent v3.18.1 连 `47.79.240.83:9000` → 注册成功、心跳正常、清理干净（agent 记录删除 204）
- scaler 接入配置：`serverUrl=https://ci.kaicreator.com`，`agentServerUrl=47.79.240.83:9000`（无协议前缀），agent 镜像 pin `scripts/prepare-woodpecker-image.sh` 默认值 v3.18.1@sha256:73ee7cc6…（与服务器同版本）
- 历史地址 `45.192.138.83` 已废弃（当时防火墙未放行，从未部署）

## ECF 生产部署（2026-09-27，与 Woodpecker 同机）

服务器 `47.79.240.83`（本身就在 ap-southeast-1）上以 systemd 三单元常驻运行：

| 单元 | 内容 |
|---|---|
| `ecf-serve` | 控制面 `127.0.0.1:8787`（Bearer `ECF_ADMIN_TOKEN`） |
| `ecf-scale` | woodpecker autoscaler 循环（serverUrl=localhost:8000，5s tick） |
| `ecf-admin` | 管理后台 `127.0.0.1:8788`（SSH 隧道访问：`ssh -L 8788:127.0.0.1:8788 root@47.79.240.83`；首次启动必须设置非空 `ECF_ADMIN_BOOTSTRAP_PASSWORD` 创建 admin 账号，否则拒绝启动；密码值不会出现在日志/页面中，**登录后尽快改密**） |

- 代码：`/opt/ecf`（tar 分发 + `pnpm install --frozen-lockfile`）；配置 `/etc/ecf/ecf.config.json`；密钥 `/etc/ecf/ecf.env`（600，含阿里云 AK、ECF_AGENT_SECRET、ECF_ADMIN_TOKEN、铸造的 woodpecker token）；状态 `/var/lib/ecf/`
- deployment=`runx-prod`（GC 隔离键）；agent 镜像 digest 锁定 v3.18.1；node image pin 公共镜像 `ubuntu_24_04_x64_20G_alibase_20260916.vhd`（system_disk 24G ≥ 镜像 20G）；`network.publicIp=true`（无 NAT 网关部署的 outbound-only 公网 IP，worker SG 仍零入站）

## 阿里云 ap-southeast-1（新加坡，弹性扩容区域，与 Woodpecker 同区域）

| 资源 | ID | 说明 |
|---|---|---|
| VPC（默认） | `vpc-t4nvz420u7y07ydewkw7w` | provisionNetwork 自动选址 |
| vSwitch | `vsw-t4n7kip088o1cf1t9p5kl` | `ecf-ap-southeast-1d` 172.30.0.0/24（1d 为最低价 zone） |
| vSwitch | `vsw-t4nxa1srkfiopt1gel3qh` | `ecf-ap-southeast-1a` 172.30.1.0/24 |
| vSwitch | `vsw-t4nlnupk14ca0sisd05ap` | `ecf-ap-southeast-1b` 172.30.2.0/24 |
| vSwitch | `vsw-t4n0wo1z0aak5mn176h5r` | `ecf-ap-southeast-1c` 172.30.3.0/24 |
| 安全组 | `sg-t4n42dq6dlr45ii74h8z` | `ecf-worker` 零入站（outbound-only） |
| 机型 | ecs.e-c1m2.large spot | 实测 ¥0.028–0.035/h，中断率 1–3.4%，1a/1b/1d 有货 |

### 2026-09-27 新加坡联调发现并修复（当日全部上线验证）

1. **VPC SDK 复用 ECS 端点** → `InvalidVersion`（CreateVSwitch 打到 ecs 端点）：VPC client 改用 `vpc.<region>.aliyuncs.com`（provider-aliyun/client.ts）
2. **user_data 未 Base64** → `InvalidUserData.Base64FormatInvalid`：client 层统一编码，内部契约改为明文（provider-aliyun）
3. **阿里云启动生命周期含瞬态 Stopped**（实测 Pending→Stopped→Starting→Running，~8s）：observe 在 10min boot 窗口内把 Stopped 报告为 starting，避免 lease 创建 3 秒即被误判 Lost（此前 Lost→release 不删 VM，靠 deadman 兜底）
4. **弹性 worker 无出网能力**：`network.publicIp` 配置门控（默认 false 保持 §10.1）；无 NAT 部署用 outbound-only 公网 IP
5. **scaler 孤儿 agent 记录**：acquire 失败回滚（仅当无 live lease——超时时 CP 可能已完成，回滚会孤儿化已启动的 VM）+ lease 释放时按名匹配删除 wp agent 记录（woodpecker/client.ts `deleteAgent`）；acquire 客户端超时提到 90s
6. **打快照前停 docker**：运行中快照 /var/lib/docker 会丢全部镜像层（v1 镜像实证）；`bake-builder-image.sh` 已固化 stop docker.socket docker + sync
7. **Ubuntu 24.04 ssh.socket 激活**：`restart ssh` 不改 socket 监听端口，break-glass 高位端口不生效；bootstrap 先 `restart ssh.socket`
8. **local vs docker backend 的 image 语义冲突**：local backend 把 `image:` 当宿主机可执行文件（`image: bash` 因此能跑）；workflow 用 `labels: backend: docker` 路由到弹性 agent，`pull: false`（3.18 为 bool）命中烘焙镜像

### 联调证据（真实流量）

- `ecf-smoke` 仓库 pipeline #2/#3 由弹性 agent（id 65/71）执行 success；空闲 5min 自动释放 + VM 删除 + agent 记录清理
- 真实仓库 `domain-harness` #604 pending → 23:07:22 自动扩容 → 弹性 agent 执行 → 23:12:34 idle 释放（audit 完整记录 `deleted woodpecker agent record ... (#72)`）
- 已知边界：acquire 冷启动（报价+库存+建网+RunInstances）可能超过 scaler 客户端 10s 超时——幂等键窗口后下个 tick 自然收敛（已实测自愈）；`WOODPECKER_DEFAULT_CLONE_PLUGIN` 是本机二进制路径，弹性 docker agent 的仓库需在 workflow 里 `skip_clone` 或覆盖 `clone.image`

## ECF 公网域名（2026-09-28，`*.kaicreator.com` 通配解析已就位）

链路：443（haproxy SNI 分流，ACL 白名单已含 ecf 域名）→ Caddy :8443（自动 ACME 证书）→ 本地服务：

| 域名 | 服务 | 鉴权 |
|---|---|---|
| `ecf.kaicreator.com` | 管理后台（127.0.0.1:8788） | 登录会话（admin 密码已于上线时重置为强随机，见部署记录；请自行在 /account 再改） |
| `ecf-api.kaicreator.com` | 控制面 API（127.0.0.1:8787） | `/v1/health` 公开；**POST /v1/jobs、cancel、pool/woodpecker 管理端点需 `Authorization: Bearer $ECF_ADMIN_TOKEN`**（公网暴露后已加固：job 写操作纳入 adminToken 保护）；agent 端点走 agent token HMAC |

对外使用：本地 CLI 设 `ECF_CP_URL=https://ecf-api.kaicreator.com` + `ECF_ADMIN_TOKEN`（服务器 /etc/ecf/ecf.env）。注意 adminToken 会进入公网请求头——只用 HTTPS。

## 管理控制台 2026-09-29 升级（导航重组 + 网页终端 + 新页面）

- **导航重组**：概览 / 计算（任务·节点·云资源·镜像·报价）/ 网络（拓扑·出口与链路）/ 存储（产物与日志）/ 应用（CI 集成）/ 配置（设置·用户·令牌·报告）
- **网页终端（①）**：ttyd 1.7.7（成熟开源 websocket 终端）在管理主机按需起 10 个槽位（127.0.0.1:7680-7689），Caddy 按 `/ws<slot>/*` 路由；云资源页「⌨ 终端」按钮 → CP 放行 break-glass 高位端口（SG 已放行服务器内网 172.17.0.62 的 20000-40000 与 22）→ ttyd 经 VPC 内网 ssh 到 worker（每租约端口确定性派生，凭证随机一次性，15 分钟空闲自动断开）。密钥 `/etc/ecf/web-ssh-key`（公钥已由 bootstrap 注入每台新 worker）。**无弹窗直达（2026-09-29）**：认证改为 URL 即凭证——ttyd base-path 携带随机令牌（`/ws<slot>-<token>/`），浏览器打开即进入终端，不再弹 Basic Auth。**实例详情页（②）**：`/instances/:id`——云商/区域/规格/单价/累计费用/存活时长卡片、云侧实时状态（provider.observe：状态/内外网 IP/中断计划）、租约信息、操作区（释放/网页终端/公网放行）；云资源、概览/拓扑/节点的运行实例区、出口与链路、全局搜索中的实例 ID 均为可点击链接。**已解决（2026-09-29，sshd -ddd 服务端日志定位）**：此前所有 SSH 失败的根因是 **Alpine 镜像默认锁定 root 账户**（/etc/shadow 为 `root:!:`）——OpenSSH 对锁定账户拒绝公钥认证并在日志报 `invalid user`（表现为"密钥全被拒但 authorized_keys/权限/配置全部正确"的假象）。修复：bootstrap 与镜像构建脚本均执行 `sed -i "s/^root:!/root:*/" /etc/shadow`（`*`= 无密码但未锁定：公钥可用、密码登录依然不可能）。实测：web-ssh 密钥 roundtrip OK，网页终端全链路（ttyd 槽位 → VPC 内网 → break-glass 端口 → shell）打通
- **出口与链路页（②）**：出口服务器（47.79.240.83/172.17.0.62）、gost 代理状态探测、运行中 worker 列表、三条链路说明（gRPC 内网/代理出网/终端中转）
- **镜像详情页（③）**：/images/:id 展示 revision 元数据、镜像映射、构建流程（instance:/bake:/manual）、关联构建记录；软件清单约定 `/etc/ecf-image-manifest.txt`（一键构建脚本写入）
- **拓扑重画（④）**：数据驱动泳道（入口→控制面→计算→网络→存储），实时固定池/弹性实例节点上图，替换原手绘 SVG
- **存储页（⑤）**：/var/lib/ecf/storage 的 jobs/evidence 目录统计（产物/日志/源码/证据大小与文件数）

## Worker 网络架构（2026-09-28，全内网化）

> **v0.3 更新（2026-10-01）**：Job 级出网策略不再仅靠"共享 gost 代理 + SG 零入站"的
> 部署约定——v0.3 为每个 Job 施加真实 netns 硬门（默认拒绝、metadata 端点不可覆盖
> 丢弃、per-job scoped 代理为唯一外部出口、admission 现时性、watchdog fail-closed），
> 已在真实 Aliyun worker 双实例验证（`verify/v0.3-n002/` 22/22 x2；VAL002 29/29 x2）。
> 本节描述的 gost 共享代理是 2026-09 生产部署（47.79.240.83）的既有形态；本仓库
> 的 v0.3 候选 `bd4237f` 的验证均在验证实例上完成，没有 v0.3 候选已部署到该生产
> 服务器的记录。

**Worker 无公网 IP**（`network.publicIp=false`），与 woodpecker 服务器同 VPC（默认 VPC `172.16.0.0/12`，服务器内网 `172.17.0.62`）：

- **gRPC**：`woodpecker.agentServerUrl=172.17.0.62:9000`（内网直连，不经公网）
- **公网访问**（git clone 私库/npm/pypi/go mod）：经服务器上的 **gost 正向代理**（`ecf-proxy.service`，监听 `172.17.0.62:3128` 仅内网；公网 3128 被 SG 阻断已验证）。代理通过 `woodpecker.env` 注入 worker 的 `http_proxy/https_proxy/no_proxy`（`no_proxy=172.16.0.0/12,100.100.100.200` 保证内网/metadata 直连），agent 与 step 环境继承
- **流量账**：worker 无公网 IP → 零公网流量费；下载（npm/git/pip，占绝对大头）= 服务器**入向**（阿里云入向免费）+ VPC 内网转发（免费）→ **0 成本**；服务器出向（计费，PayByTraffic 10Mbps）只增加 step 上行/git 请求（每 pipeline KB-MB 级）。**注意：服务器本身是按流量计费（PayByTraffic）**——"0 流量费"实际是"出向流量极小近似 0"，下载入向天然免费，此架构不会显著增加服务器出账
- DNS：VPC 内网 DNS（100.100.2.136/138，DHCP 下发）解析公网域名
- 实证：spotpick #9 / tally #10 / domain-harness #625（node/go/python 三项目）在无公网 worker + 内网 gRPC + 代理下载下全部 success；idle 回收与云上零残留正常

## 自定义镜像（kaicreator builder 体系，2026-09-27/28）

**当前生效（终态架构）**：`ecf-alpine-local-3g-v3`（`m-t4n8h0sutbxkv2upz05f`，**3GiB**，UEFI）——**无 docker**：Alpine 3.21 官方 cloud UEFI 底 + **工具链直装宿主机**（node 24 官方 musl 构建 + go 1.26 + python3 + git/git-lfs + g++/make + pnpm）+ woodpecker-agent 二进制（OpenRC 宿主服务，`WOODPECKER_BACKEND=local`，由 `woodpecker.env` 下发）+ **plugin-git 2.10.1 宿主二进制**（local clone 用服务器级默认路径）+ dhcp 网络 + root 公钥。构建脚本 `scripts/inject-alpine-local.sh`。

**架构（VM 即沙箱）**：一台短命 spot VM = 一个 agent = local backend。step 直接跑在宿主机（无 docker 引擎/无容器/无 socket）；VM 及其系统盘随 lease 释放销毁（构建垃圾不积累）。workflow 语义回到 local 形态：`labels: {backend: local}` + `image: bash` + 标准 clone（server 级 plugin-git 路径）。**服务器本机 agent 也加了 label `{"backend":"host"}`**（DB 直改）——woodpecker 3.18 语义是无 label 的 agent 接收一切，必须双向打 label 才能路由隔离。

**为什么没有动态数据盘**：数据盘与系统盘同价（ESSD ~¥0.00056/GB/h）且最小 20GB（¥0.0112/h > 整个 3GB 系统盘 6 倍）；短命 worker 的系统盘本来就随实例销毁，"用完即弃"语义已天然满足。构建空间 = 3GB 盘的 ~1.9GB 空闲（大缓存项目可再评估 `cloud` 普通盘数据盘）。

**成本（新加坡 e-c1m2.large spot）**：实例 ¥0.028/h + 系统 3GB ¥0.0017/h = **¥0.0297/h**（24GB docker 版为 ¥0.0414/h，**-28%**；较初始 24GB 方案累计降 28%，另省 docker 引擎 ~150MB 内存与容器启动开销）。qcow2 源 355MB 存 OSS。

**v3 联调踩坑**（都已固化）：① 渲染数组两行注释缺 `#` 前缀 → user-data 秒挂（教训：**部署前 `bash -n` 渲染输出**，已纳入流程）；② 注入 heredoc 里 `${SSH_PUBKEY}` 未转义被外层 word-split → authorized_keys 只剩 "ssh-ed25519"（v2 修复）；③ local clone 需要 `git-lfs`（v3 修复）；④ 无 docker 镜像上旧 bootstrap 的 apt/docker 检查先执行 → 重构为预置 agent 分支先行；⑤ woodpecker 3.18 无 label agent 接收一切（见上）。

**镜像存储（2026-09-28 清理后）**：账号内仅存 2 镜像 + 2 快照——`ecf-alpine-local-3g-v3`（3GiB，生效中）与用户自有 `Woodpecker_3.18.1`（20GiB）；OSS 桶 `spotpick-ecf-img` 仅保留当前镜像源 `ecf-alpine-local.qcow2`（373MB）。历史版本（24GB docker 版、5GB alpine docker 版及其全部孤儿快照、过时 qcow2）已清理。

**实证（2026-09-28）**：spotpick #8（python 23 tests）、tally #10（go build+test）、domain-harness #622（node npm ci+build+lint+typecheck+9 tests）全部在 3GB 无 docker local worker 上 success；空闲自动回收、agent 记录自动删、云上零残留。

**Workflow 用法**（kaicreator-mm 各项目；tally/spotpick/domain-harness 三项目真实流水线实证 2026-09-28）：

```yaml
labels:            # 只派给 ECF 弹性 docker agent（本机 local agent 不抢）
  backend: docker
# 私库标准 clone（3.18 语法：clone 是 container 列表；netrc 凭证自动注入 clone step）
clone:
  - name: git
    image: woodpeckerci/plugin-git:2.10.1   # 已预拉
    pull: false
    settings:
      depth: 1
steps:
  - name: verify
    image: kaicreator/builder:1.0   # node24+go1.26+python3.14+git 全家桶，已烘焙在 worker 上
    pull: false                     # 3.18 里是 bool！本地命中不拉取
```

- **私库认证**：3.18 的普通 step env 里没有 `CI_NETRC_*`（手动 `git fetch` 私库会要求交互输凭证而失败）——私库一律用上面的标准 clone 写法（凭证只注入 clone step）
- 公开仓库可以 `skip_clone: true` + 手动 fetch（domain-harness 旧写法），但推荐统一标准 clone
- 本机 agent（local backend）把 `image:` 当宿主机可执行文件——两种 backend 不能共用同一 workflow，用 `labels: backend: docker` 路由隔离（弹性 agent 由 `woodpecker.env.WOODPECKER_AGENT_LABELS=backend=docker` 注入）
- 服务器环境实测：git 2.43 与 plugin-git 2.10.1 均在位；`git: not found` 的真因是 step 容器（如 `image: bash`）不含 git
- break-glass SSH：lease 决定 20000-40000 高位端口（Ubuntu 24.04 需 `restart ssh.socket`，已修进 bootstrap）；`ecf-worker` SG 已放行该区间（来源 45.192.138.169/32，IP 轮换后需更新规则）
- 真实项目实证（2026-09-28，生产服务器 + 弹性 worker + builder 镜像）：
  - node：domain-harness #609/#610/#611 success（npm ci + build + lint + typecheck + 9 tests；#611 为用户日常推送的真实流量）
  - go：tally #5 success（私库 clone + go build + 项目全套 go test，2m24s）
  - python：spotpick #1 success（私库 clone + pip install aliyun extra + 23 tests）
  - 每轮空闲自动回收：lease 释放 + VM 删除 + wp agent 记录自动删除，云上零残留

## 成本护栏

- V2 验证：最小规格 Spot、TTL ≤ 60 分钟（阿里云 AutoReleaseTime ≥ now+30min 为 API 下限）、验证后立即 release + 二次 release 幂等断言 + `verify cleanup` 兜底
- 所有租赁实例带 `ecf:managed=true` + `ecf:deployment` + `ecf:lease` + `ecf:expires_at` 标签

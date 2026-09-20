# ECF 云基础设施清单（live inventory）

> 验证/运行期间创建的真实云资源登记处。**基础设施资源不打 `ecf:managed` 标签**（Sweeper 永不触碰）；
> 租赁资源（实例）由标签 + TTL + Sweeper 三重回收。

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

- 地址：`45.192.138.83`（SSH root）
- 状态：**防火墙未放行本机出口 IP 45.192.138.220**（ping 通、TCP 全端口超时）——等待放行后部署验证
- 本机出口 IP 可能轮换（历史经验），失联时重新检测：`curl ifconfig.me/ip`

## 成本护栏

- V2 验证：最小规格 Spot、TTL ≤ 60 分钟（阿里云 AutoReleaseTime ≥ now+30min 为 API 下限）、验证后立即 release + 二次 release 幂等断言 + `verify cleanup` 兜底
- 所有租赁实例带 `ecf:managed=true` + `ecf:deployment` + `ecf:lease` + `ecf:expires_at` 标签

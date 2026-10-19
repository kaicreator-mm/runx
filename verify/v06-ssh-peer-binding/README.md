# v0.6 SSH S3 — 真实 Linux 对等方绑定 E3

验证 SSH Gateway 授权 socket 的 `verifyUnixPeer` 生产级 Linux 适配
(`packages/cli/src/v06-ssh-peer-credentials-linux.ts`) 的可信绑定链:

```
SO_PEERCRED(内核, 活 UDS) → /proc/<pid>/cgroup(内核) → systemctl InvocationID/ControlGroup
```

全程无 mock 身份源、无客户端自报 PID、无模拟凭据:

- 正腿:客户端进程由 `systemd-run --user --unit runx-ssh@<id>.service` 真实拉起,
  经真实 UDS 发起一次 AuthorizedKeysCommand 查询;服务端用生产适配器 + 真实
  S3 fencer(attestation 走真实 `systemctl --user show`)完成绑定后才签发
  permitopen keyline;随后对真实(已退出)的 invocation 走 fenceGrant 撤收路径。
- 负腿:同一请求由不属任何 runx-ssh@ 单元的普通进程发起,必须返回空行且不产生绑定。

## 前置条件

Linux + `/usr/bin/python3` + 运行中的 systemd **用户**管理器
(`systemctl --user is-system-running` == `running`);无需 root。
生产形态使用系统管理器(适配器默认不带 `--user`),本证据为免 root
选取用户管理器,内核侧 SO_PEERCRED/cgroup 语义完全一致。

## 运行

在装好依赖的仓库检出内:

```bash
node verify/v0.6-ssh-peer-binding/e3-peer-binding.mts
```

退出码 0 = PASS。每步事件增量写入 `events.ndjson`,汇总写 `e3-result.json`
(两者均为本目录受版本管理的实跑证据)。

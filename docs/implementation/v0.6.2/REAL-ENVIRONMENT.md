# runx v0.6.2 — real-environment validation record

Status: authorized real-environment validation completed on **2026-10-25**. These are environment-specific results, not a production qualification or RELEASE verdict.

## Exact tuple

- Product code: `7399c3323609207c3b7119945ca373683325336c` on the `version/v0.6.2` integration line. Later documentation-only commits do not change the exercised product code.
- Clouds: Aliyun `ap-southeast-1`; Tencent `ap-singapore`.
- Instances: x86_64 spot, public Ubuntu 24.04 images, guest Node `v24.21.0`.
- Network: run-scoped VPC/subnet/security groups. Management SSH was source-restricted; only the explicitly tested SSH Gateway and managed-ingress ports were opened.
- Credentials were read only from environment variables. This record intentionally omits credentials, controller/public IPs, instance IDs and private keys.

## Provider acquisition and recovery results

| Provider / candidate | Result | Verified scope | Limitation |
| --- | --- | --- | --- |
| Aliyun `ecs.c7.large` @ `ap-southeast-1c` | **PARTIAL PASS** | After the balance blocker was resolved, production dry-run and actual `SPOTPAID` acquire succeeded. Guest Node/atomic heartbeat/systemd exact-fence passed; replay returned `already_exists` for the same instance even while new stock was unavailable; AutoReleaseTime renewal was verified; provider release and exact-name zero-residue census completed. | The successful path found two provider defects fixed in `1d7b077`: stock-refused dry-run now reconciles exact existing ownership before failing, and minute-precision cloud `AutoReleaseTime` is normalized to seconds for the contracts schema. Full deployment is not qualified by this bounded E3. |
| Tencent `BF1.MEDIUM4` @ `ap-singapore-1` | **PARTIAL PASS** | Production-provider acquire + `running` observation + `SPOTPAID`; same-ID idempotent replay; guest Node, atomic heartbeat and exact systemd victim fence with bystander preserved; provider release and zero-residue census. | ActionTimer renewal returned explicit `unsupported` for this instance type. The independent local-reaper/Sweeper fallback was subsequently proven and is recorded below. |
| Tencent `SA2.MEDIUM4` @ `ap-singapore-1` | **PARTIAL PASS** | Same provider/guest/replay/release scope as BF1; final zero-residue census. | ActionTimer renewal also returned explicit `unsupported`; no provider-renewal PASS is claimed. |
| Tencent ActionTimer-unsupported fallback | **PASS** | Real `renewDue` drove `local_reaper`; the production `Sweeper.tick` then released the expired lease and the provider resource. A false-success defect found by this path was fixed: failed releases are no longer appended to `expiredReleased`; the regression keeps the lease `Releasing` and records an error. | This qualifies the fallback path, not ActionTimer support on those instance families. |

The guest tests used real systemd units and real shell heartbeat writes, not fake systemd or fake cloud. Provider calls used the production Provider implementations and actual cloud resources, not mocks.

## v0.6.2 closure validation

| Area | Result | Real evidence and scope |
| --- | --- | --- |
| Production Woodpecker AC9 | **PASS — 7/7** | Real Gitea + Woodpecker 3.18.1 + CP + fixed-pool node agent + autoscaler. The launcher assignment carried a real CP gate intent and crossed netns/nft, DNS readiness and persisted watchdog-heartbeat admission before a real workflow succeeded. Idle release returned the lease and all pool capacity; agent containers were removed. The harness no longer accepts a historical ungated run as proof. |
| Privileged SSH Gateway and watchdog | **PASS** | Real systemd `Accept=yes` `sshd -i`, UDS `SO_PEERCRED` peer binding, actual Gateway host-key fingerprint pinning, and two independently keyed sessions. Revoking the victim returned `REVOKED + FENCED`; the victim died while the bystander stayed live. A second grant re-admitted the victim. After parent SIGKILL, the independent watchdog emitted an `ipc-lost` receipt with both expected grants `FENCED + verified`, `verified_kills=2`, and zero remaining/unconfirmed bindings. No active units, port 2222 listener, accounts or test artifacts remained. |
| Two-physical-host NFS fence | **PASS — O1..O7** | WSL Worker A and an independently booted Aliyun `ecs.e-c1m2.large` Host B in Singapore, with distinct kernel releases, boot IDs and machine IDs. Initial real NFSv4.1 RW mount and committed write; product admission withheld B before fencing; server-side CLIENT narrowing plus ganesha restart physically denied A's old-mount writes and fresh remount with zero authoritative stale files; B then read the byte-identical checkpoint and wrote successfully. RO and stale/foreign/wrong-lease negatives also passed. Local and server surfaces were cleaned. |
| Managed public ingress/EIP | **PASS — H1..H9 plus replacement** | Operator-managed frp 0.61.2 on the same Singapore VM, a public IP-backed `sslip.io` hostname, real product ingress guard/currentness/provider boundaries, and loopback-only workers. Public requests passed with per-request currentness and policy denial; a live SSE stream was cut on rollover. Valid-credential DELETE returned provider 405 and product `WITHDRAW_UNCERTAIN` while the tunnel remained up; real withdrawal killed the old endpoint; replacement became READY; CP outage denied; provider outage/restore recovered; direct worker bypass failed. |
| Host-route qualification | **PASS (bounded prior evidence)** | The existing dedicated cell-host route harness covers real mount/readback, separate context/policy identity, metadata denial, proxy-down fail-closed and measured internal/external bytes. The new two-host NFS run independently re-proved the mutable-backend fence and data-integrity paths on the current candidate. |

## Defects found by the closure E3 and fixed

- **Sweeper false success:** an expired lease was counted as released even when provider release failed. Fixed with a regression that requires a successful release result before `expiredReleased` is appended.
- **Woodpecker/gated deployment mismatch:** the AC9 harness supplied no CP gate intent and the CLI dropped the autoscaler's supported `egressClass`. The harness now provisions the real gate, DNS and heartbeat prerequisites, and CLI pass-through is covered by config regression plus the real AC9 run.
- **SSH terminal-state liveness:** `createV06LinuxSshSystemdOperator` treated `failed + empty cgroup` as live forever, so a real revoked `sshd -i` session could only report `UNKNOWN`. `failed`/`dead` with no cgroup are now terminal; malformed states or any remaining cgroup still fail closed. Unit regressions cover both directions and the real revoke now returns `FENCED`.

## Honest limitations / NOT_RUN

- The managed-ingress result uses **frp as an operator-managed equivalent provider**, not Cloudflare. Public magic DNS mapped the program-owned public IP for the test window; account-level DNS zone CRUD and Cloudflare-specific APIs were **NOT_RUN**.
- Full production RELEASE qualification, multi-region production deployment, every provider/instance-family combination, and every possible Cell host-route topology or cloud network configuration remain out of scope for this bounded E3.
- Deterministic Linux/Windows gates and the real-environment results are separate evidence classes. Neither is silently substituted for the other.

## Resource cleanup

All provider resource sets, including the final Singapore closure VM, ended with **zero instances, keypairs, security groups, subnets, VPCs and managed resources** in the final census. Cleanup included dependency-convergence retries and exact-name/ID checks; the final local state also has a null instance ID. No other tenants' resources were deleted.

Local NFS, SSH and ingress surfaces were independently checked after their runs: no test containers/networks, active `runx-ssh` units, gateway listener, frpc/frps, temporary worker listeners or export directories remained. Shared development services were left intact; a SeaweedFS container that was already stopped before this work was not treated as a casualty of these runs.

Evidence is retained locally with the controller's E3 logs and incremental event streams. This file is the repository-safe summary; it does not publish raw cloud responses or sensitive environment data.

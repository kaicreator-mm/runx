# runx v0.6.2 — real-environment validation record

Status: authorized Singapore spot E3 completed on **2026-10-25**. This is an environment-specific result, not a production qualification or RELEASE verdict.

## Exact tuple

- Source: `0af53e7164c6632d97a680b6b9717a78e8559abc` plus the Aliyun replay fix `1d7b0778a2da46e9fefae2208ad393272d991188` (`version/v0.6.2`).
- Clouds: Aliyun `ap-southeast-1`; Tencent `ap-singapore`.
- Instances: x86_64 spot, public Ubuntu 24.04 images, guest Node `v24.21.0`.
- Network: dedicated VPC/subnet/security groups; SSH restricted to the controller egress `/32`. No public SSH Gateway or EIP composition was enabled.
- Credentials were read only from environment variables. This record intentionally omits credentials, controller IPs, instance IDs and private keys.

## Results by provider

| Provider / candidate | Result | Verified scope | Limitation |
| --- | --- | --- | --- |
| Aliyun `ecs.c7.large` @ `ap-southeast-1c` | **PARTIAL PASS** | After the balance blocker was resolved, production dry-run and actual `SPOTPAID` acquire succeeded. Guest Node/atomic heartbeat/systemd exact-fence passed; replay returned `already_exists` for the same instance even while new stock was unavailable; AutoReleaseTime renewal was verified; provider release and exact-name zero-residue census completed. | The successful path found two provider defects fixed in `1d7b077`: stock-refused dry-run now reconciles exact existing ownership before failing, and minute-precision cloud `AutoReleaseTime` is normalized to seconds for the contracts schema. Full deployment is not qualified by this bounded E3. |
| Tencent `BF1.MEDIUM4` @ `ap-singapore-1` | **PARTIAL PASS** | Production-provider acquire + `running` observation + `SPOTPAID`; same-ID idempotent replay; guest Node, atomic heartbeat and exact systemd victim fence with bystander preserved; provider release and zero-residue census. | ActionTimer renewal returned explicit `unsupported` for this instance type. The sweeper/reaper fallback was not independently qualified. |
| Tencent `SA2.MEDIUM4` @ `ap-singapore-1` | **PARTIAL PASS** | Same provider/guest/replay/release scope as BF1; final zero-residue census. | ActionTimer renewal also returned explicit `unsupported`; no renewal PASS is claimed. |

The guest tests used real systemd units and real shell heartbeat writes, not fake systemd or fake cloud. The provider calls used the production Provider implementations and actual cloud resources, not mocks.

## Remaining NOT_RUN / BLOCKED

- Full CP/Scheduler/AcquireCoordinator deployment and production Woodpecker fleet.
- Public ingress/EIP and public SSH Gateway live-session composition.
- Multi-host NFS/host-route and the privileged `Accept=yes` + UDS `SO_PEERCRED` end-to-end SSH chain.
- Independent qualification of the sweeper/reaper fallback for ActionTimer-unsupported instances.
- Production RELEASE qualification. All of these remain separate from the deterministic source gates and this bounded E3.

## Resource cleanup

All three resource sets ended with **zero instances, keypairs, security groups, subnets, VPCs and managed resources**. Cleanup included dependency-convergence retries and exact-name/ID checks; no other tenants' resources were deleted. Provider TTL/deadman intent was set for every instance, while ActionTimer-unsupported outcomes are reported explicitly rather than hidden.

Evidence is retained locally with the controller's E3 logs and incremental event streams. This file is the repository-safe summary; it does not publish raw cloud responses or sensitive environment data.

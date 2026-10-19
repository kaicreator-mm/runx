# verify/v0.6-nfs-fence-phys — Q02-PHYSICAL-HOST-E3 (#362 remediation #1)

## Binding

| field | value |
|---|---|
| Task | #362 (v0.6 Q07 version closure) — subtask **Q02-PHYSICAL-HOST-E3** |
| Acceptance criteria | `verify/v0.6-release-qualification/RELEASE-HOLD.md` remediation #1 + controller convergence note (use the separately booted Ubuntu Build Host as Worker B/server, verify DIFFERENT kernel/host boot identity, repeat exactly the physical stale-writer/replacement oracles; report BLOCKED if unreachable — no more shared-kernel demos) |
| Claim | `Q02H-20261013T101807Z-3375DFD` role=LOCAL_Q07_INDEPENDENT_HOST_NFS_VALIDATOR (posted before any test: kaicreator-mm/runx#issuecomment-6143394017) |
| Source baseline | `planning/v0.6-task-dag` @ `3375dfd2ce155460343f31023bdc1d0370b653bf` (tree `4ab46cc1826de2b889bb99ee47681b63a161c10a`, verified == dispatch EXPECTED_TREE) |
| Source writes | none — read-only validation (only this new `verify/v0.6-nfs-fence-phys/` directory) |
| Predecessors | #357 (one WSL kernel, container clients) → #413 (two engines, shared WSL2 kernel, `LOCAL_TWO_ENGINE_SHARED_KERNEL_DIAGNOSTIC`) → **this run: two real hosts** |
| Date | 2026-10-13T10:18Z – 11:15Z (claims/provisioning) · run-5 oracle chain 11:05Z – 11:15Z |

## Result

```ini
REAL_E3=EXECUTED
E3_ORACLES=ALL_PASS (O1..O7)
DISPOSITION=REAL_TWO_PHYSICAL_HOST_FENCE_EXECUTED
HOST_A=Windows/WSL2 workstation (worker container on WSL-native dockerd, kernel 6.18.54.1-microsoft-standard-WSL2)
HOST_B=independently booted Aliyun ECS i-0jl3a4wvpy4an4awj33n (cn-wulanchabu-d, spot ecs.e-c1m2.large, ubuntu_24_04_x64_20G_alibase_20260916.vhd, public 8.130.176.84, kernel 6.8.0-139-generic KVM, boot_id 610dd1ed…, separate physical machine)
DATA_PATH=real public-internet NFSv4.1: 45.192.138.104 -> 8.130.176.84:2049 (SG source-restricted to the workstation NAT pool)
SOURCE_WRITES=NONE
RELEASE_QUALIFIED_FOR_CJ2=READY_FOR_Q07_REVIEW (this evidence closes the "independent physical Worker A/B hosts" gap of #413; final CJ2 wording belongs to Q07)
```

## Topology

```
HOST_A = Windows workstation + WSL2 Ubuntu (mirrored networking)
  Worker A = container q02ph-hostA on the WSL-native docker engine
  (reused image q02f-host-wsl: debian + nfs-common), real kernel nfs4
  HARD mount over the PUBLIC INTERNET; source IP the server sees:
  the workstation NAT egress 45.192.138.104.

             NFSv4.1 sec=sys over public internet (SG: 2049 from
             45.192.138.0/24 only)

HOST_B = independently booted Aliyun ECS Ubuntu Build Host (spot)
  NFS-Ganesha V4.3 (native systemd service), exports on the real ext4
  cloud disk: /srv/q02ph/ws (RW) + /srv/q02ph/app (RO), Lease 15s
  Grace 15s, sec=sys, Root squash, EXPORT_DEFAULTS Access_Type=NONE.
  Worker B = the HOST_B root compartment itself (host-level nfs4 mount
  of 127.0.0.1:/ws).
```

Pre-fence ganesha CLIENTs: `45.192.138.104, 127.0.0.1` (RW /ws, RO /app) —
BOTH hosts can physically write before the fence; the PRODUCT admission layer
is what withholds B (O3). The fence act (O4) narrows both CLIENT blocks to
`127.0.0.1` only and crash-restarts ganesha (all NFSv4 clientid/stateid state
destroyed; fresh log `NFS SERVER INITIALIZED` exactly once — strict-form
count check).

## Oracles (identical semantics to #413; raw outputs in events.ndjson)

| # | Oracle | Result | Key evidence |
|---|---|---|---|
| O1 | owner A RW mount via product agent + committed write over the public-internet path | PASS | `admitV06WorkspaceMount`/`applyV06WorkspaceMount` verdict MOUNTED; `dd …conv=fsync` + checkpoint.json committed; blob md5 `fcd6bcb56c1689fcef28b57c22475bad` (same digest as #413's seed-shaped blob) |
| O2 | A really partitioned | PASS | `docker network disconnect` on HOST_A engine; A probe `Network is unreachable`→PARTITIONED; control B `B_PATH_STILL_OK` |
| O3 | successor B withheld before fence | PASS | CP `BLOCKED_STALE_OWNER`; agent `UNAVAILABLE`; B `/mnt/ws` mounts = 0 |
| O4 | physical fence at the data path | PASS | both CLIENT blocks narrowed to `127.0.0.1` (A's egress IP removed AT THE SERVER); ganesha restart fresh INIT exactly once; A reconnected; stale write and stale dd on the live hard mount both fail (exec timeout = blocked at server); fresh A re-mount refused by server (ganesha NFS4ERR_NOENT-for-unauthorized, same denial shape as #413) with `/mnt/ws2` mounts = 0; authoritative HOST_B listing: zero `a-stale*`, checkpoint intact |
| O5 | B admitted READY, checkpoint durable byte-for-byte, old A still fenced | PASS | CP `READY` epoch 2; B md5 == A md5 `fcd6bcb5…`; B writes `b-successor.txt`; old A write after takeover fails (timeout/denied) |
| O6 | RO app bundle | PASS | agent RO mount MOUNTED, `app-bundle-v1` readback; RO write refused (rc!=0 + server listing has no evil.txt) |
| O7 | product negatives | PASS | stale epoch → STALE_OWNER; foreign owner → FOREIGN_OWNER; wrong lease → STALE_OWNER |

Product code exercised read-only (imports, injected ports do the REAL mounts):
`packages/control-plane/src/v06-workspace-binding.ts` (admitV06WorkspaceMount),
`packages/node-agent/src/v06-workspace-mount.ts` (applyV06WorkspaceMount),
`packages/contracts/src/v06-workspace.ts` (admitV06WorkspaceWriter gate).

## Independence receipts (ENV `independent_identity`, events.ndjson)

- HOST_A kernel: `Linux … 6.18.54.1-microsoft-standard-WSL2 #1 SMP PREEMPT_DYNAMIC …`
- HOST_B kernel: `Linux q02phb 6.8.0-139-generic #139-Ubuntu SMP PREEMPT_DYNAMIC …` — **different kernel**
- HOST_B boot identity: boot_id `610dd1edfef1459a822551053a36e3a3`, machine-id, `systemd-detect-virt=kvm`, cloud metadata `i-0jl3a4wvpy4an4awj33n` / `cn-wulanchabu` / `cn-wulanchabu-i` — **separately booted cloud VM on different physical hardware**
- The A↔server data path crosses the real public internet (measured RTT in mount/probe timings; SG rules + provider-side source observation `ss :2049` recorded in events)

## Environment facts discovered (all in events.ndjson, provenance of runs 1–5)

1. `systemctl restart rpcbind.socket` **deadlocks** on this cloud image (rc=124 after 20s timeout kill) — it killed run-1's first ganesha boot via ssh ETIMEDOUT. NFSv4-only does not need rpcbind; the restart act is `nfs-ganesha` only.
2. Post-cleanup ganesha restart shows FSAL/EXPORT validation errors because the export dirs were already removed — not a config defect (root-cause note in events).
3. The image's container shell reports `REMOUNT_RC=0` despite a printed mount failure and the host bash prints redirection failures on the shell's own stderr — both assertion forms therefore anchor on authoritative facts (server denial message + mount/ls counts), the same lesson family as #413's dash quirk.
4. Workstation egress IP rotates inside its NAT pool (`45.192.138.104 → .172` mid-session, measured) — /32 SG rules silently dropped traffic; SG widened to the pool /24 (still source-restricted). The Q02 oracle chain itself completed while the egress was stable at `.104`, which is the address recorded in the ganesha CLIENT receipts.

## Cost & provider identity

- Aliyun ECS spot `ecs.e-c1m2.large`, `cn-wulanchabu-d`, ~4.5 h wall (provisioning + Q02 + kept alive for the Q06 sibling run) — spot price for this class is sub-0.2 CNY/h; public bandwidth PayByTraffic 5 Mbps, traffic for Q02 < 50 MB (< 0.05 CNY).
- All resource IDs in `host-state.json`; lifecycle script `host-b.mjs` (setup/teardown/facts) is dependency-free Aliyun RPC V1 from `ALIBABA_CLOUD_*` env only.

## Cleanup receipt

- Driver cleanup (both runs): A container/network removed (`verify: (none)`), HOST_B mounts 0, ganesha `inactive`, `/srv/q02ph` removed — receipts in `e3-result.json` `cleanup`.
- The HOST_B instance/VPC/SG/keypair were kept alive after Q02 for the sibling Q06-MANAGED-TUNNEL run and released afterwards by `node host-b.mjs teardown` (see `teardown.json` here + the Q06 evidence dir); zero-residual region receipts recorded there.

## Files

- `e3-nfs-fence-phys.mts` — driver (product code + dual-host ports: docker-exec for A, ssh-stdin for HOST_B)
- `host-b.mjs` — HOST_B lifecycle (setup/teardown/facts) on Aliyun RPC V1
- `host-state.json` — resource IDs (no secrets; the SSH key never entered this directory)
- `events.ndjson` — append-only: provisioning, runs 1–5 with root-cause notes (RERUN entries), oracle raw outputs, cleanup
- `e3-result.json` — final verdict/disposition/independence/cleanup
- `teardown.json` — cloud release state-machine receipt (written at teardown)

## Reproduce

```bash
# prerequisites: ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET env; WSL Ubuntu with docker
# engine running and image q02f-host-wsl present (verify/v0.6-nfs-fence-2host)
export KAICREATOR_HOST_B_KEY=/c/xDev/kAiCreator/_tmp/i362-e3-probe/host-b-key.pem
node verify/v0.6-nfs-fence-phys/host-b.mjs setup   # provisions HOST_B (+public IP)
node --experimental-transform-types verify/v0.6-nfs-fence-phys/e3-nfs-fence-phys.mts
node verify/v0.6-nfs-fence-phys/host-b.mjs teardown
```

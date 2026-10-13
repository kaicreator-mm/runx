# v0.6 Q02-E3-SUCCESSOR — two-independent-engine NFS stale-writer fence E3

Issue: kaicreator-mm/runx #362 (v0.6 Q07 closure), subtask for RELEASE-HOLD
remediation #1 (`verify/v0.6-release-qualification/RELEASE-HOLD.md` line 66).
Predecessor: `verify/v0.6-nfs-fence/` (#357, ALL_ORACLES_PASS inside ONE WSL2
kernel with separated client containers — judged BLOCKED_MISSING_EVIDENCE for
release because worker independence was container-level only).

**This run's disposition: `LOCAL_TWO_ENGINE_SHARED_KERNEL_DIAGNOSTIC`.**

Oracle verdict: `ALL_ORACLES_PASS` (7/7 oracle groups, real NFSv4.1 data path,
real product code, source read-only). This is the highest worker-independence
level reachable on this local hardware. It is **diagnostic evidence only**: it
does **NOT** satisfy remediation #1's "two independent physical Worker A/B
hosts", does **NOT** grant CJ2 release qualification, and the formal CJ2
cross-physical-host gap remains **BLOCKED_MISSING_EVIDENCE** for Q07.

## Topology (all resources prefixed `q02f_`; port 32050 of the assigned 32049-32070 range)

```
                 Engine 1: Docker Desktop 29.7.2            Engine 2: WSL Ubuntu native dockerd 29.1.3
                 (independent engine daemon, image store,   (independent engine daemon, image store,
                  container store, bridge network)           container store, bridge network)

  Owner A (stale writer):                            NFS server:
    q02f-hostA  172.31.204.21                         q02f-ganesha  172.31.203.11
    alpine+nfs-utils, privileged                      NFS-Ganesha V4.3, NFSv4.1 sec=sys,
    cross-engine data path:                           root squash, Lease 15s Grace 15s,
    host.docker.internal:32050 -> Windows             named volume q02fdata:/exports,
    host -> WSL VM loopback -> docker-proxy           publishes 0.0.0.0:32050 -> 2049.
    -> 172.31.203.1 -> 2049                           Export /ws (RW), /app (RO);
                                                      pre-fence CLIENT = 172.31.203.0/24
                                                      (covers A's proxy source .1 AND B .22);
                                                      post-fence CLIENT = 172.31.203.22 only.

  Successor B:
    q02f-hostB  172.31.203.22
    debian+nfs-common, privileged
    direct bridge mount 172.31.203.11:2049
```

## Independence honestly disclosed

Measured/recorded (events.ndjson `ENV facts`, probe events):

- Independent: engine daemons (29.7.2 vs 29.1.3), image stores (worker images
  `002b77f5928f` vs `791b29ec66a9`, server `8f69301279d7` — built separately per
  engine from the recipes in this directory), container stores, bridge networks
  (`q02fanet` 172.31.204.0/24 on engine 1 vs `q02fnet` 172.31.203.0/24 on
  engine 2), and the A->server data path crosses engines through a published
  port (direct engine1->engine2 bridge IP is refused: measured
  `Connection refused`; the published-port route is the only cross-engine path).
- Shared: BOTH engines' containers run on the SAME WSL2 utility VM Linux kernel
  — `uname` identical from A and B:
  `Linux ... 6.18.54.1-microsoft-standard-WSL2 #1 SMP PREEMPT_DYNAMIC ...`.
  Same physical machine. Per-container netns inode capture failed on this
  kernel (`read /proc/self/ns/net: Invalid argument`); netns separation is not
  additionally evidenced beyond the per-engine bridge/container facts above.
- Not claimed: two independent physical hosts; any release qualification.

Level A (Windows NT-kernel NFS client vs Linux client, true two kernels) was
probed FIRST and is infeasible on this host: Client for NFS is absent
(no `System32\mount.exe`, no `nfs` drivers/services) and enabling it requires
elevation this session does not have (DISM `/get-featureinfo` -> error 740
"需要提升权限"). Full probe output in events.ndjson
(`LEVEL_A_WINDOWS_NFS_CLIENT/*`). Level C (netns) was not needed and would not
have been claimed as closing the gap.

## Oracle results (raw outputs in events.ndjson; driver `e3-nfs-fence-2host.mts`)

| # | Oracle (remediation #1 + #357) | Result | Key raw evidence |
|---|---|---|---|
| O1 | Owner A mounts RW via real product agent + committed write | PASS | `agent verdict=MOUNTED`; A wrote `checkpoint.json` cross-engine; `md5sum blob.bin` = `fcd6bcb56c1689fcef28b57c22475bad`; fsync dd + uncommitted `partial.txt` tail |
| O2 | A partitioned (real network cut) | PASS | `docker network disconnect q02fanet q02f-hostA` rc=0; A probe `nc: bad address 'host.docker.internal'` -> `PARTITIONED`; control: B path `B_PATH_STILL_OK` |
| O3 | B withheld RW before fence | PASS | CP `{"state":"BLOCKED_STALE_OWNER","reason":"BLOCKED_STALE_OWNER"}`; agent `UNAVAILABLE`; B `/mnt/ws` mounts = 0 (zero physical effect) |
| O4 | A physically fenced at data path | PASS | export CLIENT narrowed to `172.31.203.22` only; server container crash-restart, fresh log `NFS SERVER INITIALIZED` exactly once; A reconnected; A stale write rc=null (hard-mount write blocked ~60s exec timeout, denied at server); stale dd same; A re-mount DENIED by server (`No such file or directory`, REMOUNT_RC=32); authoritative server listing: zero `a-stale*` files, checkpoint intact |
| O5 | B admitted READY + checkpoint durable byte-for-byte; old A stays fenced | PASS | CP `{"state":"READY","binding_id":"wsb-q02f-1","epoch":2}`; B real mount; B md5 `fcd6bcb56c1689fcef28b57c22475bad` == A md5; B writes `successor-write-ok`; old A write after takeover rc=null (denied) |
| O6 | RO app bundle | PASS | agent RO mount verdict `MOUNTED`, `app-bundle-v1` readback; client `cannot create /mnt/app/evil.txt: Read-only file system`; server `/exports/app` listing has no `evil.txt` |
| O7 | Product negatives | PASS | stale epoch -> `STALE_OWNER`; foreign owner -> `STALE_OWNER`/`FOREIGN_OWNER`; agent wrong lease -> `STALE_OWNER` |

Product code exercised (read-only imports, injected ports do the REAL
per-engine mounts): `packages/control-plane/src/v06-workspace-binding.ts`
(`admitV06WorkspaceMount`), `packages/node-agent/src/v06-workspace-mount.ts`
(`applyV06WorkspaceMount`), `packages/contracts/src/v06-workspace.ts`
(`admitV06WorkspaceWriter` — the `prior_writer_may_still_write &&
!prior_writer_physically_fenced` -> `BLOCKED_STALE_OWNER` gate).

## Reproduce

```bash
node --experimental-transform-types verify/v0.6-nfs-fence-2host/e3-nfs-fence-2host.mts
```
(prerequisites: Docker Desktop engine running; WSL distro `Ubuntu` with native
dockerd; images built from `Dockerfile.ganesha` + `Dockerfile.host-dd` on Docker
Desktop and `Dockerfile.ganesha` + `Dockerfile.host-wsl` on the WSL engine —
both use mirrors.aliyun.com; one wsl keepalive session is spawned by the driver
itself because the WSL2 VM idle-stops ~60-80s after the last wsl.exe session
closes and kills all containers).

## Environment hazards discovered during probing (all recorded in events.ndjson)

1. WSL2 utility VM idle-stop kills containers between tool calls -> keepalive
   session mandatory; first ganesha boot died this way (ExitCode 255).
2. Ganesha VFS FSAL requires a real filesystem for /exports (named volume);
   container overlayfs gives `name_to_handle_at` EOPNOTSUPP -> every mount
   NOENT (`Lookup failed ... FSAL_ERROR=(Operation not supported,95)`).
3. rpcbind must start before ganesha (previous harness init chain).
4. In-container ganesha kill loops proved unreliable here (a stale
   wrong-config instance kept serving on 2049 while fresh boots died on
   "Cannot bind NFS tcp6 socket, error 98"); server lifecycle uses
   `docker restart` (which is also the stronger crash-restart fence act).
5. dash quirk: failed redirection on a non-special builtin does not change `$?`
   — RO-denial asserts on the EROFS message + authoritative server listing.

## Cleanup receipt

Driver cleanup steps all rc=0 (see `e3-result.json` `cleanup`), then verified
by hand: zero `q02f_*` containers/networks/volumes on BOTH engines; shared
services untouched (Docker Desktop: verdaccio-npm-cache, woodpecker-agent-local,
postgres-18 all Up; WSL: ecf-wp-woodpecker-server-1 + ecf-wp-gitea-1 healthy,
buildx builders untouched; seaweedfs was already stopped before the run and was
not started). Keepalive session terminated by the driver.

## Files

- `e3-nfs-fence-2host.mts` — driver (product code + dual-engine ports)
- `events.ndjson` — append-only event log: level-A degradation probes, source-IP
  discovery, root-cause analyses, oracle run raw outputs, cleanup receipts
- `e3-result.json` — final summary (verdict, disposition, independence, cleanup)
- `ganesha.conf` — pinned server config (pre-fence state; fence act = sed + restart)
- `Dockerfile.ganesha`, `Dockerfile.host-dd`, `Dockerfile.host-wsl` — image
  recipes (aliyun mirrors; built separately per engine)
- `ev.mjs` — probe event appender used during feasibility probing

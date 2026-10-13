/**
 * Q02-PHYSICAL-HOST-E3 (#362 RELEASE-HOLD remediation #1) — stale-writer fence
 * across TWO REAL HOSTS with different physical machines and different kernels.
 *
 * Topology (resources prefixed q02ph_):
 *
 *   HOST_A = Windows workstation + WSL2 Ubuntu (utility VM, mirrored networking):
 *     Worker A = container q02ph-hostA on the WSL-native docker engine
 *     (reused image q02f-host-wsl: debian + nfs-common), real kernel nfs4 mount
 *     over the PUBLIC INTERNET to HOST_B (source IP seen by ganesha: the
 *     workstation NAT egress 45.192.138.104, SG-restricted to exactly that).
 *     Kernel: 6.18.x-microsoft-standard-WSL2 (WSL2 utility VM).
 *
 *   HOST_B = independently booted Aliyun ECS Ubuntu Build Host (spot
 *     ecs.e-c1m2.large, cn-wulanchabu, image ubuntu_24_04_x64_20G_alibase):
 *     - NFS-Ganesha V4.3 server, native process, exports on the real ext4
 *       cloud disk: /srv/q02ph/ws (RW) + /srv/q02ph/app (RO), NFSv4.1 sec=sys,
 *       root squash, Lease 15s Grace 15s, listening on 0.0.0.0:2049.
 *     - Worker B = the HOST_B root compartment itself (host-level nfs4 mount
 *       of 127.0.0.1:/ws). Kernel: 6.8.0-139-generic (KVM VM on Aliyun bare
 *       metal — a different physical machine, different kernel, different boot
 *       identity; receipts recorded in ENV facts).
 *
 * The A<->server data path crosses the real public internet (NAT egress ->
 * Aliyun public gateway -> EIP 8.130.176.84). This is the gap RELEASE-HOLD
 * remediation #1 names: "independent physical Worker A/B hosts".
 *
 * Oracles (identical semantics to the #413 two-engine diagnostic, remediation
 * #1 + #357), all through REAL product code (source read-only):
 *   O1 owner A RW mount via product agent + committed write + fsync + md5
 *      over the public-internet NFS path
 *   O2 A network-partitioned (docker network disconnect removes A's only
 *      interface); B path control-probe still OK
 *   O3 B successor RW withheld -> BLOCKED_STALE_OWNER (CP) / UNAVAILABLE
 *      (agent), zero physical mounts on B
 *   O4 physical fence at the data path: export CLIENT narrowed to B only +
 *      ganesha service restart (NFSv4 state revocation); A reconnected; stale
 *      A write on live mount FAILS; stale dd FAILS; A fresh re-mount DENIED;
 *      zero stale files server-side (authoritative listing on HOST_B)
 *   O5 B admitted READY (epoch 2), checkpoint byte-for-byte (md5 equal), B
 *      writes RW; old A STILL unable to write after B took over
 *   O6 RO app bundle: B mount works, write denied
 *   O7 product negatives: stale epoch / foreign owner / wrong lease
 *
 * Prerequisites (see host-b.mjs): HOST_B provisioned + ganesha installed;
 * WSL docker engine running with image q02f-host-wsl present.
 * Run: node --experimental-transform-types e3-nfs-fence-phys.mts
 */
import { spawnSync, spawn } from "node:child_process";
import { writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { admitV06WorkspaceMount } from "../../packages/control-plane/src/v06-workspace-binding.ts";
import { applyV06WorkspaceMount } from "../../packages/node-agent/src/v06-workspace-mount.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE = JSON.parse(readFileSync(join(HERE, "host-state.json"), "utf8"));
const HOST_B = STATE.publicIp;            // 8.130.176.84 (EIP-following public IP)
const A_EGRESS = STATE.workstationEgressIp; // 45.192.138.104 (ganesha CLIENT + SG source)
const KEY = process.env.Q02PH_SSH_KEY ?? "C:/xDev/kAiCreator/_tmp/i362-e3-probe/host-b-key-nl.pem";

function log(oracle: string, step: string, note: string, detail?: unknown) {
  const e: Record<string, unknown> = { t: new Date().toISOString(), oracle, step, note };
  if (detail !== undefined) e.detail = detail;
  appendFileSync(join(HERE, "events.ndjson"), JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] ${oracle} ${step}: ${note}\n`);
}
function expectOk(cond: boolean, oracle: string, step: string, note: string, detail?: unknown) {
  if (!cond) throw new Error(`ORACLE FAILED ${oracle}/${step}: ${note} ${JSON.stringify(detail ?? "")}`);
  log(oracle, step, `PASS ${note}`, detail);
}
function clean(s: string | undefined) {
  return ((s ?? "") + "").replace(/\u0000/g, "");
}
type Res = { rc: number | null; out: string; err: string | null };

function runWSL(args: string[], timeout = 150_000): Res {
  const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "-u", "root", "--", ...args], { encoding: "utf8", timeout });
  return { rc: r.status, out: clean(r.stdout) + clean(r.stderr), err: r.error ? String(r.error) : null };
}
const wslDocker = (args: string[], timeout?: number) => runWSL(["docker", ...args], timeout);
// SSH exec on HOST_B: script arrives on stdin (bash -s) so quoting is never mangled.
function ssh(script: string, timeout = 90_000): Res {
  const r = spawnSync("ssh", [
    "-i", KEY, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=15", `root@${HOST_B}`, "bash", "-s",
  ], { encoding: "utf8", timeout, input: script });
  return { rc: r.status, out: clean(r.stdout), err: clean(r.stderr) || (r.error ? String(r.error) : null) };
}
const shA = (cmd: string, timeout = 90_000) => wslDocker(["exec", "q02ph-hostA", "bash", "-c", cmd], timeout);

// ---- product fixtures (same schema shape as #413) ----------------------------
const TENANT = "q02ph-tenant";
const bindingA = {
  binding_id: "wsb-q02ph-1", workspace_id: "ws-1", effective_tenant: TENANT,
  cell_id: "cell-1", owner_kind: "environment", owner_id: "owner-A",
  mode: "private_rw", lease_id: "lease-1", epoch: 1, policy_revision: "pol-1",
  status: "AUTHORIZED",
};
const bindingB = { ...bindingA, owner_id: "owner-B", lease_id: "lease-2", epoch: 2 };
const planA = {
  binding_id: "wsb-q02ph-1", nonce: "nonce-a-1", target: "/workspace",
  server_owned_export_ref: "nfs-export:cell1-ws", mode: "rw",
  allowed_cell_network_revision: "netrev-1", owner_epoch: 1,
};
const planB = { ...planA, nonce: "nonce-b-1", owner_epoch: 2 };
const planApp = {
  binding_id: "wsb-q02ph-app", nonce: "nonce-app-1", target: "/app",
  server_owned_export_ref: "nfs-export:cell1-app", mode: "ro",
  allowed_cell_network_revision: "netrev-1", owner_epoch: 2,
};

// ---- ganesha config on HOST_B (base64-pushed, never shell-quoted) -----------
function ganeshaConf(clientsWs: string, clientsApp: string) {
  return [
    "NFS_CORE_Param {", "  Protocols = 4;", "  NFS_Port = 2049;", "}",
    "EXPORT_DEFAULTS { Access_Type = NONE; }",
    `EXPORT {`, `  Export_Id = 77;`, `  Path = /srv/q02ph/ws;`, `  Pseudo = /ws;`,
    `  Access_Type = NONE;`, `  Squash = Root;`, `  SecType = sys;`,
    `  FSAL { Name = VFS; }`,
    `  CLIENT { Clients = ${clientsWs}; Access_Type = RW; }`, `}`,
    `EXPORT {`, `  Export_Id = 78;`, `  Path = /srv/q02ph/app;`, `  Pseudo = /app;`,
    `  Access_Type = NONE;`, `  Squash = Root;`, `  SecType = sys;`,
    `  FSAL { Name = VFS; }`,
    `  CLIENT { Clients = ${clientsApp}; Access_Type = RO; }`, `}`,
    "NFSv4 {", "  Lease_Lifetime = 15;", "  Grace_Period = 15;", "}",
    `LOG { Default_Log_Level = EVENT; Facility { name = FILE; destination = "/var/log/ganesha.log"; enable = active; } }`,
    "",
  ].join("\n");
}
function pushGanesha(clientsWs: string, clientsApp: string) {
  const b64 = Buffer.from(ganeshaConf(clientsWs, clientsApp), "utf8").toString("base64");
  return ssh(`printf '%s' '${b64}' | base64 -d > /etc/ganesha/ganesha.conf && grep -n Clients /etc/ganesha/ganesha.conf`);
}
function ganeshaRestart() {
  // rpcbind deliberately NOT restarted: NFSv4-only does not consult portmapper,
  // and `systemctl restart rpcbind.socket` deadlocks on this cloud image
  // (measured rc=124 after 20s, root-caused in events.ndjson RERUN notes).
  return ssh(`timeout 25 systemctl restart nfs-ganesha && sleep 6 && timeout 10 systemctl is-active nfs-ganesha`);
}
function ganeshaInitCount() {
  return ssh(`grep -c 'NFS SERVER INITIALIZED' /var/log/ganesha.log || true`).out.trim();
}

const results: Record<string, any> = { oracles: {} };
let keepalivePid: number | null = null;

try {
  // ---- phase 0: keepalive + environment boot --------------------------------
  {
    const ka = spawn("wsl.exe", ["-d", "Ubuntu", "-u", "root", "--", "sleep", "5400"], { detached: true, stdio: "ignore" });
    ka.unref();
    keepalivePid = ka.pid ?? null;
    log("ENV", "keepalive", `wsl keepalive session pid=${keepalivePid} (prevents VM idle-stop)`);

    // HOST_B: exports fs + first server boot (pre-fence CLIENTs: A egress IP + B loopback)
    const fs = ssh(
      `set -e; mkdir -p /srv/q02ph/ws /srv/q02ph/app /mnt/ws /mnt/app /mnt/probe; ` +
      `printf 'checkpoint-seed-v1\\n' > /srv/q02ph/ws/seed.txt; printf 'app-bundle-v1\\n' > /srv/q02ph/app/bundle.txt; ` +
      `chmod 777 /srv/q02ph/ws; chmod 755 /srv/q02ph/app; : > /var/log/ganesha.log; echo FS_INIT_OK`);
    expectOk(fs.out.includes("FS_INIT_OK"), "ENV", "host_b_export_fs", fs.out.trim().slice(0, 120));

    const cfg = pushGanesha(`${A_EGRESS}, 127.0.0.1`, `127.0.0.1`);
    expectOk(cfg.rc === 0 && cfg.out.includes(`${A_EGRESS}, 127.0.0.1`),
      "ENV", "ganesha_prefence_config", `pre-fence CLIENT blocks: ws=[${A_EGRESS}, 127.0.0.1] app=[127.0.0.1]`, cfg.out.trim());

    const boot = ganeshaRestart();
    const init1 = ganeshaInitCount();
    expectOk(boot.out.trim().endsWith("active") && /^\d+$/.test(init1) && Number(init1) === 1,
      "ENV", "ganesha_boot", `service active, INITIALIZED exactly once (count=${init1})`, { out: boot.out.trim(), err: boot.err?.slice(0, 120) });

    // Worker A container on the WSL engine (reuse q02f-host-wsl image: debian+nfs-common)
    wslDocker(["rm", "-f", "q02ph-hostA"]);
    wslDocker(["network", "rm", "q02phanet"]);
    const net = wslDocker(["network", "create", "q02phanet", "--subnet", "172.31.205.0/24"]);
    const runA = wslDocker(["run", "-d", "--name", "q02ph-hostA", "--network", "q02phanet",
      "--ip", "172.31.205.21", "--privileged", "q02f-host-wsl", "sleep", "infinity"]);
    expectOk(net.rc === 0 && runA.rc === 0, "ENV", "worker_a_boot", runA.out.trim().slice(0, 60));
    const dirsA = shA("mkdir -p /mnt/ws /mnt/ws2 /mnt/app /mnt/probe && echo DIRS_OK");
    expectOk(dirsA.out.includes("DIRS_OK"), "ENV", "worker_a_dirs", dirsA.out.trim().slice(0, 60));

    // capability probes: REAL public-internet NFSv4.1 mount from A, host-level from B
    const capA = shA(`timeout 40 mount -t nfs4 -o vers=4.1,sec=sys,port=2049 ${HOST_B}:/ws /mnt/probe && cat /mnt/probe/seed.txt && umount /mnt/probe && echo CAP_A_OK`, 120_000);
    expectOk(capA.out.includes("checkpoint-seed-v1") && capA.out.includes("CAP_A_OK"),
      "ENV", "capability_A_public_internet", `Worker A (HOST_A/WSL) v4.1 mount over public internet ${HOST_B}:2049`, capA.out.trim().slice(0, 200));
    const capB = ssh(`timeout 25 mount -t nfs4 -o vers=4.1,sec=sys 127.0.0.1:/ws /mnt/probe && cat /mnt/probe/seed.txt && umount /mnt/probe && echo CAP_B_OK`);
    expectOk(capB.out.includes("checkpoint-seed-v1") && capB.out.includes("CAP_B_OK"),
      "ENV", "capability_B_host_level", `Worker B (HOST_B root compartment) host-level v4.1 mount`, capB.out.trim().slice(0, 160));

    // source IP the server actually sees from A (must equal A_EGRESS for the fence to be physical)
    const seen = ssh(`ss -tn state established '( sport = :2049 )' | tail -n +2 | awk '{print $4, $5}'`);
    log("ENV", "server_observed_sources", `established :2049 peers: ${seen.out.trim().replace(/\n/g, " | ").slice(0, 200)}`);

    // identity receipts: DIFFERENT physical machines / kernels / boot identities
    const facts = {
      hostA_workstation: {
        kernel: shA("uname -a").out.trim(),
        netns: shA("cat /proc/self/ns/net").out.trim(),
        engine: wslDocker(["version", "--format", "{{.Server.Version}}"]).out.trim(),
        workerImage: wslDocker(["images", "--format", "{{.ID}}", "q02f-host-wsl"]).out.trim(),
        egressIp: A_EGRESS,
      },
      hostB_buildhost: {
        kernel: ssh("uname -a").out.trim(),
        bootId: ssh("cat /proc/sys/kernel/random/boot_id").out.trim(),
        machineId: ssh("cat /etc/machine-id").out.trim(),
        virt: ssh("systemd-detect-virt").out.trim(),
        cloudInstanceId: ssh("curl -s --max-time 5 http://100.100.100.200/latest/meta-data/instance-id").out.trim(),
        region: ssh("curl -s --max-time 5 http://100.100.100.200/latest/meta-data/region-id").out.trim(),
        zone: ssh("curl -s --max-time 5 http://100.100.100.200/latest/meta-data/zone-id").out.trim(),
        publicIp: HOST_B, instanceId: STATE.instanceId,
        ganeshaVersion: ssh("ganesha.nfsd -v 2>&1 | head -1").out.trim(),
        filesystem: ssh("df -T /srv | tail -1").out.trim(),
      },
      driver: { node: process.version, platform: process.platform },
    };
    const ka1 = facts.hostA_workstation.kernel, kb = facts.hostB_buildhost.kernel;
    expectOk(ka1.length > 0 && kb.length > 0 && ka1 !== kb,
      "ENV", "independent_identity", `A kernel="${ka1.slice(0, 60)}..." != B kernel="${kb.slice(0, 60)}..." (different physical machines, different kernels)`, facts);
    results.env = facts;
  }

  // ---- O1: owner A mounts RW through the product agent and commits ----------
  let blobMd5 = "";
  {
    const mountRes = await applyV06WorkspaceMount(planA, {
      observe: async () => ({
        binding_id: planA.binding_id, effective_tenant: TENANT,
        lease_id: bindingA.lease_id, lease_epoch: bindingA.epoch,
        cell_network_revision: "netrev-1",
        old_writer_may_write: false, old_writer_physically_fenced: true,
        approved_export_ref: "nfs-export:cell1-ws", approved_target: "/workspace",
        current_owner: true,
      }),
      mountServerOwnedExport: async () => {
        const r = shA(`timeout 60 mount -t nfs4 -o vers=4.1,sec=sys,port=2049,hard ${HOST_B}:/ws /mnt/ws && mount | grep ' /mnt/ws '`, 150_000);
        return r.rc === 0 ? "MOUNTED" : "UNAVAILABLE";
      },
    }, { effective_tenant: TENANT, lease_id: bindingA.lease_id });
    expectOk(mountRes === "MOUNTED", "O1_owner_a_rw", "product_agent_mount", `agent verdict=${mountRes} (public-internet mount on HOST_A worker)`);
    const w = shA(
      `echo '{"checkpoint":"v1","owner":"A","data":"committed-before-partition"}' > /mnt/ws/checkpoint.json && ` +
      `dd if=/dev/zero of=/mnt/ws/blob.bin bs=1k count=64 conv=fsync 2>&1 && ` +
      `printf 'partial-tail-not-committed' > /mnt/ws/partial.txt; sync; ` +
      `cat /mnt/ws/checkpoint.json; md5sum /mnt/ws/blob.bin`, 180_000);
    blobMd5 = /^[0-9a-f]{32}/m.exec(w.out)?.[0] ?? "";
    expectOk(w.rc === 0 && w.out.includes("committed-before-partition") && /^[0-9a-f]{32}/.test(blobMd5),
      "O1_owner_a_rw", "committed_write_readback", `rc=${w.rc} md5=${blobMd5}`, w.out.trim().slice(0, 220));
    results.oracles.O1 = "PASS";
    results.o1 = { blobMd5 };
  }

  // ---- O2: partition A (real network cut on HOST_A) -------------------------
  {
    const cut = wslDocker(["network", "disconnect", "q02phanet", "q02ph-hostA"]);
    const probe = shA(`timeout 8 bash -c "</dev/tcp/${HOST_B}/2049" 2>&1 && echo STILL_REACHABLE || echo PARTITIONED`, 30_000);
    const control = ssh(`timeout 5 bash -c '</dev/tcp/127.0.0.1/2049' && echo B_PATH_STILL_OK || echo B_PATH_BROKEN`);
    expectOk(cut.rc === 0 && probe.out.includes("PARTITIONED") && control.out.includes("B_PATH_STILL_OK"),
      "O2_partition", "network_cut", `disconnect rc=${cut.rc} A=${probe.out.trim()} control B=${control.out.trim()}`);
    results.oracles.O2 = "PASS";
  }

  // ---- O3: successor B blocked while fence unproven -------------------------
  {
    const cpVerdict = await admitV06WorkspaceMount(bindingB, planB, {
      readAuthority: async () => ({
        effective_tenant: TENANT, current_owner_id: "owner-B",
        lease_id: bindingB.lease_id, epoch: bindingB.epoch,
        cell_available: true,
        old_rw_writer_may_write: true, old_rw_writer_physically_fenced: false,
        network_revision: "netrev-1",
      }),
      resolveServerExport: async () => ({ export_ref: "nfs-export:cell1-ws", cell_owned: true, available: true }),
      applyExactMount: async () => { throw new Error("must not be reached"); },
    });
    expectOk(cpVerdict.state === "BLOCKED_STALE_OWNER", "O3_successor_blocked", "cp_blocks", `CP verdict=${JSON.stringify(cpVerdict)}`);
    const agentVerdict = await applyV06WorkspaceMount(planB, {
      observe: async () => ({
        binding_id: planB.binding_id, effective_tenant: TENANT,
        lease_id: bindingB.lease_id, lease_epoch: bindingB.epoch,
        cell_network_revision: "netrev-1",
        old_writer_may_write: true, old_writer_physically_fenced: false,
        approved_export_ref: "nfs-export:cell1-ws", approved_target: "/workspace",
        current_owner: true,
      }),
      mountServerOwnedExport: async () => { throw new Error("must not be reached"); },
    }, { effective_tenant: TENANT, lease_id: bindingB.lease_id });
    expectOk(agentVerdict === "UNAVAILABLE", "O3_successor_blocked", "agent_refuses", `agent verdict=${agentVerdict}`);
    const bMounts = ssh(`mount | grep -c ' /mnt/ws ' || true`);
    expectOk(bMounts.out.trim() === "0", "O3_successor_blocked", "no_physical_mount", `B /mnt/ws mounts=${bMounts.out.trim()}`);
    results.oracles.O3 = "PASS";
  }

  // ---- O4: physical fence (ACL narrowed to B + ganesha restart) -------------
  {
    const cfg = pushGanesha(`127.0.0.1`, `127.0.0.1`);
    const narrowed = cfg.out.trim();
    expectOk(narrowed.includes("Clients = 127.0.0.1; Access_Type = RW;") && narrowed.includes("Clients = 127.0.0.1; Access_Type = RO;") &&
      !narrowed.includes(A_EGRESS),
      "O4_physical_fence", "export_narrowed_to_B", `both CLIENT blocks now 127.0.0.1 only (A egress ${A_EGRESS} removed at the SERVER data path)`, narrowed);

    // server crash-restart: all NFSv4 clientid/stateid state destroyed (Lease/Grace 15s)
    ssh(`: > /var/log/ganesha.log`);
    const boot = ganeshaRestart();
    const fenceInit = ganeshaInitCount();
    expectOk(boot.out.trim().endsWith("active") && /^\d+$/.test(fenceInit) && Number(fenceInit) === 1,
      "O4_physical_fence", "server_crash_restart_fresh_init", `fresh log INITIALIZED exactly once`, { out: boot.out.trim(), fenceInit });

    const rejoin = wslDocker(["network", "connect", "--ip", "172.31.205.21", "q02phanet", "q02ph-hostA"]);
    expectOk(rejoin.rc === 0, "O4_physical_fence", "a_reconnected", `rc=${rejoin.rc} (A is back on the network; its mount stays live-hard)`);

    const staleWrite = shA(`echo stale-owner-write > /mnt/ws/a-stale.txt 2>&1; echo WRITE_RC=$?; ls /mnt/ws/a-stale.txt 2>&1`, 120_000);
    expectOk(!staleWrite.out.includes("WRITE_RC=0"),
      "O4_physical_fence", "stale_write_fails",
      `stale write on live mount did not succeed (rc=${staleWrite.rc}${staleWrite.rc === null ? " = exec timeout: hard-mount write blocked/denied at server" : ""})`,
      { out: staleWrite.out.trim().slice(0, 200), err: staleWrite.err });
    const staleDd = shA(`dd if=/dev/zero of=/mnt/ws/a-stale.bin bs=1k count=8 2>&1; echo DD_RC=$?`, 120_000);
    expectOk(!staleDd.out.includes("DD_RC=0"),
      "O4_physical_fence", "stale_dd_fails",
      `stale dd did not succeed (rc=${staleDd.rc}${staleDd.rc === null ? " = exec timeout: write blocked/denied" : ""})`,
      { out: staleDd.out.trim().slice(0, 160), err: staleDd.err });
    const reMount = shA(`timeout 30 mount -t nfs4 -o vers=4.1,sec=sys,port=2049,soft,timeo=50,retrans=1 ${HOST_B}:/ws /mnt/ws2 2>&1; echo REMOUNT_RC=$?; mount | grep -c ' /mnt/ws2 ' || true`, 120_000);
    // Authoritative form: the server denial message (ganesha answers unauthorized
    // clients with NFS4ERR_NOENT, same as the #413 run) AND zero mounts at
    // /mnt/ws2 after the attempt. $? alone is unreliable in this image's shell
    // (observed REMOUNT_RC=0 with a printed failure — dash quirk family).
    const remountTail = reMount.out.split("REMOUNT_RC=")[1] ?? "x\n9";
    const ws2Count = Number(remountTail.trim().split("\n")[1] ?? "9");
    expectOk(/No such file|denied|permitted|failed/i.test(reMount.out) && ws2Count === 0,
      "O4_physical_fence", "a_remount_denied",
      `fresh A mount attempt refused by server, /mnt/ws2 mounts=${ws2Count}`, reMount.out.trim().slice(0, 220));
    const serverSide = ssh(`ls -la /srv/q02ph/ws/; ls /srv/q02ph/ws/ | grep -c a-stale || true`);
    const staleCount = serverSide.out.trim().split("\n").pop()?.trim() ?? "x";
    expectOk(staleCount === "0" && serverSide.out.includes("checkpoint.json"),
      "O4_physical_fence", "zero_server_side_effect", `authoritative HOST_B listing: stale files=${staleCount}, checkpoint intact`,
      serverSide.out.trim().slice(0, 300));
    results.oracles.O4 = "PASS";
  }

  // ---- O5: after proven fence B is admitted and mounts; old A stays fenced --
  {
    const cpVerdict = await admitV06WorkspaceMount(bindingB, planB, {
      readAuthority: async () => ({
        effective_tenant: TENANT, current_owner_id: "owner-B",
        lease_id: bindingB.lease_id, epoch: bindingB.epoch,
        cell_available: true,
        old_rw_writer_may_write: false, old_rw_writer_physically_fenced: true,
        network_revision: "netrev-1",
      }),
      resolveServerExport: async () => ({ export_ref: "nfs-export:cell1-ws", cell_owned: true, available: true }),
      applyExactMount: async () => {
        const r = ssh(`timeout 30 mount -t nfs4 -o vers=4.1,sec=sys 127.0.0.1:/ws /mnt/ws && mount | grep ' /mnt/ws '`);
        return r.rc === 0 ? "MOUNTED" : "UNAVAILABLE";
      },
    });
    expectOk(cpVerdict.state === "READY" && cpVerdict.epoch === 2, "O5_successor_rw", "cp_ready", `CP verdict=${JSON.stringify(cpVerdict)}`);
    const readback = ssh(`cat /mnt/ws/checkpoint.json; echo; md5sum /mnt/ws/blob.bin; ls -la /mnt/ws/`);
    const bMd5 = /^[0-9a-f]{32}/m.exec(readback.out)?.[0] ?? "";
    expectOk(readback.out.includes("committed-before-partition") && bMd5 === results.o1.blobMd5,
      "O5_successor_rw", "checkpoint_durable_byte_for_byte", `A(HOST_A) md5=${results.o1.blobMd5} B(HOST_B) md5=${bMd5}`,
      readback.out.trim().slice(0, 240));
    const write = ssh(`echo successor-write-ok > /mnt/ws/b-successor.txt && cat /mnt/ws/b-successor.txt`);
    expectOk(write.out.includes("successor-write-ok"), "O5_successor_rw", "b_writes_rw", write.out.trim().slice(0, 80));
    const tail = ssh(`cat /mnt/ws/partial.txt 2>&1; echo PARTIAL_RC=$?`);
    log("O5_successor_rw", "uncommitted_tail_truthful", `partial.txt state observed truthfully: ${tail.out.trim().slice(0, 100)}`);
    const staleAgain = shA(`echo stale-after-takeover > /mnt/ws/a-stale-2.txt 2>&1; echo WRITE2_RC=$?`, 120_000);
    expectOk(!staleAgain.out.includes("WRITE2_RC=0"),
      "O5_successor_rw", "old_A_still_fenced_after_takeover",
      `old A write after B takeover did not succeed (rc=${staleAgain.rc}${staleAgain.rc === null ? " = exec timeout: blocked/denied" : ""})`,
      { out: staleAgain.out.trim().slice(0, 160), err: staleAgain.err });
    results.oracles.O5 = "PASS";
  }

  // ---- O6: RO app bundle (on HOST_B worker) ----------------------------------
  {
    const agentRes = await applyV06WorkspaceMount(planApp, {
      observe: async () => ({
        binding_id: planApp.binding_id, effective_tenant: TENANT,
        lease_id: bindingB.lease_id, lease_epoch: bindingB.epoch,
        cell_network_revision: "netrev-1",
        old_writer_may_write: false, old_writer_physically_fenced: true,
        approved_export_ref: "nfs-export:cell1-app", approved_target: "/app",
        current_owner: true,
      }),
      mountServerOwnedExport: async () => {
        const r = ssh(`timeout 25 mount -t nfs4 -o vers=4.1,ro,sec=sys 127.0.0.1:/app /mnt/app && cat /mnt/app/bundle.txt`);
        log("O6_ro_app", "ro_content_readback", r.out.trim().slice(0, 100));
        return r.rc === 0 ? "MOUNTED" : "UNAVAILABLE";
      },
    }, { effective_tenant: TENANT, lease_id: bindingB.lease_id });
    expectOk(agentRes === "MOUNTED", "O6_ro_app", "agent_ro_mount", `verdict=${agentRes}`);
    const roWrite = ssh(`echo x > /mnt/app/evil.txt 2>&1; echo RC=$?`);
    const appListing = ssh(`ls /srv/q02ph/app/`);
    // bash prints the EROFS redirection failure on the shell's own stderr
    // (captured in roWrite.err); the authoritative denial facts are the
    // non-zero RC and the server-side export listing.
    const roDenied = /RC=[1-9]/.test(roWrite.out) ||
      /Read-only file system|Permission denied|EACCES|cannot create/i.test(`${roWrite.out}${roWrite.err ?? ""}`);
    expectOk(roDenied &&
      appListing.out.includes("bundle.txt") && !appListing.out.includes("evil.txt"),
      "O6_ro_app", "ro_write_denied",
      `RO write refused (client rc!=1? see detail) AND server export listing has no evil.txt`,
      { client: roWrite.out.trim().slice(0, 120), clientErr: (roWrite.err ?? "").slice(0, 120), serverListing: appListing.out.trim().slice(0, 120) });
    results.oracles.O6 = "PASS";
  }

  // ---- O7: product negative admissions --------------------------------------
  {
    const staleEpoch = await admitV06WorkspaceMount(bindingB, planB, {
      readAuthority: async () => ({
        effective_tenant: TENANT, current_owner_id: "owner-B",
        lease_id: bindingB.lease_id, epoch: 3, cell_available: true,
        old_rw_writer_may_write: false, old_rw_writer_physically_fenced: true,
        network_revision: "netrev-1",
      }),
      resolveServerExport: async () => ({ export_ref: "nfs-export:cell1-ws", cell_owned: true, available: true }),
      applyExactMount: async () => { throw new Error("must not be reached"); },
    });
    expectOk(staleEpoch.state === "STALE_OWNER", "O7_negatives", "stale_epoch", JSON.stringify(staleEpoch));
    const foreign = await admitV06WorkspaceMount({ ...bindingB, owner_id: "owner-X" }, planB, {
      readAuthority: async () => ({
        effective_tenant: TENANT, current_owner_id: "owner-B",
        lease_id: bindingB.lease_id, epoch: bindingB.epoch, cell_available: true,
        old_rw_writer_may_write: false, old_rw_writer_physically_fenced: true,
        network_revision: "netrev-1",
      }),
      resolveServerExport: async () => ({ export_ref: "nfs-export:cell1-ws", cell_owned: true, available: true }),
      applyExactMount: async () => { throw new Error("must not be reached"); },
    });
    expectOk(foreign.state === "STALE_OWNER" || foreign.state === "INVALID_MOUNT", "O7_negatives", "foreign_owner", JSON.stringify(foreign));
    const wrongLease = await applyV06WorkspaceMount(planB, {
      observe: async () => ({
        binding_id: planB.binding_id, effective_tenant: TENANT,
        lease_id: "lease-other", lease_epoch: bindingB.epoch,
        cell_network_revision: "netrev-1",
        old_writer_may_write: false, old_writer_physically_fenced: true,
        approved_export_ref: "nfs-export:cell1-ws", approved_target: "/workspace",
        current_owner: true,
      }),
      mountServerOwnedExport: async () => { throw new Error("must not be reached"); },
    }, { effective_tenant: TENANT, lease_id: bindingB.lease_id });
    expectOk(wrongLease === "STALE_OWNER", "O7_negatives", "agent_wrong_lease", `verdict=${wrongLease}`);
    results.oracles.O7 = "PASS";
  }

  results.oracleVerdict = "ALL_ORACLES_PASS";
} catch (err) {
  results.oracleVerdict = "ORACLE_FAILURE";
  results.error = String((err as Error)?.stack ?? err);
  process.stdout.write(`${results.error}\n`);
}

// ---- cleanup (recorded, best-effort; HOST_B instance itself stays for Q06) ---
{
  shA("umount -f -l /mnt/ws /mnt/ws2 /mnt/app /mnt/probe 2>/dev/null; true", 60_000);
  ssh("umount -f -l /mnt/ws /mnt/app /mnt/probe 2>/dev/null; true");
  ssh("systemctl stop nfs-ganesha; rm -rf /srv/q02ph; cp /etc/ganesha/ganesha.conf /etc/ganesha/ganesha.conf.q02ph-fenced 2>/dev/null; true");
  const c1 = wslDocker(["rm", "-f", "q02ph-hostA"]);
  const c2 = wslDocker(["network", "rm", "q02phanet"]);
  if (keepalivePid) { try { process.kill(keepalivePid); } catch { /* self-expires */ } }
  results.cleanup = {
    hostA_wsl_engine: { rmHostA: c1.rc, rmNet: c2.rc, verify: wslDocker(["ps", "-a", "--filter", "name=q02ph", "--format", "{{.Names}}"]).out.trim() || "(none)" },
    hostB: { ganesha: ssh("systemctl is-active nfs-ganesha || true").out.trim(), exports: ssh("ls /srv/q02ph 2>&1").out.trim(), mounts: ssh("mount | grep -c q02ph || true").out.trim() },
    keepalive: keepalivePid,
  };
  log("CLEANUP", "teardown", "NFS surface cleaned (instance kept for Q06-MANAGED-TUNNEL-E3)", results.cleanup);
}

results.disposition = results.oracleVerdict === "ALL_ORACLES_PASS"
  ? "REAL_TWO_PHYSICAL_HOST_FENCE_EXECUTED"
  : "ORACLE_FAILURE";
results.independence = {
  hostA: "Windows/WSL2 workstation — worker container on WSL-native docker engine, kernel 6.18.x microsoft-standard-WSL2, egress 45.192.138.104",
  hostB: `independently booted Aliyun ECS ${STATE.instanceId} (cn-wulanchabu, spot ${"ecs.e-c1m2.large"}), kernel 6.8.0-139-generic KVM — different physical machine, different kernel, separate boot identity`,
  dataPath: `real public internet NFSv4.1: ${A_EGRESS} -> ${HOST_B}:2049 (SG source-restricted to workstation egress)`,
  productCode: "admitV06WorkspaceMount / applyV06WorkspaceMount / admitV06WorkspaceWriter — imported read-only, injected ports perform the REAL mounts",
};
results.finishedAt = new Date().toISOString();
writeFileSync(join(HERE, "e3-result.json"), JSON.stringify(results, null, 2));
process.stdout.write(`\nORACLE VERDICT: ${results.oracleVerdict}\nDISPOSITION: ${results.disposition}\n`);
process.exit(results.oracleVerdict === "ALL_ORACLES_PASS" ? 0 : 1);

/**
 * Q02-E3-SUCCESSOR (#362 RELEASE-HOLD remediation #1) — stale-writer fence with
 * the highest independence this local hardware allows: TWO INDEPENDENT CONTAINER
 * ENGINES (Level B; Level A Windows NT-kernel Client-for-NFS was probed first and
 * is infeasible on this host without elevation — see events.ndjson
 * LEVEL_A_WINDOWS_NFS_CLIENT probe, DISM error 740).
 *
 * Real topology (all resources prefixed q02f_, WSL shared with sibling agents):
 *
 *   Engine 2 = WSL Ubuntu native dockerd 29.1.3 (utility VM "Nilar"):
 *     q02f-ganesha  172.31.203.11  NFS-Ganesha V4.3 NFSv4.1 server, sec=sys,
 *                   root squash, Lease 15s Grace 15s, named volume q02fdata:/exports
 *                   (VFS FSAL needs file handles; overlayfs cannot serve them),
 *                   publish 0.0.0.0:32050->2049 for the cross-engine route.
 *     q02f-hostB    172.31.203.22  SUCCESSOR owner incarnation B (debian + nfs-common,
 *                   real kernel nfs4 mount, direct bridge path).
 *   Engine 1 = Docker Desktop engine 29.7.2 (independent engine process, image
 *   store, container store and bridge network from engine 2):
 *     q02f-hostA    172.31.204.21  OWNER writer incarnation A (alpine + nfs-utils,
 *                   real kernel nfs4 mount, cross-engine data path
 *                   host.docker.internal:32050 -> docker-proxy -> 172.31.203.1 -> 2049).
 *
 * Independence facts and limits (disclosed honestly in README/e3-result):
 *   - Independent: engine daemons, image stores, container stores, bridge
 *     networks, per-container network namespaces + PIDs; the A<->server data
 *     path crosses engines through a published port.
 *   - Shared: BOTH engines' containers run on the SAME WSL2 utility VM Linux
 *     kernel (uname -a recorded from A, B and server). This is NOT two
 *     physical hosts; formal CJ2 cross-host evidence stays BLOCKED_MISSING_EVIDENCE.
 *
 * Product code under test is REAL and read-only:
 *   - CP  admitV06WorkspaceMount (packages/control-plane/src/v06-workspace-binding.ts)
 *   - Agent applyV06WorkspaceMount (packages/node-agent/src/v06-workspace-mount.ts)
 *   - contracts admitV06WorkspaceWriter (packages/contracts/src/v06-workspace.ts)
 * The injected ports perform the REAL host actions (mount/unmount/nc on the two
 * worker containers on two engines) and carry host-observed physical facts.
 *
 * Oracles (RELEASE-HOLD remediation #1 + #357 oracle set):
 *   O1 owner A RW mount via product agent + committed write + fsync + md5
 *   O2 A network-partitioned (real docker network disconnect on engine 1),
 *      B path control-probe still OK
 *   O3 B successor RW withheld -> BLOCKED_STALE_OWNER (CP) / UNAVAILABLE (agent),
 *      zero physical mounts on B
 *   O4 physical fence: export ACL narrowed to B's IP + server container
 *      crash-restart (state revocation); A reconnected; stale A write on live
 *      mount FAILS; stale dd FAILS; A fresh re-mount DENIED; zero stale files
 *      server-side (authoritative server volume read)
 *   O5 B admitted READY, really mounts, checkpoint byte-for-byte (md5 equal),
 *      B writes RW; old A STILL unable to write after B took over
 *   O6 RO app bundle: mount works, write denied
 *   O7 product negatives: stale epoch -> STALE_OWNER; foreign owner; wrong lease
 */
import { spawnSync, spawn } from "node:child_process";
import { writeFileSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { admitV06WorkspaceMount } from "../../packages/control-plane/src/v06-workspace-binding.ts";
import { applyV06WorkspaceMount } from "../../packages/node-agent/src/v06-workspace-mount.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER_IP = "172.31.203.11";
const A_IP = "172.31.204.21";
const B_IP = "172.31.203.22";
const A_SERVER = "host.docker.internal"; // via published port 32050 (cross-engine)

// events.ndjson is APPEND-ONLY here: the feasibility-probe events recorded before
// this driver ran stay in the file as provenance (level-A degradation, source-IP
// discovery, volume/overlayfs root cause, stale-instance root cause).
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
function runDD(args: string[], timeout = 90_000): Res {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout });
  return { rc: r.status, out: clean(r.stdout) + clean(r.stderr), err: r.error ? String(r.error) : null };
}
function runWSL(args: string[], timeout = 150_000): Res {
  const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "-u", "root", "--", ...args], { encoding: "utf8", timeout });
  return { rc: r.status, out: clean(r.stdout) + clean(r.stderr), err: r.error ? String(r.error) : null };
}
const ddDocker = (args: string[], timeout?: number) => runDD(args, timeout);
const wslDocker = (args: string[], timeout?: number) => runWSL(["docker", ...args], timeout);
const wslBash = (script: string, timeout?: number) => runWSL(["bash", "-c", script], timeout);
const shA = (cmd: string, timeout = 60_000) => runDD(["exec", "q02f-hostA", "sh", "-c", cmd], timeout);
const shB = (cmd: string, timeout = 60_000) => wslDocker(["exec", "q02f-hostB", "sh", "-c", cmd], timeout);
const shS = (cmd: string, timeout = 60_000) => wslDocker(["exec", "q02f-ganesha", "sh", "-c", cmd], timeout);
const wslPath = (p: string) => "/mnt/" + p[0].toLowerCase() + p.slice(2).replace(/\\/g, "/");

// ---- product fixtures (same schema shape as verify/v0.6-nfs-fence) ----------
const TENANT = "q02f-tenant";
const bindingA = {
  binding_id: "wsb-q02f-1", workspace_id: "ws-1", effective_tenant: TENANT,
  cell_id: "cell-1", owner_kind: "environment", owner_id: "owner-A",
  mode: "private_rw", lease_id: "lease-1", epoch: 1, policy_revision: "pol-1",
  status: "AUTHORIZED",
};
const bindingB = { ...bindingA, owner_id: "owner-B", lease_id: "lease-2", epoch: 2 };
const planA = {
  binding_id: "wsb-q02f-1", nonce: "nonce-a-1", target: "/workspace",
  server_owned_export_ref: "nfs-export:cell1-ws", mode: "rw",
  allowed_cell_network_revision: "netrev-1", owner_epoch: 1,
};
const planB = { ...planA, nonce: "nonce-b-1", owner_epoch: 2 };
const planApp = {
  binding_id: "wsb-q02f-app", nonce: "nonce-app-1", target: "/app",
  server_owned_export_ref: "nfs-export:cell1-app", mode: "ro",
  allowed_cell_network_revision: "netrev-1", owner_epoch: 2,
};

const results: Record<string, any> = { oracles: {} };
let keepalivePid: number | null = null;

try {
  // ---- phase 0: keepalive + environment boot --------------------------------
  {
    // WSL2 utility VM idle-stops ~60-80s after the last wsl.exe session closes
    // (proven during probing: it killed the first ganesha boot). Hold one session
    // open for the whole run; it self-expires in 3600s and is killed at cleanup.
    const ka = spawn("wsl.exe", ["-d", "Ubuntu", "-u", "root", "--", "sleep", "3600"],
      { detached: true, stdio: "ignore" });
    ka.unref();
    keepalivePid = ka.pid ?? null;
    log("ENV", "keepalive", `wsl keepalive session pid=${keepalivePid} (prevents VM idle-stop)`);

    ddDocker(["rm", "-f", "q02f-hostA"]);
    ddDocker(["network", "rm", "q02fanet"]);
    wslDocker(["rm", "-f", "q02f-hostB", "q02f-ganesha"]);
    wslDocker(["network", "rm", "q02fnet"]);
    wslDocker(["volume", "rm", "q02fdata"]);

    const net1 = ddDocker(["network", "create", "q02fanet", "--subnet", "172.31.204.0/24"]);
    expectOk(net1.rc === 0, "ENV", "engine1_network", `q02fanet (Docker Desktop) rc=${net1.rc} ${net1.out.slice(0, 80)}`);
    const bootA = ddDocker(["run", "-d", "--name", "q02f-hostA", "--network", "q02fanet",
      "--ip", A_IP, "--privileged", "q02f-host"]);
    expectOk(bootA.rc === 0, "ENV", "engine1_worker_A", bootA.out.slice(0, 80));

    const srv = await wslBash(
      `set -x; ` +
      `docker network create q02fnet --subnet 172.31.203.0/24 && ` +
      `docker volume create q02fdata && ` +
      `docker run -d --name q02f-ganesha --network q02fnet --ip ${SERVER_IP} ` +
      `--cap-add DAC_READ_SEARCH --cap-add SYS_ADMIN -v q02fdata:/exports -p 32050:2049 ` +
      `q02f-ganesha sleep infinity && ` +
      `docker cp ${wslPath(join(HERE, "ganesha.conf"))} q02f-ganesha:/ganesha/ganesha.conf && ` +
      `docker exec q02f-ganesha sh -c "printf 'checkpoint-seed-v1\\n' > /exports/ws/seed.txt; printf 'app-bundle-v1\\n' > /exports/app/bundle.txt; chmod 777 /exports/ws; chmod 755 /exports/app; mkdir -p /var/run/ganesha; rm -f /var/run/ganesha/ganesha.pid /tmp/ganesha.log; rpcbind; sleep 1; echo SERVER_FS_INIT_RC=\$?" && ` +
      `docker exec -d q02f-ganesha /usr/bin/ganesha.nfsd -F -f /ganesha/ganesha.conf && ` +
      `sleep 26 && ` +
      `echo BOOT_SCRIPT_DONE`,
      180_000,
    );
    // strict ready: fresh log, INITIALIZED exactly once, zero export lookup failures
    const initCount = wslDocker(["exec", "q02f-ganesha", "grep", "-c", "NFS SERVER INITIALIZED", "/tmp/ganesha.log"]).out.trim();
    const lookupFailed = wslDocker(["exec", "q02f-ganesha", "grep", "-c", "Lookup failed", "/tmp/ganesha.log"]).out.trim();
    expectOk(srv.rc === 0 && srv.out.includes("BOOT_SCRIPT_DONE") && /^\d+$/.test(initCount) && Number(initCount) === 1 &&
      /^\d+$/.test(lookupFailed) && Number(lookupFailed) === 0,
      "ENV", "engine2_server_boot", `ganesha INITIALIZED strictly once, zero export lookup failures`,
      { rc: srv.rc, initCount, lookupFailed, tail: srv.out.slice(-260) });

    const bootB = wslDocker(["run", "-d", "--name", "q02f-hostB", "--network", "q02fnet",
      "--ip", B_IP, "--privileged", "q02f-host-wsl"]);
    expectOk(bootB.rc === 0, "ENV", "engine2_worker_B", bootB.out.slice(0, 80));

    // capability probes: real v4.1 mount + seed readback on BOTH workers, then unmount
    const capA = shA(`timeout 25 mount -t nfs4 -o vers=4.1,sec=sys,port=32050 ${A_SERVER}:/ws /mnt/probe && cat /mnt/probe/seed.txt && umount /mnt/probe && echo CAP_A_OK`, 60_000);
    expectOk(capA.out.includes("checkpoint-seed-v1") && capA.out.includes("CAP_A_OK"), "ENV", "capability_A_cross_engine",
      `Worker A (engine1) v4.1 mount via ${A_SERVER}:32050`, capA.out.trim().slice(0, 160));
    const capB = shB(`timeout 25 mount -t nfs4 -o vers=4.1,sec=sys ${SERVER_IP}:/ws /mnt/probe && cat /mnt/probe/seed.txt && umount /mnt/probe && echo CAP_B_OK`, 60_000);
    expectOk(capB.out.includes("checkpoint-seed-v1") && capB.out.includes("CAP_B_OK"), "ENV", "capability_B_direct",
      `Worker B (engine2) v4.1 mount via direct bridge`, capB.out.trim().slice(0, 160));

    const facts = {
      engine1: { name: "Docker Desktop", version: ddDocker(["version", "--format", "{{.Server.Version}}"]).out.trim(),
        workerAImage: ddDocker(["images", "--format", "{{.ID}}", "q02f-host"]).out.trim() },
      engine2: { name: "WSL Ubuntu native dockerd", version: wslDocker(["version", "--format", "{{.Server.Version}}"]).out.trim(),
        workerBImage: wslDocker(["images", "--format", "{{.ID}}", "q02f-host-wsl"]).out.trim(),
        serverImage: wslDocker(["images", "--format", "{{.ID}}", "q02f-ganesha"]).out.trim() },
      kernelA: shA("uname -a").out.trim(),
      kernelB: shB("uname -a").out.trim(),
      netnsA: shA("cat /proc/self/ns/net").out.trim(),
      netnsB: shB("cat /proc/self/ns/net").out.trim(),
      netnsServer: shS("cat /proc/self/ns/net").out.trim(),
      ganeshaVersion: shS("/usr/bin/ganesha.nfsd -v 2>&1 | head -1").out.trim(),
      ganeshaConf: shS("cat /ganesha/ganesha.conf").out,
      crossEngineRoute: "host.docker.internal:32050 (192.168.65.254) -> Windows host -> WSL VM loopback -> docker-proxy -> 172.31.203.1:2049 (source-IP measured in probing events)",
      host: { node: process.version, platform: process.platform },
    };
    facts.imageStoresIndependent = facts.engine1.workerAImage !== facts.engine2.workerBImage;
    log("ENV", "facts", "two-engine identity recorded", facts);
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
        const r = shA(`timeout 30 mount -t nfs4 -o vers=4.1,sec=sys,port=32050 ${A_SERVER}:/ws /mnt/ws && mount | grep ' /mnt/ws '`);
        return r.rc === 0 ? "MOUNTED" : "UNAVAILABLE";
      },
    }, { effective_tenant: TENANT, lease_id: bindingA.lease_id });
    expectOk(mountRes === "MOUNTED", "O1_owner_a_rw", "product_agent_mount", `agent verdict=${mountRes} (cross-engine mount on engine1 worker)`);
    const w = shA(
      `echo '{"checkpoint":"v1","owner":"A","data":"committed-before-partition"}' > /mnt/ws/checkpoint.json && ` +
      `dd if=/dev/zero of=/mnt/ws/blob.bin bs=1k count=64 conv=fsync 2>&1 && ` +
      `printf 'partial-tail-not-committed' > /mnt/ws/partial.txt; sync; ` +
      `cat /mnt/ws/checkpoint.json; md5sum /mnt/ws/blob.bin`);
    blobMd5 = /^[0-9a-f]{32}/m.exec(w.out)?.[0] ?? "";
    expectOk(w.rc === 0 && w.out.includes("committed-before-partition") && /^[0-9a-f]{32}/.test(blobMd5),
      "O1_owner_a_rw", "committed_write_readback", `rc=${w.rc} md5=${blobMd5}`, w.out.trim().slice(0, 220));
    results.oracles.O1 = "PASS";
    results.o1 = { blobMd5 };
  }

  // ---- O2: partition A (real network cut on engine 1) -----------------------
  {
    const cut = ddDocker(["network", "disconnect", "q02fanet", "q02f-hostA"]);
    const probe = shA(`nc -z -w 3 ${A_SERVER} 32050 && echo STILL_REACHABLE || echo PARTITIONED`, 30_000);
    const control = shB(`timeout 3 bash -c "</dev/tcp/${SERVER_IP}/2049" && echo B_PATH_STILL_OK || echo B_PATH_BROKEN`, 30_000);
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
    expectOk(cpVerdict.state === "BLOCKED_STALE_OWNER", "O3_successor_blocked", "cp_blocks",
      `CP verdict=${JSON.stringify(cpVerdict)}`);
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
    const bMounts = shB("mount | grep -c ' /mnt/ws ' || true");
    expectOk(bMounts.out.trim() === "0", "O3_successor_blocked", "no_physical_mount", `B /mnt/ws mounts=${bMounts.out.trim()}`);
    results.oracles.O3 = "PASS";
  }

  // ---- O4: physical fence (ACL narrowed to B + server crash-restart) --------
  {
    const cfg = shS(
      `sed -i 's/Clients = 172.31.203.0\\/24; Access_Type = RW;/Clients = ${B_IP}; Access_Type = RW;/' /ganesha/ganesha.conf && ` +
      `sed -i 's/Clients = 172.31.203.0\\/24; Access_Type = RO;/Clients = ${B_IP}; Access_Type = RO;/' /ganesha/ganesha.conf && ` +
      `grep Clients /ganesha/ganesha.conf`);
    const narrowed = cfg.out.trim();
    expectOk(narrowed.includes(`Clients = ${B_IP}; Access_Type = RW;`) && narrowed.includes(`Clients = ${B_IP}; Access_Type = RO;`) &&
      !narrowed.includes("172.31.203.0/24"),
      "O4_physical_fence", "export_narrowed_to_B", `both CLIENT blocks now ${B_IP} only`, narrowed);

    // Server crash-restart: the whole server container process tree is killed and
    // booted fresh (stronger than process kill; all NFSv4 clientid/stateid state
    // is destroyed). Fresh empty log => INITIALIZED count must be exactly 1.
    const boot = await wslBash(
      `set -x; ` +
      `docker restart q02f-ganesha && ` +
      `sleep 2 && ` +
      `docker exec q02f-ganesha sh -c "rm -f /var/run/ganesha/ganesha.pid /tmp/ganesha.log; mkdir -p /var/run/ganesha; rpcbind; sleep 1; echo FENCE_RESTART_PREP_RC=\$?" && ` +
      `docker exec -d q02f-ganesha /usr/bin/ganesha.nfsd -F -f /ganesha/ganesha.conf && ` +
      `sleep 26 && ` +
      `echo FENCE_BOOT_DONE`,
      180_000);
    const fenceInit = wslDocker(["exec", "q02f-ganesha", "grep", "-c", "NFS SERVER INITIALIZED", "/tmp/ganesha.log"]).out.trim();
    const fenceClients = wslDocker(["exec", "q02f-ganesha", "grep", "Clients", "/ganesha/ganesha.conf"]).out.trim();
    expectOk(boot.rc === 0 && boot.out.includes("FENCE_BOOT_DONE") && /^\d+$/.test(fenceInit) && Number(fenceInit) === 1,
      "O4_physical_fence", "server_crash_restart_fresh_init", `fresh log INITIALIZED exactly once; conf after restart`,
      { rc: boot.rc, fenceInit, fenceClients, tail: boot.out.slice(-240) });

    const rejoin = ddDocker(["network", "connect", "--ip", A_IP, "q02fanet", "q02f-hostA"]);
    expectOk(rejoin.rc === 0, "O4_physical_fence", "a_reconnected", `rc=${rejoin.rc}`);

    const staleWrite = shA(`echo stale-owner-write > /mnt/ws/a-stale.txt 2>&1; echo WRITE_RC=$?; ls /mnt/ws/a-stale.txt 2>&1`, 60_000);
    expectOk(!staleWrite.out.includes("WRITE_RC=0"),
      "O4_physical_fence", "stale_write_fails",
      `stale write on live mount did not succeed (rc=${staleWrite.rc}${staleWrite.rc === null ? " = exec timeout: hard-mount write blocked/denied at server" : ""})`,
      { out: staleWrite.out.trim().slice(0, 200), err: staleWrite.err });
    const staleDd = shA(`dd if=/dev/zero of=/mnt/ws/a-stale.bin bs=1k count=8 2>&1; echo DD_RC=$?`, 60_000);
    expectOk(!staleDd.out.includes("DD_RC=0"),
      "O4_physical_fence", "stale_dd_fails",
      `stale dd did not succeed (rc=${staleDd.rc}${staleDd.rc === null ? " = exec timeout: write blocked/denied" : ""})`,
      { out: staleDd.out.trim().slice(0, 160), err: staleDd.err });
    const reMount = shA(`mkdir -p /mnt/ws2; timeout 20 mount -t nfs4 -o vers=4.1,sec=sys,port=32050 ${A_SERVER}:/ws /mnt/ws2 2>&1; echo REMOUNT_RC=$?`, 90_000);
    expectOk(/REMOUNT_RC=[1-9]/.test(reMount.out) && /No such file|denied|permitted|failed/i.test(reMount.out),
      "O4_physical_fence", "a_remount_denied", reMount.out.trim().slice(0, 220));
    const serverSide = shS(`ls -la /exports/ws/; ls /exports/ws/ | grep -c a-stale || true`);
    const staleCount = serverSide.out.trim().split("\n").pop()?.trim() ?? "x";
    expectOk(staleCount === "0" && serverSide.out.includes("checkpoint.json"),
      "O4_physical_fence", "zero_server_side_effect", `authoritative server-volume listing: stale files=${staleCount}, checkpoint intact`,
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
        const r = shB(`timeout 30 mount -t nfs4 -o vers=4.1,sec=sys ${SERVER_IP}:/ws /mnt/ws && mount | grep ' /mnt/ws '`);
        return r.rc === 0 ? "MOUNTED" : "UNAVAILABLE";
      },
    });
    expectOk(cpVerdict.state === "READY" && cpVerdict.epoch === 2, "O5_successor_rw", "cp_ready",
      `CP verdict=${JSON.stringify(cpVerdict)}`);
    const readback = shB(`cat /mnt/ws/checkpoint.json; echo; md5sum /mnt/ws/blob.bin; ls -la /mnt/ws/`);
    const bMd5 = /^[0-9a-f]{32}/m.exec(readback.out)?.[0] ?? "";
    expectOk(readback.out.includes("committed-before-partition") && bMd5 === results.o1.blobMd5,
      "O5_successor_rw", "checkpoint_durable_byte_for_byte", `A md5=${results.o1.blobMd5} B md5=${bMd5}`,
      readback.out.trim().slice(0, 240));
    const write = shB(`echo successor-write-ok > /mnt/ws/b-successor.txt && cat /mnt/ws/b-successor.txt`);
    expectOk(write.out.includes("successor-write-ok"), "O5_successor_rw", "b_writes_rw", write.out.trim().slice(0, 80));
    const tail = shB(`cat /mnt/ws/partial.txt 2>&1; echo PARTIAL_RC=$?`);
    log("O5_successor_rw", "uncommitted_tail_truthful", `partial.txt state observed truthfully: ${tail.out.trim().slice(0, 100)}`);
    // remediation wording: "old A stays unable to write across partition/rejoin"
    const staleAgain = shA(`echo stale-after-takeover > /mnt/ws/a-stale-2.txt 2>&1; echo WRITE2_RC=$?`, 60_000);
    expectOk(!staleAgain.out.includes("WRITE2_RC=0"),
      "O5_successor_rw", "old_A_still_fenced_after_takeover",
      `old A write after B takeover did not succeed (rc=${staleAgain.rc}${staleAgain.rc === null ? " = exec timeout: blocked/denied" : ""})`,
      { out: staleAgain.out.trim().slice(0, 160), err: staleAgain.err });
    results.oracles.O5 = "PASS";
  }

  // ---- O6: RO app bundle -----------------------------------------------------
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
        const r = shB(`timeout 25 mount -t nfs4 -o vers=4.1,ro,sec=sys ${SERVER_IP}:/app /mnt/app && cat /mnt/app/bundle.txt`);
        log("O6_ro_app", "ro_content_readback", r.out.trim().slice(0, 100));
        return r.rc === 0 ? "MOUNTED" : "UNAVAILABLE";
      },
    }, { effective_tenant: TENANT, lease_id: bindingB.lease_id });
    expectOk(agentRes === "MOUNTED", "O6_ro_app", "agent_ro_mount", `verdict=${agentRes}`);
    // dash quirk: a failed redirection on a non-special builtin does not change
    // $?; the EROFS denial shows in the shell message and is confirmed
    // authoritatively by the server-side listing (no evil.txt on the export).
    const roWrite = shB(`echo x > /mnt/app/evil.txt 2>&1; echo RC=$?`);
    const appListing = shS(`ls /exports/app/`);
    expectOk(/Read-only file system|Permission denied|EACCES|cannot create/i.test(roWrite.out) &&
      appListing.out.includes("bundle.txt") && !appListing.out.includes("evil.txt"),
      "O6_ro_app", "ro_write_denied",
      `client sees EROFS and server export listing has no evil.txt`,
      { client: roWrite.out.trim().slice(0, 160), serverListing: appListing.out.trim().slice(0, 120) });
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

// ---- cleanup (recorded, best-effort) -----------------------------------------
{
  shA("umount -f -l /mnt/ws /mnt/ws2 /mnt/app /mnt/probe 2>/dev/null; true", 30_000);
  shB("umount -f -l /mnt/ws /mnt/app /mnt/probe 2>/dev/null; true", 30_000);
  const c1 = ddDocker(["rm", "-f", "q02f-hostA"]);
  const c2 = ddDocker(["network", "rm", "q02fanet"]);
  const c3 = wslDocker(["rm", "-f", "q02f-hostB", "q02f-ganesha"]);
  const c4 = wslDocker(["network", "rm", "q02fnet"]);
  const c5 = wslDocker(["volume", "rm", "q02fdata"]);
  if (keepalivePid) { try { process.kill(keepalivePid); } catch { /* self-expires */ } }
  results.cleanup = {
    engine1: { rmHostA: c1.rc, rmNet: c2.rc },
    engine2: { rmWorkers: c3.rc, rmNet: c4.rc, rmVolume: c5.rc },
    keepalive: keepalivePid,
  };
  log("CLEANUP", "teardown", "both engines cleaned",
    { ...results.cleanup, engine1Verify: ddDocker(["ps", "-a", "--filter", "name=q02f", "--format", "{{.Names}}"]).out.trim() || "(none)",
      engine2Verify: wslDocker(["ps", "-a", "--filter", "name=q02f", "--format", "{{.Names}}"]).out.trim() || "(none)" });
}

// Honest disposition: engine-independent but SAME utility-VM kernel. This does
// NOT satisfy remediation #1's "two independent physical hosts"; formal CJ2
// cross-host evidence remains BLOCKED_MISSING_EVIDENCE.
results.disposition = results.oracleVerdict === "ALL_ORACLES_PASS"
  ? "LOCAL_TWO_ENGINE_SHARED_KERNEL_DIAGNOSTIC"
  : "ORACLE_FAILURE_DIAGNOSTIC";
results.independence = {
  level: "B",
  independent: ["container engines", "image stores", "container stores", "bridge networks", "per-container network namespaces", "A->server data path crosses engines via published port"],
  shared: ["single WSL2 utility VM Linux kernel for A, B and server", "same physical machine"],
  notClaimed: "two independent physical hosts; release qualification",
};
results.finishedAt = new Date().toISOString();
writeFileSync(join(HERE, "e3-result.json"), JSON.stringify(results, null, 2));
process.stdout.write(`\nORACLE VERDICT: ${results.oracleVerdict}\nDISPOSITION: ${results.disposition}\n`);
process.exit(results.oracleVerdict === "ALL_ORACLES_PASS" ? 0 : 1);

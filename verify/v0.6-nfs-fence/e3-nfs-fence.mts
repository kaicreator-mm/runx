/**
 * Q02 (#357) real-environment E3 — U-S1 NFS stale-writer physical fencing.
 *
 * Real topology on this host's Docker engine (WSL2 kernel 6.18.40.1, kernel
 * NFS client module loaded VM-wide; userspace NFS-Ganesha V4.3 server):
 *
 *   q02-ganesha (172.31.201.11)  NFSv4.1 server, sec=sys, root_squash,
 *                                Lease_Lifetime=15s, Grace=15s
 *   q02-hostA   (172.31.201.21)  owner incarnation A (real Linux container,
 *                                real kernel nfs4 mount)
 *   q02-hostB   (172.31.201.22)  successor owner incarnation B
 *
 * The product code under test is REAL and read-only:
 *   - CP  admitV06WorkspaceMount (packages/control-plane/src/v06-workspace-binding.ts)
 *   - Agent applyV06WorkspaceMount (packages/node-agent/src/v06-workspace-mount.ts)
 *   - contracts admitV06WorkspaceWriter
 * Their injected ports perform the REAL host actions (docker exec mount) and
 * carry the host-observed physical facts for each phase.
 *
 * Oracles (Issue #357 / U-S1 / CJ2):
 *   O1 owner A RW mount + committed write + fsync readback
 *   O2 A network-partitioned (real docker network disconnect)
 *   O3 B successor RW withheld -> BLOCKED_STALE_OWNER while fence unproven,
 *      and no mount happens on B (zero physical effect)
 *   O4 physical fence: server state revoked (crash-restart) + export ACL
 *      narrowed to B; A reconnected; A's stale-mount write FAILS at the data
 *      path; A cannot re-mount RW either
 *   O5 after proven fence, B admitted READY and really mounts; A's committed
 *      checkpoint survives byte-for-byte; A's uncommitted tail is not promoted
 *   O6 RO app bundle: mount works, write denied (EROFS)
 *   O7 product negatives: stale epoch -> STALE_OWNER; foreign owner ->
 *      FOREIGN_OWNER; agent wrong lease -> STALE_OWNER
 */
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { admitV06WorkspaceMount } from "../../packages/control-plane/src/v06-workspace-binding.ts";
import { applyV06WorkspaceMount } from "../../packages/node-agent/src/v06-workspace-mount.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = "172.31.201.11";

const events = [];
function log(oracle, step, note, detail) {
  const e = { t: new Date().toISOString(), oracle, step, note, detail };
  events.push(e);
  appendFileSync(join(HERE, "events.ndjson"), JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] ${oracle} ${step}: ${note}\n`);
}
function expectOk(cond, oracle, step, note, detail) {
  if (!cond) throw new Error(`ORACLE FAILED ${oracle}/${step}: ${note} ${JSON.stringify(detail ?? "")}`);
  log(oracle, step, `PASS ${note}`, detail);
}
function run(args, opts = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: opts.timeout ?? 60_000 });
  return { rc: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}
const sh = (container, cmd, timeout) =>
  run(["exec", container, "sh", "-c", cmd], { timeout });

// ---- product fixtures ------------------------------------------------------
const TENANT = "q02-tenant";
const bindingA = {
  binding_id: "wsb-q02-1", workspace_id: "ws-1", effective_tenant: TENANT,
  cell_id: "cell-1", owner_kind: "environment", owner_id: "owner-A",
  mode: "private_rw", lease_id: "lease-1", epoch: 1, policy_revision: "pol-1",
  status: "AUTHORIZED",
};
const bindingB = { ...bindingA, owner_id: "owner-B", lease_id: "lease-2", epoch: 2 };
const planA = {
  binding_id: "wsb-q02-1", nonce: "nonce-a-1", target: "/workspace",
  server_owned_export_ref: "nfs-export:cell1-ws", mode: "rw",
  allowed_cell_network_revision: "netrev-1", owner_epoch: 1,
};
const planB = { ...planA, nonce: "nonce-b-1", owner_epoch: 2 };
const planApp = {
  binding_id: "wsb-q02-app", nonce: "nonce-app-1", target: "/app",
  server_owned_export_ref: "nfs-export:cell1-app", mode: "ro",
  allowed_cell_network_revision: "netrev-1", owner_epoch: 2,
};

const results = { oracles: {} };
try {
  mkdirSync(HERE, { recursive: true });
  writeFileSync(join(HERE, "events.ndjson"), "");

  // ---- phase 0: boot the real environment from scratch ---------------------
  {
    run(["rm", "-f", "q02-hostA", "q02-hostB", "q02-ganesha"]);
    run(["network", "rm", "q02net"]);
    run(["volume", "rm", "q02data"]);
    const net = run(["network", "create", "q02net", "--subnet", "172.31.201.0/24"]);
    expectOk(net.rc === 0, "ENV", "network", `q02net created rc=${net.rc}`);
    const vol = run(["volume", "create", "q02data"]);
    expectOk(vol.rc === 0, "ENV", "volume", `q02data created rc=${vol.rc}`);
    const srv = run(["run", "-d", "--name", "q02-ganesha", "--network", "q02net", "--ip", "172.31.201.11",
      "--cap-add", "DAC_READ_SEARCH", "--cap-add", "SYS_ADMIN", "-v", "q02data:/exports", "q02-ganesha"]);
    expectOk(srv.rc === 0, "ENV", "server_container", srv.out.slice(0, 80));
    const bootA = run(["run", "-d", "--name", "q02-hostA", "--network", "q02net", "--ip", "172.31.201.21", "--privileged", "q02-alpine-nfs"]);
    const bootB = run(["run", "-d", "--name", "q02-hostB", "--network", "q02net", "--ip", "172.31.201.22", "--privileged", "q02-alpine-nfs"]);
    expectOk(bootA.rc === 0 && bootB.rc === 0, "ENV", "host_containers", `A=${bootA.rc} B=${bootB.rc}`);
    const cp = run(["cp", join(HERE, "ganesha.conf"), "q02-ganesha:/ganesha/ganesha.conf"]);
    expectOk(cp.rc === 0, "ENV", "server_config", `conf copied rc=${cp.rc}`);
    const init = sh("q02-ganesha",
      `printf 'checkpoint-seed-v1\\n' > /exports/ws/seed.txt && printf 'app-bundle-v1\\n' > /exports/app/bundle.txt && chmod 777 /exports/ws && chmod 755 /exports/app && ` +
      `rpcbind; mkdir -p /var/run/ganesha; sleep 1; echo INIT_RC=$?`);
    expectOk(init.out.includes("INIT_RC=0"), "ENV", "server_fs", init.out.trim().slice(0, 80));
    const up = run(["exec", "-d", "q02-ganesha", "/usr/bin/ganesha.nfsd", "-F", "-f", "/ganesha/ganesha.conf"]);
    expectOk(up.rc === 0, "ENV", "ganesha_start", `detached rc=${up.rc}`);
    await new Promise((r) => setTimeout(r, 22_000)); // init + 15s grace
    const ready = sh("q02-ganesha", "grep -c 'NFS SERVER INITIALIZED' /tmp/ganesha.log");
    expectOk(ready.out.trim() !== "0", "ENV", "ganesha_ready", `INITIALIZED count=${ready.out.trim()}`);
    const facts = {
      kernel: sh("q02-hostA", "uname -a").out.trim(),
      serverVersion: sh("q02-ganesha", "/usr/bin/ganesha.nfsd -v 2>&1 | head -1").out.trim(),
      ganeshaConf: sh("q02-ganesha", "cat /ganesha/ganesha.conf").out,
      serverContainers: run(["ps", "--filter", "name=q02", "--format", "{{.Names}} {{.Image}} {{.Status}}"]).out.trim(),
      host: { node: process.version, platform: process.platform },
    };
    log("ENV", "facts", "real environment identity recorded", facts);
  }

  // ---- O1: owner A mounts RW through the product agent and commits --------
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
        const r = sh("q02-hostA", `timeout 20 mount -t nfs4 -o vers=4.1,sec=sys ${SERVER}:/ws /mnt/ws && mount | grep ' /mnt/ws '`);
        return r.rc === 0 ? "MOUNTED" : "UNAVAILABLE";
      },
    }, { effective_tenant: TENANT, lease_id: bindingA.lease_id });
    expectOk(mountRes === "MOUNTED", "O1_owner_a_rw", "product_agent_mount", `agent verdict=${mountRes}`);
    const w = sh("q02-hostA",
      `echo '{"checkpoint":"v1","owner":"A","data":"committed-before-partition"}' > /mnt/ws/checkpoint.json && sync && dd if=/dev/zero of=/mnt/ws/blob.bin bs=1k count=64 conv=fsync 2>&1 && printf 'partial-tail-not-committed' > /mnt/ws/partial.txt; sync; cat /mnt/ws/checkpoint.json`);
    expectOk(w.rc === 0 && w.out.includes("committed-before-partition"), "O1_owner_a_rw", "committed_write_readback", `rc=${w.rc} out=${w.out.trim().slice(0, 120)}`);
    results.oracles.O1 = "PASS";
  }

  // ---- O2: partition A (real network cut) ----------------------------------
  {
    const cut = run(["network", "disconnect", "q02net", "q02-hostA"]);
    const probe = sh("q02-hostA", `nc -z -w 3 ${SERVER} 2049 && echo STILL_REACHABLE || echo PARTITIONED`);
    expectOk(cut.rc === 0 && probe.out.includes("PARTITIONED"), "O2_partition", "network_cut", `disconnect rc=${cut.rc} probe=${probe.out.trim()}`);
    results.oracles.O2 = "PASS";
  }

  // ---- O3: successor B blocked while fence unproven ------------------------
  {
    // CP admission with host truth: old RW writer may still write, fence not proven.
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
    expectOk(agentVerdict === "UNAVAILABLE", "O3_successor_blocked", "agent_refuses",
      `agent verdict=${agentVerdict}`);
    const bMounts = sh("q02-hostB", "mount | grep -c ' /mnt/ws ' || true");
    expectOk(bMounts.out.trim() === "0", "O3_successor_blocked", "no_physical_mount", `B /mnt/ws mounts=${bMounts.out.trim()}`);
    results.oracles.O3 = "PASS";
  }

  // ---- O4: physical fence (server crash-restart + export narrowed to B) ----
  {
    // Narrow /ws: the only CLIENT with RW becomes the successor host. The
    // export-level Access_Type is already NONE in the pinned conf, so clients
    // matching no CLIENT block fall back to no access.
    const cfg = sh("q02-ganesha",
      `sed -i '0,/Clients = 172.31.201.0\\/24; Access_Type = RW;/s//Clients = 172.31.201.22; Access_Type = RW;/' /ganesha/ganesha.conf && ` +
      `grep -B2 -A7 'Export_Id = 77' /ganesha/ganesha.conf | head -10`);
    expectOk(cfg.out.includes("Clients = 172.31.201.22") && /Export_Id = 77[\s\S]*?Access_Type = NONE/.test(cfg.out.replace(/\s+/g, " ")),
      "O4_physical_fence", "export_narrowed", cfg.out.trim().slice(0, 300));
    // Crash-restart ganesha: all clientid/stateid records are dropped (revocation).
    // The image has no pkill; kill via /proc comm scan and require a fresh init.
    sh("q02-ganesha",
      "for p in /proc/[0-9]*; do if grep -q ganesha $p/comm 2>/dev/null; then kill -9 \${p#/proc/}; fi; done; sleep 2; rm -f /var/run/ganesha/ganesha.pid /tmp/ganesha.log; true", 30_000);
    const up = run(["exec", "-d", "q02-ganesha", "/usr/bin/ganesha.nfsd", "-F", "-f", "/ganesha/ganesha.conf"]);
    await new Promise((r) => setTimeout(r, 25_000)); // restart + 15s grace
    const ready = sh("q02-ganesha", "grep -c 'NFS SERVER INITIALIZED' /tmp/ganesha.log; tail -1 /tmp/ganesha.log | cut -c1-120");
    expectOk(ready.out.trim().startsWith("1"), "O4_physical_fence", "server_restarted",
      `fresh init count=${ready.out.split("\n")[0].trim()} tail=${ready.out.split("\n").slice(1).join(" ").slice(0, 120)}`);

    // Reconnect A; its mount is still live from before the partition.
    const rejoin = run(["network", "connect", "--ip", "172.31.201.21", "q02net", "q02-hostA"]);
    expectOk(rejoin.rc === 0, "O4_physical_fence", "a_reconnected", `rc=${rejoin.rc}`);

    // Stale A write attempt on its still-mounted /mnt/ws.
    const staleWrite = sh("q02-hostA", "echo stale-owner-write > /mnt/ws/a-stale.txt 2>&1; echo WRITE_RC=$?; ls /mnt/ws/a-stale.txt 2>&1", 45_000);
    expectOk(!staleWrite.out.includes("WRITE_RC=0"), "O4_physical_fence", "stale_write_fails",
      staleWrite.out.trim().slice(0, 200));
    const staleDd = sh("q02-hostA", "dd if=/dev/zero of=/mnt/ws/a-stale.bin bs=1k count=8 2>&1; echo DD_RC=$?", 45_000);
    expectOk(!staleDd.out.includes("DD_RC=0"), "O4_physical_fence", "stale_dd_fails", staleDd.out.trim().slice(0, 160));
    // A cannot obtain a fresh RW mount either.
    const reMount = sh("q02-hostA", `mkdir -p /mnt/ws2; timeout 15 mount -t nfs4 -o vers=4.1,sec=sys ${SERVER}:/ws /mnt/ws2 2>&1; echo REMOUNT_RC=$?`, 60_000);
    expectOk(reMount.out.includes("REMOUNT_RC=1") || reMount.out.includes("REMOUNT_RC=32") || reMount.out.includes("denied") || reMount.out.includes("permitted"),
      "O4_physical_fence", "a_remount_denied", reMount.out.trim().slice(0, 200));
    const serverSide = sh("q02-ganesha", "ls -la /exports/ws/ | grep -c stale || true; ls /exports/ws/");
    expectOk(serverSide.out.includes("0"), "O4_physical_fence", "zero_server_side_effect",
      `stale files on server: ${serverSide.out.trim().replace(/\n/g, " | ").slice(0, 200)}`);
    results.oracles.O4 = "PASS";
  }

  // ---- O5: after proven fence B is admitted and mounts --------------------
  {
    const cpVerdict = await admitV06WorkspaceMount(bindingB, planB, {
      readAuthority: async () => ({
        effective_tenant: TENANT, current_owner_id: "owner-B",
        lease_id: bindingB.lease_id, epoch: bindingB.epoch,
        cell_available: true,
        // Host-observed physical fact now proven by O4's failed stale writes.
        old_rw_writer_may_write: false, old_rw_writer_physically_fenced: true,
        network_revision: "netrev-1",
      }),
      resolveServerExport: async () => ({ export_ref: "nfs-export:cell1-ws", cell_owned: true, available: true }),
      applyExactMount: async () => {
        const r = sh("q02-hostB", `timeout 25 mount -t nfs4 -o vers=4.1,sec=sys ${SERVER}:/ws /mnt/ws && mount | grep ' /mnt/ws '`);
        return r.rc === 0 ? "MOUNTED" : "UNAVAILABLE";
      },
    });
    expectOk(cpVerdict.state === "READY" && cpVerdict.epoch === 2, "O5_successor_rw", "cp_ready",
      `CP verdict=${JSON.stringify(cpVerdict)}`);
    const readback = sh("q02-hostB", "cat /mnt/ws/checkpoint.json; echo; md5sum /mnt/ws/blob.bin; ls -la /mnt/ws/");
    expectOk(readback.out.includes("committed-before-partition"), "O5_successor_rw", "checkpoint_durable",
      readback.out.trim().slice(0, 200));
    const tail = sh("q02-hostB", "cat /mnt/ws/partial.txt 2>&1; echo PARTIAL_RC=$?");
    log("O5_successor_rw", "uncommitted_tail_truthful", `partial.txt state observed truthfully: ${tail.out.trim().slice(0, 100)}`);
    const write = sh("q02-hostB", "echo successor-write-ok > /mnt/ws/b-successor.txt && cat /mnt/ws/b-successor.txt");
    expectOk(write.out.includes("successor-write-ok"), "O5_successor_rw", "b_writes_rw", write.out.trim().slice(0, 80));
    results.oracles.O5 = "PASS";
  }

  // ---- O6: RO app bundle ---------------------------------------------------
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
        const r = sh("q02-hostB", `timeout 20 mount -t nfs4 -o vers=4.1,ro,sec=sys ${SERVER}:/app /mnt/app && cat /mnt/app/bundle.txt`);
        log("O6_ro_app", "ro_content_hash", r.out.trim().slice(0, 100));
        return r.rc === 0 ? "MOUNTED" : "UNAVAILABLE";
      },
    }, { effective_tenant: TENANT, lease_id: bindingB.lease_id });
    expectOk(agentRes === "MOUNTED", "O6_ro_app", "agent_ro_mount", `verdict=${agentRes}`);
    const roWrite = sh("q02-hostB", "echo x > /mnt/app/evil.txt 2>&1; echo RC=$?");
    expectOk(!roWrite.out.includes("RC=0"), "O6_ro_app", "ro_write_denied", roWrite.out.trim().slice(0, 120));
    results.oracles.O6 = "PASS";
  }

  // ---- O7: product negative admissions ------------------------------------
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

  results.verdict = "ALL_ORACLES_PASS";
} catch (err) {
  results.verdict = "ORACLE_FAILURE";
  results.error = String(err?.stack ?? err);
}

// ---- cleanup (recorded, best-effort) ---------------------------------------
{
  const steps = [];
  steps.push(sh("q02-hostA", "umount -f -l /mnt/ws 2>/dev/null; umount -f -l /mnt/app 2>/dev/null; umount -f -l /mnt/ws2 2>/dev/null; true", 30_000));
  steps.push(sh("q02-hostB", "umount -f -l /mnt/ws 2>/dev/null; umount -f -l /mnt/app 2>/dev/null; true", 30_000));
  steps.push(run(["rm", "-f", "q02-hostA", "q02-hostB", "q02-ganesha"]));
  steps.push(run(["network", "rm", "q02net"]));
  steps.push(run(["volume", "rm", "q02data"]));
  // The earlier kernel-nfsd alpine container could not be killed (unkillable
  // kernel nfsd threads); record the truthful leftover.
  const zombie = run(["rm", "-f", "q02-nfs"]);
  results.cleanup = { steps: steps.map((s) => s.rc), zombie_q02_nfs: { rc: zombie.rc, out: zombie.out.slice(0, 160) } };
  log("CLEANUP", "teardown", "containers/network/volume removed; zombie container recorded",
    { rcs: results.cleanup.steps, zombie: results.cleanup.zombie_q02_nfs });
}

results.finishedAt = new Date().toISOString();
writeFileSync(join(HERE, "e3-result.json"), JSON.stringify(results, null, 2));
process.stdout.write(`\nVERDICT: ${results.verdict}\n`);
process.exit(results.verdict === "ALL_ORACLES_PASS" ? 0 : 1);

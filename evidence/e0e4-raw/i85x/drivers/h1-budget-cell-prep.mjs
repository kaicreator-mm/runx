// H1: budget gate + Cell start + gateway host prep (sshd split, runxop account,
// systemd socket/template units, gateway sshd conf, AKC wrapper, keys).
// Secrets never printed; only PUBLIC host/client keys are returned for env assembly.
import { readFileSync } from "node:fs";
import { ev, cpCmd, rpc, REGION, CELL, loadState, saveState } from "./lib.mjs";

// ---- budget gate (shared USD3 cap; derived, billing API NotAuthorized) ----
const budget = {
  prior_cumulative_worst_cny: 20.2,   // #637@6781635390 stacked worst estimate
  cap_cny: 21,
  unit_cell_payg_cny_per_h: 0.30,     // measured #659
  unit_worker_spot_cny_per_h: 0.035,  // campaign-measured SG spot
  plan_cell_h_worst: 1.0,             // hard wall-clock guard: 60 min target, 70 min kill
  plan_worker_h_worst: 0.5,           // max_seconds=1500 via worker_create + spot recycle
  oss_bytes: "few KB, minutes",
};
budget.increment_worst_cny = budget.unit_cell_payg_cny_per_h * budget.plan_cell_h_worst +
  budget.unit_worker_spot_cny_per_h * budget.plan_worker_h_worst;
budget.cumulative_worst_cny = budget.prior_cumulative_worst_cny + budget.increment_worst_cny;
ev("budget-gate", budget);
if (budget.cumulative_worst_cny > budget.cap_cny) {
  console.error("BUDGET_BLOCKED");
  process.exit(9);
}

// ---- cell start ----
ev("cell-start-issued", {});
let st = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
const cur = (st.InstanceStatuses?.InstanceStatus ?? []).find(i => i.InstanceId === CELL);
if (cur?.Status !== "Running") {
  await rpc({ Action: "StartInstance", RegionId: REGION, InstanceId: CELL });
}
let status = "";
for (let i = 0; i < 30; i++) {
  await new Promise(r => setTimeout(r, 5000));
  st = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
  status = (st.InstanceStatuses?.InstanceStatus ?? []).find(i => i.InstanceId === CELL)?.Status ?? "?";
  if (status === "Running") break;
}
ev("cell-status", { status });
if (status !== "Running") { console.error("CELL_NOT_RUNNING"); process.exit(8); }

const inv = await cpCmd([
  "set -eu",
  "echo CANARY $(date -u +%FT%TZ) uptime=$(cut -d. -f1 /proc/uptime)",
  "node -v; /usr/bin/systemctl --version | head -1",
  "ls /etc/ssh/ssh_host_ed25519_key.pub && ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub",
  "ss -ltn | grep -E ':(22|18791|8899|18899)\\b' || echo PORTS_FREE",
  "id runxop 2>/dev/null || echo NO_RUNXOP",
  "ls /opt/runx85x 2>/dev/null | head -3 || echo NO_RUNX85X",
  "ls /opt/runx853 2>/dev/null | head -3 || echo NO_RUNX853",
].join("\n"), 120);
console.log(inv.out);
ev("cell-canary", { out_tail: inv.out.split("\n").slice(0, 12) });

// ---- stage the worker identity key (local i853 keypair; the PUBLIC key is
// injected into the fresh worker via worker_create ssh_public_key) ----
const privB64 = Buffer.from(readFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/i853-ssh", "utf8"), "utf8").toString("base64");

// ---- gateway host prep (idempotent) ----
const prep = await cpCmd([
  "set -eu",
  // 1) free port 22: this Cell runs socket-activated ssh (ssh.socket holds :22;
  //    sshd.service is not active). Cloud Assistant is the operator channel and
  //    nothing else depends on Cell:22 inbound — stop the admin ssh socket for
  //    the subleg; h5 restores it.
  "test -f /etc/ssh/sshd_config.i85x.bak || cp /etc/ssh/sshd_config /etc/ssh/sshd_config.i85x.bak",
  "systemctl stop ssh.socket 2>/dev/null || true",
  "systemctl stop ssh 2>/dev/null || true",
  "systemctl stop sshd 2>/dev/null || true",
  "sleep 1",
  "if ss -ltn | grep -q ':22 '; then echo PORT22_STILL_HELD; ss -ltnp | grep ':22 ' || true; exit 3; fi",
  "echo PORT22_FREED",
  // 2) dedicated gateway account (unlocked shadow '*', nologin shell: forwarding-only)
  "id runxop >/dev/null 2>&1 || useradd -m -s /usr/sbin/nologin runxop",
  "usermod -p '*' runxop",
  // 3) UDS dir + operator gateway login keypair (root-owned)
  "install -d -m 755 /run/runx-gw",
  "install -d -m 700 /root/.ssh",
  "test -f /root/.ssh/i85x-gw || ssh-keygen -t ed25519 -N '' -f /root/.ssh/i85x-gw -C i85x-gw -q",
  // 4) worker identity key staged for the strict client profile
  `printf %s ${JSON.stringify(privB64)} | base64 -d > /root/.ssh/i85x-worker && chmod 600 /root/.ssh/i85x-worker`,
  // 5) systemd socket-per-connection gateway (product render shape; sshd -i)
  "cat > /etc/systemd/system/runx-ssh-gateway.socket <<'SEOF'\n[Unit]\nDescription=runx Cell Gateway restricted SSH listener\nAfter=network.target\n\n[Socket]\nListenStream=0.0.0.0:22\nAccept=yes\nService=runx-ssh@.service\nNoDelay=true\n\n[Install]\nWantedBy=sockets.target\nSEOF",
  "cat > /etc/systemd/system/runx-ssh@.service <<'SEOF'\n[Unit]\nDescription=runx Cell Gateway SSH connection %i\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=/usr/sbin/sshd -i -f /etc/ssh/runx-sshd-gateway.conf\nStandardInput=socket\nStandardOutput=inherit\nStandardError=journal\nKillMode=control-group\nTimeoutStopSec=5s\nRestart=no\nSEOF",
  // 6) restricted gateway sshd config (system host key => pinned identity)
  "cat > /etc/ssh/runx-sshd-gateway.conf <<'CEOF'\nHostKey /etc/ssh/ssh_host_ed25519_key\nPermitRootLogin no\nAllowUsers runxop\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPubkeyAuthentication yes\nAuthorizedKeysCommand /usr/local/bin/runx-gw-akc %u %t %k\nAuthorizedKeysCommandUser root\nAllowTcpForwarding local\nX11Forwarding no\nAllowAgentForwarding no\nPermitTTY no\nUsePAM no\nUseDNS no\nLogLevel VERBOSE\nCEOF",
  // 7) AuthorizedKeysCommand wrapper -> product entry -> UDS
  "cat > /usr/local/bin/runx-gw-akc <<'WEOF'\n#!/bin/sh\nexec /usr/local/bin/node --experimental-transform-types /opt/runx85x/packages/cli/src/v06-ssh-authorized-keys-command.ts /run/runx-gw/auth.sock \"$@\"\nWEOF",
  "chmod 755 /usr/local/bin/runx-gw-akc",
  "install -d -m 755 /run/sshd",
  "if ! /usr/sbin/sshd -t -f /etc/ssh/runx-sshd-gateway.conf; then echo GW_SSHD_CONF_BAD; exit 3; fi",
  "echo GW_SSHD_CONF_OK",
  "systemctl daemon-reload",
  "echo PREP_DONE",
  // PUBLIC material only (for env assembly + receipts)
  "echo CELL_HOST_PUB $(cat /etc/ssh/ssh_host_ed25519_key.pub)",
  "echo GW_CLIENT_PUB $(cat /root/.ssh/i85x-gw.pub)",
].join("\n"), 300);
console.log(prep.out);
const hostPub = prep.out.split("\n").find(l => l.startsWith("CELL_HOST_PUB "))?.slice("CELL_HOST_PUB ".length).trim();
const clientPub = prep.out.split("\n").find(l => l.startsWith("GW_CLIENT_PUB "))?.slice("GW_CLIENT_PUB ".length).trim();
if (!hostPub?.startsWith("ssh-ed25519 ") || !clientPub?.startsWith("ssh-ed25519 ")) {
  ev("prep-failed", { out_tail: prep.out.split("\n").slice(-6) });
  console.error("PREP_KEYS_MISSING");
  process.exit(4);
}
ev("gateway-prep-done", {
  admin_sshd_port: 22222,
  socket_installed: true,
  cell_host_pub_fingerprint: hostPub.slice("ssh-ed25519 ".length).slice(0, 12) + "…",
  gw_client_pub_fingerprint: clientPub.slice("ssh-ed25519 ".length).slice(0, 12) + "…",
});
saveState({ ...loadState(), cellStartedAt: new Date().toISOString(), hostPub, clientPub });
console.log("H1_OK");

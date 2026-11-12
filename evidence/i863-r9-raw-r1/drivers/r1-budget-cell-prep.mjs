// R9-E3 R1: fail-closed budget gate -> Cell start -> canary -> gateway host prep.
// NEW campaign cap CNY 20 (R9 admission spec step 2): historical #637 CNY 20.38/21
// was a DIFFERENT campaign — not spend authorization, no budget reset, disclosed only.
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { ev, cpCmd, rpc, loadState, saveState, REGION, CELL, VER } from "./lib.mjs";

const budget = {
  campaign: "i863-r9-new",
  cap_cny: 20,
  unit_cell_payg_cny_per_h: 0.30, // #659-measured
  plan_cell_h_worst: 4.0,         // hard wall-clock guard
  builder_budget_cny: 6.0,        // code-enforced: offer*max(3600,min_billable)/3600 <= 6 (ECF_MCP_IMAGE_QUALIFICATION_MAX_CNY=12, /2)
  candidate_budget_cny: 6.0,      // code-enforced: offer*max(1800,min_billable)/3600 <= 6
  unit_worker_spot_cny_per_h: 0.035, // spot history + #637 measured
  plan_worker_h_worst: 0.5,
  image_storage_cny_worst: 0.40,  // ~10GiB * 0.118/GiB/mo * 168h/730h, retention <=168h then delete
  prior_campaign_note: "#637 spent cumulative worst CNY 20.38 of 21 (different campaign; not an allowance for this one)",
};
budget.increment_worst_cny = budget.unit_cell_payg_cny_per_h * budget.plan_cell_h_worst +
  budget.builder_budget_cny + budget.candidate_budget_cny +
  budget.unit_worker_spot_cny_per_h * budget.plan_worker_h_worst + budget.image_storage_cny_worst;
ev("budget-gate", budget);
if (budget.increment_worst_cny > budget.cap_cny) {
  console.error("BUDGET_BLOCKED: worst case exceeds cap — ZERO provider mutations");
  process.exit(9);
}

// One-time operator-minted request key (admitRequestKey compares exactly).
const requestKey = "r863-qb-" + randomBytes(8).toString("hex");
saveState({ ...loadState(), requestKey, budget });
ev("request-key-minted", { requestKey });

// ---- Cell start ----
let st = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
const cur = (st.InstanceStatuses?.InstanceStatus ?? []).find((i) => i.InstanceId === CELL);
if (cur?.Status !== "Running") {
  await rpc({ Action: "StartInstance", RegionId: REGION, InstanceId: CELL });
}
let status = "";
for (let i = 0; i < 30; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  st = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
  status = (st.InstanceStatuses?.InstanceStatus ?? []).find((i) => i.InstanceId === CELL)?.Status ?? "?";
  if (status === "Running") break;
}
ev("cell-status", { status });
if (status !== "Running") { console.error("CELL_NOT_RUNNING"); process.exit(8); }

const canary = await cpCmd([
  "set -eu",
  "echo CANARY $(date -u +%FT%TZ)",
  "node -v; /usr/bin/systemctl --version | head -1",
  "ls /etc/ssh/ssh_host_ed25519_key.pub >/dev/null && echo HOSTKEY_PRESENT",
  "ss -ltn | grep -E ':(22|18791|8899|18899)\\b' || echo PORTS_FREE",
  "id runxop 2>/dev/null || echo NO_RUNXOP",
  "ls /opt/runx853 /opt/runx847 /opt/runx85x 2>/dev/null | head -4 || true",
  "df -h /export/cell | tail -1",
  "touch /export/cell/.i863-rw-probe && rm -f /export/cell/.i863-rw-probe && echo NFS_RW_OK || echo NFS_RW_BROKEN",
].join("\n"), 120);
console.log(canary.out);
ev("cell-canary", { out_tail: canary.out.split("\n").slice(-9) });
if (canary.exit !== 0) { console.error("CANARY_FAILED"); process.exit(7); }

// ---- gateway host prep (idempotent; paths re-pointed to /opt/runx863) ----
const privB64 = Buffer.from(readFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/i853-ssh", "utf8"), "utf8").toString("base64");
const prep = await cpCmd([
  "set -eu",
  "test -f /etc/ssh/sshd_config.i863.bak || cp /etc/ssh/sshd_config /etc/ssh/sshd_config.i863.bak",
  "systemctl stop runx-gw-dispatch.service 2>/dev/null || true",
  "systemctl stop ssh.socket 2>/dev/null || true; systemctl stop ssh 2>/dev/null || true; systemctl stop sshd 2>/dev/null || true",
  "systemctl stop runx-ssh-gateway.socket 2>/dev/null || true",
  "systemctl stop 'runx-ssh@*' 2>/dev/null || true",
  "sleep 1",
  "if ss -ltn | grep -q ':22 '; then echo PORT22_STILL_HELD; ss -ltnp | grep ':22 ' || true; exit 3; fi",
  "echo PORT22_FREED",
  "id runxop >/dev/null 2>&1 || useradd -m -s /usr/sbin/nologin runxop",
  "usermod -p '*' runxop",
  "install -d -m 755 /run/runx-gw",
  "install -d -m 700 /root/.ssh",
  "test -f /root/.ssh/i863-gw || ssh-keygen -t ed25519 -N '' -f /root/.ssh/i863-gw -C i863-gw -q",
  `printf %s ${JSON.stringify(privB64)} | base64 -d > /root/.ssh/i863-worker && chmod 600 /root/.ssh/i863-worker`,
  "cat > /etc/ssh/runx-sshd-gateway.conf <<'CEOF'\nHostKey /etc/ssh/ssh_host_ed25519_key\nPermitRootLogin no\nAllowUsers runxop\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPubkeyAuthentication yes\nAuthorizedKeysCommand /usr/local/bin/runx-gw-akc %u %t %k\nAuthorizedKeysCommandUser root\nAllowTcpForwarding local\nX11Forwarding no\nAllowAgentForwarding no\nPermitTTY no\nUsePAM no\nUseDNS no\nLogLevel VERBOSE\nCEOF",
  "cat > /usr/local/bin/runx-gw-akc <<'WEOF'\n#!/bin/sh\nexec /usr/local/bin/node --experimental-transform-types /opt/runx863/packages/cli/src/v06-ssh-authorized-keys-command.ts /run/runx-gw/auth.sock \"$@\"\nWEOF",
  "chmod 755 /usr/local/bin/runx-gw-akc",
  "install -d -m 755 /run/sshd",
  "/usr/sbin/sshd -t -f /etc/ssh/runx-sshd-gateway.conf && echo GW_SSHD_CONF_OK",
  "systemctl daemon-reload",
  "echo PREP_DONE",
  "echo CELL_HOST_PUB $(cat /etc/ssh/ssh_host_ed25519_key.pub)",
  "echo GW_CLIENT_PUB $(cat /root/.ssh/i863-gw.pub)",
].join("\n"), 300);
console.log(prep.out.split("\n").filter((l) => !l.startsWith("ssh-ed25519 AAAA")).slice(-8).join("\n"));
const hostPub = prep.out.split("\n").find((l) => l.startsWith("CELL_HOST_PUB "))?.slice("CELL_HOST_PUB ".length).trim();
const clientPub = prep.out.split("\n").find((l) => l.startsWith("GW_CLIENT_PUB "))?.slice("GW_CLIENT_PUB ".length).trim();
if (!hostPub?.startsWith("ssh-ed25519 ") || !clientPub?.startsWith("ssh-ed25519 ")) {
  ev("prep-failed", { out_tail: prep.out.split("\n").slice(-6) });
  console.error("PREP_KEYS_MISSING");
  process.exit(4);
}
ev("gateway-prep-done", {
  cell_host_pub_fingerprint: hostPub.slice("ssh-ed25519 ".length).slice(0, 16) + "…",
  gw_client_pub_fingerprint: clientPub.slice("ssh-ed25519 ".length).slice(0, 16) + "…",
  admin_sshd_temporarily_stopped_for_intake: true,
});
saveState({ ...loadState(), cellStartedAt: new Date().toISOString(), hostPub, clientPub, ver: VER });
console.log("R1_OK");

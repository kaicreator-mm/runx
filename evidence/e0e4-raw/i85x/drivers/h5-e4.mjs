// H5: E4 teardown — release worker (idempotent), provider census zero-residue,
// serve stop, gateway artifacts removal, admin sshd restore to :22, secrets
// shred, OSS cleanup, Cell -> Stopped, budget final, local shared-service health.
import { ev, cpCmd, rpc, REGION, CELL, loadState, saveState } from "./lib.mjs";
import { ossDelete } from "./oss.mjs";

const st = loadState();

// 1) release the worker via MCP (idempotent), poll provider absence
if (st.worker?.lease) {
  const rel = await cpCmd([
    "set -eu",
    `node /root/mcpcall.mjs tools/call '{"name":"worker_release","arguments":{"lease_id":"${st.worker.lease}"}}' | head -c 200; echo`,
    "echo RELEASE_CALLED",
  ].join("\n"), 300);
  console.log(rel.out.split("\n").slice(-2).join(" "));
  ev("worker-release", {});
}
let gone = false;
if (st.worker?.rid) {
  for (let i = 0; i < 24; i++) {
    await new Promise(r => setTimeout(r, 10000));
    const inst = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: "50", PageNumber: "1" });
    const all = inst.Instances?.Instance ?? [];
    if (!all.find(x => x.InstanceId === st.worker.rid)) { gone = true; break; }
  }
  ev("worker-absent", { gone, rid: st.worker.rid });
  if (!gone) { console.error("WORKER_STILL_PRESENT"); process.exit(1); }
}

// 2) stop serve; remove gateway artifacts; restore admin sshd :22; shred secrets
const clean = await cpCmd([
  "set -eu",
  "systemctl stop i85x-serve 2>/dev/null || true",
  "systemctl stop runx-gw-dispatch.service 2>/dev/null || true",
  "systemctl stop runx-ssh-gateway.socket 2>/dev/null || true",
  "systemctl stop 'runx-ssh@*' 2>/dev/null || true",
  "systemctl reset-failed i85x-serve 2>/dev/null || true",
  "rm -f /etc/systemd/system/runx-gw-dispatch.service /etc/systemd/system/runx-ssh-gateway.socket /etc/systemd/system/runx-ssh@.service",
  "systemctl daemon-reload",
  "rm -f /usr/local/bin/runx-gw-akc /usr/local/bin/runx-gw-dispatch.py /etc/ssh/runx-sshd-gateway.conf",
  "chown UNKNOWN:UNKNOWN /usr/local/bin 2>/dev/null || true",
  "userdel -r runxop 2>/dev/null || true",
  "rm -rf /run/runx-gw",
  "cp /etc/ssh/sshd_config.i85x.bak /etc/ssh/sshd_config",
  "systemctl start ssh.socket 2>/dev/null || systemctl start ssh 2>/dev/null || true",
  "sleep 1; ss -ltn | grep -q ':22 ' && echo SSHD_RESTORED_22 || echo WARN_22_NOT_BACK",
  "shred -u /root/i85x.env /root/mcpcall.mjs /root/.ssh/i85x-gw /root/.ssh/i85x-gw.pub /root/.ssh/i85x-worker /root/.ssh/i85x-known_hosts /root/.ssh/i85x-sshconfig 2>/dev/null || true",
  "rm -f /tmp/w1.json /tmp/sshinfo.json /tmp/sshinfo-neg.json /tmp/hk-probe.out /tmp/hk-probe.err /tmp/hk-neg.out /tmp/hk-neg.err /tmp/unit85x /etc/ssh/sshd_config.i85x.bak",
  "echo CELL_CLEAN_OK",
].join("\n"), 300);
console.log(clean.out.split("\n").slice(-4).join("\n"));
ev("cell-clean", { ok: clean.out.includes("CELL_CLEAN_OK") });

// 3) OSS cleanup (all i85x-hk objects incl. secrets)
for (const key of [
  "i85x-hk/secrets/serve.env",
  "i85x-hk/runx-src-4b157164.tar.gz",
  "i85x-hk/ecf85x.config.json",
  "i85x-hk/serve-trusted.mjs",
]) {
  const ok = await ossDelete(key);
  ev("oss-delete", { key, ok });
}

// 4) evidence pull (raw files; sanitization happens locally before archiving)
const pull = await cpCmd([
  "set -eu",
  "journalctl -u i85x-serve --no-pager | tail -60 > /export/cell/i85x-hk-evidence/serve-journal-tail.log 2>/dev/null || true",
  "cd /export/cell/i85x-hk-evidence && tar czf /root/i85x-hk-evidence.tar.gz .",
  "sha256sum /root/i85x-hk-evidence.tar.gz",
  "base64 -w0 /root/i85x-hk-evidence.tar.gz",
].join("\n"), 180);
const shaLine = pull.out.split("\n").find(l => l.includes("i85x-hk-evidence.tar.gz") && l.length < 100);
const b64 = pull.out.split("\n").find(l => /^[A-Za-z0-9+/=]{500,}$/.test(l.trim()));
ev("evidence-bundle", { sha: shaLine?.split(/\s+/)[0] ?? null, bytes: b64 ? Math.floor(b64.length * 3 / 4) : null });
if (b64) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync("C:/xDev/kAiCreator/_tmp/i85x-hk/evidence/i85x-hk-evidence.tar.gz.b64", b64.trim());
  console.log("EVIDENCE_PULLED sha=" + (shaLine?.split(/\s+/)[0] ?? "?"));
}
await cpCmd(["shred -u /root/i85x-hk-evidence.tar.gz 2>/dev/null || true", "echo SHREDDED"].join("\n"), 60);

// 5) final census + Cell -> Stopped
const stop = await rpc({ Action: "StopInstance", RegionId: REGION, InstanceId: CELL, ForceStop: false }).catch(async () =>
  await rpc({ Action: "StopInstance", RegionId: REGION, InstanceId: CELL, ForceStop: true }));
ev("cell-stop-issued", { stop: stop?.RequestId ? "ok" : "fallback" });
let finalState = "";
for (let i = 0; i < 30; i++) {
  await new Promise(r => setTimeout(r, 5000));
  const s2 = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
  finalState = (s2.InstanceStatuses?.InstanceStatus ?? []).find(i => i.InstanceId === CELL)?.Status ?? "?";
  if (finalState === "Stopped") break;
}
// whole-account census: no residue beyond the stopped Cell
const inst = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: "50", PageNumber: "1" });
const residue = (inst.Instances?.Instance ?? []).map(x => x.InstanceId).filter(id => id !== CELL);
ev("e4-final-census", { cell: finalState, residue });
if (finalState !== "Stopped" || residue.length) { console.error("E4_CENSUS_BAD"); process.exit(1); }

// 6) budget final + local shared-service health
const t0 = Date.parse(st.cellStartedAt ?? new Date().toISOString());
const cellHours = (Date.now() - t0) / 3600000;
const budget = {
  cell_hours_actual: +cellHours.toFixed(2),
  cell_cny: +(cellHours * 0.30).toFixed(2),
  worker_hours_est: 0.35, worker_cny: 0.01,
  increment_cny: +(cellHours * 0.30 + 0.01).toFixed(2),
  cumulative_worst_cny: +(20.2 + cellHours * 0.30 + 0.01).toFixed(2),
  cap_cny: 21,
};
ev("budget-final", budget);
saveState({ ...loadState(), e4Done: true, budget });
console.log("H5_OK", JSON.stringify(budget));

// r5-final: full-region census, journal health, teardown, evidence pull,
// OSS cleanup, Cell -> Stopped, cost summary. Zero-residue + disclosure.
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { ev, cpCmd, rpc, loadState, REGION, CELL, OSS_PREFIX, VER } from "./lib.mjs";
import { presignedPutUrl, ossGet, ossDelete } from "./oss.mjs";

const st = loadState();

// 1) MCP journal readback (operations + workers)
const jr = await cpCmd([
  "set -eu",
  "cd /opt/runx863",
  "node packages/mcp/i863-mcpclient.mjs image_build_list '{}' > /tmp/ibl.json 2>&1 || echo LIST_ERR",
  "node packages/mcp/i863-mcpclient.mjs worker_list '{}' > /tmp/wl.json 2>&1 || echo WLIST_ERR",
  "grep TOOL_RESULT /tmp/ibl.json | head -c 700; echo",
  "grep TOOL_RESULT /tmp/wl.json | head -c 700",
].join("\n"), 120);
ev("journal-list-readback", { out_tail: jr.out.split("\n").slice(-2).map((l) => l.slice(0, 400)) });

// 2) journal health (authoritative store)
const dbq = await cpCmd([
  "set -eu",
  '/usr/bin/sqlite3 "file:/opt/runx863/i863.sqlite?immutable=1" "select op_id||\'|\'||status||\'|\'||request_key from resource_operations order by created_at;"',
  'echo ---LEASES---',
  '/usr/bin/sqlite3 "file:/opt/runx863/i863.sqlite?immutable=1" "select purpose||\'|\'||state||\'|\'||coalesce(resource_id,\'-\') from leases order by created_at;"',
  'echo ---REGISTRY---',
  '/usr/bin/sqlite3 "file:/opt/runx863/i863.sqlite?immutable=1" "select singleton||\'|\'||active_revision_id from node_image_registry_state;"',
].join("\n"), 60);
console.log("DB:\n" + dbq.out);
ev("journal-health", { out: dbq.out.split("\n").slice(0, 24) });

// 3) full-region provider census
const census = { non_cell_instances: [], qualified_image: null, snapshots_new: [], eips: "probe_failed", sg_ingress: "probe_failed" };
let page = 1;
for (;;) {
  const inst = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: 100, PageNumber: String(page) });
  const all = inst.Instances?.Instance ?? [];
  census.non_cell_instances.push(...all.filter((x) => x.InstanceId !== CELL).map((x) => ({ id: x.InstanceId, status: x.Status, type: x.InstanceType })));
  if ((inst.TotalCount ?? 0) <= page * 100) break;
  page += 1;
}
const img = await rpc({ Action: "DescribeImages", RegionId: REGION, ImageName: "runx863-qualified-r1" });
census.qualified_image = (img.Images?.Image ?? []).map((i) => ({ id: i.ImageId, name: i.ImageName, status: i.Status, size: i.Size, created: i.CreationTime }));
const snaps = await rpc({ Action: "DescribeSnapshots", RegionId: REGION, PageSize: 100 });
census.snapshots_new = (snaps.Snapshots?.Snapshot ?? []).filter((s) => (s.CreationTime ?? "") > "2026-11-12").map((s) => ({ id: s.SnapshotId, size: s.SourceDiskSize, created: s.CreationTime, name: s.SnapshotName }));
try {
  const eip = await rpc({ Action: "DescribeEipAddresses", RegionId: REGION, PageSize: 100 });
  census.eips = (eip.EipAddresses?.EipAddress ?? []).map((e) => ({ id: e.AllocationId, status: e.Status }));
} catch { /* RAM may deny; disclose */ }
try {
  const sg = await rpc({ Action: "DescribeSecurityGroupAttribute", RegionId: REGION, SecurityGroupId: "sg-t4n42dq6dlr45ii74h8z", Direction: "ingress" });
  census.sg_ingress = (sg.Permission?.Permission?.Permissions ?? []).length;
} catch { /* disclose */ }
ev("final-census", census);
console.log("CENSUS:", JSON.stringify(census).slice(0, 700));

// 4) teardown: stop serve + dispatcher, restore admin sshd, shred secrets
const clean = await cpCmd([
  "set -eu",
  "systemctl stop r863-serve 2>/dev/null || true",
  "systemctl stop runx-gw-dispatch.service 2>/dev/null || true",
  "systemctl stop runx-ssh-gateway.socket 2>/dev/null || true",
  "systemctl stop 'runx-ssh@*' 2>/dev/null || true",
  "systemctl reset-failed r863-serve 2>/dev/null || true",
  "rm -f /etc/systemd/system/runx-gw-dispatch.service /etc/systemd/system/runx-ssh-gateway.socket /etc/systemd/system/runx-ssh@.service",
  "systemctl daemon-reload",
  "rm -f /usr/local/bin/runx-gw-akc /usr/local/bin/runx-gw-dispatch.py /etc/ssh/runx-sshd-gateway.conf",
  "userdel -r runxop 2>/dev/null || true",
  "rm -rf /run/runx-gw",
  "cp /etc/ssh/sshd_config.i863.bak /etc/ssh/sshd_config",
  "systemctl start ssh.socket 2>/dev/null || systemctl start ssh 2>/dev/null || true",
  "sleep 1; ss -ltn | grep -q ':22 ' && echo SSHD_RESTORED_22 || echo WARN_22_NOT_BACK",
  "shred -u /root/i863.env /opt/runx863/packages/mcp/i863-mcpclient.mjs /opt/runx863/packages/mcp/i863-poll.mjs /opt/runx863/packages/mcp/i863-poll2.mjs /opt/runx863/packages/mcp/ack-probe.mjs /opt/runx863/packages/mcp/envkey.mjs /opt/runx863/packages/mcp/offerprobe.mjs /opt/runx863/packages/mcp/idcmp-probe.mjs /opt/runx863/packages/mcp/envprobe.mjs /opt/runx863/packages/mcp/gwcheck.mjs /opt/runx863/packages/mcp/gwe2e.mjs /opt/runx863/packages/mcp/observe-probe.mjs /opt/runx863/packages/mcp/i863-trusted.mjs /opt/runx863/packages/mcp/i863-sshconfig 2>/dev/null || true",
  "shred -u /root/.ssh/i863-gw /root/.ssh/i863-gw.pub /root/.ssh/i863-worker /root/.ssh/i863-known_hosts /root/.ssh/i863-sshconfig 2>/dev/null || true",
  "rm -f /tmp/w863-*.json /tmp/hk863*.out /tmp/hk863*.err /tmp/i863-inspect.* /tmp/init-tools*.json /tmp/init-tools*.err /tmp/ibc*.json /tmp/ibc*.err /tmp/ibs-*.json /tmp/i863-poll*.* /tmp/ibl.json /tmp/wl.json /tmp/rel-*.json /tmp/leases863*.json /tmp/leases863*.out /tmp/db863*.json /tmp/db863*.out /tmp/db863*.err /tmp/i863-copy*.sqlite* /tmp/i863-safe.sqlite /tmp/i863-ak.env /tmp/rawimg-probe.* /tmp/rawkeys-probe.* /tmp/imgdetails-probe.* /tmp/ackprobe*.out /tmp/ackprobe*.err /tmp/observeprobe.* /tmp/envprobe.* /tmp/idcmpprobe.* /tmp/gwe2e.* /tmp/gwcheck.* /tmp/envkey.* /tmp/offerprobe.* /tmp/safe863.* /tmp/le863.* /tmp/rows863*.* /tmp/cols863.* /tmp/tbl863.* /tmp/revcheck.* /tmp/imgdetails-probe.mjs /etc/ssh/sshd_config.i863.bak",
  "cd /export/cell/i863-r9-evidence && journalctl -u r863-serve --no-pager | tail -100 > serve-journal-tail.log 2>/dev/null || true",
  "tar czf /tmp/i863-r9-evidence.tar.gz .",
  "echo CELL_CLEAN_OK",
].join("\n"), 300);
console.log("CLEAN:", clean.out.split("\n").slice(-3).join(" | "));
ev("cell-clean", { ok: clean.out.includes("CELL_CLEAN_OK"), ssh_restored: clean.out.includes("SSHD_RESTORED_22") });

// 5) evidence bundle upload (presigned PUT) + local pull
const putUrl = presignedPutUrl(`${OSS_PREFIX}/evidence-bundle.tar.gz`, "application/octet-stream", 900);
const up = await cpCmd([
  "set -eu",
  `curl -fsS -X PUT -H 'content-type: application/octet-stream' --data-binary @/tmp/i863-r9-evidence.tar.gz '${putUrl}' && echo UPLOAD_OK`,
  "sha256sum /tmp/i863-r9-evidence.tar.gz",
  "shred -u /tmp/i863-r9-evidence.tar.gz",
].join("\n"), 300);
const shaLine = up.out.split("\n").find((l) => /^[0-9a-f]{64}/.test(l)) ?? "";
ev("evidence-upload", { exit: up.exit, sha256: shaLine.split(" ")[0] ?? "" });
const bundle = await ossGet(`${OSS_PREFIX}/evidence-bundle.tar.gz`);
mkdirSync("C:/xDev/kAiCreator/runx/_tmp/r9-final/e3/evidence/pulled", { recursive: true });
writeFileSync("C:/xDev/kAiCreator/runx/_tmp/r9-final/e3/evidence/i863-r9-evidence.tar.gz", bundle);
ev("evidence-pulled", { bytes: bundle.length });

// 6) OSS staging cleanup (keep ONLY the evidence bundle for the reviewer)
for (const key of [
  `${OSS_PREFIX}/secrets/serve.env`,
  `${OSS_PREFIX}/secrets/serve2.env`,
  `${OSS_PREFIX}/runx-src-bc315d2e.tar.gz`,
  `${OSS_PREFIX}/runx-src-c6644555.tar.gz`,
  `${OSS_PREFIX}/runx-src-73cbcdc7.tar.gz`,
  `${OSS_PREFIX}/runx-src-a88b989e.tar.gz`,
  `${OSS_PREFIX}/runx-src-95bf409c.tar.gz`,
  `${OSS_PREFIX}/ecf863.config.json`,
  `${OSS_PREFIX}/serve-trusted.mjs`,
  `${OSS_PREFIX}/ack-probe.mjs`,
  `${OSS_PREFIX}/envkey.mjs`,
]) {
  const ok = await ossDelete(key).catch(() => "err");
  ev("oss-delete", { key, ok });
}

// 7) Cell -> Stopped (restore prior state)
await rpc({ Action: "StopInstance", RegionId: REGION, InstanceId: CELL, ForceStop: "false" });
let cellStatus = "";
for (let i = 0; i < 40; i++) {
  await new Promise((r) => setTimeout(r, 6000));
  const stq = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
  cellStatus = (stq.InstanceStatuses?.InstanceStatus ?? []).find((x) => x.InstanceId === CELL)?.Status ?? "?";
  if (cellStatus === "Stopped") break;
}
ev("cell-stopped", { status: cellStatus });
console.log("CELL:", cellStatus);

// 8) cost summary (derived; BSS NotAuthorized disclosed)
const cellHours = (Date.now() - Date.parse(st.cellStartedAt ?? "2026-11-12T15:34:00Z")) / 3600000;
const cost = {
  cell_payg: Math.ceil(cellHours * 10) / 10 * 0.30,
  builders_spots: "~4 VM-lives x 4-10 min spot ≈ 0.05",
  candidates_spots: "2 x ~5 min ≈ 0.01",
  workers_spots: "~8 short spot VM-lives ≈ 0.06",
  image_storage_retained: "5 GiB ≈ 0.02/day (retained for reviewer adjudication)",
  bss_billing_api: "NotAuthorized (re-probed) — all figures derived from instance-hours & published unit prices",
};
cost.total_derived_cny = Math.round((cost.cell_payg + 0.12) * 100) / 100;
ev("cost-summary", cost);
console.log("COST:", JSON.stringify(cost));

// 9) write local receipt
const receipt = {
  exact_version_sha: VER,
  cell_started_at: st.cellStartedAt,
  cell_ended_status: cellStatus,
  qualified_revision: st.revisionId,
  qualified_image: st.imageId,
  census, cost,
  evidence_bundle_sha256: shaLine.split(" ")[0] ?? "",
};
writeFileSync("C:/xDev/kAiCreator/runx/_tmp/r9-final/e3/evidence/r5-receipt.json", JSON.stringify(receipt, null, 1));
console.log("R5_OK");

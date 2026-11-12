// r3c-watch2: poll image_build_status via fresh MCP client calls; wait for
// SUCCEEDED/FAILED (OUTCOME_UNKNOWN = recovery polling in progress). Also
// census the builder release-confirm + candidate boot externally.
import { ev, cpCmd, rpc, loadState, saveState, REGION, CELL } from "./lib.mjs";

const st = loadState();
const statusArgs = JSON.stringify({ request_key: st.requestKey });

const sleepLocal = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = Date.now() + 40 * 60 * 1000;
let lastStatus = "";
let finalOp = null;
const seen = new Map();
while (Date.now() < deadline) {
  try {
    const inst = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: 100, PageNumber: 1 });
    const others = (inst.Instances?.Instance ?? []).filter((x) => x.InstanceId !== CELL);
    const current = new Set(others.map((x) => x.InstanceId));
    for (const x of others) {
      if (seen.get(x.InstanceId) !== x.Status) {
        ev("provider-census", { id: x.InstanceId, status: x.Status, type: x.InstanceType, zone: x.ZoneId });
        seen.set(x.InstanceId, x.Status);
      }
    }
    for (const [id, s] of seen.entries()) {
      if (!current.has(id) && s !== "ABSENT") { ev("provider-census", { id, status: "ABSENT" }); seen.set(id, "ABSENT"); }
    }
  } catch (e) { ev("census-error", { msg: String(e.message).slice(0, 140) }); }

  const r = await cpCmd([
    "set -eu",
    "cd /opt/runx863",
    `node /opt/runx863/packages/mcp/i863-mcpclient.mjs image_build_status '${statusArgs}' > /tmp/ibs-live.json 2>&1`,
    "grep TOOL_RESULT /tmp/ibs-live.json | head -c 1400",
  ].join("\n"), 90);
  const line = r.out.split("\n").find((l) => l.startsWith("TOOL_RESULT "));
  if (line) {
    const op = JSON.parse(JSON.parse(line.slice(12)).content[0].text).operation;
    if (op.status !== lastStatus) {
      ev("recovery-status", { status: op.status, updated: op.updated_at, error: (op.error ?? "").slice(0, 160) });
      lastStatus = op.status;
      if (op.status === "SUCCEEDED" || op.status === "FAILED") { finalOp = op; break; }
    }
  }
  await sleepLocal(20000);
}
if (!finalOp) { console.error("RECOVERY_WATCH_TIMEOUT_40MIN"); process.exit(2); }
ev("image-build-final-recovered", finalOp);
console.log("FINAL_STATUS", finalOp.status);
if (finalOp.status !== "SUCCEEDED") { console.error("NOT_SUCCEEDED_AFTER_RECOVERY — STOP"); process.exit(3); }

// provider image verification
const imageId = finalOp.output?.image_id;
if (imageId) {
  const img = await rpc({ Action: "DescribeImages", RegionId: REGION, ImageId: imageId });
  const i0 = img.Images?.Image?.[0];
  ev("provider-image-readback", i0 ? { id: i0.ImageId, name: i0.ImageName, status: i0.Status, size_gib: i0.Size, arch: i0.Architecture } : { missing: true });
}
const rev = await cpCmd([
  "set -eu",
  "cd /opt/runx863",
  `node /opt/runx863/packages/mcp/i863-mcpclient.mjs image_build_status '${statusArgs}' > /tmp/ibs-final2.json 2>&1`,
  "cp /tmp/ibs-final2.json /export/cell/i863-r9-evidence/image-build-status-final.mcp.json",
  "echo READBACK_SAVED",
].join("\n"), 90);
ev("final-readback-saved", { exit: rev.exit });
saveState({ ...st, imageId, revisionId: finalOp.output?.revision_id ?? null });
console.log("R3C2_OK");

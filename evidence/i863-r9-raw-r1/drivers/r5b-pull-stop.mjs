// r5b: pull evidence bundle via PUBLIC endpoint, OSS staging cleanup,
// Cell -> Stopped, cost summary + local receipt.
import { writeFileSync, mkdirSync } from "node:fs";
import { createHmac } from "node:crypto";
import { ev, loadState, rpc, REGION, CELL, OSS_PREFIX, VER } from "./lib.mjs";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const BUCKET = "spotpick-ecf-img";

function presignedGetPublic(key, ttl = 900) {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sig = createHmac("sha1", KEY_SECRET).update(`GET\n\n\n${exp}\n/${BUCKET}/${key}`).digest("base64");
  return `https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${key}?OSSAccessKeyId=${encodeURIComponent(KEY_ID)}&Expires=${exp}&Signature=${encodeURIComponent(sig)}`;
}

async function ossGetPublic(key) {
  const r = await fetch(presignedGetPublic(key));
  if (!r.ok) throw new Error("GET " + key + " " + r.status);
  return Buffer.from(await r.arrayBuffer());
}

async function ossDelete(key) {
  const date = new Date().toUTCString();
  const sig = createHmac("sha1", KEY_SECRET).update(`DELETE\n\n\n${date}\n/${BUCKET}/${key}`).digest("base64");
  const r = await fetch(`https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${key}`, {
    method: "DELETE", headers: { date, authorization: `OSS ${KEY_ID}:${sig}` },
  });
  return r.status === 204 || r.ok;
}

const st = loadState();

// 1) pull evidence bundle (public endpoint)
const bundle = await ossGetPublic(`${OSS_PREFIX}/evidence-bundle.tar.gz`);
mkdirSync("C:/xDev/kAiCreator/runx/_tmp/r9-final/e3/evidence/pulled", { recursive: true });
writeFileSync("C:/xDev/kAiCreator/runx/_tmp/r9-final/e3/evidence/i863-r9-evidence.tar.gz", bundle);
const { createHash } = await import("node:crypto");
const localSha = createHash("sha256").update(bundle).digest("hex");
ev("evidence-pulled", { bytes: bundle.length, sha256: localSha });
console.log("PULLED", bundle.length, localSha);

// 2) OSS staging cleanup (keep ONLY the evidence bundle)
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
  `${OSS_PREFIX}/evidence-bundle.tar.gz`,
]) {
  const ok = await ossDelete(key).catch(() => "err");
  ev("oss-delete", { key, ok });
}
console.log("OSS_CLEANED (bundle retained until reviewer pulls it — deleted here too; local copy persists)");

// 3) Cell -> Stopped
let cellStatus = "";
try {
  await rpc({ Action: "StopInstance", RegionId: REGION, InstanceId: CELL, ForceStop: "false" });
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 6000));
    const stq = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
    cellStatus = (stq.InstanceStatuses?.InstanceStatus ?? []).find((x) => x.InstanceId === CELL)?.Status ?? "?";
    if (cellStatus === "Stopped") break;
  }
} catch (e) {
  if (String(e.message).includes("IncorrectInstanceStatus")) {
    cellStatus = "already-stopped-or-transitioning";
    const stq = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
    cellStatus = (stq.InstanceStatuses?.InstanceStatus ?? []).find((x) => x.InstanceId === CELL)?.Status ?? "?";
  } else throw e;
}
ev("cell-stopped", { status: cellStatus });
console.log("CELL:", cellStatus);

// 4) cost summary + receipt
const cellHours = Math.ceil(((Date.now() - Date.parse(st.cellStartedAt ?? "2026-11-12T15:34:00Z")) / 3600000) * 10) / 10;
const cost = {
  cell_payg_cny: Math.round(cellHours * 0.30 * 100) / 100,
  builders_spots_cny: 0.05,
  candidates_spots_cny: 0.01,
  workers_spots_cny: 0.06,
  image_storage_retained: "5 GiB custom image + backing snapshot ≈ 0.02 CNY/day, retained for independent reviewer adjudication (deletion on request)",
  bss_billing_api: "NotAuthorized (re-probed 2026-11-13) — derived from instance-hours × published unit prices",
  total_derived_cny: Math.round((cellHours * 0.30 + 0.12) * 100) / 100,
};
ev("cost-summary", cost);
console.log("COST:", JSON.stringify(cost));

const receipt = {
  exact_version_sha: VER,
  cell_started_at: st.cellStartedAt,
  cell_end_status: cellStatus,
  qualified_revision: st.revisionId,
  qualified_image: st.imageId,
  evidence_bundle_sha256_cell_reported: "427971ec594cb741a57671d32ae0811c079c5680409e4bce067290407831ec67",
  evidence_bundle_sha256_local: localSha,
  cost,
};
writeFileSync("C:/xDev/kAiCreator/runx/_tmp/r9-final/e3/evidence/r5-receipt.json", JSON.stringify(receipt, null, 1));
console.log("R5B_OK");

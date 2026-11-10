// Q12b: correct OSS presigned PUT (content-type in the string-to-sign),
// fetch the bundle locally, then full teardown + census.
import { createHmac, createHash } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import { ev, cpCmd, rpc, REGION, CELL, loadState, saveState } from "./lib.mjs";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const BUCKET = "spotpick-ecf-img";
const BUNDLE_KEY = "i853-e3/evidence/i853-evidence.tar.gz";
const CT = "application/octet-stream";
const st = loadState();

function presign(method, key, ttl, ctype = "") {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sig = createHmac("sha1", KEY_SECRET).update(`${method}\n\n${ctype}\n${exp}\n/${BUCKET}/${key}`).digest("base64");
  return { exp, sig };
}

// 1) upload from the Cell (internal endpoint) with matching content-type
{
  const { exp, sig } = presign("PUT", BUNDLE_KEY, 1800, CT);
  const putUrl = `http://${BUCKET}.oss-ap-southeast-1-internal.aliyuncs.com/${BUNDLE_KEY}?OSSAccessKeyId=${encodeURIComponent(KEY_ID)}&Expires=${exp}&Signature=${encodeURIComponent(sig)}`;
  const up = await cpCmd(`ls -la /root/i853-evidence.tar.gz; curl -sS -X PUT -H 'content-type: ${CT}' --data-binary @/root/i853-evidence.tar.gz -w 'PUT_HTTP=%{http_code}\\n' '${putUrl}'`, 240);
  console.log(up.out.split("\n").slice(-2).join("\n"));
  if (!/PUT_HTTP=200/.test(up.out)) { console.error("UPLOAD_FAILED"); process.exit(1); }
}

// 2) local fetch + verify
mkdirSync("C:/xDev/kAiCreator/_tmp/i853-e3/evidence-bundle", { recursive: true });
{
  const { exp, sig } = presign("GET", BUNDLE_KEY, 1800);
  const getUrl = `https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${BUNDLE_KEY}?OSSAccessKeyId=${encodeURIComponent(KEY_ID)}&Expires=${exp}&Signature=${encodeURIComponent(sig)}`;
  const res = await fetch(getUrl);
  if (!res.ok) throw new Error("bundle GET " + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/evidence-bundle/i853-evidence.tar.gz", buf);
  const sha = createHash("sha256").update(buf).digest("hex");
  console.log("BUNDLE_SAVED", buf.length, sha.slice(0, 16));
  ev("bundle-fetched", { bytes: buf.length, sha256: sha });
}

// 3) teardown: stop capture+serve, shred cell-side secrets
const clean = await cpCmd([
  "set -eu",
  "pkill -f '[t]cpdump -i any' 2>/dev/null || true",
  "systemctl stop i853-serve 2>/dev/null || true",
  "shred -u /root/i853-ssh /root/i853.env /root/mcpcall.mjs /root/i853-hostkey-a.pub /root/i853-kh-a /root/i853-kh-b 2>/dev/null || true",
  "rm -f /root/i853-cp18791.pcap /root/i853-evidence.tar.gz /root/i853-evidence.b64 /tmp/*.json /tmp/*.tmp /tmp/*.b64 /tmp/sq.tmp 2>/dev/null || true",
  "grep -rl 'DEEPSEEK\\|ALIBABA_CLOUD_ACCESS' /root/ 2>/dev/null | head -3 || echo ROOT_NO_SECRET_FILES",
  "echo CELL_CLEANED",
].join("\n"), 180);
console.log(clean.out.split("\n").slice(-2).join("\n"));
ev("cell-cleaned", {});

// 4) OSS cleanup incl. secrets + bundle
async function ossDel(key) {
  const date = new Date().toUTCString();
  const sig = createHmac("sha1", KEY_SECRET).update(`DELETE\n\n\n${date}\n/${BUCKET}/${key}`).digest("base64");
  const r = await fetch(`https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${key}`, { method: "DELETE", headers: { date, authorization: `OSS ${KEY_ID}:${sig}` } });
  return r.status;
}
for (const k of ["i853-e3/runx-src-fb3f51c0.tar.gz", "i853-e3/secrets/serve.env", "i853-e3/secrets/ds.env", "i853-e3/secrets/ghtoken.env", "i853-e3/config/ecf853.config.json", BUNDLE_KEY]) {
  console.log("OSS_DEL", k, await ossDel(k));
}
ev("oss-cleaned", {});

// 5) stop the Cell, final census
await rpc({ Action: "StopInstance", RegionId: REGION, InstanceId: CELL, ForceStop: false }).catch(() => rpc({ Action: "StopInstance", RegionId: REGION, InstanceId: CELL, ForceStop: true }));
for (let i = 0; i < 30; i++) {
  await new Promise(r => setTimeout(r, 5000));
  const d = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
  if ((d.InstanceStatuses?.InstanceStatus ?? []).find(x => x.InstanceId === CELL)?.Status === "Stopped") break;
}
const d = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: "50", PageNumber: "1" });
const insts = (d.Instances?.Instance ?? []).map(i => `${i.InstanceId}:${i.Status}`);
ev("final-census", { instances: insts });
console.log("FINAL_INSTANCES", insts.join(","));
saveState({ ...st, endedAt: new Date().toISOString() });
console.log("E4_DONE");

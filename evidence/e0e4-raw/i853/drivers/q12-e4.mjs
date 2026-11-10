// Q12: E4 — release B, zero-residue census, shred secrets, stop serve+tcpdump,
// collect sanitized evidence to local, stop Cell, post-census, docker health.
import { createHmac, createHash } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";
import { ev, cpCmd, rpc, REGION, CELL, loadState, saveState } from "./lib.mjs";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const BUCKET = "spotpick-ecf-img";
const st = loadState();
if (!st.workerB?.lease) throw new Error("workerB missing");

// release B
const rel = await cpCmd(`node /root/mcpcall.mjs tools/call '{"name":"worker_release","arguments":{"lease_id":"${st.workerB.lease}"}}' | head -c 160; echo`, 300);
console.log(rel.out.split("\n").slice(-2).join(" "));
ev("worker-b-release", {});

// absence poll
let gone = false;
for (let i = 0; i < 24; i++) {
  await new Promise(r => setTimeout(r, 10000));
  const d = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: "50", PageNumber: "1" });
  const all = d.Instances?.Instance ?? [];
  if (!all.find(x => x.InstanceId === st.workerB.rid)) { gone = true; break; }
}
ev("worker-b-absent", { gone });
if (!gone) { console.error("WORKER_B_STILL_PRESENT"); process.exit(1); }

// evidence collection (small sanitized text only), then teardown
const collect = await cpCmd([
  "set -eu",
  "cd /export/cell/i853-evidence",
  "cp /var/log/squid/access.log /tmp/sq.tmp && grep -aE 'github.com|api.deepseek.com' /tmp/sq.tmp | tail -40 > squid-relevant.log || true",
  "journalctl -u i853-serve --since '-4 hours' --no-pager | tail -80 > serve-journal-tail.log || true",
  "sed -E 's/[A-Za-z0-9_-]{32,}/<REDACTED>/g' serve-journal-tail.log > serve-journal-tail.sanitized.log",
  "ls -la readiness-wA.log readiness-wB.log taskA-result.json taskB-result.json hostkey-heartbeat-a.sanitized.txt hostkey-heartbeat-b.sanitized.txt known_hosts-a known_hosts-b snapA.sha256 squid-relevant.log > evidence-manifest.txt 2>&1 || true",
  "cat readiness-wA.log | tail -3 >> evidence-manifest.txt",
  "tar czf /root/i853-evidence.tar.gz -C /export/cell/i853-evidence .",
  "sha256sum /root/i853-evidence.tar.gz | cut -c1-64",
  "base64 -w0 /root/i853-evidence.tar.gz > /root/i853-evidence.b64",
  "wc -c /root/i853-evidence.b64",
].join("\n"), 240);
console.log(collect.out.split("\n").slice(-4).join("\n"));
const evSha = (collect.out.match(/^[0-9a-f]{64}/m) ?? [""])[0];
ev("evidence-bundle", { sha256: evSha });

// fetch the bundle via OSS: presigned PUT URL (internal host) for the Cell,
// presigned GET URL (public host) for local; no secrets involved.
const BUNDLE_KEY = "i853-e3/evidence/i853-evidence.tar.gz";
function ossSign(method, key, ttl) {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sig = createHmac("sha1", KEY_SECRET).update(`${method}\n\n\n${exp}\n/${BUCKET}/${key}`).digest("base64");
  return { exp, sig };
}
{
  const { exp, sig } = ossSign("PUT", BUNDLE_KEY, 1800);
  const putUrl = `http://${BUCKET}.oss-ap-southeast-1-internal.aliyuncs.com/${BUNDLE_KEY}?OSSAccessKeyId=${encodeURIComponent(KEY_ID)}&Expires=${exp}&Signature=${encodeURIComponent(sig)}`;
  const up = await cpCmd(`curl -fsS -X PUT -H 'content-type: application/octet-stream' --data-binary @/root/i853-evidence.tar.gz '${putUrl}' && echo BUNDLE_UPLOADED`, 240);
  console.log(up.out.split("\n").slice(-1).join(""));
}
mkdirSync("C:/xDev/kAiCreator/_tmp/i853-e3/evidence-bundle", { recursive: true });
{
  const { exp, sig } = ossSign("GET", BUNDLE_KEY, 1800);
  const getUrl = `https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${BUNDLE_KEY}?OSSAccessKeyId=${encodeURIComponent(KEY_ID)}&Expires=${exp}&Signature=${encodeURIComponent(sig)}`;
  const res = await fetch(getUrl);
  if (!res.ok) throw new Error("bundle GET " + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  writeFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/evidence-bundle/i853-evidence.tar.gz", buf);
  const localSha = createHash("sha256").update(buf).digest("hex");
  console.log("BUNDLE_SAVED_BYTES", buf.length, "sha256", localSha.slice(0, 16), "match:", localSha === evSha);
}

// shred + teardown
const clean = await cpCmd([
  "set -eu",
  "pkill -f '[t]cpdump -i any' 2>/dev/null || true",
  "systemctl stop i853-serve 2>/dev/null || true",
  "shred -u /root/i853-ssh /root/i853.env /root/mcpcall.mjs /root/i853-hostkey-a.pub /root/i853-hostkey-b.pub /root/i853-kh-a /root/i853-kh-b 2>/dev/null || true",
  "rm -f /root/i853-cp18791.pcap /root/i853-evidence.tar.gz /root/i853-evidence.b64 /tmp/*.json /tmp/*.tmp 2>/dev/null || true",
  "echo CELL_CLEANED",
].join("\n"), 180);
console.log(clean.out.split("\n").slice(-2).join("\n"));
ev("cell-cleaned", {});

// OSS secret/object cleanup (all i853-e3/* incl. secrets)
async function ossDel(key) {
  const date = new Date().toUTCString();
  const sig = createHmac("sha1", KEY_SECRET).update(`DELETE\n\n\n${date}\n/${BUCKET}/${key}`).digest("base64");
  const r = await fetch(`https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${key}`, {
    method: "DELETE", headers: { date, authorization: `OSS ${KEY_ID}:${sig}` },
  });
  return r.status;
}
for (const k of ["i853-e3/runx-src-fb3f51c0.tar.gz", "i853-e3/secrets/serve.env", "i853-e3/secrets/ds.env", "i853-e3/secrets/ghtoken.env", BUNDLE_KEY]) {
  const code = await ossDel(k);
  console.log("OSS_DEL", k, code);
}
ev("oss-cleaned", {});

// stop Cell (restore pre-session state)
await rpc({ Action: "StopInstance", RegionId: REGION, InstanceId: CELL, ForceStop: false }).catch(() => rpc({ Action: "StopInstance", RegionId: REGION, InstanceId: CELL, ForceStop: true }));
for (let i = 0; i < 24; i++) {
  await new Promise(r => setTimeout(r, 5000));
  const d = await rpc({ Action: "DescribeInstanceStatus", RegionId: REGION });
  const s = (d.InstanceStatuses?.InstanceStatus ?? []).find(x => x.InstanceId === CELL)?.Status;
  if (s === "Stopped") break;
}
// final census
const d = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: "50", PageNumber: "1" });
const insts = (d.Instances?.Instance ?? []).map(i => `${i.InstanceId}:${i.Status}`);
ev("final-census", { instances: insts });
console.log("FINAL_INSTANCES", insts.join(","));
const endedAt = new Date().toISOString();
saveState({ ...st, endedAt });
console.log("E4_DONE");

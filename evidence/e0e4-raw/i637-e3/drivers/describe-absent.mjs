// Provider absence probe: ABSENT when DescribeInstances no longer lists the id.
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

const iid = process.argv[2];
const env = Object.fromEntries(readFileSync("/root/i637.env", "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)].map((x) => x.trim())));
const enc = (v) => encodeURIComponent(String(v)).replace(/\+/g, "%20").replace(/\*/g, "%2A").replace(/%7E/, "~").replace(/!/g, "%21").replace(/'/g, "%27").replace(/\(/g, "%28").replace(/\)/g, "%29");
async function rpc(p) {
  const q = { Format: "JSON", Version: "2014-05-26", AccessKeyId: env.ALIBABA_CLOUD_ACCESS_KEY_ID, SignatureMethod: "HMAC-SHA1", SignatureVersion: "1.0", SignatureNonce: randomUUID(), Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), ...p };
  const sorted = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join("&");
  const sig = createHmac("sha1", `${env.ALIBABA_CLOUD_ACCESS_KEY_SECRET}&`).update(`POST&%2F&${enc(sorted)}`).digest("base64");
  const r = await fetch("https://ecs.ap-southeast-1.aliyuncs.com/", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `${sorted}&${enc("Signature")}=${enc(sig)}` });
  return r.json();
}
const d = await rpc({ Action: "DescribeInstances", RegionId: "ap-southeast-1", InstanceIds: JSON.stringify([iid]) });
const found = (d.Instances?.Instance ?? []).length > 0;
console.log(found ? `PRESENT:${d.Instances.Instance[0].Status}` : "ABSENT");

// i637 minimal E3 driver — shared Aliyun RPC helpers (V01-V03 lane reuse).
// Keys come ONLY from the execution environment; never hardcoded.
import { createHmac, randomUUID } from "node:crypto";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
if (!KEY_ID || !KEY_SECRET) throw new Error("ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET not set in environment");

export const REGION = "ap-southeast-1";
export const ZONE = "ap-southeast-1d";
export const CP_INSTANCE = "i-t4nd1htrqu17ji83hydq";
export const IMAGE = "m-t4n26orx0hvo3c2rgj8x";
export const SG = "sg-t4n42dq6dlr45ii74h8z";
export const VSWITCH = "vsw-t4n7kip088o1cf1t9p5kl";
export const CAMPAIGN_TAG = { "Tag.1.Key": "campaign", "Tag.1.Value": "i637-e3-v063" };

const enc = (v) =>
  encodeURIComponent(String(v)).replace(/\+/g, "%20").replace(/\*/g, "%2A").replace(/%7E/, "~")
    .replace(/!/g, "%21").replace(/'/g, "%27").replace(/\(/g, "%28").replace(/\)/g, "%29");

async function rpcOnce(params, endpoint) {
  const q = {
    Format: "JSON", Version: "2014-05-26", AccessKeyId: KEY_ID,
    SignatureMethod: "HMAC-SHA1", SignatureVersion: "1.0", SignatureNonce: randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), ...params,
  };
  const sorted = Object.keys(q).sort().map((k) => `${enc(k)}=${enc(q[k])}`).join("&");
  const sig = createHmac("sha1", `${KEY_SECRET}&`).update(`POST&%2F&${enc(sorted)}`).digest("base64");
  const resp = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `${sorted}&${enc("Signature")}=${enc(sig)}`,
    signal: AbortSignal.timeout(30_000),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || json.Code) throw new Error(`${params.Action}: ${resp.status} ${json.Code ?? ""} ${json.Message ?? ""}`);
  return json;
}

export async function rpc(params, endpoint = `https://ecs.${REGION}.aliyuncs.com/`) {
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      return await rpcOnce(params, endpoint);
    } catch (e) {
      lastErr = e;
      if (!/timeout|fetch failed|ECONNRESET|ETIMEDOUT|ConnectTimeout/i.test(String(e.cause ?? e.message ?? e))) throw e;
      await new Promise((r) => setTimeout(r, 4000 * attempt));
    }
  }
  throw lastErr;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run a shell script on the Cell CP instance via Cloud Assistant (private network path). */
export async function cpCmd(script, timeoutSeconds = 300) {
  const inv = await rpc({
    Action: "RunCommand", RegionId: REGION, Type: "RunShellScript",
    "InstanceId.1": CP_INSTANCE, CommandContent: script, Timeout: String(timeoutSeconds), Name: "i637-e3",
  });
  const deadline = Date.now() + (timeoutSeconds + 60) * 1000;
  while (Date.now() < deadline) {
    await sleep(8_000);
    const res = await rpc({ Action: "DescribeInvocationResults", RegionId: REGION, InvokeId: inv.InvokeId });
    const r0 = res.Invocation?.InvocationResults?.InvocationResult?.[0];
    const st = String(r0?.InvocationStatus ?? r0?.InvokeStatus ?? "");
    if (r0 && ["Finished", "Success", "Failed", "Cancelled", "Timeout"].includes(st)) {
      return { exit: r0.ExitCode, out: Buffer.from((r0.Output ?? "").replace(/\s/g, ""), "base64").toString("utf8") };
    }
  }
  return { exit: -1, out: "INVOCATION_TIMEOUT" };
}

/** Append one event to the E3 journal (events.ndjson) and echo it. */
import { appendFileSync } from "node:fs";
export function ev(step, data) {
  const line = JSON.stringify({ at: new Date().toISOString(), step, data }) + "\n";
  appendFileSync("events.ndjson", line);
  console.log(`# ${step}:`, JSON.stringify(data).slice(0, 400));
}

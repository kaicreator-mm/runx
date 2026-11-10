// Stage the DeepSeek provider config on worker A through the OSS-presigned
// secret channel (never in command lines/NFS/GitHub); then create agent task A
// (REAL zcode headless run) via the in-process MCP facade.
import { createHmac } from "node:crypto";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const BUCKET = "spotpick-ecf-img";
const KEY = "i847-e3/secrets/ds.env";
if (!process.env.DEEPSEEK_API_KEY) throw new Error("DEEPSEEK_API_KEY not set");

// 1) upload the env (PUT, signed)
const body = Buffer.from(`DEEPSEEK_API_KEY=${process.env.DEEPSEEK_API_KEY}\n`);
const date = new Date().toUTCString();
const putSig = createHmac("sha1", KEY_SECRET).update(`PUT\n\napplication/octet-stream\n${date}\n/${BUCKET}/${KEY}`).digest("base64");
const put = await fetch(`https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${KEY}`, {
  method: "PUT",
  headers: { date, "content-type": "application/octet-stream", "content-length": String(body.length), authorization: `OSS ${KEY_ID}:${putSig}` },
  body,
});
if (!put.ok) throw new Error("PUT ds.env " + put.status);
const exp = Math.floor(Date.now() / 1000) + 1800;
const getSig = createHmac("sha1", KEY_SECRET).update(`GET\n\n\n${exp}\n/${BUCKET}/${KEY}`).digest("base64");
const url = `http://${BUCKET}.oss-ap-southeast-1-internal.aliyuncs.com/${KEY}?OSSAccessKeyId=${encodeURIComponent(KEY_ID)}&Expires=${exp}&Signature=${encodeURIComponent(getSig)}`;
writeFileSync("ds-url.json", JSON.stringify({ url }));
console.log("staged ds.env (url written, not printed)");

// 2) worker-side: fetch env, build provider config (0600), probe DeepSeek reachability
const { cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");
const script = [
  "set -eu",
  `curl -fsS -o /root/ds.env '${url}'`,
  "chmod 600 /root/ds.env",
  "ssh -i /root/i847-ssh -o StrictHostKeyChecking=no root@172.30.0.193 '",
  "  set -eu",
  "  mkdir -p /root/.zcode/v2",
  "  D=$(cat)", // env via stdin
  "  umask 077",
  "  node -e 'const fs=require(\"fs\");const k=fs.readFileSync(0,\"utf8\").match(/DEEPSEEK_API_KEY=(\\S+)/)[1];fs.writeFileSync(\"/root/.zcode/v2/provider_config.json\",JSON.stringify({schemaVersion:1,config:{providerOrder:[\"deepseek-e3\"],providerConfigRules:{providerRules:[{providerId:\"deepseek-e3\",providerName:\"deepseek\",config:{group:\"standard-personal\",access:{type:\"api-key\",apiKey:k},api:{type:\"anthropic-messages\",baseUrl:\"https://api.deepseek.com/anthropic\"},personalModelIds:[\"deepseek-flash\"],modelOrder:[\"deepseek-flash\"]}}]},modelConfigRules:{providerModelRules:[],manualProviderModelRules:[]},defaultModelSelection:{providerId:\"deepseek-e3\",modelId:\"deepseek-flash\"}}},null,2))'",
  "  chmod 600 /root/.zcode/v2/provider_config.json",
  "  echo WORKER_PROVIDER_STAGED",
  "' < /root/ds.env",
  "shred -u /root/ds.env 2>/dev/null || rm -f /root/ds.env",
].join("\n");
const r = await cpCmd(script, 120);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-3).join("\n"));

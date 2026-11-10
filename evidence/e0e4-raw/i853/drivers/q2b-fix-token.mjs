// Q2b: mint proper base64url MCP token + agent secret, re-stage config+env
// via OSS (values never in command payloads), restart serve.
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const BUCKET = "spotpick-ecf-img";

const b64u = (n) => randomBytes(n).toString("base64url");
const mcpToken = b64u(48);
const agentSecret = b64u(48);

const cfg = JSON.parse(readFileSync("C:/xDev/kAiCreator/_tmp/i847-lbuilder-zcode/ecf847.config.json", "utf8"));
cfg.deployment = "i853-e3-v063";
cfg.effectiveTenant = "i853-e3-tenant";
cfg.dbPath = "/opt/runx853/runx.sqlite";
cfg.storage = { ...cfg.storage, root: "/opt/runx853/storage" };
cfg.adminToken = mcpToken;
cfg.agentSecret = agentSecret;
writeFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/ecf853.config.local.json", JSON.stringify(cfg, null, 1));

const envBody = Buffer.from([
  `ALIBABA_CLOUD_ACCESS_KEY_ID=${KEY_ID}`,
  `ALIBABA_CLOUD_ACCESS_KEY_SECRET=${KEY_SECRET}`,
  `ECF_MCP_TOKEN=${mcpToken}`,
  `ECF_AGENT_SECRET=${agentSecret}`,
  "",
].join("\n"));

async function ossPut(key, body, ctype) {
  const date = new Date().toUTCString();
  const sig = createHmac("sha1", KEY_SECRET).update(`PUT\n\n${ctype}\n${date}\n/${BUCKET}/${key}`).digest("base64");
  const r = await fetch(`https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${key}`, {
    method: "PUT", headers: { date, "content-type": ctype, "content-length": String(body.length), authorization: `OSS ${KEY_ID}:${sig}` }, body,
  });
  if (!r.ok) throw new Error("PUT " + key + " " + r.status);
}
function presignedGet(key, ttl = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sig = createHmac("sha1", KEY_SECRET).update(`GET\n\n\n${exp}\n/${BUCKET}/${key}`).digest("base64");
  return `http://${BUCKET}.oss-ap-southeast-1-internal.aliyuncs.com/${key}?OSSAccessKeyId=${encodeURIComponent(KEY_ID)}&Expires=${exp}&Signature=${encodeURIComponent(sig)}`;
}
await ossPut("i853-e3/secrets/serve.env", envBody, "application/octet-stream");
await ossPut("i853-e3/config/ecf853.config.json", Buffer.from(JSON.stringify(cfg, null, 1)), "application/json");

const r = await cpCmd([
  "set -eu",
  `curl -fsS -o /root/i853.env '${presignedGet("i853-e3/secrets/serve.env")}' && chmod 600 /root/i853.env`,
  `curl -fsS -o /opt/runx853/ecf853.config.json '${presignedGet("i853-e3/config/ecf853.config.json")}'`,
  "systemctl stop i853-serve 2>/dev/null || true; systemctl reset-failed i853-serve 2>/dev/null || true",
  "systemd-run --unit=i853-serve --property=EnvironmentFile=/root/i853.env -p WorkingDirectory=/opt/runx853 /usr/local/bin/node --experimental-transform-types packages/cli/src/main.ts serve --config /opt/runx853/ecf853.config.json --mcp-port 8899",
  "sleep 6",
  "systemctl is-active i853-serve",
  "curl -s http://127.0.0.1:18791/v1/health; echo",
  "journalctl -u i853-serve -n 6 --no-pager | tail -6",
].join("\n"), 240);
console.log(r.out.split("\n").slice(-10).join("\n"));
ev("q2b-serve-restart", { exit: r.exit });
if (r.exit !== 0) process.exit(1);
saveState({ ...loadState(), mcpTokenLen: mcpToken.length });

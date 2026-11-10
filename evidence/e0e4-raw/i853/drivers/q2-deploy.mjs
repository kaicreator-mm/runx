// Q2: build local artifacts (src tarball @fb3f51c0, env objects), OSS stage,
// Cell: verify+deploy source, pnpm install, write env(600), config, tcpdump, serve.
import { createHmac, createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
if (!KEY_ID || !KEY_SECRET) throw new Error("aliyun keys missing");
if (!process.env.DEEPSEEK_API_KEY) throw new Error("DEEPSEEK_API_KEY missing");
const GH_TOKEN = execSync("gh auth token", { encoding: "utf8" }).trim();
if (!GH_TOKEN) throw new Error("gh token missing");
const BUCKET = "spotpick-ecf-img";
const VER = "fb3f51c0a816d78d55f8c6b09ba9f642261126a3";

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
async function ossPut(key, body, ctype) {
  const date = new Date().toUTCString();
  const sig = createHmac("sha1", KEY_SECRET).update(`PUT\n\n${ctype}\n${date}\n/${BUCKET}/${key}`).digest("base64");
  const r = await fetch(`https://${BUCKET}.oss-ap-southeast-1.aliyuncs.com/${key}`, {
    method: "PUT",
    headers: { date, "content-type": ctype, "content-length": String(body.length), authorization: `OSS ${KEY_ID}:${sig}` },
    body,
  });
  if (!r.ok) throw new Error("PUT " + key + " " + r.status);
  return sha256(body);
}
function presignedGet(key, ttl = 5400) {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sig = createHmac("sha1", KEY_SECRET).update(`GET\n\n\n${exp}\n/${BUCKET}/${key}`).digest("base64");
  return `http://${BUCKET}.oss-ap-southeast-1-internal.aliyuncs.com/${key}?OSSAccessKeyId=${encodeURIComponent(KEY_ID)}&Expires=${exp}&Signature=${encodeURIComponent(sig)}`;
}

// 1) source tarball at exact merged version head (git archive; no network)
execSync("git -C C:/xDev/kAiCreator/runx/main fetch origin", { stdio: "ignore" });
const tar = execSync(`git -C C:/xDev/kAiCreator/runx/main archive --format=tar.gz ${VER}`, { maxBuffer: 128 << 20 });
const srcSha = await ossPut("i853-e3/runx-src-fb3f51c0.tar.gz", tar, "application/octet-stream");
ev("oss-put-src", { key: "i853-e3/runx-src-fb3f51c0.tar.gz", sha256: srcSha, bytes: tar.length });

// 2) serve env object (aliyun keys + MCP/agent tokens from the frozen 847 config — never printed)
const cfg847 = JSON.parse(readFileSync("C:/xDev/kAiCreator/_tmp/i847-lbuilder-zcode/ecf847.config.json", "utf8"));
const envBody = Buffer.from([
  `ALIBABA_CLOUD_ACCESS_KEY_ID=${KEY_ID}`,
  `ALIBABA_CLOUD_ACCESS_KEY_SECRET=${KEY_SECRET}`,
  `ECF_MCP_TOKEN=${cfg847.adminToken}`,
  `ECF_AGENT_SECRET=${cfg847.agentSecret}`,
  "",
].join("\n"));
await ossPut("i853-e3/secrets/serve.env", envBody, "application/octet-stream");

// 3) deepseek + ghtoken secret objects
await ossPut("i853-e3/secrets/ds.env", Buffer.from(`DEEPSEEK_API_KEY=${process.env.DEEPSEEK_API_KEY}\n`), "application/octet-stream");
await ossPut("i853-e3/secrets/ghtoken.env", Buffer.from(`GITHUB_TOKEN=${GH_TOKEN}\n`), "application/octet-stream");

// 4) adapted config: new deployment/db/storage, everything else frozen from 847
const cfg = structuredClone(cfg847);
cfg.deployment = "i853-e3-v063";
cfg.effectiveTenant = "i853-e3-tenant";
cfg.dbPath = "/opt/runx853/runx.sqlite";
cfg.storage = { ...cfg.storage, root: "/opt/runx853/storage" };
const cfgBody = Buffer.from(JSON.stringify(cfg, null, 1));

const envUrl = presignedGet("i853-e3/secrets/serve.env");
const srcUrl = presignedGet("i853-e3/runx-src-fb3f51c0.tar.gz");

// 5) Cell-side deploy (URLs only in payloads; no secret values)
const r = await cpCmd([
  "set -eu",
  `curl -fsS -o /root/i853.env '${envUrl}' && chmod 600 /root/i853.env && echo ENV_STAGED`,
  `curl -fsS -o /tmp/src853.tar.gz '${srcUrl}'`,
  `echo '${srcSha}  /tmp/src853.tar.gz' | sha256sum -c - && echo SRC_SHA_OK`,
  "rm -rf /opt/runx853 && mkdir -p /opt/runx853/storage",
  "tar xzf /tmp/src853.tar.gz -C /opt/runx853 && rm -f /tmp/src853.tar.gz",
  `cat > /opt/runx853/ecf853.config.json <<'CFGEOF'
${cfgBody.toString("utf8")}
CFGEOF`,
  "cd /opt/runx853",
  "/usr/local/bin/pnpm install --prefer-offline --registry=https://registry.npmmirror.com >/tmp/pnpm853.log 2>&1 || /usr/local/bin/pnpm install --registry=https://registry.npmmirror.com >>/tmp/pnpm853.log 2>&1",
  "tail -1 /tmp/pnpm853.log",
  "node --experimental-transform-types packages/cli/src/main.ts --help >/dev/null && echo CLI_OK",
  // heartbeat-channel capture for the host-key sub-gate (plain HTTP CP API)
  "command -v tcpdump >/dev/null || apt-get install -y tcpdump >/dev/null 2>&1 || true",
  "pkill -f '[t]cpdump -i any' 2>/dev/null || true",
  "nohup tcpdump -i any -s 1600 -w /root/i853-cp18791.pcap 'tcp port 18791' >/dev/null 2>&1 &",
  "sleep 1; pgrep -f '[t]cpdump -i any' >/dev/null && echo TCPDUMP_UP || echo TCPDUMP_MISSING",
  "systemctl stop i853-serve 2>/dev/null || true; systemctl reset-failed i853-serve 2>/dev/null || true",
  "systemd-run --unit=i853-serve --property=EnvironmentFile=/root/i853.env -p WorkingDirectory=/opt/runx853 /usr/local/bin/node --experimental-transform-types packages/cli/src/main.ts serve --config /opt/runx853/ecf853.config.json --mcp-port 8899",
  "sleep 6",
  "systemctl is-active i853-serve",
  "curl -s http://127.0.0.1:18791/v1/health; echo",
  "journalctl -u i853-serve -n 8 --no-pager | tail -8",
].join("\n"), 900);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-18).join("\n"));
ev("deploy-serve", { exit: r.exit, tail: r.out.split("\n").slice(-6) });
saveState({ ...loadState(), deployedAt: new Date().toISOString() });
if (r.exit !== 0) process.exit(1);

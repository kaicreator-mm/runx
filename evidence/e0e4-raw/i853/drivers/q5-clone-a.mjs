// Q5: worker A — external PRIVATE exact-SHA git clone of kaicreator-mm/tally
// @7ebb1cdd through the Cell Squid proxy (token via OSS->SSH-stdin, never in
// command lines/logs); squid TCP_TUNNEL evidence; provider config staged.
import { createHmac } from "node:crypto";
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const BUCKET = "spotpick-ecf-img";
const TALLY_SHA = "7ebb1cdd0a79fc82cc938e35f852a80dd8e15332";
const { workerA } = loadState();
if (!workerA?.ip) throw new Error("workerA state missing");

function presignedGet(key, ttl = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sig = createHmac("sha1", KEY_SECRET).update(`GET\n\n\n${exp}\n/${BUCKET}/${key}`).digest("base64");
  return `http://${BUCKET}.oss-ap-southeast-1-internal.aliyuncs.com/${key}?OSSAccessKeyId=${encodeURIComponent(KEY_ID)}&Expires=${exp}&Signature=${encodeURIComponent(sig)}`;
}
const dsUrl = presignedGet("i853-e3/secrets/ds.env");
const ghUrl = presignedGet("i853-e3/secrets/ghtoken.env");

const stageProvider = Buffer.from(`import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
const env = readFileSync(0, "utf8");
const m = env.match(/DEEPSEEK_API_KEY=(\\S+)/);
if (!m) throw new Error("no key on stdin");
mkdirSync("/root/.zcode/v2", { recursive: true });
const cfg = { schemaVersion: 1, config: { providerOrder: ["deepseek-e3"], providerConfigRules: { providerRules: [{ providerId: "deepseek-e3", providerName: "deepseek", config: { group: "standard-personal", access: { type: "api-key", apiKey: m[1] }, api: { type: "anthropic-messages", baseUrl: "https://api.deepseek.com/anthropic" }, personalModelIds: ["deepseek-flash"], modelOrder: ["deepseek-flash"] } }] }, modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] }, defaultModelSelection: { providerId: "deepseek-e3", modelId: "deepseek-flash" } } };
writeFileSync("/root/.zcode/v2/provider_config.json", JSON.stringify(cfg, null, 2));
chmodSync("/root/.zcode/v2/provider_config.json", 0o600);
console.log("WORKER_PROVIDER_STAGED");`, "utf8").toString("base64");

const ghAskpass = Buffer.from([
  "#!/bin/sh",
  'case "$1" in *Username*) echo x-access-token;; *) cat /root/.ghtoken;; esac',
].join("\n"), "utf8").toString("base64");

const W = workerA.ip;
const script = [
  "set -eu",
  `curl -fsS -o /root/ds.env '${dsUrl}' && chmod 600 /root/ds.env`,
  `curl -fsS -o /root/gh.env '${ghUrl}' && chmod 600 /root/gh.env`,
  `printf '%s' ${stageProvider} > /root/stage.b64`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a -o StrictHostKeyChecking=yes root@${W} "base64 -d > /root/stage.mjs" < /root/stage.b64`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a -o StrictHostKeyChecking=yes root@${W} "node /root/stage.mjs" < /root/ds.env`,
  `printf '%s' ${ghAskpass} > /root/ghaskpass.b64`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a -o StrictHostKeyChecking=yes root@${W} "base64 -d > /root/.ghaskpass; chmod 700 /root/.ghaskpass" < /root/ghaskpass.b64`,
  "rm -f /root/ghaskpass.b64",
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a -o StrictHostKeyChecking=yes root@${W} "cat > /root/.ghtoken" < /root/gh.env`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a -o StrictHostKeyChecking=yes root@${W} 'chmod 600 /root/.ghtoken; wc -c < /root/.ghtoken'`,
  "shred -u /root/ds.env /root/gh.env /root/stage.b64 2>/dev/null || rm -f /root/ds.env /root/gh.env /root/stage.b64",
  // git on the minimal image (internal mirror first, proxy fallback recorded)
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${W} 'command -v git >/dev/null && echo GIT_PRESENT || { sed -i "s|http://archive.ubuntu.com|http://mirrors.cloud.aliyuncs.com|g; s|http://security.ubuntu.com|http://mirrors.cloud.aliyuncs.com|g" /etc/apt/sources.list /etc/apt/sources.list.d/*.sources 2>/dev/null || true; apt-get update -qq >/tmp/apt.log 2>&1 && apt-get install -y -qq git >>/tmp/apt.log 2>&1 && echo GIT_INSTALLED || { echo GIT_INSTALL_FAILED; tail -3 /tmp/apt.log; exit 9; }; }'`,
  // the clone: private repo via the worker's real Cell HTTPS proxy
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${W} 'cd /root && rm -rf tally && env https_proxy=http://172.30.0.10:3128 http_proxy=http://172.30.0.10:3128 GIT_ASKPASS=/root/.ghaskpass GIT_TERMINAL_PROMPT=0 git clone --quiet https://github.com/kaicreator-mm/tally.git tally && cd tally && git checkout -q ${TALLY_SHA} && echo CLONED $(git rev-parse HEAD)'`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${W} 'cd /root/tally && test "$(git rev-parse HEAD)" = "${TALLY_SHA}" && echo SHA_VERIFIED; wc -l internal/knowledge/store.go internal/knowledge/store_test.go; git config --get remote.origin.url'`,
  // token hygiene on worker: shred after clone
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-a root@${W} 'shred -u /root/.ghtoken 2>/dev/null || rm -f /root/.ghtoken; echo TOKEN_SHREDDED'`,
  // squid evidence for the github tunnel
  "grep -a 'github.com' /var/log/squid/access.log | tail -4 > /export/cell/i853-evidence/squid-github-a.log || true",
  "tail -2 /export/cell/i853-evidence/squid-github-a.log",
].join("\n");
const r = await cpCmd(script, 600);
console.log(r.out);
ev("clone-tally-a", { exit: r.exit, out: r.out.split("\n").slice(0, 16) });
saveState({ ...loadState(), cloneADone: r.exit === 0 });
if (r.exit !== 0) process.exit(1);

// H2: deploy exact version/v0.6.3@4b157164 tree to the Cell (git archive via OSS),
// stage env+config+trusted serve wrapper, start serve with the operator trusted
// SSH composition, wait for the three readiness markers.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { ev, cpCmd, loadState, saveState, VER } from "./lib.mjs";
import { ossPut, presignedGet } from "./oss.mjs";

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
if (!KEY_ID || !KEY_SECRET) throw new Error("aliyun keys missing");
const cfg847 = JSON.parse(readFileSync("C:/xDev/kAiCreator/_tmp/i847-lbuilder-zcode/ecf847.config.json", "utf8"));
const st = loadState();
if (!st.hostPub || !st.clientPub) throw new Error("run h1 first (gateway pubs missing)");

// 1) exact source tarball (mirror fetch -> git archive; no network from GitHub).
// NOTE: execSync on Windows goes through cmd.exe — single-quoted refspecs die
// there, so shell out via bash explicitly.
const bash = (cmd, opts = {}) => execSync(`bash -lc ${JSON.stringify(cmd)}`, { encoding: "utf8", maxBuffer: 128 << 20, ...opts }).trim();
bash("git -C C:/xDev/kAiCreator/_mirror/runx.git fetch origin 'refs/heads/version/v0.6.3:refs/heads/version/v0.6.3' --force 2>&1 | tail -1");
bash("git -C C:/xDev/kAiCreator/runx/main fetch ../../_mirror/runx.git 'refs/heads/version/v0.6.3:refs/remotes/origin/version/v0.6.3' --force 2>&1 | tail -1");
const headCheck = bash("git -C C:/xDev/kAiCreator/runx/main rev-parse origin/version/v0.6.3");
if (headCheck !== VER) throw new Error(`version head drift: ${headCheck}`);
const tar = execSync(`bash -lc ${JSON.stringify(`git -C C:/xDev/kAiCreator/runx/main archive --format=tar.gz ${VER}`)}`, { maxBuffer: 128 << 20, encoding: "buffer" });
const srcSha = await ossPut("i85x-hk/runx-src-4b157164.tar.gz", tar, "application/octet-stream");
ev("oss-put-src", { key: "i85x-hk/runx-src-4b157164.tar.gz", sha256: srcSha, bytes: tar.length });

// 2) serve env — mint proper base64url tokens (q2b lesson: the 847 config's
//    legacy token values are NOT base64url; parseMcpFacadeToken rejects them)
const cpToken = randomBytes(32).toString("base64url"); // base64url, 43 chars
const mcpToken = randomBytes(32).toString("base64url");
const agentSecret = randomBytes(32).toString("base64url");
const envBody = Buffer.from([
  `ALIBABA_CLOUD_ACCESS_KEY_ID=${KEY_ID}`,
  `ALIBABA_CLOUD_ACCESS_KEY_SECRET=${KEY_SECRET}`,
  `ECF_MCP_TOKEN=${mcpToken}`,
  `ECF_AGENT_SECRET=${agentSecret}`,
  `ECF_SSH_GATEWAY_ID=i85x-cellgw-r1`,
  `ECF_SSH_GATEWAY_HOSTNAME=172.30.0.10`,
  `ECF_SSH_GATEWAY_USERNAME=runxop`,
  `ECF_SSH_GATEWAY_HOST_PUBLIC_KEY=${st.hostPub}`,
  `ECF_SSH_CLIENT_GATEWAY_PUBLIC_KEY=${st.clientPub}`,
  `ECF_SSH_GATEWAY_IDENTITY_FILE=~/.ssh/i85x-gw`,
  `ECF_SSH_WORKER_IDENTITY_FILE=~/.ssh/i85x-worker`,
  `ECF_SSH_KNOWN_HOSTS_FILE=~/.ssh/i85x-known_hosts`,
  `ECF_WORKER_SSH_USERNAME=root`,
  `ECF_WORKER_SSH_CP_HOST=127.0.0.1`,
  `ECF_WORKER_SSH_CP_PORT=18899`,
  `ECF_WORKER_SSH_CP_TOKEN=${cpToken}`,
  "",
].join("\n"));
await ossPut("i85x-hk/secrets/serve.env", envBody, "application/octet-stream");

// 3) config: frozen 847/853 shape, new deployment/db/storage paths only
const cfg853 = JSON.parse(readFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/ecf853.config.local.json", "utf8"));
const cfg = structuredClone(cfg853);
cfg.adminToken = mcpToken;
cfg.agentSecret = agentSecret;
cfg.deployment = "i85x-hk-v063";
cfg.effectiveTenant = "i85x-hk-tenant";
cfg.tenant = "i85x-hk-tenant"; // both tenant fields MUST agree: worker_ssh_info's identity check compares the facade tenant against the v06 deployment domain tenant
cfg.dbPath = "/opt/runx85x/runx.sqlite";
cfg.storage = { ...cfg.storage, root: "/opt/runx85x/storage" };
cfg.cell = { ...cfg.cell, cellId: "i85x-hk-r1" };
const cfgBody = Buffer.from(JSON.stringify(cfg, null, 1));
await ossPut("i85x-hk/ecf85x.config.json", cfgBody, "application/json");

// 4) trusted serve wrapper
const wrapper = readFileSync("C:/xDev/kAiCreator/_tmp/i85x-hk/serve-trusted.mjs", "utf8");
await ossPut("i85x-hk/serve-trusted.mjs", Buffer.from(wrapper), "text/javascript");

const envUrl = presignedGet("i85x-hk/secrets/serve.env");
const srcUrl = presignedGet("i85x-hk/runx-src-4b157164.tar.gz");
const cfgUrl = presignedGet("i85x-hk/ecf85x.config.json");
const wrapUrl = presignedGet("i85x-hk/serve-trusted.mjs");

// 5) cell-side deploy + serve (trusted composition; readiness markers awaited)
const r = await cpCmd([
  "set -eu",
  `curl -fsS -o /root/i85x.env '${envUrl}' && chmod 600 /root/i85x.env && echo ENV_STAGED`,
  `curl -fsS -o /tmp/src85x.tar.gz '${srcUrl}'`,
  `echo '${srcSha}  /tmp/src85x.tar.gz' | sha256sum -c - && echo SRC_SHA_OK`,
  `curl -fsS -o /opt/runx85x.config '${cfgUrl}'`,
  `curl -fsS -o /opt/runx85x.serve-wrapper '${wrapUrl}'`,
  "rm -rf /opt/runx85x && mkdir -p /opt/runx85x/storage",
  "tar xzf /tmp/src85x.tar.gz -C /opt/runx85x && rm -f /tmp/src85x.tar.gz",
  "mv /opt/runx85x.config /opt/runx85x/ecf85x.config.json",
  "mv /opt/runx85x.serve-wrapper /opt/runx85x/serve-trusted.mjs",
  "cd /opt/runx85x",
  "/usr/local/bin/pnpm install --prefer-offline --registry=https://registry.npmmirror.com >/tmp/pnpm85x.log 2>&1 || /usr/local/bin/pnpm install --registry=https://registry.npmmirror.com >>/tmp/pnpm85x.log 2>&1",
  "tail -1 /tmp/pnpm85x.log",
  "node --experimental-transform-types packages/cli/src/main.ts --help >/dev/null && echo CLI_OK",
  "systemctl stop i85x-serve 2>/dev/null || true; systemctl reset-failed i85x-serve 2>/dev/null || true",
  "systemd-run --unit=i85x-serve --property=EnvironmentFile=/root/i85x.env -p WorkingDirectory=/opt/runx85x /usr/local/bin/node --experimental-transform-types serve-trusted.mjs",
  "for i in $(seq 1 40); do",
  "  J=$(journalctl -u i85x-serve --no-pager | tail -n 60)",
  "  echo \"$J\" | grep -q 'ssh gateway: dedicated session admission open' && break",
  "  systemctl is-active --quiet i85x-serve || { echo SERVE_DIED; journalctl -u i85x-serve --no-pager | tail -n 30; exit 5; }",
  "  sleep 3",
  "done",
  "journalctl -u i85x-serve --no-pager | grep -E 'mcp facade|worker_ssh_info|ssh gateway|Press Ctrl' | tail -6",
  "journalctl -u i85x-serve --no-pager | grep -q 'ssh gateway: dedicated session admission open' || { echo ADMISSION_NOT_OPEN; exit 6; }",
  "journalctl -u i85x-serve --no-pager | grep -q 'worker_ssh_info: heartbeat CP bridge' || { echo BRIDGE_NOT_UP; exit 7; }",
  "systemctl is-active runx-ssh-gateway.socket && echo GATEWAY_SOCKET_ACTIVE",
  "test -S /run/runx-gw/auth.sock && echo UDS_PRESENT",
  "curl -s http://127.0.0.1:18791/v1/health; echo",
].join("\n"), 900);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-22).join("\n"));
ev("deploy-serve-trusted", { exit: r.exit, tail: r.out.split("\n").slice(-10) });
if (r.exit !== 0) { saveState({ ...loadState(), h2Failed: true }); process.exit(1); }
saveState({ ...loadState(), deployedAt: new Date().toISOString() });
console.log("H2_OK");

// R9-E3 R2: deploy exact version/v0.6.3@bc315d2e to the Cell (OSS presigned GET),
// stage env (incl. ECF_MCP_IMAGE_QUALIFICATION_MAX_CNY=12 + one-time request key)
// and config, install systemd-255 dispatcher, start trusted serve with --mcp-port.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { ev, cpCmd, loadState, saveState, VER, OSS_PREFIX } from "./lib.mjs";
import { ossPut, presignedGet } from "./oss.mjs";

const st = loadState();
if (!st.hostPub || !st.clientPub || !st.requestKey) throw new Error("run r1 first");

// 1) exact source tarball (mirror git archive; no GitHub network).
const bash = (cmd, opts = {}) => execSync(`bash -lc ${JSON.stringify(cmd)}`, { encoding: "utf8", maxBuffer: 128 << 20, ...opts }).trim();
bash("git -C C:/xDev/kAiCreator/_mirror/runx.git fetch origin 'refs/heads/version/v0.6.3:refs/heads/version/v0.6.3' --force 2>&1 | tail -1");
bash("git -C C:/xDev/kAiCreator/runx/main fetch ../../_mirror/runx.git 'refs/heads/version/v0.6.3:refs/remotes/origin/version/v0.6.3' --force 2>&1 | tail -1");
const headCheck = bash("git -C C:/xDev/kAiCreator/runx/main rev-parse origin/version/v0.6.3");
if (headCheck !== VER) { console.error(`STOP_STALE: version head ${headCheck} != ${VER}`); process.exit(10); }
const treeCheck = bash("git -C C:/xDev/kAiCreator/runx/main rev-parse origin/version/v0.6.3^{tree}");
ev("source-frozen", { sha: headCheck, tree: treeCheck });
const tar = execSync(`bash -lc ${JSON.stringify(`git -C C:/xDev/kAiCreator/runx/main archive --format=tar.gz ${VER}`)}`, { maxBuffer: 128 << 20, encoding: "buffer" });
const srcSha = await ossPut(`${OSS_PREFIX}/runx-src-${VER.slice(0, 8)}.tar.gz`, tar, "application/octet-stream");
ev("oss-put-src", { key: `${OSS_PREFIX}/runx-src-${VER.slice(0, 8)}.tar.gz`, sha256: srcSha, bytes: tar.length });

// 2) serve env — base64url tokens (parseMcpFacadeToken contract), qualification budget.
const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
if (!KEY_ID || !KEY_SECRET) throw new Error("aliyun keys missing");
const cpToken = randomBytes(32).toString("base64url");
const mcpToken = randomBytes(32).toString("base64url");
const agentSecret = randomBytes(32).toString("base64url");
const envBody = Buffer.from([
  `ALIBABA_CLOUD_ACCESS_KEY_ID=${KEY_ID}`,
  `ALIBABA_CLOUD_ACCESS_KEY_SECRET=${KEY_SECRET}`,
  `ECF_MCP_TOKEN=${mcpToken}`,
  `ECF_AGENT_SECRET=${agentSecret}`,
  `ECF_MCP_IMAGE_QUALIFICATION_MAX_CNY=12`,
  `ECF_MCP_IMAGE_QUALIFICATION_REQUEST_KEY=${st.requestKey}`,
  `ECF_SSH_GATEWAY_ID=i863-cellgw-r1`,
  `ECF_SSH_GATEWAY_HOSTNAME=172.30.0.10`,
  `ECF_SSH_GATEWAY_USERNAME=runxop`,
  `ECF_SSH_GATEWAY_HOST_PUBLIC_KEY=${st.hostPub}`,
  `ECF_SSH_CLIENT_GATEWAY_PUBLIC_KEY=${st.clientPub}`,
  `ECF_SSH_GATEWAY_IDENTITY_FILE=~/.ssh/i863-gw`,
  `ECF_SSH_WORKER_IDENTITY_FILE=~/.ssh/i863-worker`,
  `ECF_SSH_KNOWN_HOSTS_FILE=~/.ssh/i863-known_hosts`,
  `ECF_WORKER_SSH_USERNAME=root`,
  `ECF_WORKER_SSH_CP_HOST=127.0.0.1`,
  `ECF_WORKER_SSH_CP_PORT=18899`,
  `ECF_WORKER_SSH_CP_TOKEN=${cpToken}`,
  "",
].join("\n"));
await ossPut(`${OSS_PREFIX}/secrets/serve.env`, envBody, "application/octet-stream");
ev("env-staged", { qualification_max_cny: 12, request_key: st.requestKey, tokens: "not-logged" });

// 3) config: frozen 847/853 shape, new deployment/db/storage paths only.
const cfg853 = JSON.parse(readFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/ecf853.config.local.json", "utf8"));
const cfg = structuredClone(cfg853);
cfg.adminToken = mcpToken;
cfg.agentSecret = agentSecret;
cfg.deployment = "i863-r9-v063";
cfg.effectiveTenant = "i863-r9-tenant";
cfg.tenant = "i863-r9-tenant"; // tenant fields must agree for worker_ssh_info identity
cfg.dbPath = "/opt/runx863/i863.sqlite";
cfg.storage = { ...cfg.storage, root: "/opt/runx863/storage" };
cfg.cell = { ...cfg.cell, cellId: "i863-r9-r1" };
await ossPut(`${OSS_PREFIX}/ecf863.config.json`, Buffer.from(JSON.stringify(cfg, null, 1)), "application/json");
ev("config-staged", { activeNodeImageRevision: cfg.activeNodeImageRevision, cellId: cfg.cell.cellId });

// 4) trusted serve wrapper (path-adapted clone of the i85x operator composition).
const wrapper = readFileSync("C:/xDev/kAiCreator/_tmp/i85x-hk/serve-trusted.mjs", "utf8")
  .replace(/\/opt\/runx85x\/ecf85x\.config\.json/g, "/opt/runx863/ecf863.config.json")
  .replace(/\[i85x-serve\]/g, "[i863-serve]");
if (!wrapper.includes("/opt/runx863/ecf863.config.json")) throw new Error("wrapper path rewrite failed");
await ossPut(`${OSS_PREFIX}/serve-trusted.mjs`, Buffer.from(wrapper), "text/javascript");
const py = readFileSync("C:/xDev/kAiCreator/runx/_tmp/r9-final/i85x-ref-gw-dispatch.py", "utf8");

const envUrl = presignedGet(`${OSS_PREFIX}/secrets/serve.env`);
const srcUrl = presignedGet(`${OSS_PREFIX}/runx-src-${VER.slice(0, 8)}.tar.gz`);
const cfgUrl = presignedGet(`${OSS_PREFIX}/ecf863.config.json`);
const wrapUrl = presignedGet(`${OSS_PREFIX}/serve-trusted.mjs`);

// 5) cell-side deploy + dispatcher + serve; readiness markers awaited.
const r = await cpCmd([
  "set -eu",
  `curl -fsS -o /root/i863.env '${envUrl}' && chmod 600 /root/i863.env && echo ENV_STAGED`,
  `curl -fsS -o /tmp/src863.tar.gz '${srcUrl}'`,
  `echo '${srcSha}  /tmp/src863.tar.gz' | sha256sum -c - && echo SRC_SHA_OK`,
  `curl -fsS -o /tmp/ecf863.config '${cfgUrl}'`,
  `curl -fsS -o /tmp/serve-trusted.mjs '${wrapUrl}'`,
  "rm -rf /opt/runx863 && mkdir -p /opt/runx863/storage",
  "tar xzf /tmp/src863.tar.gz -C /opt/runx863 && rm -f /tmp/src863.tar.gz",
  "mv /tmp/ecf863.config /opt/runx863/ecf863.config.json",
  "mv /tmp/serve-trusted.mjs /opt/runx863/serve-trusted.mjs",
  "cd /opt/runx863",
  "/usr/local/bin/pnpm install --prefer-offline --registry=https://registry.npmmirror.com >/tmp/pnpm863.log 2>&1 || /usr/local/bin/pnpm install --registry=https://registry.npmmirror.com >>/tmp/pnpm863.log 2>&1",
  "tail -1 /tmp/pnpm863.log",
  "node --experimental-transform-types packages/cli/src/main.ts --help >/dev/null && echo CLI_OK",
  `cat > /usr/local/bin/runx-gw-dispatch.py <<'PYEOF'\n${py}\nPYEOF`,
  "chmod 755 /usr/local/bin/runx-gw-dispatch.py",
  "python3 -m py_compile /usr/local/bin/runx-gw-dispatch.py && echo PY_OK",
  "cat > /etc/systemd/system/runx-gw-dispatch.service <<'DEOF'\n[Unit]\nDescription=runx Cell Gateway connection dispatcher (systemd 255 compatible)\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=/usr/bin/python3 /usr/local/bin/runx-gw-dispatch.py\nRestart=on-failure\nRestartSec=2\n\n[Install]\nWantedBy=multi-user.target\nDEOF",
  "systemctl stop runx-ssh-gateway.socket 2>/dev/null || true",
  "rm -f /etc/systemd/system/runx-ssh-gateway.socket /etc/systemd/system/runx-ssh@.service",
  "systemctl daemon-reload",
  "systemctl stop r863-serve 2>/dev/null || true; systemctl reset-failed r863-serve 2>/dev/null || true",
  "systemd-run --unit=r863-serve --property=EnvironmentFile=/root/i863.env -p WorkingDirectory=/opt/runx863 /usr/local/bin/node --experimental-transform-types serve-trusted.mjs",
  "systemctl start runx-gw-dispatch.service",
  "INV=$(systemctl show -p InvocationID --value r863-serve)",
  "for i in $(seq 1 40); do",
  "  J=$(journalctl -u r863-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | tail -n 80)",
  "  H=$(curl -s --max-time 3 http://127.0.0.1:18791/v1/health || true)",
  "  echo \"$J\" | grep -q 'ssh gateway: dedicated session admission open' && echo \"$H\" | grep -q '\"ok\":true' && break",
  "  systemctl is-active --quiet r863-serve || { echo SERVE_DIED; journalctl -u r863-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | tail -n 40; exit 5; }",
  "  sleep 3",
  "done",
  "journalctl -u r863-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | grep -E 'mcp facade|worker_ssh_info|ssh gateway|agent_task runner' | tail -8",
  "journalctl -u r863-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | grep -q 'ssh gateway: dedicated session admission open' || { echo ADMISSION_NOT_OPEN; exit 6; }",
  "journalctl -u r863-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | grep -q 'worker_ssh_info: heartbeat CP bridge' || { echo BRIDGE_NOT_UP; exit 7; }",
  "systemctl is-active runx-gw-dispatch.service && echo DISPATCH_ACTIVE",
  "ss -ltn | grep -E ':(22|8899)\\b' | tail -2",
  "test -S /run/runx-gw/auth.sock && echo UDS_PRESENT",
  "curl -s http://127.0.0.1:18791/v1/health; echo",
].join("\n"), 900);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-24).join("\n"));
ev("deploy-serve-trusted", { exit: r.exit, tail: r.out.split("\n").slice(-12) });
if (r.exit !== 0) { saveState({ ...st, r2Failed: true }); process.exit(1); }
saveState({ ...st, deployedAt: new Date().toISOString(), mcpToken, cpToken });
console.log("R2_OK");

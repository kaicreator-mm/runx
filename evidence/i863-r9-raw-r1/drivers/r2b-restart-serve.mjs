// r2b: restart the serve with a NEW one-time request key WITHOUT wiping the
// deployed source/db (the r2 full deploy erases the journal — destructive).
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { ev, cpCmd, loadState, saveState } from "./lib.mjs";
import { ossPut, presignedGet } from "./oss.mjs";

const st = loadState();
if (!st.hostPub || !st.clientPub) throw new Error("run r1 first");
const requestKey = "r863-qb-" + randomBytes(8).toString("hex");
saveState({ ...st, requestKey });
ev("request-key-reminted", { requestKey });

const KEY_ID = process.env.ALIBABA_CLOUD_ACCESS_KEY_ID;
const KEY_SECRET = process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
const cpToken = randomBytes(32).toString("base64url");
const mcpToken = randomBytes(32).toString("base64url");
const agentSecret = randomBytes(32).toString("base64url");
const envBody = Buffer.from([
  `ALIBABA_CLOUD_ACCESS_KEY_ID=${KEY_ID}`,
  `ALIBABA_CLOUD_ACCESS_KEY_SECRET=${KEY_SECRET}`,
  `ECF_MCP_TOKEN=${mcpToken}`,
  `ECF_AGENT_SECRET=${agentSecret}`,
  `ECF_MCP_IMAGE_QUALIFICATION_MAX_CNY=12`,
  `ECF_MCP_IMAGE_QUALIFICATION_REQUEST_KEY=${requestKey}`,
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
await ossPut(`i863-r9/secrets/serve2.env`, envBody, "application/octet-stream");

const envUrl = presignedGet(`i863-r9/secrets/serve2.env`);
const r = await cpCmd([
  "set -eu",
  `curl -fsS -o /root/i863.env '${envUrl}' && chmod 600 /root/i863.env && echo ENV_STAGED`,
  "systemctl restart r863-serve",
  "sleep 4",
  "INV=$(systemctl show -p InvocationID --value r863-serve)",
  "for i in $(seq 1 40); do",
  '  J=$(journalctl -u r863-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | tail -n 80)',
  '  H=$(curl -s --max-time 3 http://127.0.0.1:18791/v1/health || true)',
  '  echo "$J" | grep -q "ssh gateway: dedicated session admission open" && echo "$H" | grep -q \'"ok":true\' && break',
  '  systemctl is-active --quiet r863-serve || { echo SERVE_DIED; journalctl -u r863-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | tail -n 30; exit 5; }',
  "  sleep 3",
  "done",
  'journalctl -u r863-serve _SYSTEMD_INVOCATION_ID=$INV --no-pager | grep -E "mcp facade|worker_ssh_info|ssh gateway" | tail -4',
  "curl -s http://127.0.0.1:18791/v1/health; echo",
].join("\n"), 300);
console.log("EXIT", r.exit);
console.log(r.out.split("\n").slice(-6).join("\n"));
ev("serve-restarted-no-wipe", { exit: r.exit });
if (r.exit !== 0) { saveState({ ...st, r2bFailed: true }); process.exit(1); }
saveState({ ...st, requestKey, mcpToken, cpToken, deployedAt: new Date().toISOString() });
console.log("R2B_OK");

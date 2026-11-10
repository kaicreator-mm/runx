// Q3: fresh worker A on image m-t4n3oygkkbyrx5603kn3 via MCP worker_create;
// poll readiness (incl. guest gateway heartbeat); fix systemd unit (image has
// pre-c3e27d12 oneshot unit); stage the operator ssh keypair on the Cell.
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { ev, cpCmd, rpc, REGION, loadState, saveState } from "./lib.mjs";

execSync('ssh-keygen -t ed25519 -N "" -f C:/xDev/kAiCreator/_tmp/i853-e3/i853-ssh -C i853-e3 -q', { stdio: "ignore" });
const pubkey = readFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/i853-ssh.pub", "utf8").trim();
const privB64 = Buffer.from(readFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/i853-ssh", "utf8"), "utf8").toString("base64");

const mcpcall = `import { readFileSync } from "node:fs";
const [method, paramsJson] = process.argv.slice(2);
const env = Object.fromEntries(readFileSync("/root/i853.env", "utf8").split("\\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const res = await fetch("http://127.0.0.1:8899/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + env.ECF_MCP_TOKEN },
  body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params: paramsJson ? JSON.parse(paramsJson) : {} }),
});
const text = await res.text();
const line = text.split("\\n").find(l => l.startsWith("data:")) ?? text;
const msg = JSON.parse(line.slice(line.startsWith("data:") ? 5 : 0));
if (msg.error) { console.error(JSON.stringify(msg.error)); process.exit(1); }
process.stdout.write(JSON.stringify(msg.result));`;

const args = JSON.stringify({ name: "worker_create", arguments: { request_key: "i853-wA", max_seconds: 2400, interruptible: true, ssh_public_key: pubkey } });
const create = await cpCmd([
  "set -eu",
  `cat > /root/mcpcall.mjs <<'MCPEOF'
${mcpcall}
MCPEOF`,
  "chmod 600 /root/mcpcall.mjs",
  `echo ${JSON.stringify(privB64)} | base64 -d > /root/i853-ssh && chmod 600 /root/i853-ssh`,
  "mkdir -p /export/cell/i853-evidence /export/cell/agent-state",
  `node /root/mcpcall.mjs tools/call '{"name":"worker_create","arguments":${JSON.stringify(JSON.parse(args).arguments)}}' > /tmp/wA.json`,
  "node -e 'const r=require(\"/tmp/wA.json\");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({lease:c.worker?.lease_id,state:c.worker?.state,rid:c.worker?.resource_id,rev:c.worker?.node_image_revision_id,claim:c.claim}))'",
].join("\n"), 420);
console.log(create.out.split("\n").slice(-4).join("\n"));
const line = create.out.split("\n").find(l => l.trim().startsWith("{\"lease"));
const info = JSON.parse(line.trim());
if (!info.lease) { ev("worker-a-create-failed", { out: create.out.slice(-400) }); process.exit(1); }
ev("worker-a-created", info);

// poll readiness up to 12 min
const poll = `
set -eu
for i in $(seq 1 72); do
  S=$(node /root/mcpcall.mjs tools/call '{"name":"worker_status","arguments":{"lease_id":"${info.lease}"}}')
  R=$(printf '%s' "$S" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const r=JSON.parse(d);const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({found:c.found,state:c.worker?.state,ready:c.worker?.readiness?.ready,hb:c.worker?.readiness?.capabilities?.gateway_heartbeat,zc:c.worker?.readiness?.capabilities?.zcode_cli}))})')
  echo "$R" >> /export/cell/i853-evidence/readiness-wA.log
  READY=$(printf '%s' "$R" | grep -c '"ready":true')
  if [ "$READY" -ge 1 ]; then echo READY; printf '%s\\n' "$R"; exit 0; fi
  sleep 10
done
echo TIMEOUT; tail -2 /export/cell/i853-evidence/readiness-wA.log; exit 1
`;
const pr = await cpCmd(poll, 800);
console.log(pr.out.split("\n").slice(-3).join("\n"));
const readyLine = pr.out.split("\n").find(l => l.includes("\"ready\":true")) ?? "";
const rid = info.rid;
const desc = await rpc({ Action: "DescribeInstances", RegionId: REGION, "InstanceId.1": rid });
const w = desc.Instances?.Instance?.[0];
const ip = w?.VpcAttributes?.PrivateIpAddress?.IpAddress?.[0];
ev("worker-a-ready", { rid, ip, readyLine: readyLine.trim(), instanceType: w?.InstanceType, spot: w?.SpotStrategy, created: w?.CreationTime });

// systemd unit fix (c3e27d12 semantics — image still has oneshot) + restart entry
const unit = [
  "[Unit]",
  "Description=ECF Cell agent entry (manifest-driven bootstrap)",
  "Wants=network-online.target",
  "After=network-online.target",
  "[Service]",
  "Type=simple",
  "ExecStart=/usr/local/lib/ecf/agent-entry.sh",
  "Restart=on-failure",
  "RestartSec=10",
  "StandardOutput=append:/var/log/ecf-agent-entry.log",
  "StandardError=append:/var/log/ecf-agent-entry.log",
  "[Install]",
  "WantedBy=multi-user.target",
].join("\n");
const fix = await cpCmd([
  "set -eu",
  `cat > /tmp/unit853 <<'UEOF'
${unit}
UEOF`,
  `scp -i /root/i853-ssh -o StrictHostKeyChecking=no /tmp/unit853 root@${ip}:/etc/systemd/system/ecf-agent-entry.service`,
  `ssh -i /root/i853-ssh -o StrictHostKeyChecking=no root@${ip} 'systemctl daemon-reload; systemctl restart ecf-agent-entry; sleep 3; systemctl is-active ecf-agent-entry'`,
  "echo UNIT_FIXED",
].join("\n"), 180);
console.log(fix.out.split("\n").slice(-2).join("\n"));
ev("worker-a-unit-fixed", { exit: fix.exit });
saveState({ ...loadState(), workerA: { lease: info.lease, rid, ip, readyAt: new Date().toISOString() } });

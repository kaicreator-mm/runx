// H3: fresh worker via MCP (existing image, no public IP), readiness incl. the
// #854 heartbeat host-key report, then worker_ssh_info MUST return AVAILABLE
// with the CP-trusted target host key + rendered strict client profile.
import { readFileSync } from "node:fs";
import { ev, cpCmd, rpc, REGION, loadState, saveState } from "./lib.mjs";

const pubkey = readFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/i853-ssh.pub", "utf8").trim();

// stage the MCP client helper on the Cell (token only from /root/i85x.env)
const mcpcall = `import { readFileSync } from "node:fs";
const [method, paramsJson] = process.argv.slice(2);
const env = Object.fromEntries(readFileSync("/root/i85x.env", "utf8").split("\\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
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

const createParams = JSON.stringify({
  name: "worker_create",
  arguments: { request_key: "i85x-hk-w1", max_seconds: 1500, interruptible: true, ssh_public_key: pubkey },
});

const create = await cpCmd([
  "set -eu",
  `cat > /root/mcpcall.mjs <<'MCPEOF'\n${mcpcall}\nMCPEOF`,
  "chmod 600 /root/mcpcall.mjs",
  "mkdir -p /export/cell/i85x-hk-evidence",
  `node /root/mcpcall.mjs tools/call ${JSON.stringify(createParams)} > /tmp/w1.json`,
  "node -e 'const r=require(\"/tmp/w1.json\");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({lease:c.worker?.lease_id,state:c.worker?.state,rid:c.worker?.resource_id,rev:c.worker?.node_image_revision_id}))'",
].join("\n"), 420);
console.log(create.out.split("\n").slice(-3).join("\n"));
const line = create.out.split("\n").find(l => l.trim().startsWith("{\"lease"));
if (!line) { ev("worker-create-failed", { out_tail: create.out.slice(-400) }); process.exit(1); }
const info = JSON.parse(line.trim());
if (!info.lease) { ev("worker-create-failed", { info }); process.exit(1); }
ev("worker-created", info);
saveState({ ...loadState(), worker: info });

// readiness poll (max ~10 min): ready:true with gateway heartbeat + zcode_cli
const poll = `
set -eu
for i in $(seq 1 60); do
  S=$(node /root/mcpcall.mjs tools/call '{"name":"worker_status","arguments":{"lease_id":"${info.lease}"}}')
  R=$(printf '%s' "$S" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const r=JSON.parse(d);const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({found:c.found,state:c.worker?.state,ready:c.worker?.readiness?.ready,hk:c.worker?.readiness?.ssh_host_key,zc:c.worker?.readiness?.capabilities?.zcode_cli}))})')
  echo "$R" >> /export/cell/i85x-hk-evidence/readiness-w1.log
  READY=$(printf '%s' "$R" | grep -c '"ready":true' || true)
  if [ "$READY" -ge 1 ]; then echo READY; printf '%s\\n' "$R"; exit 0; fi
  sleep 10
done
echo TIMEOUT; tail -2 /export/cell/i85x-hk-evidence/readiness-w1.log; exit 1
`;
const pr = await cpCmd(poll, 700);
console.log(pr.out.split("\n").slice(-3).join("\n"));
const readyLine = pr.out.split("\n").find(l => l.includes("\"ready\":true")) ?? "";
if (!readyLine) { ev("worker-ready-timeout", {}); process.exit(1); }

// systemd unit robustness fix (image still ships pre-c3e27d12 oneshot semantics)
const desc = await rpc({ Action: "DescribeInstances", RegionId: REGION, "InstanceId.1": info.rid });
const w = desc.Instances?.Instance?.[0];
const ip = w?.VpcAttributes?.PrivateIpAddress?.IpAddress?.[0];
ev("worker-ready", { rid: info.rid, ip, readyLine: readyLine.trim(), spot: w?.SpotStrategy, publicIp: w?.PublicIpAddress?.IpAddress?.[0] ?? null });
if (!ip) { console.error("NO_PRIVATE_IP"); process.exit(1); }
saveState({ ...loadState(), worker: { ...info, ip } });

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
  `cat > /tmp/unit85x <<'UEOF'\n${unit}\nUEOF`,
  `scp -i /root/.ssh/i85x-worker -o StrictHostKeyChecking=no /tmp/unit85x root@${ip}:/etc/systemd/system/ecf-agent-entry.service`,
  `ssh -i /root/.ssh/i85x-worker -o StrictHostKeyChecking=no root@${ip} 'systemctl daemon-reload; systemctl restart ecf-agent-entry; sleep 3; systemctl is-active ecf-agent-entry'`,
  "echo UNIT_FIXED",
].join("\n"), 180);
console.log(fix.out.split("\n").slice(-2).join("\n"));
ev("worker-unit-fixed", { ok: fix.out.includes("UNIT_FIXED") });

// worker_ssh_info — THE gate: AVAILABLE + CP-trusted host key + rendered profile
const sshInfo = await cpCmd([
  "set -eu",
  `node /root/mcpcall.mjs tools/call '{"name":"worker_ssh_info","arguments":{"lease_id":"${info.lease}"}}' > /tmp/sshinfo.json`,
  "node -e 'const r=require(\"/tmp/sshinfo.json\");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify(c))' > /export/cell/i85x-hk-evidence/worker-ssh-info.json",
  // write the rendered strict profile + known_hosts (idempotent file names from env)
  "node -e 'const r=require(\"/tmp/sshinfo.json\");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;if(c.status!==\"AVAILABLE\"){console.log(\"STATUS_\"+c.status+\"_\"+(c.reason??\"\"));process.exit(8)}const fs=require(\"fs\");fs.writeFileSync(\"/root/.ssh/i85x-known_hosts\",c.client_config.known_hosts,{mode:0o600});fs.writeFileSync(\"/root/.ssh/i85x-sshconfig\",c.client_config.config+\"\\n\",{mode:0o600});console.log(\"WROTE_PROFILE host=\"+c.client_config.ssh_host+\" fp=\"+c.target.host_key_fingerprint)'",
  "chmod 600 /root/.ssh/i85x-known_hosts /root/.ssh/i85x-sshconfig",
  "cat /export/cell/i85x-hk-evidence/worker-ssh-info.json | node -e 'let d=\"\";process.stdin.on(\"data\",c=>d+=c).on(\"end\",()=>{const c=JSON.parse(d);console.log(\"status=\"+c.status,\"lease=\"+(c.lease_id??\"\"),\"ip=\"+(c.target?.private_ip??\"\"),\"no_pub=\"+(c.target?.public_ip===false))})'",
].join("\n"), 180);
console.log(sshInfo.out.split("\n").slice(-4).join("\n"));
const wroteLine = sshInfo.out.split("\n").find(l => l.startsWith("WROTE_PROFILE"));
if (!wroteLine) { ev("ssh-info-failed", { out_tail: sshInfo.out.slice(-500) }); process.exit(1); }
ev("worker-ssh-info-available", {
  ssh_host: wroteLine.split("host=")[1]?.split(" ")[0],
  fingerprint: wroteLine.split("fp=")[1]?.trim(),
});
saveState({ ...loadState(), sshInfoAt: new Date().toISOString() });
console.log("H3_OK");

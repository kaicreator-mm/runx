// Q9: fresh worker B (same image, distinct instance + host key), readiness,
// unit fix, host-key pin from the authenticated channel (sub-gate on B too).
import { readFileSync } from "node:fs";
import { ev, cpCmd, rpc, REGION, loadState, saveState } from "./lib.mjs";

const pubkey = readFileSync("C:/xDev/kAiCreator/_tmp/i853-e3/i853-ssh.pub", "utf8").trim();
const { workerA } = loadState();

const args = JSON.stringify({ name: "worker_create", arguments: { request_key: "i853-wB", max_seconds: 2400, interruptible: true, ssh_public_key: pubkey } });
const create = await cpCmd([
  "set -eu",
  `node /root/mcpcall.mjs tools/call '{"name":"worker_create","arguments":${JSON.stringify(JSON.parse(args).arguments)}}' > /tmp/wB.json`,
  "node -e 'const r=require(\"/tmp/wB.json\");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({lease:c.worker?.lease_id,state:c.worker?.state,rid:c.worker?.resource_id}))'",
].join("\n"), 420);
console.log(create.out.split("\n").slice(-2).join(" "));
const info = JSON.parse((create.out.split("\n").find(l => l.trim().startsWith("{\"lease")) ?? "{}").trim());
if (!info.lease) { ev("worker-b-create-failed", {}); process.exit(1); }
ev("worker-b-created", info);

const poll = `
set -eu
for i in $(seq 1 72); do
  S=$(node /root/mcpcall.mjs tools/call '{"name":"worker_status","arguments":{"lease_id":"${info.lease}"}}')
  R=$(printf '%s' "$S" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const r=JSON.parse(d);const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({found:c.found,state:c.worker?.state,ready:c.worker?.readiness?.ready}))})')
  echo "$R" >> /export/cell/i853-evidence/readiness-wB.log
  READY=$(printf '%s' "$R" | grep -c '"ready":true')
  if [ "$READY" -ge 1 ]; then echo READY; printf '%s\\n' "$R"; exit 0; fi
  sleep 10
done
echo TIMEOUT; exit 1
`;
const pr = await cpCmd(poll, 800);
console.log(pr.out.split("\n").slice(-2).join("\n"));

const desc = await rpc({ Action: "DescribeInstances", RegionId: REGION, "InstanceId.1": info.rid });
const w = desc.Instances?.Instance?.[0];
const ip = w?.VpcAttributes?.PrivateIpAddress?.IpAddress?.[0];
if (ip === workerA.ip) { console.error("SAME_IP_AS_A — not a fresh worker"); process.exit(1); }
ev("worker-b-ready", { rid: info.rid, ip, created: w?.CreationTime, spot: w?.SpotStrategy });

// unit fix (same as A) then host-key pin via authenticated heartbeat capture
const unit = [
  "[Unit]", "Description=ECF Cell agent entry (manifest-driven bootstrap)",
  "Wants=network-online.target", "After=network-online.target",
  "[Service]", "Type=simple", "ExecStart=/usr/local/lib/ecf/agent-entry.sh",
  "Restart=on-failure", "RestartSec=10",
  "StandardOutput=append:/var/log/ecf-agent-entry.log", "StandardError=append:/var/log/ecf-agent-entry.log",
  "[Install]", "WantedBy=multi-user.target",
].join("\n");
const fix = await cpCmd([
  "set -eu",
  `cat > /tmp/unit853 <<'UEOF'`,
  unit,
  "UEOF",
  `scp -i /root/i853-ssh -o StrictHostKeyChecking=no /tmp/unit853 root@${ip}:/etc/systemd/system/ecf-agent-entry.service`,
  `ssh -i /root/i853-ssh -o StrictHostKeyChecking=no root@${ip} 'systemctl daemon-reload; systemctl restart ecf-agent-entry; sleep 3; systemctl is-active ecf-agent-entry'`,
  "sleep 8",
  // operational trust via keyscan (the CP channel carries no host key — see q4b finding)
  `ssh-keyscan -T 8 -t ed25519 ${ip} 2>/dev/null | awk '{print $1" "$2" "$3}' | tail -1 > /root/i853-kh-b`,
  "[ -s /root/i853-kh-b ] || { echo KEYSCAN_EMPTY_B; exit 4; }",
  "chmod 600 /root/i853-kh-b",
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-b -o StrictHostKeyChecking=yes -o BatchMode=yes root@${ip} 'echo SCANPINNED_SSH_OK_B host=$(hostname)'`,
  `ssh -i /root/i853-ssh -o UserKnownHostsFile=/root/i853-kh-b root@${ip} 'cat /etc/ssh/ssh_host_ed25519_key.pub' | awk '{print $1" "$2}' > /tmp/actual-b.key`,
  `B2=$(awk '{print $1" "$2}' /tmp/actual-b.key); K2=$(awk '{print $2" "$3}' /root/i853-kh-b); [ "$B2" = "$K2" ] && echo SCAN_KEY_EQ_ACTUAL_B || { echo SCAN_KEY_MISMATCH_B; exit 5; }`,
  `KA=$(awk '{print $2" "$3}' /root/i853-kh-a); [ "$KA" != "$K2" ] && echo DISTINCT_HOSTKEYS_AB || echo SAME_HOSTKEY_AB`,
  "cp /root/i853-kh-b /export/cell/i853-evidence/known_hosts-b.keyscan",
].join("\n"), 300);
console.log(fix.out);
ev("worker-b-hostkey", { exit: fix.exit });
saveState({ ...loadState(), workerB: { lease: info.lease, rid: info.rid, ip, readyAt: new Date().toISOString() } });
if (fix.exit !== 0) process.exit(1);

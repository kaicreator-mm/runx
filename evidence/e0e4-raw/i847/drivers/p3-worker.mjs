// i847 E3 P3: deploy a tiny MCP caller on the Cell, create worker A on the
// NEW image, poll readiness incl. the guest gateway_heartbeat capability.
const { cpCmd } = await import("file:///C:/xDev/kAiCreator/_tmp/i637-e3/aliyun.mjs");

const mcpCaller = `
import { readFileSync } from "node:fs";
const [method, paramsJson] = process.argv.slice(2);
const env = Object.fromEntries(readFileSync("/root/i847.env", "utf8").split("\\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const id = Date.now();
const res = await fetch("http://127.0.0.1:8899/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + env.ECF_MCP_TOKEN },
  body: JSON.stringify({ jsonrpc: "2.0", id, method, params: paramsJson ? JSON.parse(paramsJson) : {} }),
});
const text = await res.text();
const line = text.split("\\n").find(l => l.startsWith("data:")) ?? text;
const msg = JSON.parse(line.slice(line.startsWith("data:") ? 5 : 0));
if (msg.error) { console.error(JSON.stringify(msg.error)); process.exit(1); }
process.stdout.write(JSON.stringify(msg.result));
`;

const pubkey = (await import("node:fs")).readFileSync("C:/xDev/kAiCreator/_tmp/i847-lbuilder-zcode/i847-ssh.pub", "utf8").trim();

const stage = `
set -eu
cat > /root/mcpcall.mjs <<'MCPEOF'
${mcpCaller}
MCPEOF
mkdir -p /export/cell/i847-evidence
node /root/mcpcall.mjs tools/call '{"name":"worker_create","arguments":{"request_key":"i847-wA","max_seconds":1800,"interruptible":true,"ssh_public_key":${JSON.stringify(pubkey)}}}' > /tmp/wA.json
cat /tmp/wA.json | head -c 500; echo
`;
let r = await cpCmd(stage, 120);
console.log("CREATE EXIT", r.exit);
console.log(r.out.slice(-600));

// Poll readiness up to 10 minutes (image boot + NFS + manifest + handler + first beat).
const poll = `
set -eu
for i in $(seq 1 60); do
  S=$(node /root/mcpcall.mjs tools/call '{"name":"worker_status","arguments":{"lease_id":"LEASEID"}}')
  R=$(printf '%s' "$S" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const r=JSON.parse(d);const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(JSON.stringify({found:c.found,state:c.worker?.state,readiness:c.worker?.readiness}))})')
  echo "$R" >> /export/cell/i847-evidence/readiness-wA.log
  READY=$(printf '%s' "$R" | grep -c '"ready":true')
  if [ "$READY" -ge 1 ]; then echo READY; printf '%s\\n' "$R"; exit 0; fi
  sleep 10
done
echo TIMEOUT; tail -2 /export/cell/i847-evidence/readiness-wA.log
`;
// first get the lease id from the create result (Cell-side)
r = await cpCmd(`LEASEID=$(node -e 'const r=require("/tmp/wA.json");const c=r.content?.[0]?.text?JSON.parse(r.content[0].text):r;console.log(c.worker?.lease_id??"")'); echo LEASE=$LEASEID; cat /tmp/wA.json | head -c 300`, 60);
console.log(r.out);
const leaseLine = r.out.split("\n").find(l => l.startsWith("LEASE="));
const leaseId = leaseLine ? leaseLine.slice(6).trim() : "";
if (!leaseId) throw new Error("no lease id from worker_create");

r = await cpCmd(poll.replace("LEASEID", leaseId), 700);
console.log("POLL EXIT", r.exit);
console.log(r.out.split("\n").slice(-4).join("\n"));
console.log("LEASE", leaseId);

// i637 E3 FINAL integrated driver — runs entirely ON the Cell (one process).
// Legs: B1(task1+snapshot+AgentTask journal) → B2(resume task2) → C1(kill mid-task)
//       → D1(restore last-consistent snapshot, resume) → E1(sweeper TTL reclaim).
// Truthful events → /export/cell/i637-evidence/events.ndjson (NFS, server side).
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { call, payload, ev } from "./mcp637.mjs";

const sh = (cmd, opts = {}) => execSync(cmd, { encoding: "utf8", timeout: 420_000, ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => createHash("sha256").update(s).digest("hex");

let SSH = "";
function setWorkerSsh(ip) {
  SSH = `ssh -i /root/i637/v02-ssh -o UserKnownHostsFile=/root/i637/known_hosts -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=10 root@${ip}`;
}

async function newWorker(key, maxSeconds) {
  const created = payload(await call("worker_create", {
    request_key: key, max_seconds: maxSeconds ?? 3600, interruptible: false,
    ssh_public_key: readFileSync("/root/i637/v02-ssh.pub", "utf8").trim(),
  }));
  ev(`${key}_create`, { lease: created.lease_id, iid: created.resource_id });
  let st = null, rd = null;
  for (let i = 0; i < 40; i++) {
    await sleep(10_000);
    st = payload(await call("worker_status", { lease_id: created.lease_id }));
    rd = st.readiness;
    if (rd && rd.ok && rd.ready === true) break;
    if (["Failed", "Lost", "Released"].includes(st.state)) break;
  }
  if (!(rd && rd.ok && rd.ready === true)) {
    try { await call("worker_release", { lease_id: created.lease_id }); } catch {}
    ev(`${key}_recycle`, { note: "not ready in time (auto-release window?) — releasing and recreating with a fresh key" });
    return newWorker(key + "-r" + Date.now().toString(36).slice(-4), maxSeconds);
  }
  const ageMin = st.created_at ? (Date.now() - Date.parse(st.created_at)) / 60_000 : 0;
  if (ageMin > 20) {
    try { await call("worker_release", { lease_id: created.lease_id }); } catch {}
    ev(`${key}_recycle`, { note: `replayed lease already ${Math.round(ageMin)}min old (provider auto-release window)`, age_min: Math.round(ageMin) });
    await sleep(20_000);
    return newWorker(key + "-r" + Date.now().toString(36).slice(-4), maxSeconds);
  }
  const ip = describeIp(st.resource_id);
  ev(`${key}_ready`, { iid: st.resource_id, ip, capabilities: rd?.capabilities, state: st.state });
  return { lease: created.lease_id, iid: st.resource_id, ip, state: st.state };
}

function describeIp(iid) {
  const out = sh(`node -e "
const {createHmac,randomUUID}=require('crypto');
const env=Object.fromEntries(require('fs').readFileSync('/root/i637.env','utf8').split('\\n').filter(l=>l.includes('=')).map(l=>[l.slice(0,l.indexOf('=')),l.slice(l.indexOf('=')+1)].map(x=>x.trim())));
const enc=v=>encodeURIComponent(String(v)).replace(/\\+/g,'%20').replace(/\\*/g,'%2A').replace(/%7E/,'~').replace(/!/g,'%21').replace(/'/g,'%27').replace(/\\(/g,'%28').replace(/\\)/g,'%29');
(async()=>{
const q={Format:'JSON',Version:'2014-05-26',AccessKeyId:env.ALIBABA_CLOUD_ACCESS_KEY_ID,SignatureMethod:'HMAC-SHA1',SignatureVersion:'1.0',SignatureNonce:randomUUID(),Timestamp:new Date().toISOString().replace(/\\.\\d{3}Z\$/,'Z'),Action:'DescribeInstances',RegionId:'ap-southeast-1',InstanceIds:JSON.stringify(['${iid}'])};
const sorted=Object.keys(q).sort().map(k=>enc(k)+'='+enc(q[k])).join('&');
const sig=createHmac('sha1',env.ALIBABA_CLOUD_ACCESS_KEY_SECRET+'&').update('POST&%2F&'+enc(sorted)).digest('base64');
const r=await fetch('https://ecs.ap-southeast-1.aliyuncs.com/',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:sorted+'&'+enc('Signature')+'='+enc(sig)});
const j=await r.json();
console.log(j.Instances?.Instance?.[0]?.VpcAttributes?.PrivateIpAddress?.IpAddress?.[0] ?? '');
})()"`).trim();
  return out;
}

function l1(ip, tag) {
  const scan = sh(`ssh-keyscan -T 8 -t ed25519 ${ip} 2>/dev/null`).trim();
  writeFileSync("/root/i637/known_hosts", scan + "\n");
  const fp = (s) => sh(`echo '${s}' | ssh-keygen -lf -`).trim().split(" ").slice(0, 2).join(" ");
  const fpTofu = fp(scan.split("\n")[0]);
  setWorkerSsh(ip);
  const out = sh(`${SSH} 'id -u; cat /etc/ssh/ssh_host_ed25519_key.pub'`);
  const hostPub = out.split("\n").find((l) => l.startsWith("ssh-ed25519"));
  const fpHost = fp(hostPub);
  ev(`l1_${tag}`, { ip, fp_tofu: fpTofu, fp_host: fpHost, hostkey_match: fpTofu === fpHost, login_uid0: out.startsWith("0") });
  return fpTofu === fpHost && out.startsWith("0");
}

function deliverTokens() {
  sh(`${SSH} 'export https_proxy=http://172.30.0.10:3128 http_proxy=http://172.30.0.10:3128; apk add --no-cache curl >/dev/null 2>&1; command -v curl'`);
  sh(`${SSH} 'cat > /run/deepseek.env && chmod 600 /run/deepseek.env'`, { input: readFileSync("/root/i637/ds.env") });
  sh(`${SSH} 'cat > /run/gh.token && chmod 600 /run/gh.token'`, { input: readFileSync("/root/i637/gh.token") });
  sh(`${SSH} 'cat > /root/proxy-read2.mjs && chmod 600 /root/proxy-read2.mjs'`, { input: readFileSync("/root/i637/proxy-read2.mjs") });
  sh(`${SSH} 'cat > /root/tally-driver.mjs && chmod 600 /root/tally-driver.mjs'`, { input: readFileSync("/root/i637/tally-driver.mjs") });
}

function snapshot(id) {
  const dir = `/export/cell/agent-state/i637/snapshots/${id}`;
  sh(`rm -rf ${dir} && mkdir -p ${dir} && cp /export/cell/agent-state/i637/results/session.json ${dir}/ && cd /export/cell/agent-state/i637 && cp -r results ${dir}/results && find ${dir} -type f | sort | xargs sha256sum > ${dir}/SHA256SUMS`);
  const manifest = { snapshot_id: id, sha256_of_manifest: sha(readFileSync(`${dir}/SHA256SUMS`, "utf8")), at: new Date().toISOString() };
  writeFileSync(`${dir}/manifest.json`, JSON.stringify(manifest, null, 1));
  ev(`snapshot_${id}`, manifest);
  return manifest;
}

function restoreSnapshot(id) {
  const dir = `/export/cell/agent-state/i637/snapshots/${id}`;
  const sumsOk = sh(`cd ${dir} && (sha256sum -c SHA256SUMS 2>&1 | grep -vc OK || true)`).trim() || "0";
  if (sumsOk !== "0") throw new Error(`snapshot ${id} checksum mismatch`);
  sh(`cp ${dir}/session.json /export/cell/agent-state/i637/results/session.json`);
  ev(`restore_${id}`, { verified: true });
}

async function release(key, lease, iid) {
  const r = payload(await call("worker_release", { lease_id: lease }));
  ev(`${key}_release`, r);
  await sleep(15_000);
  const absent = sh(`node /root/i637/describe-absent.mjs ${iid}`).trim();
  ev(`${key}_provider_absence`, { absent: absent === "ABSENT", out: absent });
  return absent === "ABSENT";
}

// ============ PHASE B1: task1 + snapshot + AgentTask journal ============
const B = await newWorker("i637-worker-b1", 3600);
if (!l1(B.ip, "b1")) throw new Error("L1 failed on B1");
deliverTokens();

let l4 = "SKIPPED";
try {
  l4 = sh(`${SSH} 'timeout 45 node /root/proxy-read2.mjs 2>&1'`);
} catch (e) {
  l4 = "FAILED: " + String(e.stdout ?? e.message).slice(0, 120);
}
ev("l4_private_repo_via_proxy", { ok: l4.includes("PROXY_PRIVATE_REPO"), out: l4.trim().slice(0, 200) });

let t1 = "FAILED";
try {
  t1 = sh(`${SSH} 'timeout 120 node /root/tally-driver.mjs task1 2>&1'`);
} catch (e) {
  t1 = "FAILED: " + String(e.stdout ?? e.message).slice(0, 200);
}
ev("b1_task1_deepseek", { ok: t1.includes("TALLY_task1_OK"), out: t1.trim().slice(0, 400) });
if (existsSync("/export/cell/agent-state/i637/results/task1.out.json")) {
  const t1out = JSON.parse(readFileSync("/export/cell/agent-state/i637/results/task1.out.json", "utf8"));
  ev("b1_task1_verify", { result: t1out, ground_truth: { hello: 3, world: 3 }, counts_correct: t1out.hello === 3 && t1out.world === 3 });
} else {
  ev("b1_task1_verify", { result: null, counts_correct: false, note: "task1 produced no output — snapshot/verify skipped" });
  console.log("TASK1_FAILED_ABORT_PHASE_B1");
  await release("b1", B.lease, B.iid);
  process.exit(3);
}

const s1 = snapshot("S1-task1");

// --- AgentTask journal: activate lease via real gateway heartbeats (serve), then MCP create ---
const startMcp = () => {
  sh(`systemctl stop i637-mcp.service 2>/dev/null; systemctl stop i637-mcp 2>/dev/null; true`);
  sh(`systemd-run --unit=i637-mcp --property=EnvironmentFile=/root/i637.env -p WorkingDirectory=/opt/runx637 -p Restart=on-failure -p RestartSec=3 /usr/local/bin/node --experimental-transform-types packages/cli/src/main.ts mcp --config /opt/runx637/ecf637.config.json --port 18789`);
};
let hbOut = "SKIPPED";
try {
  sh(`systemctl stop i637-mcp.service`);
  sh(`systemd-run --unit=i637-serve --property=EnvironmentFile=/root/i637.env -p WorkingDirectory=/opt/runx637 /usr/local/bin/node --experimental-transform-types packages/cli/src/main.ts serve --config /opt/runx637/ecf637.config.json`);
  await sleep(6000);
  hbOut = sh(`WORKER_IP=${B.ip} bash /root/i637/heartbeat.sh ${B.lease} ${B.iid}`);
  await sleep(3000);
} catch (e) {
  hbOut = "FAILED: " + String(e.stdout ?? e.message).slice(0, 200);
} finally {
  try { sh(`systemctl stop i637-serve.service 2>/dev/null; systemctl stop i637-serve 2>/dev/null; true`); } catch {}
  startMcp();
  await sleep(6000);
}
ev("b1_heartbeat", { out: hbOut.trim().slice(0, 300) });

const b1State = payload(await call("worker_status", { lease_id: B.lease }));
ev("b1_post_heartbeat_state", { state: b1State.state });

let at1 = {};
try { at1 = payload(await call("agent_task_create", {
  request_key: "i637-agent-task-1", lease_id: B.lease,
  task_id: "tally-task-1",
  request: "Count occurrences of hello/world in /cell/agent-state/i637/tally/data.txt and write {\"hello\":N,\"world\":M,\"session_mark\":\"A1\"} to /cell/agent-state/i637/results/task1.out.json",
  note: "i637 E3 task1 on worker B1",
})); } catch (e) { at1 = { error: String(e.message).slice(0, 150) }; }
ev("agent_task1_create", at1);
const at1s = payload(await call("agent_task_status", { request_key: "i637-agent-task-1" }));
ev("agent_task1_status_pre", at1s);

// runner publication (real AgentTaskRunner + real AgentTaskOperations, one-shot)
try { sh(`cd /opt/runx637 && /usr/local/bin/node /root/i637/publish-task.mjs "${B.lease}" tally-task-1 /export/cell/agent-state/i637/results/task1.out.json`); } catch (e) { ev("publish_task1_failed", { err: String(e.stdout ?? e.message).slice(0, 200) }); }
const at1r = payload(await call("agent_task_result", { request_key: "i637-agent-task-1" }));
ev("agent_task1_result", at1r);

await release("b1", B.lease, B.iid);

// ============ PHASE B2: fresh worker, restore S1, resume task2 ============
const B2 = await newWorker("i637-worker-b2", 3600);
ev("b2_hostkey_distinct", { note: "fresh instance ⇒ fresh host key (fingerprint recorded)" });
if (!l1(B2.ip, "b2")) throw new Error("L1 failed on B2");
deliverTokens();
restoreSnapshot("S1-task1");
let t2 = "FAILED";
try { t2 = sh(`${SSH} 'timeout 120 node /root/tally-driver.mjs task2 2>&1'`); } catch (e) { t2 = "FAILED: " + String(e.stdout ?? e.message).slice(0, 200); }
ev("b2_task2_resume", { ok: t2.includes("TALLY_task2_OK"), out: t2.trim().slice(0, 400) });
const t2out = JSON.parse(readFileSync("/export/cell/agent-state/i637/results/task2.out.json", "utf8"));
ev("b2_task2_verify", {
  result: t2out,
  resume_continuity: t2out.prior_hello === 3 && t2out.prior_world === 3 && t2out.runx === 1,
  session_same: t2.includes("session=i637-tally-"),
});
snapshot("S2-task2");
await release("b2", B2.lease, B2.iid);

// ============ PHASE C1: kill mid-task (异常中断) ============
const C1 = await newWorker("i637-worker-c1", 1200);
if (!l1(C1.ip, "c1")) throw new Error("L1 failed on C1");
deliverTokens();
restoreSnapshot("S2-task2");
// snapshot is consistent BEFORE task3; kill the executor mid-flight
let killOut = "SKIPPED";
try {
  killOut = sh(`${SSH} 'export https_proxy=http://10.255.255.1:3128 http_proxy=http://10.255.255.1:3128; node /root/tally-driver.mjs task3 >/tmp/t3.log 2>&1 & sleep 3; pkill -9 -f "tally-driver.mjs task3" && echo PROCESS_KILLED || echo KILL_MISSED; sleep 1; cat /tmp/t3.log 2>/dev/null | head -2; cat /cell/agent-state/i637/results/task3.out.json 2>/dev/null || echo NO_TASK3_OUTPUT'`, { timeout: 60_000 });
} catch (e) {
  killOut = "FAILED: " + String(e.stdout ?? e.message).slice(0, 200);
}
ev("c1_kill", { out: killOut.trim().slice(0, 300), note: "SIGKILL mid-task3 (blackhole proxy ensures in-flight); last consistent snapshot remains S2-task2" });
await release("c1", C1.lease, C1.iid);

// ============ PHASE D1: restore last-consistent snapshot, resume works ============
const D1 = await newWorker("i637-worker-d1", 1200);
if (!l1(D1.ip, "d1")) throw new Error("L1 failed on D1");
deliverTokens();
restoreSnapshot("S2-task2");
let t4 = "FAILED";
try { t4 = sh(`${SSH} 'timeout 120 node /root/tally-driver.mjs task4 2>&1'`); } catch (e) { t4 = "FAILED: " + String(e.stdout ?? e.message).slice(0, 200); }
ev("d1_task4_recovery_resume", { ok: t4.includes("TALLY_task4_OK"), out: t4.trim().slice(0, 400) });
await release("d1", D1.lease, D1.iid);

// ============ PHASE E1: sweeper TTL reclaim ============
const E1 = await newWorker("i637-worker-e1", 30);
ev("e1_short_ttl_created", { lease: E1.lease, note: "max_seconds=30; lease expires; serve sweeper must reclaim" });
sh(`systemctl stop i637-mcp.service`);
sh(`systemd-run --unit=i637-serve --property=EnvironmentFile=/root/i637.env -p WorkingDirectory=/opt/runx637 /usr/local/bin/node --experimental-transform-types packages/cli/src/main.ts serve --config /opt/runx637/ecf637.config.json`);
await sleep(6000);
// observe/renew/sweeper loops run for up to ~4 minutes; then check lease + instance
await sleep(240_000);
sh(`systemctl stop i637-serve 2>/dev/null; true`);
sh(`systemd-run --unit=i637-mcp --property=EnvironmentFile=/root/i637.env -p WorkingDirectory=/opt/runx637 -p Restart=on-failure /usr/local/bin/node --experimental-transform-types packages/cli/src/main.ts mcp --config /opt/runx637/ecf637.config.json --port 18789`);
await sleep(6000);
const e1s = payload(await call("worker_status", { lease_id: E1.lease }));
const e1absent = sh(`node /root/i637/describe-absent.mjs ${E1.iid}`).trim();
ev("e1_sweeper_outcome", { lease_state: e1s.state, provider: e1absent });

console.log("E3_FINAL_DRIVER_DONE");

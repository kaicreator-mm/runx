// r3b-live (attempt 5): MCP create + LIVE NFS telemetry during the builder boot.
// Cell-side poller snapshots agent-boot manifest+ack files every 10s into a log;
// external census continues; waits for the op_id-matched final JSON.
import { ev, cpCmd, rpc, loadState, REGION, CELL } from "./lib.mjs";

const st = loadState();
if (!st.mcpToken || !st.requestKey) throw new Error("run r1/r2 first");

// ---- stage the official-SDK MCP client (r2's rm -rf wipes the deployed tree) ----
const sdkClient = `import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const env = Object.fromEntries(readFileSync("/root/i863.env", "utf8").split("\\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const t = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:8899/mcp"), { requestInit: { headers: { authorization: "Bearer " + env.ECF_MCP_TOKEN } } });
const c = new Client({ name: "r863-sdk-client", version: "1.0.0" });
await c.connect(t);
const init = c.getServerVersion();
const tools = await c.listTools();
console.log(JSON.stringify({ serverInfo: init, tools: tools.tools.map(x => x.name).sort() }));
const [method, argsJson] = process.argv.slice(2);
if (method) {
  const res = await c.callTool({ name: method, arguments: argsJson ? JSON.parse(argsJson) : {} });
  console.log("TOOL_RESULT " + JSON.stringify(res).slice(0, 8000));
}
await c.close();
process.exit(0);`;
const stage = await cpCmd([
  "set -eu",
  `cat > /opt/runx863/packages/mcp/i863-mcpclient.mjs <<'MCPEOF'\n${sdkClient}\nMCPEOF`,
  "chmod 700 /opt/runx863/packages/mcp/i863-mcpclient.mjs",
  "cd /opt/runx863",
  "node /opt/runx863/packages/mcp/i863-mcpclient.mjs > /tmp/init-tools2.json 2>/tmp/init-tools2.err && echo SDK_CLIENT_OK",
].join("\n"), 240);
ev("mcp-client-restaged", { exit: stage.exit });
if (stage.exit !== 0) { console.error(stage.out.slice(-400)); process.exit(1); }

// ---- MCP create (official SDK client, one-time approved key) ----
const createArgs = JSON.stringify({
  request_key: st.requestKey,
  build_kind: "qualified_build",
  image_name: "runx863-qualified-r1",
  base_revision_id: null,
});
const create = await cpCmd([
  "set -eu",
  "cd /opt/runx863",
  `node /opt/runx863/packages/mcp/i863-mcpclient.mjs image_build_create '${createArgs}' > /tmp/ibc2.json 2>/tmp/ibc2.err && echo CREATE_OK || { cat /tmp/ibc2.err >&2; exit 4; }`,
  "grep TOOL_RESULT /tmp/ibc2.json | head -c 700",
].join("\n"), 120);
ev("image-build-create", { exit: create.exit });
if (create.exit !== 0) { console.error(create.out.slice(-300)); process.exit(1); }
const resLine = create.out.split("\n").find((l) => l.startsWith("TOOL_RESULT "));
const claim = JSON.parse(resLine.slice("TOOL_RESULT ".length));
const opId = claim.content?.[0]?.text ? JSON.parse(claim.content[0].text).operation?.op_id : claim.operation?.op_id;
if (!opId) { console.error("NO_OP_ID"); process.exit(1); }
ev("op-id", { opId });

// ---- cell-side live NFS + MCP status poller (detached) ----
const poller = `import { readFileSync, appendFileSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
const env = Object.fromEntries(readFileSync("/root/i863.env", "utf8").split("\\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const LOG = "/export/cell/i863-r9-evidence/live-poll.log";
const app = (s) => appendFileSync(LOG, s + "\\n");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function call(name, args) {
  const t = new StreamableHTTPClientTransport(new URL("http://127.0.0.1:8899/mcp"), { requestInit: { headers: { authorization: "Bearer " + env.ECF_MCP_TOKEN } } });
  const c = new Client({ name: "r863-poll2", version: "1.0.0" });
  await c.connect(t);
  const res = await c.callTool({ name, arguments: args });
  await c.close();
  return JSON.parse(res.content[0].text);
}
let lastStatus = "";
for (let i = 0; i < 130; i++) {
  try {
    const m = execSync("ls /export/cell/agent-boot/ 2>/dev/null | grep -E '^i-t4n' | tail -3").toString().trim();
    const ackDir = execSync("ls /export/cell/agent-boot/ack/ 2>/dev/null").toString().trim();
    let acks = "";
    for (const f of ackDir.split("\\n").filter(Boolean)) {
      acks += "\\nACK " + f + " :: " + execSync("cat /export/cell/agent-boot/ack/" + f).toString().trim().slice(0, 400);
    }
    let leaseState = "";
    try {
      const newest = execSync("ls -t /export/cell/agent-boot/i-t4n*.json 2>/dev/null | head -1").toString().trim();
      if (newest) {
        const iid = newest.split("/").pop().replace(".json", "");
        const ls = execSync('/usr/bin/sqlite3 "file:/opt/runx863/i863.sqlite?immutable=1" "select state||\\'@\\'||created_at from leases where resource_id=\\'' + iid + '\\';"').toString().trim();
        const ag = execSync('/usr/bin/sqlite3 "file:/opt/runx863/i863.sqlite?immutable=1" "select last_seen||\\'/\\'||state from agents where agent_id=\\'iid-' + iid + '\\';"').toString().trim();
        leaseState = ls + " agent=" + ag;
      }
    } catch (e2) { leaseState = "q_err"; }
    app(JSON.stringify({ t: new Date().toISOString(), manifests: m, lease_state: leaseState, acks }));
  } catch (e) { app(JSON.stringify({ t: new Date().toISOString(), poll_err: String(e).slice(0, 120) })); }
  try {
    const s = await call("image_build_status", { request_key: ${JSON.stringify(st.requestKey)} });
    const snap = JSON.stringify({ t: new Date().toISOString(), status: s.operation?.status, error: s.operation?.error, output: s.operation?.output });
    if (snap !== lastStatus) { app("STATUS " + snap); lastStatus = snap; console.log(snap); }
    const stt = s.operation?.status;
    if (stt === "SUCCEEDED" || stt === "FAILED" || stt === "OUTCOME_UNKNOWN") {
      writeFileSync("/export/cell/i863-r9-evidence/image-build-final.json", JSON.stringify(s.operation, null, 1));
      break;
    }
  } catch (e) { app(JSON.stringify({ t: new Date().toISOString(), mcp_err: String(e).slice(0, 120) })); }
  await sleep(10000);
}`;
const startPoller = await cpCmd([
  "set -eu",
  `cat > /opt/runx863/packages/mcp/i863-poll2.mjs <<'POLLEOF'\n${poller}\nPOLLEOF`,
  "chmod 700 /opt/runx863/packages/mcp/i863-poll2.mjs",
  "setsid nohup node /opt/runx863/packages/mcp/i863-poll2.mjs >/tmp/i863-poll2.out 2>&1 < /dev/null &",
  "echo $! > /tmp/i863-poll2.pid",
  "sleep 2",
  "kill -0 $(cat /tmp/i863-poll2.pid) 2>/dev/null && echo POLLER_ALIVE || { echo POLLER_DEAD; cat /tmp/i863-poll2.out; exit 6; }",
].join("\n"), 60);
ev("poller-started", { exit: startPoller.exit });
if (startPoller.exit !== 0) { console.error(startPoller.out.slice(-300)); process.exit(1); }

// ---- external census + wait for op-matched final ----
const sleepLocal = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = Date.now() + 45 * 60 * 1000;
let finalJson = null;
let seen = new Map();
while (Date.now() < deadline) {
  try {
    const inst = await rpc({ Action: "DescribeInstances", RegionId: REGION, PageSize: 100, PageNumber: 1 });
    const others = (inst.Instances?.Instance ?? []).filter((x) => x.InstanceId !== CELL);
    const current = new Set(others.map((x) => x.InstanceId));
    for (const x of others) {
      if (seen.get(x.InstanceId) !== x.Status) {
        ev("provider-census", { id: x.InstanceId, status: x.Status, type: x.InstanceType, zone: x.ZoneId });
        seen.set(x.InstanceId, x.Status);
      }
    }
    for (const [id, s] of seen.entries()) {
      if (!current.has(id) && s !== "ABSENT") { ev("provider-census", { id, status: "ABSENT" }); seen.set(id, "ABSENT"); }
    }
  } catch (e) { ev("census-error", { msg: String(e.message).slice(0, 140) }); }
  try {
    const chk = await cpCmd([
      "set -eu",
      "test -f /export/cell/i863-r9-evidence/image-build-final.json && cat /export/cell/i863-r9-evidence/image-build-final.json || echo NOT_DONE",
    ].join("\n"), 45);
    if (chk.exit === 0 && !chk.out.includes("NOT_DONE")) {
      const parsed = JSON.parse(chk.out);
      if (parsed.op_id === opId) { finalJson = parsed; break; }
    }
  } catch { /* keep polling */ }
  await sleepLocal(30000);
}
if (!finalJson) { console.error("WATCH_TIMEOUT_45MIN"); process.exit(2); }
ev("image-build-final", finalJson);
console.log("FINAL_STATUS", finalJson.status);

// pull the live poll log now (before teardown)
const pull = await cpCmd("cat /export/cell/i863-r9-evidence/live-poll.log | head -c 6000", 60);
console.log("LIVE_POLL_TAIL:\n" + pull.out.split("\n").slice(-14).join("\n"));
ev("live-poll-pulled", { exit: pull.exit });
if (finalJson.status !== "SUCCEEDED") {
  console.error("BUILD_NOT_SUCCEEDED — STOP; reconcile provider identity; never repeat CreateImage");
  process.exit(3);
}
const imageId = finalJson.output?.image_id;
if (imageId) {
  const img = await rpc({ Action: "DescribeImages", RegionId: REGION, ImageId: imageId });
  const i0 = img.Images?.Image?.[0];
  ev("provider-image-readback", i0 ? { id: i0.ImageId, name: i0.ImageName, status: i0.Status, size_gib: i0.Size, arch: i0.Architecture } : { missing: true });
}
const st2 = { ...loadState(), imageId, revisionId: finalJson.output?.revision_id ?? null };
const { saveState } = await import("./lib.mjs");
saveState(st2);
console.log("R3B_LIVE_OK");

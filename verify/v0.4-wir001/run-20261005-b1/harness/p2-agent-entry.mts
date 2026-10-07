/**
 * WIR001-P2/F3/F4/N2 legacy agent process entry (harness, public-safe).
 *
 * A fixed-pool LEGACY agent on the assembled build: AgentLoop + JobRunner +
 * ProcessRuntime with the WIR001 revisionLane resolver WIRED (proving the lane
 * stays inert for prebuilt Jobs, WIR001-K6/F4). This agent NEVER polls
 * /v1/agent/environment/* (N2: legacy agents receive only Job work; it has no
 * gated-OCI capability and no EnvironmentRunner).
 */
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const root = process.env.WIR001_ROOT;
if (root == null || root === "") throw new Error("WIR001_ROOT is required");
const requireFromRoot = createRequire(pathToFileURL(path.join(root, "package.json")).href);
const contracts = await import(pathToFileURL(path.join(root, "packages/contracts/src/index.ts")).href);
const { signAgentToken } = contracts;
const nodeAgent = await import(pathToFileURL(path.join(root, "packages/node-agent/src/main.ts")).href);
const { AgentLoop } = await import(pathToFileURL(path.join(root, "packages/node-agent/src/agent.ts")).href);
const { JobRunner } = await import(pathToFileURL(path.join(root, "packages/node-agent/src/runner.ts")).href);
const { ProcessRuntime } = await import(pathToFileURL(path.join(root, "packages/node-agent/src/runtime.ts")).href);
const { HttpControlPlaneClient } = await import(pathToFileURL(path.join(root, "packages/node-agent/src/client.ts")).href);
const { LocalReaper } = await import(pathToFileURL(path.join(root, "packages/node-agent/src/reaper.ts")).href);
// The CLI agent path installs this process-wide fetch workaround before
// delegating (agent.ts W1: log body shape vs the CP bare-array endpoint).
const { logFixingFetch } = await import(pathToFileURL(path.join(root, "packages/cli/src/workarounds.ts")).href);

const cpUrl = process.env.WIR001_CP_URL;
const agentSecret = process.env.WIR001_AGENT_SECRET;
if (cpUrl == null || agentSecret == null) throw new Error("WIR001_CP_URL/WIR001_AGENT_SECRET required");

const NODE_ID = process.env.WIR001_NODE_ID ?? "wir001-p2-node";
const AGENT_ID = "wir001-p2-legacy-agent";
const token = signAgentToken({ agent_id: AGENT_ID, lease_id: NODE_ID, epoch: 1 }, agentSecret);

// Register this machine as a fixed pool node through the public CP API.
const reg = await fetch(`${cpUrl}/v1/pool/nodes`, {
  method: "POST",
  headers: { authorization: `Bearer ${process.env.WIR001_ADMIN_TOKEN}`, "content-type": "application/json" },
  body: JSON.stringify({
    node_id: NODE_ID,
    name: "wir001 p2 legacy node",
    arch: "x86_64",
    isolation: "trusted_pool",
    cpu_total: 4,
    memory_gib_total: 8,
    region: "fake-east",
  }),
});
if (!reg.ok) throw new Error(`pool node registration failed: ${reg.status} ${await reg.text()}`);

const workDir = path.join(tmpdir(), `wir001-p2-agent-${Date.now()}`);
mkdirSync(workDir, { recursive: true });
const cfg = {
  control_plane_url: cpUrl,
  agent_token: token,
  agent_id: AGENT_ID,
  role: "pool",
  epoch: 1,
  lease_id: NODE_ID,
  heartbeat_interval_seconds: 1,
  heartbeat_jitter_seconds: 0,
  missed_heartbeat_limit: 120,
  work_dir: workDir,
  runtime_backend: "process",
  internal_cidrs: [],
  log_flush_ms: 50,
  log_chunk_max_bytes: 4096,
} as const;

const client = new HttpControlPlaneClient(cpUrl, token, { fetchImpl: logFixingFetch() });
const runtime = new ProcessRuntime();
const runner = new JobRunner(client, runtime, nodeAgent.createFsStorage(path.join(workDir, "storage")), null, cfg, {
  networkReportIntervalMs: 60_000,
  // WIR001: the revision-backed lane resolver is wired; assignments without
  // the RT003 projection (every prebuilt Job) keep the legacy path.
  revisionLane: nodeAgent.revisionBackedJobLane(),
});
const reaper = new LocalReaper({
  missedHeartbeatLimit: 120,
  killJob: (reason) => runner.abortCurrent(`local reaper: ${reason}`),
  cleanup: async () => {
    await runtime.cleanup();
  },
  exitFn: () => undefined,
});
const loop = new AgentLoop(client, runner, reaper, cfg, {
  exitFn: () => undefined,
  random: () => 0,
  resources: () => ({ cpu_free: 4, memory_free_gib: 8, disk_free_gib: 10 }),
  warn: () => undefined,
});
await loop.start();

console.log(JSON.stringify({ role: "legacy-agent", pid: process.pid, agent_id: AGENT_ID, node_id: NODE_ID, cpUrl, revisionLane: "wired", gatedOci: false }));

process.on("SIGTERM", () => {
  void loop.stop().then(() => process.exit(0));
});

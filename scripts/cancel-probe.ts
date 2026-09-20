// Probe: cancel a job while it is in Acquiring state (assigned, not yet Running).
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync, mkdirSync } from "node:fs";

const CP = "http://127.0.0.1:8787";
const children: ChildProcess[] = [];
function bg(args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
  const c = spawn("node", args, { env: { ...process.env, ECF_AGENT_SECRET: "probe-secret", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  c.stderr?.on("data", (d) => console.error("[bg]", String(d).slice(0, 160)));
  children.push(c);
  return c;
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function stateOf(jobId: string): Promise<string> {
  const r = await fetch(`${CP}/v1/jobs/${jobId}`);
  const j = (await r.json()) as { job?: { state?: string } };
  return j.job?.state ?? "?";
}

rmSync(".ecf-probe", { recursive: true, force: true });
mkdirSync(".ecf-probe/storage", { recursive: true });
bg(["packages/cli/src/main.ts", "serve", "--dev"], { ECF_DB_PATH: ".ecf-probe/ecf.sqlite", ECF_STORAGE_ROOT: ".ecf-probe/storage" });
for (let i = 0; i < 40; i++) { if ((await fetch(`${CP}/v1/health`).catch(() => undefined))?.ok) break; await wait(500); }
await fetch(`${CP}/v1/pool/nodes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ node_id: "probe-node", arch: "x86_64", cpu_total: 4, memory_gib_total: 8, region: "fake-east" }) });
bg(["packages/cli/src/main.ts", "agent-boot", "--node-id", "probe-node", "--agent-id", "probe-agent", "--epoch", "1", "--run"], { ECF_CONTROL_PLANE_URL: CP, ECF_WORK_DIR: ".ecf-probe/agent", ECF_HEARTBEAT_INTERVAL_SECONDS: "1" });
await wait(4000);

const spec = {
  job: { idempotency_key: "cancel-probe-1" },
  compute: { cpu: 1, memory_gib: 1, max_seconds: 600, interruptible: true },
  runtime: { image: "x", digest: `sha256:${"0".repeat(64)}` },
  execution: { command: ["node", "-e", "setTimeout(()=>{},300000)"], timeout_seconds: 400, side_effects: "none" },
};
const sleeper = { ...spec, job: { idempotency_key: "occupy-1" }, compute: { cpu: 4, memory_gib: 1, max_seconds: 120, interruptible: true }, execution: { command: ["node", "-e", "setTimeout(()=>{},60000)"], timeout_seconds: 90, side_effects: "none" } };
await fetch(`${CP}/v1/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sleeper) });
await wait(5000); // agent busy now
const resp = await fetch(`${CP}/v1/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(spec) });
const created = (await resp.json()) as { job: { job_id: string } };
const jobId = created.job.job_id;
console.log("submitted", jobId);

// cancel as soon as the job hits Acquiring (or Running)
let cancelledAt = "";
for (let i = 0; i < 40; i++) {
  const s = await stateOf(jobId);
  console.log(`t+${i}s state=${s}${cancelledAt ? " (cancel requested at " + cancelledAt + ")" : ""}`);
  if (!cancelledAt && (s === "Acquiring" || s === "Running")) {
    const cr = await fetch(`${CP}/v1/jobs/${jobId}/cancel`, { method: "POST" });
    cancelledAt = `${s}@t+${i}s (cancel api=${cr.status})`;
    console.log(">>> cancel issued:", cancelledAt);
  }
  if (s === "Cancelled" || s === "Interrupted") break;
  await wait(1000);
}
console.log("FINAL:", await stateOf(jobId));
for (const c of children) { try { c.kill("SIGKILL"); } catch { /* ignore */ } }

// Probe v3: cancel through the ADMIN backend (not the CP API directly).
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync, mkdirSync } from "node:fs";

const CP = "http://127.0.0.1:8787";
const ADMIN = "http://127.0.0.1:8788";
const PW = "admin-dev-123";
const children: ChildProcess[] = [];
function bg(args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
  const c = spawn("node", args, { env: { ...process.env, ECF_AGENT_SECRET: "probe-secret", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  c.stderr?.on("data", (d) => console.error("[bg]", String(d).slice(0, 160)));
  children.push(c);
  return c;
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

rmSync(".ecf-probe", { recursive: true, force: true });
mkdirSync(".ecf-probe/storage", { recursive: true });
bg(["packages/cli/src/main.ts", "serve", "--dev"], { ECF_DB_PATH: ".ecf-probe/ecf.sqlite", ECF_STORAGE_ROOT: ".ecf-probe/storage" });
for (let i = 0; i < 40; i++) { if ((await fetch(`${CP}/v1/health`).catch(() => undefined))?.ok) break; await wait(500); }
await fetch(`${CP}/v1/pool/nodes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ node_id: "probe-node", arch: "x86_64", cpu_total: 4, memory_gib_total: 8, region: "fake-east" }) });
bg(["packages/cli/src/main.ts", "agent-boot", "--node-id", "probe-node", "--agent-id", "probe-agent", "--epoch", "1", "--run"], { ECF_CONTROL_PLANE_URL: CP, ECF_WORK_DIR: ".ecf-probe/agent", ECF_HEARTBEAT_INTERVAL_SECONDS: "1" });
bg(["packages/cli/src/main.ts", "admin"], { ECF_ADMIN_BOOTSTRAP_PASSWORD: PW, ECF_ADMIN_DB: ".ecf-probe/admin.sqlite", ECF_CP_URL: CP });
for (let i = 0; i < 40; i++) { if ((await fetch(`${ADMIN}/login`).catch(() => undefined))?.ok) break; await wait(500); }

// login + csrf
const jar = new Map<string, string>();
async function jf(url: string, opts: RequestInit = {}): Promise<Response> {
  const headers = new Headers(opts.headers);
  const cookie = [...jar.entries()].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
  if (cookie) headers.set("cookie", cookie);
  const resp = await fetch(url, { ...opts, headers });
  const sc = resp.headers.get("set-cookie") ?? "";
  const m = /^([^=]+)=([^;]*)/.exec(sc);
  if (m && m[1]) jar.set(m[1], decodeURIComponent(m[2] ?? ""));
  return resp;
}
await jf(`${ADMIN}/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ username: "admin", password: PW }), redirect: "manual" });
const usersPage = await (await jf(`${ADMIN}/users`)).text();
const csrf = /name="_csrf" value="([^"]+)"/.exec(usersPage)?.[1] ?? "";
console.log("csrf:", csrf.length, "chars");

// occupy pool fully so the cancel target stays Acquiring (pending)
const mk = (key: string, cpu: number, secs: number) => ({
  job: { idempotency_key: key },
  compute: { cpu, memory_gib: 1, max_seconds: secs + 60, interruptible: true },
  runtime: { image: "x", digest: `sha256:${"0".repeat(64)}` },
  execution: { command: ["node", "-e", `setTimeout(()=>{},${secs * 1000})`], timeout_seconds: secs + 30, side_effects: "none" },
});
await fetch(`${CP}/v1/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(mk("occupy", 4, 120)) });
await wait(5000);
const submit = await jf(`${ADMIN}/jobs`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ _csrf: csrf, spec: JSON.stringify(mk("cancel-via-admin", 1, 300)) }),
  redirect: "manual",
});
const jobId = decodeURIComponent((submit.headers.get("location") ?? "").split("/jobs/")[1] ?? "");
console.log("submitted via admin:", jobId, "submit status:", submit.status);

const cancel = await jf(`${ADMIN}/jobs/${jobId}/cancel`, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ _csrf: csrf }),
  redirect: "manual",
});
console.log("admin cancel POST:", cancel.status);

for (let i = 0; i < 15; i++) {
  const r = await fetch(`${CP}/v1/jobs/${jobId}`);
  const j = (await r.json()) as { job?: { state?: string; cancel_requested?: boolean } };
  console.log(`t+${i}s state=${j.job?.state} flag=${j.job?.cancel_requested}`);
  if (j.job?.state === "Cancelled") break;
  await wait(1000);
}
for (const c of children) { try { c.kill("SIGKILL"); } catch { /* ignore */ } }

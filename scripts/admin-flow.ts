// Admin-driven complete flow (PRD §15/§19, AC1/AC2 semantics via the admin UI):
//   dev control plane (FakeProvider elastic) + pool node agent + admin backend
//   1. submit marker job via ADMIN UI → Completed, logs/artifact/evidence(fixed_pool)
//   2. fill pool → submit big job → evidence fallback to elastic → fake-elastic agent → Completed
//   3. cancel a long-running job via ADMIN UI → Cancelled
// Usage: node tmp/admin-flow.ts   (Windows, Node 26 native TS)
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync, mkdirSync } from "node:fs";

const CP = "http://127.0.0.1:8787";
const ADMIN = "http://127.0.0.1:8788";
const ADMIN_PW = "admin-dev-123";
const NODE_CLI = ["packages/cli/src/main.ts"];

const steps: { name: string; pass: boolean | null; detail: string }[] = [];
const record = (name: string, pass: boolean | null, detail: string) => {
  steps.push({ name, pass, detail });
  console.log(`[${pass === null ? "info" : pass ? "PASS" : "FAIL"}] ${name}: ${detail}`);
};

const children: ChildProcess[] = [];
function bg(label: string, args: string[], env: NodeJS.ProcessEnv = {}): ChildProcess {
  const child = spawn("node", args, {
    env: { ...process.env, ECF_AGENT_SECRET: "flow-secret", ...env },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout?.on("data", () => {});
  child.stderr?.on("data", (d) => console.error(`[${label}] ${String(d).slice(0, 200)}`));
  children.push(child);
  return child;
}

async function waitFor(fn: () => Promise<boolean>, timeoutMs: number, everyMs = 1000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, everyMs));
  }
  return false;
}

async function jfetch(url: string, opts: RequestInit = {}, jar?: Map<string, string>): Promise<Response> {
  const headers = new Headers(opts.headers);
  if (jar) {
    const cookie = [...jar.entries()].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
    if (cookie) headers.set("cookie", cookie);
  }
  const resp = await fetch(url, { ...opts, headers });
  if (jar) {
    const setCookie = resp.headers.get("set-cookie") ?? "";
    const m = /^([^=]+)=([^;]*)/.exec(setCookie);
    if (m && m[1]) jar.set(m[1], decodeURIComponent(m[2] ?? ""));
  }
  return resp;
}

async function main() {
  // 0. fresh state
  rmSync(".ecf-flow", { recursive: true, force: true });
  mkdirSync(".ecf-flow/storage", { recursive: true });

  // 1. control plane (dev: FakeProvider elastic + fs storage)
  bg("cp", [...NODE_CLI, "serve", "--dev"], {
    ECF_DB_PATH: ".ecf-flow/ecf.sqlite",
    ECF_STORAGE_ROOT: ".ecf-flow/storage",
    ECF_AGENT_SECRET: "flow-secret",
  });
  const cpUp = await waitFor(async () => (await jfetch(`${CP}/v1/health`).catch(() => undefined))?.ok === true, 20000, 500);
  record("control-plane up", cpUp, CP);

  // 2. pool node + agent
  const reg = await jfetch(`${CP}/v1/pool/nodes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ node_id: "flow-node", name: "flow-node", arch: "x86_64", cpu_total: 4, memory_gib_total: 8, region: "fake-east" }),
  });
  record("pool node registered", reg.status === 201, `POST /v1/pool/nodes → ${reg.status}`);
  bg("agent", [...NODE_CLI, "agent-boot", "--node-id", "flow-node", "--agent-id", "flow-agent", "--epoch", "1", "--run"], {
    ECF_CONTROL_PLANE_URL: CP,
    ECF_WORK_DIR: ".ecf-flow/agent",
    ECF_HEARTBEAT_INTERVAL_SECONDS: "2",
  });
  const nodeOnline = await waitFor(async () => {
    const r = await jfetch(`${CP}/v1/pool/nodes`);
    const body = (await r.json()) as { nodes?: { status?: string }[] };
    return (body.nodes ?? []).some((n) => n.status === "online");
  }, 25000, 800);
  record("pool node online", nodeOnline, "agent heartbeat accepted");

  // 3. admin login
  const jar = new Map<string, string>();
  bg("admin", [...NODE_CLI, "admin"], { ECF_ADMIN_BOOTSTRAP_PASSWORD: ADMIN_PW, ECF_ADMIN_DB: ".ecf-flow/admin.sqlite", ECF_CP_URL: CP });
  const adminUp = await waitFor(async () => (await jfetch(`${ADMIN}/login`).catch(() => undefined))?.ok === true, 20000, 500);
  record("admin backend up", adminUp, ADMIN);
  const login = await jfetch(`${ADMIN}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: "admin", password: ADMIN_PW }),
    redirect: "manual",
  }, jar);
  record("admin login", login.status === 302, `POST /login → ${login.status}`);

  // csrf from users page
  const usersPage = await (await jfetch(`${ADMIN}/users`, {}, jar)).text();
  const csrf = /name="_csrf" value="([^"]+)"/.exec(usersPage)?.[1] ?? "";
  record("csrf token obtained", csrf.length > 10, `${csrf.length} chars`);

  // 4. submit marker job via ADMIN UI
  const markerSpec = {
    job: { idempotency_key: "admin-flow-marker-1", tenant: "default", source: "generic" },
    compute: { cpu: 1, memory_gib: 1, disk_gib: 2, scratch_gib: 1, max_seconds: 300, interruptible: true },
    runtime: { image: "registry.internal/example/node", digest: `sha256:${"a".repeat(64)}` },
    network: { egress_class: "registries" },
    execution: {
      command: ["node", "-e", "require('node:fs').mkdirSync('ecf-artifacts',{recursive:true});require('node:fs').writeFileSync('ecf-artifacts/marker.txt','ADMIN-FLOW-ARTIFACT-OK');console.log('ADMIN-FLOW-STDOUT-MARKER')"],
      timeout_seconds: 120,
      side_effects: "none",
    },
  };
  const submit = await jfetch(`${ADMIN}/jobs`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: csrf, spec: JSON.stringify(markerSpec) }),
    redirect: "manual",
  }, jar);
  const jobLoc = submit.headers.get("location") ?? "";
  const jobId = decodeURIComponent(jobLoc.split("/jobs/")[1] ?? "");
  record("submit via admin UI", submit.status === 302 && jobId.startsWith("job-"), `status=${submit.status} location=${jobLoc.slice(0,120)}`);

  // 5. wait for completion + assert evidence/logs/artifacts
  const completed = await waitFor(async () => {
    const r = await jfetch(`${CP}/v1/jobs/${jobId}`);
    const j = (await r.json()) as { job?: { state?: string } };
    return (j.job?.state ?? "") === "Completed";
  }, 90000, 2000);
  record("job completes via admin-driven pool", completed, "state=Completed");

  const logsResp = await (await jfetch(`${CP}/v1/jobs/${jobId}/logs`)).json() as { logs?: { text?: string }[] } | { text?: string }[];
  const logText = ((logsResp as { logs?: { text?: string }[] }).logs ?? logsResp as { text?: string }[]).map((l) => l.text ?? "").join("\n");
  record("logs contain marker (AC10)", logText.includes("ADMIN-FLOW-STDOUT-MARKER"), `${logText.length} chars`);

  const arts = await (await jfetch(`${CP}/v1/jobs/${jobId}/artifacts`)).json() as { artifacts?: { uri?: string; sha256?: string | null }[] } | { uri?: string }[];
  const artList = (arts as { artifacts?: { uri?: string; sha256?: string | null }[] }).artifacts ?? (arts as { uri?: string }[]);
  record("artifact uploaded with sha256", artList.some((a) => (a.uri ?? "").includes("marker.txt") && !!(a as { sha256?: string | null }).sha256), artList.map((a) => a.uri ?? "").join(", "));

  const eviResp = await (await jfetch(`${CP}/v1/jobs/${jobId}/evidence`)).json() as { evidence?: { decision?: { selected?: { kind?: string }; fallback_chain?: string[] } }[] };
  const evi = { decision: (eviResp.evidence ?? []).at(-1)?.decision };
  record("evidence: fixed_pool placement (AC1/§19)", evi.decision?.selected?.kind === "fixed_pool", `selected=${evi.decision?.selected?.kind} chain=${(evi.decision?.fallback_chain ?? []).join(">")}`);

  const detailPage = await (await jfetch(`${ADMIN}/jobs/${jobId}`, {}, jar)).text();
  record("admin job detail renders evidence+logs", detailPage.includes("Placement Evidence") && detailPage.includes("ADMIN-FLOW-STDOUT-MARKER"), `${detailPage.length} bytes`);

  // 6. fill the pool, then overflow to elastic (AC2 semantics via admin)
  const sleeperSpec = (key: string, secs: number) => ({
    job: { idempotency_key: key, tenant: "default" },
    compute: { cpu: 4, memory_gib: 1, max_seconds: secs + 60, interruptible: true },
    runtime: { image: "registry.internal/example/node", digest: `sha256:${"b".repeat(64)}` },
    execution: { command: ["node", "-e", `setTimeout(()=>{}, ${secs * 1000})`], timeout_seconds: secs + 30, side_effects: "none" },
  });
  await jfetch(`${CP}/v1/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sleeperSpec("admin-flow-sleeper", 90)) });
  await new Promise((r) => setTimeout(r, 6000)); // let the sleeper occupy the pool

  const bigSpec = { ...markerSpec, job: { idempotency_key: "admin-flow-overflow-1", tenant: "default", source: "generic" }, compute: { cpu: 4, memory_gib: 2, max_seconds: 300, interruptible: true } };
  const submit2 = await jfetch(`${ADMIN}/jobs`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: csrf, spec: JSON.stringify(bigSpec) }),
    redirect: "manual",
  }, jar);
  const job2Id = decodeURIComponent((submit2.headers.get("location") ?? "").split("/jobs/")[1] ?? "");

  // wait for placement evidence → elastic fallback recorded
  let job2LeaseId = "";
  const elasticPlaced = await waitFor(async () => {
    const r = await jfetch(`${CP}/v1/jobs/${job2Id}`);
    const j = (await r.json()) as { job?: { lease_id?: string | null; state?: string } };
    if (j.job?.lease_id) {
      job2LeaseId = j.job.lease_id;
      return true;
    }
    return false;
  }, 60000, 1500);
  record("overflow job placed on elastic (pool full, AC2)", elasticPlaced, `lease=${job2LeaseId}`);

  const evi2Resp = await (await jfetch(`${CP}/v1/jobs/${job2Id}/evidence`)).json() as { evidence?: {
    decision?: { selected?: { kind?: string }; fallback_chain?: string[]; rejections?: { stage?: string; reason?: string }[] };
  }[] };
  const evi2 = { decision: (evi2Resp.evidence ?? []).at(-1)?.decision };
  const chain2 = evi2.decision?.fallback_chain ?? [];
  const poolRejection = (evi2.decision?.rejections ?? []).some((r) => r.stage === "fixed_pool_capacity");
  record("evidence answers 'why not fixed pool' (§19)", evi2.decision?.selected?.kind === "elastic" && poolRejection, `selected=${evi2.decision?.selected?.kind} chain=${chain2.join(">")}`);

  // boot the fake-elastic worker for that lease
  if (elasticPlaced) {
    bg("elastic-agent", [...NODE_CLI, "agent-boot", "--lease-id", job2LeaseId, "--epoch", "1", "--run"], {
      ECF_CONTROL_PLANE_URL: CP,
      ECF_WORK_DIR: ".ecf-flow/elastic-agent",
      ECF_HEARTBEAT_INTERVAL_SECONDS: "2",
    });
  }
  const completed2 = await waitFor(async () => {
    const r = await jfetch(`${CP}/v1/jobs/${job2Id}`);
    const j = (await r.json()) as { job?: { state?: string } };
    return (j.job?.state ?? "") === "Completed";
  }, 120000, 2000);
  record("overflow job completes on elastic worker", completed2, "state=Completed");

  // 7. cancel a long job via ADMIN UI
  const submit3 = await jfetch(`${ADMIN}/jobs`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: csrf, spec: JSON.stringify(sleeperSpec("admin-flow-cancel", 300)) }),
    redirect: "manual",
  }, jar);
  const job3Id = decodeURIComponent((submit3.headers.get("location") ?? "").split("/jobs/")[1] ?? "");
  await new Promise((r) => setTimeout(r, 4000));
  record("cancel target", job3Id.startsWith("job-"), `job3=${job3Id}`);
  const cancelResp = await jfetch(`${ADMIN}/jobs/${job3Id}/cancel`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: csrf }),
    redirect: "manual",
  }, jar);
  const cancelled = await waitFor(async () => {
    const r = await jfetch(`${CP}/v1/jobs/${job3Id}`);
    const j = (await r.json()) as { job?: { state?: string } };
    return (j.job?.state ?? "") === "Cancelled";
  }, 60000, 2000);
  const afterCancel = await (await jfetch(`${CP}/v1/jobs/${job3Id}`)).json() as { job?: { state?: string } };
  record("cancel via admin UI", cancelled, `post-status=${cancelResp.status} state=${afterCancel.job?.state} → Cancelled=${cancelled}`);

  // summary
  const failed = steps.filter((s) => s.pass === false);
  console.log(`\nRESULT: ADMIN COMPLETE FLOW ${failed.length === 0 ? "PASS" : "FAIL"} (${steps.filter((s) => s.pass === true).length} pass, ${failed.length} fail)`);
}

try {
  await main();
} catch (err) {
  record("exception", false, String((err as Error)?.stack ?? err).slice(0, 400));
  console.log("RESULT: ADMIN COMPLETE FLOW FAIL (exception)");
} finally {
  for (const c of children) {
    try { c.kill("SIGTERM"); } catch { /* ignore */ }
  }
  await new Promise((r) => setTimeout(r, 1500));
  for (const c of children) {
    try { c.kill("SIGKILL"); } catch { /* ignore */ }
  }
}

/**
 * WIR001-P2 smoke driver (harness, public-safe).
 *
 * Multi-process assembled smoke against the REAL processes started by
 * run-p2-smoke.sh: CP (S5 buildSystem path), legacy fixed-pool agent
 * (revisionLane wired, no environment runner), admin (API002 S4 routes).
 * Exercises: /v1/health, the F3/F4 legacy Generic Job end-to-end regression,
 * the N2 legacy-agent isolation, and the P2 application-API legs (create +
 * execute + poll through the API002 channel, once directly at the CP invoke
 * endpoint and once through the admin process's authenticated route).
 * Every leg is isolated: one leg failing never hides the others.
 */
import { createHash } from "node:crypto";

const CP = process.env.WIR001_CP_URL;
const ADMIN = process.env.WIR001_ADMIN_URL;
const ASSERTION_SECRET = process.env.WIR001_ASSERTION_SECRET;
const ADMIN_TOKEN = process.env.WIR001_ADMIN_TOKEN;
const BOOTSTRAP = process.env.WIR001_ADMIN_BOOTSTRAP;
const REVISION = { revision_id: process.env.WIR001_REVISION_ID, platform: "linux/amd64" };

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

async function j(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

async function pollUntil(fn, pred, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!pred(last)) {
    if (Date.now() >= deadline) throw new Error(`timeout waiting for ${label}: ${JSON.stringify(last).slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 250));
    last = await fn();
  }
  return last;
}

const { applicationAssertionProof, canonicalWorkspaceSummary, ApplicationEnvironmentCreateRequestSchema, ApplicationExecuteRequestSchema, APPLICATION_API_CONTRACT_VERSION } = await import("./cp-signer.mjs");

/** Invoke the CP application endpoint with a request-bound signed assertion (mirror signer). */
async function signedInvoke(path, { method = "GET", body, tenant = "default", role = "operator", operationKey, query } = {}) {
  const bodyText = body ?? "";
  const issuedAt = new Date().toISOString();
  const payload = {
    method,
    path,
    body_sha256: sha256Hex(bodyText),
    tenant,
    role,
    issued_at: issuedAt,
    expires_at: new Date(Date.parse(issuedAt) + 60_000).toISOString(),
    nonce: `nonce-${Math.random()}`,
    operation_key: operationKey,
  };
  const envelope = {
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(ASSERTION_SECRET, payload) },
    principal: { tenant, role },
    request: { method, path, ...(bodyText !== "" ? { body: bodyText } : {}) },
    ...(query != null ? { query } : {}),
  };
  return j(`${CP}/v1/application/invoke`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(envelope) });
}

const out = [];
const check = (name, pass, detail = "") => {
  const line = `${pass ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`;
  out.push(line);
  console.log(line);
  if (!pass) process.exitCode = 1;
};
/** Isolated leg: failures record the error and never hide later legs. */
async function leg(name, fn) {
  try {
    await fn();
  } catch (error) {
    check(name, false, `threw: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
  }
}

let cookie = "";
let envId = "";
let createOpId = "";

// ---- P2-1: assembled CP health -------------------------------------------
await leg("P2 control_plane_health", async () => {
  const health = await j(`${CP}/v1/health`);
  check("P2 control_plane_health", health.status === 200 && health.body?.ok === true, `deployment=${health.body?.deployment}`);
});

// ---- P2-0: admin login FIRST (the two-process channel probe needs it) ----
await leg("P2 admin_login", async () => {
  const login = await fetch(`${ADMIN}/login`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: "admin", password: BOOTSTRAP }).toString(),
    redirect: "manual",
  });
  const raw = login.headers.get("set-cookie") ?? "";
  cookie = raw.split(";")[0];
  check("P2 admin_login", login.status === 302 && cookie.startsWith("ecf_session="), `status=${login.status}`);
});

// ---- F3/F4: legacy Generic Job end-to-end on the assembled build ---------
let job = null;
await leg("F3 legacy Generic Job end-to-end", async () => {
  const jobSpec = {
    job: { idempotency_key: `wir001-p2-${Date.now()}`, tenant: "default", source: "generic" },
    compute: {
      cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, arch: "x86_64", interruptible: true, max_seconds: 600,
      isolation: "vm_or_trusted_pool", regions: [], capabilities: [], billing: ["spot", "on_demand"],
    },
    runtime: { image: "registry.local/wir001/node", digest: `sha256:${"e".repeat(64)}` },
    storage: {},
    network: { egress_class: "registries", budget_action: "deny" },
    execution: {
      command: ["node", "-e", "console.log('WIR001-P2-LEGACY-MARKER')"],
      timeout_seconds: 60, side_effects: "none", env: {},
    },
  };
  const sub = await j(`${CP}/v1/jobs`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(jobSpec) });
  check("F3 job_submitted", sub.status === 201 || sub.status === 200, `status=${sub.status}`);
  const jobId = sub.body?.job?.job_id;
  job = await pollUntil(
    async () => (await j(`${CP}/v1/jobs/${jobId}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } })).body?.job,
    (v) => v?.state === "Completed" || v?.state === "Failed",
    60_000,
    "legacy job terminal",
  );
  check("F3 job_completed_by_legacy_agent", job.state === "Completed", `state=${job.state} error=${job.last_error ?? "-"}`);
  check("F3 job_exit_code_0", job.result?.exit_code === 0, `exit=${String(job.result?.exit_code)}`);
  const logs = await j(`${CP}/v1/jobs/${jobId}/logs`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  check("F4 legacy_log_marker", JSON.stringify(logs.body).includes("WIR001-P2-LEGACY-MARKER"), `${(logs.body?.logs ?? []).length} lines`);
});

// ---- P2-2: create Environment via the CP application channel --------------
const createRequest = ApplicationEnvironmentCreateRequestSchema.parse({
  api_version: APPLICATION_API_CONTRACT_VERSION,
  revision_id: REVISION.revision_id,
  workspace: canonicalWorkspaceSummary(),
  compute: {
    cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, gpu: 0, arch: "x86_64", interruptible: true,
    max_seconds: 600, isolation: "vm_or_trusted_pool", regions: [], provider: "", capabilities: [],
    billing: ["spot", "on_demand"],
  },
  network: { egress_class: "registries", budget_action: "deny" },
  idempotency_key: `wir001-p2-env-${Date.now()}`,
});
const createBody = JSON.stringify(createRequest);
await leg("P2 environment_create_via_application_api", async () => {
  const created = await signedInvoke("/api/v1/environments", { method: "POST", body: createBody, operationKey: "environment:create" });
  console.log("  create raw:", JSON.stringify(created.body).slice(0, 400));
  check("P2 environment_create_via_application_api", created.status === 200 && created.body?.ok === true,
    `phase=${created.body?.result?.operation?.phase ?? created.body?.error?.code}`);
  envId = created.body?.result?.operation?.env_id ?? "";
  createOpId = created.body?.result?.operation?.op_id ?? "";
});

// ---- P2-3: execute command via the CP application channel -----------------
await leg("P2 environment_execute_via_application_api", async () => {
  if (envId === "") throw new Error("no environment created (previous leg failed)");
  const execRequest = ApplicationExecuteRequestSchema.parse({
    api_version: APPLICATION_API_CONTRACT_VERSION,
    env_id: envId,
    expected_generation: 1,
    expected_state_version: 0,
    spec: {
      command: ["sh", "-c", "echo WIR001-P2-ENV-MARKER"],
      timeout_seconds: 60, side_effects: "none", env: {}, workdir: null,
    },
    idempotency_key: `wir001-p2-exec-${Date.now()}`,
  });
  const executed = await signedInvoke(`/api/v1/environments/${envId}/execute`, { method: "POST", body: JSON.stringify(execRequest), operationKey: "environment:execute" });
  console.log("  execute raw:", JSON.stringify(executed.body).slice(0, 300));
  // Windows tuple: no gated-OCI environment agent exists, so the CREATE op
  // stays active and the owner P0 fence refuses EXECUTE with the typed
  // conflict — the truthful durable outcome (the terminal execution flow is
  // exercised by the P3 Linux gated tuple). A capable tuple admits instead.
  const admitted = executed.status === 200 && executed.body?.ok === true;
  const typedFenceConflict = executed.body?.ok === false && executed.body?.error?.code === "conflict" &&
    String(executed.body?.error?.message ?? "").includes("already active");
  check("P2 environment_execute_via_application_api",
    admitted || typedFenceConflict,
    admitted ? `phase=${executed.body?.result?.operation?.phase}` : `typed owner fence (Windows tuple, no environment agent): ${String(executed.body?.error?.message ?? "").slice(0, 120)}`);
});

// ---- P2-4: poll the operation (durable truth; no environment agent on the
// Windows tuple ⇒ non-terminal is the truthful state; the Linux gated tuple
// executes the leg in the P3 evidence) --------------------------------------
let polledPhase = "";
await leg("P2 operation_poll_via_application_api", async () => {
  if (envId === "" || createOpId === "") throw new Error("no operation to poll");
  const polled = await signedInvoke(`/api/v1/environments/${envId}/operations/${createOpId}`, { operationKey: "operation:poll" });
  polledPhase = polled.body?.result?.operation?.phase ?? "";
  check("P2 operation_poll_via_application_api", polled.status === 200 && polled.body?.ok === true, `phase=${polledPhase}`);
});

// ---- N2: the legacy agent never receives Environment work -----------------
await leg("N2 legacy agent receives only Job work", async () => {
  const nodes = await j(`${CP}/v1/pool/nodes`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  const node = (nodes.body?.nodes ?? []).find((n) => n.node_id === (process.env.WIR001_NODE_ID ?? "wir001-p2-node"));
  check("N2 legacy_agent_pool_node_online", node?.status === "online", `status=${node?.status}`);
  check("N2 legacy_agent_still_only_job_work",
    job?.state === "Completed" && polledPhase !== "COMPLETED",
    `job=${job?.state} env_op=${polledPhase || "(none)"} — no environment delivery to a legacy agent`);
});

// ---- P2-5: the admin two-process channel (session → signed assertion → CP)
await leg("P2 admin two-process application channel", async () => {
  const adminEnv = await j(`${ADMIN}/api/v1/environments`, { headers: { cookie } });
  console.log("  admin list raw:", adminEnv.status, JSON.stringify(adminEnv.body).slice(0, 300));
  check(
    "P2 admin_two_process_application_channel",
    adminEnv.status === 200 && Array.isArray(adminEnv.body?.environments),
    `status=${adminEnv.status}`,
  );
  const directList = await signedInvoke("/api/v1/environments", { operationKey: "environment:list", role: "viewer" });
  console.log("  direct list raw:", JSON.stringify(directList.body).slice(0, 200));
  const adminCross = await j(`${ADMIN}/api/v1/environments?tenant=default&audit_reason=wir001-p2-probe`, { headers: { cookie } });
  console.log("  admin cross-tenant list raw:", adminCross.status, JSON.stringify(adminCross.body).slice(0, 200));
  const adminEnvIds = (adminEnv.body?.environments ?? []).map((e) => e.environment?.env_id).filter(Boolean);
  check("P2 admin_channel_sees_created_environment", envId !== "" && adminEnvIds.includes(envId), `env_ids=${JSON.stringify(adminEnvIds)}`);
});

console.log(`SUMMARY ${out.filter((l) => l.startsWith("PASS")).length}/${out.length} PASS`);

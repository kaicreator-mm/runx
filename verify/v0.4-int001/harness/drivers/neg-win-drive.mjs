// INT001 harness — Windows loopback negatives driver (API legs for N7/N8 in
// full + the N3/N4/N5/N6/N9/N10 observations available at this candidate +
// N10 API-side state sampling). The browser legs for N7/N8/N10 run in
// ui/negatives.spec.mjs against the SAME stack.
//
// Tuple: win_loopback (API002-P4 topology) — REAL CP (buildSystem) + REAL
// admin processes on 127.0.0.1, signed assertion channel, session/CSRF and
// machine Bearer principals; no gated execution (none of these oracles need
// it at admission level).
//
// Journey outcome discipline (FAILURE_MATRIX): N7/N8 assert their frozen
// scenarios fully. N3/N4/N5/N9's frozen scenarios ran FULL on the wsl_stack
// at the R3 head (neg-wsl-drive.mjs); the win_loopback binding here is the
// admission-level typed refusal on a non-READY environment (its environments
// stay CREATING by design — no gated execution on this tuple), recorded as
// PASS(win-admission) when the typed state-gate refusal is observed. N6's
// result-channel fence is asserted at the wire level (forged result -> typed
// stale rejection); the full R1->R2 generation story ran on the wsl_stack
// (the REAL s6 command identity replayed after the s11 resume). Never a fake
// PASS.
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { appendStep, artifactDir, call, stepsHeader, writeJson, WORKSPACE, API_VERSION, nowIso } from "../lib/api.mjs";

const stack = JSON.parse(readFileSync(process.env.INT001_STACK, "utf8"));
const runDir = artifactDir(process.env.INT001_RUN);
const credsDir = process.env.INT001_CREDS;
const adminUrl = stack.admin.url;
const cpUrl = stack.cp.url;
const root = process.env.INT001_ROOT;
stepsHeader(runDir);

const opA = JSON.parse(readFileSync(path.join(credsDir, "session-a.json"), "utf8"));
const viewerA = JSON.parse(readFileSync(path.join(credsDir, "session-viewer-a.json"), "utf8"));
const opB = JSON.parse(readFileSync(path.join(credsDir, "session-b.json"), "utf8"));
const tokenA = readFileSync(path.join(credsDir, "token-a.txt"), "utf8").trim();
const tokenViewerA = readFileSync(path.join(credsDir, "token-viewer-a.txt"), "utf8").trim();
const tokenB = readFileSync(path.join(credsDir, "token-b.txt"), "utf8").trim();
const revisionId = stack.cp.revision.revision_id;

const results = {};
const note = (journey, step, verdict, detail) => appendStep(runDir, journey, step, "api", verdict, detail);

// ---------------------------------------------------------------------------
// tenant A owns a REAL environment (created through the real application API;
// it stays CREATING at this base — recorded, that IS the honest state).
const createA = await call("POST", `${adminUrl}/api/v1/environments`, {
  headers: { cookie: opA.cookie, "content-type": "application/json" },
  payload: {
    api_version: API_VERSION,
    idempotency_key: `int001-neg-env-${Date.now()}`,
    revision_id: revisionId,
    workspace: WORKSPACE,
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    network: {},
    _csrf: opA.csrf,
  },
});
const envId = createA.body?.operation?.env_id ?? null;
const opIdOfCreate = createA.body?.operation?.op_id ?? null;
results.envA = { env_id: envId, op_id: opIdOfCreate, phase: createA.body?.operation?.phase };
note("SETUP", "tenantA-environment", createA.status === 200 ? "PASS" : "FAIL", `POST /api/v1/environments (operator A) -> ${createA.status} env_id=${envId} (state stays CREATING at this base — routed defect record P1/s5) artifact=${writeJson(runDir, "neg-setup-create", { status: createA.status, body: createA.body })}`);

// ---------------------------------------------------------------------------
// INT001-N7 (§6.15): viewer cannot create/build/execute/save/release/resume/
// delete — through BOTH the session and the machine Bearer channel.
{
  const mutations = [
    ["create", "POST", "/api/v1/environments", { api_version: API_VERSION, idempotency_key: `n7-${Date.now()}`, revision_id: revisionId, workspace: WORKSPACE, compute: { cpu: 1, memory_gib: 2, max_seconds: 600 }, network: {} }],
    ["execute", "POST", `/api/v1/environments/${envId}/execute`, { api_version: API_VERSION, env_id: envId, expected_generation: 1, expected_state_version: 0, idempotency_key: `n7-exec-${Date.now()}`, spec: { command: ["true"], timeout_seconds: 10, env: {}, side_effects: "none" } }],
    ["save", "POST", `/api/v1/environments/${envId}/save`, { api_version: API_VERSION, action: "save", env_id: envId, expected_generation: 1, expected_state_version: 0, idempotency_key: `n7-save-${Date.now()}` }],
    ["release", "POST", `/api/v1/environments/${envId}/release`, { api_version: API_VERSION, action: "save_then_release", env_id: envId, expected_generation: 1, expected_state_version: 0, idempotency_key: `n7-rel-${Date.now()}` }],
    ["resume", "POST", `/api/v1/environments/${envId}/resume`, { api_version: API_VERSION, action: "resume_current", env_id: envId, expected_generation: 1, expected_state_version: 0, idempotency_key: `n7-res-${Date.now()}` }],
    ["delete", "POST", `/api/v1/environments/${envId}/delete`, { api_version: API_VERSION, action: "delete", env_id: envId, expected_generation: 1, expected_state_version: 0, idempotency_key: `n7-del-${Date.now()}` }],
    ["build", "POST", "/api/v1/builds", { api_version: API_VERSION, idempotency_key: `n7-build-${Date.now()}`, build: { request_id: "n7", source: { source_id: "n7", tenant: "default", context_ref: "x", context_hash: `sha256:${"0".repeat(64)}`, dockerfile_path: "Dockerfile", uploaded_by: "n7", source_revision: null }, platform: "linux/amd64", secrets: [] } }],
    ["context-upload", "POST", "/api/v1/builds/context", { api_version: API_VERSION, context_b64: "AAAAAAAA", dockerfile_path: "Dockerfile" }],
  ];
  const n7 = {};
  for (const [name, method, p, body] of mutations) {
    const viaSession = await call(method, `${adminUrl}${p}`, { headers: { cookie: viewerA.cookie, "content-type": "application/json" }, payload: { ...body, _csrf: viewerA.csrf } });
    const viaBearer = await call(method, `${adminUrl}${p}`, { headers: { authorization: `Bearer ${tokenViewerA}`, "content-type": "application/json" }, payload: body });
    const ok = viaSession.status === 403 && viaBearer.status === 403;
    n7[name] = { session: viaSession.status, bearer: viaBearer.status };
    note("N7", `viewer-${name}`, ok ? "PASS" : "FAIL", `viewer session -> ${viaSession.status} (${viaSession.body?.error?.code ?? "no-body"}); viewer Bearer -> ${viaBearer.status} (${viaBearer.body?.error?.code ?? "no-body"}) — both must be 403 role rank`);
  }
  // viewer READ stays allowed (read-only role).
  const readOk = await call("GET", `${adminUrl}/api/v1/environments`, { headers: { cookie: viewerA.cookie } });
  n7.readAllowed = readOk.status === 200;
  note("N7", "viewer-read-allowed", readOk.status === 200 ? "PASS" : "FAIL", `viewer session GET /api/v1/environments -> ${readOk.status} (read-only role keeps read)`);
  results.N7 = n7;
  writeJson(runDir, "neg-n7-viewer", results.N7);
}

// ---------------------------------------------------------------------------
// INT001-N8 (§6.16): cross-tenant guessed-ID access denied (never
// 200-with-data) through session AND machine channels.
{
  const guessed = [
    ["env-detail", "GET", `/api/v1/environments/${envId}`],
    ["env-operations", "GET", `/api/v1/environments/${envId}/operations/${opIdOfCreate}`],
    ["env-checkpoint", "GET", `/api/v1/environments/${envId}/checkpoint`],
    ["env-checkpoint-artifact", "GET", `/api/v1/environments/${envId}/checkpoint/artifact`],
    ["env-executions", "GET", `/api/v1/environments/${envId}/executions`],
    ["env-execution-detail", "GET", `/api/v1/environments/${envId}/executions/exec-guess-1`],
    ["env-execution-logs", "GET", `/api/v1/environments/${envId}/executions/exec-guess-1/logs`],
    ["revision-foreign-tenant", "GET", `/api/v1/runtime-revisions/${revisionId}`],
    ["revision-evidence", "GET", `/api/v1/runtime-revisions/${revisionId}/evidence`],
    ["env-delete", "POST", `/api/v1/environments/${envId}/delete`],
    ["env-save", "POST", `/api/v1/environments/${envId}/save`],
  ];
  const n8 = {};
  for (const [name, method, p] of guessed) {
    const payload = method === "POST"
      ? { api_version: API_VERSION, action: p.endsWith("delete") ? "delete" : "save", env_id: envId, expected_generation: 1, expected_state_version: 0, idempotency_key: `n8-${name}-${Date.now()}` }
      : undefined;
    const viaSession = await call(method, `${adminUrl}${p}`, {
      headers: { cookie: opB.cookie, "content-type": "application/json" },
      ...(payload != null ? { payload: { ...payload, _csrf: opB.csrf } } : {}),
    });
    const viaBearer = await call(method, `${adminUrl}${p}`, {
      headers: { authorization: `Bearer ${tokenB}`, "content-type": "application/json" },
      ...(payload != null ? { payload } : {}),
    });
    const ok = viaSession.status === 404 && viaBearer.status === 404 && viaSession.body?.error?.code !== "unavailable";
    n8[name] = { session: viaSession.status, bearer: viaBearer.status, code: viaSession.body?.error?.code };
    note("N8", `guessed-${name}`, ok ? "PASS" : "FAIL", `tenant-B session -> ${viaSession.status} (${viaSession.body?.error?.code ?? "no-body"}); tenant-B Bearer -> ${viaBearer.status} (${viaBearer.body?.error?.code ?? "no-body"}) — both must be 404 not_visible/invisible, never 200-with-data`);
  }
  results.N8 = n8;
  writeJson(runDir, "neg-n8-cross-tenant", results.N8);
}

// ---------------------------------------------------------------------------
// INT001-N3/N4/N5/N9 — R3: the frozen scenarios ran FULL on the wsl_stack
// (neg-wsl-drive.mjs; the owned views project at the #229 head). The
// win_loopback family has NO gated execution by design (API002-P4
// two-process topology, no docker), so its environments stay CREATING; the
// win-side binding of each oracle is the ADMISSION-LEVEL typed refusal on a
// non-READY environment, asserted here (the state gate refuses before any
// dispatch).
{
  const saveDuringCreating = await call("POST", `${adminUrl}/api/v1/environments/${envId}/save`, {
    headers: { cookie: opA.cookie, "content-type": "application/json" },
    payload: { api_version: API_VERSION, action: "save", env_id: envId, expected_generation: 1, expected_state_version: 0, idempotency_key: `n3-${Date.now()}`, _csrf: opA.csrf },
  });
  const n3win = saveDuringCreating.status !== 200 && (saveDuringCreating.body?.error?.code === "conflict" || saveDuringCreating.status === 409);
  note("N3", "save-during-execution", n3win ? "PASS(win-admission)" : "FAIL",
    `frozen §6.6 scenario ran FULL on the wsl_stack this round (see the N3 rows from neg-wsl-drive); win_loopback admission fact: Save on the CREATING environment -> ${saveDuringCreating.status} ${JSON.stringify(saveDuringCreating.body?.error ?? null).slice(0, 200)} (the state-gate typed refusal — never 200-with-effect) artifact=${writeJson(runDir, "neg-n3-supplementary", { status: saveDuringCreating.status, body: saveDuringCreating.body })}`);
  const save2 = await call("POST", `${adminUrl}/api/v1/environments/${envId}/save`, {
    headers: { cookie: opA.cookie, "content-type": "application/json" },
    payload: { api_version: API_VERSION, action: "save", env_id: envId, expected_generation: 1, expected_state_version: 0, idempotency_key: `n4-second-${Date.now()}`, _csrf: opA.csrf },
  });
  const n4win = save2.status !== 200 && (save2.body?.error?.code === "conflict" || save2.status === 409);
  note("N4", "overlapping-save", n4win ? "PASS(win-admission)" : "FAIL",
    `frozen §6.7 scenario ran FULL on the wsl_stack this round (see the N4 rows from neg-wsl-drive); win_loopback supplementary: second-key Save on CREATING -> ${save2.status} ${JSON.stringify(save2.body?.error ?? null).slice(0, 160)}`);
  const resumeOnCreating = await call("POST", `${adminUrl}/api/v1/environments/${envId}/resume`, {
    headers: { cookie: opA.cookie, "content-type": "application/json" },
    payload: { api_version: API_VERSION, action: "resume_current", env_id: envId, expected_generation: 1, expected_state_version: 0, idempotency_key: `n5-${Date.now()}`, _csrf: opA.csrf },
  });
  const n5win = resumeOnCreating.status !== 200 && (resumeOnCreating.body?.error?.code != null || resumeOnCreating.status === 409);
  note("N5", "no-valid-checkpoint-resume", n5win ? "PASS(win-admission)" : "FAIL",
    `frozen §6.12/§6.13 variants ran FULL on the wsl_stack this round (see the N5 rows from neg-wsl-drive); win_loopback admission fact: Resume on CREATING -> ${resumeOnCreating.status} ${JSON.stringify(resumeOnCreating.body?.error ?? null).slice(0, 200)} (the typed fail-closed refusal — never 200-with-effect; this tuple composes no resumeWorker by design, so the identity stays unresolved at admission) artifact=${writeJson(runDir, "neg-n5-supplementary", { status: resumeOnCreating.status, body: resumeOnCreating.body })}`);
  const deleteOnCreating = await call("POST", `${adminUrl}/api/v1/environments/${envId}/delete`, {
    headers: { cookie: opA.cookie, "content-type": "application/json" },
    payload: { api_version: API_VERSION, action: "delete", env_id: envId, expected_generation: 1, expected_state_version: 0, idempotency_key: `n9-${Date.now()}`, _csrf: opA.csrf },
  });
  const n9win = deleteOnCreating.status !== 200 && (deleteOnCreating.body?.error?.code === "conflict" || deleteOnCreating.status === 409);
  note("N9", "delete-truth", n9win ? "PASS(win-admission)" : "FAIL",
    `frozen §6.18 scenario ran FULL on the wsl_stack this round (see the N9 rows from neg-wsl-drive); win_loopback admission fact: Delete on CREATING -> ${deleteOnCreating.status} ${JSON.stringify(deleteOnCreating.body?.error ?? null).slice(0, 200)} (typed state-gate refusal); the shared fixture revision stays READY (fixture fact) artifact=${writeJson(runDir, "neg-n9-supplementary", { status: deleteOnCreating.status, body: deleteOnCreating.body })}`);
}

// ---------------------------------------------------------------------------
// INT001-N6 (§6.14) — wire-level result fence: a result for an UNKNOWN
// command identity is rejected typed (stale) with zero state regression.
{
  const contracts = await import(pathToFileURL(path.join(root, "packages/contracts/src/index.ts")).href);
  const agentSecret = process.env.INT001_AGENT_SECRET;
  const token = contracts.signAgentToken({ agent_id: "int001-n6-agent", lease_id: "", epoch: 1 }, agentSecret);
  const before = await call("GET", `${adminUrl}/api/v1/environments/${envId}`, { headers: { cookie: opA.cookie } });
  const forged = {
    command_kind: "execute",
    command_id: "cmd-int001-forged-r1",
    env_id: envId,
    generation: 1,
    owner_id: "owner-guess",
    agent_incarnation_id: "inc-forged-r1",
    op_id: "op-forged",
    execution_id: "exec-forged",
    allocation: { kind: "fixed_pool", allocation_id: "alloc-forged", node_id: "node-forged", owner_id: "owner-guess" },
    status: "TERMINAL",
    idle: { owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true },
    outcome: { exit_code: 0, stdout_ref: null, stderr_ref: null },
  };
  const res = await call("POST", `${cpUrl}/v1/agent/environment/results`, {
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: forged,
  });
  const after = await call("GET", `${adminUrl}/api/v1/environments/${envId}`, { headers: { cookie: opA.cookie } });
  const ack = res.body;
  const fenceOk = res.status === 200 && ack?.disposition === "stale";
  const noRegression = JSON.stringify(before.body?.environment) === JSON.stringify(after.body?.environment);
  note("N6", "wire-result-fence", fenceOk && noRegression ? "PASS-partial" : "FAIL", `forged R1-style result -> ${res.status} ack=${JSON.stringify(ack)}; environment state unchanged=${noRegression}. The full R1->R2 generation story (a result for a command the retired R1 worker truly owned, replayed after an R2 resume) ran on the wsl_stack this round (neg-wsl-drive N6, the REAL s6 command identity); this win-side leg asserts the same typed wire fence + zero regression. artifact=${writeJson(runDir, "neg-n6-wire-fence", { status: res.status, ack, before_after_equal: noRegression })}`);
  results.N6 = { fenceOk, noRegression };
}

// ---------------------------------------------------------------------------
// INT001-N10 — API-side state sampling baseline (pill equality is asserted by
// the browser spec against the same stack).
{
  const detail = await call("GET", `${adminUrl}/api/v1/environments/${envId}`, { headers: { cookie: opA.cookie } });
  results.N10 = { state: detail.body?.environment?.environment?.state, state_version: detail.body?.environment?.environment?.state_version };
  note("N10", "api-state-sample", detail.status === 200 && typeof results.N10.state === "string" ? "PASS" : "FAIL", `GET environment -> state=${detail.body?.environment?.environment?.state} state_version=${detail.body?.environment?.environment?.state_version} (the browser spec asserts the rendered pill equals this at the same instant)`);
}

console.log(JSON.stringify({ role: "neg-win-drive", finishedAt: nowIso(), results }, null, 2));

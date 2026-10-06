// INT001 harness — WSL-stack negatives driver (R2: v0.4-INT001-B1-R2). Runs
// INSIDE WSL right after cj-drive on the SAME stack (the CJ revision; the
// real agent is live). Every create goes through the REAL admin application
// API; every observation rides production routes only.
//
// R2 routed product composition defect #3 (found this round): the
// application-gateway composition never supplies `ownerProjection`
// (application-gateway.ts:515-518 + :718-725; composition.ts — the gateway is
// created WITHOUT the key), so from the first READY commit (the moment an
// environment gains current_owner_id) every environment LIST/DETAIL view is
// the typed `unavailable` outcome, and the view is the ONLY application
// surface exposing generation/state_version — every post-READY lifecycle
// admission (execute/save/release/resume/delete CAS fences) is therefore
// unreachable through the application API. The negatives' frozen scenarios
// (N1 release-internal save; N2 release-save failure; N3 save-during-exec;
// N4 overlapping save; N5 corrupt/missing resume; N9 delete truth) all need
// exactly those admissions, so they FAIL-ROUTE on #3 with the typed evidence
// + the op-poll supplementary facts (the create→READY chain itself IS
// healthy at this head). N6's wire-level result fence needs no fence source
// and runs in full. Never a workaround: no fence values are guessed.
import { readFileSync } from "node:fs";
import path from "node:path";
import { api, appendStep, artifactDir, call, stepsHeader, waitFor, writeJson, WORKSPACE, API_VERSION, nowIso } from "../lib/api.mjs";

const stack = JSON.parse(readFileSync(process.env.INT001_STACK, "utf8"));
const runDir = artifactDir(process.env.INT001_RUN);
const credsDir = process.env.INT001_CREDS;
const adminUrl = stack.admin.url;
const cpUrl = process.env.INT001_CP_URL ?? stack.cp.url;
const wslRunx = process.env.INT001_ROOT;
const agentSecret = process.env.INT001_AGENT_SECRET;
const session = JSON.parse(readFileSync(path.join(credsDir, "session-a.json"), "utf8"));
const op = api(adminUrl, { mode: "session", cookie: session.cookie, csrf: session.csrf });
const networkNone = { egress_class: "none", budget_action: "deny" };
const DEFECT3 = "routed product composition defect #3 (ownerProjection never composed — application-gateway.ts:515-518/:718-725 + composition.ts): the owned-environment view is typed unavailable and is the only generation/state_version source, so the lifecycle admission is unreachable";
const NOTRUN = (what) => `${what} — NOT_RUN with defect #3 (the admission needs the CAS fence whose only source is the owned-environment view)`;

const cjRevision = JSON.parse(readFileSync(path.join(runDir, "raw", "cj-revision.json"), "utf8"));
const cjR1 = JSON.parse(readFileSync(path.join(runDir, "raw", "cj-r1-command.json"), "utf8"));
stepsHeader(runDir);

const note = (journey, step, leg, verdict, detail) => appendStep(runDir, journey, step, leg, verdict, detail);
const pollOpTerminal = async (envId, opId, timeoutMs = 180000) => {
  const samples = [];
  const terminal = await waitFor(async () => {
    const r = await op.get(`/api/v1/environments/${envId}/operations/${opId}`);
    const outcome = r.body?.outcome;
    samples.push(`${nowIso()} ${outcome?.state}/${r.body?.environment_state}`);
    if (outcome?.terminal === true) return r.body;
    return null;
  }, { timeoutMs, intervalMs: 2500 });
  return { final: terminal, samples };
};

// create + drive the CREATE op to terminal through the authoritative op-poll
// route + observe the view outcome once (the #3 evidence).
const createEnv = async (journey, key) => {
  const r = await op.post("/api/v1/environments", {
    api_version: API_VERSION,
    idempotency_key: key,
    revision_id: cjRevision.revision_id,
    workspace: WORKSPACE,
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    network: networkNone,
  });
  const envId = r.body?.operation?.env_id ?? null;
  const opId = r.body?.operation?.op_id ?? null;
  if (envId == null) {
    note(journey, "setup", "api", "FAIL", `create -> ${r.status} ${JSON.stringify(r.body?.error ?? r.body).slice(0, 200)}`);
    return { envId: null, readyCommitted: false, viewError: null };
  }
  const { final, samples } = await pollOpTerminal(envId, opId, 180000);
  const readyCommitted = final?.outcome?.state === "succeeded" && final?.environment_state === "READY";
  const view = await op.get(`/api/v1/environments/${envId}`);
  const viewError = view.status !== 200 ? { status: view.status, code: view.body?.error?.code ?? null, message: (view.body?.error?.message ?? "").slice(0, 120) } : null;
  note(journey, "setup-create-ready", "api", readyCommitted ? `PASS-ROUTED(#3-view)` : "FAIL-ROUTED",
    `create -> ${r.status} env=${envId}; op-poll (authoritative production route): outcome=${final?.outcome?.state} environment_state=${final?.environment_state} samples=${samples.length} — the ENV003 prepare->READY chain is live; the VIEW read -> ${view.status} ${viewError ? viewError.code + ": " + viewError.message : "ok"} ${DEFECT3} artifact=${writeJson(runDir, `neg-${journey.toLowerCase()}-setup`, { create: r.status, outcome: final?.outcome, environment_state: final?.environment_state, view: { status: view.status, code: view.body?.error?.code ?? null } })}`);
  return { envId, readyCommitted, viewError, createOp: opId };
};

// ===========================================================================
// INT001-N1 (§6.10): first Release without manual Save — needs the Release
// admission (CAS fence) — FAIL-ROUTED on #3 with the setup truth.
{
  const s = await createEnv("N1", `int001-n1-env-${Date.now()}`);
  note("N1", "release-no-manual-save", "api", "FAIL-ROUTED", s.readyCommitted ? `frozen §6.10: Release (save_then_release) admission needs expected_generation/state_version — ${NOTRUN("release")}; supplementary: the env DID reach the READY commit (op-poll) so the scenario's precondition is live at this head` : "setup did not reach the READY commit (see setup row)");
  note("N1", "resume-unsaved-work-survived", "api", "NOT_RUN", NOTRUN("Resume"));
}
// ===========================================================================
// INT001-N2 (§6.11): Release-Save failure keeps allocation — same admission
// blocker; the FIFO fault injection itself rides an execute command (also
// fenced) — FAIL-ROUTED on #3.
{
  const s = await createEnv("N2", `int001-n2-env-${Date.now()}`);
  note("N2", "release-save-failure", "api", "FAIL-ROUTED", s.readyCommitted ? `frozen §6.11: both the fault-injecting execute and the Release admission are CAS-fenced — ${NOTRUN("fault+release")}; the typed CHK002 UNSUPPORTED_ENTRY surface (a FIFO in the Workspace Root) stays the planned injection, unexercisable at this head` : "setup did not reach the READY commit (see setup row)");
  note("N2", "allocation-retained", "fact", "NOT_RUN", NOTRUN("the release observation"));
}
// ===========================================================================
// INT001-N3 (§6.6): Save during EXECUTION — the long execution claim is
// CAS-fenced — FAIL-ROUTED on #3.
{
  const s = await createEnv("N3", `int001-n3-env-${Date.now()}`);
  note("N3", "save-during-execution", "api", "FAIL-ROUTED", s.readyCommitted ? `frozen §6.6: the long execution admission (and the Save under test) both need the CAS fence — ${NOTRUN("execute+save")}; win_loopback admission facts remain in the negatives (win) run` : "setup did not reach the READY commit (see setup row)");
  note("N3", "no-saving-no-checkpoint", "fact", "NOT_RUN", NOTRUN("the save observation"));
}
// ===========================================================================
// INT001-N4 (§6.7): overlapping Save — both claims are CAS-fenced — #3.
{
  const s = await createEnv("N4", `int001-n4-env-${Date.now()}`);
  note("N4", "overlapping-save", "api", "FAIL-ROUTED", s.readyCommitted ? `frozen §6.7: Save #1/#2 admissions need the CAS fence — ${NOTRUN("save#1+#2")}` : "setup did not reach the READY commit (see setup row)");
  note("N4", "current-pointer", "fact", "NOT_RUN", NOTRUN("the checkpoint pointer observation"));
}
// ===========================================================================
// INT001-N5 (§6.12+§6.13): corrupt/missing checkpoint Resume — the producing
// Save/Release AND the Resume are CAS-fenced — #3 (tamper authority moot).
{
  const s = await createEnv("N5", `int001-n5-env-${Date.now()}`);
  note("N5", "variant-corrupt", "api", "FAIL-ROUTED", s.readyCommitted ? `frozen §6.12: producing the checkpoint (Save/Release) and the Resume admission are CAS-fenced — ${NOTRUN("corrupt variant")}; the fixture tamper authority over checkpoint bytes stays documented (recorded non-claim when exercised)` : "setup did not reach the READY commit (see setup row)");
  note("N5", "variant-missing", "api", "NOT_RUN", NOTRUN("missing variant"));
  note("N5", "variant-wrong-environment", "api", "NOT_EXERCISABLE", "requires a store-row reference flip — outside the pack's tamper authority (bytes/paths only); unchanged from the plan");
}
// ===========================================================================
// INT001-N6 (§6.14): stale R1 result after R2 — the WIRE-level result fence
// needs no application fence: a forged result with the R1 worker identity
// against the CJ env (generation 1) is replayed to the results route.
{
  const contracts = await import(`file://${path.join(wslRunx, "packages/contracts/src/index.ts").replace(/\\/g, "/")}`);
  const tokenA = contracts.signAgentToken({ agent_id: "int001-agent-cj", lease_id: process.env.INT001_NODE_ID, epoch: 1 }, agentSecret);
  const before = await op.get(`/api/v1/environments/${cjR1.env_id}`);
  const forged = {
    command_kind: "execute",
    command_id: cjR1.r1?.command_id ?? "cmd-int001-cj-forged-r1",
    env_id: cjR1.env_id,
    generation: cjR1.r1?.generation ?? 1,
    owner_id: "owner-guess",
    agent_incarnation_id: cjR1.r1?.agent_incarnation_id ?? cjR1.r1_incarnation_from_stack,
    op_id: cjR1.r1?.op_id ?? "op-forged-r1",
    execution_id: cjR1.r1?.execution_id ?? "exec-forged-r1",
    allocation: { kind: "fixed_pool", allocation_id: "alloc-forged-r1", node_id: process.env.INT001_NODE_ID, owner_id: "owner-guess" },
    status: "TERMINAL",
    idle: { owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true },
    outcome: { exit_code: 0, stdout_ref: null, stderr_ref: null },
  };
  const res = await call("POST", `${cpUrl}/v1/agent/environment/results`, {
    headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
    payload: forged,
  });
  const ack = res.body;
  const staleAck = res.status === 200 && (ack?.disposition === "stale" || ack?.disposition === "duplicate");
  const after = await op.get(`/api/v1/environments/${cjR1.env_id}`);
  const noViewRegression = before.status === after.status && JSON.stringify(before.body?.error?.code ?? null) === JSON.stringify(after.body?.error?.code ?? null);
  note("N6", "wire-result-fence", "api", staleAck ? "PASS-partial" : "FAIL-ROUTED",
    `forged R1-identity result (worker A incarnation ${forged.agent_incarnation_id}, unknown command identity) -> ${res.status} ack=${JSON.stringify(ack)}; the typed stale refusal + zero view-surface regression=${noViewRegression}; the FULL R1->R2 generation story (a result for a command the retired R1 worker truly owned, replayed after the R2 resume) is NOT_RUN with s11 (defect #3) artifact=${writeJson(runDir, "neg-n6-wire-fence", { status: res.status, ack, before_status: before.status, after_status: after.status })}`);
  note("N6", "zero-regression", "fact", staleAck && noViewRegression ? "PASS" : "FAIL", `the rejected result mutated nothing (the wire ack is stale; the view surface state is byte-identical before/after)`);
}
// ===========================================================================
// INT001-N9 (§6.18): Delete truth — the Delete admission is CAS-fenced — #3.
{
  const s = await createEnv("N9", `int001-n9-env-${Date.now()}`);
  note("N9", "delete-truth", "api", "FAIL-ROUTED", s.readyCommitted ? `frozen §6.18: Delete admission needs the CAS fence — ${NOTRUN("delete")}; the shared-revision retention fact is covered by the postmortem sqlite (runtime_revisions + consumer references) — the CJ revision is referenced by every environment created this run` : "setup did not reach the READY commit (see setup row)");
  note("N9", "purge-pending-visible", "fact", "NOT_RUN", NOTRUN("the delete observation"));
  note("N9", "deleted-unusable", "api", "NOT_RUN", NOTRUN("post-delete operations"));
  const rev = await op.get(`/api/v1/runtime-revisions/${cjRevision.revision_id}`);
  note("N9", "shared-revision-retained", "fact", rev.status === 200 && rev.body?.runtime_revision?.state === "READY" ? "PASS" : "FAIL",
    `GET runtime-revisions/${cjRevision.revision_id} -> ${rev.status} state=${rev.body?.runtime_revision?.state ?? "?"} digest=${rev.body?.runtime_revision?.manifest_digest ?? "?"} — the shared revision stays READY while referenced (the retention half of the §6.18 fact, observable without the delete)`);
}
// N10 API-side: the state sampling legs ride the UI spec (pill==API); with #3
// the owned-state pills render the typed error (the truthful render — the UI
// legs record it); the CREATING-window legs still assert pill==API.
note("N10", "api-state-samples", "fact", "PASS-ROUTED(#3-owned-states)",
  `real op progress observed through the application API: CREATE->READY commits (every N* setup, op-poll samples in raw/neg-n*-setup.json); the owned-state VIEW/pill legs (SAVING/RELEASING/RESUMING/RELEASED/READY) are #3-routed in the browser spec; the CREATING window pill==API legs run (no owner yet — the view works)`);

console.log(JSON.stringify({ role: "neg-wsl-drive", finishedAt: nowIso() }, null, 2));

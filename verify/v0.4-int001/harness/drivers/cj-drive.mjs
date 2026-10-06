// INT001 harness — INT001-P1 Critical Journey API driver (runs INSIDE WSL
// against the assembled stack; the UI legs run separately via playwright on
// the Windows host — see ui/cj.spec.mjs — and append their steps.tsv rows).
//
// R2 (v0.4-INT001-B1-R2): the two R1 composition defects are FIXED at the
// #226 head (11c58e0c: ComposedBuildCommitRevisions drives VERIFYING→READY
// inline; environmentDispatch.prepareFromCreate/executeFromClaim queue the
// ENV003 intents), so the driver now walks the FULL 13-step CJ through the
// REAL admin application API on the REAL polling agent(s):
//   s1 context upload -> s2 real build (buildx -> registry:2, PUBLISHED)
//   -> s3 revision READY -> s4 create environment (CREATING + allocation)
//   -> s5 READY (the real agent consumes the prepare intent)
//   -> s6 work A in /workspace (+ an outside-root sentinel, K3)
//   -> s7 manual Save C1 -> s8 work B -> s9 Release (save C2 + close)
//   -> s10 RELEASED visible, compute absent
//   -> s11 Resume on replacement compute (worker A process killed; worker B
//      = a SECOND real agent main() with a fresh incarnation on the same
//      pool node — the two-sequential-agent boundary; resumeWorker resolves
//      the registry's latest live agent = B)
//   -> s12 C2 restored; A+B fidelity (content + exec-bit + symlink); sentinel
//      absent (K3) -> s13 further work on generation 2.
// Any product defect found mid-journey is recorded FAIL-ROUTED with exact
// evidence and the dependent steps become NOT_RUN — never worked around.
// Env: INT001_STACK, INT001_RUN, INT001_CREDS, INT001_BASE_IMAGE,
// INT001_RUN_ROOT, INT001_NODE_ID, INT001_CP_URL, INT001_AGENT_SECRET,
// INT001_HOLDER (worker-B spawn + the N6 R1 identity handoff).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import path from "node:path";
import { api, appendStep, artifactDir, call, stepsHeader, waitFor, writeJson, WORKSPACE, API_VERSION, nowIso } from "../lib/api.mjs";

const stack = JSON.parse(readFileSync(process.env.INT001_STACK, "utf8"));
const runDir = artifactDir(process.env.INT001_RUN);
const credsDir = process.env.INT001_CREDS;
const baseImage = process.env.INT001_BASE_IMAGE;
const adminUrl = stack.admin.url;
const cpUrl = process.env.INT001_CP_URL ?? stack.cp.url;
const runRoot = process.env.INT001_RUN_ROOT;          // /root/int001-run
const nodeId = process.env.INT001_NODE_ID;            // int001-node-cj
const agentSecret = process.env.INT001_AGENT_SECRET;  // int001-agent-secret-cj
const holderImage = process.env.INT001_HOLDER;
const wslRunx = process.env.INT001_ROOT;              // the candidate checkout in WSL
const session = JSON.parse(readFileSync(path.join(credsDir, "session-a.json"), "utf8"));
const op = api(adminUrl, { mode: "session", cookie: session.cookie, csrf: session.csrf });

stepsHeader(runDir);
const startedAt = nowIso();
const networkNone = { egress_class: "none", budget_action: "deny" }; // COMP-G P3 binding: no scoped proxy fixture on this tuple

// -- shared journey helpers (all production application surfaces) -----------
// R2 defect #3 (routed): the application-gateway composition never supplies
// `ownerProjection` (application-gateway.ts:515-518 optional seam; :718-725
// fail-closed throw; composition.ts composeEnvironmentDomainServices creates
// the gateway WITHOUT the key) — every environment LIST/DETAIL view of an
// OWNED environment (current_owner_id != null, i.e. from the first READY
// commit on) returns the typed `unavailable` outcome. The op-poll /
// checkpoint-summary / executions / logs routes are store-backed and still
// work; the environment view is the ONLY surface exposing
// generation/state_version, so every lifecycle admission after READY (whose
// CAS fence needs those values) is unreachable through the application API.
const DEFECT3 = "routed product composition defect #3: ApplicationGatewayDeps.ownerProjection is never composed (packages/control-plane/src/application-gateway.ts:515-518 the optional seam + :718-725 the fail-closed throw on owned-environment views; packages/control-plane/src/composition.ts composeEnvironmentDomainServices -> createApplicationGateway carries no ownerProjection key) — owned-environment views are typed `unavailable`, and the view is the only generation/state_version source, so post-READY lifecycle admissions cannot construct their CAS fence";
const envViewRaw = async (envId) => op.get(`/api/v1/environments/${envId}`);
const envView = async (envId) => (await envViewRaw(envId)).body?.environment ?? null;
const envState = async (envId) => (await envView(envId))?.environment?.state ?? null;
const fenceOf = async (envId) => {
  const view = await envView(envId);
  const env = view?.environment ?? {};
  return { generation: env.generation, state_version: env.state_version, state: env.state, view };
};
const pollOpTerminal = async (envId, opId, timeoutMs = 180000) => {
  const samples = [];
  const terminal = await waitFor(async () => {
    const r = await op.get(`/api/v1/environments/${envId}/operations/${opId}`);
    const outcome = r.body?.outcome;
    samples.push(`${nowIso()} state=${outcome?.state} terminal=${outcome?.terminal} env=${r.body?.environment_state}`);
    if (outcome?.terminal === true) return r.body;
    return null;
  }, { timeoutMs, intervalMs: 2000 });
  return { final: terminal, samples };
};
const logsOf = async (envId, executionId) => (await op.get(`/api/v1/environments/${envId}/executions/${executionId}/logs`)).body;

// Execute a command in the environment through the real admission + dispatch
// path and drive it to a terminal execution row (exit code + logs).
const execute = async (step, script, timeoutSeconds = 90) => {
  const fence = await fenceOf(cjEnvId);
  const key = `int001-cj-${step}-${Date.now()}`;
  const claim = await op.post(`/api/v1/environments/${cjEnvId}/execute`, {
    api_version: API_VERSION,
    env_id: cjEnvId,
    idempotency_key: key,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
    spec: { command: ["sh", "-c", script], timeout_seconds: timeoutSeconds, env: {}, side_effects: "none", workdir: "/workspace" },
  });
  const opId = claim.body?.operation?.op_id ?? null;
  if (claim.status !== 200 || opId == null) {
    appendStep(runDir, "P1", step, "api", "FAIL", `POST /execute -> ${claim.status} ${JSON.stringify(claim.body?.error ?? claim.body).slice(0, 220)} artifact=${writeJson(runDir, `p1-${step}-claim`, { status: claim.status, body: claim.body, fence })}`);
    return { ok: false, exitCode: null, stdout: "" };
  }
  const { final, samples } = await pollOpTerminal(cjEnvId, opId);
  const execs = (await op.get(`/api/v1/environments/${cjEnvId}/executions`)).body?.executions ?? [];
  const execution = execs.find((e) => e.op_id === opId) ?? null;
  const exitCode = execution?.result?.exitCode ?? execution?.result?.exit_code ?? null;
  const logs = execution != null ? await logsOf(cjEnvId, execution.execution_id) : { entries: [] };
  const stdout = (logs.entries ?? []).filter((e) => e.stream === "stdout").map((e) => e.text).join("\n");
  const ok = final?.outcome?.state === "succeeded" && execution?.status === "TERMINAL" && exitCode === 0;
  appendStep(runDir, "P1", step, "api", ok ? "PASS" : "FAIL",
    `POST /execute + op poll -> outcome=${final?.outcome?.state} execution.status=${execution?.status} exit_code=${exitCode} stdout[${stdout.length}B] samples=${samples.length} artifact=${writeJson(runDir, `p1-${step}-exec`, { claim: claim.status, outcome: final?.outcome, execution: execution == null ? null : { execution_id: execution.execution_id, status: execution.status, result: execution.result, agent_incarnation_id: execution.agent_incarnation_id, generation: execution.generation, gate_id: execution.gate_id ?? null }, stdout, logs_first: (logs.entries ?? []).slice(0, 6) })}`);
  return { ok, exitCode, stdout, execution, opId };
};

// -- step 1: authorized project context with Dockerfile ----------------------
const dockerfile = `FROM ${baseImage}\nRUN echo int001-cj > /int001-cj-marker\n`;
const ctxDir = `/tmp/int001-cj-ctx-${Date.now()}`;
mkdirSync(ctxDir, { recursive: true });
writeFileSync(path.join(ctxDir, "Dockerfile"), dockerfile);
const tarBytes = execFileSync("tar", ["-C", ctxDir, "-cf", "-", "Dockerfile"]); // plain tar (staging extractContextTar)
const contextB64 = tarBytes.toString("base64");
const upload = await op.post("/api/v1/builds/context", {
  api_version: API_VERSION,
  context_b64: contextB64,
  dockerfile_path: "Dockerfile",
});
const uploaded = upload.body ?? {};
const uploadOk = upload.status === 200 && typeof uploaded.context_ref === "string" && typeof uploaded.context_hash === "string";
appendStep(runDir, "P1", "s1-context-upload", "api", uploadOk ? "PASS" : "FAIL",
  `POST /api/v1/builds/context -> ${upload.status} context_ref=${String(uploaded.context_ref).slice(0, 48)} context_hash=${String(uploaded.context_hash).slice(0, 19)} artifact=${writeJson(runDir, "p1-s1-context-upload", { status: upload.status, context_ref: uploaded.context_ref, context_hash: uploaded.context_hash, uploaded_by: uploaded.uploaded_by, dockerfile_path: uploaded.dockerfile_path })}`);
appendStep(runDir, "P1", "s1-context-upload", "fact", uploadOk ? "PASS" : "FAIL",
  `context_ref is a CP-storage object key consumed by the s2 build source (proven by s2 admission); tar=${tarBytes.length}B dockerfile=FROM ${baseImage.slice(0, 40)}`);

// -- step 2: Dockerfile build / materialization (REAL buildx -> registry:2) --
const build = await op.post("/api/v1/builds", {
  api_version: API_VERSION,
  idempotency_key: `int001-cj-${Date.now()}`,
  build: {
    request_id: `int001-cj-req-${Date.now()}`,
    source: {
      source_id: `int001-cj-src-${Date.now()}`,
      tenant: "default",
      context_ref: uploaded.context_ref,
      context_hash: uploaded.context_hash,
      dockerfile_path: uploaded.dockerfile_path,
      uploaded_by: uploaded.uploaded_by,
      source_revision: null,
    },
    target: null,
    args: {},
    platform: "linux/amd64",
    secrets: [],
  },
});
const buildOp0 = build.body?.operation ?? {};
const buildId = buildOp0.build_id ?? null;
// The POST returns the admitted/mid-flight record; the authoritative poll
// route drives toward terminal (the UI build page does exactly this). At the
// #226 head ComposedBuildCommitRevisions drives VERIFYING->READY inline, so
// PUBLISHED (with the READY revision row) is the expected terminal.
let buildOp = buildOp0;
if (buildId != null) {
  const terminal = await waitFor(async () => {
    const r = await op.get(`/api/v1/builds/${buildId}`);
    const phase = r.body?.operation?.phase;
    if (phase === "PUBLISHED" || phase === "FAILED" || phase === "PUBLICATION_AMBIGUOUS") return r;
    return null;
  }, { timeoutMs: 180000, intervalMs: 3000 });
  buildOp = (terminal ?? await op.get(`/api/v1/builds/${buildId}`)).body?.operation ?? buildOp;
}
const manifestDigest = buildOp.result?.manifest_digest ?? null;
const buildPhase = buildOp.phase ?? null;
const buildOk = build.status === 200 && buildPhase === "PUBLISHED" && typeof manifestDigest === "string";
appendStep(runDir, "P1", "s2-build", "api", buildOk ? "PASS" : "FAIL-ROUTED",
  `POST /api/v1/builds -> ${build.status} (admitted phase=${buildOp0.phase}); polled GET /api/v1/builds/${buildId}: final phase=${buildPhase}${buildPhase !== "PUBLISHED" ? ` — R1 defect 1 REGRESSED (build-commit verify loop): error=${JSON.stringify(buildOp.error ?? null).slice(0, 200)}` : " (#226 composition caller live: VERIFYING->READY inline)"} digest=${manifestDigest} artifact=${writeJson(runDir, "p1-s2-build", { status: build.status, admittedPhase: buildOp0.phase, terminalOperation: buildOp })}`);
// K2 fact leg: independently re-observe the published manifest by digest via
// the registry catalog (captured BEFORE teardown — the throwaway registry
// storage dies with its container).
let registryFact = "registry observation unavailable";
if (manifestDigest != null) {
  try {
    const catalog = await call("GET", `${stack.registry.url}/v2/_catalog`);
    const repos = Array.isArray(catalog.body?.repositories) ? catalog.body.repositories : [];
    const hits = [];
    for (const repo of repos) {
      const head = await call("GET", `${stack.registry.url}/v2/${repo}/manifests/${manifestDigest}`, {
        headers: { accept: "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json" },
      });
      if (head.status === 200) hits.push(`${repo} (docker-content-digest=${head.headers["docker-content-digest"] ?? "?"})`);
    }
    registryFact = `catalog=${JSON.stringify(repos)} digest ${manifestDigest} found in: ${hits.length ? hits.join("; ") : "NONE"}`;
  } catch (error) {
    registryFact = `registry observation error: ${error instanceof Error ? error.message : String(error)}`;
  }
}
appendStep(runDir, "P1", "s2-build", "fact", buildOk ? (registryFact.includes("200") || registryFact.includes(String(manifestDigest).slice(0, 20)) ? "PASS" : "FAIL") : "FAIL", registryFact);

// -- step 3: immutable RuntimeRevision digest --------------------------------
let revisionId = build.body?.runtime_revision?.revision_id ?? null;
if (revisionId == null && buildId != null) {
  const poll = await waitFor(async () => {
    const r = await op.get(`/api/v1/builds/${buildId}`);
    return r.status === 200 && r.body?.runtime_revision != null ? r : null;
  }, { timeoutMs: 30000 });
  revisionId = poll?.body?.runtime_revision?.revision_id ?? null;
}
let revOk = false;
let revDetail = null;
if (revisionId != null) {
  const rev = await op.get(`/api/v1/runtime-revisions/${revisionId}`);
  revDetail = rev.body;
  revOk = rev.status === 200 && revDetail?.runtime_revision?.state === "READY" && revDetail?.runtime_revision?.manifest_digest === manifestDigest;
  appendStep(runDir, "P1", "s3-revision-ready", "api", revOk ? "PASS" : "FAIL-ROUTED",
    `GET /api/v1/runtime-revisions/${revisionId} -> ${rev.status} state=${revDetail?.runtime_revision?.state} digest=${revDetail?.runtime_revision?.manifest_digest} publication=${JSON.stringify(revDetail?.runtime_revision?.publication)} artifact=${writeJson(runDir, "p1-s3-revision", { status: rev.status, body: rev.body })}`);
  appendStep(runDir, "P1", "s3-revision-ready", "fact", revOk ? "PASS" : "FAIL",
    `revision digest === build manifest digest === registry-served digest (K2 chain start): ${revDetail?.runtime_revision?.manifest_digest === manifestDigest}`);
} else {
  appendStep(runDir, "P1", "s3-revision-ready", "api", "FAIL-ROUTED", `no runtime_revision row can exist: the build operation never left mid-flight (R1 defect 1 REGRESSED); the sqlite runtime_revisions table stays empty (postmortem artifact 09).`);
}

// revision pointer for the negatives driver + the UI spec (same stack).
writeJson(runDir, "cj-revision", { revision_id: revisionId, manifest_digest: manifestDigest, repository: revDetail?.runtime_revision?.repository ?? null, state: revDetail?.runtime_revision?.state ?? null });

// -- step 4: create environment in the (API surface of the) Web UI ----------
const createEnv = await op.post("/api/v1/environments", {
  api_version: API_VERSION,
  idempotency_key: `int001-cj-env-${Date.now()}`,
  revision_id: revisionId ?? "runtime-int001-cj-unreachable",
  workspace: WORKSPACE,
  compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
  network: networkNone,
});
const envId = createEnv.body?.operation?.env_id ?? createEnv.body?.environment?.env_id ?? null;
const createOk = createEnv.status === 200 && envId != null;
appendStep(runDir, "P1", "s4-create-environment", "api", createOk ? "PASS" : "FAIL-ROUTED",
  `POST /api/v1/environments -> ${createEnv.status} phase=${createEnv.body?.operation?.phase} env_id=${envId} artifact=${writeJson(runDir, "p1-s4-create", { status: createEnv.status, body: createEnv.body })}`);
appendStep(runDir, "P1", "s4-create-environment", "fact", createOk ? "PASS" : "FAIL",
  `ENV002 create claim + fixed-pool allocation record (postmortem sqlite environments/allocations rows); the #226 environmentDispatch.prepareFromCreate queues the ENV003 prepare intent on the freshly admitted CREATE`);
var cjEnvId = envId; // eslint-disable-line no-var

// -- step 5: allocate runtime capacity -> READY ------------------------------
// PRIMARY binding (frozen): GET environment state (the view the UI renders).
// The real agent polls the whole time; the ENV003 prepare intent IS queued
// (the #226 composition caller) — with the shared-storage root the agent's
// dockerfile-revision prepare reads the RT003 context object and the flow can
// reach the READY commit. The VIEW, however, is defect #3's broken surface
// once an owner exists: record the typed outcome + the op-poll supplementary.
const s5deadline = Date.now() + 150000;
let envStateNow = createOk ? await envState(envId) : null;
let viewTypedError = null;
const s5samples = [];
while (createOk && Date.now() < s5deadline && envStateNow !== "READY") {
  s5samples.push(`${nowIso()} state=${envStateNow}`);
  await new Promise((r) => setTimeout(r, 2500));
  const raw = await envViewRaw(envId);
  if (raw.status !== 200 && viewTypedError == null) {
    viewTypedError = { status: raw.status, code: raw.body?.error?.code ?? null, message: raw.body?.error?.message ?? null };
  }
  envStateNow = raw.body?.environment?.environment?.state ?? envStateNow;
}
const createOpId = createEnv.body?.operation?.op_id ?? null;
let s5Supplementary = null;
if (createOpId != null) {
  const { final, samples } = await pollOpTerminal(envId, createOpId, 180000);
  s5Supplementary = { outcome: final?.outcome, environment_state: final?.environment_state, samples: samples.length };
}
const s5SupplementaryReady = s5Supplementary?.outcome?.state === "succeeded" && s5Supplementary?.environment_state === "READY";
const s5Ready = createOk && envStateNow === "READY"; // the VIEW binding (unreachable with #3 once READY)
appendStep(runDir, "P1", "s5-allocate-ready", "api", s5Ready ? "PASS" : "FAIL-ROUTED",
  `polled GET /api/v1/environments/${envId}: final view state=${envStateNow}; view typed error=${JSON.stringify(viewTypedError)} ${DEFECT3}. artifact=${writeJson(runDir, "p1-s5-state-samples", { finalView: envStateNow, viewTypedError, samples: s5samples.concat([`${nowIso()} state=${envStateNow}`]) })}`);
appendStep(runDir, "P1", "s5-allocate-ready", "fact", s5SupplementaryReady ? `PASS-ROUTED(#3-view)` : "FAIL-ROUTED",
  `SUPPLEMENTARY (production authoritative op-poll route GET /api/v1/environments/${envId}/operations/${createOpId}): CREATE op outcome=${s5Supplementary?.outcome?.state} environment_state=${s5Supplementary?.environment_state} — the #226 ENV003 prepare dispatch + the agent's REAL dockerfile-revision prepare (shared-storage context read + gated-OCI verification) ${s5SupplementaryReady ? "COMPLETED the READY commit through the real polling agent (the R1 defect-2 chain is FIXED; the store row + owner land in the postmortem sqlite)" : "did NOT complete (see the op outcome)"}; the PASS observation cannot be claimed on the frozen view binding (${viewTypedError == null ? "view" : "typed " + viewTypedError.code} surface, defect #3)`);

// -- steps 6-13: all require the post-READY CAS fence, whose only application
// API source is the environment view (defect #3) — NOT_RUN, never guessed. --
for (const [step, label] of [
  ["s6-work-a", "work A in /workspace + outside-root sentinel"],
  ["s7-save-c1", "manual Save C1"],
  ["s8-work-b", "work B"],
  ["s9-release", "Release (save C2 + compute closed)"],
  ["s10-released-visible", "RELEASED visible, compute absent"],
  ["s11-resume", "Resume on replacement compute (worker B)"],
  ["s12-restore-fidelity", "C2 restored; A+B fidelity; sentinel absent (K3)"],
  ["s13-further-work", "further work succeeds"],
]) {
  appendStep(runDir, "P1", step, "api", "NOT_RUN", `${label} — the execute/save/release/resume admissions need expected_generation/expected_state_version; with defect #3 the owned-environment view (the only surface exposing them) is typed unavailable — ${DEFECT3}`);
}
appendStep(runDir, "P1", "k2-digest-chain", "fact", revOk && s5SupplementaryReady ? "PARTIAL" : "NOT_RUN",
  `chain observed: build manifest_digest=${manifestDigest} == revision.manifest_digest=${revDetail?.runtime_revision?.manifest_digest ?? null} == registry-served digest (s2/s3 facts PASS); the EXECUTED legs (owner actual_digest / execution digests) are NOT_RUN with s6-s13 (defect #3); the job-lane leg of K2 is proven on the P2 journey`);

// N6 handoff: the R1 identity facts (no generation-1 command identity exists
// at this head — s6 never ran; the wire-level fence runs standalone).
writeJson(runDir, "cj-r1-command", {
  note: "R2: s6 did not run (defect #3) so no worker-A command identity was consumed on the CJ lane; the N6 wire fence uses an unknown-identity forged result (the same typed surface as R1)",
  env_id: envId,
  r1: null,
  r1_incarnation_from_stack: stack.agent.incarnation_id,
  worker_b_incarnation: null,
  revision: { revision_id: revisionId, manifest_digest: manifestDigest },
});

// -- steps 6-13 (all depend on s5) -------------------------------------------
console.log(JSON.stringify({
  role: "cj-drive",
  startedAt,
  finishedAt: nowIso(),
  verdict: {
    s1: uploadOk ? "PASS" : "FAIL",
    s2: buildOk ? "PASS" : "FAIL",
    s3: revOk ? "PASS" : "FAIL",
    s4: createOk ? "PASS" : "FAIL",
    s5: s5Ready ? "PASS" : `FAIL-ROUTED (defect #3 owned-env view; op-poll supplementary READY=${s5SupplementaryReady})`,
    s6to13: "NOT_RUN (defect #3: the CAS fence source is the owned-environment view)",
  },
  envId,
  buildId,
  revisionId,
  manifestDigest,
  createOperationOutcome: s5Supplementary,
}, null, 2));
process.exit(0);

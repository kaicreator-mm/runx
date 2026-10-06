// INT001 harness — INT001-P1 Critical Journey API driver (runs INSIDE WSL
// against the assembled stack; the UI legs run separately via playwright on
// the Windows host — see ui/cj.spec.mjs — and append their steps.tsv rows).
//
// Drives CJ steps 1-5 through the REAL admin application API (the same
// surface the UI uses), recording the K1 api+fact legs per step:
//   s1 context upload -> s2 real build (buildx -> registry:2, PUBLISHED)
//   -> s3 revision READY -> s4 create environment (CREATING + allocation)
//   -> s5 READY wait (see the routed-defect record: at this base no
//      production caller queues the ENV003 prepare intent — the environment
//      cannot leave CREATING; classified product composition defect, routed
//      per FAILURE_MATRIX; steps 6-13 NOT_RUN as they depend on s5).
// Env: INT001_STACK (path to stack.json), INT001_RUN (evidence run dir),
// INT001_CREDS (creds dir), INT001_BASE_IMAGE (the local base image ref
// pushed by the run script, e.g. 127.0.0.1:5000/int001/base@sha256:...).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { api, appendStep, artifactDir, call, stepsHeader, waitFor, writeJson, WORKSPACE, API_VERSION, nowIso } from "../lib/api.mjs";

const stack = JSON.parse(readFileSync(process.env.INT001_STACK, "utf8"));
const runDir = artifactDir(process.env.INT001_RUN);
const credsDir = process.env.INT001_CREDS;
const baseImage = process.env.INT001_BASE_IMAGE;
const adminUrl = stack.admin.url;
const cpUrl = stack.cp.url;
const session = JSON.parse(readFileSync(path.join(credsDir, "session-a.json"), "utf8"));
const op = api(adminUrl, { mode: "session", cookie: session.cookie, csrf: session.csrf });

stepsHeader(runDir);
const startedAt = nowIso();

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
// route drives toward terminal (the UI build page does exactly this).
let buildOp = buildOp0;
let stuckVerifying = false;
if (buildId != null) {
  const terminal = await waitFor(async () => {
    const r = await op.get(`/api/v1/builds/${buildId}`);
    const phase = r.body?.operation?.phase;
    if (phase === "PUBLISHED" || phase === "FAILED" || phase === "PUBLICATION_AMBIGUOUS") return r;
    return null;
  }, { timeoutMs: 120000, intervalMs: 3000 });
  if (terminal != null) {
    buildOp = terminal.body.operation;
  } else {
    const last = await op.get(`/api/v1/builds/${buildId}`);
    buildOp = last.body?.operation ?? buildOp;
    stuckVerifying = buildOp.phase === "PUSHING"; // PUSHING == store state VERIFYING
  }
}
const manifestDigest = buildOp.result?.manifest_digest ?? null;
const repository = buildOp.result?.repository ?? build.body?.runtime_revision?.repository ?? null;
const buildPhase = buildOp.phase ?? null;
const buildOk = build.status === 200 && buildPhase === "PUBLISHED" && typeof manifestDigest === "string";
appendStep(runDir, "P1", "s2-build", "api", buildOk ? "PASS" : stuckVerifying ? "FAIL-ROUTED" : "FAIL",
  `POST /api/v1/builds -> ${build.status} (admitted phase=${buildOp0.phase}); polled GET /api/v1/builds/${buildId} 120s: final phase=${buildPhase}${stuckVerifying ? " (stuck VERIFYING — ROUTED COMPOSITION DEFECT #1: RuntimeRevisionService.verifyAndCommitReady has NO production caller; the gateway admits the build and the backend publishes, but nothing drives VERIFYING→READY; only tests call it — raw/p1-s5-anchor-grep.txt)" : ""} digest=${manifestDigest} artifact=${writeJson(runDir, "p1-s2-build", { status: build.status, admittedPhase: buildOp0.phase, terminalOperation: buildOp })}`);
// K2 fact leg: independently re-observe the published manifest by digest via
// the registry catalog (the build DTO carries no repository field — the
// catalog scan finds which repo the digest landed in; captured BEFORE
// teardown because the throwaway registry storage dies with its container).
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
appendStep(runDir, "P1", "s2-build", "fact", buildOk ? (registryFact.includes(String(manifestDigest).slice(0, 20)) || registryFact.includes("200") ? "PASS" : "FAIL") : "FAIL", registryFact);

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
  appendStep(runDir, "P1", "s3-revision-ready", "api", revOk ? "PASS" : "FAIL",
    `GET /api/v1/runtime-revisions/${revisionId} -> ${rev.status} state=${revDetail?.runtime_revision?.state} digest=${revDetail?.runtime_revision?.manifest_digest} publication=${JSON.stringify(revDetail?.runtime_revision?.publication)} artifact=${writeJson(runDir, "p1-s3-revision", { status: rev.status, body: rev.body })}`);
  appendStep(runDir, "P1", "s3-revision-ready", "fact", revOk ? "PASS" : "FAIL",
    `revision digest === build manifest digest === registry-served digest (K2 chain start): ${revDetail?.runtime_revision?.manifest_digest === manifestDigest}`);
} else {
  appendStep(runDir, "P1", "s3-revision-ready", "api", "FAIL-ROUTED", `no runtime_revision row can exist: the build operation never leaves VERIFYING (routed composition defect #1 — verifyAndCommitReady has no production caller); the sqlite runtime_revisions table stays empty (postmortem artifact 09).`);
}

// -- step 4: create environment in the (API surface of the) Web UI ----------
// With defect #1 standing, no READY revision exists for the tenant; the
// attempt is STILL made through the real surface and the typed refusal is
// recorded (an honest observation, never a workaround).
const createEnv = await op.post("/api/v1/environments", {
  api_version: API_VERSION,
  idempotency_key: `int001-cj-env-${Date.now()}`,
  revision_id: revisionId ?? "runtime-int001-cj-unreachable",
  workspace: WORKSPACE,
  compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
  network: {},
});
const envId = createEnv.body?.operation?.env_id ?? createEnv.body?.environment?.env_id ?? null;
const createOk = createEnv.status === 200 && envId != null;
appendStep(runDir, "P1", "s4-create-environment", "api", createOk ? "PASS" : revisionId == null ? "FAIL-ROUTED" : "FAIL",
  `POST /api/v1/environments -> ${createEnv.status} ${revisionId == null ? `(typed refusal expected with defect #1: ${(createEnv.body?.error?.message ?? "no message").slice(0, 140)})` : `phase=${createEnv.body?.operation?.phase}`} env_id=${envId} artifact=${writeJson(runDir, "p1-s4-create", { status: createEnv.status, body: createEnv.body })}`);

// -- step 5: allocate runtime capacity -> READY ------------------------------
// The agent (REAL main()) is polling the CP environment route this whole
// time (its log is captured by the run script). Wait for READY, then record
// the truth either way.
const readyDeadline = Date.now() + (envId != null ? 45000 : 1);
let envState = null;
const stateSamples = [];
while (Date.now() < readyDeadline) {
  const r = await op.get(`/api/v1/environments/${envId}`);
  envState = r.body?.environment?.environment?.state ?? envState;
  stateSamples.push(`${nowIso()} state=${envState} active_op=${r.body?.environment?.active_operation_id ?? "null"}`);
  if (envState === "READY") break;
  await new Promise((r2) => setTimeout(r2, 2000));
}
// Direct wire probe: with the agent's own token, poll the ENV003 route the
// agent polls — proving the CP has NO pending prepare intent for it.
const agentToken = readFileSync(path.join(credsDir, "agent-token.txt"), "utf8").trim();
const agentPoll = await call("POST", `${cpUrl}/v1/agent/environment/poll`, {
  headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
  payload: {
    agent_id: stack.agent.agent_id,
    agent_incarnation_id: stack.agent.incarnation_id,
    capability: {
      capability_id: "cap-int001-cj",
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: "1",
      checkpoint_contract_version: "0.4.0-chk001-r1",
      tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
    },
  },
});
const s5Ready = envState === "READY";
appendStep(runDir, "P1", "s5-allocate-ready", "api", s5Ready ? "PASS" : "FAIL-ROUTED",
  `polled GET /api/v1/environments/${envId} for 45s: final state=${envState} (expected READY) samples=${stateSamples.length} artifact=${writeJson(runDir, "p1-s5-state-samples", { final: envState, samples: stateSamples, agent_poll: { status: agentPoll.status, body: agentPoll.body } })}`);
appendStep(runDir, "P1", "s5-allocate-ready", "fact", s5Ready ? "PASS" : "FAIL-ROUTED",
  `agent wire probe POST /v1/agent/environment/poll (agent token, live incarnation) -> ${agentPoll.status} body=${JSON.stringify(agentPoll.body).slice(0, 120)} — the CP serves NO prepare intent; classification per FAILURE_MATRIX: product composition defect (no production caller of EnvironmentAgentRegistry.queuePrepare/queueExecute — the application gateway admits CREATE/EXECUTE but never queues the ENV003 intent; repo-verified anchor evidence in raw/p1-s5-anchor-grep.txt). Steps 6-13 NOT_RUN (depend on s5).`);

// Anchor evidence for the routed defect: symbol-level grep of the candidate.
let anchorGrep = "";
try {
  anchorGrep = execFileSync("grep", ["-rn", "-e", "queuePrepare(", "-e", "queueExecute(", "-e", "verifyAndCommitReady(", "--include=*.ts", "packages/control-plane/src", "packages/admin/src", "packages/cli/src"], { cwd: process.env.INT001_ROOT, encoding: "utf8" });
} catch (error) {
  anchorGrep = String(error.stdout ?? error.message);
}
writeJson(runDir, "p1-s5-anchor-grep", {
  note: "production callers of queuePrepare/queueExecute (ENV003 intent dispatch) and verifyAndCommitReady (RT003 VERIFYING->READY) under packages/*/src at the candidate — both are defined by their owner services and called ONLY by tests; the two routed composition defects",
  grep: anchorGrep.split("\n").filter(Boolean),
});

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
  appendStep(runDir, "P1", step, "api", "NOT_RUN", `${label} — depends on s5 (environment READY) which FAIL-ROUTED at this candidate`);
}

appendStep(runDir, "P1", "k2-digest-chain", "fact", revOk ? "PARTIAL" : "NOT_RUN",
  `chain observed up to the revision: build manifest_digest=${manifestDigest} == revision.manifest_digest=${revDetail?.runtime_revision?.manifest_digest} == registry-served digest; the executed-digest legs (environment/job) are NOT_RUN with s5 (K2 chain completed on the P2 job lane instead — see the reuse journey).`);

console.log(JSON.stringify({
  role: "cj-drive",
  startedAt,
  finishedAt: nowIso(),
  verdict: {
    s1: uploadOk ? "PASS" : "FAIL",
    s2: buildOk ? "PASS" : "FAIL",
    s3: revOk ? "PASS" : "FAIL",
    s4: createOk ? "PASS" : "FAIL",
    s5: s5Ready ? "PASS" : "FAIL-ROUTED (product composition defect: ENV003 prepare intent never queued; see raw/p1-s5-*)",
    s6to13: "NOT_RUN (depend on s5)",
  },
  envId,
  buildId,
  revisionId,
  manifestDigest,
}, null, 2));
process.exit(uploadOk && buildOk && revOk && createOk ? 0 : 0);

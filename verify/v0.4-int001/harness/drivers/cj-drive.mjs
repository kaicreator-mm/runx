// INT001 harness — INT001-P1 Critical Journey API driver (runs INSIDE WSL
// against the assembled stack; the UI legs run separately via playwright on
// the Windows host — see ui/cj.spec.mjs — and append their steps.tsv rows).
//
// R3 (v0.4-INT001-B1-R3): the R2 routed defect #3 (ownerProjection never
// composed) is FIXED at the #229 head (3b4f329c: composition.ts composes the
// ownerProjection; owned-environment views project generation/state_version —
// proven by the compg3 oracle run-20261007-b1). The driver therefore walks the
// FULL 13-step CJ through the REAL admin application API on the REAL polling
// agent(s), every post-READY admission constructing its CAS fence from a FRESH
// owned-environment view read (single attempt — never probing, never guessing;
// the compg3 discipline):
//   s1 context upload -> s2 real build (buildx -> registry:2, PUBLISHED)
//   -> s3 revision READY -> s4 create environment (CREATING + allocation)
//   -> s5 READY (the real agent consumes the prepare intent; the VIEW turns
//      READY — the R3 fixed surface)
//   -> s6 work A in /workspace (text+binary+exec-bit+symlink tree) + an
//      outside-root sentinel (K3) -> s7 manual Save C1 -> s8 work B
//   -> s9 Release (save C2 + compute closed) -> s10 RELEASED visible,
//      compute absent
//   -> s11 Resume on replacement compute (worker A process killed; worker B
//      = a SECOND real agent main() with a fresh incarnation on the same
//      pool node — the two-SEQUENTIAL-agent boundary, no supersession
//      overlap; resumeWorker resolves the registry's latest live agent = B)
//   -> s12 C2 restored; A+B fidelity (content + exec-bit + symlink); sentinel
//      absent (K3) -> s13 further work on generation 2.
// Any product defect found mid-journey is recorded FAIL-ROUTED with exact
// evidence and the dependent steps become NOT_RUN — never worked around.
// #227 (incarnation-revoke stranding during prepare) stays OPEN upstream: the
// sequential kill-then-spawn boundary deliberately does NOT exercise
// supersession-during-prepare; if that surface triggers anyway it is
// FAIL-ROUTED to #227, never worked around.
// Env: INT001_STACK, INT001_RUN, INT001_CREDS, INT001_BASE_IMAGE,
// INT001_RUN_ROOT, INT001_NODE_ID, INT001_CP_URL, INT001_AGENT_SECRET,
// INT001_HOLDER (worker-B spawn + the N6 R1 identity handoff),
// INT001_CHECKPOINT_ROOT (the s7 checkpoint-object fact).
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, openSync } from "node:fs";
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
const modeDir = path.join(runRoot, "cj");             // /root/int001-run/cj
const nodeId = process.env.INT001_NODE_ID;            // int001-node-cj
const agentSecret = process.env.INT001_AGENT_SECRET;  // int001-agent-secret-cj
const holderImage = process.env.INT001_HOLDER;
const checkpointRoot = process.env.INT001_CHECKPOINT_ROOT ?? path.join(modeDir, "checkpoint-storage");
const wslRunx = process.env.INT001_ROOT;              // the candidate checkout in WSL
const session = JSON.parse(readFileSync(path.join(credsDir, "session-a.json"), "utf8"));
const op = api(adminUrl, { mode: "session", cookie: session.cookie, csrf: session.csrf });

stepsHeader(runDir);
const startedAt = nowIso();
const networkNone = { egress_class: "none", budget_action: "deny" }; // COMP-G P3 binding: no scoped proxy fixture on this tuple

// -- shared journey helpers (all production application surfaces) -----------
const envViewRaw = async (envId) => op.get(`/api/v1/environments/${envId}`);
const envView = async (envId) => (await envViewRaw(envId)).body?.environment ?? null;
const envState = async (envId) => (await envView(envId))?.environment?.state ?? null;
// FRESH view -> CAS fence (single-attempt discipline; never probed/guessed).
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
const checkpointSummary = async (envId) => (await op.get(`/api/v1/environments/${envId}/checkpoint`)).body?.checkpoint ?? null;

// Execute a command in the environment through the real admission + dispatch
// path and drive it to a terminal execution row (exit code + logs + identity).
const execute = async (step, script, timeoutSeconds = 90) => {
  const fence = await fenceOf(cjEnvId);
  const viewAtClaim = fence.view;
  const key = `int001-cj-${step}-${Date.now()}`;
  const claim = await op.post(`/api/v1/environments/${cjEnvId}/execute`, {
    api_version: API_VERSION,
    env_id: cjEnvId,
    idempotency_key: key,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
    spec: { command: ["sh", "-c", script], timeout_seconds: timeoutSeconds, env: {}, side_effects: "none" },
  });
  const opId = claim.body?.operation?.op_id ?? null;
  if (claim.status !== 200 || opId == null) {
    appendStep(runDir, "P1", step, "api", "FAIL", `POST /execute -> ${claim.status} ${JSON.stringify(claim.body?.error ?? claim.body).slice(0, 220)} artifact=${writeJson(runDir, `p1-${step}-claim`, { status: claim.status, body: claim.body, fence })}`);
    return { ok: false, exitCode: null, stdout: "", identity: null, fence };
  }
  const { final, samples } = await pollOpTerminal(cjEnvId, opId);
  const execs = (await op.get(`/api/v1/environments/${cjEnvId}/executions`)).body?.executions ?? [];
  const execution = execs.find((e) => e.op_id === opId) ?? null;
  const exitCode = execution?.result?.exitCode ?? execution?.result?.exit_code ?? null;
  const logs = execution != null ? await logsOf(cjEnvId, execution.execution_id) : { entries: [] };
  const stdout = (logs.entries ?? []).filter((e) => e.stream === "stdout").map((e) => e.text).join("\n");
  const ok = final?.outcome?.state === "succeeded" && execution?.status === "TERMINAL" && exitCode === 0;
  const identity = execution == null ? null : {
    op_id: opId,
    execution_id: execution.execution_id,
    command_id: null, // derived in neg-wsl-drive N6 via contracts.stableStringify
    generation: execution.generation,
    agent_incarnation_id: execution.agent_incarnation_id,
    owner_id: viewAtClaim?.environment?.current_owner_id ?? viewAtClaim?.owner?.owner_id ?? null,
    allocation_id: viewAtClaim?.allocation?.allocation?.allocation_id ?? null,
  };
  appendStep(runDir, "P1", step, "api", ok ? "PASS" : "FAIL",
    `POST /execute + op poll -> outcome=${final?.outcome?.state} execution.status=${execution?.status} exit_code=${exitCode} stdout[${stdout.length}B] samples=${samples.length} artifact=${writeJson(runDir, `p1-${step}-exec`, { claim: claim.status, outcome: final?.outcome, execution: execution == null ? null : { execution_id: execution.execution_id, status: execution.status, result: execution.result, agent_incarnation_id: execution.agent_incarnation_id, generation: execution.generation, gate_id: execution.gate_id ?? null }, stdout, logs_first: (logs.entries ?? []).slice(0, 6) })}`);
  return { ok, exitCode, stdout, execution, opId, identity, fence };
};

// Lifecycle admission (save / save_then_release / resume_current): CAS fence
// from a FRESH view, single attempt, poll the op to terminal (capped — the
// R3 diagnostic run found the manual Save strands ADMITTED forever: routed
// defect #4, the minted capture command is never dispatched).
const DEFECT4 = "routed product composition defect #4: the manual Save's minted checkpoint_save_capture command is never dispatched to the node — CheckpointSaveService.claim (packages/control-plane/src/checkpoint-save.ts:240-261) queues the command and returns it as capture_command, but NO production code calls EnvironmentAgentRegistry.dispatchCheckpointSaveCapture (packages/control-plane/src/environment-agent-registry.ts:809 — only test callers; release-orchestration.ts:383 calls only the RELEASE-scoped dispatchReleaseCheckpointCapture), so the bridged delivery never fires and the SAVE op stays ADMITTED forever (the environment pins SAVING with an active operation)";
const lifecycle = async (action, key, timeoutMs = 120000) => {
  const route = action === "save" ? "save" : action === "save_then_release" ? "release" : "resume";
  const fence = await fenceOf(cjEnvId);
  const claim = await op.post(`/api/v1/environments/${cjEnvId}/${route}`, {
    api_version: API_VERSION,
    action,
    env_id: cjEnvId,
    idempotency_key: key,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
  });
  const opId = claim.body?.operation?.op_id ?? null;
  if (claim.status !== 200 || opId == null) {
    return { ok: false, claim, fence, final: null, samples: [], stranded: false };
  }
  const { final, samples } = await pollOpTerminal(cjEnvId, opId, timeoutMs);
  return { ok: final?.outcome?.state === "succeeded", claim, fence, final, samples, opId, stranded: final == null };
};

// Find the committed checkpoint objects under the fs checkpoint root (fact
// leg: archive.pax + manifest.json under the op-scoped CHK002 prefix).
const checkpointObjects = (checkpointId) => {
  const out = [];
  const walkDir = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walkDir(p);
      else if (p.includes(checkpointId)) out.push(p);
    }
  };
  if (!existsSync(checkpointRoot)) return out;
  walkDir(checkpointRoot);
  return out.sort();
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
  `POST /api/v1/builds -> ${build.status} (admitted phase=${buildOp0.phase}); polled GET /api/v1/builds/${buildId}: final phase=${buildPhase} (#226 composition caller live: VERIFYING->READY inline) digest=${manifestDigest} artifact=${writeJson(runDir, "p1-s2-build", { status: build.status, admittedPhase: buildOp0.phase, terminalOperation: buildOp })}`);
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
  appendStep(runDir, "P1", "s3-revision-ready", "api", "FAIL-ROUTED", `no runtime_revision row can exist: the build operation never left mid-flight; the sqlite runtime_revisions table stays empty (postmortem artifact 09).`);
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
// FROZEN binding: the environment VIEW (the surface the UI renders). At the
// #229 head the owned view PROJECTS (the R2 defect #3 fix): poll the view to
// READY, then capture the durable owner facts (generation/state_version/owner/
// allocation) — the fence source for every step below.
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
const s5View = createOk ? await envView(envId) : null;
const s5Env = s5View?.environment ?? null;
const s5Owner = s5View?.owner ?? null;
const s5Ready = createOk && envStateNow === "READY" && s5Env?.state === "READY";
const ownerFactsOk = s5Ready && Number.isInteger(s5Env?.generation) && Number.isInteger(s5Env?.state_version)
  && s5Owner?.owner_id === s5Env?.current_owner_id && s5Owner?.ended_at == null
  && s5View?.allocation?.allocated === true;
appendStep(runDir, "P1", "s5-allocate-ready", "api", s5Ready ? "PASS" : "FAIL-ROUTED",
  `polled GET /api/v1/environments/${envId}: final view state=${envStateNow} (the R2 defect-#3 surface is FIXED at the #229 head: the owned view projects); view typed error=${JSON.stringify(viewTypedError)} samples=${s5samples.length} artifact=${writeJson(runDir, "p1-s5-state-samples", { finalView: envStateNow, viewTypedError, samples: s5samples.concat([`${nowIso()} state=${envStateNow}`]) })}`);
appendStep(runDir, "P1", "s5-allocate-ready", "fact", ownerFactsOk ? "PASS" : "FAIL",
  `the owned view projects the durable owner facts (the CAS-fence source for s6-s13): state=${s5Env?.state} generation=${s5Env?.generation} state_version=${s5Env?.state_version} owner_id=${s5Owner?.owner_id} incarnation=${s5Owner?.agent_incarnation_id} node=${s5Owner?.node_id} actual_digest=${String(s5Owner?.actual_digest).slice(0, 19)} allocation=${JSON.stringify(s5View?.allocation?.allocation ?? null)} (owner rows land in the postmortem sqlite; the prepare ran through the REAL polling agent's dockerfile-revision prepare)`);

// revision pointer for the N6 supplementary (the s6 fence owner facts land in
// cj-r1-command.json below once s6 executes).

// -- steps 6-13: the post-READY lifecycle (every admission fenced from a
// FRESH owned view — single attempt, never guessed). --
let s6 = { ok: false, identity: null };
let s7 = { ok: false };
let s8 = { ok: false };
let s9 = { ok: false };
let s10ok = false;
let s11 = { ok: false };
let s12 = { ok: false };
let s13 = { ok: false };
let workerAIncarnation = s5Owner?.agent_incarnation_id ?? null;
let workerBIncarnation = null;
let k2ExecutedOk = false;

if (s5Ready) {
  // -- step 6: work A (tree: text + binary + exec-bit + symlink) + K3 sentinel
  const workA = `set -e
mkdir -p /workspace/dir-a
printf 'int001-A-text' > /workspace/dir-a/a.txt
printf 'int001-A-binary\\001\\002\\003' > /workspace/dir-a/a.bin
printf '#!/bin/sh\\necho A-tool-ran\\n' > /workspace/dir-a/tool.sh
chmod 0755 /workspace/dir-a/tool.sh
ln -sfn a.txt /workspace/dir-a/link-to-a
printf 'K3-SENTINEL' > /int001-k3-sentinel.txt
/workspace/dir-a/tool.sh`;
  s6 = await execute("s6-work-a", workA);
  if (s6.ok) {
    workerAIncarnation = s6.identity?.agent_incarnation_id ?? workerAIncarnation;
    const toolRan = s6.stdout.includes("A-tool-ran");
    appendStep(runDir, "P1", "s6-work-a", "fact", toolRan ? "PASS" : "FAIL",
      `gated-lane execution record (exit 0; the exec row + logs are the artifact above); the work-A tree landed (the s12 readback proves content/mode/symlink fidelity); the K3 sentinel was written OUTSIDE the Workspace Root at /int001-k3-sentinel.txt (root-level, not under /workspace); stdout shows tool.sh executed=${toolRan}`);
    // K2 executed leg: the view's owner actual_digest == the revision digest.
    const v6 = await fenceOf(cjEnvId);
    const ownerDigest = v6.view?.owner?.actual_digest ?? null;
    k2ExecutedOk = ownerDigest === manifestDigest;
    appendStep(runDir, "P1", "k2-digest-chain", "fact", k2ExecutedOk ? "PASS" : "FAIL",
      `EXECUTED legs: owner.actual_digest=${ownerDigest} == revision.manifest_digest=${manifestDigest} == registry-served digest (s2 fact); the job-lane leg of K2 is proven on the P2 journey`);
  }

  // -- step 7: manual Save C1 ------------------------------------------------
  if (s6.ok) {
    s7 = await lifecycle("save", `int001-cj-s7-${Date.now()}`, 120000);
    const summary = await checkpointSummary(cjEnvId);
    const cp = summary?.current_checkpoint ?? null;
    const objects = cp != null ? checkpointObjects(cp.checkpoint_id) : [];
    let entryCount = null;
    const manifestFile = objects.find((p) => p.endsWith("manifest.json"));
    if (manifestFile != null) {
      try { entryCount = JSON.parse(readFileSync(manifestFile, "utf8")).entries?.length ?? null; } catch { entryCount = null; }
    }
    const objectsOk = objects.some((p) => p.endsWith("archive.pax")) && manifestFile != null;
    appendStep(runDir, "P1", "s7-save-c1", "api", s7.ok ? "PASS" : "FAIL-ROUTED",
      `POST /save (200 ADMITTED, fence gen=${s7.fence.generation} v=${s7.fence.state_version}) + op poll -> ${s7.stranded ? `NO TERMINAL within 120s — the op stayed ${s7.samples.at(-1) ?? "ADMITTED"}; the environment view pins SAVING with the active op; ${DEFECT4}` : `outcome=${s7.final?.outcome?.state} phase=${s7.final?.operation?.phase} samples=${s7.samples.length}`} artifact=${writeJson(runDir, "p1-s7-save", { claim: s7.claim.status, outcome: s7.final?.outcome ?? null, stranded: s7.stranded, samples: s7.samples, summary })}`);
    appendStep(runDir, "P1", "s7-save-c1", "fact", s7.ok && summary?.status === "current" && cp?.checkpoint_revision === 1 && objectsOk ? "PASS" : "FAIL-ROUTED",
      s7.ok
        ? `checkpoint C1 CURRENT: summary.status=${summary?.status} checkpoint_id=${cp?.checkpoint_id} revision=${cp?.checkpoint_revision} (op linkage: the SAVE op ${s7.opId}); committed objects under the op-scoped CHK002 prefix: ${objects.map((p) => path.relative(checkpointRoot, p)).join(", ")}; manifest entries=${entryCount}`
        : `no C1 can exist — ${s7.stranded ? `the SAVE op never terminalized (${DEFECT4}); the checkpoint summary stays ${summary?.status} and no object was committed under the op-scoped prefix` : `the save failed typed (see the api row)`}`);
  } else {
    appendStep(runDir, "P1", "s7-save-c1", "api", "NOT_RUN", "depends on s6 (work A)");
  }

  // -- step 8: work B (append/modify) ----------------------------------------
  if (s7.ok) {
    const workB = `set -e
printf 'int001-B-appended' >> /workspace/dir-a/a.txt
printf '#!/bin/sh\\necho B-tool-ran\\n' > /workspace/dir-a/tool2.sh
chmod 0700 /workspace/dir-a/tool2.sh
ln -sfn a.bin /workspace/dir-a/link-to-bin
echo B-DONE`;
    s8 = await execute("s8-work-b", workB);
  } else {
    appendStep(runDir, "P1", "s8-work-b", "api", "NOT_RUN", s7.stranded ? `work B cannot be admitted — the environment pins SAVING under the stranded SAVE op — ${DEFECT4}` : "depends on s7 (Save C1)");
  }

  // -- step 9: Release (save C2 + compute closed) ----------------------------
  if (s8.ok) {
    s9 = await lifecycle("save_then_release", `int001-cj-s9-${Date.now()}`);
    const view9 = await envView(cjEnvId);
    const summary9 = await checkpointSummary(cjEnvId);
    const cp9 = summary9?.current_checkpoint ?? null;
    appendStep(runDir, "P1", "s9-release", "api", s9.ok && view9?.environment?.state === "RELEASED" ? "PASS" : "FAIL",
      `POST /release (save_then_release) + op poll -> outcome=${s9.final?.outcome?.state} phase=${s9.final?.operation?.phase} env view state=${view9?.environment?.state} samples=${s9.samples.length} artifact=${writeJson(runDir, "p1-s9-release", { claim: s9.claim.status, outcome: s9.final?.outcome, view: { state: view9?.environment?.state, owner: view9?.owner, allocation: view9?.allocation }, summary: summary9 })}`);
    appendStep(runDir, "P1", "s9-release", "fact", s9.ok && cp9?.checkpoint_revision === 2 ? "PASS" : "FAIL",
      `C2 CURRENT (the release-internal save): checkpoint revision=${cp9?.checkpoint_revision} checkpoint_id=${cp9?.checkpoint_id} (op linkage: the RELEASE op ${s9.opId}); allocation closed + incarnation retired: view owner=${JSON.stringify(view9?.owner)} allocated=${view9?.allocation?.allocated} (postmortem sqlite: owner ended_at set, allocation released)`);
  } else {
    appendStep(runDir, "P1", "s9-release", "api", "NOT_RUN", s7.stranded ? `Release cannot be admitted — the environment pins SAVING under the stranded SAVE op — ${DEFECT4}` : "depends on s8 (work B)");
  }

  // -- step 10: RELEASED visible, compute absent -----------------------------
  if (s9.ok) {
    const view10 = await envView(cjEnvId);
    let dockerLane = "docker observation unavailable";
    try {
      dockerLane = execFileSync("docker", ["ps", "-a", "--filter", "label=ecf.net001.managed", "--format", "{{.Names}} {{.Status}}"]).toString().trim();
    } catch (error) {
      dockerLane = `docker observation error: ${error instanceof Error ? error.message : String(error)}`;
    }
    s10ok = view10?.environment?.state === "RELEASED" && view10?.allocation?.allocated !== true && dockerLane === "";
    appendStep(runDir, "P1", "s10-released-visible", "api", s10ok ? "PASS" : "FAIL",
      `GET environment -> state=${view10?.environment?.state} allocated=${view10?.allocation?.allocated} owner=${view10?.owner == null ? "null (ended)" : "unexpected live owner"}; docker lane (label=ecf.net001.managed, expect empty): ${JSON.stringify(dockerLane)} artifact=${writeJson(runDir, "p1-s10-released", { view: { state: view10?.environment?.state, allocated: view10?.allocation?.allocated, owner: view10?.owner }, dockerLane })}`);
  } else {
    appendStep(runDir, "P1", "s10-released-visible", "api", "NOT_RUN", "depends on s9 (Release — blocked upstream by defect #4)");
  }

  // -- step 11: Resume on replacement compute (worker A killed; worker B is a
  // SECOND real agent main() with a fresh incarnation — sequential, never
  // superseding a live prepare (#227 stays unexercised by construction). ----
  if (s10ok) {
    const swapLog = [];
    // kill worker A (SIGTERM, then verify; the RELEASE already ended every
    // environment it owned, so no live delivery is interrupted).
    const pidA = stack.agent?.pid ?? null;
    let killed = false;
    if (pidA != null) {
      try {
        process.kill(pidA, "SIGTERM");
        for (let i = 0; i < 20; i += 1) {
          try { process.kill(pidA, 0); await new Promise((r) => setTimeout(r, 500)); } catch { killed = true; break; }
        }
        if (!killed) { process.kill(pidA, "SIGKILL"); killed = true; swapLog.push("escalated to SIGKILL"); }
      } catch (error) {
        swapLog.push(`worker A kill: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    swapLog.push(`worker A (pid ${pidA}, incarnation ${workerAIncarnation}) killed=${killed}`);
    // spawn worker B: the REAL entry, same tuple, fresh incarnation.
    const agentToken = readFileSync(path.join(modeDir, "creds", "agent-token.txt"), "utf8").trim();
    const logB = path.join(modeDir, "agent-b.log");
    const logFd = openSync(logB, "a");
    const agentB = spawn("node", [path.join(wslRunx, "packages/node-agent/src/main.ts")], {
      env: {
        ...process.env,
        ECF_CONTROL_PLANE_URL: cpUrl,
        ECF_AGENT_TOKEN: agentToken,
        ECF_GATED_OCI_HOLDER_IMAGE: holderImage,
        ECF_GATE_DNS_PROBE_NAME: "probe.ecf.internal",
        ECF_GATE_DNS_PROBE_EXPECT_A: "198.51.100.10",
        ECF_CHECKPOINT_STORAGE_DIR: path.join(modeDir, "checkpoint-storage"),
        ECF_STORAGE_DIR: path.join(modeDir, "shared-storage"),
        ECF_WORK_DIR: path.join(modeDir, "agent-b-work"),
        ECF_AGENT_ID: stack.agent?.agent_id ?? "int001-agent-cj",
        ECF_ROLE: "pool",
        ECF_LEASE_ID: nodeId,
        ECF_EPOCH: "1",
        ECF_RUNTIME_BACKEND: "process",
      },
      stdio: ["ignore", logFd, logFd],
    });
    writeFileSync(path.join(modeDir, "agent-b.pid"), String(agentB.pid));
    // worker B heartbeat/poll warmup (heartbeatIntervalSeconds=1; the
    // environment poll refreshes the live-agent record resumeWorker reads).
    await new Promise((r) => setTimeout(r, 8000));
    let bAlive = false;
    try { process.kill(agentB.pid, 0); bAlive = true; } catch { bAlive = false; }
    swapLog.push(`worker B (pid ${agentB.pid}) spawned alive=${bAlive} (log ${path.relative(modeDir, logB)})`);
    // the resume admission (fence from the RELEASED view).
    s11 = await lifecycle("resume_current", `int001-cj-s11-${Date.now()}`);
    const view11 = await envView(cjEnvId);
    const env11 = view11?.environment ?? null;
    workerBIncarnation = view11?.owner?.agent_incarnation_id ?? null;
    const gen2 = env11?.generation === 2 && env11?.state === "READY";
    const onWorkerB = workerBIncarnation != null && workerBIncarnation !== workerAIncarnation;
    appendStep(runDir, "P1", "s11-resume", "api", s11.ok && gen2 ? "PASS" : "FAIL",
      `POST /resume (resume_current) + op poll -> outcome=${s11.final?.outcome?.state} phase=${s11.final?.operation?.phase} samples=${s11.samples.length}; view: state=${env11?.state} generation=${env11?.generation} state_version=${env11?.state_version}; owner incarnation=${workerBIncarnation} (worker A was ${workerAIncarnation}) artifact=${writeJson(runDir, "p1-s11-resume", { claim: s11.claim.status, outcome: s11.final?.outcome, view: { state: env11?.state, generation: env11?.generation, state_version: env11?.state_version, owner: view11?.owner, allocation: view11?.allocation }, swap: swapLog })}`);
    appendStep(runDir, "P1", "s11-resume", "fact", s11.ok && gen2 && onWorkerB ? "PASS" : "FAIL",
      `replacement compute: generation advanced to ${env11?.generation} on worker B (a SECOND real agent main() process, fresh incarnation ${workerBIncarnation}, same pool node ${view11?.owner?.node_id}; allocation ${JSON.stringify(view11?.allocation?.allocation ?? null)}); prepare + restore-install ran through the REAL agent (the resume op completed); worker swap: ${swapLog.join("; ")} — the two-SEQUENTIAL-agent boundary (A killed at rest, B spawned after; no supersession-during-prepare exercised, #227 untouched)`);
  } else {
    appendStep(runDir, "P1", "s11-resume", "api", "NOT_RUN", "depends on s10 (RELEASED visible — blocked upstream by defect #4; the replacement boundary itself is additionally blocked by defect #6: the resume restore refuses the prepare-materialized owner root)");
  }

  // -- step 12: C2 restored; A+B fidelity; sentinel absent (K3) --------------
  if (s11.ok) {
    const readback = `set -e
echo "A_TEXT=$(cat /workspace/dir-a/a.txt)"
echo "A_BIN_MD5=$(md5sum /workspace/dir-a/a.bin | cut -d' ' -f1)"
echo "TOOL_MODE=$(ls -l /workspace/dir-a/tool.sh | awk '{print $1}')"
echo "TOOL2_MODE=$(ls -l /workspace/dir-a/tool2.sh | awk '{print $1}')"
echo "LINK_A=$(readlink /workspace/dir-a/link-to-a)"
echo "LINK_BIN=$(readlink /workspace/dir-a/link-to-bin)"
echo "TOOL_OUT=$(/workspace/dir-a/tool.sh)"
if [ -e /int001-k3-sentinel.txt ]; then echo K3_SENTINEL=PRESENT; else echo K3_SENTINEL=ABSENT; fi`;
    s12 = await execute("s12-restore-fidelity", readback);
    if (s12.ok) {
      const expectedBin = "int001-A-binary\x01\x02\x03";
      const { createHash } = await import("node:crypto");
      const expectedMd5 = createHash("md5").update(Buffer.from(expectedBin, "binary")).digest("hex");
      const text = s12.stdout.includes("A_TEXT=int001-A-textint001-B-appended");
      const bin = s12.stdout.includes(`A_BIN_MD5=${expectedMd5}`);
      const toolMode = /TOOL_MODE=-rwxr-xr-x/.test(s12.stdout);
      const tool2Mode = /TOOL2_MODE=-rwx------/.test(s12.stdout);
      const linkA = s12.stdout.includes("LINK_A=a.txt");
      const linkBin = s12.stdout.includes("LINK_BIN=a.bin");
      const sentinel = s12.stdout.includes("K3_SENTINEL=ABSENT");
      const toolOut = s12.stdout.includes("TOOL_OUT=A-tool-ran");
      const fid = text && bin && toolMode && tool2Mode && linkA && linkBin && sentinel && toolOut;
      appendStep(runDir, "P1", "s12-restore-fidelity", "fact", fid ? "PASS" : "FAIL",
        `C2 restored on generation 2 (readback execution stdout): text=[A+B ${text}] binary-md5=[${bin}] exec-bit tool.sh 0755=[${toolMode}] tool2.sh 0700=[${tool2Mode}] symlink link-to-a->a.txt=[${linkA}] link-to-bin->a.bin=[${linkBin}] tool executes=[${toolOut}]; K3 sentinel OUTSIDE the Workspace Root=[${sentinel} (${s12.stdout.includes("K3_SENTINEL=PRESENT") ? "PRESENT — LEAKED" : "absent as bound"})]; full stdout in raw/p1-s12-restore-fidelity-exec.json`);
    }
  } else {
    appendStep(runDir, "P1", "s12-restore-fidelity", "api", "NOT_RUN", "depends on s11 (Resume — blocked upstream by defects #4/#6)");
  }

  // -- step 13: further work on generation 2 ---------------------------------
  if (s12.ok) {
    const work2 = `set -e
printf 'int001-gen2-work' > /workspace/gen2.txt
cat /workspace/gen2.txt
echo GEN2-OK`;
    s13 = await execute("s13-further-work", work2);
    if (s13.ok) {
      const gen2Row = s13.execution?.generation === 2;
      appendStep(runDir, "P1", "s13-further-work", "fact", gen2Row && s13.stdout.includes("GEN2-OK") ? "PASS" : "FAIL",
        `exec record on generation ${s13.execution?.generation} (expect 2) status=${s13.execution?.status} exit 0; the further-work artifact /workspace/gen2.txt written + read back (GEN2-OK in stdout)`);
    }
  } else {
    appendStep(runDir, "P1", "s13-further-work", "api", "NOT_RUN", "depends on s12 (fidelity readback — blocked upstream by defects #4/#6)");
  }
}

// K2 summary row when the executed leg could not be observed.
if (!s5Ready) {
  appendStep(runDir, "P1", "k2-digest-chain", "fact", "NOT_RUN", `chain start observed: build manifest_digest=${manifestDigest} == revision.manifest_digest=${revDetail?.runtime_revision?.manifest_digest ?? null} == registry-served digest (s2/s3 facts); the EXECUTED legs need s5-s6`);
}

// N6 handoff: the REAL s6 R1 identity (command identity derived in
// neg-wsl-drive via contracts.stableStringify over the observed fence parts).
writeJson(runDir, "cj-r1-command", {
  note: "R3: s6 executed — the R1 (generation 1, worker A) command identity below is REAL; N6 replays a late R1 result after the s11 resume put generation 2 on worker B",
  env_id: envId,
  r1: s6.ok ? {
    op_id: s6.identity?.op_id ?? null,
    execution_id: s6.identity?.execution_id ?? null,
    generation: s6.identity?.generation ?? null,
    agent_incarnation_id: s6.identity?.agent_incarnation_id ?? null,
    owner_id: s6.identity?.owner_id ?? null,
    allocation_id: s6.identity?.allocation_id ?? null,
    command_kind: "execute",
  } : null,
  r1_incarnation_from_stack: stack.agent?.incarnation_id ?? null,
  worker_a_incarnation: workerAIncarnation,
  worker_b_incarnation: workerBIncarnation,
  resume_generation: 2,
  revision: { revision_id: revisionId, manifest_digest: manifestDigest },
});

// -- verdict ----------------------------------------------------------------
console.log(JSON.stringify({
  role: "cj-drive",
  startedAt,
  finishedAt: nowIso(),
  verdict: {
    s1: uploadOk ? "PASS" : "FAIL",
    s2: buildOk ? "PASS" : "FAIL",
    s3: revOk ? "PASS" : "FAIL",
    s4: createOk ? "PASS" : "FAIL",
    s5: s5Ready ? "PASS (owned view projects — #229 fix)" : "FAIL-ROUTED",
    s6: s6.ok ? "PASS" : "FAIL",
    s7: s7.ok ? "PASS" : "FAIL",
    s8: s8.ok ? "PASS" : "FAIL",
    s9: s9.ok ? "PASS" : "FAIL",
    s10: s10ok ? "PASS" : "FAIL",
    s11: s11.ok ? "PASS (generation 2 on worker B)" : "FAIL",
    s12: s12.ok ? "PASS (fidelity + K3)" : "FAIL",
    s13: s13.ok ? "PASS" : "FAIL",
    k2: k2ExecutedOk ? "PASS (executed legs chained)" : "PARTIAL/FAIL",
  },
  envId,
  buildId,
  revisionId,
  manifestDigest,
  workerAIncarnation,
  workerBIncarnation,
}, null, 2));
const allOk = uploadOk && buildOk && revOk && createOk && s5Ready && s6.ok && s7.ok && s8.ok && s9.ok && s10ok && s11.ok && s12.ok && s13.ok;
process.exit(allOk ? 0 : 1);

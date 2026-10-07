// #227 (v0.4-ENV003-RVK1) convergence-oracle driver — incarnation revoke
// during the PREPARE window on the REAL assembled stack (the compg2/lifecycle
// topology). All application traffic goes through the PRODUCTION invoke route
// (signed assertions); the revoked and successor incarnations authenticate
// with the REAL agent token on the REAL ENV003 routes.
//
//   s1-s3  dockerfile context -> REAL buildx build -> READY revision;
//   s4     create environment (CREATING; prepare intent queued; NO real agent
//          running yet — one scripted heartbeat first establishes the durable
//          pool agent row the fixed-pool ownership check reads);
//   s5     ORACLE WINDOW: the OLD incarnation (scripted poller, same agent
//          token, incarnation `rvk-old-inc-*`) polls the REAL
//          /v1/agent/environment/poll and RECEIVES the real prepare command;
//          it holds it (no result submitted). The environment must still be
//          CREATING — the in-flight prepare window;
//   s6     the REAL node main() agent (fresh random incarnation, same token)
//          starts: its first environment poll lands the revoke — the
//          authority-prescribed convergence is RE-QUEUE: the fresh command is
//          delivered to the successor, the dockerfile prepare runs through
//          the real gated lane, the result commits READY through the
//          unchanged ENV002 authority. Bounded: within one poll cycle of the
//          successor booting (asserted < 240s wall);
//   s7     the OLD incarnation submits its schema-valid LATE TERMINAL result
//          -> typed stale rejection, ZERO durable mutation (state_version
//          unchanged) — a stale intent cannot double-execute;
//   s8     the successor proceeds: a normal EXECUTE op completes through the
//          real agent (the converged environment is fully admissible).
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [CP] = process.argv.slice(2);
const root = process.env.RVK_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { applicationAssertionProof, ApplicationInvokeEnvelopeSchema } = await import(f("packages/control-plane/src/application-gateway.ts"));

const SECRET = process.env.RVK_ASSERTION_SECRET;
const AGENT_TOKEN = process.env.RVK_AGENT_TOKEN;
const AGENT_ID = process.env.RVK_AGENT_ID;
const NODE_ID = process.env.RVK_NODE_ID;
const OLD_INCARNATION = process.env.RVK_OLD_INCARNATION;
const MARKER = process.env.RVK_MARKER;
const BASE_IMAGE = process.env.RVK_BASE_IMAGE;
const TENANT = "default";
const SUBJECT = { kind: "machine", subject_id: "rvk-driver", credential_name: "rvk-driver" };
const API_VERSION = "0.4.0-api001-r1";
const sha256Hex = (t) => createHash("sha256").update(t).digest("hex");
const EXCLUSIONS = ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"];
const NETWORK_NONE = { egress_class: "none", budget_action: "deny" };
// The capability tuple the real runner advertises (environment-runner.ts
// environmentCapabilityFromOci): the exact ENV003 constants.
const CAPABILITY = {
  capability_id: "rvk-old-capability",
  protocol: "runx-environment",
  protocol_version: "1",
  workspace_contract_version: "0.4.0-workspace-r1",
  checkpoint_contract_version: "0.4.0-chk001-r1",
  tuples: [{ platform: "linux/amd64", network_enforcer: "n001-netns-nft", oci_runtime: "net001-gated-oci" }],
};

function envelope(method, apiPath, operationKey, body) {
  const bodyText = body == null ? "" : JSON.stringify(body);
  const issuedAt = new Date().toISOString();
  const payload = {
    method, path: apiPath, body_sha256: sha256Hex(bodyText), tenant: TENANT, role: "operator",
    issued_at: issuedAt, expires_at: new Date(Date.parse(issuedAt) + 60_000).toISOString(),
    nonce: `rvk-${Math.random()}`, operation_key: operationKey,
  };
  return ApplicationInvokeEnvelopeSchema.parse({
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(SECRET, payload, SUBJECT) },
    principal: { tenant: TENANT, role: "operator", subject: SUBJECT },
    request: { method, path: apiPath, ...(bodyText !== "" ? { body: bodyText } : {}) },
  });
}
async function invoke(method, apiPath, operationKey, body) {
  const res = await fetch(`${CP}/v1/application/invoke`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope(method, apiPath, operationKey, body)),
  });
  const text = await res.text();
  const parsed = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: parsed?.result ?? parsed, raw: parsed };
}
async function agentPost(apiPath, body) {
  const res = await fetch(`${CP}${apiPath}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${AGENT_TOKEN}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function view(envId) {
  const v = await invoke("GET", `/api/v1/environments/${envId}`, "environment:read", null);
  const detail = v.body?.environment ?? {};
  return { ok: v.raw?.ok === true, environment: detail.environment ?? null, owner: detail.owner ?? null, raw: v };
}
async function pollOperationTerminal(envId, opId, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    const poll = await invoke("GET", `/api/v1/environments/${envId}/operations/${opId}`, "operation:poll", null);
    const outcome = poll.body?.outcome;
    if (outcome?.terminal) return poll.body;
    if (Date.now() > deadline) return poll.body;
    await sleep(500);
  }
}

// s0: one scripted heartbeat establishes the durable pool agent row (the
// fixed-pool ownership check reads it; the REAL agent is deliberately NOT
// running yet so the OLD incarnation can take the delivery).
{
  const hb = await agentPost("/v1/agent/heartbeat", {
    agent_id: AGENT_ID, lease_id: NODE_ID, epoch: 1, role: "pool", state: "idle",
    running_job_id: null, idle_since: new Date().toISOString(), observed_at: new Date().toISOString(),
  });
  check("s0 pool agent row established (one scripted heartbeat; no real agent running yet)", hb.status === 200 && hb.body?.ack === true, `status=${hb.status} ack=${hb.body?.ack}`);
}

// s1-s3: dockerfile context -> REAL buildx build -> READY revision.
const dockerfile = `FROM ${BASE_IMAGE}\nRUN echo rvk-convergence > /rvk-marker\n`;
const ctxDir = `/tmp/rvk-ctx-${Date.now()}`;
mkdirSync(ctxDir, { recursive: true });
writeFileSync(path.join(ctxDir, "Dockerfile"), dockerfile);
const tarBytes = execFileSync("tar", ["-C", ctxDir, "-cf", "-", "Dockerfile"]);
const upload = await invoke("POST", "/api/v1/builds/context", "build:context-upload", {
  api_version: API_VERSION, context_b64: tarBytes.toString("base64"), dockerfile_path: "Dockerfile",
});
const uploaded = upload.body ?? {};
check("s1 context upload admitted", upload.raw?.ok === true && typeof uploaded.context_ref === "string", `context_ref=${String(uploaded.context_ref).slice(0, 44)}`);

const build = await invoke("POST", "/api/v1/builds", "build:create", {
  api_version: API_VERSION,
  idempotency_key: `rvk-build-${Date.now()}`,
  build: {
    request_id: `rvk-req-${Date.now()}`,
    source: {
      source_id: `rvk-src-${Date.now()}`, tenant: TENANT,
      context_ref: uploaded.context_ref, context_hash: uploaded.context_hash,
      dockerfile_path: uploaded.dockerfile_path, uploaded_by: uploaded.uploaded_by, source_revision: null,
    },
    target: null, args: {}, platform: "linux/amd64", secrets: [],
  },
});
const buildOp0 = build.body?.operation ?? {};
let buildOp = buildOp0;
{
  const deadline = Date.now() + 240_000;
  for (;;) {
    const r = await invoke("GET", `/api/v1/builds/${buildOp0.build_id}`, "build:read", null);
    buildOp = r.body?.operation ?? buildOp;
    if (["PUBLISHED", "FAILED", "PUBLICATION_AMBIGUOUS"].includes(buildOp.phase)) break;
    if (Date.now() > deadline) break;
    await sleep(3000);
  }
}
check("s2 REAL dockerfile build PUBLISHED", buildOp.phase === "PUBLISHED" && typeof buildOp.result?.manifest_digest === "string", `phase=${buildOp.phase}`);
let revisionId = build.body?.runtime_revision?.revision_id ?? null;
if (revisionId == null) {
  for (let i = 0; i < 20 && revisionId == null; i += 1) {
    const r = await invoke("GET", `/api/v1/builds/${buildOp0.build_id}`, "build:read", null);
    revisionId = r.body?.runtime_revision?.revision_id ?? null;
    if (revisionId == null) await sleep(1000);
  }
}
const rev = await invoke("GET", `/api/v1/runtime-revisions/${revisionId}`, "runtime-revision:read", null);
check("s3 revision READY (dockerfile source kind)", rev.raw?.ok === true && rev.body?.runtime_revision?.state === "READY", `revision=${revisionId}`);

// s4: create environment — CREATING with the prepare intent queued.
const create = await invoke("POST", "/api/v1/environments", "environment:create", {
  api_version: API_VERSION,
  idempotency_key: `rvk-env-${Date.now()}`,
  revision_id: revisionId,
  workspace: { root: "/workspace", excluded_metadata: EXCLUSIONS },
  compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
  network: NETWORK_NONE,
});
const envId = create.body?.operation?.env_id ?? create.body?.environment?.env_id ?? null;
check("s4 environment create admitted (CREATING; prepare intent queued)", create.raw?.ok === true && envId != null, `env_id=${envId}`);
{
  const v = await view(envId);
  check("s4 environment is CREATING (no agent has bound the prepare)", v.environment?.state === "CREATING", `state=${v.environment?.state}`);
}

// s5: THE ORACLE WINDOW — the OLD incarnation receives and HOLDS the real
// prepare command (in-flight window; no result submitted).
let oldCommand = null;
{
  const poll = await agentPost("/v1/agent/environment/poll", {
    agent_id: AGENT_ID, agent_incarnation_id: OLD_INCARNATION, capability: CAPABILITY,
  });
  oldCommand = poll.body?.command ?? null;
  check("s5 OLD incarnation received the REAL prepare command (in-flight window opened)",
    oldCommand?.command_kind === "prepare" && oldCommand?.agent_incarnation_id === OLD_INCARNATION,
    `command_id=${String(oldCommand?.command_id).slice(0, 26)}… incarnation=${oldCommand?.agent_incarnation_id}`);
  await sleep(3000); // the window stays open — nothing converges from the holder side
  const v = await view(envId);
  check("s5 environment still CREATING while the old incarnation holds the command (the pre-fix stranding state)", v.environment?.state === "CREATING", `state=${v.environment?.state}`);
  writeFileSync(MARKER, String(Date.now())); // release the real agent (the successor incarnation)
}

// s6: the REAL agent (successor incarnation) lands the revoke on its first
// environment poll — re-queue — fresh command — dockerfile prepare — READY.
let readyVersion = null;
{
  const t0 = Date.now();
  const final = await pollOperationTerminal(envId, create.body.operation.op_id, 240_000);
  const elapsed = Date.now() - t0;
  check("s6 ORACLE #227: revoke-during-prepare CONVERGED (no infinite CREATING) — successor path completed through the REAL agent",
    final?.outcome?.state === "succeeded" && final?.environment_state === "READY",
    `outcome=${final?.outcome?.state} env=${final?.environment_state} bounded=${elapsed}ms < 240000ms`);
  check("s6 bounded convergence after the successor appeared", elapsed < 240_000, `${elapsed}ms`);
  const after = await view(envId);
  check("s6 READY view projects the live owner (the SUCCESSOR incarnation, not the revoked one)",
    after.ok && after.environment?.state === "READY" && after.owner != null && after.owner?.agent_incarnation_id !== OLD_INCARNATION,
    `owner_incarnation=${String(after.owner?.agent_incarnation_id).slice(0, 26)}… (old=${OLD_INCARNATION})`);
  readyVersion = after.environment?.state_version;
}

// s7: the OLD incarnation's LATE schema-valid TERMINAL result — typed stale,
// zero mutation (no double execution).
{
  const late = {
    command_kind: "prepare",
    command_id: oldCommand.command_id,
    env_id: oldCommand.env_id,
    generation: oldCommand.generation,
    owner_id: oldCommand.owner_id,
    agent_incarnation_id: OLD_INCARNATION,
    op_id: oldCommand.op_id,
    execution_id: oldCommand.execution_id,
    allocation: oldCommand.allocation,
    status: "TERMINAL",
    idle: { owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true },
    prepare: {
      node_id: oldCommand.node_id,
      materialization_id: "rvk-old-late-materialization",
      actual_digest: oldCommand.revision.manifest_digest,
      workspace_instance: "rvk-old-late-workspace",
      capability_id: CAPABILITY.capability_id,
      enforcer_id: oldCommand.enforcer_id,
    },
  };
  const ack = await agentPost("/v1/agent/environment/results", late);
  check("s7 stale intent CANNOT double-execute: the revoked incarnation's late result is typed stale",
    ack.status === 200 && ack.body?.ack === true && ack.body?.disposition === "stale",
    `disposition=${ack.body?.disposition} reason=${ack.body?.reason}`);
  const v = await view(envId);
  check("s7 zero durable mutation after the stale result (READY, unchanged state_version)",
    v.environment?.state === "READY" && v.environment?.state_version === readyVersion,
    `state=${v.environment?.state} state_version=${v.environment?.state_version} (was ${readyVersion})`);
}

// s8: the successor proceeds — a normal EXECUTE op completes through the real
// agent (the converged environment is fully admissible).
{
  const v0 = await view(envId);
  const claim = await invoke("POST", `/api/v1/environments/${envId}/execute`, "environment:execute", {
    api_version: API_VERSION, env_id: envId, idempotency_key: `rvk-s8-exec-${Date.now()}`,
    expected_generation: v0.environment.generation, expected_state_version: v0.environment.state_version,
    spec: { command: ["sh", "-c", "set -e; printf RVK > /workspace/rvk.txt; echo S8-EXIT-0"], timeout_seconds: 90, side_effects: "none", env: {} },
  });
  const op = claim.body?.operation ?? {};
  const final = claim.raw?.ok === true ? await pollOperationTerminal(envId, op.op_id, 180_000) : null;
  check("s8 successor PROCEEDS: post-convergence EXECUTE completes through the REAL agent", final?.outcome?.state === "succeeded", `outcome=${final?.outcome?.state}`);
}

console.log("RVK_ORACLE_SUMMARY " + JSON.stringify({
  env_id: envId,
  revision_id: revisionId,
  old_incarnation: OLD_INCARNATION,
  old_command_id: oldCommand?.command_id ?? null,
  ready_state_version: readyVersion ?? null,
}));
process.exit(results.every((r) => r.ok) ? 0 : 1);

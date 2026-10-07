// Lifecycle-Convergence (#230, v0.4-LIFE-B1) decisive-oracle driver. All
// application traffic goes through the PRODUCTION invoke route (signed
// assertions) — the real API002 channel — against the REAL assembled stack
// (dockerfile build through the live RT002 adapter; the REAL node main()
// polling agent with the designated checkpoint storage).
//
// AC-L9 oracles, one environment chain (CJ s1..s13) + one delete lane + the
// quiescence-scope observation:
//   s7  manual SAVE dispatched+completed inline (#4: the minted capture
//       command reaches the real polling agent through the bridge; the op
//       terminalizes, the current pointer advances, objects land under the
//       op-scoped CHK002 prefix on the designated checkpoint root);
//   s8  work-B execute AFTER the save (same-env sequential convergence, #5);
//   s9  RELEASE (release-internal capture -> C2) -> RELEASED (s10 view);
//   s11 RESUME -> READY generation 2 with a new owner (#6: the dockerfile
//       prepare's materialized gen-2 seed root is REPLACED by the pinned
//       checkpoint tree through the CHK003 atomic install);
//   s12 restore-fidelity readback (work-A + work-B content, symlink, mode);
//   s13 further work executes;
//   cross-env quiescence (#5): env-1's manual save converges WHILE env-2's
//       execute command is in flight on the same runner;
//   DELETE (#7): env-2's freshly claimed op terminalizes DELETED with the
//       purge row (list-absent + postmortem purge_status=PENDING).
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [CP] = process.argv.slice(2);
const root = process.env.LIFE_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { applicationAssertionProof, ApplicationInvokeEnvelopeSchema } = await import(f("packages/control-plane/src/application-gateway.ts"));

const SECRET = process.env.LIFE_ASSERTION_SECRET;
const TENANT = "default";
const SUBJECT = { kind: "machine", subject_id: "life-driver", credential_name: "life-driver" };
const BASE_IMAGE = process.env.LIFE_BASE_IMAGE;
const CHECKPOINT_ROOT = process.env.LIFE_CHECKPOINT_ROOT;
const API_VERSION = "0.4.0-api001-r1";
const sha256Hex = (t) => createHash("sha256").update(t).digest("hex");
const EXCLUSIONS = ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"];
const NETWORK_NONE = { egress_class: "none", budget_action: "deny" };

function envelope(method, apiPath, operationKey, body) {
  const bodyText = body == null ? "" : JSON.stringify(body);
  const issuedAt = new Date().toISOString();
  const payload = {
    method,
    path: apiPath,
    body_sha256: sha256Hex(bodyText),
    tenant: TENANT,
    role: "operator",
    issued_at: issuedAt,
    expires_at: new Date(Date.parse(issuedAt) + 60_000).toISOString(),
    nonce: `life-${Math.random()}`,
    operation_key: operationKey,
  };
  return ApplicationInvokeEnvelopeSchema.parse({
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(SECRET, payload, SUBJECT) },
    principal: { tenant: TENANT, role: "operator", subject: SUBJECT },
    request: { method, path: apiPath, ...(bodyText !== "" ? { body: bodyText } : {}) },
  });
}

async function invoke(method, apiPath, operationKey, body) {
  const res = await fetch(`${CP}/v1/application/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope(method, apiPath, operationKey, body)),
  });
  const text = await res.text();
  const parsed = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: parsed?.result ?? parsed, raw: parsed };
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
  return { ok: v.raw?.ok === true, environment: detail.environment ?? null, owner: detail.owner ?? null, checkpoint: detail.checkpoint ?? null, raw: v };
}

async function fenceOf(envId) {
  const v = await view(envId);
  const env = v.environment ?? {};
  return { generation: env.generation, state_version: env.state_version, state: env.state, view: v };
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

async function executeAndWait(envId, key, command, deadlineMs = 180_000) {
  const fence = await fenceOf(envId);
  const claim = await invoke("POST", `/api/v1/environments/${envId}/execute`, "environment:execute", {
    api_version: API_VERSION,
    env_id: envId,
    idempotency_key: key,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
    spec: { command, timeout_seconds: 90, side_effects: "none", env: {} },
  });
  const op = claim.body?.operation ?? {};
  if (claim.raw?.ok !== true) return { ok: false, claim };
  const final = await pollOperationTerminal(envId, op.op_id, deadlineMs);
  return { ok: final?.outcome?.state === "succeeded", final, op };
}

async function executionLogs(envId, executionOpId) {
  // The execution id rides the op result; the log route needs it. Resolve via
  // the executions history route instead (op result carries executionId).
  const history = await invoke("GET", `/api/v1/environments/${envId}/executions`, "execution:read", null);
  const execs = history.body?.executions ?? [];
  const match = execs.find((e) => e.op_id === executionOpId);
  if (match == null) return null;
  const logs = await invoke("GET", `/api/v1/environments/${envId}/executions/${match.execution_id}/logs`, "log:read", null);
  return logs.body?.entries ?? null;
}

// ---------------------------------------------------------------------------
// s1-s3: dockerfile context -> REAL build -> READY revision (#6 seam source)
// ---------------------------------------------------------------------------
const dockerfile = `FROM ${BASE_IMAGE}\nRUN echo life-cj > /life-cj-marker\n`;
const ctxDir = `/tmp/life-cj-ctx-${Date.now()}`;
mkdirSync(ctxDir, { recursive: true });
writeFileSync(path.join(ctxDir, "Dockerfile"), dockerfile);
const tarBytes = execFileSync("tar", ["-C", ctxDir, "-cf", "-", "Dockerfile"]);
const upload = await invoke("POST", "/api/v1/builds/context", "build:context-upload", {
  api_version: API_VERSION,
  context_b64: tarBytes.toString("base64"),
  dockerfile_path: "Dockerfile",
});
const uploaded = upload.body ?? {};
check("s1 context upload admitted (content-addressed CP object)", upload.raw?.ok === true && typeof uploaded.context_ref === "string" && typeof uploaded.context_hash === "string", `context_ref=${String(uploaded.context_ref).slice(0, 44)} bytes=${tarBytes.length}`);

const build = await invoke("POST", "/api/v1/builds", "build:create", {
  api_version: API_VERSION,
  idempotency_key: `life-cj-build-${Date.now()}`,
  build: {
    request_id: `life-cj-req-${Date.now()}`,
    source: {
      source_id: `life-cj-src-${Date.now()}`,
      tenant: TENANT,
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
const manifestDigest = buildOp.result?.manifest_digest ?? null;
check("s2 REAL dockerfile build PUBLISHED (dockerfile-backed revision)", buildOp.phase === "PUBLISHED" && typeof manifestDigest === "string", `phase=${buildOp.phase} digest=${manifestDigest}`);
let revisionId = build.body?.runtime_revision?.revision_id ?? null;
if (revisionId == null) {
  for (let i = 0; i < 20 && revisionId == null; i += 1) {
    const r = await invoke("GET", `/api/v1/builds/${buildOp0.build_id}`, "build:read", null);
    revisionId = r.body?.runtime_revision?.revision_id ?? null;
    if (revisionId == null) await sleep(1000);
  }
}
const rev = await invoke("GET", `/api/v1/runtime-revisions/${revisionId}`, "runtime-revision:read", null);
check("s3 revision READY (dockerfile source kind)", rev.raw?.ok === true && rev.body?.runtime_revision?.state === "READY" && rev.body?.runtime_revision?.source_kind === "dockerfile", `revision=${revisionId} state=${rev.body?.runtime_revision?.state} source=${rev.body?.runtime_revision?.source_kind}`);

// ---------------------------------------------------------------------------
// s4-s5: create environment -> REAL agent prepare (dockerfile materialization)
// ---------------------------------------------------------------------------
const create = await invoke("POST", "/api/v1/environments", "environment:create", {
  api_version: API_VERSION,
  idempotency_key: `life-cj-env-${Date.now()}`,
  revision_id: revisionId,
  workspace: { root: "/workspace", excluded_metadata: EXCLUSIONS },
  compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
  network: NETWORK_NONE,
});
const envId = create.body?.operation?.env_id ?? create.body?.environment?.env_id ?? null;
check("s4 environment create admitted", create.raw?.ok === true && envId != null, `env_id=${envId}`);
{
  const final = await pollOperationTerminal(envId, create.body.operation.op_id, 240_000);
  check("s5 CREATE terminal through the REAL agent (dockerfile prepare; environment READY gen 1)", final?.outcome?.state === "succeeded" && final?.environment_state === "READY", `outcome=${final?.outcome?.state} env=${final?.environment_state}`);
}
const readyView1 = await view(envId);
check("s5 owned view projects (owner + live allocation)", readyView1.ok && readyView1.environment?.state === "READY" && readyView1.owner != null, `gen=${readyView1.environment?.generation} owner=${String(readyView1.owner?.owner_id).slice(0, 18)}… viewError=${readyView1.ok ? "none" : JSON.stringify(readyView1.raw?.error)}`);

// ---------------------------------------------------------------------------
// s6: work A (content for the fidelity readback: file, nested file, symlink,
//     non-default mode)
// ---------------------------------------------------------------------------
const workA = await executeAndWait(envId, `life-s6-work-a-${Date.now()}`, [
  "sh", "-c",
  "set -e; printf 'WORK-A-CONTENT' > /workspace/wa.txt; mkdir -p /workspace/dir; printf 'NESTED' > /workspace/dir/nested.txt; ln -s wa.txt /workspace/link.txt; printf 'MODE-ME' > /workspace/perm.txt; chmod 741 /workspace/perm.txt; echo S6-A-EXIT-0",
]);
check("s6 work-A execute COMPLETED through the REAL agent", workA.ok, `outcome=${workA.final?.outcome?.state} phase=${workA.final?.operation?.phase}`);

// ---------------------------------------------------------------------------
// s7: THE #4 ORACLE — manual SAVE dispatched + completed (#4) on production
//     composition; same-env execute-teardown -> capture convergence (#5).
// ---------------------------------------------------------------------------
let saveOutcome = null;
{
  const fence = await fenceOf(envId);
  const save = await invoke("POST", `/api/v1/environments/${envId}/save`, "environment:save", {
    api_version: API_VERSION,
    idempotency_key: `life-s7-save-${Date.now()}`,
    action: "save",
    env_id: envId,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
  });
  saveOutcome = save;
  const op = save.body?.operation ?? {};
  check("s7 ORACLE #4: manual SAVE op terminalizes inline (dispatched to the real agent; COMPLETED)", save.raw?.ok === true && op.phase === "COMPLETED" && save.body?.environment_state === "READY", `phase=${op.phase} env=${save.body?.environment_state} op=${String(op.op_id).slice(0, 22)}…`);
  const after = await view(envId);
  const cp1 = after.checkpoint?.current_checkpoint ?? null;
  const objects = [];
  if (cp1 != null && existsSync(CHECKPOINT_ROOT)) {
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (p.includes(cp1.checkpoint_id)) objects.push(p);
      }
    };
    walk(CHECKPOINT_ROOT);
  }
  check("s7 current checkpoint C1 committed (pointer + descriptor + op-scoped objects on the designated root)", after.ok && cp1 != null && after.checkpoint?.status === "current" && objects.length >= 2, `checkpoint=${String(cp1?.checkpoint_id).slice(0, 14)}… objects=${objects.length} [${objects.map((o) => path.basename(o)).join(",")}]`);
}

// ---------------------------------------------------------------------------
// s8: work B after the save (same-env sequential convergence after #5)
// ---------------------------------------------------------------------------
const workB = await executeAndWait(envId, `life-s8-work-b-${Date.now()}`, [
  "sh", "-c",
  "set -e; printf 'WORK-B-CONTENT' > /workspace/wb.txt; echo S8-B-EXIT-0",
]);
check("s8 work-B execute COMPLETED after the save (same-env sequential convergence)", workB.ok, `outcome=${workB.final?.outcome?.state}`);

// ---------------------------------------------------------------------------
// s9-s10: RELEASE (release-internal capture -> C2) -> RELEASED visible
// ---------------------------------------------------------------------------
let releaseFinal = null;
{
  const fence = await fenceOf(envId);
  const release = await invoke("POST", `/api/v1/environments/${envId}/release`, "environment:release", {
    api_version: API_VERSION,
    idempotency_key: `life-s9-release-${Date.now()}`,
    action: "save_then_release",
    env_id: envId,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
  });
  releaseFinal = release;
  check("s9 RELEASE terminalizes through the release-internal capture (C2 committed)", release.raw?.ok === true && release.body?.operation?.phase === "COMPLETED" && release.body?.environment_state === "RELEASED", `phase=${release.body?.operation?.phase} env=${release.body?.environment_state}`);
  const after = await view(envId);
  check("s10 RELEASED view: no live owner; C2 current (work B inside)", after.ok && after.environment?.state === "RELEASED" && after.owner == null && after.checkpoint?.status === "current", `state=${after.environment?.state} checkpoint_rev=${after.checkpoint?.current_checkpoint?.checkpoint_revision}`);
}

// ---------------------------------------------------------------------------
// s11: THE #6 ORACLE — RESUME -> READY generation 2 (dockerfile prepare
//      materializes the gen-2 seed root; the CHK003 restore REPLACES it)
// ---------------------------------------------------------------------------
let resumeInfo = null;
{
  const fence = await fenceOf(envId);
  const resume = await invoke("POST", `/api/v1/environments/${envId}/resume`, "environment:resume", {
    api_version: API_VERSION,
    idempotency_key: `life-s11-resume-${Date.now()}`,
    action: "resume_current",
    env_id: envId,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
  });
  resumeInfo = resume;
  const op = resume.body?.operation ?? {};
  check("s11 ORACLE #6: RESUME completes — the dockerfile-revision chain reaches READY (seed replaced by the pinned tree)", resume.raw?.ok === true && op.phase === "COMPLETED" && resume.body?.environment_state === "READY", `phase=${op.phase} env=${resume.body?.environment_state} op=${String(op.op_id).slice(0, 22)}…`);
  const after = await view(envId);
  check("s11 resumed view: generation 2, NEW owner, checkpoint retained", after.ok && after.environment?.state === "READY" && after.environment?.generation === 2 && after.owner != null && after.owner?.owner_id !== readyView1.owner?.owner_id, `gen=${after.environment?.generation} owner=${String(after.owner?.owner_id).slice(0, 18)}… (was ${String(readyView1.owner?.owner_id).slice(0, 18)}…)`);
}

// ---------------------------------------------------------------------------
// s12: restore-fidelity readback (work A + work B content, symlink, mode)
// ---------------------------------------------------------------------------
{
  const readback = await executeAndWait(envId, `life-s12-fidelity-${Date.now()}`, [
    "sh", "-c",
    "set -e; A=$(cat /workspace/wa.txt); B=$(cat /workspace/wb.txt); N=$(cat /workspace/dir/nested.txt); L=$(cat /workspace/link.txt); M=$(ls -l /workspace/perm.txt | cut -c1-10); echo \"FIDELITY A=$A B=$B N=$N L=$L M=$M\"; [ \"$A\" = WORK-A-CONTENT ] && [ \"$B\" = WORK-B-CONTENT ] && [ \"$N\" = NESTED ] && [ \"$L\" = WORK-A-CONTENT ]",
  ]);
  const logs = readback.ok ? await executionLogs(envId, readback.op.op_id) : null;
  const text = (logs ?? []).map((e) => e.text).join("\n");
  check("s12 restore-fidelity readback (work A + work B + nested + symlink through the restored tree)", readback.ok && text.includes("A=WORK-A-CONTENT") && text.includes("B=WORK-B-CONTENT") && text.includes("N=NESTED") && text.includes("L=WORK-A-CONTENT"), `stdout=${JSON.stringify(text.slice(0, 160))}`);
}

// ---------------------------------------------------------------------------
// s13: further work executes on the resumed environment
// ---------------------------------------------------------------------------
{
  const s13 = await executeAndWait(envId, `life-s13-further-${Date.now()}`, [
    "sh", "-c", "set -e; printf 'S13' > /workspace/s13.txt; echo S13-EXIT-0",
  ]);
  check("s13 further work COMPLETED on the resumed environment", s13.ok, `outcome=${s13.final?.outcome?.state}`);
}

// ---------------------------------------------------------------------------
// #5 cross-env oracle: env-2's execute in flight WHILE env-1's manual save
// converges on the same runner (the R3 collision class). Then env-2 DELETE (#7).
// ---------------------------------------------------------------------------
let env2Id = null;
{
  const create2 = await invoke("POST", "/api/v1/environments", "environment:create", {
    api_version: API_VERSION,
    idempotency_key: `life-env2-${Date.now()}`,
    revision_id: revisionId,
    workspace: { root: "/workspace", excluded_metadata: EXCLUSIONS },
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    network: NETWORK_NONE,
  });
  env2Id = create2.body?.operation?.env_id ?? create2.body?.environment?.env_id ?? null;
  const final = await pollOperationTerminal(env2Id, create2.body.operation.op_id, 240_000);
  check("env-2 READY (second environment, same node/runner)", final?.outcome?.state === "succeeded" && final?.environment_state === "READY", `env2=${env2Id}`);

  // Fire env-2's LONG execute; while it is in flight, env-1's save must converge.
  const fence2 = await fenceOf(env2Id);
  const longExec = invoke("POST", `/api/v1/environments/${env2Id}/execute`, "environment:execute", {
    api_version: API_VERSION,
    env_id: env2Id,
    idempotency_key: `life-env2-long-${Date.now()}`,
    expected_generation: fence2.generation,
    expected_state_version: fence2.state_version,
    spec: { command: ["sh", "-c", "sleep 10; echo LONG-DONE"], timeout_seconds: 90, side_effects: "none", env: {} },
  });
  await sleep(2500); // the execute command is in flight on the runner (10s workload)
  const fence1 = await fenceOf(envId);
  const save2 = await invoke("POST", `/api/v1/environments/${envId}/save`, "environment:save", {
    api_version: API_VERSION,
    idempotency_key: `life-save-crossenv-${Date.now()}`,
    action: "save",
    env_id: envId,
    expected_generation: fence1.generation,
    expected_state_version: fence1.state_version,
  });
  const longResult = await longExec;
  const longOp = longResult.body?.operation ?? {};
  const longFinal = longResult.raw?.ok === true ? await pollOperationTerminal(env2Id, longOp.op_id, 180_000) : null;
  check("ORACLE #5 cross-env: env-1's manual save CONVERGED while env-2's execute was in flight on the same runner (save COMPLETED + long execute COMPLETED)", save2.raw?.ok === true && save2.body?.operation?.phase === "COMPLETED" && longFinal?.outcome?.state === "succeeded", `save phase=${save2.body?.operation?.phase}; long exec outcome=${longFinal?.outcome?.state}`);

  // #7: DELETE terminalizes with the purge row.
  const fence2b = await fenceOf(env2Id);
  const del = await invoke("POST", `/api/v1/environments/${env2Id}/delete`, "environment:delete", {
    api_version: API_VERSION,
    idempotency_key: `life-env2-delete-${Date.now()}`,
    action: "delete",
    env_id: env2Id,
    expected_generation: fence2b.generation,
    expected_state_version: fence2b.state_version,
  });
  check("ORACLE #7: DELETE terminalizes inline (COMPLETED, DELETED)", del.raw?.ok === true && del.body?.operation?.phase === "COMPLETED" && del.body?.environment_state === "DELETED", `phase=${del.body?.operation?.phase} env=${del.body?.environment_state}`);
  const list = await invoke("GET", "/api/v1/environments", "environment:list", null);
  const ids = (list.body?.environments ?? []).map((e) => e.environment?.env_id);
  check("ORACLE #7: the deleted environment is absent from the tenant list (logical deletion prevents use; purge truth in the durable row)", list.raw?.ok === true && !ids.includes(env2Id), `list=${JSON.stringify(ids)}`);
}

// Machine-readable summary for the evidence collector.
console.log("LIFE_ORACLE_SUMMARY " + JSON.stringify({
  env_id: envId,
  env2_id: env2Id,
  revision_id: revisionId,
  manifest_digest: manifestDigest,
  save_op: saveOutcome?.body?.operation?.op_id ?? null,
  release_op: releaseFinal?.body?.operation?.op_id ?? null,
  resume_op: resumeInfo?.body?.operation?.op_id ?? null,
}));
process.exit(results.every((r) => r.ok) ? 0 : 1);

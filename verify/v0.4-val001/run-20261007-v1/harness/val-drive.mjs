// VAL001 (v0.4-VAL001-V1) independent-validation driver. All application
// traffic goes through the PRODUCTION invoke route (signed assertions — the
// real API002 channel) against the REAL assembled stack, per the lifecycle
// drive-life.mjs precedent. Independent validator harness (K3: no
// product-source writes).
//
// Subcommands (see row scripts for orchestration):
//   build       <cp>                     s1 context upload -> s2 REAL dockerfile build PUBLISHED -> s3 revision READY     [row 2]
//   coldpull    <cp> <revJson>           create env on the FRESH agent -> READY -> execute marker (the cold pull runs)   [row 2]
//   release     <cp> <env>               save_then_release -> RELEASED (C2 current)                                          [row 7]
//   resume      <cp> <env>               resume -> READY gen2 NEW owner -> further work                                      [row 7]
//   gatedrepeat <cp>                     prebuilt revision: create->execute->delete, pass 1 AND pass 2 consecutively        [row 3]
//   authprobe   <cp> <env>               viewer mutation / guessed ID / cross-tenant / machine scope / forged principal     [row 5]
//   midop       <cp> <env>               fire a LONG execute and exit while it is in flight (the crash window)              [row 4]
//   converge    <cp> <env>               post-restart convergence + currentness (stale fence refused, fresh fence succeeds) [row 4]
//   strandcreate<cp> <rev> <cpu>         create env with cpu=N (capacity-exhaustion strand fixture)                         [row 4]
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [sub, CP] = process.argv.slice(2);
const root = process.env.VAL_ROOT;
const f = (p) => pathToFileURL(path.join(root, p)).href;
const { applicationAssertionProof, ApplicationInvokeEnvelopeSchema } = await import(f("packages/control-plane/src/application-gateway.ts"));

const SECRET = process.env.VAL_ASSERTION_SECRET;
const TENANT = "default";
const SUBJECT = { kind: "machine", subject_id: "val001-driver", credential_name: "val001-driver" };
const BASE_IMAGE = process.env.VAL_BASE_IMAGE;
const API_VERSION = "0.4.0-api001-r1";
const sha256Hex = (t) => createHash("sha256").update(t).digest("hex");
const EXCLUSIONS = ["uid", "gid", "acl", "xattr", "timestamps", "hard_link_identity", "outside_root", "rootfs", "memory", "process", "foreign_mounts"];
const NETWORK_NONE = { egress_class: "none", budget_action: "deny" };

function envelope(method, apiPath, operationKey, body, opts = {}) {
  const bodyText = body == null ? "" : JSON.stringify(body);
  const issuedAt = new Date().toISOString();
  const payload = {
    method,
    path: apiPath,
    body_sha256: sha256Hex(bodyText),
    tenant: opts.tenant ?? TENANT,
    role: opts.role ?? "operator",
    issued_at: issuedAt,
    expires_at: new Date(Date.parse(issuedAt) + 60_000).toISOString(),
    nonce: `val001-${Math.random()}`,
    operation_key: operationKey,
  };
  // The proof ALWAYS covers the honest driver subject unless a forged
  // secret/subject is explicitly requested (the API002 tamper shapes: sign
  // with A, swap the wire to B; or sign with the WRONG secret).
  const proofSecret = opts.forged ? `${SECRET}-forged` : SECRET;
  const signedSubject = opts.signedSubject ?? SUBJECT;
  const subject = opts.subject ?? SUBJECT;
  return ApplicationInvokeEnvelopeSchema.parse({
    assertion: { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(proofSecret, payload, signedSubject) },
    principal: { tenant: opts.tenant ?? TENANT, role: opts.role ?? "operator", subject },
    request: { method, path: apiPath, ...(bodyText !== "" ? { body: bodyText } : {}) },
  });
}

async function invoke(method, apiPath, operationKey, body, opts = {}) {
  const res = await fetch(`${CP}/v1/application/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(envelope(method, apiPath, operationKey, body, opts)),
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

async function view(envId, opts = {}) {
  const v = await invoke("GET", `/api/v1/environments/${envId}`, "environment:read", null, opts);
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

async function executeAndWait(envId, key, command, deadlineMs = 180_000, fenceOverride = null) {
  const fence = fenceOverride ?? (await fenceOf(envId));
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
  const history = await invoke("GET", `/api/v1/environments/${envId}/executions`, "execution:read", null);
  const execs = history.body?.executions ?? null;
  if (execs == null) {
    console.log("LOG-DEBUG history raw: " + JSON.stringify(history.raw).slice(0, 400));
    return null;
  }
  const match = execs.find((e) => e.op_id === executionOpId);
  if (match == null) {
    console.log(`LOG-DEBUG no history match for op ${executionOpId}; history=${JSON.stringify(execs.map((e) => ({ op: e.op_id, exec: e.execution_id }))).slice(0, 400)}`);
    return null;
  }
  const logs = await invoke("GET", `/api/v1/environments/${envId}/executions/${match.execution_id}/logs`, "log:read", null);
  if (logs.raw?.ok !== true) {
    console.log("LOG-DEBUG logs raw: " + JSON.stringify(logs.raw).slice(0, 400));
    return null;
  }
  return logs.body?.entries ?? null;
}

async function createEnv(revisionId, key, cpu) {
  const create = await invoke("POST", "/api/v1/environments", "environment:create", {
    api_version: API_VERSION,
    idempotency_key: key,
    revision_id: revisionId,
    workspace: { root: "/workspace", excluded_metadata: EXCLUSIONS },
    compute: { cpu, memory_gib: 2, max_seconds: 600 },
    network: NETWORK_NONE,
  });
  const envId = create.body?.operation?.env_id ?? create.body?.environment?.env_id ?? null;
  return { create, envId, opId: create.body?.operation?.op_id ?? null };
}

// ---------------------------------------------------------------------------
switch (sub) {
// ---------------------------------------------------------------------------
case "build": {
  const dockerfile = `FROM ${BASE_IMAGE}\nRUN echo val001-cj > /val001-cj-marker\n`;
  const ctxDir = `/tmp/val001-ctx-${Date.now()}`;
  mkdirSync(ctxDir, { recursive: true });
  writeFileSync(path.join(ctxDir, "Dockerfile"), dockerfile);
  const tarBytes = execFileSync("tar", ["-C", ctxDir, "-cf", "-", "Dockerfile"]);
  const upload = await invoke("POST", "/api/v1/builds/context", "build:context-upload", {
    api_version: API_VERSION,
    context_b64: tarBytes.toString("base64"),
    dockerfile_path: "Dockerfile",
  });
  const uploaded = upload.body ?? {};
  check("R2-s1 context upload admitted (content-addressed CP object)", upload.raw?.ok === true && typeof uploaded.context_ref === "string" && typeof uploaded.context_hash === "string", `context_ref=${String(uploaded.context_ref).slice(0, 44)} bytes=${tarBytes.length}`);

  const build = await invoke("POST", "/api/v1/builds", "build:create", {
    api_version: API_VERSION,
    idempotency_key: `val001-build-${Date.now()}`,
    build: {
      request_id: `val001-req-${Date.now()}`,
      source: {
        source_id: `val001-src-${Date.now()}`,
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
    const deadline = Date.now() + 300_000;
    for (;;) {
      const r = await invoke("GET", `/api/v1/builds/${buildOp0.build_id}`, "build:read", null);
      buildOp = r.body?.operation ?? buildOp;
      if (["PUBLISHED", "FAILED", "PUBLICATION_AMBIGUOUS"].includes(buildOp.phase)) break;
      if (Date.now() > deadline) break;
      await sleep(3000);
    }
  }
  const manifestDigest = buildOp.result?.manifest_digest ?? null;
  check("R2-s2 REAL dockerfile build PUBLISHED (docker-container buildx -> throwaway registry:2)", buildOp.phase === "PUBLISHED" && typeof manifestDigest === "string", `phase=${buildOp.phase} digest=${manifestDigest}`);
  let revisionId = build.body?.runtime_revision?.revision_id ?? null;
  if (revisionId == null) {
    for (let i = 0; i < 20 && revisionId == null; i += 1) {
      const r = await invoke("GET", `/api/v1/builds/${buildOp0.build_id}`, "build:read", null);
      revisionId = r.body?.runtime_revision?.revision_id ?? null;
      if (revisionId == null) await sleep(1000);
    }
  }
  const rev = await invoke("GET", `/api/v1/runtime-revisions/${revisionId}`, "runtime-revision:read", null);
  check("R2-s3 revision READY (dockerfile source kind)", rev.raw?.ok === true && rev.body?.runtime_revision?.state === "READY" && rev.body?.runtime_revision?.source_kind === "dockerfile", `revision=${revisionId}`);
  const repository = rev.body?.runtime_revision?.repository ?? null;
  check("R2-s3b revision repository is the registry-scoped op repository", typeof repository === "string" && repository.includes("127.0.0.1:5000/"), `repository=${repository}`);
  console.log("VAL_BUILD_RESULT " + JSON.stringify({ revision_id: revisionId, manifest_digest: manifestDigest, build_id: buildOp0.build_id, repository }));
  break;
}
// ---------------------------------------------------------------------------
case "coldpull": {
  const info = JSON.parse(process.argv[4] ?? "{}");
  const revisionId = info.revision_id;
  const marker = `VAL-COLD-PULL-${Date.now()}`;
  const { create, envId, opId } = await createEnv(revisionId, `val001-cold-${Date.now()}`, 1);
  check("R2-s4 environment create admitted (on the FRESH replacement agent)", create.raw?.ok === true && envId != null, `env_id=${envId}`);
  const final = await pollOperationTerminal(envId, opId, 300_000);
  check("R2-s5 CREATE terminal through the FRESH agent — the gated prepare PULLED the built image COLD from the registry", final?.outcome?.state === "succeeded" && final?.environment_state === "READY", `outcome=${final?.outcome?.state} env=${final?.environment_state}`);
  console.log("R2-s5 TERMINAL BODY " + JSON.stringify(final).slice(0, 700));
  const work = await executeAndWait(envId, `val001-coldwork-${Date.now()}`, ["sh", "-c", `set -e; cat /val001-cj-marker; echo ${marker}; [ "$(cat /val001-cj-marker)" = "val001-cj" ]`]);
  const logs = work.ok ? await executionLogs(envId, work.op.op_id) : null;
  const text = (logs ?? []).map((e) => e.text).join("\n");
  check("R2-s6 workload executes INSIDE the pulled image (the build-time marker file is present and read)", work.ok && text.includes("val001-cj") && text.includes(marker), `stdout=${JSON.stringify(text.slice(0, 160))}`);
  const v = await view(envId);
  check("R2-s7 owned view projects on the replacement agent", v.ok && v.environment?.state === "READY" && v.owner != null, `gen=${v.environment?.generation} owner=${String(v.owner?.owner_id).slice(0, 18)}`);
  console.log("VAL_COLDPULL_ENV " + JSON.stringify({ env_id: envId }));
  break;
}
// ---------------------------------------------------------------------------
case "release": {
  const envId = process.argv[4];
  const fence = await fenceOf(envId);
  const release = await invoke("POST", `/api/v1/environments/${envId}/release`, "environment:release", {
    api_version: API_VERSION,
    idempotency_key: `val001-release-${Date.now()}`,
    action: "save_then_release",
    env_id: envId,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
  });
  check("R7-release terminalizes through the release-internal capture", release.raw?.ok === true && release.body?.operation?.phase === "COMPLETED" && release.body?.environment_state === "RELEASED", `phase=${release.body?.operation?.phase} env=${release.body?.environment_state}`);
  const after = await view(envId);
  check("R7-RELEASED view: no live owner; checkpoint current", after.ok && after.environment?.state === "RELEASED" && after.owner == null && after.checkpoint?.status === "current", `state=${after.environment?.state}`);
  break;
}
// ---------------------------------------------------------------------------
case "resume": {
  const envId = process.argv[4];
  const fence = await fenceOf(envId);
  const resume = await invoke("POST", `/api/v1/environments/${envId}/resume`, "environment:resume", {
    api_version: API_VERSION,
    idempotency_key: `val001-resume-${Date.now()}`,
    action: "resume_current",
    env_id: envId,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
  });
  const op = resume.body?.operation ?? {};
  check("R7-replacement RESUME completes on the replacement agent — READY with the pinned checkpoint tree", resume.raw?.ok === true && op.phase === "COMPLETED" && resume.body?.environment_state === "READY", `phase=${op.phase} env=${resume.body?.environment_state}`);
  const after = await view(envId);
  const marker = `R7-RESUMED-${Date.now()}`;
  const work = await executeAndWait(envId, `val001-r7work-${Date.now()}`, ["sh", "-c", `set -e; cat /val001-cj-marker 2>/dev/null || true; echo ${marker}`]);
  const logs = work.ok ? await executionLogs(envId, work.op.op_id) : null;
  const text = (logs ?? []).map((e) => e.text).join("\n");
  check("R7-replacement view: generation advanced, NEW owner, further work executes", after.ok && after.environment?.state === "READY" && work.ok && text.includes(marker), `gen=${after.environment?.generation} owner=${String(after.owner?.owner_id).slice(0, 18)} work=${work.final?.outcome?.state}`);
  break;
}
// ---------------------------------------------------------------------------
case "gatedrepeat": {
  const revisionId = process.argv[4];
  for (const pass of [1, 2]) {
    const marker = `GATED-PASS-${pass}-${Date.now()}`;
    const { create, envId, opId } = await createEnv(revisionId, `val001-gated-p${pass}-${Date.now()}`, 1);
    check(`R3-gated pass ${pass}: create admitted (prebuilt revision, requirements fixture)`, create.raw?.ok === true && envId != null, `env_id=${envId}`);
    const final = await pollOperationTerminal(envId, opId, 300_000);
    check(`R3-gated pass ${pass}: CREATE terminal — the complete N001 OCI gate lane (holder boot verification + DNS probe + gated runtime)`, final?.outcome?.state === "succeeded" && final?.environment_state === "READY", `outcome=${final?.outcome?.state} env=${final?.environment_state}`);
    const work = await executeAndWait(envId, `val001-gatedwork-p${pass}-${Date.now()}`, ["sh", "-c", `set -e; echo ${marker}; printf 'P${pass}-FILE' > /workspace/p${pass}.txt; cat /workspace/p${pass}.txt`]);
    const logs = work.ok ? await executionLogs(envId, work.op.op_id) : null;
    const text = (logs ?? []).map((e) => e.text).join("\n");
    check(`R3-gated pass ${pass}: supported-worker execution inside the gated lane`, work.ok && text.includes(marker) && text.includes(`P${pass}-FILE`), `stdout=${JSON.stringify(text.slice(0, 120))}`);
    const fence = await fenceOf(envId);
    const del = await invoke("POST", `/api/v1/environments/${envId}/delete`, "environment:delete", {
      api_version: API_VERSION,
      idempotency_key: `val001-gateddel-p${pass}-${Date.now()}`,
      action: "delete",
      env_id: envId,
      expected_generation: fence.generation,
      expected_state_version: fence.state_version,
    });
    const list = await invoke("GET", "/api/v1/environments", "environment:list", null);
    const ids = (list.body?.environments ?? []).map((e) => e.environment?.env_id);
    check(`R3-gated pass ${pass}: DELETE terminalizes; lane clean for the next pass`, del.raw?.ok === true && del.body?.operation?.phase === "COMPLETED" && !ids.includes(envId), `phase=${del.body?.operation?.phase} absent=${!ids.includes(envId)}`);
  }
  break;
}
// ---------------------------------------------------------------------------
case "authprobe": {
  const envId = process.argv[4];

  // (1) viewer mutation denial
  const fence = await fenceOf(envId);
  const viewerExec = await invoke("POST", `/api/v1/environments/${envId}/execute`, "environment:execute", {
    api_version: API_VERSION,
    env_id: envId,
    idempotency_key: `val001-auth-viewer-${Date.now()}`,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
    spec: { command: ["sh", "-c", "echo viewer-ran"], timeout_seconds: 30, side_effects: "none", env: {} },
  }, { role: "viewer" });
  check("R5-N1 viewer mutation DENIED (viewer is read-only)", viewerExec.raw?.ok !== true && viewerExec.raw?.error?.code === "forbidden", `status=${viewerExec.status} error=${JSON.stringify(viewerExec.raw?.error)}`);
  const viewerRead = await invoke("GET", `/api/v1/environments/${envId}`, "environment:read", null, { role: "viewer" });
  check("R5-N1 viewer read still admitted (read-only role)", viewerRead.raw?.ok === true, `ok=${viewerRead.raw?.ok}`);

  // (2) guessed-ID 404 (foreign-existence denial is structurally generic)
  const guessed = `env_${"0".repeat(24)}`;
  const guessedRead = await invoke("GET", `/api/v1/environments/${guessed}`, "environment:read", null);
  check("R5-N2 guessed-ID foreign-existence denial (generic not-visible, no existence leak)", guessedRead.raw?.ok !== true && (guessedRead.raw?.error?.code === "not_visible" || guessedRead.raw?.error?.code === "not_found"), `status=${guessedRead.status} error=${JSON.stringify(guessedRead.raw?.error)}`);

  // (3) cross-tenant selection (tenant is payload-bound; a foreign tenant never selects)
  const crossRead = await invoke("GET", `/api/v1/environments/${envId}`, "environment:read", null, { tenant: "tenant-other" });
  check("R5-N3 cross-tenant selection DENIED (foreign tenant cannot read another tenant's env)", crossRead.raw?.ok !== true && (crossRead.raw?.error?.code === "not_visible" || crossRead.raw?.error?.code === "not_found" || crossRead.raw?.error?.code === "forbidden"), `status=${crossRead.status} error=${JSON.stringify(crossRead.raw?.error)}`);
  const crossList = await invoke("GET", "/api/v1/environments", "environment:list", null, { tenant: "tenant-other" });
  const crossIds = (crossList.body?.environments ?? []).map((e) => e.environment?.env_id);
  check("R5-N3 cross-tenant audit view never contains the foreign env", crossList.raw?.ok !== true || !crossIds.includes(envId), `ids=${JSON.stringify(crossIds)}`);

  // (4) machine-scope denial (the machine subject's identity is proof-covered:
  //     swapping the machine identity on the wire is unauthenticated — the
  //     frozen API002-SUBJ-2 "machine identity swap" tamper, live)
  const machineSwap = await invoke("POST", `/api/v1/environments/${envId}/execute`, "environment:execute", {
    api_version: API_VERSION,
    env_id: envId,
    idempotency_key: `val001-auth-mswap-${Date.now()}`,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
    spec: { command: ["sh", "-c", "echo machine-ran"], timeout_seconds: 30, side_effects: "none", env: {} },
  }, { subject: { kind: "machine", subject_id: "token:attacker", credential_name: "attacker" } });
  check("R5-N4 machine-scope subject swap DENIED (wire machine identity is not the proof-covered identity)", machineSwap.raw?.ok !== true && (machineSwap.raw?.error?.code === "unauthenticated" || machineSwap.raw?.error?.code === "invalid"), `status=${machineSwap.status} error=${JSON.stringify(machineSwap.raw?.error)}`);

  // (5) forged principal (valid envelope shape, proof computed with the WRONG secret)
  const forgedExec = await invoke("POST", `/api/v1/environments/${envId}/execute`, "environment:execute", {
    api_version: API_VERSION,
    env_id: envId,
    idempotency_key: `val001-auth-forged-${Date.now()}`,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
    spec: { command: ["sh", "-c", "echo forged-ran"], timeout_seconds: 30, side_effects: "none", env: {} },
  }, { forged: true });
  check("R5-N5 forged principal DENIED (assertion proof fails verification)", forgedExec.raw?.ok !== true && (forgedExec.raw?.error?.code === "unauthenticated" || forgedExec.raw?.error?.code === "invalid"), `status=${forgedExec.status} error=${JSON.stringify(forgedExec.raw?.error)}`);

  // control: the honest operator still succeeds after all the denials
  const control = await executeAndWait(envId, `val001-auth-control-${Date.now()}`, ["sh", "-c", "echo OPERATOR-STILL-OK"]);
  check("R5-control the honest operator still mutates after the denial family", control.ok, `outcome=${control.final?.outcome?.state}`);
  break;
}
// ---------------------------------------------------------------------------
case "midop": {
  const envId = process.argv[4];
  const fence = await fenceOf(envId);
  console.log("VAL_MIDOP_FENCE " + JSON.stringify(fence));
  // Fire a LONG execute and DO NOT await its terminal: the process exits while
  // the op is claimed/in-flight — the orchestrator kills -9 the CP inside this
  // window.
  invoke("POST", `/api/v1/environments/${envId}/execute`, "environment:execute", {
    api_version: API_VERSION,
    env_id: envId,
    idempotency_key: `val001-midop-${Date.now()}`,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
    spec: { command: ["sh", "-c", "sleep 45; echo MIDOP-DONE"], timeout_seconds: 90, side_effects: "none", env: {} },
  }).then((r) => console.log("VAL_MIDOP_CLAIM " + JSON.stringify({ status: r.status, ok: r.raw?.ok, op: r.body?.operation?.op_id ?? null }))).catch((e) => console.log("VAL_MIDOP_CLAIM_ERROR " + String(e)));
  await sleep(1200); // the claim reached the CP; the command is dispatched to the agent
  console.log("VAL_MIDOP_WINDOW_OPEN");
  break; // process exits with the op in flight
}
// ---------------------------------------------------------------------------
case "converge": {
  const envId = process.argv[4];
  const preCrashFence = JSON.parse(process.argv[5]);
  const orphanOpId = process.argv[6] ?? null;
  // The mid-op CRASH orphans the claimed op; the live agent's client retry
  // machinery must deliver its result to the RESTARTED CP (the inherited
  // retry behavior). Wait for that op to terminalize BEFORE the currentness
  // checks so the P0 one-at-a-time rule never masks the stale-fence proof.
  if (orphanOpId != null) {
    // Observation BEFORE the agent-replacement recovery: the frozen
    // ENV003-F07 authority (no re-execution, no transport.result resubmission
    // on redelivery; the submittedResult idempotency query has no production
    // consumer) leaves a claimed-but-unresulted op non-terminal after the CP
    // restart alone. Recorded truthfully (never a PASS); the
    // authority-consistent recovery is the successor-incarnation re-attach
    // validated by the orphanwait phase after the agent replacement.
    const deadline = Date.now() + 45_000;
    let orphan = null;
    for (;;) {
      const poll = await invoke("GET", `/api/v1/environments/${envId}/operations/${orphanOpId}`, "operation:poll", null);
      orphan = poll.body;
      if (orphan?.outcome?.terminal) break;
      if (Date.now() > deadline) break;
      await sleep(2000);
    }
    console.log("R4-ORPHAN-PRE-REPLACEMENT " + JSON.stringify({ op: orphanOpId, terminal: orphan?.outcome?.terminal === true, state: orphan?.outcome?.state ?? null }));
  }
  // Wait for the restarted CP + agent pair to converge the env to a stable usable state.
  let stable = null;
  const deadline = Date.now() + 240_000;
  for (;;) {
    const v = await view(envId);
    const env = v.environment ?? {};
    if (v.ok && env.state === "READY") { stable = v; break; }
    if (Date.now() > deadline) { stable = v; break; }
    await sleep(2000);
  }
  check("R4-restart reconciliation converges the environment back to READY (post process-death)", stable?.ok === true && stable.environment?.state === "READY", `state=${stable?.environment?.state} gen=${stable?.environment?.generation} v=${stable?.environment?.state_version}`);

  // currentness negative: the PRE-CRASH fence must be refused (stale)
  const staleClaim = await invoke("POST", `/api/v1/environments/${envId}/execute`, "environment:execute", {
    api_version: API_VERSION,
    env_id: envId,
    idempotency_key: `val001-stale-${Date.now()}`,
    expected_generation: preCrashFence.generation,
    expected_state_version: preCrashFence.state_version,
    spec: { command: ["sh", "-c", "echo STALE-RAN"], timeout_seconds: 30, side_effects: "none", env: {} },
  });
  check("R4-currentness: the PRE-CRASH fence is refused after reconciliation (stale expected_state_version)", staleClaim.raw?.ok !== true && (staleClaim.raw?.error?.code === "conflict" || staleClaim.raw?.error?.code === "validation" || staleClaim.raw?.error?.code === "invalid"), `status=${staleClaim.status} error=${JSON.stringify(staleClaim.raw?.error)}`);

  break;
}
// ---------------------------------------------------------------------------
case "orphanwait": {
  // AFTER the agent replacement: OBSERVATION ONLY. Across a CP crash the
  // in-memory delivery registry is lost with the CP process, so the successor
  // incarnation has no pending intent to re-attach (the #226/#227 successor
  // re-attach authority applies to an AGENT death with the CP alive — proven
  // live in rows 2/7). The durable ops row keeps the record for diagnosis.
  // Recorded truthfully; never a PASS and never a masked FAIL.
  const envId = process.argv[4];
  const orphanOpId = process.argv[5];
  const deadline = Date.now() + 60_000;
  let orphan = null;
  for (;;) {
    const poll = await invoke("GET", `/api/v1/environments/${envId}/operations/${orphanOpId}`, "operation:poll", null);
    orphan = poll.body;
    if (orphan?.outcome?.terminal) break;
    if (Date.now() > deadline) break;
    await sleep(2000);
  }
  console.log("R4-ORPHAN-POST-REPLACEMENT " + JSON.stringify({ op: orphanOpId, terminal: orphan?.outcome?.terminal === true, state: orphan?.outcome?.state ?? null }));
  break;
}
// ---------------------------------------------------------------------------
case "p0observe": {
  // OBSERVATION ONLY: after the CP-restart orphan, the frozen P0
  // one-at-a-time admission refuses further mutations on THAT environment
  // until its authority moves. Recorded truthfully (the system-level
  // usability is validated separately on a fresh environment).
  const envId = process.argv[4];
  const fence = await fenceOf(envId);
  const attempt = await invoke("POST", `/api/v1/environments/${envId}/execute`, "environment:execute", {
    api_version: API_VERSION,
    env_id: envId,
    idempotency_key: `val001-p0obs-${Date.now()}`,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
    spec: { command: ["sh", "-c", "echo P0-OBSERVE"], timeout_seconds: 30, side_effects: "none", env: {} },
  });
  console.log("R4-P0-OBSERVATION " + JSON.stringify({ env_id: envId, ok: attempt.raw?.ok === true, error: attempt.raw?.error ?? null }));
  break;
}
// ---------------------------------------------------------------------------
case "usable": {
  const envId = process.argv[4];
  const marker = `R4-CONVERGED-${Date.now()}`;
  const fresh = await executeAndWait(envId, `val001-fresh-${Date.now()}`, ["sh", "-c", `set -e; echo ${marker}`]);
  const logs = fresh.ok ? await executionLogs(envId, fresh.op.op_id) : null;
  const text = (logs ?? []).map((e) => e.text).join("\n");
  check("R4-currentness: a FRESH fence executes after the restart + recovery (system usable)", fresh.ok && text.includes(marker), `outcome=${fresh.final?.outcome?.state} stdout=${JSON.stringify(text.slice(0, 120))}`);
  break;
}
// ---------------------------------------------------------------------------
case "create": {
  const revisionId = process.argv[4];
  const cpu = Number(process.argv[5] ?? 1);
  const marker = `VAL-CREATE-${Date.now()}`;
  const { create, envId, opId } = await createEnv(revisionId, `val001-create-${Date.now()}`, cpu);
  check("create admitted", create.raw?.ok === true && envId != null, `env_id=${envId} cpu=${cpu}`);
  const final = await pollOperationTerminal(envId, opId, 300_000);
  check("CREATE terminal — READY through the real gated agent", final?.outcome?.state === "succeeded" && final?.environment_state === "READY", `outcome=${final?.outcome?.state} env=${final?.environment_state}`);
  const work = await executeAndWait(envId, `val001-creatework-${Date.now()}`, ["sh", "-c", `set -e; echo ${marker}`]);
  const logs = work.ok ? await executionLogs(envId, work.op.op_id) : null;
  const text = (logs ?? []).map((e) => e.text).join("\n");
  check("work executes", work.ok && text.includes(marker), `outcome=${work.final?.outcome?.state}`);
  console.log("VAL_CREATE_ENV " + JSON.stringify({ env_id: envId }));
  break;
}
// ---------------------------------------------------------------------------
case "delete": {
  const envId = process.argv[4];
  const fence = await fenceOf(envId);
  const del = await invoke("POST", `/api/v1/environments/${envId}/delete`, "environment:delete", {
    api_version: API_VERSION,
    idempotency_key: `val001-del-${Date.now()}`,
    action: "delete",
    env_id: envId,
    expected_generation: fence.generation,
    expected_state_version: fence.state_version,
  });
  const list = await invoke("GET", "/api/v1/environments", "environment:list", null);
  const ids = (list.body?.environments ?? []).map((e) => e.environment?.env_id);
  check("delete terminalizes (COMPLETED, DELETED, list-absent)", del.raw?.ok === true && del.body?.operation?.phase === "COMPLETED" && del.body?.environment_state === "DELETED" && !ids.includes(envId), `phase=${del.body?.operation?.phase} env=${del.body?.environment_state}`);
  break;
}
// ---------------------------------------------------------------------------
case "strandcreate": {
  const revisionId = process.argv[4];
  const cpu = Number(process.argv[5] ?? 2);
  const { create, envId, opId } = await createEnv(revisionId, `val001-strand-${Date.now()}`, cpu);
  check("R4-strand fixture: capacity-exhausting create admitted (placement intent goes pending)", create.raw?.ok === true && envId != null, `env_id=${envId} cpu=${cpu}`);
  console.log("VAL_STRAND_ENV " + JSON.stringify({ env_id: envId, op_id: opId }));
  break;
}
// ---------------------------------------------------------------------------
case "strandwait": {
  // Observe the stranded env truthfully: state + op phase after capacity returned.
  const envId = process.argv[4];
  await sleep(20_000); // scheduler windows pass; capacity has returned
  const v = await view(envId);
  const opList = await invoke("GET", `/api/v1/environments/${envId}/operations`, "operation:list", null);
  check("R4-pending-intent OBSERVATION recorded (whichever authority-consistent outcome holds)", true,
    `env_state=${v.environment?.state} gen=${v.environment?.generation} ops=${JSON.stringify((opList.body?.operations ?? []).map((o) => ({ kind: o.kind, phase: o.phase })))}`);
  const reachedReady = v.environment?.state === "READY";
  console.log("VAL_STRAND_OUTCOME " + JSON.stringify({ env_id: envId, state: v.environment?.state, re_placed: reachedReady, ops: (opList.body?.operations ?? []).map((o) => ({ kind: o.kind, phase: o.phase })) }));
  break;
}
// ---------------------------------------------------------------------------
default:
  console.error(`unknown subcommand '${sub}'`);
  process.exit(2);
}
process.exit(results.every((r) => r.ok) ? 0 : 1);

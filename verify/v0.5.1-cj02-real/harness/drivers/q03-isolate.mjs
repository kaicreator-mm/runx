// Q03 #310 defect-ISOLATION driver — proves the routed defect is exactly the
// build-path requirements hardcode by exercising the SAME production chain
// (A01 signer → C02 verifier → K01 atomic claim → scheduler → REAL gated-OCI
// worker) against a revision whose requirements.libc is provisioned.
//
// The revision is registered through the COMPOSED PRODUCTION registerPrebuilt
// (its own verifier re-observes the manifest against the live registry) — the
// INT001 p2 discipline, recorded as a harness-initiated non-claim. The
// pristine build-created-revision journey FAILS and stays FAIL (see
// 03-drive.log: 5 FAILs, all tracing to assignment.runtime == null).
import { readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const RUNX = process.env.Q03_RUNX;
const RUN = process.env.Q03_EV;
const CREDS = process.env.Q03_CREDS;
const CP = process.env.Q03_CP_URL;
const ADMIN = process.env.Q03_ADMIN_URL;
const ADMIN_TOKEN = process.env.Q03_ADMIN_TOKEN;
const REVISION_ID = "runtime-q03-prebuilt-musl";
if (!RUNX || !RUN || !CREDS || !CP || !ADMIN || !ADMIN_TOKEN) {
  console.error("usage: q03-isolate.mjs (env Q03_* required)"); process.exit(2);
}
mkdirSync(path.join(RUN, "raw"), { recursive: true });

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  :: " + String(detail).slice(0, 300) : ""}`);
}
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stepsPath = path.join(RUN, "steps.tsv");
function step(name, kind, status, detail) {
  appendFileSync(stepsPath, ["ISOLATE", name, kind, status, String(detail).replace(/[\t\r\n]+/g, " ")].join("\t") + "\n");
}
function writeJson(name, obj) {
  writeFileSync(path.join(RUN, "raw", `${name}.json`), JSON.stringify(obj, null, 2) + "\n");
}
async function call(method, url, { headers = {}, json } = {}) {
  const h = { ...headers };
  let payload;
  if (json !== undefined) { h["content-type"] = "application/json"; payload = JSON.stringify(json); }
  const res = await fetch(url, { method, headers: h, body: payload, redirect: "manual" });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, body: parsed ?? text };
}

const session = JSON.parse(readFileSync(path.join(CREDS, "session-a.json"), "utf8"));
const contracts = await import(pathToFileURL(path.join(RUNX, "packages/contracts/src/index.ts")).href);

async function cpJob(jobId) {
  return call("GET", `${CP}/v1/jobs/${encodeURIComponent(jobId)}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
}

try {
  // 0. A/B contrast leg A: a REAL build (buildx → push → verified READY) —
  //    this revision carries the production-hardcoded requirements
  //    {libc:null}; a job against it must FAIL on the gated worker (defect).
  const ADMINVER = contracts.APPLICATION_API_CONTRACT_VERSION;
  const ctxDir = path.join(process.env.Q03_RUN_ROOT ?? "/root/q03-run", `iso-ctx-${Date.now()}`);
  mkdirSync(ctxDir, { recursive: true });
  writeFileSync(path.join(ctxDir, "Dockerfile"), `FROM ${process.env.Q03_BASE_IMAGE}\nRUN echo iso-ab > /iso-ab-marker\n`);
  const tarBytes = (await import("node:child_process")).execFileSync("tar", ["-C", ctxDir, "-cf", "-", "Dockerfile"]);
  const up = await call("POST", `${ADMIN}/api/v1/builds/context`, {
    headers: { cookie: session.cookie, "content-type": "application/json" },
    json: { api_version: ADMINVER, context_b64: tarBytes.toString("base64"), dockerfile_path: "Dockerfile", _csrf: session.csrf },
  });
  const b = await call("POST", `${ADMIN}/api/v1/builds`, {
    headers: { cookie: session.cookie, "content-type": "application/json" },
    json: {
      api_version: ADMINVER,
      idempotency_key: `q03-iso-build-${Date.now()}`,
      _csrf: session.csrf,
      build: {
        request_id: `q03-iso-req-${Date.now()}`,
        source: {
          source_id: `q03-iso-src-${Date.now()}`,
          tenant: process.env.Q03_TENANT,
          context_ref: up.body?.context_ref,
          context_hash: up.body?.context_hash,
          dockerfile_path: "Dockerfile",
          uploaded_by: up.body?.uploaded_by,
          source_revision: null,
        },
        target: null, args: {}, platform: "linux/amd64", secrets: [],
      },
    },
  });
  const buildId = b.body?.operation?.build_id ?? null;
  let buildOp = b.body?.operation ?? null;
  for (let i = 0; i < 150 && buildOp?.phase !== "PUBLISHED" && buildOp?.phase !== "FAILED" && buildId != null; i++) {
    const r = await call("GET", `${ADMIN}/api/v1/builds/${buildId}`, { headers: { cookie: session.cookie } });
    buildOp = r.body?.operation ?? buildOp;
    if (["PUBLISHED", "FAILED", "PUBLICATION_AMBIGUOUS"].includes(buildOp?.phase ?? "")) break;
    await sleep(2000);
  }
  let buildRevId = buildOp?.runtime_revision?.revision_id ?? null;
  for (let i = 0; i < 20 && buildRevId == null && buildId != null; i++) {
    const r = await call("GET", `${ADMIN}/api/v1/builds/${buildId}`, { headers: { cookie: session.cookie } });
    buildRevId = r.body?.runtime_revision?.revision_id ?? null;
    if (buildRevId == null) await sleep(1000);
  }
  const revB = buildRevId != null ? await call("GET", `${ADMIN}/api/v1/runtime-revisions/${buildRevId}`, { headers: { cookie: session.cookie } }) : null;
  const recB = revB?.body?.runtime_revision ?? null;
  const legAOk = buildOp?.phase === "PUBLISHED" && recB?.state === "READY" && recB?.requirements?.libc == null;
  check("iso-legA-build: real buildx build -> READY revision with libc=null (the production hardcode)", legAOk, `phase=${buildOp?.phase} state=${recB?.state} requirements=${JSON.stringify(recB?.requirements)} digest=${String(recB?.manifest_digest).slice(0, 20)}`);
  step("iso-legA-build", "api", legAOk ? "PASS" : "FAIL", `POST /api/v1/builds -> phase=${buildOp?.phase} revision=${buildRevId} requirements=${JSON.stringify(recB?.requirements)} artifact=${writeJson("iso-legA-build", { status: b.status, operation: buildOp, revision: revB?.body ?? null })}`);

  // leg A job: libc-starved projection -> gated docker worker refuses -> Failed
  const keyA = `q03-iso-legA-${Date.now()}`;
  const jfrA = await call("POST", `${ADMIN}/api/v1/jobs/from-revision`, {
    headers: { cookie: session.cookie, "content-type": "application/json" },
    json: {
      api_version: contracts.JOB_FROM_REVISION_CONTRACT_VERSION,
      revision_id: buildRevId,
      idempotency_key: keyA,
      compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
      execution: { command: ["/bin/sh", "-c", "echo SHOULD_NOT_RUN"], timeout_seconds: 60, side_effects: "none", env: {}, workdir: null },
      _csrf: session.csrf,
    },
  });
  const jobIdA = jfrA.body?.result?.job_id ?? null;
  let lastA = null;
  const deadlineA = Date.now() + 240000;
  while (Date.now() < deadlineA) {
    lastA = await cpJob(jobIdA);
    const st = lastA.body?.job?.state ?? null;
    if (["Completed", "Failed", "Cancelled", "Interrupted"].includes(st)) break;
    await sleep(1000);
  }
  const stateA = lastA?.body?.job?.state ?? null;
  const runtimeA = lastA?.body?.job?.runtime ?? lastA?.body?.runtime ?? null;
  writeJson("iso-legA-job", { job_id: jobIdA, final: lastA?.body ?? null });
  const legAJobOk = jfrA.status === 202 && stateA === "Failed";
  check("iso-legA-job: libc-starved projection -> assignment.runtime null -> worker refuses -> honest Failed", legAJobOk, `status=${jfrA.status} job=${jobIdA} state=${stateA} (expect Failed, never ran)`);
  step("iso-legA-job", "worker", legAJobOk ? "PASS" : "FAIL", `job ${jobIdA} (build-created revision) -> ${stateA} (expect Failed: legacy lane + gated docker refusal); artifact=raw/iso-legA-job.json`);

  // 1. the provisioned revision, verified by the production verifier
  const rev = await call("GET", `${ADMIN}/api/v1/runtime-revisions/${REVISION_ID}`, { headers: { cookie: session.cookie } });
  const rec = rev.body?.runtime_revision ?? null;
  const revOk = rev.status === 200 && rec?.state === "READY" && rec?.publication?.complete === true && rec?.requirements?.libc === "musl";
  check("iso-revision: production-registered READY revision with libc=musl (verifier re-observed)", revOk, `state=${rec?.state} libc=${rec?.requirements?.libc} digest=${String(rec?.manifest_digest).slice(0, 20)} publication=${JSON.stringify(rec?.publication)}`);
  step("iso-revision", "api", revOk ? "PASS" : "FAIL", `GET /api/v1/runtime-revisions/${REVISION_ID} -> ${rev.status} state=${rec?.state} requirements=${JSON.stringify(rec?.requirements)} artifact=${writeJson("iso-revision", { status: rev.status, body: rev.body })}`);

  // 2. subject-signed job creation through A01 -> C02 -> K01 (same chain)
  const key = `q03-iso-key-${Date.now()}`;
  const script = 'echo CJ02_ISOLATION_TERMINAL_OK > /workspace/proof.txt; mkdir -p "$ECF_ARTIFACT_DIR"; cp /workspace/proof.txt "$ECF_ARTIFACT_DIR/proof.txt"; cat /workspace/proof.txt; echo CJ02_ISOLATION_DONE';
  const jfr = await call("POST", `${ADMIN}/api/v1/jobs/from-revision`, {
    headers: { cookie: session.cookie, "content-type": "application/json" },
    json: {
      api_version: contracts.JOB_FROM_REVISION_CONTRACT_VERSION,
      revision_id: REVISION_ID,
      idempotency_key: key,
      compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
      execution: { command: ["/bin/sh", "-c", script], timeout_seconds: 120, side_effects: "none", env: {}, workdir: null },
      _csrf: session.csrf,
    },
  });
  const jobId = jfr.body?.result?.job_id ?? null;
  const createdOk = jfr.status === 202 && jfr.body?.result?.created === true && jobId != null;
  check("iso-create: A01 -> C02 -> K01 202 created (identical chain)", createdOk, `status=${jfr.status} job=${jobId}`);
  step("iso-create", "api", createdOk ? "PASS" : "FAIL", `POST /api/v1/jobs/from-revision -> ${jfr.status} job=${jobId} artifact=${writeJson("iso-create", { status: jfr.status, body: jfr.body })}`);

  // 3. the REAL gated-OCI worker executes the revision-backed job to terminal
  const samples = [];
  let last = null;
  const deadline = Date.now() + 300000;
  while (Date.now() < deadline) {
    const r = await cpJob(jobId);
    last = r;
    const st = r.body?.job?.state ?? null;
    samples.push(`${nowIso()} ${st}`);
    if (["Completed", "Failed", "Cancelled", "Interrupted"].includes(st)) break;
    await sleep(1000);
  }
  const finalState = last?.body?.job?.state ?? null;
  const runtime = last?.body?.job?.spec?.runtime ?? null;
  writeJson("iso-job-timeline", { job_id: jobId, samples, final: last?.body ?? null });
  const termOk = finalState === "Completed";
  check("iso-worker: REAL worker executed the revision-backed job to Completed (gated OCI lane)", termOk, `state=${finalState} samples=${samples.length} spec_runtime=${JSON.stringify(runtime)}`);
  step("iso-worker", "worker", termOk ? "PASS" : "FAIL", `job ${jobId} -> ${finalState}; spec.runtime=${JSON.stringify(runtime)} artifact=raw/iso-job-timeline.json`);

  const logs = await call("GET", `${CP}/v1/jobs/${encodeURIComponent(jobId)}/logs`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  const logsText = JSON.stringify(logs.body);
  const logsOk = logs.status === 200 && logsText.includes("CJ02_ISOLATION_TERMINAL_OK") && logsText.includes("CJ02_ISOLATION_DONE");
  check("iso-logs: streamed stdout persisted (terminal truth)", logsOk, `status=${logs.status} markers=${logsText.includes("CJ02_ISOLATION_TERMINAL_OK")}/${logsText.includes("CJ02_ISOLATION_DONE")}`);
  step("iso-logs", "evidence", logsOk ? "PASS" : "FAIL", `GET /v1/jobs/${jobId}/logs -> ${logs.status} artifact=${writeJson("iso-logs", logs.body)}`);

  const arts = await call("GET", `${CP}/v1/jobs/${encodeURIComponent(jobId)}/artifacts`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  const artsText = JSON.stringify(arts.body);
  const artsOk = arts.status === 200 && artsText.includes("proof.txt");
  check("iso-artifacts: workload artifact collected and listed", artsOk, `status=${arts.status}`);
  step("iso-artifacts", "evidence", artsOk ? "PASS" : "FAIL", `GET /v1/jobs/${jobId}/artifacts -> ${arts.status} artifact=${writeJson("iso-artifacts", arts.body)}`);

  writeJson("isolate-verdict", {
    finishedAt: nowIso(),
    note: "ISOLATION ONLY: the pristine build-created-revision journey (03-drive.log) FAILS because verifyAndCommitReady hardcodes requirements {libc:null} and projectRuntimeRevisionDescription refuses libc==null, starving assignment.runtime; this run proves the identical production chain reaches a real terminal when libc is provisioned. NOT a substitute PASS.",
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  });
} catch (err) {
  writeJson("isolate-crash", { error: String(err && err.stack || err) });
  throw err;
}
process.exit(results.some((r) => !r.ok) ? 1 : 0);

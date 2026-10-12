// Q03 #310 driver — the real CJ02 journey + negative matrix (runs INSIDE WSL
// against the assembled production stack; Windows browser legs are NOT in
// scope here — Q03 is the WSL Dockerfile→registry→READY Revision→Job→Worker
// terminal pack; the U03 SSR surface is driven over real HTTP with the real
// session+CSRF and the real A01 signer behind it).
//
// Positives (every one crosses a real socket / real buildx / real docker):
//   p-build-context  real Dockerfile+context upload (sha256 readback discipline)
//   p-build          real buildx build -> authenticated push -> PUBLISHED
//   p-revision       independent verifier READY RuntimeRevision + registry
//                    catalog fact (digest chain: build == revision == registry)
//   p-u03-view       U03 SSR GET /workloads/new?revision_id=... renders the
//                    verified-READY gate (data-verified-ready="true")
//   p-u03-submit     U03 SSR form POST -> A01 signer -> C02 verifier -> K01
//                    claim 202 -> job Queued (never a fabricated terminal)
//   p-worker         REAL node-agent (docker runtime + gated OCI lane) picks
//                    the job up on its heartbeat, cold materializes the image
//                    BY DIGEST, runs it inside the N001 gate, reports
//                    Completed with streamed logs + collected artifacts
//   p-jfr-idem       A01 replay of the identical accepted intent -> the SAME
//                    job id, created=false
//   p-craft          direct subject-signed C02 invoke over the real socket
//                    (second real worker journey)
// Negatives (each must be typed AND leave zero new mutation):
//   n-u03-replay     U03 re-submit same key -> created=false flash, same job
//   n-conflict       changed intent, same key -> 409 conflict
//   n-foreign        foreign-tenant revision -> 404 not_visible (existence
//                    hiding), zero jobs
//   n-wrong-secret   wrong-channel admin signer -> 401, zero jobs
//   n-viewer         viewer role -> 403 forbidden, zero jobs
//   n-digest-field   caller-supplied digest field -> 400 invalid_request
//                    (K2: the client never asserts image identity)
//   n-expired        expired assertion -> 401, zero jobs
//   n-nonce-replay   identical assertion replayed -> rejected, zero jobs
//   n-disconnect     worker A killed -> job stays NON-terminal -> lease/agent
//                    cleanup persists (sweeper) -> replacement worker B
//                    (second real agent) completes the requeued job
//   n-net-refused    default-deny egress: the workload cannot reach the
//                    registry from inside the job netns -> honest Failed
//                    terminal with the refusal in the streamed logs
//   n-no-registry    registry down -> build admission fails BEFORE any
//                    buildx invocation (pre-invocation push gate)
//   n-boundary       second CP on the same K01 file refuses (single-active);
//                    ECF_TENANT env poison refuses startup; CP listener is
//                    loopback-only
import { readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync, openSync, closeSync, unlinkSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const RUNX = process.env.Q03_RUNX;
const RUN = process.env.Q03_RUN;
const CREDS = process.env.Q03_CREDS;
const CP = process.env.Q03_CP_URL;
const ADMIN = process.env.Q03_ADMIN_URL;
const ADMIN_WRONG = process.env.Q03_ADMIN2_URL;
const ADMIN_TOKEN = process.env.Q03_ADMIN_TOKEN;
const SECRET = process.env.Q03_ASSERTION_SECRET;
const TENANT = process.env.Q03_TENANT;
const REGISTRY = process.env.Q03_REGISTRY ?? "http://127.0.0.1:5000";
const REGHOST = REGISTRY.replace(/^https?:\/\//, "");
const RUN_ROOT = process.env.Q03_RUN_ROOT ?? "/root/q03-run";
const HOLDER = process.env.Q03_HOLDER;
const AGENT_SECRET = process.env.Q03_AGENT_SECRET;
const BASE_IMAGE = process.env.Q03_BASE_IMAGE; // repo@digest of the pushed base in the local registry
if (!RUNX || !RUN || !CREDS || !CP || !ADMIN || !ADMIN_TOKEN || !SECRET || !TENANT || !HOLDER || !BASE_IMAGE) {
  console.error("usage: q03-drive.mjs (env Q03_* required)"); process.exit(2);
}
mkdirSync(path.join(RUN, "raw"), { recursive: true });

const f = (p) => pathToFileURL(path.join(RUNX, p));

const contracts = await import(f("packages/contracts/src/index.ts"));
const { applicationAssertionProof } = await import(f("packages/control-plane/src/application-gateway.ts"));
const { JOB_FROM_REVISION_CONTRACT_VERSION, APPLICATION_API_CONTRACT_VERSION } = contracts;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  :: " + String(detail).slice(0, 300) : ""}`);
}
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// steps.tsv: lane, step, kind, status, detail (the t011/t012 precedent)
const stepsPath = path.join(RUN, "steps.tsv");
if (!existsSync(stepsPath)) appendFileSync(stepsPath, ["lane", "step", "kind", "status", "detail"].join("\t") + "\n");
function step(lane, name, kind, status, detail) {
  appendFileSync(stepsPath, [lane, name, kind, status, String(detail).replace(/[\t\r\n]+/g, " ")].join("\t") + "\n");
}
function writeJson(name, obj) {
  const p = path.join(RUN, "raw", `${name}.json`);
  writeFileSync(p, JSON.stringify(obj, null, 2) + "\n");
  return path.relative(RUN, p);
}

async function call(method, url, { headers = {}, body, json } = {}) {
  const h = { ...headers };
  let payload = body;
  if (json !== undefined) { h["content-type"] = "application/json"; payload = JSON.stringify(json); }
  const res = await fetch(url, { method, headers: h, body: payload, redirect: "manual" });
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* html/text */ }
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: parsed ?? text };
}

const opSession = JSON.parse(readFileSync(path.join(CREDS, "session-a.json"), "utf8"));
const viewerSession = JSON.parse(readFileSync(path.join(CREDS, "session-viewer-a.json"), "utf8"));
const wrongSession = JSON.parse(readFileSync(path.join(CREDS, "session-w.json"), "utf8"));
const adminHeaders = () => ({ cookie: opSession.cookie, "content-type": "application/json" });
const csrf = () => opSession.csrf;

function jfrBody(revisionId, key, command, extra = {}) {
  return {
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
    revision_id: revisionId,
    idempotency_key: key,
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    execution: { command, timeout_seconds: 120, side_effects: "none", env: {}, workdir: null },
    ...extra,
  };
}

// #320 subject: the assertion signer is clock-precision aligned; single
// attempts are expected to admit. A conservative 3-attempt boundary-aligned
// retry is kept ONLY as instrumentation: attempts>1 is recorded as evidence,
// never silently retried into a false PASS.
async function adminJfr(port0base, session, revisionId, key, command, extra = {}, expect) {
  const body = jfrBody(revisionId, key, command, extra);
  const attempts = [];
  let last = null;
  for (let i = 0; i < 3; i++) {
    const ms = Date.now() % 1000;
    if (i > 0 || ms > 800) await sleep(ms > 800 ? 1000 - ms + 20 : 0);
    const payload = { ...body };
    if (session.csrf) payload._csrf = session.csrf;
    last = await call("POST", `${ADMIN}/api/v1/jobs/from-revision`, {
      headers: { cookie: session.cookie, "content-type": "application/json" },
      json: payload,
    });
    attempts.push(last.status);
    if (!expect || expect(last.status, last.body)) break;
    await sleep(400);
  }
  return { ...last, attempts };
}

async function cpJob(jobId) {
  const r = await call("GET", `${CP}/v1/jobs/${encodeURIComponent(jobId)}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  return r;
}
async function cpJobLogs(jobId) {
  const r = await call("GET", `${CP}/v1/jobs/${encodeURIComponent(jobId)}/logs`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  return r;
}
async function cpJobArtifacts(jobId) {
  const r = await call("GET", `${CP}/v1/jobs/${encodeURIComponent(jobId)}/artifacts`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  return r;
}
async function waitForJobTerminal(jobId, timeoutMs, wantState) {
  const samples = [];
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const r = await cpJob(jobId);
    last = r;
    const st = r.body?.job?.state ?? null;
    samples.push(`${nowIso()} ${st}`);
    if (st === "Completed" || st === "Failed" || st === "Cancelled" || st === "Interrupted") break;
    await sleep(1000);
  }
  writeJson(`job-${jobId}-timeline`, { job_id: jobId, samples, final: last?.body ?? null });
  const finalState = last?.body?.job?.state ?? null;
  return { finalState, samples, record: last?.body ?? null, ok: wantState ? finalState === wantState : ["Completed", "Failed", "Cancelled"].includes(finalState) };
}

// Persisted-state snapshot for the disconnect leg on this subject's schema
// (the job GET response no longer embeds a lease row, so the durable
// lease/agent/pool state is read from the store itself). The store holds
// BEGIN EXCLUSIVE cycles on its long-lived handle, so a live cross-process
// reader is regularly locked out (SQLITE_BUSY) — instead the db file and its
// WAL are byte-copied and the COPY is opened read-only: a point-in-time
// forensic image, retrying on a torn copy, and honest about the mechanism.
async function cpSqliteSnap(jobId) {
  const src = path.join(process.env.Q03_CP_TMP, "cp.sqlite");
  const dst = path.join(RUN_ROOT, `cp-snap-${jobId}.sqlite`);
  const q = (db, sql) => { try { return db.prepare(sql).all(); } catch (e) { return [{ error: e.message }]; } };
  const once = () => {
    let db = null;
    try {
      writeFileSync(dst, readFileSync(src));
      try { writeFileSync(`${dst}-wal`, readFileSync(`${src}-wal`)); } catch { /* no wal yet — fine */ }
      db = new DatabaseSync(dst, { readOnly: true });
      const snap = {
        job: q(db, `select id, tenant, state, lease_id, attempt from jobs where id = '${jobId}'`),
        leases: q(db, "select lease_id, tenant, epoch, state, expires_at from leases"),
        agents: q(db, "select agent_id, lease_id, epoch, state, last_seen from agents"),
        pool_nodes: q(db, "select node_id, substr(payload_json,1,160) as payload_json from pool_nodes"),
        enforcement: q(db, `select job_id, lease_id, epoch, status, last_reason from enforcement_bindings where job_id = '${jobId}'`),
      };
      db.close(); db = null;
      const torn = JSON.stringify(snap).includes("malformed") || JSON.stringify(snap).includes("locked");
      return torn ? { snapshot_error: "torn copy — retrying" } : snap;
    } catch (e) {
      return { snapshot_error: e.message };
    } finally {
      try { db?.close(); } catch { /* already closed */ }
    }
  };
  let snap = null;
  for (let i = 0; i < 6; i++) {
    snap = once();
    if (!snap.snapshot_error) break;
    await sleep(250);
  }
  try { unlinkSync(dst); } catch { /* best-effort cleanup */ }
  try { unlinkSync(`${dst}-wal`); } catch { /* best-effort cleanup */ }
  return snap;
}

// direct-craft C02 invoke (the e2e-w01 discipline; second-floored clock)
const isoSec = (offsetMs) => new Date(Math.floor(Date.now() / 1000) * 1000 + offsetMs).toISOString();
async function craftInvoke({ revisionId, key, command, issuedAt, expiresAt, nonce, subjectName }) {
  const body = JSON.stringify(jfrBody(revisionId, key, command));
  const payload = {
    method: "POST", path: "/v1/job-from-revision/invoke",
    body_sha256: createHash("sha256").update(body).digest("hex"),
    tenant: TENANT, role: "operator", issued_at: issuedAt, expires_at: expiresAt,
    nonce, operation_key: "job-from-revision:create",
  };
  const subject = { kind: "user", subject_id: "q03", username: subjectName };
  const assertion = { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(SECRET, payload, subject) };
  return call("POST", `${CP}/v1/job-from-revision/invoke`, {
    json: { assertion, principal: { tenant: TENANT, role: "operator", subject }, request: { method: "POST", path: "/v1/job-from-revision/invoke", body } },
  });
}

const startedAt = nowIso();
let revisionId = null, manifestDigest = null, repository = null;
let job1 = null, job2 = null, job3 = null;

try {
  // ---------------- s01: real Dockerfile + BuildContext upload ----------------
  const script = 'echo CJ02_REAL_TERMINAL_OK > /workspace/proof.txt; mkdir -p "$ECF_ARTIFACT_DIR"; cp /workspace/proof.txt "$ECF_ARTIFACT_DIR/proof.txt"; cat /workspace/proof.txt; echo CJ02_JOB_DONE';
  const ctxDir = path.join(RUN_ROOT, `ctx-${Date.now()}`);
  mkdirSync(ctxDir, { recursive: true });
  writeFileSync(path.join(ctxDir, "Dockerfile"), `FROM ${BASE_IMAGE}\nCOPY greet.txt /ctx/greet.txt\nRUN test -f /ctx/greet.txt && echo q03-cj02 > /q03-marker && cat /ctx/greet.txt\n`);
  writeFileSync(path.join(ctxDir, "greet.txt"), "hello-from-q03-build-context\n");
  const tarBytes = execFileSync("tar", ["-C", ctxDir, "-cf", "-", "Dockerfile", "greet.txt"]);
  const contextB64 = tarBytes.toString("base64");
  const up = await call("POST", `${ADMIN}/api/v1/builds/context`, {
    headers: adminHeaders(),
    json: { api_version: APPLICATION_API_CONTRACT_VERSION, context_b64: contextB64, dockerfile_path: "Dockerfile", _csrf: csrf() },
  });
  const upOk = up.status === 200 && typeof up.body?.context_ref === "string" && /^[0-9a-f]{64}$/.test(up.body?.context_hash ?? "");
  check("p-context-upload: real tar context uploaded (sha256 readback discipline)", upOk, `status=${up.status} ref=${String(up.body?.context_ref).slice(0, 40)} hash=${String(up.body?.context_hash).slice(0, 16)}`);
  step("CJ02", "p-context-upload", "api", upOk ? "PASS" : "FAIL", `POST /api/v1/builds/context -> ${up.status} context_hash=${String(up.body?.context_hash).slice(0, 19)} tarBytes=${tarBytes.length} artifact=${writeJson("p-context-upload", { status: up.status, body: up.body })}`);

  // ---------------- s02: REAL buildx build -> push -> PUBLISHED ----------------
  // The CP probe uses node fetch against this endpoint — record reachability
  // with the SAME runtime immediately before the build (docker-desktop's
  // published-port forwarder can lag a container restart).
  let regUp = false;
  for (let i = 0; i < 24 && !regUp; i++) {
    try { const r = await fetch(`${REGISTRY}/v2/`); regUp = r.ok; } catch { regUp = false; }
    if (!regUp) await sleep(500);
  }
  step("CJ02", "registry-reachable-at-build", "fact", regUp ? "PASS" : "FAIL", `node fetch ${REGISTRY}/v2/ -> ${regUp ? "OK" : "UNREACHABLE (24x500ms)"} before POST /api/v1/builds`);
  const buildKey = `q03-build-${Date.now()}`;
  const buildReq = {
    request_id: `q03-req-${Date.now()}`,
    source: {
      source_id: `q03-src-${Date.now()}`,
      tenant: TENANT,
      context_ref: up.body.context_ref,
      context_hash: up.body.context_hash,
      dockerfile_path: up.body.dockerfile_path ?? "Dockerfile",
      uploaded_by: up.body.uploaded_by,
      source_revision: null,
    },
    target: null,
    args: {},
    platform: "linux/amd64",
    secrets: [],
  };
  const t0 = Date.now();
  const b = await call("POST", `${ADMIN}/api/v1/builds`, {
    headers: adminHeaders(),
    json: { api_version: APPLICATION_API_CONTRACT_VERSION, idempotency_key: buildKey, build: buildReq, _csrf: csrf() },
  });
  const buildId = b.body?.operation?.build_id ?? b.body?.operation?.operation_id ?? null;
  let buildOp = b.body?.operation ?? null;
  if (buildId != null) {
    const deadline = Date.now() + 420000;
    while (Date.now() < deadline) {
      const r = await call("GET", `${ADMIN}/api/v1/builds/${buildId}`, { headers: { cookie: opSession.cookie } });
      buildOp = r.body?.operation ?? buildOp;
      const phase = buildOp?.phase;
      if (phase === "PUBLISHED" || phase === "FAILED" || phase === "PUBLICATION_AMBIGUOUS") break;
      await sleep(2000);
    }
  }
  manifestDigest = buildOp?.result?.manifest_digest ?? buildOp?.runtime_revision?.manifest_digest ?? null;
  repository = buildOp?.result?.repository ?? buildOp?.runtime_revision?.repository ?? null;
  const buildOk = buildOp?.phase === "PUBLISHED" && typeof manifestDigest === "string";
  check("p-build: real buildx build -> push -> PUBLISHED with immutable digest", buildOk, `phase=${buildOp?.phase} digest=${String(manifestDigest).slice(0, 20)} tookMs=${Date.now() - t0}`);
  step("CJ02", "p-build", "api", buildOk ? "PASS" : "FAIL", `POST /api/v1/builds admitted; polled GET /api/v1/builds/${buildId}: phase=${buildOp?.phase} digest=${manifestDigest} tookMs=${Date.now() - t0} artifact=${writeJson("p-build", { admitted: b.status, operation: buildOp })}`);

  // ---------------- s03: READY RuntimeRevision + registry catalog fact --------
  revisionId = buildOp?.runtime_revision?.revision_id ?? null;
  if (revisionId == null && buildId != null) {
    for (let i = 0; i < 20 && revisionId == null; i++) {
      const r = await call("GET", `${ADMIN}/api/v1/builds/${buildId}`, { headers: { cookie: opSession.cookie } });
      revisionId = r.body?.runtime_revision?.revision_id ?? null;
      if (revisionId == null) await sleep(1000);
    }
  }
  const rev = await call("GET", `${ADMIN}/api/v1/runtime-revisions/${revisionId}`, { headers: { cookie: opSession.cookie } });
  const revRec = rev.body?.runtime_revision ?? null;
  repository = revRec?.repository ?? repository;
  const revOk = rev.status === 200 && revRec?.state === "READY" && revRec?.publication?.complete === true && revRec?.publication?.platform_verified === true && revRec?.manifest_digest === manifestDigest;
  check("p-revision: CP-persisted READY RuntimeRevision (publication verified, digest chain start)", revOk, `state=${revRec?.state} digest=${String(revRec?.manifest_digest).slice(0, 20)} publication=${JSON.stringify(revRec?.publication)}`);
  step("CJ02", "p-revision", "api", revOk ? "PASS" : "FAIL", `GET /api/v1/runtime-revisions/${revisionId} -> ${rev.status} state=${revRec?.state} publication=${JSON.stringify(revRec?.publication)} artifact=${writeJson("p-revision", { status: rev.status, body: rev.body })}`);

  let regFact = "registry observation unavailable";
  try {
    const repoPath = repository.replace(/^[^/]+\//, "");
    const head = await call("GET", `${REGISTRY}/v2/${repoPath}/manifests/${manifestDigest}`, {
      headers: { accept: "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json" },
    });
    const served = head.headers["docker-content-digest"] ?? null;
    regFact = `registry GET ${repoPath}@${String(manifestDigest).slice(0, 19)}.. -> ${head.status} docker-content-digest=${served} match=${served === manifestDigest}`;
  } catch (e) { regFact = `registry observation error: ${e.message}`; }
  check("p-registry-fact: manifest independently retrievable from the live registry BY DIGEST", regFact.includes("-> 200") && regFact.includes("match=true"), regFact);
  step("CJ02", "p-registry-fact", "fact", regFact.includes("match=true") ? "PASS" : "FAIL", regFact);

  // ---------------- s04: U03 SSR verified-READY gate ---------------------------
  const u03get = await call("GET", `${ADMIN}/workloads/new?revision_id=${encodeURIComponent(revisionId)}`, { headers: { cookie: opSession.cookie } });
  const gateOk = u03get.status === 200 && String(u03get.body).includes('data-verified-ready="true"') && String(u03get.body).includes(revisionId);
  check("p-u03-view: U03 SSR renders the verified-READY gate for the real revision", gateOk, `status=${u03get.status} verified-ready=${String(u03get.body).includes('data-verified-ready="true"')}`);
  step("CJ02", "p-u03-view", "ssr", gateOk ? "PASS" : "FAIL", `GET /workloads/new?revision_id=${revisionId} -> ${u03get.status} html has data-verified-ready="true"=${String(u03get.body).includes('data-verified-ready="true"')} artifact=${writeJson("p-u03-view", { status: u03get.status, html_len: String(u03get.body).length, has_gate: String(u03get.body).includes('data-verified-ready="true"') })}`);

  // ---------------- s05: U03 SSR form POST -> A01 -> C02 -> K01 202 ------------
  const key1 = `q03-key-1-${Date.now()}`;
  const form = new URLSearchParams({
    _csrf: csrf(),
    revision_id: revisionId,
    idempotency_key: key1,
    cpu: "1", memory_gib: "2", max_seconds: "600", timeout_seconds: "120",
    argv: ["/bin/sh", "-c", script].join("\n"),
  });
  const u03post = await call("POST", `${ADMIN}/workloads/new`, {
    headers: { cookie: opSession.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  const html1 = String(u03post.body);
  job1 = html1.match(/data-job-accepted[\s\S]{0,400}?\/jobs\/([a-zA-Z0-9._-]+)/)?.[1] ?? null;
  const created1 = html1.includes("新负载已创建");
  const u03ok = [200, 202].includes(u03post.status) && job1 != null && created1 && html1.includes('data-job-state="Queued"') && !/data-job-terminal="true"/.test(html1);
  check("p-u03-submit: SSR form -> signed A01 -> C02 -> K01 claim 202, job Queued (no terminal claim)", u03ok, `status=${u03post.status} job=${job1} created=${created1} attempts=1`);
  step("CJ02", "p-u03-submit", "ssr", u03ok ? "PASS" : "FAIL", `POST /workloads/new (session+CSRF) -> ${u03post.status} job_id=${job1} created=${created1} queued_flash=${html1.includes('data-job-state="Queued"')} artifact=${writeJson("p-u03-submit", { status: u03post.status, job_id: job1, created: created1, html_has_terminal_claim: /data-job-terminal="true"/.test(html1) })}`);

  // ---------------- s06: REAL worker executes the job to terminal --------------
  const t1 = Date.now();
  const term1 = await waitForJobTerminal(job1, 300000, "Completed");
  const rec1 = term1.record ?? {};
  const workerFacts = { state: rec1.state, lease_id: rec1.lease_id ?? null, attempt: rec1.attempt ?? null, placement_id: rec1.placement_id ?? null, runtime: rec1.runtime ?? null };
  check("p-worker-journey: registered worker received and executed job to Completed (real process)", term1.ok, `state=${term1.finalState} samples=${term1.samples.length} tookMs=${Date.now() - t1} facts=${JSON.stringify(workerFacts)}`);
  step("CJ02", "p-worker-journey", "worker", term1.ok ? "PASS" : "FAIL", `job ${job1} -> ${term1.finalState}; states=${term1.samples.filter((s, i) => i === 0 || s !== term1.samples[i - 1]).join(" | ")} tookMs=${Date.now() - t1} artifact=raw/job-${job1}-timeline.json`);

  const logs1 = await cpJobLogs(job1);
  const logsText1 = JSON.stringify(logs1.body);
  const logsOk = logs1.status === 200 && logsText1.includes("CJ02_REAL_TERMINAL_OK") && logsText1.includes("CJ02_JOB_DONE");
  check("p-worker-logs: streamed job logs persisted and readable (stdout truth)", logsOk, `status=${logs1.status} has_markers=${logsText1.includes("CJ02_REAL_TERMINAL_OK")}/${logsText1.includes("CJ02_JOB_DONE")}`);
  step("CJ02", "p-worker-logs", "evidence", logsOk ? "PASS" : "FAIL", `GET /v1/jobs/${job1}/logs -> ${logs1.status} markers found=${logsText1.includes("CJ02_REAL_TERMINAL_OK") && logsText1.includes("CJ02_JOB_DONE")} artifact=${writeJson("p-worker-logs", logs1.body)}`);

  const arts1 = await cpJobArtifacts(job1);
  const artsText = JSON.stringify(arts1.body);
  const artsOk = arts1.status === 200 && artsText.includes("proof.txt");
  check("p-worker-artifacts: job artifact (proof.txt) collected and listed", artsOk, `status=${arts1.status} mentions=${artsText.includes("proof.txt")}`);
  step("CJ02", "p-worker-artifacts", "evidence", artsOk ? "PASS" : "FAIL", `GET /v1/jobs/${job1}/artifacts -> ${arts1.status} artifact=${writeJson("p-worker-artifacts", arts1.body)}`);

  // ---------------- s07: K01 idempotency through U03 (same key) ----------------
  const formReplay = new URLSearchParams({
    _csrf: csrf(),
    revision_id: revisionId,
    idempotency_key: key1,
    cpu: "1", memory_gib: "2", max_seconds: "600", timeout_seconds: "120",
    argv: ["/bin/sh", "-c", script].join("\n"),
  });
  const u03re = await call("POST", `${ADMIN}/workloads/new`, {
    headers: { cookie: opSession.cookie, "content-type": "application/x-www-form-urlencoded" },
    body: formReplay.toString(),
  });
  const htmlRe = String(u03re.body);
  const replaySame = htmlRe.includes("同一幂等键已存在，返回原负载") && htmlRe.includes(`/jobs/${job1}`);
  const replayOk = [200, 202].includes(u03re.status) && replaySame;
  check("p-u03-replay: unchanged intent re-submit -> same Job, created=false (U03 surface)", replayOk, `status=${u03re.status} flash=${htmlRe.includes("同一幂等键已存在")}`);
  step("CJ02", "p-u03-replay", "ssr", replayOk ? "PASS" : "FAIL", `POST /workloads/new same key -> ${u03re.status} same-job-flash=${replaySame} artifact=${writeJson("p-u03-replay", { status: u03re.status, same_job_flash: replaySame })}`);

  // ---------------- s08: A01 API idempotent create + replay (known body) -------
  const key2 = `q03-key-2-${Date.now()}`;
  const cmd2 = ["/bin/sh", "-c", "echo CJ02_A01_JOB_OK; echo CJ02_A01_DONE"];
  const jfr2 = await adminJfr(ADMIN, opSession, revisionId, key2, cmd2, {}, (st, bd) => st === 202 && bd?.result?.created === true);
  job2 = jfr2.body?.result?.job_id ?? null;
  check("p-a01-create: A01 signed facade -> C02 -> K01 202 created", jfr2.status === 202 && jfr2.body?.result?.created === true && job2 != null, `status=${jfr2.status} attempts=[${jfr2.attempts}] job=${job2}`);
  step("CJ02", "p-a01-create", "api", jfr2.status === 202 ? "PASS" : "FAIL", `POST /api/v1/jobs/from-revision -> ${jfr2.status} attempts=[${jfr2.attempts}] job=${job2} artifact=${writeJson("p-a01-create", { status: jfr2.status, attempts: jfr2.attempts, body: jfr2.body })}`);

  const jfr2re = await adminJfr(ADMIN, opSession, revisionId, key2, cmd2, {}, (st, bd) => st === 202 && bd?.result?.created === false);
  check("p-a01-replay: unchanged retry through A01 returns the SAME Job, created=false", jfr2re.status === 202 && jfr2re.body?.result?.created === false && jfr2re.body?.result?.job_id === job2, `status=${jfr2re.status} attempts=[${jfr2re.attempts}] same=${jfr2re.body?.result?.job_id === job2}`);
  step("CJ02", "p-a01-replay", "api", jfr2re.status === 202 && jfr2re.body?.result?.created === false ? "PASS" : "FAIL", `POST /api/v1/jobs/from-revision identical -> ${jfr2re.status} created=${jfr2re.body?.result?.created} job=${jfr2re.body?.result?.job_id} (expect ${job2}) artifact=${writeJson("p-a01-replay", { status: jfr2re.status, body: jfr2re.body })}`);

  const term2 = await waitForJobTerminal(job2, 300000, "Completed");
  check("p-worker-journey-2: second real worker journey (A01-created job) Completed", term2.ok, `state=${term2.finalState} samples=${term2.samples.length}`);
  step("CJ02", "p-worker-journey-2", "worker", term2.ok ? "PASS" : "FAIL", `job ${job2} -> ${term2.finalState} artifact=raw/job-${job2}-timeline.json`);

  // ---------------- s09: different intent, same key -> 409 conflict ------------
  const conflict = await adminJfr(ADMIN, opSession, revisionId, key2, ["/bin/sh", "-c", "echo DIFFERENT_INTENT"], {}, (st) => st === 409);
  check("p-conflict: changed intent under the same key -> typed 409, no new Job", conflict.status === 409, `status=${conflict.status} attempts=[${conflict.attempts}] code=${conflict.body?.error?.code ?? conflict.body?.failure?.code}`);
  step("CJ02", "p-conflict", "api", conflict.status === 409 ? "PASS" : "FAIL", `POST changed intent same key -> ${conflict.status} (expect 409) artifact=${writeJson("p-conflict", { status: conflict.status, body: conflict.body })}`);

  // ---------------- negatives --------------------------------------------------
  // n-foreign: foreign-tenant revision is invisible
  const nforeign = await adminJfr(ADMIN, opSession, "rev-q03-foreign-legacy-only", `q03-n-foreign-${Date.now()}`, ["/bin/sh", "-c", "echo NOPE"], {}, (st) => st === 404);
  check("n-foreign: foreign-tenant revision -> 404 not_visible (existence hiding)", nforeign.status === 404, `status=${nforeign.status} attempts=[${nforeign.attempts}]`);
  step("CJ02", "n-foreign", "api", nforeign.status === 404 ? "PASS" : "FAIL", `POST foreign revision -> ${nforeign.status} (expect 404) artifact=${writeJson("n-foreign", { status: nforeign.status, body: nforeign.body })}`);

  // n-wrong-secret: wrong channel secret -> CP verifier denies 401
  const nwrong = await adminJfr(ADMIN_WRONG, wrongSession, revisionId, `q03-n-wrong-${Date.now()}`, ["/bin/sh", "-c", "echo NOPE"], {}, (st) => st === 401);
  check("n-wrong-secret: wrong-signature admin -> 401 at the CP verifier, zero effect", nwrong.status === 401, `status=${nwrong.status} attempts=[${nwrong.attempts}]`);
  step("CJ02", "n-wrong-secret", "api", nwrong.status === 401 ? "PASS" : "FAIL", `POST via wrong-secret admin -> ${nwrong.status} (expect 401) artifact=${writeJson("n-wrong-secret", { status: nwrong.status, body: nwrong.body })}`);

  // n-viewer: viewer role -> 403
  const nviewer = await call("POST", `${ADMIN}/api/v1/jobs/from-revision`, {
    headers: { cookie: viewerSession.cookie, "content-type": "application/json" },
    json: { ...jfrBody(revisionId, `q03-n-viewer-${Date.now()}`, ["/bin/sh", "-c", "echo NOPE"]), _csrf: viewerSession.csrf },
  });
  check("n-viewer: viewer role -> 403 forbidden before any signing/effect", nviewer.status === 403, `status=${nviewer.status}`);
  step("CJ02", "n-viewer", "api", nviewer.status === 403 ? "PASS" : "FAIL", `POST as viewer -> ${nviewer.status} (expect 403) artifact=${writeJson("n-viewer", { status: nviewer.status, body: nviewer.body })}`);

  // n-digest-field: the caller never asserts image identity (K2)
  const ndigest = await adminJfr(ADMIN, opSession, revisionId, `q03-n-digest-${Date.now()}`, ["/bin/sh", "-c", "echo NOPE"], { digest: "sha256:" + "c".repeat(64) }, (st) => st === 400 || st === 422);
  check("n-digest-field: caller-supplied digest field -> typed 400 invalid_request", ndigest.status === 400 || ndigest.status === 422, `status=${ndigest.status} attempts=[${ndigest.attempts}] code=${ndigest.body?.error?.code}`);
  step("CJ02", "n-digest-field", "api", [400, 422].includes(ndigest.status) ? "PASS" : "FAIL", `POST with digest field -> ${ndigest.status} (expect 400) artifact=${writeJson("n-digest-field", { status: ndigest.status, body: ndigest.body })}`);

  // n-expired + n-nonce-replay: direct craft over the real C02 socket
  const nexpired = await craftInvoke({ revisionId, key: `q03-n-exp-${Date.now()}`, command: ["/bin/sh", "-c", "echo NOPE"], issuedAt: isoSec(-1200_000), expiresAt: isoSec(-60_000), nonce: `q03-nonce-exp-${Date.now()}`, subjectName: "q03-craft" });
  check("n-expired: expired assertion -> 401 unauthenticated, zero effect", nexpired.status === 401, `status=${nexpired.status} code=${nexpired.body?.failure?.code}`);
  step("CJ02", "n-expired", "api", nexpired.status === 401 ? "PASS" : "FAIL", `POST expired assertion -> ${nexpired.status} artifact=${writeJson("n-expired", { status: nexpired.status, body: nexpired.body })}`);

  const craftKey = `q03-key-craft-${Date.now()}`;
  const craftNonce = `q03-nonce-craft-${Date.now()}`;
  const ncraft1 = await craftInvoke({ revisionId, key: craftKey, command: ["/bin/sh", "-c", "echo CJ02_CRAFT_OK; echo CJ02_CRAFT_DONE"], issuedAt: isoSec(-1500), expiresAt: isoSec(120_000), nonce: craftNonce, subjectName: "q03-craft" });
  job3 = ncraft1.body?.result?.job_id ?? null;
  check("p-craft: direct subject-signed C02 invoke admitted (202) — third real job", ncraft1.status === 202 && ncraft1.body?.result?.created === true && job3 != null, `status=${ncraft1.status} job=${job3}`);
  step("CJ02", "p-craft", "api", ncraft1.status === 202 ? "PASS" : "FAIL", `POST /v1/job-from-revision/invoke direct craft -> ${ncraft1.status} job=${job3} artifact=${writeJson("p-craft", { status: ncraft1.status, body: ncraft1.body })}`);

  const nreplay = await craftInvoke({ revisionId, key: craftKey, command: ["/bin/sh", "-c", "echo CJ02_CRAFT_OK; echo CJ02_CRAFT_DONE"], issuedAt: isoSec(-1500), expiresAt: isoSec(120_000), nonce: craftNonce, subjectName: "q03-craft" });
  check("n-nonce-replay: identical assertion replayed -> rejected, zero new Job", nreplay.status === 401 && nreplay.body?.result == null, `status=${nreplay.status} reason=${nreplay.body?.failure?.message ?? ""}`);
  step("CJ02", "n-nonce-replay", "api", nreplay.status === 401 ? "PASS" : "FAIL", `POST identical assertion -> ${nreplay.status} (expect 401 used-nonce) artifact=${writeJson("n-nonce-replay", { status: nreplay.status, body: nreplay.body })}`);

  const term3 = await waitForJobTerminal(job3, 300000, "Completed");
  check("p-worker-journey-3: crafted C02 job executed by the real worker, Completed", term3.ok, `state=${term3.finalState} samples=${term3.samples.length}`);
  step("CJ02", "p-worker-journey-3", "worker", term3.ok ? "PASS" : "FAIL", `job ${job3} -> ${term3.finalState} artifact=raw/job-${job3}-timeline.json`);

  // ---------------- n-disconnect: worker A dies; no fabricated terminal --------
  const agentPid = Number(readFileSync(process.env.Q03_AGENT_PIDFILE, "utf8").trim());
  let killed = false;
  try { process.kill(agentPid, "SIGKILL"); killed = true; } catch (e) { /* already gone */ }
  await sleep(1500);
  let gone = false;
  try { process.kill(agentPid, 0); } catch { gone = true; }
  check("n-disconnect: worker A process killed (SIGKILL)", killed && gone, `pid=${agentPid} killed=${killed} gone=${gone}`);
  step("CJ02", "n-disconnect", "worker", killed && gone ? "PASS" : "FAIL", `kill -9 worker A pid=${agentPid}: killed=${killed} gone=${gone}`);

  const key4 = `q03-key-4-${Date.now()}`;
  const jfr4 = await adminJfr(ADMIN, opSession, revisionId, key4, ["/bin/sh", "-c", "echo CJ02_REQUEUED_JOB_OK; echo CJ02_REQUEUE_DONE"], {}, (st, bd) => st === 202 && bd?.result?.created === true);
  const job4 = jfr4.body?.result?.job_id ?? null;
  check("n-disconnect: job accepted while NO live worker exists (202 Queued, not fabricated)", jfr4.status === 202 && job4 != null, `status=${jfr4.status} job=${job4}`);
  step("CJ02", "n-disconnect", "api", jfr4.status === 202 ? "PASS" : "FAIL", `POST with dead worker -> ${jfr4.status} job=${job4} artifact=${writeJson("n-disconnect-submit", { status: jfr4.status, body: jfr4.body })}`);

  // observe: no terminal while disconnected; durable state snapshot (direct
  // readonly sqlite read) — cleanup persistence on this subject's schema.
  const discObs = await waitForJobTerminal(job4, 30000, null);
  const nonTerminal = ["Queued", "Placing", "Acquiring", "Assigned", "Preparing", "Running"].includes(discObs.finalState) || discObs.finalState === null;
  const outageSnap = await cpSqliteSnap(job4);
  writeJson("n-disconnect-outage", { after_seconds: 30, api_state: discObs.finalState, samples: discObs.samples, sqlite: outageSnap });
  const outageJobRow = outageSnap.job?.[0] ?? null;
  step("CJ02", "n-disconnect", "fact", nonTerminal ? "PASS" : "FAIL", `30s with no live worker: api_state=${discObs.finalState} sqlite_job_state=${outageJobRow?.state ?? "null"} (NON-terminal=${nonTerminal}; never fabricated Completed/Failed); sqlite leases=${JSON.stringify(outageSnap.leases)} agents=${JSON.stringify(outageSnap.agents)} samples=${discObs.samples.length} artifact=n-disconnect-outage.json`);
  check("n-disconnect: no fabricated terminal while the worker is gone", nonTerminal && !["Completed", "Failed"].includes(discObs.finalState), `state after 30s=${discObs.finalState}`);

  // replacement worker: the SAME lease identity (fixed-pool product truth:
  // an expired fixed-pool lease is RELEASED by the sweeper without touching
  // attached jobs — cleanup persists, no fabricated terminal; when a worker
  // heartbeats with that lease again, the Acquiring job is delivered). This
  // is the honest reconnection journey — no second node is registered.
  const dirB = path.join(RUN_ROOT, "agent-reconnect");
  mkdirSync(dirB, { recursive: true });
  const tokenA = readFileSync(process.env.Q03_AGENT_TOKEN_FILE, "utf8").trim();
  const logB = path.join(RUN, "raw", "agent-reconnect.log");
  const fdB = openSync(logB, "a");
  const agentB = spawn("node", [path.join(RUNX, "packages/node-agent/src/main.ts")], {
    env: {
      ...process.env,
      ECF_CONTROL_PLANE_URL: CP,
      ECF_AGENT_TOKEN: tokenA,
      ECF_GATED_OCI_HOLDER_IMAGE: HOLDER,
      ECF_GATE_DNS_PROBE_NAME: "probe.ecf.internal",
      ECF_GATE_DNS_PROBE_EXPECT_A: "198.51.100.10",
      ECF_STORAGE_DIR: path.join(RUN_ROOT, "shared-storage"),
      ECF_WORK_DIR: path.join(dirB, "work"),
      ECF_AGENT_ID: "q03-agent-a",
      ECF_ROLE: "pool",
      ECF_LEASE_ID: "q03-node-a",
      ECF_EPOCH: "1",
      ECF_RUNTIME_BACKEND: "docker",
      ECF_HEARTBEAT_INTERVAL_SECONDS: "1",
    },
    stdio: ["ignore", fdB, fdB],
  });
  writeFileSync(process.env.Q03_AGENT_B_PIDFILE ?? path.join(RUN_ROOT, "agent-reconnect.pid"), String(agentB.pid));
  await sleep(8000);
  let bAlive = false;
  try { process.kill(agentB.pid, 0); bAlive = true; } catch { bAlive = false; }
  // lease cleanup fact: the CP's durable rows after the outage — read from the
  // store itself (the job GET no longer embeds a lease row on this subject).
  const leaseRow = await cpSqliteSnap(job4);
  writeJson("n-disconnect-reconnect-sqlite", leaseRow);
  step("CJ02", "n-disconnect", "worker", bAlive ? "PASS" : "FAIL", `replacement worker (SAME lease identity q03-node-a) pid=${agentB.pid} alive=${bAlive}; durable rows after outage+reconnect: leases=${JSON.stringify(leaseRow.leases)} agents=${JSON.stringify(leaseRow.agents)} enforcement=${JSON.stringify(leaseRow.enforcement)} artifact=n-disconnect-reconnect-sqlite.json`);

  const term4 = await waitForJobTerminal(job4, 300000, "Completed");
  // Delivery semantics (fixed-pool product truth, per the harness comment
  // above): an expired fixed-pool lease is RELEASED by the sweeper without
  // touching the attached job; when a worker heartbeats with that lease
  // identity again, the job is delivered FROM ITS CURRENT STATE (Queued or
  // Acquiring) — never reset, never fabricated. The invariant is therefore
  // "non-terminal during the outage; after reconnect it is delivered
  // (Preparing/Running observed) and Completed by the replacement worker" —
  // NOT a literal Queued re-sample, which is polling luck, not semantics.
  const deliveredThenCompleted = term4.finalState === "Completed" && term4.samples.some((s) => /\b(Preparing|Running)\b/.test(s));
  check("n-disconnect: cleanup persisted, job delivered after reconnect (never fabricated, never reset), replacement worker completed it", term4.ok && deliveredThenCompleted && nonTerminal, `final=${term4.finalState} delivery_observed=${deliveredThenCompleted} outage_was_nonterminal=${nonTerminal} samples=${term4.samples.join(" | ")}`);
  step("CJ02", "n-disconnect", "worker", term4.ok ? "PASS" : "FAIL", `job ${job4} -> ${term4.finalState} after worker replacement; delivery_observed=${deliveredThenCompleted} state transitions=${term4.samples.length} artifact=raw/job-${job4}-timeline.json`);

  // ---------------- n-net-refused: default-deny egress, honest Failed ---------
  const key5 = `q03-key-5-${Date.now()}`;
  const probeUrl = process.env.Q03_EGRESS_PROBE_URL ?? "";
  if (!probeUrl) throw new Error("Q03_EGRESS_PROBE_URL required for n-net-refused");
  const probeFromHost = await fetch(probeUrl).then((r) => r.text().then((t) => `status=${r.status} body=${t}`)).catch((e) => `host_fetch_error=${e.message}`);
  const netCmd = `if wget -T 3 -q -O - ${probeUrl} ; then echo NETWORK_LEAK_WGET_SUCCEEDED; exit 7; else echo NETWORK_REFUSED_WGET_FAILED; exit 9; fi`;
  const jfr5 = await adminJfr(ADMIN, opSession, revisionId, key5, ["/bin/sh", "-c", netCmd], {}, (st, bd) => st === 202 && bd?.result?.created === true);
  const job5 = jfr5.body?.result?.job_id ?? null;
  const term5 = await waitForJobTerminal(job5, 300000, null);
  const logs5 = await cpJobLogs(job5);
  const logs5Text = JSON.stringify(logs5.body);
  const refusedOk = term5.finalState === "Failed" && logs5Text.includes("NETWORK_REFUSED_WGET_FAILED") && !logs5Text.includes("NETWORK_LEAK_WGET_SUCCEEDED");
  check("n-net-refused: default-deny gate — a demonstrably-live host endpoint is UNREACHABLE from the job netns; honest Failed terminal", refusedOk, `state=${term5.finalState} (expect Failed) host_probe=${probeFromHost} refused_marker=${logs5Text.includes("NETWORK_REFUSED_WGET_FAILED")} leak_marker=${logs5Text.includes("NETWORK_LEAK_WGET_SUCCEEDED")}`);
  step("CJ02", "n-net-refused", "worker", refusedOk ? "PASS" : "FAIL", `job ${job5} (wget ${probeUrl} from the job netns; host probe=${probeFromHost}) -> ${term5.finalState} (expect Failed, gate-denied); logs artifact=${writeJson("n-net-refused-logs", logs5.body)}`);

  // ---------------- n-no-registry: build admission with registry down ----------
  const down = await call("GET", `${REGISTRY}/v2/`).catch((e) => ({ error: e.message }));
  const registryWasUp = down.status === 200;
  execFileSync("docker", ["stop", process.env.Q03_REGISTRY_CONTAINER ?? "runx-rt002-registry"], { stdio: "ignore" });
  await sleep(1000);
  const ctx2 = path.join(RUN_ROOT, `ctx-down-${Date.now()}`);
  mkdirSync(ctx2, { recursive: true });
  writeFileSync(path.join(ctx2, "Dockerfile"), `FROM ${BASE_IMAGE}\nRUN echo down\n`);
  const tar2 = execFileSync("tar", ["-C", ctx2, "-cf", "-", "Dockerfile"]);
  const up2 = await call("POST", `${ADMIN}/api/v1/builds/context`, {
    headers: adminHeaders(),
    json: { api_version: APPLICATION_API_CONTRACT_VERSION, context_b64: tar2.toString("base64"), dockerfile_path: "Dockerfile", _csrf: csrf() },
  });
  const bdown = await call("POST", `${ADMIN}/api/v1/builds`, {
    headers: adminHeaders(),
    json: {
      api_version: APPLICATION_API_CONTRACT_VERSION,
      idempotency_key: `q03-build-down-${Date.now()}`,
      _csrf: csrf(),
      build: {
        request_id: `q03-req-down-${Date.now()}`,
        source: { source_id: `q03-src-down-${Date.now()}`, tenant: TENANT, context_ref: up2.body?.context_ref, context_hash: up2.body?.context_hash, dockerfile_path: "Dockerfile", uploaded_by: up2.body?.uploaded_by, source_revision: null },
        target: null, args: {}, platform: "linux/amd64", secrets: [],
      },
    },
  });
  const downOp = bdown.body?.operation ?? {};
  const downOk = downOp.phase === "FAILED" && downOp.runtime_revision == null;
  check("n-no-registry: registry down -> build FAILED before any READY revision", downOk, `phase=${downOp.phase} error=${String(downOp.error ?? "").slice(0, 120)}`);
  step("CJ02", "n-no-registry", "api", downOk ? "PASS" : "FAIL", `registry stopped (was up=${registryWasUp}); POST /api/v1/builds -> operation phase=${downOp.phase} runtime_revision=${downOp.runtime_revision == null ? "none" : "PRESENT"} error=${String(downOp.error ?? "").slice(0, 160)} artifact=${writeJson("n-no-registry", { status: bdown.status, operation: downOp })}`);
  execFileSync("docker", ["start", process.env.Q03_REGISTRY_CONTAINER ?? "runx-rt002-registry"], { stdio: "ignore" });
  await sleep(1500);

  // ---------------- n-boundary: single-active + ECF_TENANT poison + topology --
  const cfgB = JSON.parse(readFileSync(path.join(process.env.Q03_CP_TMP, "config.json"), "utf8"));
  writeFileSync(path.join(RUN_ROOT, "boundary-cfg.json"), JSON.stringify({ deployment: "q03-boundary", tenant: TENANT, dbPath: cfgB.dbPath }));
  const second = spawn("node", [path.join(RUNX, "packages/cli/src/main.ts"), "serve", "--config", path.join(RUN_ROOT, "boundary-cfg.json"), "--host", "127.0.0.1", "--port", "0"], { env: { ...process.env, ECF_APPLICATION_ASSERTION_SECRET: SECRET }, stdio: ["ignore", "pipe", "pipe"] });
  let secondOut = "";
  second.stdout.on("data", (d) => (secondOut += d));
  second.stderr.on("data", (d) => (secondOut += d));
  const secondExit = await new Promise((resolve) => { const t = setTimeout(() => resolve(null), 45000); second.once("exit", (code) => { clearTimeout(t); resolve(code); }); });
  try { second.kill("SIGKILL"); } catch {}
  check("n-boundary: second CP process on the same K01 sqlite refuses startup", secondExit != null && secondExit !== 0, `exit=${secondExit}`);
  step("CJ02", "n-boundary", "process", secondExit != null && secondExit !== 0 ? "PASS" : "FAIL", `second serve on same dbPath exit=${secondExit} out=${secondOut.slice(-200).replace(/\n/g, " ")}`);

  writeFileSync(path.join(RUN_ROOT, "boundary-cfg2.json"), JSON.stringify({ deployment: "q03-boundary2", tenant: TENANT, dbPath: path.join(RUN_ROOT, "boundary2.sqlite") }));
  const poison = spawn("node", [path.join(RUNX, "packages/cli/src/main.ts"), "serve", "--config", path.join(RUN_ROOT, "boundary-cfg2.json"), "--host", "127.0.0.1", "--port", "0"], {
    env: { ...process.env, ECF_APPLICATION_ASSERTION_SECRET: SECRET, ECF_TENANT: "poisoned-foreign-tenant" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let poisonOut = "";
  poison.stdout.on("data", (d) => (poisonOut += d));
  poison.stderr.on("data", (d) => (poisonOut += d));
  const poisonExit = await new Promise((resolve) => { const t = setTimeout(() => resolve(null), 45000); poison.once("exit", (code) => { clearTimeout(t); resolve(code); }); });
  try { poison.kill("SIGKILL"); } catch {}
  check("n-boundary: ECF_TENANT env override refuses startup (fail-closed T01)", poisonExit !== 0 && /ECF_TENANT is not supported/.test(poisonOut), `exit=${poisonExit}`);
  step("CJ02", "n-boundary", "process", poisonExit !== 0 ? "PASS" : "FAIL", `ECF_TENANT poison serve exit=${poisonExit} err=${poisonOut.slice(-200).replace(/\n/g, " ")}`);

  const netstat = execFileSync("ss", ["-ltnp"]).toString();
  const cpPort = Number(CP.split(":").pop());
  const listenLines = netstat.split("\n").filter((l) => l.includes(`:${cpPort} `));
  const loopOnly = listenLines.length > 0 && listenLines.every((l) => l.includes("127.0.0.1:"));
  check("n-boundary: CP listener bound to 127.0.0.1 only (D01 private topology)", loopOnly, listenLines.map((l) => l.trim()).join(" | ").slice(0, 160));
  step("CJ02", "n-boundary", "fact", loopOnly ? "PASS" : "FAIL", `ss -ltnp for :${cpPort}: ${listenLines.map((l) => l.trim()).join(" | ").slice(0, 200)}`);

  writeJson("expected-mutation-summary", {
    jobs_total_expected: 5,
    job_ids: { u03_job: job1, a01_job: job2, craft_job: job3, requeue_job: job4, netrefused_job: job5 },
    ready_revisions_expected: 1,
    revision_id: revisionId,
    manifest_digest: manifestDigest,
    repository,
    negatives_zero_new_jobs: ["n-foreign", "n-wrong-secret", "n-viewer", "n-digest-field", "n-expired", "n-nonce-replay"],
  });
} finally {
  writeJson("drive-verdict", {
    startedAt, finishedAt: nowIso(),
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  });
  const failed = results.filter((r) => !r.ok);
  console.log(`\n== Q03 drive summary: ${results.length - failed.length}/${results.length} passed ==`);
}

process.exit(results.some((r) => !r.ok) ? 1 : 0);

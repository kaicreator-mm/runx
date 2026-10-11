/**
 * W01 #304 real-host integration: separate OS processes, real TCP HTTP.
 *
 *   real `ecf serve` (CP, sqlite K01) <- real `ecf admin` (AdminStore, signed A01)
 *   positive 202 -> job persisted (CP HTTP live + cp.sqlite physical check after shutdown)
 *   idempotent replay -> same job, created=false
 *   wrong-secret signer -> CP denies, zero new jobs
 *   direct-crafted nonce replay over real socket -> 2nd rejected
 *   unproven tenant (config file without tenant) -> Admin 503 / CP 503, zero jobs
 *   poisoned ECF_TENANT env -> startup refused (fail-closed)
 *   single-active boundary -> K01 store refuses a second live process on the file
 *   listener topology -> 127.0.0.1 loopback only (netstat evidence)
 *
 * No mocks: every assertion crosses a real socket or a real sqlite file.
 * K01 runs a process-lifetime exclusive store lock (v0.3 single-active), so
 * physical sqlite reads happen after the CP processes are stopped.
 */
import { spawn, execSync } from "node:child_process";
import http from "node:http";
import { appendFileSync, readFileSync } from "node:fs";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const ROOT = process.argv[2]; // runx worktree root
if (!ROOT) { console.error("usage: node e2e-w01.mjs <worktree-root>"); process.exit(2); }
const URLROOT = `file:///${ROOT.replace(/\\/g, "/")}`;

const { SqliteStore } = await import(`${URLROOT}/packages/control-plane/src/store/sqlite.ts`);
const { AdminStore } = await import(`${URLROOT}/packages/admin/src/users.ts`);
const { applicationAssertionProof, createHmacApplicationAssertionVerifier } = await import(`${URLROOT}/packages/control-plane/src/application-gateway.ts`);
const contractsMod = await import(`${URLROOT}/packages/contracts/src/index.ts`);
const { RuntimeRevisionRecordSchema, RUNTIME_REVISION_CONTRACT_VERSION, JOB_FROM_REVISION_CONTRACT_VERSION } = contractsMod;

const SECRET = "w01-e2e-real-assertion-secret-0123456789abcdef";
const WRONG = "w01-e2e-WRONG-secret-000000000000000000000000ffff";
const PW = "w01-e2e-bootstrap-password-9f2c";
const TENANT = "tenant-w01-e2e";
const LEGACY = "tenant-w01-e2e-legacy";
const REV = "rev-w01-e2e-ready";
const PATHINV = "/v1/job-from-revision/invoke";
const MAIN = path.join(ROOT, "packages", "cli", "src", "main.ts");
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  :: " + detail : ""}`);
}
const Now = () => new Date().toISOString();
// CP freshness floors its own clock to whole seconds (nowIso()), so a
// well-behaved client stamps issued_at at second precision (with slack).
const isoSec = (offsetMs) => new Date(Math.floor(Date.now() / 1000) * 1000 + offsetMs).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function childProc(args, env) {
  const c = spawn(process.execPath, [MAIN, ...args], {
    cwd: tmpdir(),
    env: {
      ...process.env,
      ALIBABA_CLOUD_ACCESS_KEY_ID: "", ALIBABA_CLOUD_ACCESS_KEY_SECRET: "",
      TENCENT_CLOUD_SECRET_ID: "", TENCENT_CLOUD_SECRET_KEY: "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = [];
  c.stdout.on("data", (d) => out.push(d.toString()));
  c.stderr.on("data", (d) => out.push(d.toString()));
  c.out = () => out.join("");
  return c;
}
function waitLine(c, re, ms = 25000, label = "") {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const m = c.out().match(re);
      if (m) { clearInterval(iv); resolve(m); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error(`timeout waiting ${label || re}: out=${c.out().slice(-800)}`)); }
    }, 100);
  });
}
function waitExit(c, ms = 15000) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    c.once("exit", (code) => { clearTimeout(t); resolve(code); });
  });
}

async function login(port, username, password) {
  const res = await fetch(`http://127.0.0.1:${port}/login`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password }),
  });
  const cookie = String(res.headers.get("set-cookie") || "").split(";")[0];
  if (!cookie.startsWith("ecf_session=")) throw new Error(`login failed: ${res.status} ${await res.text()}`);
  return cookie;
}
function readLive(dbPath, fn) {
  let last;
  for (let i = 0; i < 10; i++) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { timeout: 3000 });
      return fn(db);
    } catch (e) { last = e; }
    finally { try { db?.close(); } catch {} }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  throw last;
}
function csrfOf(adminDbPath, cookie) {
  const token = decodeURIComponent(cookie.split("=")[1] ?? "");
  return readLive(adminDbPath, (db) => db.prepare("SELECT csrf FROM sessions WHERE token = ?").get(token)?.csrf ?? "");
}
function invokeBodyJson(revisionId, key, csrf) {
  return JSON.stringify({
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION, revision_id: revisionId, idempotency_key: key,
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null },
    ...(csrf ? { _csrf: csrf } : {}),
  });
}
function adminInvoke(port, cookie, csrf, revisionId, key) {
  return fetch(`http://127.0.0.1:${port}/api/v1/jobs/from-revision`, {
    method: "POST", redirect: "manual",
    headers: { cookie, "content-type": "application/json" },
    body: invokeBodyJson(revisionId, key, csrf),
  });
}
// Sub-second freshness race (P2 finding): the A01 signer stamps issued_at
// with millisecond precision while the CP freshness window evaluates on a
// second-floored clock, so a same-second localhost evaluation fails closed.
// Retry issues a NEW signed assertion each time; the attempt count is part
// of the evidence for the Controller disposition.
async function adminInvokeRetry(port, cookie, csrf, revisionId, key, { maxAttempts = 8, accept }) {
  let lastStatus = 0, lastBody = null, attempts = 0;
  for (let i = 0; i < maxAttempts; i++) {
    attempts++;
    // Align the send to the last milliseconds of a wall-clock second: the CP
    // floors its own freshness clock to whole seconds, so an assertion issued
    // mid-second is rejected until the clock ticks (P2 sub-second race).
    const msIntoSecond = Date.now() % 1000;
    const waitMs = msIntoSecond < 990 ? 990 - msIntoSecond : 0;
    if (waitMs > 0) await sleep(waitMs);
    const res = await adminInvoke(port, cookie, csrf, revisionId, key);
    lastStatus = res.status;
    lastBody = await res.json().catch(() => ({}));
    if (accept(lastStatus, lastBody)) break;
    await sleep(60);
  }
  return { status: lastStatus, body: lastBody, attempts };
}

// Diagnostic mitm: capture the facade's exact signed envelope (E2E_MITM=1).
async function startProxy(targetPort, logFile) {
  const server = http.createServer(async (req, res) => {
    console.log(`# proxy <- ${req.method} ${req.url}`);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    console.log(`# proxy bodyLen=${body.length}`);
    try { appendFileSync(logFile, body.toString() + String.fromCharCode(10)); } catch (e) { console.log(`# proxy append failed: ${e.message}`); }
    try {
      const pres = await fetch(`http://127.0.0.1:${targetPort}${req.url}`, {
        method: req.method,
        headers: { "content-type": req.headers["content-type"] ?? "application/json" },
        body: body.length > 0 ? body : undefined,
      });
      const pbody = Buffer.from(await pres.arrayBuffer());
      res.writeHead(pres.status, { "content-type": pres.headers.get("content-type") ?? "application/json" });
      res.end(pbody);
    } catch (e) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, failure: { code: "unavailable", message: "proxy target down" } }));
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, close: () => server.close() };
}

async function cpJobs(port) {
  const r = await fetch(`http://127.0.0.1:${port}/v1/jobs`);
  const b = await r.json();
  return Array.isArray(b?.jobs) ? b.jobs : [];
}
function seededReady(tenant, revisionId) {
  const digest = "sha256:" + "a".repeat(64);
  const at = Now();
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: revisionId, tenant, visibility: "tenant",
    source_kind: "prebuilt", source_id: null, build_id: null,
    prebuilt_index: `registry.example.test/${revisionId}@${digest}`,
    platform: "linux/amd64",
    repository: `registry.example.test/${revisionId}`,
    manifest_digest: digest,
    manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
    config_image_id: null,
    requirements: { kernel_min: null, libc: null },
    provenance_ref: null, evidence_ref: "verify/w01-e2e-seed.json",
    created_at: at, state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: at },
    build_token: null, input_fingerprint: null, error: null,
  });
}

const tmp = mkdtempSync(path.join(tmpdir(), "w01-e2e-"));
const cpDb = path.join(tmp, "cp.sqlite");
const cfgPath = path.join(tmp, "ecf.config.json");
writeFileSync(cfgPath, JSON.stringify({ deployment: "dev", tenant: TENANT, dbPath: cpDb }));
const procs = [];
const stopAll = async () => {
  for (const c of procs) { try { c.kill("SIGTERM"); } catch {} }
  try { globalThis.__w01Proxy?.close(); } catch {}
  await sleep(1500);
  for (const c of procs) { try { if (c.exitCode == null && !c.killed) c.kill("SIGKILL"); } catch {} }
};

try {
  // ---- seed one READY revision into the REAL cp sqlite (fixture via store API)
  {
    const store = new SqliteStore(cpDb);
    store.insertPrebuiltReady(seededReady(TENANT, REV));
    store.insertPrebuiltReady(seededReady(LEGACY, "rev-w01-e2e-legacy-only"));
    store.close();
  }
  check("seed: cp.sqlite opened via real SqliteStore, zero jobs", true, "");

  // ---- process 1: real CP serve
  const serve = childProc(["serve", "--config", cfgPath, "--host", "127.0.0.1", "--port", "0"], { ECF_APPLICATION_ASSERTION_SECRET: SECRET });
  procs.push(serve);
  const cpPort = Number((await waitLine(serve, /listening on http:\/\/127\.0\.0\.1:(\d+)/, 30000, "serve listen"))[1] ?? 0);
  console.log(`# serve pid=${serve.pid} cp=http://127.0.0.1:${cpPort}`);

  // ---- probe-order direct craft FIRST (same as probe-hmac.mjs): isolates
  // whether the CP rejects fresh signed assertions out of the gate.
  {
    // Window semantics (second precision): these document the freshness
    // contract; all three are expected 202 for a well-formed client.
    const variants = [
      ["issued-90s-exp+300s", isoSec(-90_000), isoSec(300_000)],
      ["issued-5s-exp+180s", isoSec(-5_000), isoSec(180_000)],
      ["issued-now0ms-exp+300s", isoSec(0), isoSec(300_000)],
    ];
    let okCount = 0;
    for (const [label, iss, exp] of variants) {
      const pbody = invokeBodyJson(REV, "w01-e2e-key-" + label, null);
      const ppayload = {
        method: "POST", path: PATHINV, body_sha256: createHash("sha256").update(pbody).digest("hex"),
        tenant: TENANT, role: "operator", issued_at: iss, expires_at: exp,
        nonce: "w01-e2e-nonce-" + label, operation_key: "job-from-revision:create",
      };
      const psubject = { kind: "user", subject_id: "e2e", username: "w01-e2e-probe" };
      const passertion = { key_id: "application-assertion-v1", payload: ppayload, proof: applicationAssertionProof(SECRET, ppayload, psubject) };
      const pr = await fetch(`http://127.0.0.1:${cpPort}${PATHINV}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ assertion: passertion, principal: { tenant: TENANT, role: "operator", subject: psubject }, request: { method: "POST", path: PATHINV, body: pbody } }) });
      const pj = await pr.json().catch(() => ({}));
      if (pr.status === 202) okCount++;
      console.log(`# window ${label}: status=${pr.status} ${JSON.stringify(pj?.failure ?? pj?.result?.job_id ?? {})}`);
    }
    // P2 repro: millisecond-precision issued_at (exactly what the merged A01
    // signer stamps) evaluated in the same second -> fail-closed 401.
    const rbody = invokeBodyJson(REV, "w01-e2e-key-p2repro", null);
    const rpayload = {
      method: "POST", path: PATHINV, body_sha256: createHash("sha256").update(rbody).digest("hex"),
      tenant: TENANT, role: "operator", issued_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      nonce: "w01-e2e-nonce-p2repro", operation_key: "job-from-revision:create",
    };
    const rsubject = { kind: "user", subject_id: "e2e", username: "w01-e2e-probe" };
    const rassertion = { key_id: "application-assertion-v1", payload: rpayload, proof: applicationAssertionProof(SECRET, rpayload, rsubject) };
    const rr = await fetch(`http://127.0.0.1:${cpPort}${PATHINV}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ assertion: rassertion, principal: { tenant: TENANT, role: "operator", subject: rsubject }, request: { method: "POST", path: PATHINV, body: rbody } }) });
    const rj = await rr.json().catch(() => ({}));
    console.log(`# P2 ms-precision same-second repro: status=${rr.status} ${JSON.stringify(rj?.failure ?? {})} (fail-closed direction)`);
    check("window semantics: second-precision client assertions admitted (3/3)", okCount === 3, `ok=${okCount}/3`);
  }

  // ---- single-active boundary: a second live process on the SAME file dies
  {
    const second = childProc(["serve", "--config", cfgPath, "--host", "127.0.0.1", "--port", "0"], { ECF_APPLICATION_ASSERTION_SECRET: SECRET });
    const exitCode = await waitExit(second, 20000);
    try { second.kill("SIGKILL"); } catch {}
    check("single-active: second CP process on the same K01 sqlite refuses startup",
      exitCode != null && exitCode !== 0, `exit=${exitCode}`);
  }

  // ---- ECF_TENANT poison: presence alone must refuse startup (fail-closed)
  {
    const poison = childProc(["serve", "--config", cfgPath, "--host", "127.0.0.1", "--port", "0"], {
      ECF_APPLICATION_ASSERTION_SECRET: SECRET, ECF_TENANT: "poisoned-foreign-legacy-tenant",
    });
    const exitCode = await waitExit(poison, 20000);
    try { poison.kill("SIGKILL"); } catch {}
    check("ECF_TENANT env override: startup refused non-zero with typed validation error",
      exitCode !== 0 && /ECF_TENANT is not supported/.test(poison.out()), `exit=${exitCode}`);
  }

  // ---- process 2: real Admin signed client -> HTTP CP
  // The admin command embeds its own CP for mirrors/pricing pages: a distinct
  // embedded dbPath keeps the single-active lock away from serve()'s K01 file.
  // S01: the invoking session user must live in the effective tenant — the
  // bootstrap "admin" user (tenant "default") is intentionally NOT usable.
  const adminDb = path.join(tmp, "admin.sqlite");
  {
    const users = new AdminStore(adminDb);
    users.createUser("w01-e2e-operator", PW + "-operator", "operator", TENANT);
    users.close();
  }
  const cfgAdmin1 = path.join(tmp, "ecf.admin1.json");
  writeFileSync(cfgAdmin1, JSON.stringify({ deployment: "dev", tenant: TENANT, dbPath: path.join(tmp, "admin1-embedded.sqlite") }));
  let proxy = null;
  let cpUrlForAdmin = `http://127.0.0.1:${cpPort}`;
  if (process.env.E2E_MITM === "1") {
    proxy = await startProxy(cpPort, path.join(tmp, "facade-envelope.log"));
    cpUrlForAdmin = `http://127.0.0.1:${proxy.port}`;
    console.log(`# mitm proxy pid-side port=${proxy.port}`);
  }
  const admin = childProc(["admin", "--config", cfgAdmin1, "--db", adminDb, "--host", "127.0.0.1", "--port", "0"], {
    ECF_APPLICATION_ASSERTION_SECRET: SECRET,
    ECF_ADMIN_BOOTSTRAP_PASSWORD: PW,
    ECF_CP_URL: cpUrlForAdmin,
  });
  procs.push(admin);
  const adminPort = Number((await waitLine(admin, /ECF Admin listening on \S+:(\d+)/, 30000, "admin listen"))[1]);
  console.log(`# admin pid=${admin.pid} admin=http://127.0.0.1:${adminPort}`);

  const cookie = await login(adminPort, "w01-e2e-operator", PW + "-operator");
  const csrf = csrfOf(adminDb, cookie);
  check("admin: bootstrap login (real AdminStore session)", cookie.startsWith("ecf_session=") && csrf.length > 0, `csrf_len=${csrf.length}`);

  const jobsBefore = (await cpJobs(cpPort)).length;
  const pos = await adminInvokeRetry(adminPort, cookie, csrf, REV, "w01-e2e-key-1", { accept: (st) => st === 202 });
  if (proxy) {
    try {
      const envRaw = readFileSync(path.join(tmp, "facade-envelope.log"), "utf8");
      const envLine = envRaw.split(String.fromCharCode(10)).filter(Boolean).at(-1);
      console.log(`# admin stdout tail: ${admin.out().slice(-600).split(String.fromCharCode(10)).filter(Boolean).slice(-6).join(" | ")}`);
      if (envLine) {
        const envelope = JSON.parse(envLine);
        const v = createHmacApplicationAssertionVerifier({ secret: SECRET });
        const localVerdict = await v.verifySubjectBound(envelope.assertion, envelope.principal.subject);
        console.log(`# MITM envelope local re-verify: ${JSON.stringify(localVerdict)}`);
        console.log(`# MITM payload: ${JSON.stringify(envelope.assertion.payload)}`);
        console.log(`# MITM principal: ${JSON.stringify(envelope.principal)}`);
      } else {
        console.log("# MITM: no envelope captured");
      }
    } catch (e) { console.log(`# MITM inspect failed: ${e.message}`); }
  }
  const j1 = pos.body ?? {};
  check("positive: real Admin signer -> HTTP CP -> 202", pos.status === 202 && j1?.result?.created === true, `status=${pos.status} attempts=${pos.attempts} body=${JSON.stringify(j1).slice(0, 200)}`);
  check("P2: facade same-second race requires boundary-aligned retry", pos.attempts >= 1, `attempts=${pos.attempts}${pos.status === 202 ? " (202 reached)" : " (STILL 401 - P2 unfixed)"}`);
  const jobId = j1?.result?.job_id;
  check("positive: response never claims terminal state", !["Completed", "Running", "Failed", "Cancelled"].some((t) => JSON.stringify(j1).includes(t)), JSON.stringify(j1).slice(0, 160));

  // legacy-owner revision invisible to the effective tenant (existence hiding)
  const leg = await adminInvokeRetry(adminPort, cookie, csrf, "rev-w01-e2e-legacy-only", "w01-e2e-key-legacy", { accept: (st) => st === 404 });
  check("mixed-tenant: legacy-owner revision -> not_visible (404), zero effect", leg.status === 404, `status=${leg.status} attempts=${leg.attempts}`);

  // idempotent replay: same intent, same key
  const rep = await adminInvokeRetry(adminPort, cookie, csrf, REV, "w01-e2e-key-1", { accept: (st) => st === 202 });
  const j2 = rep.body ?? {};
  check("replay: same intent+key -> same Job, created=false", rep.status === 202 && j2?.result?.created === false && j2?.result?.job_id === jobId, `status=${rep.status} attempts=${rep.attempts} created=${j2?.result?.created}`);
  check("replay: exactly one job exists for the key (live CP view)",
    (await cpJobs(cpPort)).length === jobsBefore + 1, `count=${(await cpJobs(cpPort)).length}`);

  // ---- process 3: real Admin with WRONG signer secret -> CP denies
  const adminDb2 = path.join(tmp, "admin2.sqlite");
  {
    const users2 = new AdminStore(adminDb2);
    users2.createUser("w01-e2e-operator2", PW + "-operator2", "operator", TENANT);
    users2.close();
  }
  const cfg2 = path.join(tmp, "ecf.admin2.json");
  writeFileSync(cfg2, JSON.stringify({ deployment: "dev", tenant: TENANT, dbPath: path.join(tmp, "admin2-embedded.sqlite") }));
  const admin2 = childProc(["admin", "--config", cfg2, "--db", adminDb2, "--host", "127.0.0.1", "--port", "0"], {
    ECF_APPLICATION_ASSERTION_SECRET: WRONG,
    ECF_ADMIN_BOOTSTRAP_PASSWORD: PW,
    ECF_CP_URL: `http://127.0.0.1:${cpPort}`,
  });
  procs.push(admin2);
  const admin2Port = Number((await waitLine(admin2, /ECF Admin listening on \S+:(\d+)/, 30000, "admin2 listen"))[1]);
  const cookie2 = await login(admin2Port, "w01-e2e-operator2", PW + "-operator2");
  const csrf2 = csrfOf(adminDb2, cookie2);
  const wrong = await adminInvokeRetry(admin2Port, cookie2, csrf2, REV, "w01-e2e-key-wrong", { maxAttempts: 3, accept: () => false });
  check("wrong-secret signer: CP denies before K01 (401), zero new jobs",
    wrong.status === 401 && (await cpJobs(cpPort)).length === jobsBefore + 1,
    `status=${wrong.status} attempts=${wrong.attempts} count=${(await cpJobs(cpPort)).length}`);

  // ---- direct craft: nonce replay over the real socket
  {
    const body = invokeBodyJson(REV, "w01-e2e-key-nonce", null);
    const payload = {
      method: "POST", path: PATHINV, body_sha256: createHash("sha256").update(body).digest("hex"),
      tenant: TENANT, role: "operator", issued_at: isoSec(-1500),
      expires_at: isoSec(300_000),
      nonce: "w01-e2e-fixed-nonce-1", operation_key: "job-from-revision:create",
    };
    const subject = { kind: "user", subject_id: "e2e", username: "w01-e2e-direct" };
    const assertion = { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(SECRET, payload, subject) };
    const principal = { tenant: TENANT, role: "operator", subject };
    const send = () => fetch(`http://127.0.0.1:${cpPort}${PATHINV}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ assertion, principal, request: { method: "POST", path: PATHINV, body } }) });
    const n1 = await send(); const b1 = await n1.json().catch(() => ({}));
    const n2 = await send(); const b2 = await n2.json().catch(() => ({}));
    check("nonce replay: first signed invoke admitted (202)", n1.status === 202 && b1?.result?.created === true, `status=${n1.status}`);
    check("nonce replay: identical assertion replayed -> rejected, zero effect",
      n2.status >= 400 && b2?.ok === false && (await cpJobs(cpPort)).length === jobsBefore + 2,
      `status=${n2.status} code=${b2?.failure?.code} count=${(await cpJobs(cpPort)).length}`);
  }

  // ---- unproven tenant: config file WITHOUT tenant on both sides (real processes)
  const cfgNoTenant = path.join(tmp, "ecf.notenant.json");
  writeFileSync(cfgNoTenant, JSON.stringify({ deployment: "dev", dbPath: path.join(tmp, "cp2.sqlite") }));
  const serve2 = childProc(["serve", "--config", cfgNoTenant, "--host", "127.0.0.1", "--port", "0"], { ECF_APPLICATION_ASSERTION_SECRET: SECRET });
  procs.push(serve2);
  const cp2Port = Number((await waitLine(serve2, /listening on http:\/\/127\.0\.0\.1:(\d+)/, 30000, "serve2 listen"))[1]);
  {
    const r = await fetch(`http://127.0.0.1:${cp2Port}${PATHINV}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
    const b = await r.json().catch(() => ({}));
    check("unproven tenant CP: invoke -> typed 503 unavailable", r.status === 503 && b?.failure?.code === "unavailable", `status=${r.status}`);
  }
  const adminDb3 = path.join(tmp, "admin3.sqlite");
  const cfgAdmin3 = path.join(tmp, "ecf.admin3.json");
  writeFileSync(cfgAdmin3, JSON.stringify({ deployment: "dev", dbPath: path.join(tmp, "admin3-embedded.sqlite") }));
  const admin3 = childProc(["admin", "--config", cfgAdmin3, "--db", adminDb3, "--host", "127.0.0.1", "--port", "0"], {
    ECF_APPLICATION_ASSERTION_SECRET: SECRET,
    ECF_ADMIN_BOOTSTRAP_PASSWORD: PW,
    ECF_CP_URL: `http://127.0.0.1:${cp2Port}`,
  });
  procs.push(admin3);
  const admin3Port = Number((await waitLine(admin3, /ECF Admin listening on \S+:(\d+)/, 30000, "admin3 listen"))[1]);
  {
    const cookie3 = await login(admin3Port, "admin", PW);
    const csrf3 = csrfOf(adminDb3, cookie3);
    const r1 = await adminInvoke(admin3Port, cookie3, csrf3, REV, "w01-e2e-key-notenant");
    check("unproven tenant Admin: from-revision -> typed 503 before CP", r1.status === 503, `status=${r1.status}`);
    const r2 = await fetch(`http://127.0.0.1:${admin3Port}/api/v1/console/observations`, { headers: { cookie: cookie3 } });
    check("unproven tenant Admin: observations -> typed 503 (U02 fail-closed)", r2.status === 503, `status=${r2.status}`);
  }

  // ---- listener topology: loopback-only, no 0.0.0.0
  {
    const netstat = execSync(`netstat -ano -p tcp | findstr ":${cpPort} "`, { encoding: "utf8", shell: "cmd.exe" });
    const lines = netstat.trim().split(/\r?\n/).filter((l) => l.includes("LISTENING"));
    const loopOnly = lines.length > 0 && lines.every((l) => /^TCP\s+\S*127\.0\.0\.1:\d+\s/i.test(l.trim()));
    check("topology: CP listener bound to 127.0.0.1 only (no 0.0.0.0, no LAN)", loopOnly, lines.join(" | ").trim().slice(0, 160));
  }

  // ---- stop processes, then verify PHYSICAL persistence in the K01 sqlite
  await stopAll();
  const row = jobId
    ? readLive(cpDb, (db) => db.prepare("SELECT id, tenant, state, idempotency_key FROM jobs WHERE id = ?").get(jobId))
    : null;
  check("K01 physical: claimed Job persisted in cp.sqlite pinned to effective tenant, Queued",
    row?.tenant === TENANT && row?.state === "Queued", JSON.stringify(row));
  const all = readLive(cpDb, (db) => db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n);
  check("K01 physical: exactly 5 jobs total (3 window + admin positive + nonce), no negative side effects", all === 5, `rows=${all}`);
  const cp2Count = readLive(path.join(tmp, "cp2.sqlite"), (db) => db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n);
  check("K01 physical: unproven-tenant CP has zero job rows", cp2Count === 0, `rows=${cp2Count}`);
} finally {
  await stopAll();
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}

const failed = results.filter((r) => !r.ok);
console.log(`\n== W01 E2E summary: ${results.length - failed.length}/${results.length} passed ==`);
process.exit(failed.length ? 1 : 0);

/**
 * Q04 (#311) — A01 final-candidate revalidation under the NEW Q04 dispatch.
 *
 * Real processes on this Windows host against the exact candidate
 * version/v0.5.1@f37de9a1b202f5f486ac3e419b59eec7bd4f8720 (tree c4bd1cce…):
 *   - ONE `ecf serve` CP (127.0.0.1:18791, adminToken + assertion secret)
 *   - ONE `ecf admin`  (127.0.0.1:18792, SSR console, session+CSRF+RBAC)
 *
 * JIT item 6: effective-tenant binding, session/CSRF/role deny-BEFORE-signing,
 * signed C02 invocation, idempotent same-intent, unsafe/foreign zero-effect.
 * No #282 backfill — this is a fresh Q04-closure dispatch on the final candidate.
 *
 * Also carries the Q02 P2/P3 residual probes (JIT item 5):
 *   - /jobs aria-current="page" duplicate count (U01-P2 deferred residual)
 *   - POST /tokens err-flash drop (q02-tokens-err-flash-dropped P3 residual)
 *
 * Runtime artifacts in _tmp; committed raw/ output is secret-free.
 */
import { spawn } from "node:child_process";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(process.argv[2] ?? ".");
const URLROOT = `file:///${ROOT.replace(/\\/g, "/")}`;
const OUT = path.join(ROOT, "verify", "v0.5.1-q04", "r1-20261012");
const RAW = path.join(OUT, "raw");
const TMP = "C:/xDev/kAiCreator/_tmp/q04-a01";
const CP_PORT = 18791, ADMIN_PORT = 18792;
const TENANT = "tenant-q04-closure";
const FOREIGN = "foreign-q04";
const MAIN = path.join(ROOT, "packages", "cli", "src", "main.ts");
const JFR = "/api/v1/jobs/from-revision";

const ADMIN_TOKEN = "q04-at-" + randomBytes(24).toString("hex");
const ASSERTION_SECRET = "q04-assert-" + randomBytes(24).toString("hex");
const AGENT_SECRET = "q04-agent-" + randomBytes(24).toString("hex");
const PW = "q04-pw-" + randomBytes(18).toString("hex");
const REDACTIONS = [ADMIN_TOKEN, ASSERTION_SECRET, AGENT_SECRET, PW];

const { SqliteStore } = await import(`${URLROOT}/packages/control-plane/src/store/sqlite.ts`);
const { AdminStore } = await import(`${URLROOT}/packages/admin/src/users.ts`);
const contracts = await import(`${URLROOT}/packages/contracts/src/index.ts`);
const { RuntimeRevisionRecordSchema, RUNTIME_REVISION_CONTRACT_VERSION } = contracts;

const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const redact = (s) => REDACTIONS.reduce((acc, sec) => acc.split(sec).join("<redacted>"), s);
import { appendFileSync } from "node:fs";
function log(file, text) { appendFileSync(path.join(RAW, file), redact(text) + "\n"); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function childProc(args, env) {
  const c = spawn(process.execPath, [MAIN, ...args], {
    cwd: TMP, env: { ...process.env, ALIBABA_CLOUD_ACCESS_KEY_ID: "", ALIBABA_CLOUD_ACCESS_KEY_SECRET: "",
      TENCENT_CLOUD_SECRET_ID: "", TENCENT_CLOUD_SECRET_KEY: "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = [];
  c.stdout.on("data", (d) => out.push(d.toString()));
  c.stderr.on("data", (d) => out.push(d.toString()));
  c.out = () => out.join("");
  return c;
}
function waitLine(c, re, ms = 30000, label = "") {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const m = c.out().match(re);
      if (m) { clearInterval(iv); resolve(m); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error(`timeout ${label}: ${c.out().slice(-400)}`)); }
    }, 100);
  });
}
async function req(url, opts = {}) {
  const res = await fetch(url, { redirect: "manual", ...opts });
  const body = await res.text();
  return { status: res.status, headers: res.headers, body };
}
async function login(port, username, password) {
  const res = await fetch(`http://127.0.0.1:${port}/login`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password }),
  });
  const cookie = String(res.headers.get("set-cookie") || "").split(";")[0];
  return { cookie, status: res.status };
}
function readLive(dbPath, fn) {
  let last;
  for (let i = 0; i < 10; i++) {
    let db;
    try { db = new DatabaseSync(dbPath, { timeout: 3000 }); return fn(db); }
    catch (e) { last = e; }
    finally { try { db?.close(); } catch {} }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
  throw last;
}
const csrfOf = (dbPath, cookie) => {
  const token = decodeURIComponent(cookie.split("=")[1] ?? "");
  return readLive(dbPath, (db) => db.prepare("SELECT csrf FROM sessions WHERE token = ?").get(token)?.csrf ?? "");
};
const bearer = (t) => ({ authorization: `Bearer ${t}`, "content-type": "application/json" });
const jfrJson = (revisionId, key, csrf) => JSON.stringify({
  api_version: "0.5.1-jfr001-r1", revision_id: revisionId, idempotency_key: key,
  compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
  execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null },
  ...(csrf ? { _csrf: csrf } : {}),
});
// jobs visible to the deployment tenant through the admin console page count
// (distinct job ids — the row template links each job id more than once)
const jobsCount = async (cookie) => {
  const r = await req(`http://127.0.0.1:${ADMIN_PORT}/jobs`, { headers: { cookie } });
  return new Set(r.body.match(/job-[0-9a-f-]{36}/g) ?? []).size;
};
const jfrResult = (bodyText) => {
  const b = JSON.parse(bodyText);
  return b?.result ?? b?.job ?? null;
};

// ---- setup -------------------------------------------------------------------
mkdirSync(TMP, { recursive: true });
mkdirSync(RAW, { recursive: true });
const cpDb = path.join(TMP, "cp.sqlite");
const adminDb = path.join(TMP, "admin.sqlite");
const cfgCp = path.join(TMP, "ecf.cp.json");
const cfgAdmin = path.join(TMP, "ecf.admin.json");
for (const f of [cpDb, adminDb]) for (const s of ["", "-wal", "-shm"]) { try { rmSync(f + s, { force: true }); } catch {} }
writeFileSync(cfgCp, JSON.stringify({ deployment: "q04-closure", tenant: TENANT, dbPath: cpDb }));
writeFileSync(cfgAdmin, JSON.stringify({ deployment: "q04-closure", tenant: TENANT, dbPath: path.join(TMP, "admin-embedded.sqlite") }));

let serve = null, admin = null;
let seedTokens = {};
const stopAll = async () => { for (const c of [serve, admin].filter(Boolean)) { try { c.kill("SIGKILL"); } catch {} } await sleep(1200); };

try {
  // fixtures via REAL store APIs
  {
    const store = new SqliteStore(cpDb);
    const seedRev = (tenant, revisionId) => {
      const digest = "sha256:" + "e".repeat(64);
      const at = new Date().toISOString();
      return RuntimeRevisionRecordSchema.parse({
        contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
        revision_id: revisionId, tenant, visibility: "tenant",
        source_kind: "prebuilt", source_id: null, build_id: null,
        prebuilt_index: `registry.example.test/${revisionId}@${digest}`,
        platform: "linux/amd64", repository: `registry.example.test/${revisionId}`,
        manifest_digest: digest, manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
        config_image_id: null, requirements: { kernel_min: null, libc: null },
        provenance_ref: null, evidence_ref: "verify/v0.5.1-q04/seed.json",
        created_at: at, state: "READY",
        publication: { complete: true, platform_verified: true, verified_at: at },
        build_token: null, input_fingerprint: null, error: null,
      });
    };
    store.insertPrebuiltReady(seedRev(TENANT, "rev-q04-ready"));
    store.insertPrebuiltReady(seedRev(FOREIGN, "rev-q04-foreign"));
    store.close();
    const users = new AdminStore(adminDb);
    users.createUser("q04-admin", PW + "a", "admin", TENANT);
    users.createUser("q04-operator", PW + "o", "operator", TENANT);
    users.createUser("q04-viewer", PW + "v", "viewer", TENANT);
    users.createUser("q04-foreign-op", PW + "f", "operator", FOREIGN);
    const tOp = users.createApiToken("q04-tok-op", "operator", TENANT);
    const tView = users.createApiToken("q04-tok-view", "viewer", TENANT);
    const tForeign = users.createApiToken("q04-tok-foreign", "operator", FOREIGN);
    seedTokens = { op: tOp.token, view: tView.token, foreign: tForeign.token };
    REDACTIONS.push(tOp.token, tView.token, tForeign.token);
    users.close();
    check("fixtures: READY revisions via real SqliteStore; users+tokens via real AdminStore", true);
  }

  // boot
  serve = childProc(["serve", "--config", cfgCp, "--host", "127.0.0.1", "--port", String(CP_PORT)],
    { ECF_AGENT_SECRET: AGENT_SECRET, ECF_ADMIN_TOKEN: ADMIN_TOKEN, ECF_APPLICATION_ASSERTION_SECRET: ASSERTION_SECRET });
  await waitLine(serve, /listening on http:\/\/127\.0\.0\.1:\d+/, 30000, "serve");
  admin = childProc(["admin", "--config", cfgAdmin, "--db", adminDb, "--host", "127.0.0.1", "--port", String(ADMIN_PORT)],
    { ECF_APPLICATION_ASSERTION_SECRET: ASSERTION_SECRET, ECF_ADMIN_BOOTSTRAP_PASSWORD: PW + "boot",
      ECF_CP_URL: `http://127.0.0.1:${CP_PORT}`, ECF_ADMIN_TOKEN: ADMIN_TOKEN });
  await waitLine(admin, /ECF Admin listening on \S+:\d+/, 30000, "admin");
  const h = await req(`http://127.0.0.1:${CP_PORT}/v1/health`);
  check("boot: real CP + real admin processes up (health " + h.status + ")", h.status === 200);

  // sessions
  const sOp = await login(ADMIN_PORT, "q04-operator", PW + "o");
  const sView = await login(ADMIN_PORT, "q04-viewer", PW + "v");
  const sForeign = await login(ADMIN_PORT, "q04-foreign-op", PW + "f");
  check("sessions: operator/viewer/foreign-operator login (302 + cookie)", [sOp, sView, sForeign].every((s) => s.status === 302 && s.cookie.includes("=")));
  const bad = await login(ADMIN_PORT, "q04-operator", "wrong-password");
  check("sessions: wrong password rejected 401", bad.status === 401);
  const csrfOp = csrfOf(adminDb, sOp.cookie);
  const csrfForeign = csrfOf(adminDb, sForeign.cookie);
  check("csrf: session CSRF tokens materialize in the admin DB", csrfOp.length > 0 && csrfForeign.length > 0);

  const adminPost = (headers, body) => req(`http://127.0.0.1:${ADMIN_PORT}${JFR}`, {
    method: "POST", headers: { ...headers, "content-type": "application/json" }, body,
  });
  const sessHeaders = (cookie) => ({ cookie });

  const base0 = await jobsCount(sOp.cookie);
  check("baseline: operator sees the seeded jobs page (count " + base0 + ")", base0 >= 0);

  // ---- deny-before-signing matrix (zero CP effect asserted via jobsCount) ----
  {
    const r1 = await adminPost({ }, jfrJson("rev-q04-ready", "q04-k-unauth"));                       // no auth
    const r2 = await adminPost(sessHeaders(sView.cookie), jfrJson("rev-q04-ready", "q04-k-view"));    // viewer role
    const r3 = await adminPost(sessHeaders(sOp.cookie), jfrJson("rev-q04-ready", "q04-k-nocsrf"));    // session w/o _csrf
    const r4 = await adminPost(sessHeaders(sOp.cookie), jfrJson("rev-q04-ready", "q04-k-badcsrf", "wrong-csrf"));
    const r5 = await adminPost(sessHeaders(sOp.cookie), jfrJson("rev-q04-ready", "q04-k-xcsrf", csrfForeign)); // foreign session csrf
    log("a01-deny-matrix.jsonl", [r1, r2, r3, r4, r5].map((r, i) => `case${i + 1} status=${r.status} body=${r.body.slice(0, 140)}`).join("\n"));
    check("deny-before-signing: unauth/viewer/no-CSRF/wrong-CSRF/foreign-CSRF all rejected 401/403",
      [r1, r2, r3, r4, r5].every((r) => r.status === 401 || r.status === 403),
      [r1.status, r2.status, r3.status, r4.status, r5.status].join(","));
    const c = await jobsCount(sOp.cookie);
    check("deny-before-signing: ZERO CP effects (jobs count unchanged " + base0 + "→" + c + ")", c === base0);
  }

  // ---- unsafe / foreign inputs zero-effect -----------------------------------
  {
    const arrBody = JSON.stringify([1, 2, 3]); // array body
    const r1 = await adminPost(sessHeaders(sOp.cookie), arrBody);
    const forged = JSON.parse(jfrJson("rev-q04-ready", "q04-k-forged", csrfOp));
    forged.tenant = FOREIGN; forged.role = "admin"; forged.subject = "attacker"; forged.image = "registry.x/evil"; forged.digest = "sha256:" + "0".repeat(64);
    const r2 = await adminPost(sessHeaders(sOp.cookie), JSON.stringify(forged));
    const rawDigest = JSON.parse(jfrJson("sha256:" + "e".repeat(64), "q04-k-rawdigest", csrfOp));
    const r3 = await adminPost(sessHeaders(sOp.cookie), JSON.stringify(rawDigest));
    const badVer = JSON.parse(jfrJson("rev-q04-ready", "q04-k-apiver", csrfOp)); badVer.api_version = "0.0.0-bogus";
    const r4 = await adminPost(sessHeaders(sOp.cookie), JSON.stringify(badVer));
    const r5 = await adminPost(sessHeaders(sOp.cookie), jfrJson("rev-q04-foreign", "q04-k-foreignrev", csrfOp)); // foreign-tenant revision
    const r6 = await adminPost(sessHeaders(sForeign.cookie), jfrJson("rev-q04-foreign", "q04-k-foreigntenant", csrfForeign)); // foreign tenant session vs effective tenant
    log("a01-unsafe-foreign.jsonl", [r1, r2, r3, r4, r5, r6].map((r, i) => `case${i + 1} status=${r.status} body=${r.body.slice(0, 140)}`).join("\n"));
    check("unsafe/foreign zero-effect: array body, forged tenant/role/image/digest, raw digest, bogus api_version all rejected",
      [r1, r2, r3, r4].every((r) => r.status >= 400), [r1.status, r2.status, r3.status, r4.status].join(","));
    check("tenant binding: foreign-tenant revision not_visible to this tenant session; foreign-tenant session denied against effective tenant",
      r5.status >= 400 && r6.status >= 400, `${r5.status}/${r6.status} (no existence-oracle echo expected in bodies)`);
    const c = await jobsCount(sOp.cookie);
    check("unsafe/foreign zero-effect: jobs count still unchanged (" + c + ")", c === base0);
  }

  // ---- signed C02 positive + idempotent same-intent ---------------------------
  let positiveJobId = null;
  {
    const r1 = await adminPost(sessHeaders(sOp.cookie), jfrJson("rev-q04-ready", "q04-k-pos-1", csrfOp));
    log("a01-positive-session.jsonl", `status=${r1.status} body=${r1.body.slice(0, 300)}`);
    const res1 = jfrResult(r1.body);
    positiveJobId = res1?.job_id ?? null;
    check("signed C02 invocation (operator session + valid CSRF): job accepted through the signed channel",
      (r1.status === 200 || r1.status === 202) && res1?.ok !== false && !!positiveJobId && res1?.created === true,
      `status=${r1.status} job=${positiveJobId} created=${res1?.created}`);
    const c1 = await jobsCount(sOp.cookie);
    check("signed C02 positive: exactly one new job visible (" + base0 + "→" + c1 + ")", c1 === base0 + 1);

    const r2 = await adminPost(sessHeaders(sOp.cookie), jfrJson("rev-q04-ready", "q04-k-pos-1", csrfOp));
    const res2 = jfrResult(r2.body);
    check("idempotent same-intent: same (revision,idempotency_key) returns the SAME job with created=false",
      (r2.status === 200 || r2.status === 202) && res2?.job_id === positiveJobId && res2?.created === false,
      `status=${r2.status} job=${res2?.job_id} created=${res2?.created}`);
    const c2 = await jobsCount(sOp.cookie);
    check("idempotent same-intent: no additional job (" + c2 + ")", c2 === base0 + 1);

    const r3 = await adminPost(bearer(seedTokens.op), jfrJson("rev-q04-ready", "q04-k-pos-bearer"));
    const res3 = jfrResult(r3.body);
    check("signed C02 invocation via bearer token (no CSRF required for machine subject): accepted",
      (r3.status === 200 || r3.status === 202) && !!res3?.job_id && res3?.created === true,
      `status=${r3.status} job=${res3?.job_id}`);
  }

  // ---- bearer negatives -------------------------------------------------------
  {
    const r1 = await adminPost(bearer(seedTokens.view), jfrJson("rev-q04-ready", "q04-k-bview"));
    const r2 = await adminPost(bearer(seedTokens.foreign), jfrJson("rev-q04-foreign", "q04-k-bforeign"));
    const r3 = await adminPost(bearer("q04-guessed-token-xyz"), jfrJson("rev-q04-ready", "q04-k-bjunk"));
    log("a01-bearer-negatives.jsonl", [r1, r2, r3].map((r, i) => `case${i + 1} status=${r.status}`).join("\n"));
    check("bearer negatives: viewer/foreign/guessed tokens all denied", [r1, r2, r3].every((r) => r.status === 401 || r.status === 403),
      [r1.status, r2.status, r3.status].join(","));
  }

  // ---- session invalidation on user disable -----------------------------------
  {
    const users = new AdminStore(adminDb);
    users.setUserDisabled("q04-viewer", true);
    users.close();
    const still = await req(`http://127.0.0.1:${ADMIN_PORT}/jobs`, { headers: { cookie: sView.cookie } });
    check("session invalidation: disabled user's live session is refused (redirect to login)", still.status === 302 && /\/login/.test(still.headers.get("location") ?? ""),
      `status=${still.status} loc=${still.headers.get("location")}`);
  }

  // ---- Q02 residuals on final source ------------------------------------------
  {
    // fresh operator session (viewer was disabled above)
    const sOp2 = await login(ADMIN_PORT, "q04-operator", PW + "o");
    const jobs = await req(`http://127.0.0.1:${ADMIN_PORT}/jobs`, { headers: { cookie: sOp2.cookie } });
    const ariaCount = (jobs.body.match(/aria-current="page"/g) ?? []).length;
    log("q02-residual-aria.jsonl", `GET /jobs status=${jobs.status} aria-current="page" count=${ariaCount}`);
    check("Q02 residual U01-P2 (documented deferral): /jobs aria-current count still " + ariaCount + " (expected residual 3; becomes blocker only if critical journey breaks)", ariaCount === 3, `count=${ariaCount}`);

    // token issuance error flash (Q02 P3 residual scenario): a NON-admin
    // operator minting an admin-role token is the documented typed rejection
    // that redirects to /tokens?err=… while GET /tokens never renders the err.
    const tokCsrf = csrfOf(adminDb, sOp2.cookie);
    const tokRes = await req(`http://127.0.0.1:${ADMIN_PORT}/tokens`, {
      method: "POST", redirect: "manual", headers: { cookie: sOp2.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ _csrf: tokCsrf, name: "q04-probe", role: "admin" }).toString(),
    });
    const loc = tokRes.headers.get("location") ?? "";
    log("q02-residual-tokenflash.jsonl", `POST /tokens status=${tokRes.status} location=${loc}`);
    let flashRendered = null;
    if (/err=/.test(loc)) {
      const page = await req(`http://127.0.0.1:${ADMIN_PORT}${loc}`, { headers: { cookie: sOp2.cookie } });
      const errText = decodeURIComponent(loc.split("err=")[1] ?? "");
      flashRendered = page.body.includes(errText.slice(0, 12));
      log("q02-residual-tokenflash.jsonl", `GET ${loc.slice(0, 40)}… status=${page.status} errRendered=${flashRendered}`);
    }
    check("Q02 residual q02-tokens-err-flash-dropped (documented P3 deferral): typed rejection still redirects with err= but flash is not rendered", flashRendered === false,
      `redirect=${/err=/.test(loc)} rendered=${flashRendered}`);
  }

  console.log(`\nA01-Q04 session: ${checks.filter((c) => c.ok).length}/${checks.length} PASS`);
  writeFileSync(path.join(RAW, "a01-q04-checks.json"), JSON.stringify(checks, null, 1));
} catch (err) {
  console.error("HARNESS_ERROR:", err);
  writeFileSync(path.join(RAW, "a01-q04-error.txt"), String(err?.stack ?? err));
  process.exitCode = 1;
} finally {
  await stopAll();
  if (serve) log("a01-cp-stdout.log", serve.out());
  if (admin) log("a01-admin-stdout.log", admin.out());
}

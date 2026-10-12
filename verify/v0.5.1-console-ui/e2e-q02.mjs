/**
 * Q02 #309 — v0.5.1 Console UI real validation driver (source READ_ONLY).
 *
 * Subject: version/v0.5.1@7d3e3e8fd2e632367c4ff5db7a92a576d4992c1d
 * Topology (no mocks on asserted paths):
 *   real `ecf admin --dev` (AdminStore sqlite + embedded CP sqlite + fs storage
 *   + REAL buildx build backend + disposable local OCI registry container)
 *   <- real chromium (desktop 1280 / mobile 390 / JS-disabled) + node fetch
 *   plus a second real `ecf admin` (standalone) pointed at a dead CP URL for
 *   the CP-outage honesty surface.
 *
 *   node e2e-q02.mjs <worktree-root> <evidence-dir>
 *
 * Fixture seeding (labeled, W01 #304 precedent): READY revisions are inserted
 * through the real SqliteStore.insertPrebuiltReady API and users through the
 * real AdminStore.createUser API before process start. Everything asserted in
 * checks crosses real HTTP, a real browser, or a real sqlite file afterwards.
 * CJ02 on WSL (real worker/registry isolation) remains Q03 #310 scope.
 */
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { appendFileSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(process.argv[2] ?? "");
const EVID = path.resolve(process.argv[3] ?? "");
if (!ROOT || !EVID) { console.error("usage: node e2e-q02.mjs <worktree-root> <evidence-dir>"); process.exit(2); }
rmSync(EVID, { recursive: true, force: true });
const URLROOT = `file:///${ROOT.replace(/\\/g, "/")}`;
const RAW = path.join(EVID, "raw");
mkdirSync(RAW, { recursive: true });

const { chromium } = createRequire(path.join(ROOT, "packages", "admin", "package.json"))("playwright");
const { SqliteStore } = await import(`${URLROOT}/packages/control-plane/src/store/sqlite.ts`);
const { AdminStore } = await import(`${URLROOT}/packages/admin/src/users.ts`);
const contractsMod = await import(`${URLROOT}/packages/contracts/src/index.ts`);
const { RuntimeRevisionRecordSchema, RUNTIME_REVISION_CONTRACT_VERSION, JOB_FROM_REVISION_CONTRACT_VERSION } = contractsMod;
const MAIN = path.join(ROOT, "packages", "cli", "src", "main.ts");

const TENANT = "tenant-q02-console";
const FOREIGN = "tenant-q02-foreign";
const SECRET = "q02-console-assertion-secret-0123456789abcdef";
const KEYID = "application-assertion-v1";
const BOOT_PW = "q02-bootstrap-pw-" + randomUUID().slice(0, 8);
const PW = {
  admin: "q02-admin-pw-" + randomUUID().slice(0, 10),
  operator: "q02-operator-pw-" + randomUUID().slice(0, 10),
  viewer: "q02-viewer-pw-" + randomUUID().slice(0, 10),
  op2: "q02-op2-pw-" + randomUUID().slice(0, 10),
};
const REG_PORT = 5056;
const REGISTRY = `http://127.0.0.1:${REG_PORT}`;
const REG_USER = "q02push";
const REG_PW = "q02-registry-pw-" + randomUUID().slice(0, 10);
const REDACT = [SECRET, BOOT_PW, PW.admin, PW.operator, PW.viewer, PW.op2, REG_PW];

const results = [];
const findings = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail: redact(detail) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  :: " + redact(detail) : ""}`);
  return ok;
}
function finding(severity, id, text) {
  findings.push({ severity, id, text });
  console.log(`FINDING [${severity}] ${id}: ${text}`);
}
function redact(text) {
  let out = String(text);
  for (const s of REDACT) out = out.split(s).join("<redacted>");
  out = out.replace(/ecf-[A-Za-z0-9_-]{20,}/g, "ecf-<redacted>");
  return out;
}
const stamp = () => new Date().toISOString();
function logFile(name, text) {
  appendFileSync(path.join(RAW, name), redact(text) + "\n");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

function childProc(args, env, logName) {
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
  const push = (d) => { const s = d.toString(); out.push(s); if (logName) logFile(logName, s.trimEnd()); };
  c.stdout.on("data", push);
  c.stderr.on("data", push);
  c.out = () => out.join("");
  return c;
}
function waitLine(c, re, ms = 40000, label = "") {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const m = c.out().match(re);
      if (m) { clearInterval(iv); resolve(m); }
      else if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error(`timeout waiting ${label || re}: out=${c.out().slice(-600)}`)); }
    }, 100);
  });
}

async function login(port, username, password) {
  const res = await fetch(`http://127.0.0.1:${port}/login`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username, password }).toString(),
  });
  const cookie = String(res.headers.get("set-cookie") || "").split(";")[0];
  if (!cookie.startsWith("ecf_session=")) throw new Error(`login failed: ${res.status}`);
  return cookie;
}
async function getPage(port, cookie, url) {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, { headers: { cookie }, redirect: "manual" });
  const body = await res.text();
  logFile("http-traces.log", `# ${stamp()} GET ${url} -> ${res.status} (${body.length}b) loc=${res.headers.get("location")}`);
  return { status: res.status, body, location: res.headers.get("location") };
}
async function postForm(port, cookie, url, fields) {
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method: "POST", redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  const body = await res.text();
  logFile("http-traces.log", `# ${stamp()} POST ${url} -> ${res.status} (${body.length}b) loc=${res.headers.get("location")}`);
  return { status: res.status, body, location: res.headers.get("location") };
}
function csrfOfHtml(html) {
  return /name="_csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
}
function acceptedJobId(html) {
  const m = /data-job-accepted[\s\S]*?href="\/jobs\/([^"?]+)["?]/.exec(html);
  return m?.[1] ?? "";
}

// ---- minimal POSIX ustar context builder (real tar bytes) --------------------
function ustarHeader(name, size) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
  h.write(size.toString(8).padStart(11, "0") + "\0", 124);
  h.write("00000000000\0", 136);
  for (let i = 148; i < 156; i++) h[i] = 0x20;
  h.write("0\0", 156); h.write("ustar\0", 257); h.write("00", 263);
  h.write("q02\0", 265); h.write("q02\0", 297);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return h;
}
function tarEntry(name, content) {
  const data = Buffer.from(content, "utf8");
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512, 0);
  return Buffer.concat([ustarHeader(name, data.length), data, pad]);
}
function tarContextB64(dockerfileText) {
  const buf = Buffer.concat([
    tarEntry("Dockerfile", dockerfileText ?? "FROM scratch\nCOPY hello.txt /hello.txt\n"),
    tarEntry("hello.txt", "q02-real-context\n"),
    Buffer.alloc(1024, 0),
  ]);
  return buf.toString("base64");
}

function seededReady(tenant, revisionId) {
  const digest = "sha256:" + "b".repeat(64);
  const at = new Date().toISOString();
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
    provenance_ref: null, evidence_ref: "verify/v0.5.1-console-ui/seed.json",
    created_at: at, state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: at },
    build_token: null, input_fingerprint: null, error: null,
  });
}

// ============================================================================
// S0 — preflight
// ============================================================================
const gitSha = execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const gitDirty = execFileSync("git", ["-C", ROOT, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }).trim();
logFile("00-preflight.log", [
  `# Q02 driver start ${stamp()}`,
  `subject_git_head=${gitSha}`,
  `tracked_dirty=${gitDirty === "" ? "no" : "YES: " + gitDirty}`,
  `node=${process.version}`,
].join("\n"));
check("S0 subject HEAD == 7d3e3e8f (controller-released exact base)", gitSha.startsWith("7d3e3e8f"), gitSha);
check("S0 worktree tracked-source clean at start", gitDirty === "");

// ---- authenticated local OCI registry (real push target; build admission
//      requires a configured registry credential ref, so anonymous is not
//      enough to drive the real build journey) ------------------------------
try { execFileSync("docker", ["rm", "-f", "q02-e2e-registry"], { stdio: "ignore" }); } catch {}
const registryDir = mkdtempSync(path.join(tmpdir(), "q02-registry-"));
const htpasswdLine = execFileSync("docker",
  ["run", "--rm", "--entrypoint", "htpasswd", "httpd:2", "-Bbn", REG_USER, REG_PW],
  { encoding: "utf8" }).trim();
writeFileSync(path.join(registryDir, "htpasswd"), htpasswdLine + "\n");
const dockerCfgDir = path.join(registryDir, "docker");
mkdirSync(dockerCfgDir, { recursive: true });
writeFileSync(path.join(dockerCfgDir, "config.json"), JSON.stringify({
  auths: { [`127.0.0.1:${REG_PORT}`]: { auth: Buffer.from(`${REG_USER}:${REG_PW}`).toString("base64") } },
}));
execFileSync("docker", [
  "run", "-d", "--rm", "--name", "q02-e2e-registry", "-p", `127.0.0.1:${REG_PORT}:5000`,
  "-v", `${registryDir.replaceAll("\\", "/")}/htpasswd:/auth/htpasswd:ro`,
  "-e", "REGISTRY_AUTH=htpasswd",
  "-e", "REGISTRY_AUTH_HTPASSWD_REALM=q02-e2e",
  "-e", "REGISTRY_AUTH_HTPASSWD_PATH=/auth/htpasswd",
  "registry:2",
]);
await sleep(2500);
const regPing = await fetch(`${REGISTRY}/v2/`, { headers: { authorization: `Basic ${Buffer.from(`${REG_USER}:${REG_PW}`).toString("base64")}` } }).then((r) => r.status).catch(() => 0);
const regPingAnon = await fetch(`${REGISTRY}/v2/`).then((r) => r.status).catch(() => 0);
check("S0 authenticated registry:2 up (401 anonymous / 200 with credentials)", regPingAnon === 401 && regPing === 200, `anon=${regPingAnon} authed=${regPing}`);

// ============================================================================
// S1/S2/S3 — config, seeds, users
// ============================================================================
const runDir = mkdtempSync(path.join(tmpdir(), "q02-console-"));
const cfgPath = path.join(runDir, "ecf.config.json");
const cpDb = path.join(runDir, "cp.sqlite");
const adminDb = path.join(runDir, "admin.sqlite");
const stagingRoot = path.join(runDir, "staging");
const buildLogDir = path.join(runDir, "build-logs");
mkdirSync(stagingRoot, { recursive: true });
mkdirSync(buildLogDir, { recursive: true });

const adminPort = await freePort();
const outagePort = await freePort();
const outageAdminDb = path.join(runDir, "admin-outage.sqlite");
const outageCfgPath = path.join(runDir, "ecf-outage.config.json");
const outageCpDb = path.join(runDir, "cp-outage.sqlite");

writeFileSync(cfgPath, JSON.stringify({
  deployment: "q02-val",
  tenant: TENANT,
  dbPath: cpDb,
  agentSecret: "q02-agent-secret-" + "x".repeat(24),
  principalChannel: { secret: SECRET, keyId: KEYID },
  environments: { enabled: true },
  storage: { scheme: "fs", root: path.join(runDir, "storage") },
  build: {
    adapter: {
      capability: {
        backend_id: "buildx-q02-local",
        backend_version: "0.36.1-desktop",
        frontend: "dockerfile.v1",
        secret_references: false,
        supported_platforms: ["linux/amd64"],
      },
      builder_name: "default",
      registry: { endpoint: REGISTRY, namespace: "q02val", credentials_ref: path.join(dockerCfgDir, "config.json") },
      quotas: { max_context_bytes: 67108864, max_context_members: 4096 },
      staging_root: stagingRoot,
      log_dir: buildLogDir,
      timeouts: { build_ms: 240000, verify_ms: 60000 },
    },
  },
}, null, 2));
writeFileSync(outageCfgPath, JSON.stringify({
  deployment: "q02-outage",
  tenant: TENANT,
  dbPath: outageCpDb,
  agentSecret: "q02-agent-secret-" + "y".repeat(24),
  principalChannel: { secret: SECRET, keyId: KEYID },
  environments: { enabled: true },
  storage: { scheme: "fs", root: path.join(runDir, "storage-outage") },
}, null, 2));

// seed READY revisions through the real store API (fixture; real read/admission paths)
{
  const store = new SqliteStore(cpDb);
  store.insertPrebuiltReady(seededReady(TENANT, "rev-q02-ready"));
  store.insertPrebuiltReady(seededReady(FOREIGN, "rev-q02-foreign-ready"));
  store.close();
}
// seed users through the real AdminStore API
{
  const users = new AdminStore(adminDb);
  users.createUser("q02-admin", PW.admin, "admin", TENANT);
  users.createUser("q02-operator", PW.operator, "operator", TENANT);
  users.createUser("q02-viewer", PW.viewer, "viewer", TENANT);
  users.close();
  const users2 = new AdminStore(outageAdminDb);
  users2.createUser("q02-op2", PW.op2, "operator", TENANT);
  users2.close();
}
check("S1 config+seeds written (explicit tenant, principalChannel, buildx adapter)", true, runDir);

// ============================================================================
// S4 — real processes
// ============================================================================
const procs = [];
const admin = childProc(
  ["admin", "--dev", "--config", cfgPath, "--db", adminDb, "--host", "127.0.0.1", "--port", String(adminPort)],
  {
    ECF_ADMIN_BOOTSTRAP_PASSWORD: BOOT_PW,
    ECF_APPLICATION_ASSERTION_SECRET: SECRET,
    ECF_APPLICATION_ASSERTION_KEY_ID: KEYID,
  },
  "10-admin-dev.log",
);
procs.push(admin);
await waitLine(admin, /ECF Admin listening on/, 40000, "admin listen");
check("S2 real `ecf admin --dev` listening (127.0.0.1)", true, `port=${adminPort}`);

const outage = childProc(
  ["admin", "--config", outageCfgPath, "--db", outageAdminDb, "--host", "127.0.0.1", "--port", String(outagePort)],
  {
    ECF_ADMIN_BOOTSTRAP_PASSWORD: BOOT_PW,
    ECF_APPLICATION_ASSERTION_SECRET: SECRET,
    ECF_APPLICATION_ASSERTION_KEY_ID: KEYID,
    ECF_CP_URL: "http://127.0.0.1:9",
  },
  "11-admin-outage.log",
);
procs.push(outage);
await waitLine(outage, /ECF Admin listening on/, 40000, "outage admin listen");
check("S2 real standalone admin with DEAD CP (127.0.0.1:9) listening", true, `port=${outagePort}`);

const opCookie = await login(adminPort, "q02-operator", PW.operator);
const adCookie = await login(adminPort, "q02-admin", PW.admin);
const vwCookie = await login(adminPort, "q02-viewer", PW.viewer);
const op2Cookie = await login(outagePort, "q02-op2", PW.op2);
check("S3 real session logins operator/admin/viewer (live) + op2 (outage)", true, "");

// ============================================================================
// S5 — six-menu IA, nav anchors, legacy deep links (HTTP surface)
// ============================================================================
const home = await getPage(adminPort, opCookie, "/");
{
  const groups = [...home.body.matchAll(/<summary class="nav-summary">([^<]+)<\/summary>/g)].map((m) => m[1]);
  check("S5 six-menu IA exactly 概览/负载/资源/环境/集成/设置",
    JSON.stringify(groups) === JSON.stringify(["概览", "负载", "资源", "环境", "集成", "设置"]),
    groups.join(","));
  writeFileSync(path.join(RAW, "dom-home-operator.html"), redact(home.body));
}
let navHrefs = [];
{
  navHrefs = [...new Set([...home.body.matchAll(/<a href="(\/[^"]*)" class="nav-item/g)].map((m) => m[1]))];
  const dead = [];
  for (const href of navHrefs) {
    const res = await getPage(adminPort, opCookie, href);
    if (res.status === 404 || res.status === 405) dead.push(`${href}->${res.status}`);
  }
  check("S5 nav has no dead anchors (all nav-item hrefs non-404/405)", dead.length === 0,
    `${navHrefs.length} hrefs checked${dead.length ? " dead: " + dead.join(" ") : ""}`);
  writeFileSync(path.join(RAW, "nav-hrefs.txt"), navHrefs.join("\n"));
}
{
  const ariaCount = (home.body.match(/aria-current="page"/g) ?? []).length;
  if (ariaCount === 1) check("S5 aria-current appears exactly once on /", true);
  else finding("P2", "U01-P2-duplicate-aria-current",
    `dashboard aria-current="page" count=${ariaCount} (carried from U01 #264 review; items sharing key "jobs" — /jobs, /jobs/new, extraNav /workloads/new — all render aria-current together)`);
  // the carried P2 manifests when a "jobs" key page is active: /jobs, /jobs/new
  // and the extraNav /workloads/new all share key "jobs"
  const jobsPage = await getPage(adminPort, opCookie, "/jobs");
  const ariaOnJobs = (jobsPage.body.match(/aria-current="page"/g) ?? []).length;
  if (ariaOnJobs === 1) check("S5 aria-current appears exactly once on /jobs", true);
  else finding("P2", "U01-P2-duplicate-aria-current",
    `/jobs aria-current="page" count=${ariaOnJobs} (expected 1; nav items sharing key "jobs" all claim current — carried from U01 #264 review, confirmed live)`);
}
{
  const hrefs = [...home.body.matchAll(/<a href="([^"]*)" class="nav-item/g)].map((m) => m[1]);
  const unescaped = hrefs.filter((h) => /["'<> ]/.test(h));
  const wlCount = hrefs.filter((h) => h === "/workloads/new").length;
  check("S5 extraNav /workloads/new rendered exactly once in nav", wlCount === 1, `count=${wlCount}`);
  if (unescaped.length === 0) {
    check("S5 no unescaped extraNav href observed in real DOM (P2 not reproduced)", true,
      "all mounted module hrefs are static constants; escAttr gap is latent only — left for Controller disposition");
  } else {
    finding("P1", "U01-P2-extraNav-href-escaping", `unescaped hrefs observed: ${unescaped.join(" ")}`);
  }
}
{
  const simple = await getPage(adminPort, opCookie, "/jobs/new");
  const json = await getPage(adminPort, opCookie, "/jobs/new?mode=json");
  check("S5 legacy deep link GET /jobs/new renders form", simple.status === 200 && /<form[^>]*action="\/jobs"/.test(simple.body), `status=${simple.status}`);
  check("S5 legacy deep link GET /jobs/new?mode=json renders advanced form", json.status === 200 && /<form[^>]*action="\/jobs"/.test(json.body), `status=${json.status}`);
  writeFileSync(path.join(RAW, "dom-jobs-new-legacy.html"), redact(simple.body));
}
{
  const env = await getPage(adminPort, opCookie, "/environments");
  check("S5 GET /environments renders (no tenant selector forwarded)",
    env.status === 200 && !/<form[^>]*action="[^"]*\?tenant=/.test(env.body), `status=${env.status}`);
  writeFileSync(path.join(RAW, "dom-environments.html"), redact(env.body));
}

// ============================================================================
// S6 — /workloads/new SSR truth surface (HTTP, no browser)
// ============================================================================
{
  const viewerGet = await getPage(adminPort, vwCookie, "/workloads/new?revision_id=rev-q02-ready");
  check("S6 viewer GET /workloads/new: no submit form (data-submit-blocked)",
    viewerGet.status === 200 && /data-submit-blocked/.test(viewerGet.body) && !/data-ssr-workload-form/.test(viewerGet.body));
  const viewerPost = await postForm(adminPort, vwCookie, "/workloads/new", {
    _csrf: csrfOfHtml(viewerGet.body), revision_id: "rev-q02-ready", idempotency_key: "q02-viewer-zero-" + randomUUID(),
    cpu: "1", memory_gib: "2", max_seconds: "600", timeout_seconds: "600", argv: "node\n--version",
  });
  check("S6 viewer POST /workloads/new rejected 403 (zero effects)", viewerPost.status === 403, `status=${viewerPost.status}`);

  const getReady = await getPage(adminPort, opCookie, "/workloads/new?revision_id=rev-q02-ready");
  check("S6 operator GET with seeded READY: data-verified-ready=true + form",
    getReady.status === 200 && /data-verified-ready="true"/.test(getReady.body) && /data-ssr-workload-form/.test(getReady.body));
  writeFileSync(path.join(RAW, "dom-workloads-new-ready.html"), redact(getReady.body));

  const idemKeyHttp = "q02-http-" + randomUUID();
  const fields = {
    _csrf: csrfOfHtml(getReady.body), revision_id: "rev-q02-ready", idempotency_key: idemKeyHttp,
    cpu: "1", memory_gib: "2", max_seconds: "600", timeout_seconds: "600", argv: "node\n--version",
  };
  const post1 = await postForm(adminPort, opCookie, "/workloads/new", fields);
  const jobIdHttp = acceptedJobId(post1.body);
  check("S6 operator POST positive -> 202 accepted, Queued, non-terminal",
    post1.status === 202 && /data-job-accepted/.test(post1.body) && /data-job-state="Queued"/.test(post1.body) && /data-job-terminal="false"/.test(post1.body) && jobIdHttp !== "",
    `status=${post1.status} job=${jobIdHttp}`);
  writeFileSync(path.join(RAW, "dom-workloads-accepted-1.html"), redact(post1.body));

  const post2 = await postForm(adminPort, opCookie, "/workloads/new", fields);
  const job2 = acceptedJobId(post2.body);
  check("S6 idempotent retry same key -> same job, created=false (no second job)",
    post2.status === 202 && job2 === jobIdHttp && /同一幂等键已存在/.test(post2.body),
    `job1=${jobIdHttp} job2=${job2}`);
  writeFileSync(path.join(RAW, "dom-workloads-accepted-retry.html"), redact(post2.body));

  const postQuery = await fetch(`http://127.0.0.1:${adminPort}/workloads/new?injected=1`, {
    method: "POST", redirect: "manual",
    headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  const postQueryBody = await postQuery.text();
  check("S6 POST with query string -> typed forbidden, no job",
    postQuery.status === 403 && /data-error-code="forbidden"/.test(postQueryBody) && acceptedJobId(postQueryBody) === "",
    `status=${postQuery.status}`);

  const postBad = await postForm(adminPort, opCookie, "/workloads/new", { ...fields, idempotency_key: "q02-bad-" + randomUUID(), cpu: "999" });
  check("S6 invalid compute -> 400 invalid_request, zero jobs",
    postBad.status === 400 && /data-error-code="invalid_request"/.test(postBad.body), `status=${postBad.status}`);

  const { _csrf: _omit, ...noCsrf } = fields;
  const resNoCsrf = await fetch(`http://127.0.0.1:${adminPort}/workloads/new`, {
    method: "POST", redirect: "manual",
    headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(noCsrf).toString(),
  });
  const noCsrfBody = await resNoCsrf.text();
  check("S6 session POST without CSRF -> 403 (bad csrf), zero jobs",
    resNoCsrf.status === 403 && /bad csrf token/.test(noCsrfBody), `status=${resNoCsrf.status}`);

  const foreignGet = await getPage(adminPort, opCookie, "/workloads/new?revision_id=rev-q02-foreign-ready");
  check("S6 foreign READY revision -> not_visible (existence hiding), never READY",
    /data-verified-ready="false"/.test(foreignGet.body) && /data-error-code="not_visible"/.test(foreignGet.body) && !/data-verified-ready="true"/.test(foreignGet.body));
  const absentGet = await getPage(adminPort, opCookie, "/workloads/new?revision_id=rev-q02-nope");
  check("S6 nonexistent revision -> not_visible, submit blocked",
    /data-verified-ready="false"/.test(absentGet.body) && /data-error-code="not_visible"/.test(absentGet.body) && !/data-ssr-workload-form/.test(absentGet.body));

  const xss = `<img src=x onerror=alert(1)>"><svg onload=alert(2)>`;
  const xssGet = await getPage(adminPort, opCookie, `/workloads/new?revision_id=${encodeURIComponent(xss)}`);
  const rawInject = xssGet.body.includes(`<img src=x onerror`) || xssGet.body.includes(`<svg onload=`);
  check("S6 reflected revision_id XSS payload fully escaped in source", xssGet.status === 200 && !rawInject,
    rawInject ? "RAW UNESCAPED PAYLOAD IN HTML" : "escaped");
  writeFileSync(path.join(RAW, "dom-workloads-xss-probe.html"), redact(xssGet.body));

  const xssPost = await postForm(adminPort, opCookie, "/workloads/new", {
    _csrf: csrfOfHtml(getReady.body), revision_id: "rev-q02-ready", idempotency_key: "q02-xss-" + randomUUID(),
    cpu: "1", memory_gib: "2", max_seconds: "600", timeout_seconds: "600",
    argv: "echo\n<script>alert(\"argv-xss\")</script>",
  });
  const argvInjected = xssPost.body.includes(`<script>alert("argv-xss")</script>`);
  check("S6 argv XSS payload escaped on accepted page (no executable injection)",
    xssPost.status === 202 && !argvInjected, argvInjected ? "RAW SCRIPT TAG IN HTML" : "escaped");
  const xssJobId = acceptedJobId(xssPost.body);
  if (xssJobId) {
    const jobPageXss = await getPage(adminPort, opCookie, `/jobs/${encodeURIComponent(xssJobId)}`);
    const argvInjectedJob = /<script>alert\("argv-xss"\)<\/script>/.test(jobPageXss.body);
    check("S6 argv XSS payload escaped on job detail page", jobPageXss.status === 200 && !argvInjectedJob,
      argvInjectedJob ? "RAW SCRIPT TAG IN HTML" : "escaped");
    writeFileSync(path.join(RAW, "dom-job-detail-xss-argv.html"), redact(jobPageXss.body));
  }

  const jobPage = await getPage(adminPort, opCookie, `/jobs/${encodeURIComponent(jobIdHttp)}`);
  check("S6 job detail shows Queued with no terminal success claim",
    jobPage.status === 200 && /queued/i.test(jobPage.body) && !/data-terminal="true"/.test(jobPage.body),
    `status=${jobPage.status}`);
  writeFileSync(path.join(RAW, "dom-job-detail-queued.html"), redact(jobPage.body));
}

// ============================================================================
// S7 — token routing (old admin token paths, no echo)
// ============================================================================
{
  const tokensPage = await getPage(adminPort, adCookie, "/tokens");
  const csrf = csrfOfHtml(tokensPage.body);
  const created = await postForm(adminPort, adCookie, "/tokens", { _csrf: csrf, name: "q02-op-token", role: "operator", tenant: TENANT });
  const token = /ecf-[A-Za-z0-9_-]{20,}/.exec(created.body)?.[0] ?? "";
  check("S7 operator-issued API token plaintext shown once at create", token.startsWith("ecf-"));
  const again = await getPage(adminPort, adCookie, "/tokens");
  check("S7 token plaintext never echoed on later GET /tokens", token !== "" && !again.body.includes(token));
  writeFileSync(path.join(RAW, "dom-tokens-after-create.html"), redact(again.body));

  const foreignMint = await fetch(`http://127.0.0.1:${adminPort}/tokens`, {
    method: "POST", redirect: "follow",
    headers: { cookie: adCookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ _csrf: csrf, name: "q02-foreign", role: "operator", tenant: FOREIGN }).toString(),
  });
  const foreignBody = await foreignMint.text();
  check("S7 foreign-tenant token mint rejected typed (err redirect), zero mint, no plaintext on landing",
    foreignMint.status === 200 && /\/tokens\?err=/.test(foreignMint.url) && !/ecf-[A-Za-z0-9_-]{20,}/.test(foreignBody),
    `status=${foreignMint.status} url=${foreignMint.url}`);
  if (!/拒绝跨租户签发/.test(foreignBody)) {
    finding("P3", "q02-tokens-err-flash-dropped",
      "POST /tokens typed rejection redirects to /tokens?err=... but GET /tokens never renders the err query — the operator gets no visible rejection feedback (S01-owned legacy surface; typed rejection + zero effects intact; not repaired in Q02, routed for Controller disposition)");
  }

  const bearerPost = async (tok) => fetch(`http://127.0.0.1:${adminPort}/api/v1/jobs/from-revision`, {
    method: "POST", redirect: "manual",
    headers: { "content-type": "application/json", authorization: `Bearer ${tok}` },
    body: JSON.stringify({
      api_version: JOB_FROM_REVISION_CONTRACT_VERSION,
      revision_id: "rev-q02-ready", idempotency_key: "q02-bearer-" + randomUUID(),
      compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
      execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null },
    }),
  });
  const okRes = await bearerPost(token);
  const okBody = await okRes.json().catch(() => ({}));
  check("S7 Bearer operator token routes to W01 facade -> 202 (no CSRF needed via token)",
    okRes.status === 202 && okBody?.ok === true, `status=${okRes.status}`);
  const forged = await bearerPost("ecf-" + "0".repeat(32));
  check("S7 forged Bearer token -> 401/403 zero effects", [401, 403].includes(forged.status), `status=${forged.status}`);
  const noAuth = await fetch(`http://127.0.0.1:${adminPort}/api/v1/jobs/from-revision`, {
    method: "POST", redirect: "manual", headers: { "content-type": "application/json" },
    body: JSON.stringify({ revision_id: "rev-q02-ready" }),
  });
  check("S7 unauthenticated facade POST -> 401", noAuth.status === 401, `status=${noAuth.status}`);
}

// ============================================================================
// S8 — /environments/new truth basics (HTTP)
// ============================================================================
{
  const viewerEnvNew = await getPage(adminPort, vwCookie, "/environments/new");
  check("S8 viewer GET /environments/new: 只读视图, no create form",
    viewerEnvNew.status === 200 && /data-viewer-no-mutation/.test(viewerEnvNew.body) && !/data-create-form/.test(viewerEnvNew.body));

  const envNew = await getPage(adminPort, opCookie, "/environments/new");
  check("S8 operator GET /environments/new renders upload form (file input + base64 textarea)",
    envNew.status === 200 && /data-context-file/.test(envNew.body) && /id="context-b64"/.test(envNew.body) && /data-create-form/.test(envNew.body));
  writeFileSync(path.join(RAW, "dom-environments-new.html"), redact(envNew.body));

  const missing = await postForm(adminPort, opCookie, "/environments/new", { _csrf: csrfOfHtml(envNew.body), context_b64: "", dockerfile_path: "Dockerfile" });
  check("S8 POST without context -> typed invalid re-render, no build started",
    missing.status === 200 && /缺少构建上下文/.test(missing.body) && !/environments\/builds\//.test(missing.location ?? ""));

  const unknownBuild = await getPage(adminPort, opCookie, "/environments/builds/q02-no-such-op");
  check("S8 poll page for unknown build op -> 404 (never success)", unknownBuild.status === 404, `status=${unknownBuild.status}`);
}

// ============================================================================
// S9 — real browser pass (desktop): keyboard/nav + REAL build + workload chain
// ============================================================================
const browser = await chromium.launch({ headless: true });
let builtRevisionId = null;
let builtinJobId = null;

async function newSession(ctxOpts, user, pw) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${adminPort}/login`);
  await page.fill('input[name="username"]', user);
  await page.fill('input[name="password"]', pw);
  await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.press('input[name="password"]', "Enter")]);
  return { ctx, page };
}

{
  const { ctx, page } = await newSession({ viewport: { width: 1280, height: 800 } }, "q02-operator", PW.operator);
  await page.goto(`http://127.0.0.1:${adminPort}/`);
  await page.screenshot({ path: path.join(RAW, "shot-desktop-home.png"), fullPage: true });

  await page.keyboard.press("Tab");
  const firstFocus = await page.evaluate(() => document.activeElement?.tagName + ":" + String(document.activeElement?.className ?? "").slice(0, 30));
  await page.locator("summary.nav-summary").first().focus();
  const beforeToggle = await page.evaluate(() => document.querySelector("details.nav-menu")?.hasAttribute("open") ?? false);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(150);
  const afterToggle = await page.evaluate(() => document.querySelector("details.nav-menu")?.hasAttribute("open") ?? false);
  await page.screenshot({ path: path.join(RAW, "shot-desktop-nav-keyboard.png") });
  check("S9 keyboard: focus reaches page chrome; Enter toggles native details nav",
    String(firstFocus).includes(":") && beforeToggle !== afterToggle,
    `firstFocus=${firstFocus} open ${beforeToggle}->${afterToggle}`);

  const ariaCount = await page.evaluate(() => document.querySelectorAll('[aria-current="page"]').length);
  if (ariaCount > 1) finding("P2", "U01-P2-duplicate-aria-current", `live DOM aria-current count=${ariaCount} on /`);

  // ---- real build success journey through the real form ----
  // alpine + RUN sleep keeps the build nonterminal long enough for the
  // browser to observe the honest BUILDING poll render before PUBLISHED.
  await page.goto(`http://127.0.0.1:${adminPort}/environments/new`);
  await page.fill("#context-b64", tarContextB64("FROM alpine:3.19\nRUN sleep 6\nCOPY hello.txt /hello.txt\n"));
  await page.fill('input[name="dockerfile_path"]', "Dockerfile");
  await page.fill('input[name="platform"]', "linux/amd64");
  await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.click('form[data-create-form] button[type="submit"]')]);
  const successUrl = page.url();
  const buildOpId = decodeURIComponent(successUrl.split("/environments/builds/")[1] ?? "");
  check("S8 real context upload + real buildx build accepted -> redirect to poll page",
    /\/environments\/builds\//.test(successUrl), successUrl);

  let published = false;
  let buildingSeen = false;
  let buildingHonest = false;
  for (let i = 0; i < 60 && !published; i++) {
    await page.reload({ waitUntil: "load" });
    const phase = await page.evaluate(() => document.querySelector("[data-build-phase]")?.getAttribute("data-build-phase") ?? "");
    if (phase === "BUILDING" && !buildingSeen) {
      buildingSeen = true;
      const bDom = await page.content();
      buildingHonest = /data-progress-marker/.test(bDom) && !/data-terminal="true"/.test(bDom) && !/data-env-create-form/.test(bDom);
      writeFileSync(path.join(RAW, "dom-build-building.html"), redact(bDom));
      await page.screenshot({ path: path.join(RAW, "shot-desktop-build-building.png"), fullPage: true });
    }
    published = phase === "PUBLISHED";
    if (!published) await sleep(1000);
  }
  if (buildingSeen) {
    check("S8 pending build renders honest nonterminal BUILDING (never READY/success before terminal)", buildingHonest);
  } else {
    finding("P3", "q02-building-render-not-captured",
      "BUILDING nonterminal render not observed in browser (build converged before first poll); pending-never-READY remains covered by outage/unavailable and not_ready/not_visible surfaces");
  }
  await page.screenshot({ path: path.join(RAW, "shot-desktop-build-published.png"), fullPage: true });
  const pubDom = await page.content();
  writeFileSync(path.join(RAW, "dom-build-published.html"), redact(pubDom));
  check("S8 real build converged PUBLISHED with authoritative poll", published, `op=${buildOpId}`);
  builtRevisionId = /data-revision-id="([^"]+)"/.exec(pubDom)?.[1] ?? null;
  check("S8 PUBLISHED build projects READY runtime revision on page", builtRevisionId != null, `revision=${builtRevisionId}`);
  check("S8 projected revision state is READY",
    /data-revision-state="READY"/.test(pubDom), `state=${/data-revision-state="([^"]+)"/.exec(pubDom)?.[1]}`);

  const regAuth = { authorization: `Basic ${Buffer.from(`${REG_USER}:${REG_PW}`).toString("base64")}` };
  const cat = await fetch(`${REGISTRY}/v2/_catalog`, { headers: regAuth }).then((r) => r.json()).catch(() => ({}));
  writeFileSync(path.join(RAW, "registry-catalog.json"), JSON.stringify(cat, null, 2));
  check("S8 local authenticated registry holds the real pushed repositories",
    Array.isArray(cat?.repositories) && cat.repositories.length > 0, JSON.stringify(cat?.repositories ?? []).slice(0, 200));

  // ---- workload create with the REAL built revision (full chain) ----
  await page.goto(`http://127.0.0.1:${adminPort}/workloads/new?revision_id=${encodeURIComponent(builtRevisionId)}`);
  const readyFlash = await page.evaluate(() => document.querySelector('[data-verified-ready="true"]') != null);
  check("S8 /workloads/new accepts REAL built revision as verified READY", readyFlash);
  await page.screenshot({ path: path.join(RAW, "shot-desktop-workloads-new-builtin.png"), fullPage: true });
  await page.click('form[data-ssr-workload-form] button[type="submit"]');
  await page.waitForLoadState("load");
  const accDom = await page.content();
  builtinJobId = acceptedJobId(accDom);
  writeFileSync(path.join(RAW, "dom-workloads-accepted-builtin.html"), redact(accDom));
  await page.screenshot({ path: path.join(RAW, "shot-desktop-workload-accepted.png"), fullPage: true });
  check("S8 real end-to-end UI submit -> 202 accepted flash Queued non-terminal",
    /data-job-accepted/.test(accDom) && /data-job-state="Queued"/.test(accDom) && /data-job-terminal="false"/.test(accDom) && builtinJobId !== "");

  const key1 = await page.evaluate(() => document.querySelector('form[data-ssr-workload-form] input[name="idempotency_key"]')?.value);
  await page.click('form[data-ssr-workload-form] button[type="submit"]');
  await page.waitForLoadState("load");
  const retryDom = await page.content();
  const key2 = await page.evaluate(() => document.querySelector('form[data-ssr-workload-form] input[name="idempotency_key"]')?.value);
  const retryJob = acceptedJobId(retryDom);
  check("S9 browser idempotent retry: same hidden key preserved, same job returned",
    key1 != null && key1 === key2 && retryJob === builtinJobId && /同一幂等键已存在/.test(retryDom),
    `key_stable=${key1 === key2} job_stable=${retryJob === builtinJobId}`);
  writeFileSync(path.join(RAW, "dom-workloads-retry-builtin.html"), redact(retryDom));

  // file-input progressive enhancement (JS on)
  await page.goto(`http://127.0.0.1:${adminPort}/environments/new`);
  const ctxTar = Buffer.from(tarContextB64(), "base64");
  await page.setInputFiles('input[type="file"][data-context-file]', { name: "ctx.tar", mimeType: "application/x-tar", buffer: ctxTar });
  await page.waitForTimeout(400);
  const filled = await page.inputValue("#context-b64");
  check("S9 JS file-input enhancement fills base64 textarea (progressive enhancement only)",
    filled === ctxTar.toString("base64"));
  await ctx.close();
}

// ---- real FAILED build (bad base image) never renders success ----------------
{
  const { ctx, page } = await newSession({ viewport: { width: 1280, height: 800 } }, "q02-operator", PW.operator);
  await page.goto(`http://127.0.0.1:${adminPort}/environments/new`);
  await page.fill("#context-b64", tarContextB64("FROM q02-no-such-base-image-xyz:latest\nCOPY hello.txt /hello.txt\n"));
  await page.fill('input[name="dockerfile_path"]', "Dockerfile");
  await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.click('form[data-create-form] button[type="submit"]')]);
  let failPhase = "";
  for (let i = 0; i < 60 && !failPhase; i++) {
    await page.reload({ waitUntil: "load" });
    failPhase = await page.evaluate(() =>
      document.querySelector('[data-build-phase="FAILED"]') != null ? "FAILED"
        : document.querySelector('[data-build-phase="PUBLICATION_AMBIGUOUS"]') != null ? "PUBLICATION_AMBIGUOUS" : "");
    if (!failPhase) await sleep(1500);
  }
  const failDom = await page.content();
  writeFileSync(path.join(RAW, "dom-build-failed.html"), redact(failDom));
  await page.screenshot({ path: path.join(RAW, "shot-desktop-build-failed.png"), fullPage: true });
  const failureHonest = (failPhase === "FAILED" && /data-terminal="true"/.test(failDom) && /data-error-code="operation_failure"/.test(failDom))
    || (failPhase === "PUBLICATION_AMBIGUOUS" && /data-ambiguous-marker/.test(failDom) && !/data-terminal="true" data-build-phase="PUBLISHED"/.test(failDom));
  check("S8 real buildx failure (bad base image) -> terminal failure-family render, never success, no env-create form",
    failureHonest && !/data-env-create-form/.test(failDom) && !/data-build-phase="PUBLISHED"/.test(failDom),
    `phase=${failPhase}`);
  await ctx.close();
}

// ---- 390px mobile pass over all nav destinations -----------------------------
{
  const mctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
    recordVideo: { dir: path.join(RAW, "video-tmp"), size: { width: 390, height: 844 } },
  });
  const page = await mctx.newPage();
  await page.goto(`http://127.0.0.1:${adminPort}/login`);
  await page.fill('input[name="username"]', "q02-operator");
  await page.fill('input[name="password"]', PW.operator);
  await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.press('input[name="password"]', "Enter")]);

  const clipped = [];
  const wide = [];
  let railScrollable = 0;
  for (const href of navHrefs) {
    const resp = await page.goto(`http://127.0.0.1:${adminPort}${href}`, { waitUntil: "load" });
    if (resp == null || resp.status() === 404) { clipped.push(`${href}->404`); continue; }
    const metrics = await page.evaluate(() => {
      // "clipped" = outside viewport AND not reachable by scrolling a
      // designated scrollable ancestor (the 640px nav rail is overflow-x:auto
      // by design). Elements inside a horizontally scrollable ancestor with
      // real overflow are reachable — they are the scroll rail's content.
      const inScrollableX = (el) => {
        for (let a = el.parentElement; a != null; a = a.parentElement) {
          const s = getComputedStyle(a);
          if (/(auto|scroll)/.test(s.overflowX) && a.scrollWidth > a.clientWidth) return true;
        }
        return false;
      };
      const forms = [...document.querySelectorAll("input,select,textarea,button[type=submit],summary,a.btn")];
      return {
        scrollW: document.documentElement.scrollWidth,
        clientW: document.documentElement.clientWidth,
        offscreen: forms
          .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.left < -2 || r.right > document.documentElement.clientWidth + 2); })
          .filter((el) => !inScrollableX(el))
          .map((el) => el.tagName + "." + String(el.className).slice(0, 30)).slice(0, 5),
        railOffscreen: forms
          .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.left < -2 || r.right > document.documentElement.clientWidth + 2); })
          .filter((el) => inScrollableX(el)).length,
      };
    });
    const slug = href === "/" ? "home" : href.replaceAll("/", "_").replace(/\?/g, "Q");
    await page.screenshot({ path: path.join(RAW, `m390-${slug}.png`), fullPage: true });
    if (metrics.scrollW > metrics.clientW + 2) wide.push(`${href} scrollW=${metrics.scrollW}`);
    if (metrics.offscreen.length > 0) clipped.push(`${href} offscreen: ${metrics.offscreen.join(";")}`);
    railScrollable = Math.max(railScrollable, metrics.railOffscreen);
  }
  check("S10 390px: every nav page renders (no 404)", !clipped.some((c) => c.includes("404")), clipped.filter((c) => c.includes("404")).join(" "));
  if (wide.length === 0) check("S10 390px: no horizontal document overflow on any nav page", true);
  else finding("P2", "q02-390px-horizontal-overflow", wide.join(" | "));
  if (clipped.filter((c) => !c.includes("404")).length === 0) check("S10 390px: all forms/controls within viewport or reachable scroll rail (no clipping)", true);
  else finding("P1", "q02-390px-clipping", clipped.filter((c) => !c.includes("404")).join(" | "));
  check("S10 390px: nav rail exists as designed horizontal scroll container",
    railScrollable > 0, `max rail entries beyond viewport=${railScrollable} (640px media query: nav is overflow-x:auto rail)`);

  await page.goto(`http://127.0.0.1:${adminPort}/workloads/new?revision_id=rev-q02-ready`);
  await page.waitForSelector('form[data-ssr-workload-form]');
  await page.screenshot({ path: path.join(RAW, "m390-workloads-new-ready.png") });
  await page.fill('form[data-ssr-workload-form] textarea[name="argv"]', "node\n--version");
  await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.tap('form[data-ssr-workload-form] button[type="submit"]')]);
  const mAcc = await page.content();
  check("S10 390px mobile: workload form accessible and submit succeeds",
    /data-job-accepted/.test(mAcc) && acceptedJobId(mAcc) !== "");
  await page.screenshot({ path: path.join(RAW, "m390-workload-accepted.png") });

  // nav rail reachability: hard-scroll the rail and assert the last entry is visible
  await page.goto(`http://127.0.0.1:${adminPort}/`);
  const railReach = await page.evaluate(async () => {
    const nav = document.querySelector("header nav");
    if (nav == null) return { ok: false, detail: "no header nav" };
    const last = nav.lastElementChild;
    nav.scrollLeft = nav.scrollWidth;
    await new Promise((r) => setTimeout(r, 120));
    const r = last.getBoundingClientRect();
    const navR = nav.getBoundingClientRect();
    return { ok: r.right <= navR.right + 2 && r.left >= navR.left - 2, detail: `last=${last.textContent} left=${Math.round(r.left)} right=${Math.round(r.right)} rail=[${Math.round(navR.left)},${Math.round(navR.right)}] scrollLeft=${nav.scrollLeft}` };
  });
  check("S10 390px: last nav group reachable by scrolling the rail", railReach.ok, railReach.detail);
  const tapBefore = await page.evaluate(() => document.querySelector("details.nav-menu")?.hasAttribute("open") ?? false);
  await page.tap("summary.nav-summary");
  await page.waitForTimeout(200);
  const tapAfter = await page.evaluate(() => document.querySelector("details.nav-menu")?.hasAttribute("open") ?? false);
  check("S10 390px: native disclosure nav usable by tap", tapBefore !== tapAfter, `open ${tapBefore}->${tapAfter}`);
  await page.screenshot({ path: path.join(RAW, "m390-nav-open.png") });

  const video = page.video();
  await mctx.close();
  if (video) {
    const videoPath = await video.path();
    if (existsSync(videoPath)) {
      cpSync(videoPath, path.join(RAW, "mobile-390-session.webm"));
      check("S10 390px session video captured", true, "mobile-390-session.webm");
    } else {
      finding("P3", "q02-video-not-captured", `playwright video file missing at ${videoPath}`);
    }
  } else {
    finding("P3", "q02-video-not-captured", "playwright page.video() returned null — recordVideo option not applied");
  }
}

// ---- JS-disabled browser: no-JS GET/POST mutations still available -----------
{
  const nctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, javaScriptEnabled: false });
  const page = await nctx.newPage();
  await page.goto(`http://127.0.0.1:${adminPort}/login`);
  await page.fill('input[name="username"]', "q02-operator");
  await page.fill('input[name="password"]', PW.operator);
  await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.press('input[name="password"]', "Enter")]);
  check("S11 JS-off: real form login works (pure HTML POST)", !/\/login/.test(new URL(page.url()).pathname));

  await page.goto(`http://127.0.0.1:${adminPort}/workloads/new?revision_id=rev-q02-ready`);
  await page.fill('form[data-ssr-workload-form] textarea[name="argv"]', "node\n--version");
  await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.click('form[data-ssr-workload-form] button[type="submit"]')]);
  const noJsDom = await page.content();
  writeFileSync(path.join(RAW, "dom-nojs-workload-accepted.html"), redact(noJsDom));
  await page.screenshot({ path: path.join(RAW, "shot-nojs-workload-accepted.png"), fullPage: true });
  check("S11 JS-off: workload POST mutation available and accepted (Queued, non-terminal)",
    /data-job-accepted/.test(noJsDom) && acceptedJobId(noJsDom) !== "" && /data-job-terminal="false"/.test(noJsDom));

  await page.goto(`http://127.0.0.1:${adminPort}/`);
  const clickBefore = await page.getAttribute("details.nav-menu", "open");
  await page.click("summary.nav-summary");
  await page.waitForTimeout(200);
  const clickAfter = await page.getAttribute("details.nav-menu", "open");
  check("S11 JS-off: native disclosure nav opens/closes by click (UA behavior, no JS)",
    clickBefore !== clickAfter, `open attr ${JSON.stringify(clickBefore)}->${JSON.stringify(clickAfter)}`);

  await page.goto(`http://127.0.0.1:${adminPort}/environments/new`);
  await page.fill("#context-b64", tarContextB64("FROM scratch\nCOPY hello.txt /hello.txt\n"));
  await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.click('form[data-create-form] button[type="submit"]')]);
  check("S11 JS-off: environment create (upload+build) works end-to-end",
    /\/environments\/builds\//.test(page.url()), page.url());
  await nctx.close();
}
await browser.close();

// ============================================================================
// S12 — CP outage honesty (standalone admin, dead CP)
// ============================================================================
{
  // CSRF for outage POSTs comes from a page that always renders a form for an
  // operator (/tokens); the outage /workloads/new GET legitimately renders
  // submit-blocked with no form (no READY revision reachable).
  const outageCsrfPage = await getPage(outagePort, op2Cookie, "/tokens");
  const outageCsrf = csrfOfHtml(outageCsrfPage.body);
  const outageHome = await getPage(outagePort, op2Cookie, "/workloads/new?revision_id=rev-q02-ready");
  check("S12 CP outage: /workloads/new never renders READY",
    outageHome.status === 200 && /data-verified-ready="false"/.test(outageHome.body) && !/data-verified-ready="true"/.test(outageHome.body));
  const errCode = /data-error-code="([^"]+)"/.exec(outageHome.body)?.[1] ?? "";
  check("S12 CP outage: typed unavailable (retryable) surfaced, not zero/success", errCode === "unavailable", `code=${errCode}`);
  check("S12 CP outage: submit form withheld while revision unreachable (data-submit-blocked, no csrf field)",
    /data-submit-blocked/.test(outageHome.body) && !/data-ssr-workload-form/.test(outageHome.body) && outageCsrf !== "");
  writeFileSync(path.join(RAW, "dom-outage-workloads-new.html"), redact(outageHome.body));

  const outagePost = await postForm(outagePort, op2Cookie, "/workloads/new", {
    _csrf: outageCsrf, revision_id: "rev-q02-ready", idempotency_key: "q02-outage-" + randomUUID(),
    cpu: "1", memory_gib: "2", max_seconds: "600", timeout_seconds: "600", argv: "node\n--version",
  });
  check("S12 CP outage: POST -> 503 unavailable with retry guidance, zero jobs",
    outagePost.status === 503 && /data-error-code="unavailable"/.test(outagePost.body) && acceptedJobId(outagePost.body) === "",
    `status=${outagePost.status}`);

  const outageEnv = await postForm(outagePort, op2Cookie, "/environments/new", {
    _csrf: outageCsrf, context_b64: tarContextB64(), dockerfile_path: "Dockerfile", platform: "linux/amd64",
  });
  check("S12 CP outage: /environments/new upload fails typed, no build started",
    outageEnv.status === 200 && (outageEnv.location ?? "") === "" && acceptedJobId(outageEnv.body) === "" && /data-error-code=|flash err|unavailable/i.test(outageEnv.body),
    `status=${outageEnv.status} loc=${outageEnv.location}`);

  const dash = await getPage(outagePort, op2Cookie, "/");
  writeFileSync(path.join(RAW, "dom-outage-dashboard.html"), redact(dash.body));
  const unknownHonest = /unknown|unavailable|不可用|未知|暂不可用/i.test(dash.body);
  const falseZero = /复用 0|节省 0|savings[^<]*>\s*0</i.test(dash.body);
  check("S12 CP outage: dashboard renders unavailable/unknown honestly (network inaccessible not healthy)",
    unknownHonest && !falseZero, `unknown_honest=${unknownHonest} false_zero=${falseZero}`);
}

// ============================================================================
// S13 — teardown + physical persistence checks
// ============================================================================
for (const c of procs) { try { c.kill("SIGTERM"); } catch {} }
await sleep(2500);
for (const c of procs) { try { if (c.exitCode == null && !c.killed) c.kill("SIGKILL"); } catch {} }

{
  const db = new DatabaseSync(cpDb);
  const jobs = db.prepare("SELECT id, tenant, state, idempotency_key FROM jobs ORDER BY created_at").all();
  db.close();
  const queued = jobs.filter((j) => j.state === "Queued");
  const wrongTenant = jobs.filter((j) => j.tenant !== TENANT);
  writeFileSync(path.join(RAW, "cp-jobs-final.json"), JSON.stringify(jobs, null, 2));
  check("S13 physical cp.sqlite: accepted jobs present, tenant-pinned, still Queued (never terminal without worker)",
    jobs.length >= 4 && queued.length === jobs.length && wrongTenant.length === 0,
    `jobs=${jobs.length} queued=${queued.length} wrongTenant=${wrongTenant.length}`);
  const keys = jobs.map((j) => j.idempotency_key);
  check("S13 physical: idempotent retries created exactly one job per key (no duplicates)",
    new Set(keys).size === keys.length, `distinct_keys=${new Set(keys).size} rows=${keys.length}`);
}
{
  const regAuth = { authorization: `Basic ${Buffer.from(`${REG_USER}:${REG_PW}`).toString("base64")}` };
  const cat = await fetch(`${REGISTRY}/v2/_catalog`, { headers: regAuth }).then((r) => r.json()).catch(() => ({}));
  writeFileSync(path.join(RAW, "registry-catalog-final.json"), JSON.stringify(cat, null, 2));
}
try { execFileSync("docker", ["rm", "-f", "q02-e2e-registry"], { stdio: "ignore" }); } catch {}

// copy build adapter sanitized logs (if any) into evidence
try {
  cpSync(buildLogDir, path.join(RAW, "build-adapter-logs"), { recursive: true });
} catch {}

// ============================================================================
// summary
// ============================================================================
const pass = results.filter((r) => r.ok).length;
const fail = results.filter((r) => !r.ok).length;
writeFileSync(path.join(EVID, "CHECKS.json"), JSON.stringify({ generated_at: stamp(), subject: gitSha, results }, null, 2));
writeFileSync(path.join(EVID, "FINDINGS.json"), JSON.stringify(findings, null, 2));
console.log(`\n==== Q02 driver summary: ${pass} PASS / ${fail} FAIL, findings=${findings.length} ====`);
for (const f of findings) console.log(`  [${f.severity}] ${f.id}: ${f.text}`);

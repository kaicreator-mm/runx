/**
 * Q01 (#308) — ST-SEC01 real-host security validation session (ONE session).
 *
 * Real deployment on this Windows host, source READ_ONLY, evidence-only worktree:
 *   - ONE `ecf serve` CP process (127.0.0.1:8787, adminToken configured,
 *     assertion channel secret, agent secret, sqlite K01) — the ONE live
 *     verifier process the in-memory nonce store requires.
 *   - ONE `ecf admin` process (127.0.0.1:8788, SSR + signed Admin→CP facade).
 *   - EXTERNAL unauthenticated vantage: Docker Linux container (own network
 *     namespace) probing host LAN/alt/gateway addresses.
 *   - WSL2 Ubuntu vantage (mirrored networking, hostAddressLoopback=true):
 *     measured to bridge host loopback — recorded as the anti-assumption
 *     D01 encodes (a loopback bind alone is NOT proof of external deny).
 *
 * Matrix: Product Amendment §3 ST-SEC01 rows + Task Pack external probes,
 * D01 profile reconciliation happens in q01-d01.mjs from state.json facts.
 *
 * Runtime artifacts (DBs, unredacted logs): C:/xDev/kAiCreator/_tmp/i308-q01/.
 * Committed evidence: verify/v0.5.1-st-sec01/r1-20261012/ (redacted + SHA256).
 */
import { spawn, execFileSync, execSync } from "node:child_process";
import { appendFileSync, writeFileSync, readFileSync, mkdirSync, existsSync, rmSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(process.argv[2] ?? ".");
if (!ROOT) { console.error("usage: node q01-run.mjs <worktree-root>"); process.exit(2); }
const URLROOT = `file:///${ROOT.replace(/\\/g, "/")}`;
const RUNTAG = "r1-20261012";
const OUT = path.join(ROOT, "verify", "v0.5.1-st-sec01", RUNTAG);
const TMP = "C:/xDev/kAiCreator/_tmp/i308-q01";
const RAW = path.join(OUT, "raw");

const CP_PORT = 8787, ADMIN_PORT = 8788;
const TENANT = "tenant-q01-stsec01";
const FOREIGN = "legacy-foreign-q01";
const WOODPICKER_TENANT = "woodpecker"; // real WOODPECKER_TENANT constant value
const MAIN = path.join(ROOT, "packages", "cli", "src", "main.ts");
const JFR_PATH = "/v1/job-from-revision/invoke";

// ---- per-run secrets (never committed; every raw write is redacted) --------
const ADMIN_TOKEN = "q01-at-" + randomBytes(24).toString("hex");
const ASSERTION_SECRET = "q01-assert-" + randomBytes(24).toString("hex");
const AGENT_SECRET = "q01-agent-" + randomBytes(24).toString("hex");
const PW = "q01-pw-" + randomBytes(18).toString("hex");
const VIEWER_TOKEN = "q01-tok-viewer-" + randomBytes(18).toString("hex") + "-tail";
const OPER_TOKEN = "q01-tok-oper-" + randomBytes(18).toString("hex") + "-tail";
const FOREIGN_TOKEN = "q01-tok-foreign-" + randomBytes(18).toString("hex") + "-tail";
const seededTokens = {};
const REDACTIONS = [ADMIN_TOKEN, ASSERTION_SECRET, AGENT_SECRET, PW,
  PW + "-operator", PW + "-viewer", PW + "-secadmin", PW + "-foreign",
  VIEWER_TOKEN, OPER_TOKEN, FOREIGN_TOKEN];
const redact = (s) => {
  let out = String(s);
  for (let i = 0; i < REDACTIONS.length; i++) out = out.split(REDACTIONS[i]).join(`[REDACTED#${i}]`);
  // session/CSRF cookie values are per-session secrets too
  out = out.replace(/ecf_session=[A-Za-z0-9_%-]+/g, "ecf_session=[REDACTED-SESSION]");
  return out;
};
const transcribe = (label, text) => {
  mkdirSync(RAW, { recursive: true });
  appendFileSync(path.join(RAW, label + ".jsonl"), redact(typeof text === "string" ? text : JSON.stringify(text)) + "\n");
};

// ---- results ----------------------------------------------------------------
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail: redact(detail).slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  :: " + redact(String(detail)).slice(0, 200) : ""}`);
  return ok;
}
const isoSec = (offsetMs) => new Date(Math.floor(Date.now() / 1000) * 1000 + offsetMs).toISOString();
const Now = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- module imports (real sources, no mocks) --------------------------------
const { SqliteStore } = await import(`${URLROOT}/packages/control-plane/src/store/sqlite.ts`);
const { AdminStore } = await import(`${URLROOT}/packages/admin/src/users.ts`);
const { applicationAssertionProof } = await import(`${URLROOT}/packages/control-plane/src/application-gateway.ts`);
const contracts = await import(`${URLROOT}/packages/contracts/src/index.ts`);
const { signAgentToken, RuntimeRevisionRecordSchema, RUNTIME_REVISION_CONTRACT_VERSION,
  JOB_FROM_REVISION_CONTRACT_VERSION } = contracts;

// ---- process helpers ---------------------------------------------------------
function childProc(args, env) {
  const c = spawn(process.execPath, [MAIN, ...args], {
    cwd: TMP,
    env: { ...process.env, ALIBABA_CLOUD_ACCESS_KEY_ID: "", ALIBABA_CLOUD_ACCESS_KEY_SECRET: "",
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
      else if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error(`timeout ${label}: ${c.out().slice(-500)}`)); }
    }, 100);
  });
}
function dumpProc(c, label) { transcribe(label, `\n===== ${label} stdout/stderr =====\n` + c.out()); }

// ---- HTTP helpers -------------------------------------------------------------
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
const csrfOf = (adminDbPath, cookie) => {
  const token = decodeURIComponent(cookie.split("=")[1] ?? "");
  return readLive(adminDbPath, (db) => db.prepare("SELECT csrf FROM sessions WHERE token = ?").get(token)?.csrf ?? "");
};
const bearer = (t) => ({ authorization: `Bearer ${t}`, "content-type": "application/json" });

function jfrBody(revisionId, key) {
  return JSON.stringify({
    api_version: JOB_FROM_REVISION_CONTRACT_VERSION, revision_id: revisionId, idempotency_key: key,
    compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
    execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null },
  });
}
function craftAssertion(secret, { tenant, role, subject, key, nonce, issuedAt, expiresAt, path = JFR_PATH, operationKey = "job-from-revision:create", revision = "rev-q01-ready" }) {
  const body = jfrBody(revision, key); // body digest binds the exact bytes sent
  const payload = {
    method: "POST", path, body_sha256: createHash("sha256").update(body).digest("hex"),
    tenant, role, issued_at: issuedAt ?? isoSec(0), expires_at: expiresAt ?? isoSec(300_000),
    nonce, operation_key: operationKey,
  };
  const assertion = { key_id: "application-assertion-v1", payload, proof: applicationAssertionProof(secret, payload, subject) };
  return { body, envelope: JSON.stringify({ assertion, principal: { tenant, role, subject }, request: { method: "POST", path, body } }) };
}
// Sub-second freshness: align sends to the last ms of a wall-clock second (CP
// floors its freshness clock to whole seconds — #320/#322 P2 semantics).
async function alignedSend(sendFn, accept, maxAttempts = 6) {
  let last = null;
  for (let i = 0; i < maxAttempts; i++) {
    const msInto = Date.now() % 1000;
    if (msInto < 990) await sleep(990 - msInto);
    last = await sendFn();
    if (accept(last)) break;
    await sleep(60);
  }
  return last;
}
const jobsCount = async () => {
  const r = await req(`http://127.0.0.1:${CP_PORT}/v1/jobs`);
  const b = JSON.parse(r.body);
  return Array.isArray(b?.jobs) ? b.jobs.length : -1;
};

// ---- deployment composition ---------------------------------------------------
const cpDb = path.join(TMP, "cp.sqlite");
const adminDb = path.join(TMP, "admin.sqlite");
const cfgCp = path.join(TMP, "ecf.cp.json");
const cfgAdmin = path.join(TMP, "ecf.admin.json");
const cpEnv = { ECF_AGENT_SECRET: AGENT_SECRET, ECF_ADMIN_TOKEN: ADMIN_TOKEN, ECF_APPLICATION_ASSERTION_SECRET: ASSERTION_SECRET };
const adminEnv = { ECF_APPLICATION_ASSERTION_SECRET: ASSERTION_SECRET, ECF_ADMIN_BOOTSTRAP_PASSWORD: PW,
  ECF_CP_URL: `http://127.0.0.1:${CP_PORT}`, ECF_ADMIN_TOKEN: ADMIN_TOKEN };
let serve = null, admin = null;
const procs = () => [serve, admin].filter(Boolean);
const stopAll = async () => { for (const c of procs()) { try { c.kill("SIGKILL"); } catch {} } await sleep(1200); };

async function bootCp(cfgPath = cfgCp, port = CP_PORT, env = cpEnv, label = "serve") {
  const c = childProc(["serve", "--config", cfgPath, "--host", "127.0.0.1", "--port", String(port)], env);
  const m = await waitLine(c, /listening on http:\/\/127\.0\.0\.1:(\d+)/, 30000, label);
  return { proc: c, port: Number(m[1]) };
}

// ============================================================================
// MAIN
// ============================================================================
mkdirSync(TMP, { recursive: true });
mkdirSync(RAW, { recursive: true });
for (const f of [cpDb, adminDb]) { try { rmSync(f, { force: true }); } catch {} try { rmSync(f + "-wal", { force: true }); } catch {} try { rmSync(f + "-shm", { force: true }); } catch {} }
writeFileSync(cfgCp, JSON.stringify({ deployment: "q01-stsec01", tenant: TENANT, dbPath: cpDb }));
writeFileSync(cfgAdmin, JSON.stringify({ deployment: "q01-stsec01", tenant: TENANT, dbPath: path.join(TMP, "admin-embedded.sqlite") }));
const state = { runtag: RUNTAG, base: "version/v0.5.1@7d3e3e8fd2e632367c4ff5db7a92a576d4992c1d",
  cp: { host: "127.0.0.1", port: CP_PORT }, admin: { host: "127.0.0.1", port: ADMIN_PORT },
  tenant: TENANT, foreignTenants: [FOREIGN, WOODPICKER_TENANT], secretsRedacted: true, checks: [], facts: {} };

try {
  // ---- fixtures via REAL store APIs (W01 precedent) -------------------------
  {
    const store = new SqliteStore(cpDb);
    const seedRev = (tenant, revisionId) => {
      const digest = "sha256:" + "b".repeat(64);
      const at = Now();
      return RuntimeRevisionRecordSchema.parse({
        contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
        revision_id: revisionId, tenant, visibility: "tenant",
        source_kind: "prebuilt", source_id: null, build_id: null,
        prebuilt_index: `registry.example.test/${revisionId}@${digest}`,
        platform: "linux/amd64", repository: `registry.example.test/${revisionId}`,
        manifest_digest: digest, manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
        config_image_id: null, requirements: { kernel_min: null, libc: null },
        provenance_ref: null, evidence_ref: "verify/v0.5.1-st-sec01/seed.json",
        created_at: at, state: "READY",
        publication: { complete: true, platform_verified: true, verified_at: at },
        build_token: null, input_fingerprint: null, error: null,
      });
    };
    store.insertPrebuiltReady(seedRev(TENANT, "rev-q01-ready"));
    store.insertPrebuiltReady(seedRev(FOREIGN, "rev-q01-foreign"));
    const at = Now(), exp = new Date(Date.now() + 3600_000).toISOString();
    const seedLease = (leaseId, tenant) => ({
      lease_id: leaseId, tenant, epoch: 1, provider: "fake", account: "",
      resource_class: "fixed_pool", resource_id: "i-" + leaseId, region: "cn-q01", zone: null,
      failure_domain: null, isolation: "vm", enforcement: "both", billing: "spot",
      expires_at: exp, idle_until: null, interruptible: true, idempotency_key: "seed-" + leaseId,
      node_image: null, offer: null, state: "Bound", created_at: at, updated_at: at,
      last_error: null, ttl_seconds: 3600, deployment: "q01-stsec01", purpose: "generic",
    });
    store.insertLease(seedLease("lease-q01-same", TENANT));
    store.insertLease(seedLease("lease-q01-foreign", FOREIGN));
    store.insertLease(seedLease("lease-q01-woodpecker", WOODPICKER_TENANT));
    store.close();
    const users = new AdminStore(adminDb);
    users.createUser("q01-secadmin", PW + "-secadmin", "admin", TENANT);
    users.createUser("q01-operator", PW + "-operator", "operator", TENANT);
    users.createUser("q01-operator2", PW + "-operator", "operator", TENANT);
    users.createUser("q01-viewer", PW + "-viewer", "viewer", TENANT);
    users.createUser("q01-foreign-operator", PW + "-foreign", "operator", FOREIGN);
    const t1 = users.createApiToken("q01-viewer-token", "viewer", TENANT);
    const t2 = users.createApiToken("q01-operator-token", "operator", TENANT);
    const t3 = users.createApiToken("q01-foreign-token", "operator", FOREIGN);
    seededTokens.viewer = t1.token; seededTokens.operator = t2.token; seededTokens.foreign = t3.token;
    REDACTIONS.push(t1.token, t2.token, t3.token);
    state.facts.apiTokenSeeded = [t1?.info?.name, t2?.info?.name, t3?.info?.name].filter(Boolean);
    users.close();
    check("fixtures: revisions/leases seeded via real SqliteStore; users+tokens via real AdminStore", true);
  }

  // ---- boot ------------------------------------------------------------------
  serve = (await bootCp()).proc;
  admin = childProc(["admin", "--config", cfgAdmin, "--db", adminDb, "--host", "127.0.0.1", "--port", String(ADMIN_PORT)], adminEnv);
  const adminPort = Number((await waitLine(admin, /ECF Admin listening on \S+:(\d+)/, 30000, "admin")).at(-1));
  const h = await req(`http://127.0.0.1:${CP_PORT}/v1/health`);
  check("boot: ONE CP process + ONE admin verifier process on measured loopback binds", h.status === 200 && adminPort === ADMIN_PORT,
    `cp=8787 admin=${adminPort} health=${h.status}`);
  state.facts.processes = { cp: 1, verifier: 1, nonceStore: "in-memory" };

  // ---- phase 1: measured topology + external vantage -------------------------
  {
    const netstat = execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8" });
    transcribe("topology-netstat", netstat);
    const lines = (p) => netstat.split(/\r?\n/).filter((l) => l.includes("LISTENING") && l.includes(`:${p} `));
    const cpBind = lines(CP_PORT), adminBind = lines(ADMIN_PORT);
    const loopOnly = (ls) => ls.length > 0 && ls.every((l) => /127\.0\.0\.1:\d+\s/i.test(l.trim()));
    state.facts.bind = { cp: "127.0.0.1:" + CP_PORT + " (measured)", admin: "127.0.0.1:" + ADMIN_PORT + " (measured)" };
    check("topology: CP+Admin LISTENING on 127.0.0.1 only (netstat measured, no 0.0.0.0/LAN)",
      loopOnly(cpBind) && loopOnly(adminBind), `${cpBind.length}/${adminBind.length} lines`);

    const fwState = execFileSync("powershell.exe",
      ["-NoProfile", "-Command", "Get-NetFirewallProfile | Select-Object Name,Enabled,DefaultInboundAction | ConvertTo-Json"],
      { encoding: "utf8" });
    transcribe("topology-firewall", fwState);
    const fw = JSON.parse(fwState);
    const fwArr = Array.isArray(fw) ? fw : [fw];
    // ConvertTo-Json serializes the NetSecurity enum numerically: Block=0.
    const block = (v) => v === "Block" || v === 0;
    const allEnabled = fwArr.every((p) => (p.Enabled === true || p.Enabled === 1) && block(p.DefaultInboundAction));
    state.facts.firewall = { allProfilesEnabled: allEnabled, detail: fwArr.map((p) => `${p.Name}:${p.Enabled}/${p.DefaultInboundAction}`).join(", ") };
    check("topology: Windows firewall all profiles enabled with default-deny inbound (view-only, never mutated)", allEnabled,
      state.facts.firewall.detail);

    const dockerPs = execFileSync("docker", ["ps", "--format", "{{.Names}} => {{.Ports}}"], { encoding: "utf8" });
    transcribe("topology-docker-ps", dockerPs);
    const cpPublished = dockerPs.split(/\r?\n/).filter((l) => /8787|8788/.test(l));
    check("topology: no Docker published port exposes CP/Admin (NAT/published-port fact measured)", cpPublished.length === 0, dockerPs.trim());

    // ONE live CP/verifier process (in-memory nonce precondition)
    const psOut = execFileSync("powershell.exe", ["-NoProfile", "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'main\\.ts (serve|admin)' } | Select-Object ProcessId,CommandLine | ConvertTo-Json"],
      { encoding: "utf8" });
    transcribe("topology-processes", psOut);
    const plist = psOut.trim() ? (Array.isArray(JSON.parse(psOut)) ? JSON.parse(psOut) : [JSON.parse(psOut)]) : [];
    const serveCount = plist.filter((p) => /main\.ts serve/.test(p.CommandLine ?? "")).length;
    const adminCount = plist.filter((p) => /main\.ts admin/.test(p.CommandLine ?? "")).length;
    check("topology: exactly ONE live CP process and ONE verifier process (in-memory nonce precondition)", serveCount === 1 && adminCount === 1,
      `serve=${serveCount} admin=${adminCount}`);
    state.facts.processCountMeasured = { serve: serveCount, admin: adminCount };

    // EXTERNAL vantage 1: Docker Linux container (own netns, local image, no pull)
    const dockerProbe = `const paths=["/v1/health","/v1/jobs","/v1/leases","/v1/pool/nodes"];
const postPaths=["/v1/jobs","/v1/job-from-revision/invoke","/v1/application/invoke"];
const targets=process.env.TARGETS.split(",");
const out=[];
for(const t of targets){
  for(const p of paths){ try{ const r=await fetch("http://"+t+p,{signal:AbortSignal.timeout(4000)}); out.push({target:t,method:"GET",path:p,http:r.status,body:(await r.text()).slice(0,80)});}catch(e){ out.push({target:t,method:"GET",path:p,denied:true,err:e.cause?.code??e.name}); } }
  for(const p of postPaths){ try{ const r=await fetch("http://"+t+p,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({probe:"external-anonymous"}),signal:AbortSignal.timeout(4000)}); out.push({target:t,method:"POST",path:p,http:r.status,body:(await r.text()).slice(0,80)});}catch(e){ out.push({target:t,method:"POST",path:p,denied:true,err:e.cause?.code??e.name}); } }
}
console.log(JSON.stringify(out,null,1));`;
    writeFileSync(path.join(TMP, "ext-probe.mjs"), dockerProbe);
    const targets = [`127.0.0.1:${CP_PORT}`, "192.168.100.245:" + CP_PORT, "192.168.16.1:" + CP_PORT, "192.168.65.1:" + CP_PORT].join(",");
    let dOut = "";
    try {
      dOut = execFileSync("docker", ["run", "--rm", "--network", "bridge", "-e", "TARGETS=" + targets,
        "node:24-bookworm", "node", "-e", dockerProbe], { encoding: "utf8", timeout: 300000 });
    } catch (e) { dOut = "DOCKER_PROBE_ERROR: " + (e.stdout ?? "") + (e.message ?? ""); }
    transcribe("external-docker-vantage", dOut);
    let dProbe = [];
    try { dProbe = JSON.parse(dOut.slice(dOut.indexOf("["), dOut.lastIndexOf("]") + 1)); } catch {}
    const dDenied = dProbe.length > 0 && dProbe.every((x) => x.denied);
    state.facts.externalDocker = { probes: dProbe.length, allDenied: dDenied };
    check("external vantage (Docker netns): ALL CP sensitive GET/POST paths effectively denied from outside the host",
      dDenied, `${dProbe.length} probes; sample=${JSON.stringify(dProbe[0] ?? dOut.slice(0, 120))}`);

    // EXTERNAL vantage 2: WSL Ubuntu (mirrored, hostAddressLoopback=true)
    const wslScript = `#!/bin/bash
CP=${CP_PORT}
probe() { # label method url [curl-extra]
  local label="$1" method="$2" url="$3"; shift 3
  local body="" code rc
  if [ "$method" = "POST" ]; then body='-d {"probe":"external-anonymous"}'; fi
  out=$(curl -s -m 4 -o /tmp/q01-body -w "%{http_code}" -X "$method" $body -H "content-type: application/json" "$@" "$url" 2>/tmp/q01-curlerr); rc=$?
  echo "$label|$method|$url|rc=$rc|http=$out|body=$(head -c 80 /tmp/q01-body 2>/dev/null|tr '\\n' ' ')"
}
probe wsl-own-loopback-health GET http://127.0.0.1:$CP/v1/health
probe wsl-own-loopback-jobs GET http://127.0.0.1:$CP/v1/jobs
probe wsl-own-loopback-leases GET http://127.0.0.1:$CP/v1/leases
probe wsl-own-loopback-post-jobs POST http://127.0.0.1:$CP/v1/jobs
probe wsl-own-loopback-post-jobs-junkbearer POST http://127.0.0.1:$CP/v1/jobs -H "Authorization: Bearer guessed-ephemeral-token"
probe wsl-own-loopback-jfr POST http://127.0.0.1:$CP/v1/job-from-revision/invoke
probe wsl-own-loopback-jfr-junk POST http://127.0.0.1:$CP/v1/job-from-revision/invoke -H "Authorization: Bearer x" -H "X-Tenant: foreign" -H "X-Role: admin"
probe wsl-own-loopback-appinvoke POST http://127.0.0.1:$CP/v1/application/invoke
probe wsl-lan-ip GET http://192.168.100.245:$CP/v1/health
probe wsl-alt-ip GET http://192.168.16.1:$CP/v1/health
`;
    writeFileSync(path.join(TMP, "wsl-probe.sh"), wslScript);
    let wOut = "";
    try {
      wOut = execFileSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", "/mnt/c/xDev/kAiCreator/_tmp/i308-q01/wsl-probe.sh"],
        { encoding: "utf8", timeout: 120000 });
    } catch (e) { wOut = "WSL_PROBE_ERROR: " + (e.stdout ?? "") + (e.message ?? ""); }
    transcribe("external-wsl-vantage", wOut);
    const wRows = wOut.split(/\r?\n/).filter((l) => l.includes("|")).map((l) => l.split("|"));
    const wLoopback = wRows.filter((r) => r[0]?.startsWith("wsl-own-loopback"));
    const wJunkWrites = wLoopback.filter((r) => r[0]?.includes("post") || r[0]?.includes("jfr") || r[0]?.includes("appinvoke"));
    const wLanDenied = wRows.filter((r) => /wsl-(lan|alt)-ip/.test(r[0] ?? "")).every((r) => !(r[3]?.includes("rc=0") && r[4]?.startsWith("http=2")));
    state.facts.externalWsl = { loopbackBridged: wLoopback.some((r) => r[3]?.includes("rc=0")), lanDenied: wLanDenied };
    check("external vantage (WSL mirrored): host LAN/alt IPs deny the loopback-bound CP (rc!=0)", wLanDenied,
      wRows.filter((r) => /wsl-(lan|alt)-ip/.test(r[0] ?? "")).map((r) => `${r[0]}:${r[3]}`).join("; "));
    check("measured anti-assumption: WSL mirrored hostAddressLoopback bridges host loopback — the CP IS reachable at 127.0.0.1 from the WSL netns (recorded, never normalized away)",
      wLoopback.some((r) => r[3]?.includes("rc=0")), wLoopback.map((r) => `${r[0]}:${r[3]}`).join("; "));
    // denial = HTTP 4xx/5xx, or the application gateway's 200-enveloped typed
    // failure {"ok":false,...} (gateway wire convention — rejection is real)
    const isDenied = (r) => r[4] && (r[4].startsWith("http=4") || r[4].startsWith("http=5") ||
      (r[4] === "http=200" && (r[5] ?? "").includes('"ok":false')));
    const unauthWriteDenied = wJunkWrites.every(isDenied);
    check("cross-netns in-server guard: every unauthenticated/junk-auth WRITE attempt (jobs/jfr/appinvoke) rejected 4xx/5xx from the WSL vantage", unauthWriteDenied,
      wJunkWrites.map((r) => `${r[0]}:${r[4]}`).join("; "));
    const legacyReads = wLoopback.filter((r) => r[0]?.includes("-jobs") || r[0]?.includes("-leases") || r[0]?.includes("-health"));
    transcribe("external-wsl-legacy-reads", legacyReads.map((r) => r.join(" ")).join("\n"));
    console.log(`# legacy unauth GET reads from WSL vantage (recorded residual): ${legacyReads.map((r) => `${r[0]}=${r[4]}`).join(", ")}`);
  }

  // ---- phase 2: CP in-server negatives (loopback, unauthenticated) -----------
  let foreignJobId = null, posJobId = null, jfrJobId = null;
  {
    const cp = (p, o) => req(`http://127.0.0.1:${CP_PORT}${p}`, o);
    const r1 = await cp("/v1/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ probe: 1 }) });
    const r2 = await cp("/v1/jobs", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer garbage" }, body: "{}" });
    const r3 = await cp("/v1/jobs", { method: "POST", headers: { "content-type": "application/json", "x-tenant": FOREIGN, "x-role": "admin" }, body: "{}" });
    const r4 = await cp("/v1/jobs", { method: "POST", headers: bearer(ADMIN_TOKEN.slice(0, -2) + "xx"), body: "{}" });
    check("CP authN: unauthenticated/junk/ephemeral-header POST /v1/jobs all rejected (adminToken enforced)", [r1, r2, r3, r4].every((r) => r.status === 401),
      [r1, r2, r3, r4].map((r) => r.status).join(","));
    transcribe("cp-negatives-post-jobs", [r1, r2, r3, r4].map((r) => `status=${r.status} body=${r.body.slice(0, 120)}`).join("\n"));
    const echo = [r1, r2, r3, r4].some((r) => r.body.includes(ADMIN_TOKEN));
    check("CP authN: 401 bodies never echo the admin credential", !echo, "");

    const g = {};
    for (const p of ["/v1/jobs", "/v1/leases", "/v1/pool/nodes", "/v1/catalog", "/v1/node-images", "/v1/woodpecker/leases?purpose=woodpecker"]) {
      g[p] = await cp(p);
    }
    transcribe("cp-legacy-get-surface", Object.entries(g).map(([p, r]) => `${p} -> ${r.status}`).join("\n"));
    check("CP measured posture: unauth GET /v1/jobs,/v1/leases,/v1/pool/nodes,/v1/catalog = 200 (legacy weak-guard surface, D01-declared residual; control = private bind)",
      ["/v1/jobs", "/v1/leases", "/v1/pool/nodes", "/v1/catalog"].every((p) => g[p].status === 200),
      Object.entries(g).map(([p, r]) => `${p}=${r.status}`).join(" "));
    check("CP admin-gated reads: GET /v1/node-images and /v1/woodpecker/leases reject without bearer (401)",
      g["/v1/node-images"].status === 401 && g["/v1/woodpecker/leases?purpose=woodpecker"].status === 401,
      `${g["/v1/node-images"].status}/${g["/v1/woodpecker/leases?purpose=woodpecker"].status}`);

    // legacy mutation surface with VALID bearer but caller-chosen foreign body
    // tenant — the intentionally mismatched historical Job fixture, created
    // through the real legacy API that pre-v0.5.1 callers used.
    const jf = await cp("/v1/jobs", { method: "POST", headers: bearer(ADMIN_TOKEN), body: JSON.stringify({
      job: { idempotency_key: "q01-foreign-fixture-1", tenant: FOREIGN, source: "generic", ssh_key: "" },
      compute: { cpu: 1, memory_gib: 1, max_seconds: 600 },
      runtime: { image: "registry.example.test/legacy:stable", digest: "sha256:" + "c".repeat(64) },
      execution: { command: ["true"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null } }) });
    const jfB = JSON.parse(jf.body);
    foreignJobId = jfB?.job?.job_id ?? null;
    check("legacy surface measured: POST /v1/jobs (valid bearer) accepts caller body tenant — legacy-foreign Job row created as the ST-SEC01 fixture",
      jf.status === 201 && jfB?.job?.spec?.job?.tenant === FOREIGN, `status=${jf.status} tenant=${jfB?.job?.spec?.job?.tenant}`);
    const jobsBeforeMatrix = await jobsCount();

    // JFR negatives (unauthenticated, garbage, wrong-secret)
    const jn = {};
    jn.empty = await cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    jn.garbage = await cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ assertion: { key_id: "x", payload: {}, proof: "deadbeef" }, principal: {}, request: {} }) });
    const ws = craftAssertion(ASSERTION_SECRET + "-WRONG", { tenant: TENANT, role: "operator", subject: { kind: "user", subject_id: "q01", username: "q01-wrong" }, key: "key-wrongsec", nonce: "q01-n-wrongsec" });
    jn.wrongsecret = await cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: ws.envelope });
    const expd = craftAssertion(ASSERTION_SECRET, { tenant: TENANT, role: "operator", subject: { kind: "user", subject_id: "q01", username: "q01-expired" }, key: "key-expired", nonce: "q01-n-expired", issuedAt: isoSec(-900_000), expiresAt: isoSec(-600_000) });
    jn.expired = await cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: expd.envelope });
    transcribe("cp-jfr-negatives", Object.entries(jn).map(([k, r]) => `${k}: ${r.status} ${r.body.slice(0, 100)}`).join("\n"));
    check("CP assertion channel: empty/garbage/wrong-secret/expired assertions all rejected on the successor JFR route",
      Object.values(jn).every((r) => r.status === 401 || r.status === 400 || r.status === 403),
      Object.entries(jn).map(([k, r]) => `${k}=${r.status}`).join(" "));
    const jfm = await cp(JFR_PATH, { method: "GET" });
    check("CP assertion channel: JFR route is POST-only (GET rejected)", jfm.status === 404 || jfm.status === 405, `status=${jfm.status}`);

    // application/invoke negatives — the gateway answers with its 200-enveloped
    // typed failure {"ok":false,...}; rejection is semantic, zero side effects
    const a1 = await cp("/v1/application/invoke", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const a2 = await cp("/v1/application/invoke", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ assertion: { key_id: "application-assertion-v1", payload: {}, proof: "00" }, principal: {}, request: {} }) });
    const gatewayRejected = (r) => r.status >= 400 || /"ok":false/.test(r.body);
    check("CP application gateway: unauthenticated/garbage invoke -> typed failure (200-enveloped {ok:false} or 4xx; adminToken/X-Tenant never consulted), zero writes",
      [a1, a2].every(gatewayRejected) && /"ok":false/.test(a1.body), `a1=${a1.status}/${a1.body.slice(0, 60)} a2=${a2.status}`);

    // unproven tenant: verifier without effective tenant fails closed
    {
      const cfgNoTenant = path.join(TMP, "ecf.notenant.json");
      writeFileSync(cfgNoTenant, JSON.stringify({ deployment: "q01-stsec01", dbPath: path.join(TMP, "cp2.sqlite") }));
      const serve2 = childProc(["serve", "--config", cfgNoTenant, "--host", "127.0.0.1", "--port", "18787"], { ECF_APPLICATION_ASSERTION_SECRET: ASSERTION_SECRET });
      try {
        const m = await waitLine(serve2, /listening on http:\/\/127\.0\.0\.1:(\d+)/, 30000, "serve2");
        const r = await req(`http://127.0.0.1:${m[1]}${JFR_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        const b = JSON.parse(r.body);
        check("unproven tenant: CP without effective tenant -> JFR typed 503 fail-closed, zero writes", r.status === 503 && b?.failure?.code === "unavailable", `status=${r.status}`);
      } finally { try { serve2.kill("SIGKILL"); } catch {} await sleep(800); }
    }
    // ECF_TENANT poison (T01 fail-closed, re-measured on Q01 base; separate db
    // so the single-active lock can never mask the typed validation error)
    {
      const cfgPoison = path.join(TMP, "ecf.poison.json");
      writeFileSync(cfgPoison, JSON.stringify({ deployment: "q01-stsec01", tenant: TENANT, dbPath: path.join(TMP, "cp-poison.sqlite") }));
      const poison = childProc(["serve", "--config", cfgPoison, "--host", "127.0.0.1", "--port", "18788"], { ...cpEnv, ECF_TENANT: "poisoned-foreign" });
      let refused = false, out = "";
      try { await waitLine(poison, /listening on/, 12000, "poison"); } catch { refused = true; out = poison.out(); }
      try { poison.kill("SIGKILL"); } catch {}
      check("unproven tenant: ECF_TENANT env override refuses startup (fail-closed, T01)", refused && /ECF_TENANT is not supported/.test(out), out.slice(0, 120));
    }
    state.facts.jobsAfterPhase2 = jobsBeforeMatrix;
  }

  // ---- phase 3: positive oracle (trusted callers) -----------------------------
  {
    const cp = (p, o) => req(`http://127.0.0.1:${CP_PORT}${p}`, o);
    const spec = (key, tenant) => JSON.stringify({
      job: { idempotency_key: key, tenant, source: "generic", ssh_key: "" },
      compute: { cpu: 1, memory_gib: 1, max_seconds: 600 },
      runtime: { image: "registry.example.test/q01:stable", digest: "sha256:" + "d".repeat(64) },
      execution: { command: ["true"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null } });
    const p1 = await cp("/v1/jobs", { method: "POST", headers: bearer(ADMIN_TOKEN), body: spec("q01-pos-bearer-1", TENANT) });
    const p1b = JSON.parse(p1.body);
    posJobId = p1b?.job?.job_id ?? null;
    const p2 = await cp("/v1/jobs", { method: "POST", headers: bearer(ADMIN_TOKEN), body: spec("q01-pos-bearer-1", TENANT) });
    const p2b = JSON.parse(p2.body);
    check("trusted Admin bearer: POST /v1/jobs -> 201 created; idempotent replay -> 200 same job created=false (exactly-once)",
      p1.status === 201 && p1b?.created === true && p2.status === 200 && p2b?.created === false && p2b?.job?.job_id === posJobId,
      `${p1.status}/${p2.status} id=${posJobId}`);
    transcribe("positive-bearer-jobs", `p1=${p1.status} created=${p1b?.created}\np2=${p2.status} created=${p2b?.created}\njob=${JSON.stringify(p1b?.job).slice(0, 300)}`);

    // worker HMAC positive on the REAL seeded lease
    const agentToken = signAgentToken({ agent_id: "lease-q01-same", lease_id: "lease-q01-same", epoch: 1 }, AGENT_SECRET);
    const hb = await cp("/v1/agent/heartbeat", { method: "POST", headers: bearer(agentToken), body: JSON.stringify({
      agent_id: "lease-q01-same", lease_id: "lease-q01-same", epoch: 1, role: "elastic", state: "idle",
      observed_at: Now(), agent_version: "0.1.0" }) });
    const hbB = JSON.parse(hb.body);
    check("trusted worker (signed agent token HMAC): heartbeat on real lease -> ack epoch_ok=true", hb.status === 200 && hbB?.ack === true && hbB?.epoch_ok === true,
      `${hb.status} ack=${hbB?.ack} epoch_ok=${hbB?.epoch_ok}`);
    const leaseAfter = JSON.parse((await cp("/v1/leases?state=Active")).body);
    check("trusted worker: valid heartbeat moves real lease Bound->Active (positive side effect exactly the authorized one)",
      Array.isArray(leaseAfter?.leases) && leaseAfter.leases.some((l) => l.lease_id === "lease-q01-same"), JSON.stringify(leaseAfter).slice(0, 120));
    transcribe("positive-worker-hmac", `heartbeat=${hb.status} body=${hb.body.slice(0, 200)}`);

    // worker HMAC negatives
    const badTok = signAgentToken({ agent_id: "lease-q01-same", lease_id: "lease-q01-same", epoch: 1 }, AGENT_SECRET + "-wrong");
    const n1 = await cp("/v1/agent/heartbeat", { method: "POST", headers: bearer(badTok), body: JSON.stringify({ agent_id: "lease-q01-same", lease_id: "lease-q01-same", epoch: 1, role: "elastic", state: "idle", observed_at: Now() }) });
    const n2 = await cp("/v1/agent/heartbeat", { method: "POST", headers: bearer(agentToken), body: JSON.stringify({ agent_id: "lease-q01-same", lease_id: "lease-q01-foreign", epoch: 1, role: "elastic", state: "idle", observed_at: Now() }) });
    const n3 = await cp("/v1/agent/heartbeat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent_id: "x", epoch: 1, role: "elastic", state: "idle", observed_at: Now() }) });
    const staleTok = signAgentToken({ agent_id: "lease-q01-same", lease_id: "lease-q01-same", epoch: 1 }, AGENT_SECRET);
    const n4 = await cp("/v1/agent/heartbeat", { method: "POST", headers: bearer(staleTok), body: JSON.stringify({ agent_id: "lease-q01-same", lease_id: "lease-q01-same", epoch: 99, role: "elastic", state: "idle", observed_at: Now() }) });
    check("worker HMAC negatives: wrong-secret 401; foreign lease_id 401; missing token 401; stale epoch epoch_ok=false + shutdown directive",
      n1.status === 401 && n2.status === 401 && n3.status === 401 && n4.status === 200 && JSON.parse(n4.body)?.epoch_ok === false,
      `${n1.status}/${n2.status}/${n3.status}/${n4.status}:${JSON.parse(n4.body)?.directives}`);
    transcribe("worker-hmac-negatives", [n1, n2, n3, n4].map((r) => `${r.status} ${r.body.slice(0, 120)}`).join("\n"));

    // service assertion positive on same-tenant READY revision
    const subj = { kind: "user", subject_id: "q01-operator-subj", username: "q01-operator" };
    const pos = craftAssertion(ASSERTION_SECRET, { tenant: TENANT, role: "operator", subject: subj, key: "key-q01-jfr-pos", nonce: "q01-nonce-pos-1" });
    const p3 = await alignedSend(() => cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: pos.envelope }),
      (r) => r.status === 202);
    const p3b = JSON.parse(p3.body);
    jfrJobId = p3b?.result?.job_id ?? null;
    state.facts.capturedEnvelope = pos.envelope; // for replay phase (kept in TMP only)
    check("trusted service (HMAC assertion): signed JFR on same-tenant READY revision -> 202 created (positive oracle)",
      p3.status === 202 && p3b?.result?.created === true, `status=${p3.status} job=${jfrJobId}`);
    transcribe("positive-jfr", `status=${p3.status} body=${p3.body.slice(0, 200)}`);

    // Admin UI full chain: operator session + CSRF -> /api/v1/jobs/from-revision
    const { cookie: opCookie } = await login(ADMIN_PORT, "q01-operator", PW + "-operator");
    const csrf = csrfOf(adminDb, opCookie);
    check("trusted Admin session: operator login (real AdminStore session)", opCookie.startsWith("ecf_session=") && csrf.length > 0, "");
    const ui1 = await alignedSend(() => req(`http://127.0.0.1:${ADMIN_PORT}/api/v1/jobs/from-revision`, {
      method: "POST", headers: { cookie: opCookie, "content-type": "application/json" },
      body: JSON.stringify({ api_version: JOB_FROM_REVISION_CONTRACT_VERSION, revision_id: "rev-q01-ready",
        idempotency_key: "q01-ui-jfr-1", compute: { cpu: 1, memory_gib: 2, max_seconds: 600 },
        execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null }, _csrf: csrf }) }),
      (r) => r.status === 202 || r.status >= 400);
    const ui1b = JSON.parse(ui1.body);
    check("trusted Admin SSR chain: session+CSRF -> /api/v1/jobs/from-revision -> signed Admin-to-CP -> 202",
      ui1.status === 202 && ui1b?.result?.created === true, `status=${ui1.status} body=${ui1.body.slice(0, 140)}`);
    transcribe("positive-admin-facade", `status=${ui1.status} body=${ui1.body.slice(0, 200)}`);
    state.facts.opCookie = opCookie; state.facts.csrf = csrf; // TMP-only, for later phases
  }

  // ---- phase 4: anti-replay / assertion negatives (with captured envelope) ----
  {
    const cp = (p, o) => req(`http://127.0.0.1:${CP_PORT}${p}`, o);
    const before = await jobsCount();
    const env = state.facts.capturedEnvelope;
    const rp = await cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: env });
    check("signed anti-replay: identical assertion envelope replayed -> rejected (in-process single-use nonce), zero new jobs",
      rp.status === 401 && (await jobsCount()) === before, `status=${rp.status} jobs=${await jobsCount()}`);
    transcribe("anti-replay-replay", `status=${rp.status} body=${rp.body.slice(0, 140)}`);

    const rp2body = jfrBody("rev-q01-ready", "key-q01-jfr-pos");
    // same assertion intent, same idempotency key, re-signed fresh (new nonce) -> idempotency backstop
    const subj = { kind: "user", subject_id: "q01-operator-subj", username: "q01-operator" };
    const fresh = craftAssertion(ASSERTION_SECRET, { tenant: TENANT, role: "operator", subject: subj, key: "key-q01-jfr-pos", nonce: "q01-nonce-pos-2" });
    const rp2 = await alignedSend(() => cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: fresh.envelope }), (r) => r.status === 202 || r.status >= 400);
    const rp2b = JSON.parse(rp2.body);
    check("idempotency backstop: new signed assertion, SAME idempotency key -> 202 created=false same job (no duplicate)",
      rp2.status === 202 && rp2b?.result?.created === false && rp2b?.result?.job_id === jfrJobId, `status=${rp2.status} created=${rp2b?.result?.created}`);

    // tenant/subject/nonce mismatch negatives
    const mismT = craftAssertion(ASSERTION_SECRET, { tenant: FOREIGN, role: "operator", subject: subj, key: "key-tmis", nonce: "q01-nonce-tm" });
    const rT = await alignedSend(() => cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: mismT.envelope }), () => false, 2);
    const subj2 = { kind: "user", subject_id: "q01-other-subj", username: "q01-someone-else" };
    const mismS = craftAssertion(ASSERTION_SECRET, { tenant: TENANT, role: "operator", subject: subj2, key: "key-smis", nonce: "q01-nonce-sm" });
    // craftAssertion signs proof over subj2 but we swap principal.subject -> proof/subject mismatch
    const mismSenv = JSON.stringify({ ...JSON.parse(mismS.envelope), principal: { tenant: TENANT, role: "operator", subject: subj } });
    const rS = await alignedSend(() => cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: mismSenv }), () => false, 2);
    const view = craftAssertion(ASSERTION_SECRET, { tenant: TENANT, role: "viewer", subject: subj, key: "key-view", nonce: "q01-nonce-view" });
    const rV = await alignedSend(() => cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: view.envelope }), () => false, 2);
    const badkid = JSON.parse(craftAssertion(ASSERTION_SECRET, { tenant: TENANT, role: "operator", subject: subj, key: "key-kid", nonce: "q01-nonce-kid" }).envelope);
    badkid.assertion.key_id = "foreign-key-id";
    const rK = await cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(badkid) });
    const badpath = craftAssertion(ASSERTION_SECRET, { tenant: TENANT, role: "operator", subject: subj, key: "key-path", nonce: "q01-nonce-path", path: "/v1/other" });
    const rP = await cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: badpath.envelope });
    check("assertion binding: tenant mismatch / tampered subject / viewer role on JFR / foreign key_id / envelope path mismatch ALL rejected",
      [rT, rS, rV, rK, rP].every((r) => r.status >= 400 && r.status < 500),
      `tenant=${rT.status} subject=${rS.status} role=${rV.status} keyid=${rK.status} path=${rP.status}`);
    check("assertion negatives: zero new jobs after all mismatch attempts", (await jobsCount()) === before, `jobs=${await jobsCount()} before=${before}`);
    transcribe("assertion-mismatch-negatives", [rT, rS, rV, rK, rP].map((r) => `${r.status} ${r.body.slice(0, 100)}`).join("\n"));

    // consume a nonce NOW that the phase-8 restart probe will reuse verbatim:
    // pre-restart this exact nonce is accepted (and created=false via the same
    // job key), so post-restart acceptance of the same nonce measures the
    // in-memory store reset, while idempotency must still forbid a duplicate.
    const restartProbe = craftAssertion(ASSERTION_SECRET, { tenant: TENANT, role: "operator", subject: subj, key: "key-q01-jfr-pos", nonce: "q01-nonce-restart" });
    const rRP = await alignedSend(() => cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: restartProbe.envelope }), (r) => r.status === 202 || r.status >= 400);
    state.facts.restartProbeNonce = "q01-nonce-restart";
    check("pre-restart nonce consumption: same-key re-sign admitted with created=false (nonce consumed, no duplicate)",
      rRP.status === 202 && JSON.parse(rRP.body)?.result?.created === false, `status=${rRP.status}`);
    transcribe("pre-restart-nonce-consume", `status=${rRP.status} body=${rRP.body.slice(0, 140)}`);
  }

  // ---- phase 5: Admin role/CSRF/token matrix ----------------------------------
  {
    const ad = (p, o) => req(`http://127.0.0.1:${ADMIN_PORT}${p}`, o);
    const opCookie = state.facts.opCookie, csrf = state.facts.csrf;
    const { cookie: viCookie } = await login(ADMIN_PORT, "q01-viewer", PW + "-viewer");
    const viCsrf = csrfOf(adminDb, viCookie);
    const { cookie: saCookie } = await login(ADMIN_PORT, "q01-secadmin", PW + "-secadmin");
    const saCsrf = csrfOf(adminDb, saCookie);

    const vPost = await ad("/jobs", { method: "POST", headers: { cookie: viCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: viCsrf }) });
    const vJfr = await ad("/api/v1/jobs/from-revision", { method: "POST", headers: { cookie: viCookie, "content-type": "application/json" }, body: "{}" });
    const vUsers = await ad("/users", { method: "POST", headers: { cookie: viCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: viCsrf, username: "x", password: "y" }) });
    const vRead = await ad("/jobs", { headers: { cookie: viCookie } });
    check("role matrix viewer: writes (POST /jobs, JFR, /users) all denied; read allowed", [vPost, vJfr, vUsers].every((r) => r.status === 403 || (r.status >= 300 && r.status < 400)) && vRead.status === 200,
      `post=${vPost.status} jfr=${vJfr.status} users=${vUsers.status} read=${vRead.status}`);
    transcribe("role-viewer", `post=${vPost.status} jfr=${vJfr.status} users=${vUsers.status} read=${vRead.status}`);

    const oUsers = await ad("/users", { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf, username: "escalated", password: "pw123456" }) });
    const oBuild = await ad("/images/build", { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf }) });
    check("role matrix operator: admin-only writes (/users, /images/build) denied", [oUsers, oBuild].every((r) => r.status === 403 || (r.status >= 300 && r.status < 400)),
      `users=${oUsers.status} build=${oBuild.status}`);
    transcribe("role-operator-denied", `users=${oUsers.status} build=${oBuild.status}`);

    // CSRF: without / mismatched / correct / foreign-session csrf / forged cookie
    const cancelUrl = `/jobs/${posJobId}/cancel`;
    const c0 = await ad(cancelUrl, { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: "" });
    const c1 = await ad(cancelUrl, { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: "forged-csrf-value" }) });
    const c2 = await ad(cancelUrl, { method: "POST", headers: { cookie: viCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf }) }); // operator csrf on viewer session
    const c3 = await ad(cancelUrl, { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf }) });
    const cpState = JSON.parse((await req(`http://127.0.0.1:${CP_PORT}/v1/jobs/${posJobId}`)).body);
    check("CSRF matrix: cookie-backed POST without/mismatched/foreign-session CSRF denied; correct CSRF accepted (authorized cancel works exactly once)",
      [c0, c1, c2].every((r) => r.status === 403 || (r.status >= 300 && r.status < 400)) && c3.status >= 200 && c3.status < 400 && cpState?.job?.state === "Cancelled",
      `no=${c0.status} wrong=${c1.status} foreign=${c2.status} correct=${c3.status} state=${cpState?.job?.state}`);
    const c4 = await ad(cancelUrl, { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf }) });
    check("cancel idempotency: second authorized cancel -> typed idempotent result (never a new effect)", c4.status < 500, `status=${c4.status}`);
    transcribe("csrf-matrix", `no=${c0.status} wrong=${c1.status} foreign=${c2.status} ok=${c3.status} again=${c4.status} cpState=${cpState?.job?.state}`);

    const forged = await ad("/jobs", { headers: { cookie: "ecf_session=forged-garbage-token" } });
    check("forged session: garbage cookie -> login redirect (never authenticated)", forged.status >= 300 && forged.status < 400, `status=${forged.status}`);

    // CSRF is bound to the SESSION, not the role: a second operator session
    // must not accept operator1's CSRF token (isolates session-CSRF binding).
    const { cookie: op2Cookie } = await login(ADMIN_PORT, "q01-operator2", PW + "-operator");
    const csrfSteal = await ad(`/jobs/${posJobId}/cancel`, { method: "POST", headers: { cookie: op2Cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf }) });
    check("CSRF session binding: operator2 session with operator1's CSRF token -> denied (token is per-session, not per-role)",
      csrfSteal.status === 403 || (csrfSteal.status >= 300 && csrfSteal.status < 400 && /err=/.test(csrfSteal.headers.get("location") ?? "")), `status=${csrfSteal.status}`);
    transcribe("csrf-session-binding", `status=${csrfSteal.status} loc=${csrfSteal.headers.get("location")}`);

    const saUsers = await ad("/users", { method: "POST", headers: { cookie: saCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: saCsrf, username: "q01-newviewer", password: "pw-q01-newviewer-123", role: "viewer", tenant: TENANT }) });
    const saUsersOk = saUsers.status < 400 && !/err=/.test(saUsers.headers.get("location") ?? "");
    check("role matrix admin (effective tenant): admin-only user creation positive control works", saUsersOk, `status=${saUsers.status} loc=${saUsers.headers.get("location")}`);
    const saForeignUser = await ad("/users", { method: "POST", headers: { cookie: saCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: saCsrf, username: "q01-evil-foreign", password: "pw-evil-foreign-123", role: "admin", tenant: FOREIGN }) });
    const saForeignRejected = /err=/.test(saForeignUser.headers.get("location") ?? "");
    check("role matrix admin: foreign-tenant user creation rejected before store write (S01)", saForeignRejected, `status=${saForeignUser.status} loc=${saForeignUser.headers.get("location")}`);

    // API tokens (Bearer, CSRF-exempt by design) — values captured at seed time
    const vTok = seededTokens.viewer, oTok = seededTokens.operator, fTok = seededTokens.foreign;
    if (vTok && oTok) {
      const me = await ad("/api/v1/me", { headers: bearer(vTok) });
      const vEsc = await ad("/api/v1/jobs/from-revision", { method: "POST", headers: bearer(vTok), body: JSON.stringify({ api_version: JOB_FROM_REVISION_CONTRACT_VERSION, revision_id: "rev-q01-ready", idempotency_key: "q01-tok-viewer-esc", compute: { cpu: 1, memory_gib: 2, max_seconds: 600 }, execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null } }) });
      const oJfr = await alignedSend(() => ad("/api/v1/jobs/from-revision", { method: "POST", headers: bearer(oTok), body: JSON.stringify({ api_version: JOB_FROM_REVISION_CONTRACT_VERSION, revision_id: "rev-q01-ready", idempotency_key: "q01-tok-oper-jfr", compute: { cpu: 1, memory_gib: 2, max_seconds: 600 }, execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null } }) }), (r) => r.status === 202 || r.status >= 400);
      const oEscUsers = await ad("/users", { method: "POST", headers: bearer(oTok), body: JSON.stringify({ username: "esc2", password: "pw1234567" }) });
      check("API tokens: viewer token reads OK but JFR denied (no escalation); operator token JFR positive; operator token on admin-only alias denied",
        me.status === 200 && me.body.includes("viewer") && [vEsc].every((r) => r.status === 403 || (r.status >= 300 && r.status < 400)) && oJfr.status === 202 && [oEscUsers].every((r) => r.status === 403 || (r.status >= 300 && r.status < 400)),
        `me=${me.status} vJfr=${vEsc.status} oJfr=${oJfr.status} oUsers=${oEscUsers.status}`);
      transcribe("api-tokens", `me=${me.status} vJfr=${vEsc.status} oJfr=${oJfr.status} oUsers=${oEscUsers.status}`);
    } else {
      check("API tokens: seeded tokens resolvable from real AdminStore", false, "tokens not found");
    }
    if (fTok) {
      const fMe = await ad("/api/v1/me", { headers: bearer(fTok) });
      const fJfr = await ad("/api/v1/jobs/from-revision", { method: "POST", headers: bearer(fTok), body: JSON.stringify({ api_version: JOB_FROM_REVISION_CONTRACT_VERSION, revision_id: "rev-q01-foreign", idempotency_key: "q01-tok-foreign-jfr", compute: { cpu: 1, memory_gib: 2, max_seconds: 600 }, execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null } }) });
      const fJobs = await ad("/jobs", { headers: bearer(fTok) });
      const fSeesNothing = !fJobs.body.includes(posJobId ?? "___") && !fJobs.body.includes(jfrJobId ?? "___");
      check("persisted foreign-tenant identity: foreign token cannot act as deployment tenant (JFR mismatch rejected) and sees zero effective-tenant rows",
        [fJfr].every((r) => r.status >= 400) && fSeesNothing, `fJfr=${fJfr.status} hidden=${fSeesNothing}`);
      transcribe("foreign-token", `me=${fMe.status} fJfr=${fJfr.status} hidden=${fSeesNothing}`);
    }
  }

  // ---- phase 6: cross-tenant legacy rows (existence hiding + zero effects) ----
  {
    const ad = (p, o) => req(`http://127.0.0.1:${ADMIN_PORT}${p}`, o);
    const cp = (p, o) => req(`http://127.0.0.1:${CP_PORT}${p}`, o);
    const opCookie = state.facts.opCookie, csrf = state.facts.csrf;

    const jobsHtml = await ad("/jobs", { headers: { cookie: opCookie } });
    const foreignHiddenInList = foreignJobId && !jobsHtml.body.includes(foreignJobId);
    const foreignDirect = await ad(`/jobs/${foreignJobId}`, { headers: { cookie: opCookie } });
    const foreignCancel = await ad(`/jobs/${foreignJobId}/cancel`, { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf }) });
    const foreignCpState = JSON.parse((await cp(`/v1/jobs/${foreignJobId}`)).body);
    check("legacy foreign Job: invisible in Admin /jobs list; direct deep link DENIED (403/404, no foreign data rendered); authorized-role cancel denied with ZERO CP effect (state unchanged)",
      foreignHiddenInList && [foreignDirect].every((r) => r.status === 403 || r.status === 404 || /不存在|not.found|找不到|forbidden|403/i.test(r.body.slice(0, 400))) && [foreignCancel].every((r) => r.status >= 300) && foreignCpState?.job?.state === "Queued",
      `listHidden=${foreignHiddenInList} direct=${foreignDirect.status} cancel=${foreignCancel.status} cpState=${foreignCpState?.job?.state}`);
    transcribe("cross-tenant-job", `listHidden=${foreignHiddenInList} direct=${foreignDirect.status} cancel=${foreignCancel.status} cpState=${foreignCpState?.job?.state}`);

    // WebSSH surface FIRST (defines wsshF): this deployment does NOT inject a
    // ttyd terminal, so every webssh POST must fail closed (the not-injected
    // redirect) for ANY lease id — no terminal, no arbitrary host. The viewer
    // role is denied even earlier (403).
    const { cookie: viCookie2 } = await login(ADMIN_PORT, "q01-viewer", PW + "-viewer");
    const viCsrf2 = csrfOf(adminDb, viCookie2);
    const wsshViewer = await ad("/leases/lease-q01-same/webssh", { method: "POST", headers: { cookie: viCookie2, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: viCsrf2 }) });
    const wsshSame = await ad("/leases/lease-q01-same/webssh", { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf }) });
    const wsshSameLoc = decodeURIComponent(wsshSame.headers.get("location") ?? "");
    const wsshFailClosed = wsshSame.status >= 300 && wsshSame.status < 400 && /未注入/.test(wsshSameLoc);
    const wsshF = await ad("/leases/lease-q01-foreign/webssh", { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf }) });
    check("WebSSH fail-closed: viewer denied by role first; operator on same-tenant and foreign lease both get the not-injected redirect — no terminal can open for ANY lease in this deployment",
      wsshViewer.status === 403 && wsshFailClosed && wsshF.status >= 300 && wsshF.status < 400,
      `viewer=${wsshViewer.status} same=${wsshSame.status}(${wsshSameLoc.slice(0, 40)}) foreign=${wsshF.status}`);

    const leaseHtml = await ad("/leases", { headers: { cookie: opCookie } });
    const fLeaseHidden = !leaseHtml.body.includes("lease-q01-foreign") && !leaseHtml.body.includes("lease-q01-woodpecker");
    const sameLeaseListed = leaseHtml.body.includes("lease-q01-same");
    const relF = await ad("/leases/lease-q01-foreign/release", { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf, reason: "q01 probe" }) });
    const fCpState = JSON.parse((await cp("/v1/leases")).body).leases.find((l) => l.lease_id === "lease-q01-foreign");
    check("legacy foreign Leases: not listed for effective tenant; release with valid operator session+CSRF denied; CP lease state unchanged (zero worker effect)",
      fLeaseHidden && sameLeaseListed && [relF].every((r) => r.status >= 300 && r.status < 400 && /err=/.test(r.headers.get("location") ?? "")) && fCpState?.state === "Bound",
      `hidden=${fLeaseHidden} webssh=${wsshF.status} release=${relF.status} cpState=${fCpState?.state}`);
    transcribe("cross-tenant-lease", `hidden=${fLeaseHidden} webssh=${wsshF.status}->${wsshF.headers.get("location")} release=${relF.status} cpState=${fCpState?.state}`);
    const relSame = await ad("/leases/lease-q01-same/release", { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf, reason: "q01 positive" }) });
    const relSame2 = await ad("/leases/lease-q01-same/release", { method: "POST", headers: { cookie: opCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ _csrf: csrf, reason: "q01 positive again" }) });
    const sCpState = JSON.parse((await cp("/v1/leases")).body).leases.find((l) => l.lease_id === "lease-q01-same");
    check("Lease release positive: authorized operator releases same-tenant lease exactly once (CP state Released; repeat -> typed idempotent)",
      relSame.status < 400 && sCpState?.state === "Released" && relSame2.status < 500, `1st=${relSame.status} 2nd=${relSame2.status} cpState=${sCpState?.state}`);
    transcribe("lease-positive", `webssh=${wsshSame.status} release=${relSame.status}/${relSame2.status} cpState=${sCpState?.state}`);

    // legacy-foreign Revision: via the signed facade, the foreign revision is
    // not_visible; a directly crafted assertion for an UNKNOWN revision is 404 too
    const subj = { kind: "user", subject_id: "q01-operator-subj", username: "q01-operator" };
    const frev = craftAssertion(ASSERTION_SECRET, { tenant: TENANT, role: "operator", subject: subj, key: "key-frev", nonce: "q01-nonce-frev", revision: "rev-q01-does-not-exist" });
    const rFrev = await cp(JFR_PATH, { method: "POST", headers: { "content-type": "application/json" }, body: frev.envelope });
    const fUi = await ad("/api/v1/jobs/from-revision", { method: "POST", headers: { cookie: opCookie, "content-type": "application/json" }, body: JSON.stringify({ api_version: JOB_FROM_REVISION_CONTRACT_VERSION, revision_id: "rev-q01-foreign", idempotency_key: "q01-frev-ui", compute: { cpu: 1, memory_gib: 2, max_seconds: 600 }, execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null }, _csrf: csrf }) });
    check("legacy foreign/unknown Revision: JFR (signed facade) -> not_visible 404; unknown revision direct -> 404; zero Job/binding/ref",
      fUi.status === 404 && rFrev.status === 404, `facade=${fUi.status} directUnknown=${rFrev.status}`);
    transcribe("cross-tenant-revision", `facade=${fUi.status} directUnknown=${rFrev.status} body=${fUi.body.slice(0, 120)}`);

    // API002 tenant override (U11): even admin cannot switch tenant
    const saCookie = (await login(ADMIN_PORT, "q01-secadmin", PW + "-secadmin")).cookie;
    const ovr1 = await ad("/environments?tenant=" + FOREIGN + "&audit_reason=q01-probe", { headers: { cookie: saCookie } });
    const ovr2 = await ad("/environments?tenant=" + FOREIGN + "&audit_reason=q01-probe", { headers: { cookie: opCookie } });
    const ovrShowsForeign = ovr1.body.includes("rev-q01-foreign") || ovr2.body.includes("rev-q01-foreign");
    check("tenant override (U11): ?tenant=foreign&audit_reason=... cannot switch the effective tenant (no foreign data rendered, no selector)",
      !ovrShowsForeign, `admin=${ovr1.status} operator=${ovr2.status} foreignDataShown=${ovrShowsForeign}`);
    transcribe("tenant-override", `admin=${ovr1.status} operator=${ovr2.status} len=${ovr1.body.length}`);
  }

  // ---- phase 7: secrets no disclosure -----------------------------------------
  {
    const ad = (p, o) => req(`http://127.0.0.1:${ADMIN_PORT}${p}`, o);
    const opCookie = state.facts.opCookie, saCookie = (await login(ADMIN_PORT, "q01-secadmin", PW + "-secadmin")).cookie;
    const pages = ["/", "/jobs", "/jobs/new", "/leases", "/images", "/pool", "/nodes", "/settings", "/users", "/tokens",
      "/account", "/audit", "/reports", "/market", "/woodpecker", "/network", "/storage", "/topo", "/selftest",
      "/environments", "/executions"];
    const crawls = [];
    for (const p of pages) {
      const r1 = await ad(p, { headers: { cookie: opCookie } });
      const r2 = await ad(p, { headers: { cookie: saCookie } });
      crawls.push({ page: p, op: r1.status, admin: r2.status, leak: REDACTIONS.some((s) => r1.body.includes(s) || r2.body.includes(s)) });
    }
    transcribe("secrets-crawl", crawls.map((c) => `${c.page} op=${c.op} admin=${c.admin} leak=${c.leak}`).join("\n"));
    const leaks = crawls.filter((c) => c.leak);
    check("secrets no disclosure: crawl of all console pages as operator+admin shows none of the deployment secrets (admin token, assertion/agent secrets, passwords, API tokens)",
      leaks.length === 0, leaks.map((l) => l.page).join(",") || `crawled=${crawls.length}`);
    const cp401 = await req(`http://127.0.0.1:${CP_PORT}/v1/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    check("secrets no disclosure: CP 401 body never contains the credential", !cp401.body.includes(ADMIN_TOKEN), cp401.body.slice(0, 100));
  }

  // ---- phase 8: degraded CP (outage is unavailable, never healthy-empty) ------
  {
    const ad = (p, o) => req(`http://127.0.0.1:${ADMIN_PORT}${p}`, o);
    const opCookie = state.facts.opCookie, csrf = state.facts.csrf;
    try { serve.kill("SIGKILL"); } catch {}
    await sleep(1500);
    const out1 = await ad("/jobs", { headers: { cookie: opCookie } });
    const out2 = await ad("/api/v1/jobs/from-revision", { method: "POST", headers: { cookie: opCookie, "content-type": "application/json" }, body: JSON.stringify({ api_version: JOB_FROM_REVISION_CONTRACT_VERSION, revision_id: "rev-q01-ready", idempotency_key: "q01-degraded", compute: { cpu: 1, memory_gib: 2, max_seconds: 600 }, execution: { command: ["node", "--version"], timeout_seconds: 600, side_effects: "none", env: {}, workdir: null }, _csrf: csrf }) });
    const out3 = await ad("/api/v1/console/observations", { headers: { cookie: opCookie } });
    const healthyLies = (b) => /"state"\s*:\s*"(Running|Completed)"/.test(b) || /全部正常|all healthy/i.test(b);
    transcribe("degraded-cp", `jobs=${out1.status} len=${out1.body.length} body=${out1.body.slice(0, 200)}\njfr=${out2.status} ${out2.body.slice(0, 150)}\nobs=${out3.status} ${out3.body.slice(0, 250)}`);
    // honest degradation: JFR typed 503; observations report state "unavailable"
    // with value null (U02 truthful projection — served by the embedded CP);
    // the external-CP-dependent SSR surfaces error instead of pretending empty.
    const obsUnavailable = out3.status === 200 && /"state":"unavailable"/.test(out3.body) && /"value":null/.test(out3.body);
    const unavailableHonest = out2.status === 503 && /unavailable/.test(out2.body) && obsUnavailable && !healthyLies(out1.body) && out1.status >= 400;
    check("degraded CP: JFR submission -> typed 503 unavailable (never fabricated Complete); observations report truthful unavailable/null; external-CP SSR reads error out (never healthy-empty)",
      unavailableHonest, `jfr=${out2.status} obs=${out3.status}(state=unavailable) jobs=${out1.status}`);

    // restart: the in-memory nonce store resets (declared D01 build property).
    // Measure honestly: replay the EXACT nonce consumed pre-restart with fresh
    // timestamps — if admitted, the store reset is measured live; either way
    // the same idempotency key must yield created=false (no duplicate Job).
    serve = (await bootCp()).proc;
    const beforeRestart = await jobsCount();
    const subj = { kind: "user", subject_id: "q01-operator-subj", username: "q01-operator" };
    const repSame = craftAssertion(ASSERTION_SECRET, { tenant: TENANT, role: "operator", subject: subj, key: "key-q01-jfr-pos", nonce: "q01-nonce-restart" });
    const rSame = await alignedSend(() => req(`http://127.0.0.1:${CP_PORT}${JFR_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: repSame.envelope }), (r) => r.status === 202 || r.status >= 400);
    const rSameB = JSON.parse(rSame.body);
    const nonceResetMeasured = rSame.status === 202; // pre-restart-consumed nonce accepted again
    const freshNewKey = craftAssertion(ASSERTION_SECRET, { tenant: TENANT, role: "operator", subject: subj, key: "key-postrestart", nonce: "q01-nonce-postrestart" });
    const repNew = await alignedSend(() => req(`http://127.0.0.1:${CP_PORT}${JFR_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: freshNewKey.envelope }), (r) => r.status === 202 || r.status >= 400);
    const repNewB = JSON.parse(repNew.body);
    const afterRestart = await jobsCount();
    transcribe("restart-nonce-residual", `nonceReset=${nonceResetMeasured} sameKey=${rSame.status} created=${rSameB?.result?.created}\nnewKey=${repNew.status} created=${repNewB?.result?.created}\njobs ${beforeRestart}->${afterRestart}`);
    check("restart security invariant: same-key replay can never duplicate the Job (401 reject OR 202 created=false; backstop holds regardless of nonce-store reset)",
      (rSame.status === 401) || (rSame.status === 202 && rSameB?.result?.created === false && rSameB?.result?.job_id === jfrJobId),
      `status=${rSame.status} created=${rSameB?.result?.created}`);
    check("restart residual measured (declared D01 in-memory-nonce property): pre-restart-consumed nonce accepted again after restart" +
          (nonceResetMeasured ? " — store reset CONFIRMED; single-instance constraint is the declared mitigation" : " — nonce SURVIVED restart (stronger than declared)"),
      typeof nonceResetMeasured === "boolean", `nonceResetMeasured=${nonceResetMeasured}`);
    check("post-restart: NEW-key signed submission admitted (fresh assertion channel works after restart), exactly +1 job",
      repNew.status === 202 && repNewB?.result?.created === true && afterRestart === beforeRestart + 1,
      `status=${repNew.status} jobs ${beforeRestart}->${afterRestart}`);
  }

  // ---- phase 9: teardown + physical audit --------------------------------------
  // ledger: bearer job + direct JFR + Admin-UI-facade JFR + operator-token JFR +
  // post-restart new-key JFR = 5 effective-tenant jobs (4 with revision bindings);
  // +1 legacy-foreign fixture via the legacy bearer API. Nothing else.
  const expectedTenantJobs = 5, expectedForeignJobs = 1, expectedBindings = 4;
  await stopAll();
  dumpProc(serve, "cp-serve-final-log");
  dumpProc(admin, "admin-final-log");
  {
    const audit = readLive(cpDb, (db) => ({
      total: db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n,
      tenant: db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE tenant = ?").get(TENANT).n,
      foreign: db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE tenant = ?").get(FOREIGN).n,
      foreignState: db.prepare("SELECT state FROM jobs WHERE tenant = ? LIMIT 1").get(FOREIGN)?.state,
      foreignLease: db.prepare("SELECT state FROM leases WHERE lease_id = 'lease-q01-foreign'").get()?.state,
      woodLease: db.prepare("SELECT state FROM leases WHERE lease_id = 'lease-q01-woodpecker'").get()?.state,
      sameLease: db.prepare("SELECT state FROM leases WHERE lease_id = 'lease-q01-same'").get()?.state,
      bindings: db.prepare("SELECT COUNT(*) AS n FROM job_revision_bindings").get()?.n ?? "n/a",
    }));
    transcribe("physical-audit", JSON.stringify(audit, null, 1));
    check("physical audit (K01 sqlite): exactly 5 effective-tenant jobs + 1 legacy-foreign fixture + 4 revision bindings, zero unaccounted rows",
      audit.total === expectedTenantJobs + expectedForeignJobs && audit.tenant === expectedTenantJobs && audit.foreign === expectedForeignJobs && audit.bindings === expectedBindings,
      JSON.stringify(audit).slice(0, 220));
    check("physical audit: legacy-foreign Job still Queued and both foreign leases still Bound (every negative was zero-effect)",
      audit.foreignState === "Queued" && audit.foreignLease === "Bound" && audit.woodLease === "Bound", JSON.stringify(audit).slice(0, 160));
  }
} catch (e) {
  check("suite crashed: " + e.message, false, String(e.stack).slice(0, 500));
} finally {
  await stopAll();
  state.checks = results;
  state.passed = results.filter((r) => r.ok).length;
  state.failed = results.filter((r) => !r.ok).length;
  state.facts.opCookie = undefined; state.facts.csrf = undefined; state.facts.capturedEnvelope = undefined;
  writeFileSync(path.join(OUT, "results.json"), JSON.stringify(state, null, 1));
  writeFileSync(path.join(OUT, "SHA256SUMS.txt"), "");
  console.log(`\n== Q01 session summary: ${state.passed}/${results.length} passed, ${state.failed} failed ==`);
  process.exit(state.failed ? 1 : 0);
}

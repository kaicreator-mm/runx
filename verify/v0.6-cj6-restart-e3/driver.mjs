/**
 * v0.6-cj6-restart-e3 — oracle driver (WSL) for the #460 CJ6 FINAL public
 * acceptance at the repaired build (bounded Service re-admission, 664cc71).
 *
 * SG single-cell topology: Gateway VM (public IP) runs nginx TLS edge (real
 * LE cert) + the product plane; Worker VM (no public IP) runs the workload
 * workers on the private fabric. Public path:
 *   client -> 443/nginx -> product operator proxy (127.0.0.1:18100) ->
 *   worker priv IP:18101/18102.
 *
 * Oracle chain (the operator-prescribed restart path, end to end):
 *   R1  cell-plane full: env-a/service READY(A) + gen1 public publish ->
 *       same FQDN 200 worker-response-A (workstation + gateway vantage)
 *   R2  real ALLOC001 releaseEnvironment (revoke A owner/lease) -> 503 x2,
 *       exposure record untouched (lease-level revoke)
 *   R3  env-b READY; bounded re-admission via the SHIPPED service.setDesired
 *       command -> ADMITTED -> worker-B evidence -> READY(B); fence: stale
 *       owner-A evidence DENIED
 *   R4  cell-plane killed (public 503); STOCK `ecf serve` restart on the SAME
 *       durable sqlite with a new-generation protected Operator Profile
 *       (gen2, fresh nonce, worker-B private target, real LE public origin)
 *       -> publish HEALTHY -> same FQDN 200 worker-response-B
 *   R5  fences on the same DB: gen1 replay / gen3 with reused gen2 nonce /
 *       skipped gen4 / foreign service — all non-HEALTHY, exposure record
 *       unmutated (revision + generation stable)
 *   R6  idempotent restart: stock `ecf serve` again with the SAME gen2
 *       profile -> publisher refuses the replay (route already published),
 *       keeps serving -> same FQDN still 200 worker-response-B
 *
 * All commands/outputs append to events.ndjson; e3-result.json only at end.
 */
import { appendFileSync, writeFileSync, readFileSync, mkdirSync, unlinkSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";

try {
  for (const line of readFileSync(join(homedir(), "i460-e3", "var-private", "creds.env"), "utf8").split("\n")) {
    const i = line.indexOf("=");
    if (i > 0 && process.env[line.slice(0, i)] == null) process.env[line.slice(0, i)] = line.slice(i + 1).trim();
  }
} catch { /* environment-only fallback */ }

const HERE = join(homedir(), "i460-e3", "verify", "v0.6-cj6-restart-e3");
const PRIV = join(homedir(), "i460-e3", "var-private");
const EVENTS = join(HERE, "events.ndjson");
mkdirSync(HERE, { recursive: true });
const CLOUD = JSON.parse(readFileSync(join(PRIV, "sg-cell-state.json"), "utf8"));
const HOST = CLOUD.host;
const PUBLIC_URL = `https://${HOST}`;
const RUN = "e3";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = {};

function log(oracle, step, note, detail) {
  const e = { t: new Date().toISOString(), run: RUN, proc: "driver", oracle, step, note, detail };
  appendFileSync(EVENTS, JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] ${oracle}/${step}: ${note}\n`);
}
function verdict(oracle, status, note, detail) {
  results[oracle] = { status, note, ...(detail ? { detail } : {}) };
  log(oracle, "VERDICT", `${status}: ${note}`, detail);
}

// ---- channels ---------------------------------------------------------------
const SSH_KEY = join(homedir(), ".ssh", "ops_key_v06");
const SSH_BASE = ["-i", SSH_KEY, "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=20",
  "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3", `ubuntu@${CLOUD.eip}`];
// Tencent edge throttles NEW tcp connections to port 22 per source IP (bursts
// of "Connection timed out" while 443 stays up). Multiplex every command/scp
// over ONE persistent master connection; the long-lived ctl tunnel stays on
// its own independent connection so killing it never kills the command path.
const MUX_PATH = `/home/cc/.ssh/cj6cm-${CLOUD.eip}`;
const SSH_MUX = ["-o", "ControlMaster=auto", "-o", `ControlPath=${MUX_PATH}`, "-o", "ControlPersist=600"];
const SSH_CMD = [...SSH_BASE.slice(0, -1), ...SSH_MUX, SSH_BASE[SSH_BASE.length - 1]];
const GW_HERE = "/opt/runx/verify/v0.6-cj6-restart-e3";
function sshOnce(script, timeoutMs = 45_000) {
  return execFileSync("ssh", [...SSH_CMD, script], { encoding: "utf8", timeout: timeoutMs });
}
function sshRemote(script, timeoutMs = 45_000) {
  // Tencent edge blacklists port-22 connection bursts from one source IP for
  // MINUTES. Retry deep (12 x ~35s worst case ~= 7min budget) and clear a
  // wedged mux master between tries so a retry dials a fresh connection.
  let last = null;
  for (let t = 0; t < 12; t++) {
    try { return sshOnce(script, timeoutMs); } catch (e) {
      last = e;
      try { execFileSync("ssh", ["-o", `ControlPath=${MUX_PATH}`, "-O", "exit", `ubuntu@${CLOUD.eip}`], { stdio: "ignore", timeout: 8_000 }); } catch {}
      try { unlinkSync(MUX_PATH); } catch {}
      execFileSync("sleep", ["20"]);
    }
  }
  throw last;
}
async function sshFireUntilReady(startScript, readyPath, nonce, deadlineMs = 8 * 60_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    // Check BEFORE firing: a previous iteration's instance may just have
    // become ready; firing again would kill it mid-initialization (thrash).
    try { if (sshOnce(`grep -l '"boot_nonce": *"${nonce}"' ${readyPath} 2>/dev/null && echo YES`, 25_000).includes("YES")) return true; } catch {}
    try { sshOnce(startScript, 45_000); } catch {}
    execFileSync("sleep", ["10"]);
  }
  return false;
}
let ctlTunnel = null;
function startCtlTunnel() {
  // ExitOnForwardFailure: a failed local bind (stale holder from a previous
  // run) must kill this ssh so the respawn loop retries — otherwise the
  // tunnel stays ESTABLISHED with NO forwarding and every ctl call hangs.
  ctlTunnel = spawn("bash", ["-lc",
    // Respawn gently: a 5s respawn storm during a port-22 blacklist window is
    // precisely what keeps the source IP blacklisted (run6 evidence).
    `while true; do ssh -o ExitOnForwardFailure=yes ${SSH_BASE.map((s) => (s.includes(" ") ? `'${s}'` : s)).join(" ")} -N -L 18199:127.0.0.1:18199; sleep 30; done`],
    { stdio: "ignore", detached: true });
  ctlTunnel.unref();
}
function stopCtlTunnel() {
  try { ctlTunnel?.kill("SIGTERM"); } catch {}
  // The tunnel's ssh child survives a killed bash (detached): kill by match.
  try { execFileSync("pkill", ["-f", "ssh.*-L 18199:127.0.0.1:18199"], { stdio: "ignore" }); } catch {}
}
function gwAdmin(script, timeoutMs = 60_000) {
  for (let t = 0; t < 5; t++) {
    try { return { output: sshRemote(script, timeoutMs) }; } catch {}
  }
  return { output: "[GWADMIN-ERR] ssh unreachable" };
}

// ---- public vantage (workstation = independent public client; gateway =
// hairpin corroboration) -------------------------------------------------------
function localCurl(path, { timeout = 20, token = null } = {}) {
  // --noproxy '*': the WSL shell exports http_proxy 127.0.0.1:10808 and curl
  // honors it, silently routing the "public client" through a local proxy.
  const r = spawn("curl", ["-sS", "--noproxy", "*", "-o", "/tmp/cj6e3.body", "-w", "HTTP=%{http_code}\n", "--max-time", String(timeout),
    ...(token == null ? [] : ["-H", `Authorization: Bearer ${token}`]),
    `${PUBLIC_URL}${path}`], { encoding: "utf8" });
  return new Promise((resolve) => {
    let out = "";
    r.stdout.on("data", (d) => { out += d; });
    r.on("close", () => {
      let body = "";
      try { body = readFileSync("/tmp/cj6e3.body", "utf8").slice(0, 220); } catch {}
      resolve({ status: Number(/HTTP=(\d{3})/.exec(out)?.[1] ?? 0), body, raw: out.slice(0, 300) });
    });
  });
}
async function curlPublic(path, opts = {}) {
  // Retry ONLY on transport-level 000 (link flap): a genuine outage keeps
  // returning 000 on every attempt, so retries cannot launder a FAIL.
  let ws = await localCurl(path, opts);
  for (let t = 0; ws.status === 0 && t < 4; t++) { await sleep(10_000); ws = await localCurl(path, opts); }
  return ws;
}
async function curlVantage(path, opts = {}) {
  for (let t = 0; t < 3; t++) {
    const auth = opts.token == null ? "" : `-H "Authorization: Bearer ${opts.token}"`;
    const r = gwAdmin(`curl -sS --noproxy '*' -o /tmp/cj6v.body -w "HTTP=%{http_code}" --max-time ${opts.timeout ?? 20} ${auth} ${PUBLIC_URL}${path}; echo; echo "BODY=$(head -c 200 /tmp/cj6v.body 2>/dev/null)"`);
    const m = /HTTP=(\d{3})/.exec(r.output);
    const status = m ? Number(m[1]) : 0;
    if (status !== 0) return { status, body: /BODY=(.*)/.exec(r.output)?.[1] ?? "", raw: r.output.slice(0, 300) };
    await sleep(6_000);
  }
  return { status: 0, body: "", raw: "gateway vantage unreachable" };
}

// ---- cell-plane / stock-serve lifecycle --------------------------------------
const DB_GW = `${GW_HERE}/var/cp-${RUN}.sqlite`;
const AGENT_SECRET = randomBytes(24).toString("hex"); // stable for THIS run; shared by cell-plane, standalone agent, stock serve
const OP_BEARER = randomBytes(24).toString("hex");    // stock serve loopback proxy bearer (32+ chars)
const NONCE_G2 = `nonce-g2-${randomBytes(6).toString("hex")}`;

function cellEnv(mode, nonce) {
  return [
    `I460_RUN=${RUN}`, `I460_MODE=${mode}`, `I460_BOOT_NONCE=${nonce}`,
    `I460_DB=${DB_GW}`,
    `I460_EVENTS=${GW_HERE}/events-remote.ndjson`,
    `I460_PUBLIC_URL=${PUBLIC_URL}`,
    `I460_EIP=${CLOUD.eip}`,
    `I460_WORKER_HOST=${CLOUD.workerPriv}`,
    `I460_AGENT_SECRET=${AGENT_SECRET}`,
  ].join(" ");
}
async function startCell(mode) {
  const nonce = randomBytes(8).toString("hex");
  const rmDb = mode === "full" ? `rm -f ${DB_GW} ${DB_GW}-wal ${DB_GW}-shm;` : "";
  const fired = await sshFireUntilReady(
    `fuser -k 18190/tcp 18100/tcp 18199/tcp 2>/dev/null; sleep 1; rm -f ${GW_HERE}/var/cell-plane-${RUN}.ready; ${rmDb} cd /opt/runx; nohup env ${cellEnv(mode, nonce)} /usr/local/bin/node --experimental-transform-types ${GW_HERE}/cell-plane.mjs >> /home/ubuntu/cell-${RUN}-${mode}.log 2>&1 < /dev/null & echo "PID=$!"`,
    `${GW_HERE}/var/cell-plane-${RUN}.ready`, nonce);
  if (!fired) {
    let tail = "";
    try { tail = sshRemote(`tail -c 1500 /home/ubuntu/cell-${RUN}-${mode}.log 2>/dev/null || true`, 30_000); } catch {}
    throw new Error(`cell-plane ${mode} not ready: ${tail.slice(-900)}`);
  }
  if (mode === "full") {
    // Ready file precedes the async publish; wait for the real HEALTHY.
    for (let i = 0; i < 180; i++) {
      try {
        const st = await (await fetch("http://127.0.0.1:18199/state", { signal: AbortSignal.timeout(5_000) })).json();
        if (st.exposure?.state === "HEALTHY") { await sleep(300); return st; }
      } catch {}
      await sleep(1_000);
    }
    throw new Error("cell-plane full publish not HEALTHY");
  }
  return null;
}
async function stopCell() {
  for (let t = 0; t < 3; t++) {
    try { sshOnce(`fuser -k 18190/tcp 18100/tcp 18199/tcp 2>/dev/null || true`, 30_000); break; } catch { execFileSync("sleep", ["8"]); }
  }
  await sleep(600);
}
async function ctl(action, method = "GET") {
  let last = null;
  for (let i = 0; i < 30; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:18199/${action}`, { method, signal: AbortSignal.timeout(30_000) });
      return await r.json();
    } catch (e) { last = e; await sleep(1_000); }
  }
  throw last ?? new Error(`ctl ${action} unreachable (tunnel down)`);
}
async function hits() {
  for (let i = 0; i < 20; i++) {
    try {
      const r = await fetch("http://127.0.0.1:18199/hits", { signal: AbortSignal.timeout(8_000) });
      return await r.json();
    } catch { await sleep(1_000); }
  }
  return null;
}
/** Worker hit counters read gateway-side over the private fabric — available
 *  even while no cell-plane ctl surface is up (stock serve leg). */
function gwHits() {
  const r = gwAdmin(`echo -n "A="; curl -s --max-time 6 http://${CLOUD.workerPriv}:18101/__hits; echo; echo -n "B="; curl -s --max-time 6 http://${CLOUD.workerPriv}:18102/__hits`);
  try {
    return {
      a: JSON.parse(/A=(\{[^}]*\})/.exec(r.output)?.[1]),
      b: JSON.parse(/B=(\{[^}]*\})/.exec(r.output)?.[1]),
    };
  } catch { return null; }
}

// ---- stock `ecf serve` (the REAL operator restart) ----------------------------
const SERVE_LOG = "/home/ubuntu/serve-cj6e3.log";
const SERVE_CONFIG = "/opt/runx/ecf-cj6e3.json";
const PROFILE_PATH = "/opt/runx/var-private-i460/profile-gen2.json";
async function writeServeConfig() {
  const cfg = {
    deployment: "deployment-cj6e3",
    tenant: "tenant-cj6e3",
    dbPath: DB_GW,
    listen: { host: "127.0.0.1", port: 18190 },
    gate: {
      resolverIps: ["10.0.0.2"], proxyEndpoints: [], internalCidrs: ["10.0.0.0/8"],
      metadataEndpoints: [], enforcerId: "nft-cj6e3", enforcerRevision: "r1",
      heartbeatTimeoutMs: 30000,
    },
    v06: {
      ingress: {
        enabled: true, provider: "operator_proxy", providerProfileRef: "operator-one",
        approvedCellIngressIdentityRef: "guard-cj6-e3", publicExposureEnabled: true,
      },
    },
  };
  const body = JSON.stringify(cfg);
  await sshRemote(`mkdir -p /opt/runx/var-private-i460 && chmod 700 /opt/runx/var-private-i460 && cat > ${SERVE_CONFIG} <<'EOF'\n${body}\nEOF\nchmod 644 ${SERVE_CONFIG}`);
}
async function writeProfile(factsB) {
  const now = Date.now();
  const profile = {
    approval: {
      exposure_id: "exposure-cj6e3", service_id: "service-cj6e3",
      effective_tenant: "tenant-cj6e3", deployment_id: "deployment-cj6e3",
      visibility: "public", protocol: "https", public_visibility_approved: true,
      policy_revision: "operator-policy-cj6e3-r1",
      approved_cell_ingress_identity: "guard-cj6-e3",
      private_target_ref: "cell-private:service-cj6e3",
      route_generation: 2,
      expires_at: new Date(now + 50 * 60_000).toISOString(),
      receipt_nonce: NONCE_G2,
    },
    publicOrigin: PUBLIC_URL,
    approvedEdgeLeaseUntil: new Date(now + 55 * 60_000).toISOString(),
    explicitPublicConfirmation: true,
  };
  await sshRemote(`cat > ${PROFILE_PATH} <<'EOF'\n${JSON.stringify(profile)}\nEOF\nchmod 600 ${PROFILE_PATH} && ls -la ${PROFILE_PATH}`);
  return profile;
}
async function startAgentB() {
  const env = [
    `I460_RUN=${RUN}`, `I460_EVENTS=${GW_HERE}/events-remote.ndjson`,
    `I460_FACTS=${GW_HERE}/var/facts-b-${RUN}.json`,
    `I460_WORKER_HOST=${CLOUD.workerPriv}`,
    `I460_AGENT_SECRET=${AGENT_SECRET}`,
  ].join(" ");
  // "cd X && nohup ... &" is poison over ssh: && groups into a subshell that
  // keeps the session's stdout open while it waits on the daemon, so the ssh
  // session never closes and every execFileSync hits its timeout (the daemon
  // DID start remotely). With ";" the backgrounded job is a single fully-
  // redirected command — the channel closes immediately. (run9/10 root cause)
  await sshRemote(`fuser -k 28199/tcp 2>/dev/null; [ -f /tmp/i460-agent-b.pid ] && kill $(cat /tmp/i460-agent-b.pid) 2>/dev/null; sleep 1; cd /opt/runx; nohup env ${env} /usr/local/bin/node --experimental-transform-types ${GW_HERE}/agent.mjs >> /home/ubuntu/agent-b-${RUN}.log 2>&1 < /dev/null & echo $! > /tmp/i460-agent-b.pid; echo "AGENT_PID=$(cat /tmp/i460-agent-b.pid)"`);
}
async function startServe() {
  const env = [
    `ECF_AGENT_SECRET=${AGENT_SECRET}`,
    `ECF_V06_OPERATOR_LOOPBACK_PORT=18100`,
    `ECF_V06_OPERATOR_BEARER_SECRET=${OP_BEARER}`,
    `ECF_V06_APPROVED_TARGET_REF=cell-private:service-cj6e3`,
    `ECF_V06_APPROVED_TARGET_IPV4=${CLOUD.workerPriv}`,
    `ECF_V06_APPROVED_TARGET_PORT=18102`,
  ].join(" ");
  await sshRemote(`fuser -k 18190/tcp 18100/tcp 2>/dev/null; sleep 1; cd /opt/runx; nohup env ${env} /usr/local/bin/node --experimental-transform-types packages/cli/src/main.ts serve --dev --config ${SERVE_CONFIG} --operator-exposure-profile ${PROFILE_PATH} >> ${SERVE_LOG} 2>&1 < /dev/null & echo "SERVE_PID=$!"`);
}
async function stopServe() {
  const r = gwAdmin(`pkill -TERM -f 'packages/cli/src/main.ts [s]erve' 2>/dev/null; sleep 2; fuser -k 18190/tcp 18100/tcp 2>/dev/null; sleep 1; echo stopped; tail -c 900 ${SERVE_LOG}`);
  return r.output;
}
/** Wait until the serve log reports the publish outcome; returns the log tail. */
async function awaitServeOutcome(deadlineMs = 6 * 60_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const r = gwAdmin(`grep -E "approved operator Exposure published|publication not qualified|outcome unknown|listening on" ${SERVE_LOG} | tail -6`);
    if (/approved operator Exposure published/.test(r.output)) return { outcome: "HEALTHY", log: r.output };
    if (/not qualified|outcome unknown/.test(r.output)) return { outcome: "REFUSED", log: r.output };
    await sleep(5_000);
  }
  return { outcome: "TIMEOUT", log: "" };
}

// ==============================================================================
async function main() {
  log("ENV", "start", "CJ6 final restart oracle begin (REAL external https, SG cell)", {
    host: HOST, public_url: PUBLIC_URL, gateway: CLOUD.gatewayId, eip: CLOUD.eip, worker: CLOUD.workerPriv,
  });
  startCtlTunnel();
  await sleep(2_500);

  // ---------- R1: gen1 publish, same FQDN 200 worker A
  const st0 = await startCell("full");
  // The product loopback proxy fails CLOSED on tokenless requests (403
  // "request denied"). The public client authenticates end-to-end with the
  // per-compose operator bearer surfaced by ctl /state (run9 contract).
  const BEARER1 = st0.operator_bearer;
  const h0 = await hits();
  const r1a = await curlPublic("/e/exposure-cj6e3/", { token: BEARER1 });
  const r1b = await curlPublic("/e/exposure-cj6e3/", { token: BEARER1 });
  const r1anon = await curlPublic("/e/exposure-cj6e3/");
  const h1 = await hits();
  const rv1 = await curlVantage("/e/exposure-cj6e3/", { token: BEARER1 });
  const r1ok = BEARER1 != null && BEARER1.length >= 32 &&
    r1a.status === 200 && /worker-response-A/.test(r1a.body) && r1b.status === 200 &&
    /worker-response-A/.test(r1b.body) && r1anon.status === 403 &&
    h1?.a?.hits === h0?.a?.hits + 2 && rv1.status === 200 && /worker-response-A/.test(rv1.body);
  log("R1", "requests", "gen1 public publish; same FQDN 200 worker-response-A x2 + vantage; tokenless fenced 403", {
    r1a: r1a.status, r1b: r1b.status, anon: r1anon.status, vantage: rv1.status, hitsBefore: h0?.a?.hits, hitsAfter: h1?.a?.hits,
    exposure: st0.exposure, factsA: st0.factsA });
  verdict("R1", r1ok ? "PASS" : "FAIL", "same FQDN served worker A 200 x2 through the real public https path (gen1 public route, operator bearer); worker counter +2; tokenless request fail-closed 403; gateway hairpin corroborated", { r1a: r1a.status, r1b: r1b.status, anon: r1anon.status, vantage: rv1.status });

  // ---------- R2: revoke A owner/lease -> 503, exposure record untouched
  const rel = await ctl("release-allocation", "POST");
  const r2a = await curlPublic("/e/exposure-cj6e3/", { token: BEARER1 });
  const r2b = await curlPublic("/e/exposure-cj6e3/", { token: BEARER1 });
  const st2 = await ctl("state");
  const r2ok = (rel.status === "RELEASED" || rel.status === "ALREADY_RELEASED") &&
    r2a.status === 503 && r2b.status === 503 &&
    st2.exposure?.state === "HEALTHY" && st2.exposure?.revision === st0.exposure?.revision;
  log("R2", "revoke", "real ALLOC001 release of owner A lease -> public 503 x2; exposure record untouched", {
    release: rel, r2a: r2a.status, r2b: r2b.status, exposure: st2.exposure });
  verdict("R2", r2ok ? "PASS" : "FAIL", "lease-level revocation immediately 503s the public route while the exposure record stays HEALTHY gen1 (revocation is CP-currentness, not route mutation)", { release: rel.status, r2a: r2a.status, r2b: r2b.status });

  // ---------- R3: env-b READY + bounded re-admission via shipped command
  const sB = await ctl("setup-b", "POST");
  const rebind = await ctl("rebind", "POST");
  const stale = await ctl("evidence-stale", "POST");
  const st3 = await ctl("state");
  const r3ok = sB.ok === true && rebind.ok === true && rebind.readmit?.phase === "ADMITTED" &&
    rebind.runningB?.state === "READY" && stale.stale != null && stale.stale.state !== "READY" &&
    st3.service?.state === "READY" && st3.service?.owner_id === sB.facts.owner_id;
  log("R3", "rebind", "bounded re-admission ADMITTED -> READY(B); stale owner-A evidence fence", {
    factsB: sB.facts, readmit: rebind.readmit, runningB: rebind.runningB, stale: stale.stale, service: st3.service });
  verdict("R3", r3ok ? "PASS" : "FAIL", "shipped service.setDesired re-admitted the pinned service onto replacement owner B (ADMITTED), worker-B authenticated evidence marked READY(B); old owner-A evidence replay DENIED", { readmit: rebind.readmit?.phase, runningB: rebind.runningB?.state, stale: stale.stale?.state });

  // ---------- R4: kill cell-plane; stock ecf serve restart with gen2 profile
  // Anchor worker-A's counter AFTER all R1 A-traffic (incl. the vantage hit):
  // h1 was captured before rv1, so anchoring "A frozen" on h1 is off-by-one.
  const hA1 = await gwHits();
  await stopCell();
  let r4down = await curlPublic("/e/exposure-cj6e3/", { timeout: 15 });
  log("R4", "outage", "cell-plane killed; public path before restart", { status: r4down.status });
  await writeServeConfig();
  const profile = await writeProfile(sB.facts);
  log("R4", "profile", "protected operator profile written (0600, uid-owned dir 0700)", {
    gen: profile.approval.route_generation, nonce: profile.approval.receipt_nonce,
    expires_at: profile.approval.expires_at, edgeUntil: profile.approvedEdgeLeaseUntil, publicOrigin: profile.publicOrigin });
  await sshRemote(`rm -f ${SERVE_LOG}`);
  await startAgentB();
  await sleep(1_500);
  await startServe();
  const so = await awaitServeOutcome();
  const g4a = await curlPublic("/e/exposure-cj6e3/", { token: OP_BEARER });
  const g4b = await curlPublic("/e/exposure-cj6e3/", { token: OP_BEARER });
  let hB4 = await gwHits();
  if (hB4 == null) { await sleep(3_000); hB4 = await gwHits(); }
  const rv4 = await curlVantage("/e/exposure-cj6e3/", { token: OP_BEARER });
  const r4ok = so.outcome === "HEALTHY" && (r4down.status === 503 || r4down.status === 0) &&
    g4a.status === 200 && /worker-response-B/.test(g4a.body) && g4b.status === 200 && /worker-response-B/.test(g4b.body) &&
    rv4.status === 200 && /worker-response-B/.test(rv4.body) && hB4 != null && hA1 != null &&
    hB4.b?.hits >= 2 && hB4.a?.hits === hA1.a?.hits;
  log("R4", "restart", "stock ecf serve + gen2 protected profile -> publish outcome; same FQDN 200 worker-response-B", {
    downBefore: r4down.status, serveOutcome: so.outcome, serveLog: so.log.slice(0, 400),
    g4a: g4a.status, g4b: g4b.status, vantage: rv4.status, hitsA_anchor: hA1?.a?.hits, hitsA: hB4?.a?.hits, hitsB: hB4?.b?.hits });
  verdict("R4", r4ok ? "PASS" : "FAIL", "STOCK `ecf serve` restart with a new-generation protected Operator Profile (gen2, fresh nonce, worker-B private target) on the SAME durable store published HEALTHY; the same FQDN recovered 200 and traffic verifiably reached worker B (worker A frozen)", { serveOutcome: so.outcome, g4a: g4a.status, g4b: g4b.status, vantage: rv4.status });
  if (so.outcome !== "HEALTHY") {
    const tail = gwAdmin(`tail -c 2000 ${SERVE_LOG}`).output;
    log("R4", "serve-log-tail", "stock serve log on non-HEALTHY", tail.slice(0, 1200));
  }

  // ---------- R5: fences on the same durable DB
  await stopServe();
  await startCell("fence");
  const fences = {};
  const fenceDefs = [
    ["replayGen1", `gen=1&nonce=${st0.nonce_g1}`, "old generation replay"],
    ["dupNonceGen3", `gen=3&nonce=${NONCE_G2}`, "next generation, reused nonce"],
    ["skippedGen4", `gen=4&nonce=nonce-g4-${randomBytes(6).toString("hex")}`, "generation skip"],
    ["foreignService", `gen=3&nonce=nonce-g3f-${randomBytes(6).toString("hex")}&service=service-cj6e3-scratch`, "foreign service id"],
  ];
  for (const [name, qs, why] of fenceDefs) {
    fences[name] = await ctl(`fence-publish?${qs}`, "POST");
    log("R5", "fence", `${name} (${why})`, fences[name]);
  }
  const fencesHeld = Object.values(fences).every((f) => f.ok === true && f.result?.state !== "HEALTHY") &&
    fences.replayGen1?.before?.state === "HEALTHY" && fences.replayGen1?.before?.route_generation === 2 &&
    Object.values(fences).every((f) => f.after?.revision === f.before?.revision && f.after?.state === "HEALTHY");
  verdict("R5", fencesHeld ? "PASS" : "FAIL", "old Owner route replay, duplicate nonce, skipped generation and foreign service all refused non-HEALTHY; the durable exposure record stayed HEALTHY gen2 with an UNCHANGED revision across every attempt", {
    states: Object.fromEntries(Object.entries(fences).map(([k, v]) => [k, v.result?.state ?? "error"])) });
  await stopCell();

  // ---------- R6: idempotent restart with the SAME gen2 profile
  await sshRemote(`rm -f ${SERVE_LOG}`);
  await startServe();
  const so2 = await awaitServeOutcome(3 * 60_000);
  const g6 = await curlPublic("/e/exposure-cj6e3/", { token: OP_BEARER });
  const rv6 = await curlVantage("/e/exposure-cj6e3/", { token: OP_BEARER });
  const replayRefused = so2.outcome === "REFUSED" && /route already published/.test(so2.log);
  const r6ok = replayRefused && g6.status === 200 && /worker-response-B/.test(g6.body) && rv6.status === 200;
  log("R6", "idempotent-restart", "same profile restart -> publisher replay refusal; route keeps serving B", {
    serveOutcome: so2.outcome, log: so2.log.slice(0, 300), g6: g6.status, vantage: rv6.status });
  verdict("R6", r6ok ? "PASS" : "FAIL", "restarting stock `ecf serve` with the exact same profile hit the publisher idempotency wall (route already published; no external replay) and KEPT SERVING worker B 200 — a restart is safe and non-mutating", { serveOutcome: so2.outcome, g6: g6.status });

  // ---------- evidence capture (before teardown)
  const stopOut = await stopServe();
  gwAdmin(`[ -f /tmp/i460-agent-b.pid ] && kill $(cat /tmp/i460-agent-b.pid) 2>/dev/null; true`);
  await sleep(1_000);
  const dbSnap = gwAdmin(`cp ${DB_GW} /home/ubuntu/cp-cj6e3-final.sqlite && ls -la /home/ubuntu/cp-cj6e3-final.sqlite`);
  log("EVIDENCE", "capture", "serve stopped; DB snapshot taken", { stop: stopOut.slice(-400), db: dbSnap.output.slice(0, 200) });
  try {
    execFileSync("scp", ["-i", SSH_KEY, "-o", "StrictHostKeyChecking=accept-new", ...SSH_MUX,
      `ubuntu@${CLOUD.eip}:/home/ubuntu/cp-cj6e3-final.sqlite`, join(HERE, "cp-cj6e3-final.sqlite")], { timeout: 120_000 });
    execFileSync("scp", ["-i", SSH_KEY, "-o", "StrictHostKeyChecking=accept-new", ...SSH_MUX,
      `ubuntu@${CLOUD.eip}:${GW_HERE}/events-remote.ndjson`, join(HERE, "events-remote.ndjson")], { timeout: 120_000 });
    for (const f of [`cell-${RUN}-full.log`, `cell-${RUN}-fence.log`, `agent-b-${RUN}.log`, `serve-cj6e3.log`]) {
      try { execFileSync("scp", ["-i", SSH_KEY, "-o", "StrictHostKeyChecking=accept-new", ...SSH_MUX, `ubuntu@${CLOUD.eip}:/home/ubuntu/${f}`, join(HERE, f)], { timeout: 60_000 }); } catch {}
    }
    log("EVIDENCE", "capture", "remote evidence pulled to WSL harness dir", {});
  } catch (e) { log("EVIDENCE", "capture-failed", String(e).slice(0, 300), {}); }

  const summary = {
    at: new Date().toISOString(), host: HOST, public_url: PUBLIC_URL,
    eip: CLOUD.eip, gateway: CLOUD.gatewayId, worker: CLOUD.workerId, worker_priv: CLOUD.workerPriv,
    source: "7f38e7825aca2e3bf462f93bf48d42d7d96d0755 + bounded Service re-admission repair (task/runx-i460-cj6final)",
    topology: "sg-cell: nginx TLS edge (real LE cert) -> product operator proxy 18100 -> worker private VPC IP",
    results,
  };
  writeFileSync(join(HERE, "e3-result.json"), JSON.stringify(summary, null, 2));
  log("DONE", "summary", "driver complete", { results: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.status])) });
  stopCtlTunnel();
}
// Keep-alive: every long-lived child here is detached+unref'd, so a drained
// event loop would exit(0) silently mid-oracle (observed twice on WSL). A
// ref'd idle timer makes an early exit impossible; a real end clears it.
const keepAlive = setInterval(() => {}, 60_000);
main().catch((e) => {
  log("FATAL", "driver", String(e?.stack ?? e).slice(0, 1200));
  try { writeFileSync(join(HERE, "e3-result.json"), JSON.stringify({ at: new Date().toISOString(), fatal: String(e).slice(0, 500), results }, null, 2)); } catch {}
  stopCtlTunnel();
  process.exit(1);
}).finally(() => clearInterval(keepAlive));

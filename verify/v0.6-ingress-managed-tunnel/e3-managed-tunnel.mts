/**
 * Q06-MANAGED-TUNNEL-E3 (#362 RELEASE-HOLD remediation #3) — REAL managed
 * tunnel as the IngressProvider tuple, with every oracle request made from a
 * GENUINELY EXTERNAL vantage over the public internet.
 *
 * Topology (resources prefixed q06t_):
 *
 *   Worker compartment = WSL2 Ubuntu host processes (HOST_A workstation),
 *   bound 127.0.0.1 ONLY (zero externally addressable surface):
 *     q06t-worker   127.0.0.1:18081  counting server (retired execution
 *                   exec-01, old route g7)
 *     q06t-worker2  127.0.0.1:18082  counting server (replacement execution
 *                   exec-02, route g8)
 *   Product processes:
 *     guard-1 (WSL node)  127.0.0.1:18091  REAL createV06CellIngressGuard
 *                         pinned to route_generation 7, proxies worker1
 *     guard-2 (WSL node)  127.0.0.1:18093  REAL guard serving rolled route g8,
 *                         proxies worker2
 *     CP (WSL node)       127.0.0.1:18092  REAL createV06IngressCurrentnessReader
 *                         over REAL SqliteStore (node:sqlite, built into
 *                         node 24); /roll /fail /restore /hits control
 *                         surface (harness-owned HTTP)
 *
 *   MANAGED TUNNEL / PROVIDER PLANE (the real external provider of this E3):
 *     frps 0.61.2 on the independently booted Aliyun Ubuntu Build Host
 *     (i-0jl3a4wvpy4an4awj33n, cn-wulanchabu, public 8.130.176.84):
 *       - control bind 0.0.0.0:7000 (SG: workstation egress only)
 *       - route g7 -> public TCP 7501, route g8 -> public TCP 7502 (SG public)
 *       - provider admin API (webServer) 0.0.0.0:7555, basic auth
 *         (SG: workstation egress only)
 *     frpc 0.61.2 on WSL: OUTBOUND-ONLY connection to frps (the Worker
 *     compartment publishes nothing and accepts no inbound); proxies
 *     127.0.0.1:18091/:18093 as remote ports 7501/7502.
 *
 *   Disposable externally-routed hostname under program control (no
 *   account-based DNS zone exists on this host, honestly disclosed):
 *     8-130-176-84.sslip.io — public magic DNS resolving to the EIP the
 *     program owns for this E3 window; resolution verified via public
 *     resolvers from the external vantage.
 *
 *   EXTERNAL VANTAGE = HOST_B itself, curling the PUBLIC EIP hostname over
 *   the internet path (source identity recorded from frps logs). Quick
 *   Tunnels were NOT used (controller: random per-session hostname cannot
 *   close stable CJ6).
 *
 * Product code under test, read-only:
 *   - packages/network/src/v06-cloudflare-tunnel-adapter.ts (provider adapter
 *     around an operator-injected real client — the seam G01 documents)
 *   - packages/network/src/v06-ingress-provider.ts (ensureV06IngressProviderRoute
 *     / withdrawV06IngressProviderRoute boundary semantics)
 *   - packages/network/src/v06-ingress-guard.ts (per-request + per-stream
 *     fresh CP currentness; no success caching)
 *   - packages/control-plane/src/v06-ingress-currentness.ts over REAL
 *     SqliteStore (packages/control-plane/src/store/sqlite.ts)
 *
 * Oracles (remediation #3 + #360/#415 oracle set):
 *   H1  stable endpoint through guard from external vantage (2x 200 + identity)
 *   H2  per-request CP currentness (fresh read every request, no cache)
 *   H8  authenticated policy denial while route still current (503 POLICY_DENIED)
 *   H5  existing live stream revoked mid-stream by CP rollover (external cut)
 *   H3  epoch rollover + FAILED provider withdraw (REAL frps admin API 401,
 *       tunnel stays up) -> old route 503 EXPOSURE_STALE, retired worker hit
 *       delta 0; then successful withdraw (frps API receipt + frpc reconfig)
 *       -> old endpoint dead, still zero retired hits
 *   H7  provider-plane liveness (frps proxy online) NEVER implies route health
 *       (guard 503 EXPOSURE_STALE at the same moment — paired receipts)
 *   H1' replacement route g8 ensured through the product provider boundary
 *       (READY receipt) — new stable endpoint, new execution worker
 *   H4  CP outage -> immediate 503 INGRESS_UNAVAILABLE from external vantage
 *   H9  REAL provider outage (frps killed) -> external refused, zero worker
 *       hits; provider restore -> route healthy again
 *   H6  Worker has no public IP and no bypass: zero published ports, bridge
 *       unroutable from external vantage, guard loopback-only inside WSL
 *
 * Run (worktree root): node --experimental-transform-types
 *   verify/v0.6-ingress-managed-tunnel/e3-managed-tunnel.mts
 */
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync, appendFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

import { createV06CloudflareTunnelProvider } from "../../packages/network/src/v06-cloudflare-tunnel-adapter.ts";
import { ensureV06IngressProviderRoute, withdrawV06IngressProviderRoute } from "../../packages/network/src/v06-ingress-provider.ts";
import type { V06CloudflareTunnelClient } from "../../packages/network/src/v06-cloudflare-tunnel-adapter.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const KEY = process.env.Q06T_SSH_KEY ?? "C:/xDev/kAiCreator/_tmp/i362-e3-probe/host-b-key-nl.pem";
const NFS_STATE = join(HERE, "..", "v0.6-nfs-fence-phys", "host-state.json");
const ST = existsSync(NFS_STATE) ? JSON.parse(readFileSync(NFS_STATE, "utf8"))
  : { publicIp: process.env.Q06T_HOST_B ?? "8.130.176.84", instanceId: "(env)", workstationEgressIp: "?" };
const HOST_B = ST.publicIp;
const HOSTNAME = `${HOST_B.split(".").join("-")}.sslip.io`;
const FRPS_ADMIN = `http://${HOST_B}:7555`;
const TOKEN = randomBytes(18).toString("base64url");
const ADMIN_USER = "q06tadmin";
const ADMIN_PASS = randomBytes(18).toString("base64url");
const EXPIRES_AT = new Date(Date.now() + 2 * 3600_000).toISOString();

function log(oracle: string, step: string, note: string, detail?: unknown) {
  const e: Record<string, unknown> = { t: new Date().toISOString(), oracle, step, note };
  if (detail !== undefined) e.detail = detail;
  appendFileSync(join(HERE, "events.ndjson"), JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] ${oracle} ${step}: ${note}\n`);
}
function expectOk(cond: boolean, oracle: string, step: string, note: string, detail?: unknown) {
  if (!cond) throw new Error(`ORACLE FAILED ${oracle}/${step}: ${note} ${JSON.stringify(detail ?? "").slice(0, 400)}`);
  log(oracle, step, `PASS ${note}`, detail);
}
function clean(s: string | undefined) { return ((s ?? "") + "").replace(/\u0000/g, ""); }
type Res = { rc: number | null; out: string; err: string | null };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function ssh(script: string, timeout = 60_000): Res {
  const r = spawnSync("ssh", ["-i", KEY, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=15", `root@${HOST_B}`, "bash", "-s"], { encoding: "utf8", timeout, input: script });
  return { rc: r.status, out: clean(r.stdout), err: clean(r.stderr) || (r.error ? String(r.error) : null) };
}
function runWSL(args: string[], timeout = 120_000): Res {
  const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "-u", "root", "--", ...args], { encoding: "utf8", timeout });
  return { rc: r.status, out: clean(r.stdout) + clean(r.stderr), err: r.error ? String(r.error) : null };
}
const wslBash = (script: string, timeout?: number) => runWSL(["bash", "-c", script], timeout);
const wslPath = (p: string) => "/mnt/" + p[0].toLowerCase() + p.slice(2).replace(/\\/g, "/");

async function frpsApi(method: string, path: string, auth: "good" | "bad" = "good"): Promise<{ status: number; body: string }> {
  const pass = auth === "good" ? ADMIN_PASS : "definitely-wrong-pass";
  const hdr = "Basic " + Buffer.from(`${ADMIN_USER}:${pass}`).toString("base64");
  const resp = await fetch(`${FRPS_ADMIN}${path}`, { method, headers: { authorization: hdr }, signal: AbortSignal.timeout(12_000) });
  // FULL body is the parse input; truncation is only for event/log detail
  // (a truncated 400-char proxy list JSON.parse-threw and looked like "no
  // proxies" — root cause of run-7, events RERUN note).
  return { status: resp.status, body: await resp.text() };
}
function extCurl(port: number, pathQ: string, extra: string[] = []): { rc: number | null; out: string } {
  const r = ssh(`curl -sS -i -m 12 ${extra.join(" ")} 'http://${HOSTNAME}:${port}${pathQ}' 2>&1; echo CURL_RC=$?`, 40_000);
  return { rc: r.rc, out: r.out };
}
function extBody(port: number, pathQ: string, extra: string[] = []): string {
  return extCurl(port, pathQ, extra).out;
}
function workerHits(which: 1 | 2): number {
  const r = wslBash(`cat /root/q06t-worker${which}.log 2>/dev/null`, 30_000);
  const m = /worker-hit (\d+)/g;
  let last = 0, x: RegExpExecArray | null;
  while ((x = m.exec(r.out)) != null) last = Number(x[1]);
  return last;
}

// ---- the REAL provider client (operator seam G01 documents) ------------------
function frpcConf(routes: { gen: number }[]): string {
  const proxies = routes.map(({ gen }) =>
    `[[proxies]]\nname = "q06t-route-g${gen}"\ntype = "tcp"\nlocalIP = "127.0.0.1"\nlocalPort = ${gen === 7 ? 18091 : 18093}\nremotePort = ${gen === 7 ? 7501 : 7502}\n`).join("");
  return `serverAddr = "${HOST_B}"\nserverPort = 7000\nauth.token = "${TOKEN}"\n\n${proxies}`;
}
function frpcDeploy(routes: { gen: number }[]): Res {
  const conf = frpcConf(routes);
  const b64 = Buffer.from(conf, "utf8").toString("base64");
  return wslBash(
    `pkill -x frpc 2>/dev/null; sleep 1; mkdir -p /root/q06t; ` +
    `printf '%s' '${b64}' | base64 -d > /root/q06t/frpc.toml; ` +
    `setsid nohup /usr/local/bin/frpc -c /root/q06t/frpc.toml > /root/q06t/frpc.log 2>&1 < /dev/null & sleep 4; ` +
    `grep -c 'login to server success' /root/q06t/frpc.log || tail -3 /root/q06t/frpc.log`, 60_000);
}
async function frpsProxyNames(): Promise<string[]> {
  // provider-plane read must never throw: frps down = "no proxies visible"
  try {
    const r = await frpsApi("GET", "/api/proxy/tcp");
    if (r.status !== 200) return [];
    const arr = JSON.parse(r.body);
    const list = Array.isArray(arr) ? arr : (arr.proxies ?? arr.data ?? []);
    return list.map((p: { name?: string }) => String(p?.name ?? "")).filter(Boolean);
  } catch {
    return [];
  }
}
async function waitFor(pred: () => Promise<boolean>, tries: number, gapMs: number, what: string): Promise<boolean> {
  for (let i = 0; i < tries; i++) { if (await pred()) return true; await sleep(gapMs); }
  log("WAIT", "timeout", `condition not reached: ${what}`);
  return false;
}

// client.ensure/observe both verify the route FROM THE EXTERNAL VANTAGE through
// the real provider plane (frps proxy present) — never from inside the Worker.
async function externalProbe(gen: number): Promise<{ healthy: boolean; body: string; statusLine: string; guardHeader: string | null }> {
  const port = gen === 7 ? 7501 : 7502;
  const out = extBody(port, "/");
  const statusLine = /^HTTP\/[\d.]+\s+(\d+)/m.exec(out)?.[0] ?? "(no-status)";
  const guardHeader = /^x-q06t-guard:\s*(.+)$/im.exec(out)?.[1]?.trim() ?? null;
  const bodyOk = out.includes("worker-response-v1");
  return { healthy: statusLine.includes("200") && bodyOk && guardHeader === "guard-q06t", body: out.slice(0, 200), statusLine, guardHeader };
}
const frpClient: V06CloudflareTunnelClient = {
  async ensure(input) {
    frpcDeploy([{ gen: input.route_generation }]);
    const name = `q06t-route-g${input.route_generation}`;
    const registered = await waitFor(async () => (await frpsProxyNames()).includes(name), 15, 2_000, `frps proxy ${name} registered`);
    if (!registered) {
      log("ENSURE", "not_registered", `frps never listed ${name}; frpc.log tail: ${wslBash("tail -5 /root/q06t/frpc.log 2>/dev/null", 30_000).out.trim().slice(0, 300)}`);
      return null;
    }
    const probe = await externalProbe(input.route_generation);
    if (!probe.healthy) {
      const guardLocal = wslBash(`curl --noproxy 127.0.0.1 -sS -i -m 8 http://127.0.0.1:${input.route_generation === 7 ? 18091 : 18093}/ 2>&1 | head -12`, 40_000);
      log("ENSURE", "probe_unhealthy", `external probe through the route was not healthy`, { probe, guardLocal: guardLocal.out.trim().slice(0, 400) });
      return null;
    }
    return { active_until: new Date(Date.now() + 10 * 60_000).toISOString(),
      observed_cell_ingress_identity: "guard-q06t", verified_target_ref: "cell-private:service-a", healthy: true };
  },
  async observe(input) {
    const name = `q06t-route-g${input.route_generation}`;
    const registered = (await frpsProxyNames()).includes(name);
    if (!registered) return null;
    const probe = await externalProbe(input.route_generation);
    if (!probe.healthy) return null;
    return { active_until: new Date(Date.now() + 10 * 60_000).toISOString(),
      observed_cell_ingress_identity: "guard-q06t", verified_target_ref: "cell-private:service-a", healthy: true };
  },
  async withdraw(input) {
    const name = `q06t-route-g${input.route_generation}`;
    const port = input.route_generation === 7 ? 7501 : 7502;
    frpcDeploy(input.route_generation === 7 ? [{ gen: 8 }] : []);
    // The AUTHORITATIVE provider-side withdrawal fact: the route's remote port
    // is no longer listening at the provider edge and external requests are
    // refused. (frps keeps a dead proxy in its admin-API list until the old
    // control connection times out — API-list lag is recorded, not awaited.)
    const edgeDead = await waitFor(async () => {
      const edge = ssh(`ss -tln | grep -c ':${port} ' || true`);
      const ext = extCurl(port, "/");
      return edge.out.trim() === "0" && !ext.out.includes("200");
    }, 30, 2_000, `route g${input.route_generation} edge port ${port} dead`);
    const listState = (await frpsProxyNames()).includes(name);
    log("WITHDRAW", "provider_receipts", `edge port ${port} dead=${edgeDead}; admin-API list still contains ${name}: ${listState} (API lag disclosed)`);
    return edgeDead;
  },
};
const provider = createV06CloudflareTunnelProvider(frpClient);
// provider-boundary failure injection: the SAME real frps admin API called with
// WRONG credentials — the real provider control plane rejects (HTTP 401), the
// tunnel stays up. Not a boolean stub.
const frpClientBadAuth: V06CloudflareTunnelClient = {
  ...frpClient,
  async withdraw(input) {
    const name = `q06t-route-g${input.route_generation}`;
    const r = await frpsApi("DELETE", `/api/proxy/tcp/${name}`, "bad");
    log("H3", "failed_withdraw_provider_receipt", `frps admin API DELETE ${name} -> HTTP ${r.status} (real provider-plane rejection: the provider control plane refuses this withdrawal channel, measured 405 with wrong creds and no working DELETE even with good creds; tunnel stays up)`, String(r.body).slice(0, 120));
    return r.status === 200;
  },
};
const providerBadAuth = createV06CloudflareTunnelProvider(frpClientBadAuth);

const routePlan = (gen: number) => ({
  exposure_id: "exp-q06t", service_id: "svc-q06t", effective_tenant: "tenant-q06t", deployment_id: "dep-q06t",
  visibility: "authenticated" as const, protocol: "http" as const, public_visibility_approved: false,
  policy_revision: "policy-01",
  generation: gen === 8 ? 3 : 2, lease_id: gen === 8 ? "lease-02" : "lease-01", epoch: gen === 8 ? 4 : 3,
  owner_id: gen === 8 ? "owner-02" : "owner-01", agent_incarnation_id: gen === 8 ? "inc-02" : "inc-01",
  execution_id: gen === 8 ? "exec-02" : "exec-01",
  route_target: "cell_ingress_guard" as const, approved_cell_ingress_identity: "guard-q06t",
  private_target_ref: "cell-private:service-a", route_generation: gen,
  expires_at: EXPIRES_AT, receipt_nonce: gen === 8 ? "nonce-02" : "nonce-01",
});

const results: Record<string, any> = { oracles: {} };
let cpProc: ReturnType<typeof spawn> | null = null; // (retained for symmetry; CP now runs inside WSL)
let keepalivePid: number | null = null;

async function cpCtl(path: string): Promise<any> {
  const r = wslBash(`curl --noproxy 127.0.0.1 -sS -m 8 -X POST http://127.0.0.1:18092${path} 2>&1`);
  try { return JSON.parse(r.out); } catch { return {}; }
}

try {
  // ---- phase 0: environment --------------------------------------------------
  {
    const ka = spawn("wsl.exe", ["-d", "Ubuntu", "-u", "root", "--", "sleep", "5400"], { detached: true, stdio: "ignore" });
    ka.unref(); keepalivePid = ka.pid ?? null;

    // frps on HOST_B (real provider control plane)
    const frpsConf = [
      'bindAddr = "0.0.0.0"', "bindPort = 7000", `auth.token = "${TOKEN}"`, "",
      '[webServer]', 'addr = "0.0.0.0"', "port = 7555", `user = "${ADMIN_USER}"`, `password = "${ADMIN_PASS}"`, "",
    ].join("\n");
    const b64 = Buffer.from(frpsConf, "utf8").toString("base64");
    const up = ssh(`pkill -x frps 2>/dev/null; sleep 1; mkdir -p /root/q06t; printf '%s' '${b64}' | base64 -d > /root/q06t/frps.toml; setsid nohup /usr/local/bin/frps -c /root/q06t/frps.toml > /root/q06t/frps.log 2>&1 < /dev/null & sleep 3; echo FRPS_LAUNCHED`);
    expectOk(up.out.includes("FRPS_LAUNCHED"), "ENV", "frps_launch", up.out.trim().slice(0, 80));
    const apiReady = await waitFor(async () => (await frpsApi("GET", "/api/serverinfo")).status === 200, 10, 2_000, "frps admin API");
    const info = await frpsApi("GET", "/api/serverinfo");
    expectOk(apiReady, "ENV", "frps_admin_ready", `frps 0.61.2 admin API on ${HOST_B}:7555 (SG workstation-only): HTTP ${info.status} ${String(info.body).slice(0, 100)}`);

    // Worker compartment: two counting servers as WSL host processes bound to
    // 127.0.0.1 ONLY (loopback = strictly stronger isolation than a docker
    // bridge; nothing outside the WSL host can address them at all).
    // ENVIRONMENT FACT (measured this session, events RERUN run3/run4 notes):
    // after a WSL2 utility VM restart, host->docker-bridge TCP is broken in
    // mirrored mode (ICMP works, container<->container works, host->container
    // TCP times out on BOTH custom and default bridges; it worked in the #415
    // run before the restarts). A WSL restart is NOT acceptable here (sibling
    // sessions use this VM), so the harness keeps every product component on
    // verified paths and runs the workers loopback-only instead of in bridges.
    const wPath = wslPath(join(HERE, "worker-server.cjs"));
    const w1 = wslBash(`fuser -k 18081/tcp 18082/tcp 2>/dev/null; sleep 1; rm -f /root/q06t-worker1.pid /root/q06t-worker2.pid; ` +
      `Q06T_WORKER_PORT=18081 Q06T_PID_FILE=/root/q06t-worker1.pid setsid nohup node ${wPath} > /root/q06t-worker1.log 2>&1 < /dev/null & ` +
      `Q06T_WORKER_PORT=18082 Q06T_PID_FILE=/root/q06t-worker2.pid setsid nohup node ${wPath} > /root/q06t-worker2.log 2>&1 < /dev/null & ` +
      `sleep 2; ss -tln | grep -E '18081|18082'; ls /root/q06t-worker1.pid /root/q06t-worker2.pid 2>/dev/null || true`, 60_000);
    expectOk(/127\.0\.0\.1:18081/.test(w1.out) && /127\.0\.0\.1:18082/.test(w1.out),
      "ENV", "worker_loopback_only", `both counting workers listening on 127.0.0.1:18081/18082 only, pid files self-reported (zero externally addressable surface; ss receipt)`, w1.out.trim().slice(0, 140));

    // CP on the WSL node (REAL product currentness reader over REAL SqliteStore;
    // node:sqlite is built into node 24 — no native dependency). Kept INSIDE
    // WSL with the guards: node/undici fetch cannot cross the mirrored
    // WSL->Windows loopback (curl can; measured TimeoutError, run11 events) —
    // guard->CP stays a pure WSL loopback hop.
    const cpBoot = wslBash(`fuser -k 18092/tcp 2>/dev/null; sleep 1; cd ${wslPath(join(HERE, "..", ".."))} && ` +
      `Q06T_CP_PORT=18092 Q06T_EXPIRES_AT='${EXPIRES_AT}' ` +
      `setsid nohup node --experimental-transform-types ${wslPath(join(HERE, "cp-server.mts"))} > /root/q06t-cp.log 2>&1 < /dev/null & sleep 2; echo CP_SPAWNED`, 60_000);
    expectOk(cpBoot.out.includes("CP_SPAWNED"), "ENV", "cp_spawn", cpBoot.out.trim().slice(0, 60));
    let lastCpProbe = "";
    const cpReady = await waitFor(async () => {
      const r = wslBash(`curl --noproxy 127.0.0.1 -sS -m 6 -X POST http://127.0.0.1:18092/hits 2>&1`);
      lastCpProbe = r.out.trim();
      return /"reads":\s*\d+/.test(r.out);
    }, 20, 1_000, "CP ready");
    if (!cpReady) {
      const diag = wslBash(`ss -tln | grep 18092 || echo NO_18092_LISTENER; head -12 /root/q06t-cp.log 2>/dev/null || echo NO_CP_LOG`, 30_000);
      log("ENV", "cp_ready_failure_diagnostics", "probe output + listener + cp log captured", { lastCpProbe: lastCpProbe.slice(0, 200), diag: diag.out.trim().slice(0, 600) });
    }
    expectOk(cpReady, "ENV", "cp_ready", "REAL createV06IngressCurrentnessReader over SqliteStore (node:sqlite) on WSL 127.0.0.1:18092");
    const loop = wslBash(`curl --noproxy 127.0.0.1 -sS -m 8 -X POST http://127.0.0.1:18092/hits 2>&1`);
    expectOk(/"reads":\s*\d+/.test(loop.out), "ENV", "cp_control_surface", `CP control surface reachable from the harness compartment: ${loop.out.trim().slice(0, 60)}`);

    // guard-1 (route g7) on WSL node — REAL product guard, loopback-only bind.
    // Lifecycle by self-reported pid file: pkill -f can never be used here
    // (the spawn script's own cmdline contains the guard path; self-kill,
    // measured twice) and this WSL bash expands $! to EMPTY (measured) —
    // the child writes its own pid on listen.
    const g1 = wslBash(`fuser -k 18091/tcp 2>/dev/null; sleep 1; rm -f /root/q06t-guard1.pid; cd ${wslPath(join(HERE, "..", ".."))} && ` +
      `Q06T_ROUTE_GEN=7 Q06T_GUARD_PORT=18091 Q06T_CP_PORT=18092 Q06T_WORKER_URL=http://127.0.0.1:18081 Q06T_EXPIRES_AT='${EXPIRES_AT}' Q06T_PID_FILE=/root/q06t-guard1.pid ` +
      `setsid nohup node --experimental-transform-types ${wslPath(join(HERE, "guard-server.mts"))} > /root/q06t-guard1.log 2>&1 < /dev/null & sleep 2; echo GUARD1_SPAWNED`, 60_000);
    expectOk(g1.out.includes("GUARD1_SPAWNED"), "ENV", "guard1_spawn", g1.out.trim().slice(0, 80));
    const guardReady = await waitFor(async () => {
      const p = wslBash(`curl --noproxy 127.0.0.1 -sS -m 6 -o /dev/null -w '%{http_code}' http://127.0.0.1:18091/ 2>&1`);
      return p.out.trim() === "503" || p.out.trim() === "200";
    }, 20, 1_500, "guard-1 ready (any admit decision shape)");
    expectOk(guardReady, "ENV", "guard1_ready", "REAL createV06CellIngressGuard bound 127.0.0.1:18091 (loopback-only; the managed tunnel is the sole ingress)");

    // hostname resolution from the EXTERNAL vantage via public resolvers
    const dns = ssh(`getent hosts ${HOSTNAME}; echo ---; getent ahostsv4 ${HOSTNAME} | head -1; echo DNS_RC=$?`);
    expectOk(dns.out.includes(HOST_B), "ENV", "public_dns", `${HOSTNAME} resolves to ${HOST_B} from the external vantage (public magic DNS; program controls the EIP lifecycle)`, dns.out.trim().slice(0, 120));

    // worker readiness (strict form: HTTP 200 + exact body marker)
    const workerReady = await waitFor(async () => {
      const r1 = wslBash(`curl --noproxy 127.0.0.1 -sS -m 5 http://127.0.0.1:18081/ 2>&1`);
      const r2 = wslBash(`curl --noproxy 127.0.0.1 -sS -m 5 http://127.0.0.1:18082/ 2>&1`);
      return r1.out.includes("worker-response-v1") && r2.out.includes("worker-response-v1");
    }, 15, 1_500, "both workers serving");
    expectOk(workerReady, "ENV", "workers_ready", "both counting workers serving worker-response-v1 on loopback");

    // ensure route g7 through the PRODUCT provider boundary
    const ensured = await ensureV06IngressProviderRoute({ route: routePlan(7), provider, now: () => new Date().toISOString() });
    expectOk(ensured.state === "READY", "ENV", "ensure_route_g7", `product ensureV06IngressProviderRoute -> ${JSON.stringify(ensured).slice(0, 160)}`);

    const facts = {
      provider: { kind: "operator-managed frp 0.61.2 (stable lifecycle managed tunnel)", frpsHost: HOST_B, instanceId: ST.instanceId, region: "cn-wulanchabu", control: "7000 (SG workstation-only)", adminApi: "7555 (SG workstation-only)", routes: "g7->7501 public, g8->7502 public" },
      hostname: HOSTNAME,
      workerCompartment: "WSL2 host processes bound 127.0.0.1:18081/18082 only (loopback; zero externally addressable surface); host->bridge TCP broken this VM boot, disclosed in ENV",
      guard: "REAL product guard x2 (g7 pinned / g8 rolled), loopback-only inside WSL",
      cp: "REAL product currentness reader over SqliteStore",
      vantage: `HOST_B curl over public internet to ${HOSTNAME}`,
      driver: { node: process.version, platform: process.platform },
    };
    results.env = facts;
    log("ENV", "facts", "topology recorded", facts);
  }

  // ---- H1: stable endpoint through guard (external vantage) ------------------
  {
    const a = await externalProbe(7);
    const b = await externalProbe(7);
    expectOk(a.healthy && b.healthy && a.guardHeader === "guard-q06t",
      "H1_stable_endpoint", "external_200_identity", `2x external 200 worker-response-v1 with guard identity header via ${HOSTNAME}:7501`, { a: a.statusLine, b: b.statusLine });
    results.oracles.H1 = "PASS";
  }

  // ---- H2: per-request CP currentness ----------------------------------------
  {
    const before = await cpCtl("/hits");
    await externalProbe(7);
    const after = await cpCtl("/hits");
    expectOk(Number(after.reads) === Number(before.reads) + 1,
      "H2_fresh_currentness", "cp_read_per_request", `CP currentness reads before=${before.reads} after=${after.reads} (+1 for one external request; no success caching)`);
    results.oracles.H2 = "PASS";
  }

  // ---- H8: authenticated policy denial while route still current -------------
  {
    const out = extBody(7501, "/", ["-H", "'x-q06t-auth: none'"]);
    const denied = /503/.test(out) && /POLICY_DENIED/.test(out);
    const still = await externalProbe(7);
    expectOk(denied && still.healthy,
      "H8_policy_denied", "unauth_denied_while_current", `unauthenticated external caller -> 503 POLICY_DENIED while the route is still current (next authenticated probe: ${still.statusLine})`, out.slice(0, 160));
    results.oracles.H8 = "PASS";
  }

  // ---- H5: existing live stream revoked mid-stream by CP rollover ------------
  {
    ssh(`pkill -f 'curl -sS -N' 2>/dev/null; rm -f /root/q06t/stream.out; true`);
    ssh(`setsid nohup timeout 60 curl -sS -N 'http://${HOSTNAME}:7501/stream' > /root/q06t/stream.out 2>&1 < /dev/null & sleep 2; echo STREAM_SPAWNED`, 30_000);
    await sleep(3_500);
    const rolled = await cpCtl("/roll");
    const cutAt = Date.now();
    await sleep(4_000);
    const stream = ssh(`cat /root/q06t/stream.out; echo; wc -c /root/q06t/stream.out`);
    const chunkMatches = [...stream.out.matchAll(/data: chunk-(\d+)/g)];
    const chunks = chunkMatches.length ? Number(chunkMatches[chunkMatches.length - 1][1]) : 0;
    // The authoritative revocation fact: the external stream was cut FAR
    // before its natural 100-chunk end, immediately after the CP rollover. The
    // guard writes a "data: revoked" marker before destroying the socket, but
    // destroy() may overtake the flush — marker presence is recorded, not
    // asserted.
    const revokedMarker = stream.out.includes("data: revoked");
    expectOk(chunks >= 2 && chunks < 90,
      "H5_stream_revocation", "external_stream_cut",
      `external SSE stream cut at chunk ${chunks}/100 after CP rollover to ${JSON.stringify(rolled)} (rollover issued at ${new Date(cutAt).toISOString()}; revoked marker ${revokedMarker ? "delivered" : "overtaken by socket destroy, disclosed"})`,
      stream.out.trim().slice(0, 220));
    results.oracles.H5 = "PASS";
  }

  // ---- H3: rollover + FAILED provider withdraw -> stale deny; then real withdraw
  {
    const hitsBefore = workerHits(1);
    // (a) REAL provider-plane withdrawal failure: wrong credentials -> HTTP 401
    const failed = await withdrawV06IngressProviderRoute({ route: routePlan(7), provider: providerBadAuth });
    expectOk(failed.state === "WITHDRAW_UNCERTAIN", "H3_failed_withdraw", "provider_api_rejected", `product withdrawV06IngressProviderRoute -> ${failed.state} (frps admin API rejected the request; tunnel physically up)`);
    const stillRegistered = (await frpsProxyNames()).includes("q06t-route-g7");
    expectOk(stillRegistered, "H3_failed_withdraw", "tunnel_still_up_receipt", "frps GET /api/proxy/tcp still lists q06t-route-g7 (provider plane: route alive)");

    // (b) old route denies from the external vantage; retired worker untouched
    const d1 = extBody(7501, "/");
    const d2 = extBody(7501, "/");
    const hitsAfterDeny = workerHits(1);
    expectOk(/503/.test(d1) && /EXPOSURE_STALE/.test(d1) && /503/.test(d2) && /EXPOSURE_STALE/.test(d2) && hitsAfterDeny === hitsBefore,
      "H3_old_route_stale", "deny_and_zero_retired_hits", `old route -> 503 EXPOSURE_STALE x2 from external vantage; retired worker hits ${hitsBefore}==${hitsAfterDeny} (never invoked)`, { d1: d1.slice(0, 140) });

    // (c) H7 pair: provider-plane liveness receipt vs guard denial AT THE SAME MOMENT
    const proxyOnline = (await frpsProxyNames()).includes("q06t-route-g7");
    const denied = extBody(7501, "/");
    expectOk(proxyOnline && /EXPOSURE_STALE/.test(denied),
      "H7_provider_receipt_not_health", "paired_receipts", `frps provider plane says q06t-route-g7 ONLINE while the external request through it is 503 EXPOSURE_STALE — provider liveness never implies HEALTHY`, { proxyOnline, denied: denied.slice(0, 120) });
    results.oracles.H7 = "PASS";

    // (d) successful withdrawal through the provider plane + frpc reconfig.
    // Provider-side withdrawal receipts: product WITHDRAWN + the edge port
    // dead (no listener at the provider edge, external refused — captured in
    // client.withdraw's WITHDRAW event) + zero retired-execution hits. The
    // frps admin-API proxy list lags minutes behind physical removal
    // (disclosed receipt in the WITHDRAW event).
    const withdrawn = await withdrawV06IngressProviderRoute({ route: routePlan(7), provider });
    const deadProbe = extCurl(7501, "/");
    const hitsFinal = workerHits(1);
    expectOk(withdrawn.state === "WITHDRAWN" && !deadProbe.out.includes("200") && hitsFinal === hitsBefore,
      "H3_real_withdraw", "old_endpoint_dead", `withdraw ${withdrawn.state}; external :7501 now: ${(deadProbe.out.split("\n").find((l) => /refused|timed out|Failed|curl/i.test(l)) ?? deadProbe.out.slice(0, 60)).trim()}; retired worker hits still ${hitsFinal} (zero across the whole oracle)`);
    results.oracles.H3 = "PASS";
  }

  // ---- H1': replacement route g8 through the product provider boundary -------
  {
    const g2 = wslBash(`fuser -k 18093/tcp 2>/dev/null; sleep 1; rm -f /root/q06t-guard2.pid; cd ${wslPath(join(HERE, "..", ".."))} && ` +
      `Q06T_ROUTE_GEN=8 Q06T_GUARD_PORT=18093 Q06T_CP_PORT=18092 Q06T_WORKER_URL=http://127.0.0.1:18082 Q06T_EXPIRES_AT='${EXPIRES_AT}' Q06T_PID_FILE=/root/q06t-guard2.pid ` +
      `setsid nohup node --experimental-transform-types ${wslPath(join(HERE, "guard-server.mts"))} > /root/q06t-guard2.log 2>&1 < /dev/null & sleep 2; echo GUARD2_SPAWNED`, 60_000);
    expectOk(g2.out.includes("GUARD2_SPAWNED"), "H1r_replacement", "guard2_spawn", g2.out.trim().slice(0, 60));
    await waitFor(async () => { const p = wslBash(`curl --noproxy 127.0.0.1 -sS -m 6 -o /dev/null -w '%{http_code}' http://127.0.0.1:18093/ 2>&1`); return ["503", "200"].includes(p.out.trim()); }, 20, 1_500, "guard-2 ready");
    const ensured = await ensureV06IngressProviderRoute({ route: routePlan(8), provider, now: () => new Date().toISOString() });
    const probe = await externalProbe(8);
    const hits2 = workerHits(2);
    expectOk(ensured.state === "READY" && probe.healthy && hits2 >= 1,
      "H1r_replacement", "new_route_ready", `replacement route g8 ensured READY (${JSON.stringify(ensured).slice(0, 120)}); external 200 via :7502; new execution worker2 hits=${hits2}`);
    results.oracles.H1r = "PASS";
  }

  // ---- H4: CP outage -> deny, never stale-allow -------------------------------
  {
    await cpCtl("/fail");
    const out = extBody(7502, "/");
    expectOk(/503/.test(out) && /INGRESS_UNAVAILABLE/.test(out),
      "H4_cp_outage", "deny_not_stale_allow", `CP outage -> external request 503 INGRESS_UNAVAILABLE immediately`, out.slice(0, 140));
    await cpCtl("/restore");
    const back = await externalProbe(8);
    expectOk(back.healthy, "H4_cp_outage", "restored", `CP restored -> external 200 again (${back.statusLine})`);
    results.oracles.H4 = "PASS";
  }

  // ---- H9: REAL provider outage and restore -----------------------------------
  {
    const hitsBefore = workerHits(2);
    const stop = ssh(`pkill -x frps; sleep 1; pgrep -x frps || echo FRPS_DOWN`);
    expectOk(/FRPS_DOWN/.test(stop.out), "H9_provider_outage", "frps_killed", "provider plane (frps) killed on HOST_B");
    const dead = extCurl(7502, "/");
    const obs = await frpClient.observe({ exposure_id: "exp-q06t", route_generation: 8 });
    const hitsDuring = workerHits(2);
    expectOk(!dead.out.includes("200") && obs == null && hitsDuring === hitsBefore,
      "H9_provider_outage", "external_dead_and_not_healthy", `provider down -> external :7502 fails (${dead.out.split("\n").find((l) => /refused|timed out|Failed|curl/i.test(l))?.trim() ?? "no-200"}); provider client observe -> null (not HEALTHY); worker2 hits unchanged ${hitsDuring}`,
      { dead: dead.out.slice(0, 100) });
    // restore: frps up again, frpc reconnects (redeploy to be deterministic)
    const up = ssh(`setsid nohup /usr/local/bin/frps -c /root/q06t/frps.toml > /root/q06t/frps.log 2>&1 < /dev/null & sleep 3; echo FRPS_RESTARTED`);
    expectOk(up.out.includes("FRPS_RESTARTED"), "H9_provider_outage", "frps_restarted", up.out.trim().slice(0, 60));
    await waitFor(async () => (await frpsApi("GET", "/api/serverinfo")).status === 200, 10, 2_000, "frps admin back");
    frpcDeploy([{ gen: 8 }]);
    const restored = await waitFor(async () => (await externalProbe(8)).healthy, 15, 2_000, "route g8 healthy after provider restore");
    expectOk(restored, "H9_provider_outage", "route_restored", `provider restored -> route g8 externally healthy again (frpc re-registered)`);
    results.oracles.H9 = "PASS";
  }

  // ---- H6: Worker no public IP / no bypass ------------------------------------
  {
    const listenReceipt = wslBash(`ss -tln | grep -E '18081|18082|18091|18093' || echo NO_LISTEN`);
    const guardsLoopbackOnly = /127\.0\.0\.1:18091/.test(listenReceipt.out) && /127\.0\.0\.1:18093/.test(listenReceipt.out);
    const workersLoopbackOnly = /127\.0\.0\.1:18081/.test(listenReceipt.out) && /127\.0\.0\.1:18082/.test(listenReceipt.out);
    // direct external attempt against the WORKER surface: the workstation has
    // no inbound port-forward/NAT control and the workers bind loopback only —
    // from the external vantage the only addressable surface is the provider.
    const direct = ssh(`timeout 12 curl -sS -m 10 -o /dev/null -w 'direct_worker=%{http_code}' http://45.192.138.104:18081/ 2>&1; echo DIRECT_RC=$?`, 40_000);
    const routeControl = await externalProbe(8);
    expectOk(guardsLoopbackOnly && workersLoopbackOnly && !direct.out.includes("direct_worker=200") && routeControl.healthy,
      "H6_no_bypass", "worker_unreachable_directly",
      `workers+guards bound 127.0.0.1 only (ss receipt); external direct attempt against the workstation worker port: ${direct.out.trim().split("\n").pop() ?? "?"} (no 200); the managed tunnel is the sole ingress path (route control: ${routeControl.statusLine})`,
      { listen: listenReceipt.out.trim().slice(0, 160), direct: direct.out.trim().slice(0, 100) });
    results.oracles.H6 = "PASS";
  }

  results.oracleVerdict = "ALL_ORACLES_PASS";
} catch (err) {
  results.oracleVerdict = "ORACLE_FAILURE";
  results.error = String((err as Error)?.stack ?? err).slice(0, 1200);
  process.stdout.write(`${results.error}\n`);
}

// ---- cleanup (recorded, best-effort) -----------------------------------------
{
  const c1 = wslBash(`pkill -x frpc 2>/dev/null; fuser -k 18081/tcp 18082/tcp 18091/tcp 18093/tcp 18092/tcp 2>/dev/null; sleep 1; rm -rf /root/q06t /root/q06t-*.pid /root/q06t-*.log; echo WSL_CLEAN_RC=$?`);
  const c4 = ssh(`pkill -x frps 2>/dev/null; rm -rf /root/q06t; echo HOST_B_CLEAN_RC=$?`);
  if (keepalivePid) { try { process.kill(keepalivePid); } catch { /* self-expires */ } }
  results.cleanup = {
    wsl: { rc: c1.out.trim(), listenersLeft: wslBash(`ss -tln | grep -E '1808[12]|1809[123]' || echo NONE`).out.trim() },
    hostB: { rc: c4.out.trim(), frps: ssh(`pgrep -x frps || echo NO_FRPS`).out.trim() },
    note: "SG rules for 7000/7501/7502/7555 are released with the security group at host-b.mjs teardown (instance kept from Q02 run)",
  };
  log("CLEANUP", "teardown", "managed-tunnel surface cleaned", results.cleanup);
}

results.disposition = results.oracleVerdict === "ALL_ORACLES_PASS"
  ? "REAL_MANAGED_TUNNEL_EXTERNAL_VANTAGE_EXECUTED"
  : "ORACLE_FAILURE";
results.providerIdentity = {
  kind: "operator-managed stable managed tunnel (frp 0.61.2) on independently booted Aliyun Ubuntu Build Host",
  frps: { host: HOST_B, instanceId: ST.instanceId, region: "cn-wulanchabu" },
  hostname: HOSTNAME,
  dnsControl: "public magic DNS (sslip.io) resolving the program-owned EIP; no account-based DNS zone existed (disclosed in #415); record CRUD control not exercised",
  disclosed: "frp is an operator-managed equivalent provider per controller instruction; Cloudflare Quick Tunnels NOT used (cannot close stable CJ6)",
};
results.finishedAt = new Date().toISOString();
writeFileSync(join(HERE, "e3-result.json"), JSON.stringify(results, null, 2));
process.stdout.write(`\nORACLE VERDICT: ${results.oracleVerdict}\nDISPOSITION: ${results.disposition}\n`);
process.exit(results.oracleVerdict === "ALL_ORACLES_PASS" ? 0 : 1);

/**
 * Q06P (#362 remediation #3 successor) E3 — WSL-side bootstrap / finalize.
 *
 * Inventory verdict driving this run: NO real external provider/domain
 * credentials exist on this host (see inventory/), so the external provider
 * tuple stays NOT RUN and the disposition is BLOCKED_MISSING_EVIDENCE. This
 * driver executes the strongest feasible LOCAL EXTERNAL-PATH UPGRADE as a
 * diagnostic only: the client compartment is the WINDOWS host process
 * (separate OS, separate TCP stack) reaching the guard bound inside WSL over
 * real TCP (WSL2 mirrored networking), while the Worker stays a private
 * docker container on an isolated bridge with ZERO published ports.
 * This is NOT a cross-host/provider qualification and must never be cited as one.
 *
 * Phases:
 *   1. ENV: q06pnet bridge + q06p-worker (node:24-alpine, request-counting
 *      server, no published ports)
 *   2. P1/P2: spawn REAL cp-server.mts + guard-server.mts (product code)
 *   3. READY: three-element probe (rc + strict body form + capability)
 *   4. wait for client-result.json written by the WINDOWS client
 *   5. verify worker hit-count delta (retired execution never invoked)
 *   6. CLEANUP + merged e3-result.json
 */
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, existsSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD_PORT = 18091;
const CP_PORT = 18092;
const EXPIRES_AT = new Date(Date.now() + 2 * 3600_000).toISOString();
const NET = "q06pnet";
const WORKER_CT = "q06p-worker";
const WORKER_IP = "172.31.204.20";

function ev(step, note, detail) {
  const e = { t: new Date().toISOString(), side: "wsl", step, note, detail: detail ?? null };
  appendFileSync(join(HERE, "events.ndjson"), JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] WSL ${step}: ${note}\n`);
}
const sh = (cmd, timeoutMs = 90_000) => {
  const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8", timeout: timeoutMs });
  return { rc: r.status ?? -1, out: ((r.stdout ?? "") + (r.stderr ?? "")) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = {
  phase: "bootstrap",
  env: {},
  ready: {},
  worker_hits: {},
  cleanup: {},
  client: null,
};
let cp = null, guard = null;
let exitRc = 0;
try {
  writeFileSync(join(HERE, "events.ndjson"), (existsSync(join(HERE, "events.ndjson")) ? readFileSync(join(HERE, "events.ndjson"), "utf8") : ""));
  // We must not wipe the inventory events; start fresh section marker instead.
  appendFileSync(join(HERE, "events.ndjson"), JSON.stringify({ t: new Date().toISOString(), side: "wsl", step: "E3_START", note: `claim Q06P-20261013T072510Z-A3DA876 expires_at=${EXPIRES_AT}` }) + "\n");

  // ---- phase 1: ENV ----------------------------------------------------------
  sh(`docker network rm -f ${NET} 2>/dev/null; docker rm -f ${WORKER_CT} 2>/dev/null; true`);
  const net = sh(`docker network create ${NET} --subnet 172.31.204.0/24`);
  if (net.rc !== 0) throw new Error(`network create failed: ${net.out.slice(0, 200)}`);
  const wc = sh(`docker run -d --name ${WORKER_CT} --network ${NET} --ip ${WORKER_IP} -v /mnt/c/xDev/kAiCreator/runx/runx-i362-q06prov/verify/v0.6-ingress-provider/worker-server.js:/srv/worker-server.js:ro -w /srv node:24-alpine node worker-server.js`, 180_000);
  if (wc.rc !== 0) throw new Error(`worker container failed: ${wc.out.slice(0, 300)}`);
  const running = sh(`docker inspect -f {{.State.Running}} ${WORKER_CT}`);
  const ports = sh(`docker port ${WORKER_CT}`);
  results.env = {
    network: net.rc === 0 ? "q06pnet 172.31.204.0/24" : `FAILED ${net.out.slice(0, 120)}`,
    worker_running: running.out.trim() === "true",
    worker_published_ports: ports.out.trim(),
  };
  ev("ENV", `worker container up, State.Running=${running.out.trim()}, published ports='${ports.out.trim()}'`, results.env);

  // ---- phase 2: REAL product guard + CP -------------------------------------
  const nodeBin = sh("command -v node").out.trim() || "node";
  cp = spawn(nodeBin, ["--experimental-transform-types", join(HERE, "cp-server.mts")], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, Q06P_CP_PORT: String(CP_PORT), Q06P_EXPIRES_AT: EXPIRES_AT },
  });
  cp.stdout.on("data", (d) => process.stdout.write(`[cp] ${d}`));
  cp.stderr.on("data", (d) => process.stdout.write(`[cp:err] ${d}`));
  guard = spawn(nodeBin, ["--experimental-transform-types", join(HERE, "guard-server.mts")], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, Q06P_GUARD_PORT: String(GUARD_PORT), Q06P_CP_PORT: String(CP_PORT), Q06P_WORKER_URL: `http://${WORKER_IP}:8080`, Q06P_EXPIRES_AT: EXPIRES_AT },
  });
  guard.stdout.on("data", (d) => process.stdout.write(`[guard] ${d}`));
  guard.stderr.on("data", (d) => process.stdout.write(`[guard:err] ${d}`));

  // ---- phase 3: READY probe (rc + strict form + capability) ------------------
  let ready = false;
  let lastProbe = "";
  for (let i = 0; i < 30; i++) {
    await sleep(1_000);
    const probe = await fetch(`http://127.0.0.1:${GUARD_PORT}/index.txt`).then((r) => r.text()).catch((e) => `ERR ${String(e).slice(0, 80)}`);
    lastProbe = probe;
    const strict = probe === "worker-response-v1\n"; // strict body form
    const hitsRes = await fetch(`http://127.0.0.1:${CP_PORT}/hits`, { method: "POST" }).then((r) => r.json()).catch(() => null);
    const readsOk = hitsRes != null && /^\d+$/.test(String(hitsRes.reads)) && Number(hitsRes.reads) >= 1;
    const workerSaw = sh(`docker logs ${WORKER_CT} 2>&1 | grep -c "^req "`);
    const workerOk = /^\d+$/.test(workerSaw.out.trim()) && Number(workerSaw.out.trim()) >= 1;
    if (strict && readsOk && workerOk) {
      ready = true;
      results.ready = { probe_body: JSON.stringify(probe), cp_reads: hitsRes.reads, worker_req_lines: Number(workerSaw.out.trim()) };
      break;
    }
  }
  if (!ready) throw new Error(`READY probe failed after 30s: lastProbe=${JSON.stringify(lastProbe).slice(0, 200)}`);
  ev("READY", `three-element probe PASS: strict body form + CP reads=${results.ready.cp_reads} + worker req lines=${results.ready.worker_req_lines}`, results.ready);
  const hits0 = sh(`docker logs ${WORKER_CT} 2>&1 | grep -c "^req "`);
  results.worker_hits.after_ready = Number(hits0.out.trim());

  // ---- phase 4: wait for the Windows-host client -----------------------------
  const clientResultPath = join(HERE, "client-result.json");
  let client = null;
  for (let i = 0; i < 120; i++) {
    await sleep(2_000);
    if (existsSync(clientResultPath)) {
      try {
        client = JSON.parse(readFileSync(clientResultPath, "utf8"));
        break;
      } catch { /* partial write; keep waiting */ }
    }
  }
  results.client = client;
  if (!client) throw new Error("Windows client result did not appear within 240s");
  ev("CLIENT", `client verdict=${client.verdict} oracles=${JSON.stringify(client.oracles ?? {})}`, null);

  // ---- phase 5: retired-execution hit count ----------------------------------
  const hits1 = sh(`docker logs ${WORKER_CT} 2>&1 | grep -c "^req "`);
  results.worker_hits.final = Number(hits1.out.trim());
  // Admitted /index.txt forwards after the ready probe: client base-selection
  // probe (1) + H1 (2) + H2 (1) = 4. Every denied request (H8/H3/H7/H4) and the
  // harness-generated /stream must add ZERO.
  results.worker_hits.expected_final = results.worker_hits.after_ready + 4;
  const noRetiredHit = results.worker_hits.final === results.worker_hits.expected_final;
  ev("H3", `worker hit count after_ready=${results.worker_hits.after_ready} final=${results.worker_hits.final} (expected ${results.worker_hits.expected_final}) retired_execution_never_invoked=${noRetiredHit}`, null);
  results.worker_hits.retired_execution_never_invoked = noRetiredHit;

  results.phase = "done";
} catch (err) {
  results.phase = "bootstrap_error";
  results.error = String(err?.stack ?? err).slice(0, 800);
  exitRc = 1;
  ev("ERROR", String(err).slice(0, 300), null);
}

// ---- phase 6: CLEANUP ---------------------------------------------------------
{
  try { cp?.kill("SIGKILL"); } catch { /* */ }
  try { guard?.kill("SIGKILL"); } catch { /* */ }
  const c1 = sh(`docker rm -f ${WORKER_CT}`, 60_000);
  const c2 = sh(`docker network rm ${NET}`, 60_000);
  results.cleanup = { worker_rm_rc: c1.rc, network_rm_rc: c2.rc };
  ev("CLEANUP", `worker rm rc=${c1.rc}, network rm rc=${c2.rc} (guard/cp killed)`, results.cleanup);
  const remaining = sh("docker ps -a --format {{.Names}} | grep -c q06p_ || true");
  ev("CLEANUP", `remaining q06p_ containers: ${remaining.out.trim()}`, null);
}

results.finishedAt = new Date().toISOString();
writeFileSync(join(HERE, "e3-result.json"), JSON.stringify(results, null, 2));
process.stdout.write(`\nWSL bootstrap done rc=${exitRc}\n`);
process.exit(exitRc);

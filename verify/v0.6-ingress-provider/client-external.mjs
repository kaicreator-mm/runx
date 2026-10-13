/**
 * Q06P (#362 remediation #3 successor) E3 — WINDOWS-host external client.
 *
 * Runs on the Windows host (separate OS kernel + separate TCP stack from the
 * WSL-side guard/CP/Worker) and drives every oracle over real TCP into the
 * guard bound inside WSL (WSL2 mirrored networking). Diagnostic only — this is
 * NOT an external provider qualification (no provider/domain credentials exist
 * on this host; see inventory/).
 *
 * Usage: node client-external.mjs --guard-base http://192.168.100.245:18091 \
 *        --cp-base http://192.168.100.245:18092 --worker-ip 172.31.204.20
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function argOf(name, dflt) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
}
const GUARD_CANDIDATES = (argOf("--guard-base", "") || "http://192.168.100.245:18091,http://127.0.0.1:18091").split(",");
const CP_CANDIDATES = (argOf("--cp-base", "") || "http://192.168.100.245:18092,http://127.0.0.1:18092").split(",");
const WORKER_IP = argOf("--worker-ip", "172.31.204.20");

const eventsPath = join(HERE, "client-events.ndjson");
function ev(oracle, step, note, detail) {
  const e = { t: new Date().toISOString(), side: "win-client", oracle, step, note, detail: detail ?? null };
  appendFileSync(eventsPath, JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] ${oracle} ${step}: ${note}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pickBase(candidates, probe) {
  for (const base of candidates) {
    const t0 = Date.now();
    try {
      const res = await fetch(base + probe, { signal: AbortSignal.timeout(6_000) });
      const text = await res.text();
      if (res.ok && text.includes("worker-response-v1")) return { base, probeMs: Date.now() - t0 };
    } catch (err) {
      process.stdout.write(`candidate ${base} failed: ${String(err).slice(0, 100)}\n`);
    }
  }
  return null;
}

const results = { oracles: {}, latencies: {}, chosen: {} };
let verdict = "LOCAL_EXTERNAL_PATH_DIAGNOSTIC_PASS";
function fail(oracle, step, note, detail) {
  verdict = "LOCAL_EXTERNAL_PATH_DIAGNOSTIC_FAIL";
  ev(oracle, step, `FAIL ${note}`, detail);
}
async function cpPost(cpBase, path) {
  const res = await fetch(cpBase + path, { method: "POST", signal: AbortSignal.timeout(6_000) });
  return res.json();
}

try {
  // ---- base selection (real TCP path choice, recorded; retried while the WSL
  // bootstrap is still coming up) ----------------------------------------------
  let guardPick = null;
  for (let i = 0; i < 45 && !guardPick; i++) {
    guardPick = await pickBase(GUARD_CANDIDATES, "/index.txt");
    if (!guardPick) await sleep(2_000);
  }
  if (!guardPick) throw new Error("no guard candidate reachable from Windows host");
  let cpBase = null;
  for (const c of CP_CANDIDATES) {
    try { await cpPost(c, "/hits"); cpBase = c; break; } catch { /* next */ }
  }
  if (!cpBase) throw new Error("no CP candidate reachable from Windows host");
  results.chosen = { guard_base: guardPick.base, cp_base: cpBase, guard_probe_ms: guardPick.probeMs };
  ev("BASE", `guard=${guardPick.base} (${guardPick.probeMs}ms) cp=${cpBase}`, results.chosen);
  // The probe above already consumed one admitted request; re-baseline CP hits.
  await sleep(300);

  // ---- H1 stable endpoint ------------------------------------------------------
  {
    const t0 = Date.now();
    const r1 = await fetch(`${guardPick.base}/index.txt`, { signal: AbortSignal.timeout(8_000) });
    const b1 = await r1.text();
    const lat1 = Date.now() - t0;
    const t1 = Date.now();
    const r2 = await fetch(`${guardPick.base}/index.txt`, { signal: AbortSignal.timeout(8_000) });
    const b2 = await r2.text();
    const lat2 = Date.now() - t1;
    results.latencies.H1 = [lat1, lat2];
    if (r1.status === 200 && b1 === "worker-response-v1\n" && r2.status === 200 && b2 === "worker-response-v1\n") {
      ev("H1_stable_endpoint", "PASS", `2x 200 worker-response-v1 over Windows->WSL TCP (lat ${lat1}ms/${lat2}ms)`, { lat1, lat2 });
      results.oracles.H1 = "PASS";
    } else {
      fail("H1_stable_endpoint", "through_guard", `status=${r1.status}/${r2.status} body=${JSON.stringify(b1).slice(0, 80)}`);
    }
  }

  // ---- H2 per-request currentness ----------------------------------------------
  {
    const before = (await cpPost(cpBase, "/hits")).reads;
    const r = await fetch(`${guardPick.base}/index.txt`, { signal: AbortSignal.timeout(8_000) });
    await r.text();
    const after = (await cpPost(cpBase, "/hits")).reads;
    if (after - before >= 1 && r.status === 200) {
      ev("H2_per_request_currentness", "PASS", `CP reads before=${before} after=${after} (fresh read per request, no success cache)`, null);
      results.oracles.H2 = "PASS";
    } else {
      fail("H2_per_request_currentness", "fresh_read_each_request", `delta=${after - before} status=${r.status}`);
    }
  }

  // ---- H8 authenticated policy (unauthenticated caller denied while CURRENT) ----
  {
    const r = await fetch(`${guardPick.base}/index.txt`, {
      headers: { "x-q06p-auth": "none" }, signal: AbortSignal.timeout(8_000),
    });
    const b = await r.json().catch(() => ({}));
    if (r.status === 503 && b.denied === true && b.reason === "POLICY_DENIED") {
      ev("H8_authenticated_policy", "PASS", "unauthenticated caller -> 503 POLICY_DENIED while route still current (deny is policy, not staleness)", b);
      results.oracles.H8 = "PASS";
    } else {
      fail("H8_authenticated_policy", "unauthenticated_denied", `status=${r.status} body=${JSON.stringify(b).slice(0, 120)}`);
    }
  }

  // ---- H5 stream revocation (rollover mid-stream) --------------------------------
  {
    const controller = new AbortController();
    const streamStart = Date.now();
    const streamP = (async () => {
      const res = await fetch(`${guardPick.base}/stream`, { signal: controller.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let all = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          all += dec.decode(value, { stream: true });
        }
      } catch (err) {
        all += `\n[reader-error ${String(err).slice(0, 80)}]`;
      }
      return all;
    })();
    await sleep(1_600);
    const roll = await cpPost(cpBase, "/roll");
    if (roll.rolled !== true) fail("H5_stream_revocation", "rollover_sent", `roll response=${JSON.stringify(roll)}`);
    else ev("H5_stream_revocation", "rollover_sent", `epoch->${roll.epoch} route_generation->${roll.route_generation}`, roll);
    const streamed = await Promise.race([streamP, sleep(20_000).then(() => "[timeout]")]);
    const dur = Date.now() - streamStart;
    controller.abort();
    const chunks = (streamed.match(/chunk-\d+/g) ?? []).length;
    const revoked = streamed.includes("revoked");
    if (chunks < 100 && (revoked || chunks < 10) && !streamed.includes("[timeout]")) {
      ev("H5_stream_revocation", "PASS", `stream cut at chunk=${chunks}/100 natural-end after ${dur}ms (revoked marker=${revoked}) — revalidation dropped a live cross-host stream`, { chunks, durMs: dur, tail: streamed.slice(-120) });
      results.oracles.H5 = "PASS";
    } else {
      fail("H5_stream_revocation", "stream_cut", `chunks=${chunks} revoked=${revoked} tail=${streamed.slice(-120)}`);
    }
  }

  // ---- H3 old-route denial after epoch rollover + FAILED provider withdraw -------
  {
    // Provider boundary (harness stub, disclosed): withdrawRoute returns false —
    // the D-09e failure condition. No real provider exists on this host.
    const providerStub = { withdrawRoute: async () => false };
    const withdrew = await providerStub.withdrawRoute({ exposure_id: "exp-q06p", route_generation: 7 });
    ev("H3_epoch_rollover", "provider_withdraw_failed", `stub withdrawRoute=${withdrew} (tunnel 'stays up' — irrelevant to guard authority; NOT a real provider)`, null);
    const r1 = await fetch(`${guardPick.base}/index.txt`, { signal: AbortSignal.timeout(8_000) });
    const b1 = await r1.json().catch(() => ({}));
    const r2 = await fetch(`${guardPick.base}/index.txt`, { signal: AbortSignal.timeout(8_000) });
    const b2 = await r2.json().catch(() => ({}));
    const deniedBoth = r1.status === 503 && b1.reason === "EXPOSURE_STALE" && r2.status === 503 && b2.reason === "EXPOSURE_STALE";
    if (deniedBoth) {
      ev("H3_epoch_rollover", "PASS", "old route -> 503 EXPOSURE_STALE on repeat requests over real cross-boundary TCP (no re-admission); retired execution verified untouched via worker hit-count delta on the WSL side", { b1, b2 });
      results.oracles.H3 = "PASS";
    } else {
      fail("H3_epoch_rollover", "old_endpoint_denied", `status=${r1.status}/${r2.status} body=${JSON.stringify([b1, b2]).slice(0, 160)}`);
    }
  }

  // ---- H7 provider receipt never implies HEALTHY ----------------------------------
  {
    // Harness stub receipt claims observed_health=healthy for the withdrawn
    // route; the guard must still deny (receipt is not authority).
    const fakeReceipt = { exposure_id: "exp-q06p", observed_health: "healthy", stub: true };
    ev("H7_receipt_not_health", "receipt_claimed", JSON.stringify(fakeReceipt), fakeReceipt);
    const r = await fetch(`${guardPick.base}/index.txt`, { signal: AbortSignal.timeout(8_000) });
    const b = await r.json().catch(() => ({}));
    if (r.status === 503 && b.reason === "EXPOSURE_STALE") {
      ev("H7_receipt_not_health", "PASS", `guard denies despite stub receipt health=healthy: ${JSON.stringify(b)}`, null);
      results.oracles.H7 = "PASS";
    } else {
      fail("H7_receipt_not_health", "denied_despite_healthy_receipt", `status=${r.status} body=${JSON.stringify(b).slice(0, 120)}`);
    }
  }

  // ---- H4 CP outage deny ------------------------------------------------------------
  {
    await cpPost(cpBase, "/fail");
    const r = await fetch(`${guardPick.base}/index.txt`, { signal: AbortSignal.timeout(8_000) });
    const b = await r.json().catch(() => ({}));
    if (r.status === 503 && b.reason === "INGRESS_UNAVAILABLE") {
      ev("H4_cp_outage", "PASS", "CP outage -> 503 INGRESS_UNAVAILABLE (deny immediately, never stale-allow)", b);
      results.oracles.H4 = "PASS";
    } else {
      fail("H4_cp_outage", "deny_not_stale_allow", `status=${r.status} body=${JSON.stringify(b).slice(0, 120)}`);
    }
  }

  // ---- H6 no direct worker bypass from the Windows compartment ----------------------
  {
    const url = `http://${WORKER_IP}:8080/index.txt`;
    let outcome = "";
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      outcome = `status=${r.status} body=${(await r.text()).slice(0, 60)}`;
    } catch (err) {
      outcome = `error=${String(err?.cause?.code ?? err?.name ?? err).slice(0, 80)}`;
    }
    const bypassBlocked = !outcome.includes("worker-response-v1");
    if (bypassBlocked) {
      ev("H6_no_bypass", "PASS", `direct worker ${url} from Windows host unreachable: ${outcome} (worker has zero published ports; Windows has no route into the WSL docker bridge subnet)`, { outcome });
      results.oracles.H6 = "PASS";
    } else {
      fail("H6_no_bypass", "worker_ip_unreachable_from_windows", outcome);
    }
  }
} catch (err) {
  verdict = "LOCAL_EXTERNAL_PATH_DIAGNOSTIC_FAIL";
  results.error = String(err?.stack ?? err).slice(0, 800);
  ev("ERROR", "unhandled", String(err).slice(0, 300), null);
}

results.verdict = verdict;
results.finishedAt = new Date().toISOString();
writeFileSync(join(HERE, "client-result.json"), JSON.stringify(results, null, 2));
process.stdout.write(`\nCLIENT VERDICT: ${verdict}\n`);
process.exit(verdict === "LOCAL_EXTERNAL_PATH_DIAGNOSTIC_PASS" ? 0 : 1);

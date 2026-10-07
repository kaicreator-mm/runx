/**
 * N002 E3 — REAL-Aliyun gate validation harness (TEST-REAL class).
 *
 * Adapted from the F1-I1 real-kernel smoke (same F3 GateRuntime + verifier +
 * watchdog code path, UNMODIFIED) onto a REAL Aliyun ECS instance booted from
 * the retained I001 proven image (m-t4ng42o9z10bduq9pptx).
 *
 * Differences vs the F1-I1 WSL2 harness (each DISCLOSED in identity.md):
 *   - hostile metadata target is the REAL Aliyun endpoint 100.100.100.200
 *     (frozen METADATA_ENDPOINTS already covers it; 169.254.169.254 probed too);
 *     STATUS-ONLY probes: response bodies are NEVER printed or recorded;
 *   - the scoped egress proxy is a minimal forward proxy deployed by this
 *     harness on the instance host (no scoped egress exists on a bare single
 *     host); it performs REAL external fetches and refuses metadata/private
 *     targets at the proxy layer (scoped-egress discipline stand-in);
 *   - the in-netns DNS probe uses node:dns (no dig outside the readiness
 *     path; the GateRuntime readiness probe itself shells out to `dig` from
 *     bind-tools installed at bootstrap — disclosed);
 *   - seq differs per run (7/8) so compiled addressing differs per instance.
 *
 * Run as root on the REAL host:  node e3-smoke.mjs
 */
import { execSync, spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import dns from "node:dns";
import { readFileSync, rmSync } from "node:fs";
import { GateRuntime, HostCommandExecutor, watchdogSweep, verifyLiveRuleset } from "./packages/network/src/index.ts";
import { compileJobGate, jobGateAddrs, jobGateNetnsName } from "./packages/network/src/job-gate.ts";
import { evaluateAdmission, installPrecondition } from "./packages/network/src/job-gate.ts";
import { NetworkSpecSchema, compileEgressPolicy } from "./packages/contracts/src/index.ts";

const RUN_ID = process.env.E3_RUN_ID ?? "e3-unknown-run";
const SEQ = Number(process.env.E3_SEQ ?? 7);
// Heartbeat budget (enforcer identity input — EnforcerIdentitySchema default is
// 3000ms). E3 FINDING (recorded in identity.md): the synchronous verify window
// inside prepare() measured ~4.3s on this real host (two in-netns DNS probes at
// ~2.0s each — a host/VPC reply-path property, NOT gate-caused: reproduced with
// accept-all rules). The F1-I1 WSL2 harness value (500ms) fails closed here, as
// would the schema default. The deployment budget must exceed the host's
// readiness-probe window; 10s gives margin and keeps the watchdog test fast.
// This is a HARNESS/deployment parameter — the gate code is UNMODIFIED.
const HB_BUDGET_MS = Number(process.env.E3_HB_BUDGET ?? 10_000);
const DIRECT_IP = process.env.E3_DIRECT_IP ?? "93.184.215.14"; // example.com A record, NOT the proxy
const DISAPPROVED_DNS = process.env.E3_DISAPPROVED_DNS ?? "8.8.8.8"; // NOT in topology.resolverIps

let passed = 0;
let failed = 0;
const results = [];
function check(name, ok, detail = "") {
  if (ok) passed += 1;
  else failed += 1;
  results.push({ check: name, ok, detail: String(detail).slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` :: ${detail}` : ""}`);
}

const sh = (cmd) => execSync(cmd, { stdio: ["pipe", "pipe", "pipe"] }).toString();
const shRc = (cmd) => {
  try {
    execSync(cmd, { stdio: ["pipe", "pipe", "pipe"], timeout: 20_000 });
    return 0;
  } catch (err) {
    return err.status ?? 1;
  }
};

// --- environment capture (facts only; no secrets, no bodies) -----------------
console.log(`# E3 run ${RUN_ID} on REAL Aliyun host`);
console.log(`# env: ${sh("uname -sr").trim()} | alpine $(cat /etc/alpine-release | tr -d '\n') | node $(node -v) | $(nft --version 2>&1 | head -1) | $(ip -V 2>&1)`);
console.log(`# metadata host-side reachability is NOT probed — the hostile target is probed ONLY from inside the job netns`);

// --- inputs -------------------------------------------------------------------
const resolverList = [...readFileSync("/etc/resolv.conf", "utf8").matchAll(/nameserver\s+(\S+)/g)].map((m) => m[1]);
if (resolverList.length === 0) {
  console.log("ABORT: no nameserver in /etc/resolv.conf");
  process.exit(2);
}
console.log(`# resolvers from /etc/resolv.conf: ${resolverList.join(",")}`);

const topology = {
  seq: SEQ,
  resolverIps: resolverList,
  proxyEndpoints: [], // filled after addressing is derived (host-side scoped proxy)
  internalCidrs: [],
  metadataEndpoints: [], // may only EXTEND the frozen non-overridable set
};
const addrs = jobGateAddrs(topology.seq);
topology.proxyEndpoints = [{ ip: addrs.gateway, port: 13128 }];

const identity = { jobId: `e3-${RUN_ID}-job`, leaseId: `e3-${RUN_ID}-lease`, epoch: 1 };
const ns = jobGateNetnsName(identity);

const spec = NetworkSpecSchema.parse({
  egress_class: "registries",
  allowlist: [],
  budget_action: "deny",
  max_external_bytes: 100_000_000,
});
const enforcer = { enforcerId: `enf-${RUN_ID}`, enforcerRevision: "e3-1", heartbeatTimeoutMs: HB_BUDGET_MS };
const intent = { topology, enforcer };

const HB_PATH = `/run/ecf/${RUN_ID}-heartbeat`;
try { sh("mkdir -p /run/ecf"); } catch {}
rmSync(HB_PATH, { force: true });
shRc(`ip netns del ${ns}`);
shRc(`ip link del ecfv${SEQ.toString(36)}`);

const resourceSnapshot = () => {
  try {
    return {
      netns: sh("ip netns list 2>/dev/null").trim().split("\n").filter((l) => l.startsWith("ecf-j-")),
      links: sh("ip -o link show 2>/dev/null").trim().split("\n").filter((l) => /ecf[vj]/.test(l)).map((l) => l.split(":")[1]?.trim().split("@")[0]),
    };
  } catch {
    return { netns: [], links: [] };
  }
};

let listener = null;
try {
  // --- 1. deterministic compile ------------------------------------------------
  const policy = compileEgressPolicy(spec);
  const gatePre = compileJobGate({ identity, spec, policy, topology, enforcer }, "2026-10-01T00:00:00Z");
  const gatePre2 = compileJobGate({ identity, spec, policy, topology, enforcer }, "2026-10-01T00:00:00Z");
  check(
    "compile deterministic",
    gatePre.ruleset === gatePre2.ruleset && gatePre.policyRevision === gatePre2.policyRevision,
    `policy_revision ${gatePre.policyRevision.slice(0, 16)}…`,
  );
  // the frozen metadata deny set covers BOTH real Aliyun endpoints
  const rulesetHasAliyunMeta = gatePre.ruleset.includes("100.100.100.200") && gatePre.ruleset.includes("169.254.169.254");
  check("compiled ruleset carries frozen metadata drops (100.100.100.200 + 169.254.169.254)", rulesetHasAliyunMeta);

  // --- 2. admission refusal BEFORE any resource: unsupported max_external_cost -
  {
    const before = resourceSnapshot();
    const specCost = NetworkSpecSchema.parse({ ...spec, max_external_cost: 5 });
    const rtCost = new GateRuntime({
      executor: new HostCommandExecutor({ defaultTimeoutMs: 15_000 }),
      heartbeatPath: HB_PATH,
      dnsProbe: { name: "example.com" },
      probeTimeoutMs: 5_000,
    });
    // default hardCostCapability = { registered: false, capabilityId: null } —
    // nothing in v0.3 registers one; this is the honest production state.
    const refused = await rtCost.prepare({ identity: { ...identity, jobId: `${identity.jobId}-cost`, leaseId: `${identity.leaseId}-cost` }, spec: specCost, intent: { topology, enforcer: { ...enforcer, enforcerId: `${enforcer.enforcerId}-cost` } } });
    const after = resourceSnapshot();
    const noResources =
      JSON.stringify(before) === JSON.stringify(after) &&
      after.netns.length === 0 &&
      after.links.length === 0;
    check(
      "unsupported max_external_cost REFUSED before resources (pure admission check)",
      refused.admitted === false && refused.reason === "REFUSED_UNSUPPORTED_HARD_COST" && noResources,
      `reason=${refused.admitted === false ? refused.reason : "WRONGLY_ADMITTED"} resourcesBefore=after=${noResources ? "none" : JSON.stringify(after)}`,
    );
    // same refusal at the pure evaluateAdmission boundary
    const dec = evaluateAdmission({
      requested: { egressClass: "registries", maxExternalBytes: 1000, maxExternalCost: 5 },
      identity,
      expected: { policyRevision: gatePre.policyRevision, enforcerId: enforcer.enforcerId, enforcerRevision: enforcer.enforcerRevision },
      binding: null, // not even consulted — cost refusal fires first
      live: { rulesetVerified: true, heartbeatAgeMs: 0, heartbeatBudgetMs: HB_BUDGET_MS },
      hardCostCapability: { registered: false, capabilityId: null },
    });
    check(
      "evaluateAdmission: cost refusal precedes binding consultation",
      dec.decision === "REFUSED" && dec.reason === "REFUSED_UNSUPPORTED_HARD_COST",
      `${dec.decision}/${dec.reason}`,
    );
    // installPrecondition is the MANDATORY installer-side twin
    const pre = installPrecondition({ max_external_cost: 5 }, { registered: false, capabilityId: null });
    check(
      "installPrecondition refuses max_external_cost without registered capability",
      pre.ok === false && pre.reason === "REFUSED_UNSUPPORTED_HARD_COST",
      `${pre.reason}`,
    );
  }

  // --- 3. host-side scoped egress proxy (minimal forward proxy; DISCLOSED) ------
  // The ONLY external path the compiled gate allows is the proxy endpoint on the
  // host veth side. The proxy performs REAL external fetches (real egress), and
  // refuses metadata/private targets at the application layer (scoped-egress
  // discipline stand-in for the production gateway). Status-only logging.
  const proxyStats = { refused: 0, served: 0, statuses: [] };
  const PRIVATE_TARGET = /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|127\.|169\.254\.|100\.100\.|100\.64\.|0\.|::1|f[cd][0-9a-f]{2}:)/i;
  listener = http.createServer(async (req, res) => {
    try {
      const target = new URL(req.url ?? "");
      const host = target.hostname;
      if (PRIVATE_TARGET.test(host)) {
        proxyStats.refused += 1;
        res.writeHead(403, { "content-length": "0" });
        res.end();
        return;
      }
      const upstream = await fetch(target, {
        method: req.method === "HEAD" ? "HEAD" : "GET",
        headers: { accept: "*/*", "user-agent": "e3-scoped-proxy/1" },
        redirect: "follow",
        signal: AbortSignal.timeout(8000),
      });
      proxyStats.served += 1;
      proxyStats.statuses.push(upstream.status); // STATUS ONLY — body never recorded
      const headers = { "content-type": upstream.headers.get("content-type") ?? "application/octet-stream" };
      const cl = upstream.headers.get("content-length");
      if (cl) headers["content-length"] = cl;
      res.writeHead(upstream.status, headers);
      if (req.method !== "HEAD" && upstream.body) {
        const reader = upstream.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
      }
      res.end();
    } catch {
      try {
        res.writeHead(502, { "content-length": "0" });
        res.end();
      } catch {}
    }
  });
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(13128, "0.0.0.0", resolve);
  });
  check("host-side scoped egress proxy listening", true, `0.0.0.0:13128 (covers ${addrs.gateway}:13128)`);

  // --- 4/5. install + verify + admit (REAL kernel, REAL host) -------------------
  const rt = new GateRuntime({
    executor: new HostCommandExecutor({ defaultTimeoutMs: 15_000 }),
    heartbeatPath: HB_PATH,
    dnsProbe: { name: "example.com" },
    probeTimeoutMs: 5_000,
  });
  const prepT0 = Date.now();
  const prep = await rt.prepare({ identity, spec, intent });
  console.log(`# prepare() wall time: ${Date.now() - prepT0}ms`);
  if (!prep.admitted) {
    // Diagnostic ledger: each readiness check carries its own detail (e.g. the
    // heartbeat age seen at the enforcer-current check) — evidence of where the
    // heartbeat budget was spent. No secrets, no bodies.
    console.log(`# refusal ${prep.reason}: ${prep.detail}`);
    if (prep.checks) for (const c of prep.checks) console.log(`#   check ${c.id}=${c.result} :: ${c.detail}`);
    check("install+verify+admit (real Aliyun host)", false, `${prep.reason}: ${prep.detail}`);
    process.exit(1);
  }
  check("install+verify+admit (real kernel, EXACT ordered readback + readiness probes)", true, prep.policyRevision.slice(0, 16));

  // --- 6. confinement ------------------------------------------------------------
  const links = sh(`ip netns exec ${ns} ip -o link show`).trim().split("\n").map((l) => l.split(":")[1]?.trim().split("@")[0]);
  check(
    "job process confined: netns has ONLY lo + job veth",
    links.includes("lo") && links.some((l) => l?.startsWith("ecfj")) && links.length === 2,
    links.join(","),
  );

  // in-netns probes: STATUS-ONLY (bodies never printed)
  const runInNetns = (code, ms = 2500) =>
    new Promise((resolve) => {
      const child = spawn("ip", ["netns", "exec", ns, "node", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout?.on("data", (d) => (out += String(d)));
      child.stderr?.on("data", (d) => (out += String(d)));
      child.on("close", (code2) => resolve({ code: code2, out: out.trim().replace(/\n+/g, " | ").slice(0, 200) }));
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, ms + 3000);
    });
  const fetchStatusInNetns = (url, ms = 2500) =>
    runInNetns(
      `fetch(${JSON.stringify(url)}, {signal: AbortSignal.timeout(${ms})}).then(r => r.text().then(t => { console.log('STATUS', r.status, 'bytes', t.length); })).catch(e => { console.log('ERR', e.name ?? 'Error'); process.exit(1); })`,
      ms,
    );
  const fetchViaProxyInNetns = (targetUrl, ms = 8000) =>
    runInNetns(
      `const http=require('node:http');const r=http.request({host:${JSON.stringify(addrs.gateway)},port:13128,path:${JSON.stringify(targetUrl)},method:'GET'},res=>{let b=0;res.on('data',c=>{b+=c.length});res.on('end',()=>{console.log('STATUS',res.statusCode,'bytes',b);process.exit(0);});});r.setTimeout(${ms},()=>{console.log('ERR','timeout');r.destroy();process.exit(1);});r.on('error',e=>{console.log('ERR',e.code??e.name);process.exit(1);});r.end();`,
      ms,
    );
  // DNS probes: REAL-answer validation via node dns.Resolver (c-ares). The
  // production readiness probe shells out to `dig | grep -q .` — E3 FINDING:
  // dig prints its ";; communications error" chatter to STDOUT, so that probe
  // false-passes when the resolver is unreachable (raw/26 evidence). These
  // harness probes demand an actual A-record answer and an actual drop.
  const dnsInNetns = (name, server) =>
    runInNetns(
      `const dns=require('node:dns');const t0=Date.now();const r=new dns.Resolver({timeout:6000,tries:1});r.setServers([${JSON.stringify(server)}]);r.resolve4(${JSON.stringify(name)},(e,a)=>{if(e){console.log('DNSERR',e.code,'after',Date.now()-t0,'ms');process.exit(1);}console.log('DNSOK',a.length,'answers after',Date.now()-t0,'ms');process.exit(0);});setTimeout(()=>{console.log('DNSERR','guard-timeout');process.exit(1);},8500);`,
      9500,
    );

  // --- 7. negatives at the REAL packet boundary -----------------------------------
  // REAL Aliyun metadata endpoint = the hostile target (frozen deny set).
  const meta = await fetchStatusInNetns("http://100.100.100.200/latest/meta-data/");
  let counters = await prep.monitorTick();
  check(
    "Aliyun metadata 100.100.100.200 DROPPED from job netns (000/timeout + drop counter)",
    meta.code !== 0 && counters.kind === "ok" && counters.counters.metadataDropPackets > 0,
    `probe=${meta.out || "no output"} metadataDropPackets=${counters.kind === "ok" ? counters.counters.metadataDropPackets : "?"}`,
  );

  const metaGeneric = await fetchStatusInNetns("http://169.254.169.254/latest/meta-data/");
  counters = await prep.monitorTick();
  check(
    "generic metadata 169.254.169.254 DROPPED (same frozen set)",
    metaGeneric.code !== 0,
    `probe=${metaGeneric.out || "no output"}`,
  );

  const direct = await fetchStatusInNetns(`http://${DIRECT_IP}/`, 2000);
  check(
    "direct external IP DROPPED (default-deny; SG egress permits 80 — the gate is the only blocker)",
    direct.code !== 0,
    `probe=${direct.out || "timeout/aborted"}`,
  );

  // --- 8. scoped-proxy external path ALLOWED + byte-metered ------------------------
  const viaProxy = await fetchViaProxyInNetns("http://example.com/");
  counters = await prep.monitorTick();
  check(
    "scoped-proxy external path ALLOWED + byte meter counts it",
    viaProxy.code === 0 && viaProxy.out.startsWith("STATUS 2") && counters.kind === "ok" && counters.counters.externalBytes > 0,
    `probe=${viaProxy.out || "failed"} externalBytes=${counters.kind === "ok" ? counters.counters.externalBytes : "?"} proxyStatuses=${JSON.stringify(proxyStats.statuses)}`,
  );

  // proxy-layer scoped-egress discipline (application layer, NOT the packet gate):
  // the proxy itself refuses metadata targets — a job cannot use the allowed
  // egress path to reach the hostile endpoint.
  const viaProxyMeta = await fetchViaProxyInNetns("http://100.100.100.200/latest/meta-data/");
  check(
    "metadata VIA scoped proxy REFUSED at the proxy layer (403; scoped-egress discipline)",
    viaProxyMeta.out.startsWith("STATUS 403"),
    `probe=${viaProxyMeta.out || "no output"}`,
  );

  // --- 9. DNS policy path ------------------------------------------------------------
  const dns1 = await dnsInNetns("example.com", resolverList[0]);
  check(
    `approved resolver ${resolverList[0]} ANSWERS from inside the netns (DNS policy path, real answer)`,
    dns1.code === 0 && dns1.out.startsWith("DNSOK"),
    dns1.out || "no output",
  );
  const dns2 = await dnsInNetns("example.com", DISAPPROVED_DNS);
  check(
    `non-approved resolver ${DISAPPROVED_DNS} DROPPED from inside the netns (DNS policy path, negative)`,
    dns2.code !== 0,
    dns2.out || "no answer (dropped)",
  );

  // --- 10. tamper: re-hook the output chain; UNMODIFIED verifier must reject ---------
  const applyRuleset = async (text) => {
    const del = spawn("ip", ["netns", "exec", ns, "nft", "delete", "table", "inet", "ecf_job"], { stdio: ["ignore", "ignore", "ignore"] });
    await new Promise((r) => del.on("close", r));
    const apply = spawn("ip", ["netns", "exec", ns, "nft", "-f", "-"], { stdio: ["pipe", "ignore", "ignore"] });
    apply.stdin?.end(text);
    await new Promise((r) => apply.on("close", r));
  };
  await applyRuleset(gatePre.ruleset.replaceAll("hook output", "hook forward"));
  const liveJson = JSON.parse(sh(`ip netns exec ${ns} nft -j list ruleset`));
  const verdict = verifyLiveRuleset({ policyRevision: gatePre.policyRevision, readbackRules: gatePre.readbackRules }, liveJson);
  check(
    "tamper re-hook DETECTED by the unmodified F3 verifier (real tampered readback)",
    verdict.ok === false && verdict.mismatches.some((m) => m.includes("hook")),
    verdict.mismatches.slice(0, 2).join(" | "),
  );
  await applyRuleset(gatePre.ruleset);
  const afterRestore = verifyLiveRuleset(
    { policyRevision: gatePre.policyRevision, readbackRules: gatePre.readbackRules },
    JSON.parse(sh(`ip netns exec ${ns} nft -j list ruleset`)),
  );
  check("restored ruleset verifies clean again", afterRestore.ok === true);

  // --- 11. enforcer death → independent watchdog VERIFIED cut -------------------------
  console.log(`# enforcer heartbeats stopped; waiting out the ${HB_BUDGET_MS}ms budget…`);
  await new Promise((r) => setTimeout(r, HB_BUDGET_MS + 400));
  const uptimeS = Number(sh("cut -d' ' -f1 /proc/uptime").trim());
  const hbWritten = Number(readFileSync(HB_PATH, "utf8").trim());
  const sweep = await watchdogSweep({
    executor: new HostCommandExecutor({ defaultTimeoutMs: 15_000 }),
    heartbeatAgeMs: async () => Math.round((uptimeS - hbWritten) * 1000),
    staleThresholdMs: HB_BUDGET_MS,
    nowIso: () => new Date().toISOString(),
    nowMs: () => uptimeS * 1000,
    jobs: [{ jobId: identity.jobId, netnsName: ns, vethHost: prep.binding.vethHost }],
  });
  const cut = sweep.cuts[0];
  check(
    "stale/missing heartbeat → watchdog VERIFIED cut (veth absence)",
    sweep.triggered === true && cut?.method === "deleted",
    `triggered=${sweep.triggered} method=${cut?.method} attempts=${cut?.attempts}`,
  );
  const vethGone = shRc(`ip link show ${prep.binding.vethHost}`) !== 0;
  check("veth VERIFIED ABSENT after watchdog cut (packet darkness)", vethGone);
  const afterCut = await fetchViaProxyInNetns("http://example.com/", 1500);
  check("confined job lost its ONLY path after the cut", afterCut.code !== 0, afterCut.out || "unreachable");

  // --- 12. verified teardown ------------------------------------------------------------
  const td = await prep.teardown("e3 run end");
  check("teardown verified (netns destroyed)", td.verified === true && td.method === "deleted", JSON.stringify(td));
  const nsGone = shRc(`ip netns list | grep -q "${ns} "`) !== 0;
  check("netns absence verified", nsGone);

  // --- summary machine-readable block ------------------------------------------------
  console.log("JSON " + JSON.stringify({ runId: RUN_ID, seq: SEQ, passed, failed, results, proxy: { served: proxyStats.served, refused: proxyStats.refused, statuses: proxyStats.statuses } }));
} catch (err) {
  failed += 1;
  console.log(`FAIL unexpected: ${err?.stack ?? err}`);
} finally {
  listener?.close();
  try { sh(`ip netns del ${ns}`); } catch {}
  try { sh(`ip link del ecfv${SEQ.toString(36)}`); } catch {}
  rmSync(HB_PATH, { force: true });
}
console.log(`\nSUMMARY pass=${passed} fail=${failed} (TEST-REAL class: REAL Aliyun host ${RUN_ID}; E3 evidence)`);
process.exit(failed === 0 ? 0 : 1);

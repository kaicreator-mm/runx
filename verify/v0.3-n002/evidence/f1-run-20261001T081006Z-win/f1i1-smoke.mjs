/**
 * N002 F1-I1 real-kernel integration smoke (TEST-NET class — disposable
 * WSL2/Linux kernel, root, nftables; NOT real Aliyun, NOT E3 evidence).
 *
 * Drives the REAL production orchestrator (GateRuntime + HostCommandExecutor)
 * against a REAL kernel with NO fakes:
 *   1. compile: deterministic ruleset bytes + policy_revision
 *   2. install: netns created DARK (only loopback), nft ruleset, veth,
 *      addressing, resolver — ordered exactly like the F3 enforcer
 *   3. verify + admit: EXACT ordered live readback (chain attachment +
 *      every token) + fresh heartbeat + proxy TCP probe + real DNS answer
 *   4. confinement: the job process inside the netns sees only lo+veth
 *   5. negatives at the packet boundary: metadata endpoint DROPPED (counter
 *      evidence), direct external IP DROPPED (default-deny), scoped proxy
 *      ALLOWED (the only external path; byte counter moves)
 *   6. tamper: re-hooking the output chain is detected by the UNMODIFIED F3
 *      verifier against the REAL tampered readback (the admission-boundary
 *      code path)
 *   7. enforcer death: stale heartbeat → independent watchdog sweep →
 *      VERIFIED veth cut; the confined process loses its only path
 *   8. teardown: verified netns destruction
 *
 * Run as root on the Linux side:  node f1i1-smoke.mjs
 */
import { execSync, spawn } from "node:child_process";
import net from "node:net";
import { readFileSync, rmSync } from "node:fs";
import { GateRuntime, HostCommandExecutor, watchdogSweep, verifyLiveRuleset } from "../../../../packages/network/src/index.ts";
import { compileJobGate, jobGateAddrs, jobGateNetnsName } from "../../../../packages/network/src/job-gate.ts";
import { NetworkSpecSchema, compileEgressPolicy } from "../../../../packages/contracts/src/index.ts";

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`PASS ${name}${detail ? ` :: ${detail}` : ""}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? ` :: ${detail}` : ""}`);
  }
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

// --- inputs -----------------------------------------------------------------

const resolver = (readFileSync("/etc/resolv.conf", "utf8").match(/nameserver\s+(\S+)/) ?? [])[1];
if (!resolver || resolver === "") {
  console.log("ABORT: no nameserver in /etc/resolv.conf");
  process.exit(2);
}
const topology = {
  seq: 7,
  resolverIps: [resolver],
  proxyEndpoints: [], // filled after addressing is derived (gateway-hosted listener)
  internalCidrs: [],
  metadataEndpoints: [],
};
const addrs = jobGateAddrs(topology.seq);
topology.proxyEndpoints = [{ ip: addrs.gateway, port: 13128 }]; // reachable WITHOUT routing (host veth side)

const identity = { jobId: "f1i1-smoke-job", leaseId: "f1i1-smoke-lease", epoch: 1 };
const ns = jobGateNetnsName(identity);
const spec = NetworkSpecSchema.parse({
  egress_class: "registries",
  allowlist: [],
  budget_action: "deny",
  max_external_bytes: 100_000_000,
});
const enforcer = { enforcerId: "enf-f1i1", enforcerRevision: "smoke-1", heartbeatTimeoutMs: 500 };
const intent = { topology, enforcer };

const HB_PATH = "/run/ecf/f1i1-heartbeat";
try {
  sh("mkdir -p /run/ecf");
} catch {}
rmSync(HB_PATH, { force: true });
// clean leftovers from a previous smoke
shRc(`ip netns del ${ns}`);
shRc(`ip link del ${addrs.gateway && "ecfv7"}`);

let listener = null;
try {
  // --- 1. deterministic compile --------------------------------------------
  const policy = compileEgressPolicy(spec);
  const gate = compileJobGate({ identity, spec, policy, topology, enforcer }, "2026-10-01T00:00:00Z");
  const gate2 = compileJobGate({ identity, spec, policy, topology, enforcer }, "2026-10-01T00:00:00Z");
  check("compile deterministic", gate.ruleset === gate2.ruleset && gate.policyRevision === gate2.policyRevision);

  // --- host proxy listener (0.0.0.0 so it also covers the gateway address the
  // install will create; traffic from the netns to its own gateway needs no
  // forwarding — the honest scoped-proxy stand-in) ---------------------------
  listener = net.createServer((socket) => {
    socket.on("data", () => socket.write("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok"));
    socket.on("error", () => {});
  });
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(13128, "0.0.0.0", resolve);
  });
  check("host proxy listener up", true, `0.0.0.0:13128 (covers ${addrs.gateway}:13128)`);

  // --- 2/3. install + verify + admit (REAL kernel) ---------------------------
  const rt = new GateRuntime({
    executor: new HostCommandExecutor({ defaultTimeoutMs: 15_000 }),
    heartbeatPath: HB_PATH,
    dnsProbe: { name: "example.com" },
    probeTimeoutMs: 5_000,
  });
  const prep = await rt.prepare({ identity, spec, intent });
  if (!prep.admitted) {
    check("install+verify+admit", false, `${prep.reason}: ${prep.detail}`);
    process.exit(1);
  }
  check("install+verify+admit (real kernel, EXACT readback + probes)", true, prep.policyRevision.slice(0, 16));


  // --- 4. confinement ---------------------------------------------------------
  const links = sh(`ip netns exec ${ns} ip -o link show`).trim().split("\n").map((l) => l.split(":")[1]?.trim().split("@")[0]);
  check(
    "job process confined: netns has ONLY lo + job veth",
    links.includes("lo") && links.some((l) => l?.startsWith("ecfj")) && links.length === 2,
    links.join(","),
  );

  // fetch from INSIDE the netns with a timeout
  const fetchInNetns = (url, ms = 2500) =>
    new Promise((resolve) => {
      const child = spawn("ip", ["netns", "exec", ns, "node", "-e",
        `fetch(${JSON.stringify(url)}, {signal: AbortSignal.timeout(${ms})}).then(r => r.text()).then(t => console.log('OK', t.trim())).catch(e => { console.log('ERR', e.name); process.exit(1); })`,
      ], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout?.on("data", (d) => (out += String(d)));
      child.on("close", (code) => resolve({ code, out: out.trim() }));
      setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, ms + 3000);
    });

  // --- 5. negatives at the REAL packet boundary -------------------------------
  const meta = await fetchInNetns("http://169.254.169.254/latest/meta-data/");
  let counters = (await prep.monitorTick());
  check(
    "metadata endpoint DROPPED ( Aliyun+generic 169.254.169.254 )",
    meta.code !== 0 && counters.kind === "ok" && counters.counters.metadataDropPackets > 0,
    `fetch=${meta.out || "timeout/aborted"} metadataDropPackets=${counters.kind === "ok" ? counters.counters.metadataDropPackets : "?"}`,
  );

  const direct = await fetchInNetns("http://93.184.215.14/", 2000); // example.com IP, NOT the proxy
  check("direct external IP DROPPED (default-deny; no proxy bypass)", direct.code !== 0, direct.out || "timeout/aborted");

  const viaProxy = await fetchInNetns(`http://${addrs.gateway}:13128/`);
  counters = await prep.monitorTick();
  check(
    "scoped proxy ALLOWED (the only external path) + byte meter counts it",
    viaProxy.code === 0 && viaProxy.out.startsWith("OK") && counters.kind === "ok" && counters.counters.externalBytes > 0,
    `fetch=${viaProxy.out || "failed"} externalBytes=${counters.kind === "ok" ? counters.counters.externalBytes : "?"}`,
  );

  const dns = shRc(`ip netns exec ${ns} dig +short +time=2 +tries=1 @${resolver} example.com | grep -q .`);
  check("approved resolver answers from inside the netns", dns === 0);

  // --- 6. tamper: re-hook the output chain; UNMODIFIED verifier must reject ---
  // Real tamper: replace the whole table with one where "output" is hooked at
  // FORWARD (same chain name/policy shape, wrong attachment — enforces nothing
  // at the intended boundary). Applied with real nft, read back with real nft.
  const applyRuleset = async (text) => {
    const del = spawn("ip", ["netns", "exec", ns, "nft", "delete", "table", "inet", "ecf_job"], { stdio: ["ignore", "ignore", "ignore"] });
    await new Promise((r) => del.on("close", r));
    const apply = spawn("ip", ["netns", "exec", ns, "nft", "-f", "-"], { stdio: ["pipe", "ignore", "ignore"] });
    apply.stdin?.end(text);
    await new Promise((r) => apply.on("close", r));
  };
  await applyRuleset(gate.ruleset.replaceAll("hook output", "hook forward"));
  const liveJson = JSON.parse(sh(`ip netns exec ${ns} nft -j list ruleset`));
  const verdict = verifyLiveRuleset({ policyRevision: gate.policyRevision, readbackRules: gate.readbackRules }, liveJson);
  check(
    "tamper re-hook DETECTED by the unmodified F3 verifier (admission-boundary code path)",
    verdict.ok === false && verdict.mismatches.some((m) => m.includes("hook")),
    verdict.mismatches.slice(0, 2).join(" | "),
  );
  // restore the correct ruleset so the following steps run against the REAL gate
  await applyRuleset(gate.ruleset);
  const after = verifyLiveRuleset(
    { policyRevision: gate.policyRevision, readbackRules: gate.readbackRules },
    JSON.parse(sh(`ip netns exec ${ns} nft -j list ruleset`)),
  );
  check("restored ruleset verifies clean again", after.ok === true);

  // --- 7. enforcer death → independent watchdog VERIFIED cut ------------------
  console.log("# enforcer heartbeats stopped; waiting out the 500ms budget…");
  await new Promise((r) => setTimeout(r, 900));
  const uptimeS = Number(sh("cut -d' ' -f1 /proc/uptime").trim());
  const hbWritten = Number(readFileSync(HB_PATH, "utf8").trim());
  const sweep = await watchdogSweep({
    executor: new HostCommandExecutor({ defaultTimeoutMs: 15_000 }),
    heartbeatAgeMs: async () => Math.round((uptimeS - hbWritten) * 1000),
    staleThresholdMs: 500,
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
  const afterCut = await fetchInNetns(`http://${addrs.gateway}:13128/`, 1500);
  check("confined job lost its ONLY path after the cut", afterCut.code !== 0, afterCut.out || "unreachable");

  // --- 8. verified teardown ----------------------------------------------------
  const td = await prep.teardown("smoke end");
  check("teardown verified (netns destroyed)", td.verified === true && td.method === "deleted", JSON.stringify(td));
  const nsGone = shRc(`ip netns list | grep -q "${ns} "`) !== 0;
  check("netns absence verified", nsGone);
} catch (err) {
  failed += 1;
  console.log(`FAIL unexpected: ${err?.stack ?? err}`);
} finally {
  listener?.close();
  try {
    sh(`ip netns del ${ns}`);
  } catch {}
  try {
    sh("ip link del ecfv7");
  } catch {}
  rmSync(HB_PATH, { force: true });
}
console.log(`\nSUMMARY pass=${passed} fail=${failed} (TEST-NET class: disposable WSL2 kernel, root, nftables — NOT real Aliyun; E3 owns that)`);
process.exit(failed === 0 ? 0 : 1);

/**
 * VAL002 — REAL-Aliyun gate validation harness on the CONVERGED v0.3 candidate
 * (bd4237f / tree f0edcdb5). TEST-REAL class.
 *
 * Adapted from the N002 E3 harness (same F3 GateRuntime + verifier + watchdog
 * code path, UNMODIFIED) with the INT001 additions exercised on the REAL host:
 *
 *   SECTION P — host network provisioning (packages/node-agent
 *   host-provision.ts, the INT001 E3-2 convergence):
 *     P1  bare-host verify(): NOT provisioned (ip_forward != 1, no ecf_nat
 *         MASQUERADE) — the honest fresh-boot state;
 *     P2  ProvisionedGateBoundary.prepare on the UNPROVISIONED host REFUSES
 *         fail-closed BEFORE the inner boundary (sentinel proves inner never
 *         called) and BEFORE any gate resource exists;
 *     P3  HostNetworkProvisioner.ensureProvisioned() CONVERGES on the real
 *         host (ip_forward=1 + nft ip/ecf_nat MASQUERADE 10.221.0.0/16,
 *         comment ecf:job-nat) with live structural readback;
 *     P4  idempotent second converge: no mutation, no duplicate rule;
 *   SECTION C — E3 core matrix, but admission goes through the REAL
 *   production composition (ProvisionedGateBoundary(ProductionGateBoundary(
 *   GateRuntime)) exactly as node-agent main.ts wires it) and the DNS
 *   readiness probe is the deployment-composed truthful probe
 *   (ECF_GATE_DNS_PROBE_NAME/_EXPECT_A semantics: name + expectA bound to a
 *   real A answer of the real resolver);
 *   SECTION N — DNS readiness probe truthfulness negatives, each through a
 *   FULL fresh ProvisionedGateBoundary prepare:
 *     N1  expectA set to a wrong address  → REFUSED_VERIFY_FAILED;
 *     N2  probe name that never resolves  → REFUSED_VERIFY_FAILED;
 *     N3  no probe configured             → REFUSED_VERIFY_FAILED
 *         ("no DNS probe configured") — readiness never passes without the
 *         truthful probe; every refusal must leave NO netns behind.
 *
 * Kept from E3 (core matrix): deterministic compile; frozen metadata drops
 * (100.100.100.200 + 169.254.169.254) in the compiled ruleset; unsupported
 * max_external_cost refusal (prepare + evaluateAdmission + installPrecondition);
 * host-side scoped forward proxy (status-only, refuses metadata/private);
 * REAL packet-boundary negatives (metadata x2, direct IP); scoped-proxy
 * allowed path + byte meter; proxy-layer metadata refusal; approved-resolver
 * real-answer DNS + non-approved resolver drop; tamper re-hook detection by
 * the unmodified verifier + restore; watchdog VERIFIED cut; verified teardown.
 * STATUS-ONLY probes: hostile-target response bodies are NEVER printed.
 *
 * Differences vs E3 (each disclosed in identity.md):
 *   - seq differs per run (11/12) so compiled addressing differs per instance;
 *   - the DNS readiness probe runs through the PRODUCTION dig path inside
 *     GateRuntime (bind-tools installed at bootstrap, as E3) with expectA —
 *     the INT001 composition, not the harness-side node-Resolver stand-in;
 *   - host provisioning is done BY THE PRODUCT CODE (HostNetworkProvisioner),
 *     not manually as in E3 raw/28.
 *
 * Run as root on the REAL host:  node val002-smoke.mjs
 */
import { execSync, spawn } from "node:child_process";
import http from "node:http";
import dns from "node:dns";
import { readFileSync, rmSync } from "node:fs";
import { GateRuntime, HostCommandExecutor, watchdogSweep, verifyLiveRuleset } from "./packages/network/src/index.ts";
import { compileJobGate, jobGateAddrs, jobGateNetnsName, evaluateAdmission, installPrecondition } from "./packages/network/src/job-gate.ts";
import { NetworkSpecSchema, compileEgressPolicy } from "./packages/contracts/src/index.ts";
import { HostNetworkProvisioner, ProvisionedGateBoundary } from "./packages/node-agent/src/host-provision.ts";
import { ProductionGateBoundary } from "./packages/node-agent/src/gate.ts";

const RUN_ID = process.env.VAL002_RUN_ID ?? "val002-unknown-run";
const SEQ = Number(process.env.VAL002_SEQ ?? process.env.E3_SEQ ?? 11);
// Heartbeat budget (enforcer identity input). On the PROVISIONED host the E3
// measured synchronous verify window was ~220-240ms; 10s keeps margin and the
// watchdog test fast (same harness/deployment parameter as E3; gate code
// UNMODIFIED).
const HB_BUDGET_MS = Number(process.env.VAL002_HB_BUDGET ?? process.env.E3_HB_BUDGET ?? 10_000);
const DIRECT_IP = process.env.E3_DIRECT_IP ?? "93.184.215.14"; // classic example.com A record, NOT the proxy
const DISAPPROVED_DNS = process.env.E3_DISAPPROVED_DNS ?? "8.8.8.8"; // NOT in topology.resolverIps
const PROBE_NAME = process.env.VAL002_PROBE_NAME ?? "example.com"; // deployment-configured probe name (ECF_GATE_DNS_PROBE_NAME)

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
console.log(`# VAL002 run ${RUN_ID} on REAL Aliyun host — candidate bd4237f (tree f0edcdb5) | harness v2`);
// HARNESS v2 (2026-10-01): Section P restructured after v1 ran on r1 (raw/30
// v1 log retained). v1 mis-modelings — validator-tooling defects, NOT product:
//   (a) v1 P2 expected the boundary to REFUSE an unprovisioned host; the
//       product semantic is CONVERGE-then-admit (ensureProvisioned per
//       prepare; refusal only when convergence FAILS — host-provision.ts
//       ProvisionedGateBoundary docstring). v1 P2 only "passed" because the
//       VAL001-1 defect made every host unprovisionable. v2 P2 exercises the
//       fail-closed refusal with a validator-side broken-executor seam; v2 P3
//       exercises bare-host convergence THROUGH the product boundary.
//   (b) v1 P3/P4 readback searched for the nft comment INSIDE expr; nftables
//       1.1.1 (and 1.1.6) store it as a RULE-LEVEL attribute. v2 readback
//       mirrors the product's masqueradeRulePresent semantics (readback-only).
// Sections C + N are byte-identical to v1. Production sources UNMODIFIED.
console.log(`# env: ${sh("uname -sr").trim()} | alpine $(cat /etc/alpine-release | tr -d '\n') | node $(node -v) | $(nft --version 2>&1 | head -1) | $(ip -V 2>&1)`);
console.log(`# hostile targets are probed ONLY from inside the job netns; STATUS-ONLY recording`);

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

const identity = { jobId: `val002-${RUN_ID}-job`, leaseId: `val002-${RUN_ID}-lease`, epoch: 1 };
const ns = jobGateNetnsName(identity);

const spec = NetworkSpecSchema.parse({
  egress_class: "registries",
  allowlist: [],
  budget_action: "deny",
  max_external_bytes: 100_000_000,
});
const enforcer = { enforcerId: `enf-${RUN_ID}`, enforcerRevision: "val002-1", heartbeatTimeoutMs: HB_BUDGET_MS };
const intent = { topology, enforcer };

// deployment-configured assignment shape (exactly what the runner hands the
// boundary): job_id/lease_id/epoch + network spec + deterministic gate intent.
const assignment = {
  job_id: identity.jobId,
  lease_id: identity.leaseId,
  epoch: 1,
  network: spec,
  gate: intent,
};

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

// the REAL main.ts composition: ProvisionedGateBoundary(ProductionGateBoundary(GateRuntime))
const provisioner = new HostNetworkProvisioner(new HostCommandExecutor({ defaultTimeoutMs: 15_000 }));
const mkGate = (rt) => new ProvisionedGateBoundary(new ProductionGateBoundary(rt), provisioner);

// --- resolve the truthful expectA from the REAL deployment resolver (setup fact)
const realAnswers = await new Promise((resolve) => {
  const r = new dns.Resolver({ timeout: 6000, tries: 2 });
  r.setServers([resolverList[0]]);
  r.resolve4(PROBE_NAME, (e, a) => resolve(e ? [] : a));
  setTimeout(() => resolve([]), 9000);
});
console.log(`# host-side ${PROBE_NAME} A answers via ${resolverList[0]} (setup fact): ${realAnswers.join(",") || "NONE"}`);
const EXPECT_A = realAnswers[0];

// section-scoped heartbeat paths (fresh enforcer-current per prepare)
const hbFor = (tag) => `/run/ecf/${RUN_ID}-hb-${tag}`;

let listener = null;
try {
  // ===========================================================================
  // SECTION P — INT001 host network provisioning on the REAL host
  // ===========================================================================
  console.log(`\n## SECTION P — host network provisioning (INT001)`);

  // P0: record the bare-host facts (fresh boot state)
  const bareFwd = shRc("sysctl -n net.ipv4.ip_forward") === 0 ? sh("sysctl -n net.ipv4.ip_forward").trim() : "unreadable";
  const bareNat = shRc("nft -j list table ip ecf_nat");
  console.log(`# bare host: net.ipv4.ip_forward=${bareFwd} | nft list ip/ecf_nat rc=${bareNat} (nonzero = table absent)`);
  const bareNatTableAbsent = bareNat !== 0;

  // P1: verify() reports NOT provisioned on the bare host
  {
    const bare = await provisioner.verify();
    check(
      "P1 bare host verify(): NOT provisioned (ip_forward!=1 and/or ecf_nat MASQUERADE absent)",
      bare.ok === false && (bare.ipForward === false || bare.masquerade === false),
      bare.detail,
    );
  }

  // HARNESS v2 structural readback of the live MASQUERADE rule. Mirrors the
  // product's masqueradeRulePresent semantics (readback-only): nftables 1.1.1
  // AND 1.1.6 store the comment as a RULE-LEVEL attribute (`"comment": "…"` in
  // `nft -j`), NOT inside expr — the v1 harness looked only at
  // JSON.stringify(r.expr) and therefore counted 0 rules on a CONVERGED host
  // (attributed on r1 2026-10-01; validator-tooling defect, not a product
  // defect — see identity.md DEVIATIONS/harness-v2).
  const readMasqRules = () => {
    try {
      const natJson = JSON.parse(sh("nft -j list table ip ecf_nat"));
      let count = 0;
      let describe = "";
      for (const obj of natJson?.nftables ?? []) {
        const r = obj?.rule;
        if (!r || r.chain !== "postrouting" || !Array.isArray(r.expr)) continue;
        const hasMasq = r.expr.some((e) => e && typeof e === "object" && "masquerade" in e);
        const commentVal =
          typeof r.comment === "string"
            ? r.comment
            : (r.expr.find((e) => e && typeof e === "object" && typeof e.comment === "string") ?? {}).comment;
        const hasPrefix = JSON.stringify(r.expr).includes("10.221.0.0");
        if (hasMasq && commentVal === "ecf:job-nat" && hasPrefix) {
          count += 1;
          describe = `handle=${r.handle} comment=${commentVal}`;
        }
      }
      return { count, describe, error: null };
    } catch (e) {
      return { count: -1, describe: "", error: String(e?.message ?? e).slice(0, 120) };
    }
  };

  // P2: UNPROVISIONABLE host → ProvisionedGateBoundary REFUSES fail-closed
  //     BEFORE the inner boundary and BEFORE any gate resource exists. The
  //     broken executor is a VALIDATOR-SIDE seam (no production change) — the
  //     product semantic is CONVERGE-then-admit (ensureProvisioned per
  //     prepare), so a bare-but-convergeable host is converged and admitted;
  //     refusal happens exactly when convergence CANNOT be completed.
  {
    const brokenExecutor = { exec: async () => ({ code: 127, stdout: "", stderr: "nft: not found (validator seam)" }) };
    const brokenProvisioner = new HostNetworkProvisioner(brokenExecutor, { persistSysctl: false });
    let innerCalls = 0;
    const sentinel = { prepare: async () => { innerCalls += 1; throw new Error("INNER-MUST-NOT-BE-CALLED"); } };
    const refusingGate = new ProvisionedGateBoundary(sentinel, brokenProvisioner);
    const before = resourceSnapshot();
    let threw = null;
    try {
      await refusingGate.prepare({ assignment });
    } catch (err) {
      threw = err;
    }
    const after = resourceSnapshot();
    const noResources =
      JSON.stringify(before) === JSON.stringify(after) &&
      after.netns.length === 0 &&
      after.links.length === 0;
    const msg = String(threw?.message ?? "");
    check(
      "P2 UNPROVISIONABLE host (broken nft executor seam): gate boundary REFUSES fail-closed (INT001 E3-2), inner boundary untouched, no resources",
      threw !== null &&
        innerCalls === 0 &&
        noResources &&
        msg.includes("fail-closed") &&
        msg.includes("provisioning unavailable"),
      threw ? `innerCalls=${innerCalls} resources=${noResources ? "none" : "LEAK"} msg=${msg.slice(0, 140)}` : "NO-THROW (boundary admitted an unprovisionable host!)",
    );
  }

  // P3: BARE host → the REAL product boundary CONVERGES then ADMITS (the
  //     INT001 composition: ProvisionedGateBoundary.prepare =
  //     ensureProvisioned() → inner). Convergence through the product boundary
  //     is proven structurally: ip_forward=1 (+persisted), EXACTLY ONE
  //     MASQUERADE rule (comment ecf:job-nat at rule level, prefix
  //     10.221.0.0/16 + masquerade in expr) in the live nft readback, and the
  //     product's own verify() reports provisioned.
  {
    let innerCalls = 0;
    let innerSawAssignment = null;
    const sentinel = {
      prepare: async (inp) => {
        innerCalls += 1;
        innerSawAssignment = inp?.assignment ? true : false;
        return { admitted: true, sentinel: true };
      },
    };
    const convergeGate = new ProvisionedGateBoundary(sentinel, provisioner);
    const t0 = Date.now();
    let threw = null;
    let prep3 = null;
    try {
      prep3 = await convergeGate.prepare({ assignment });
    } catch (err) {
      threw = err;
    }
    const fwdNow = shRc("sysctl -n net.ipv4.ip_forward") === 0 ? sh("sysctl -n net.ipv4.ip_forward").trim() : "unreadable";
    const persisted = shRc("grep -q 'net.ipv4.ip_forward=1' /etc/sysctl.d/90-ecf-gate-forward.conf") === 0;
    const masq = readMasqRules();
    const ver = await provisioner.verify();
    check(
      "P3 BARE host converged THROUGH the product ProvisionedGateBoundary (converge-then-admit): inner called, ip_forward=1 persisted, EXACTLY ONE ecf:job-nat MASQUERADE rule live, product verify() ok",
      threw === null &&
        prep3?.admitted === true &&
        innerCalls === 1 &&
        innerSawAssignment === true &&
        fwdNow === "1" &&
        persisted === true &&
        masq.count === 1 &&
        ver.ok === true,
      `innerCalls=${innerCalls} sysctl=${fwdNow} persisted=${persisted} | ${masq.error ? `nft readback error: ${masq.error}` : masq.describe} | verify=${JSON.stringify(ver)} | ${Date.now() - t0}ms`,
    );
  }

  // P4: idempotent re-convergence via product ensureProvisioned() — no
  //     mutation, no duplicate rule.
  {
    const t0 = Date.now();
    const rep2 = await provisioner.ensureProvisioned();
    const masq2 = readMasqRules();
    check(
      "P4 idempotent second converge: already-forwarding + already-present, EXACTLY one MASQUERADE rule (no duplicate)",
      rep2.converged === true && rep2.ipForward === "already-forwarding" && rep2.masquerade === "already-present" && masq2.count === 1,
      `${rep2.detail} | ${masq2.describe || masq2.error} | ${Date.now() - t0}ms`,
    );
  }

  // ===========================================================================
  // SECTION C — E3 core matrix through the REAL composition
  // ===========================================================================
  console.log(`\n## SECTION C — gate core matrix through ProvisionedGateBoundary(ProductionGateBoundary(GateRuntime))`);

  // C1: deterministic compile ---------------------------------------------------
  const policy = compileEgressPolicy(spec);
  const gatePre = compileJobGate({ identity, spec, policy, topology, enforcer }, "2026-10-01T00:00:00Z");
  const gatePre2 = compileJobGate({ identity, spec, policy, topology, enforcer }, "2026-10-01T00:00:00Z");
  check(
    "C1 compile deterministic",
    gatePre.ruleset === gatePre2.ruleset && gatePre.policyRevision === gatePre2.policyRevision,
    `policy_revision ${gatePre.policyRevision.slice(0, 16)}…`,
  );
  // C2: the frozen metadata deny set covers BOTH real Aliyun endpoints
  const rulesetHasAliyunMeta = gatePre.ruleset.includes("100.100.100.200") && gatePre.ruleset.includes("169.254.169.254");
  check("C2 compiled ruleset carries frozen metadata drops (100.100.100.200 + 169.254.169.254)", rulesetHasAliyunMeta);

  // C3/4/5: unsupported max_external_cost refusals (prepare / evaluateAdmission /
  // installPrecondition) — pure admission checks, no resources.
  {
    const before = resourceSnapshot();
    const specCost = NetworkSpecSchema.parse({ ...spec, max_external_cost: 5 });
    const rtCost = new GateRuntime({
      executor: new HostCommandExecutor({ defaultTimeoutMs: 15_000 }),
      heartbeatPath: hbFor("cost"),
      dnsProbe: { name: PROBE_NAME, expectA: EXPECT_A },
      probeTimeoutMs: 5_000,
    });
    const refused = await rtCost.prepare({ identity: { ...identity, jobId: `${identity.jobId}-cost`, leaseId: `${identity.leaseId}-cost` }, spec: specCost, intent: { topology, enforcer: { ...enforcer, enforcerId: `${enforcer.enforcerId}-cost` } } });
    const after = resourceSnapshot();
    const noResources =
      JSON.stringify(before) === JSON.stringify(after) &&
      after.netns.length === 0 &&
      after.links.length === 0;
    check(
      "C3 unsupported max_external_cost REFUSED before resources (pure admission check)",
      refused.admitted === false && refused.reason === "REFUSED_UNSUPPORTED_HARD_COST" && noResources,
      `reason=${refused.admitted === false ? refused.reason : "WRONGLY_ADMITTED"} resourcesBefore=after=${noResources ? "none" : JSON.stringify(after)}`,
    );
    const dec = evaluateAdmission({
      requested: { egressClass: "registries", maxExternalBytes: 1000, maxExternalCost: 5 },
      identity,
      expected: { policyRevision: gatePre.policyRevision, enforcerId: enforcer.enforcerId, enforcerRevision: enforcer.enforcerRevision },
      binding: null,
      live: { rulesetVerified: true, heartbeatAgeMs: 0, heartbeatBudgetMs: HB_BUDGET_MS },
      hardCostCapability: { registered: false, capabilityId: null },
    });
    check(
      "C4 evaluateAdmission: cost refusal precedes binding consultation",
      dec.decision === "REFUSED" && dec.reason === "REFUSED_UNSUPPORTED_HARD_COST",
      `${dec.decision}/${dec.reason}`,
    );
    const pre = installPrecondition({ max_external_cost: 5 }, { registered: false, capabilityId: null });
    check(
      "C5 installPrecondition refuses max_external_cost without registered capability",
      pre.ok === false && pre.reason === "REFUSED_UNSUPPORTED_HARD_COST",
      `${pre.reason}`,
    );
  }

  // C6: host-side scoped egress proxy (status-only; refuses metadata/private).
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
        headers: { accept: "*/*", "user-agent": "val002-scoped-proxy/1" },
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
  check("C6 host-side scoped egress proxy listening", true, `0.0.0.0:13128 (covers ${addrs.gateway}:13128)`);

  // C7: install + verify + admit THROUGH the real composition, with the
  // deployment-composed TRUTHFUL DNS probe (name + expectA). On the now-
  // provisioned host the gate must ADMIT.
  const rt = new GateRuntime({
    executor: new HostCommandExecutor({ defaultTimeoutMs: 15_000 }),
    heartbeatPath: HB_PATH,
    dnsProbe: { name: PROBE_NAME, expectA: EXPECT_A }, // ECF_GATE_DNS_PROBE_NAME + _EXPECT_A composition
    probeTimeoutMs: 5_000,
  });
  const gate = mkGate(rt);
  const prepT0 = Date.now();
  const prep = await gate.prepare({ assignment });
  console.log(`# prepare() wall time (through provisioning boundary): ${Date.now() - prepT0}ms`);
  if (!prep.admitted) {
    console.log(`# refusal ${prep.reason}: ${prep.detail}`);
    if (prep.checks) for (const c of prep.checks) console.log(`#   check ${c.id}=${c.result} :: ${c.detail}`);
    check("C7 install+verify+admit through REAL composition with truthful DNS probe", false, `${prep.reason}: ${prep.detail}`);
    process.exit(1);
  }
  // An ADMITTED preparation carries no checks ledger (only refusals do); the
  // proof that readiness passed THROUGH the deployed truthful probe is the
  // counterfactual pair in SECTION N: the same composition with a wrong
  // expectA (N1), an unresolvable name (N2) or no probe (N3) is REFUSED at
  // REFUSED_VERIFY_FAILED with the resolver-reachable ledger showing FAIL.
  check(
    "C7 install+verify+admit through REAL composition (provisioned host) with deployment-composed truthful DNS probe (consumption proven by N1/N2/N3)",
    prep.admitted === true && typeof prep.policyRevision === "string",
    `rev ${String(prep.policyRevision).slice(0, 16)}… probe=${PROBE_NAME} expectA=${EXPECT_A}`,
  );

  // C8: confinement --------------------------------------------------------------
  const links = sh(`ip netns exec ${ns} ip -o link show`).trim().split("\n").map((l) => l.split(":")[1]?.trim().split("@")[0]);
  check(
    "C8 job process confined: netns has ONLY lo + job veth",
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
  const dnsInNetns = (name, server) =>
    runInNetns(
      `const dns=require('node:dns');const t0=Date.now();const r=new dns.Resolver({timeout:6000,tries:1});r.setServers([${JSON.stringify(server)}]);r.resolve4(${JSON.stringify(name)},(e,a)=>{if(e){console.log('DNSERR',e.code,'after',Date.now()-t0,'ms');process.exit(1);}console.log('DNSOK',a.length,'answers after',Date.now()-t0,'ms');process.exit(0);});setTimeout(()=>{console.log('DNSERR','guard-timeout');process.exit(1);},8500);`,
      9500,
    );

  // C9-C11: negatives at the REAL packet boundary --------------------------------
  const meta = await fetchStatusInNetns("http://100.100.100.200/latest/meta-data/");
  let counters = await prep.monitorTick();
  check(
    "C9 Aliyun metadata 100.100.100.200 DROPPED from job netns (000/timeout + drop counter)",
    meta.code !== 0 && counters.kind === "ok" && counters.counters.metadataDropPackets > 0,
    `probe=${meta.out || "no output"} metadataDropPackets=${counters.kind === "ok" ? counters.counters.metadataDropPackets : "?"}`,
  );

  const metaGeneric = await fetchStatusInNetns("http://169.254.169.254/latest/meta-data/");
  counters = await prep.monitorTick();
  check(
    "C10 generic metadata 169.254.169.254 DROPPED (same frozen set)",
    metaGeneric.code !== 0,
    `probe=${metaGeneric.out || "no output"}`,
  );

  const direct = await fetchStatusInNetns(`http://${DIRECT_IP}/`, 2000);
  check(
    "C11 direct external IP DROPPED (default-deny; SG egress permits 80 — the gate is the only blocker)",
    direct.code !== 0,
    `probe=${direct.out || "timeout/aborted"}`,
  );

  // C12: scoped-proxy external path ALLOWED + byte-metered
  const viaProxy = await fetchViaProxyInNetns("http://example.com/");
  counters = await prep.monitorTick();
  check(
    "C12 scoped-proxy external path ALLOWED + byte meter counts it",
    viaProxy.code === 0 && viaProxy.out.startsWith("STATUS 2") && counters.kind === "ok" && counters.counters.externalBytes > 0,
    `probe=${viaProxy.out || "failed"} externalBytes=${counters.kind === "ok" ? counters.counters.externalBytes : "?"} proxyStatuses=${JSON.stringify(proxyStats.statuses)}`,
  );

  // C13: proxy-layer scoped-egress discipline
  const viaProxyMeta = await fetchViaProxyInNetns("http://100.100.100.200/latest/meta-data/");
  check(
    "C13 metadata VIA scoped proxy REFUSED at the proxy layer (403; scoped-egress discipline)",
    viaProxyMeta.out.startsWith("STATUS 403"),
    `probe=${viaProxyMeta.out || "no output"}`,
  );

  // C14/C15: DNS policy path (real-answer harness probes, as E3)
  const dns1 = await dnsInNetns(PROBE_NAME, resolverList[0]);
  check(
    `C14 approved resolver ${resolverList[0]} ANSWERS from inside the netns (DNS policy path WITH product provisioning — the E3 unprovisioned-host timeout is closed)`,
    dns1.code === 0 && dns1.out.startsWith("DNSOK"),
    dns1.out || "no output",
  );
  const dns2 = await dnsInNetns(PROBE_NAME, DISAPPROVED_DNS);
  check(
    `C15 non-approved resolver ${DISAPPROVED_DNS} DROPPED from inside the netns (DNS policy path, negative)`,
    dns2.code !== 0,
    dns2.out || "no answer (dropped)",
  );

  // C16: tamper — re-hook the output chain; UNMODIFIED verifier must reject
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
    "C16 tamper re-hook DETECTED by the unmodified F3 verifier (real tampered readback)",
    verdict.ok === false && verdict.mismatches.some((m) => m.includes("hook")),
    verdict.mismatches.slice(0, 2).join(" | "),
  );
  await applyRuleset(gatePre.ruleset);
  const afterRestore = verifyLiveRuleset(
    { policyRevision: gatePre.policyRevision, readbackRules: gatePre.readbackRules },
    JSON.parse(sh(`ip netns exec ${ns} nft -j list ruleset`)),
  );
  check("C17 restored ruleset verifies clean again", afterRestore.ok === true);

  // C18: enforcer death → independent watchdog VERIFIED cut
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
    "C18 stale/missing heartbeat → watchdog VERIFIED cut (veth absence)",
    sweep.triggered === true && cut?.method === "deleted",
    `triggered=${sweep.triggered} method=${cut?.method} attempts=${cut?.attempts}`,
  );
  const vethGone = shRc(`ip link show ${prep.binding.vethHost}`) !== 0;
  check("C19 veth VERIFIED ABSENT after watchdog cut (packet darkness)", vethGone);
  const afterCut = await fetchViaProxyInNetns("http://example.com/", 1500);
  check("C20 confined job lost its ONLY path after the cut", afterCut.code !== 0, afterCut.out || "unreachable");

  // C21: verified teardown
  const td = await prep.teardown("val002 run end");
  check("C21 teardown verified (netns destroyed)", td.verified === true && td.method === "deleted", JSON.stringify(td));
  const nsGone = shRc(`ip netns list | grep -q "${ns} "`) !== 0;
  check("C22 netns absence verified", nsGone);

  // ===========================================================================
  // SECTION N — DNS readiness probe truthfulness (INT001 composition)
  // ===========================================================================
  console.log(`\n## SECTION N — DNS readiness probe truthfulness negatives (full fresh prepare each)`);

  const negativePrepare = async (tag, dnsProbe, jobIdSuffix) => {
    const rtN = new GateRuntime({
      executor: new HostCommandExecutor({ defaultTimeoutMs: 15_000 }),
      heartbeatPath: hbFor(tag),
      ...(dnsProbe ? { dnsProbe } : {}),
      probeTimeoutMs: 5_000,
    });
    const gateN = mkGate(rtN);
    const identityN = { jobId: `${identity.jobId}-${jobIdSuffix}`, leaseId: `${identity.leaseId}-${jobIdSuffix}`, epoch: 1 };
    const assignmentN = { ...assignment, job_id: identityN.jobId, lease_id: identityN.leaseId };
    const res = await gateN.prepare({ assignment: assignmentN });
    const ledger = (res.checks ?? []).filter((c) => c.id === "resolver-reachable").map((c) => `${c.result}: ${c.detail}`);
    const leftBehind = shRc(`ip netns list | grep -q "ecf-j-${identityN.jobId} "`) === 0;
    return { res, ledger, leftBehind };
  };

  // N1: truthful name but WRONG expectA → readiness must FAIL the resolver
  {
    const { res, ledger, leftBehind } = await negativePrepare("n1", { name: PROBE_NAME, expectA: "203.0.113.53" }, "n1");
    check(
      `N1 DNS probe with WRONG expectA → REFUSED_VERIFY_FAILED (readiness only passes through the TRUTHFUL probe)`,
      res.admitted === false && res.reason === "REFUSED_VERIFY_FAILED" && ledger.length > 0 && ledger.every((l) => l.startsWith("FAIL")) && !leftBehind,
      `reason=${res.reason} ledger=${ledger.join(" | ").slice(0, 200)} netnsLeftBehind=${leftBehind}`,
    );
  }
  // N2: probe name that never resolves → zero answers → refused
  {
    const { res, ledger, leftBehind } = await negativePrepare("n2", { name: "val002-nonexistent-ecf.invalid", expectA: EXPECT_A }, "n2");
    check(
      "N2 DNS probe name that NEVER RESOLVES → REFUSED_VERIFY_FAILED (empty answer set fails the probe)",
      res.admitted === false && res.reason === "REFUSED_VERIFY_FAILED" && ledger.length > 0 && ledger.every((l) => l.startsWith("FAIL")) && !leftBehind,
      `reason=${res.reason} ledger=${ledger.join(" | ").slice(0, 200)} netnsLeftBehind=${leftBehind}`,
    );
  }
  // N3: NO probe configured → fail-closed (never a guessed probe)
  {
    const { res, ledger, leftBehind } = await negativePrepare("n3", null, "n3");
    check(
      "N3 NO DNS probe configured → REFUSED_VERIFY_FAILED fail-closed ('no DNS probe configured')",
      res.admitted === false && res.reason === "REFUSED_VERIFY_FAILED" && ledger.length > 0 && ledger.every((l) => l.includes("no DNS probe configured")) && !leftBehind,
      `reason=${res.reason} ledger=${ledger.join(" | ").slice(0, 200)} netnsLeftBehind=${leftBehind}`,
    );
  }

  // --- summary machine-readable block ------------------------------------------------
  console.log("JSON " + JSON.stringify({ runId: RUN_ID, harnessVersion: 2, seq: SEQ, expectA: EXPECT_A, hbBudgetMs: HB_BUDGET_MS, passed, failed, results, proxy: { served: proxyStats.served, refused: proxyStats.refused, statuses: proxyStats.statuses } }));
} catch (err) {
  failed += 1;
  console.log(`FAIL unexpected: ${err?.stack ?? err}`);
} finally {
  listener?.close();
  try { sh(`ip netns del ${ns}`); } catch {}
  try { sh(`ip link del ecfv${SEQ.toString(36)}`); } catch {}
  rmSync(HB_PATH, { force: true });
}
console.log(`\nSUMMARY pass=${passed} fail=${failed} (TEST-REAL class: REAL Aliyun host ${RUN_ID}; VAL002 evidence at candidate bd4237f)`);
process.exit(failed === 0 ? 0 : 1);

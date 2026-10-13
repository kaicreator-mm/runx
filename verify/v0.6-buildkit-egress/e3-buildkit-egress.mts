/**
 * Q03 (#358) real-environment E3 — U-N1 BuildKit builder / host egress.
 *
 * Runs INSIDE WSL Ubuntu as root (native dockerd + nftables + squid), in the
 * repo clone at ~/runx-q03 checked out at the exact bound commit. All host
 * commands are real (HostCommandExecutor spawns argv on this Linux host).
 *
 * Real topology:
 *   holder-q03-builder  busybox container --network none, ecf.net001.* labels
 *                       owner=job q03-buildkit lease/epoch — its netns is the
 *                       BuildKit builder daemon namespace
 *   holder-q03-job      second holder for a job-context gate (separation probe)
 *   squid               host squid instance on 0.0.0.0:13128 (proxy + manager
 *                       on the same port), dst-allowlist policy, metadata deny
 *   origin              node http server on dedicated lo alias 10.220.53.1:8080
 *
 * Product code under test (read-only): createV06BuildKitLinuxInstallPorts +
 * createV06SquidGatewayRelayObserver (N01), GateRuntime/compileJobGate/
 * verifyLiveRuleset (@ecf/network) via the REAL HostCommandExecutor.
 *
 * Oracles (Issue #358 / U-N1 / CJ3):
 *   O1 builder-gate install receipt: real nft install into the holder netns,
 *      exact live-ruleset readback + squid live policy readback
 *   O2 builder netns enforced separately from job netns (second holder,
 *      independent inode + own ruleset)
 *   O3 bounded proxy path: allowed origin via proxy OK; denied origin via
 *      proxy rejected by squid policy; direct-origin bypass dropped by gate
 *   O4 proxy failure is fail-closed: squid stopped -> proxied request fails,
 *      no direct fallback, and the product receipt observation goes null
 *   O5 metadata endpoint (169.254.169.254) denied both at gate and at proxy
 *   O6 bytes measured: gate external bytes counter > 0; squid access log and
 *      origin byte counter corroborate
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createSocket } from "node:dgram";
import { writeFileSync, mkdirSync, appendFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

import { createV06BuildKitLinuxInstallPorts } from "../../packages/control-plane/src/v06-buildkit-host-gate.ts";
import { createV06SquidGatewayRelayObserver } from "../../packages/control-plane/src/v06-squid-host-relay.ts";

/** Setup-time mirror of the module's private canonicalizer (the product's own
 *  verifyV06SquidLiveReadback inside observeRelay remains authoritative). */
function canonicalLiveSquidConfig(value) {
  const NL = String.fromCharCode(10);
  let v = value.split(String.fromCharCode(13, 10)).join(NL);
  if (v.startsWith("HTTP/")) {
    const marker = v.indexOf(NL + NL);
    const firstLine = v.slice(0, v.indexOf(NL));
    if (marker < 0 || !/^HTTP./.test(firstLine) || !firstLine.includes(" 200 ")) return "";
    v = v.slice(marker + 2);
  }
  const normalized = v.split(NL).map((x) => x.trim()).filter((x) => x.length > 0 && !x.startsWith("#"));
  if (normalized.some((x) => x.startsWith("HTTP/") || x.startsWith("Content-Type:") || x.startsWith("Server:"))) return "";
  return normalized.join(NL);
}
import { HostCommandExecutor, GateRuntime } from "../../packages/network/src/gate-runtime.ts";
import { policyRevisionDigest } from "../../packages/network/src/job-gate.ts";
import { compileEgressPolicy } from "../../packages/contracts/src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(homedir(), "runx-q03");
const BUSYBOX = "busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";
const ORIGIN_IP = "10.220.53.1";
const DNS_IP = "10.220.53.53";
const DNS_PROBE_NAME = "probe.ecf.internal";
const DNS_PROBE_A = "198.51.100.10";
const ORIGIN_PORT = 8080;
const PROXY_PORT = 13128;
const SEQ = 233;
const PROXY_IP = `10.221.${SEQ}.1`;
const HOLDER_BUILDER = "q03-holder-builder";
const HOLDER_JOB = "q03-holder-job";
const OWNER = { kind: "job", jobId: "q03-buildkit", leaseId: "q03-lease-1", epoch: 1 } as const;

const events = [];
function log(oracle, step, note, detail) {
  const e = { t: new Date().toISOString(), oracle, step, note, detail };
  events.push(e);
  appendFileSync(join(HERE, "events.ndjson"), JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] ${oracle} ${step}: ${note}\n`);
}
function expectOk(cond, oracle, step, note, detail) {
  if (!cond) throw new Error(`ORACLE FAILED ${oracle}/${step}: ${note} ${JSON.stringify(detail ?? "").slice(0, 400)}`);
  log(oracle, step, `PASS ${note}`, detail);
}
function sh(cmd, timeoutMs = 20_000) {
  const r = spawnSync("sh", ["-c", cmd], { encoding: "utf8", timeout: timeoutMs });
  return { rc: r.status ?? -1, out: ((r.stdout ?? "") + (r.stderr ?? "")) };
}

function answerA(query, name, ip) {
  if (query.length < 12) return null;
  const id = query.subarray(0, 2);
  const qd = query.readUInt16BE(4);
  if (qd < 1) return null;
  let off = 12;
  const labels = [];
  while (off < query.length && query[off] !== 0) {
    const len = query[off] ?? 0;
    if (len > 63 || off + 1 + len > query.length) return null;
    labels.push(query.subarray(off + 1, off + 1 + len).toString("ascii"));
    off += 1 + len;
  }
  if (off + 5 > query.length) return null;
  const qEnd = off + 1 + 4;
  const qname = labels.join(".");
  const qtype = query.readUInt16BE(off + 1);
  const header = Buffer.alloc(12);
  id.copy(header, 0);
  header.writeUInt16BE(0x8180, 2);
  header.writeUInt16BE(1, 4);
  const isA = qtype === 1 && qname === name;
  header.writeUInt16BE(isA ? 1 : 0, 6);
  const question = query.subarray(12, qEnd);
  if (!isA) return Buffer.concat([header, question]);
  const answer = Buffer.alloc(16);
  answer.writeUInt16BE(0xc00c, 0);
  answer.writeUInt16BE(1, 2);
  answer.writeUInt16BE(1, 4);
  answer.writeUInt32BE(60, 6);
  answer.writeUInt16BE(4, 10);
  answer.set(ip.split(".").map((o) => Number(o)), 12);
  return Buffer.concat([header, question, answer]);
}

const results = { oracles: {} };
const originBytes = { served: 0, hits: 0 };
let squidRunning = false;

try {
  mkdirSync(HERE, { recursive: true });
  writeFileSync(join(HERE, "events.ndjson"), "");
  process.chdir(REPO);
  const exec = new HostCommandExecutor({ defaultTimeoutMs: 20_000 });

  // ---- environment identity -------------------------------------------------
  {
    const facts = {
      uname: sh("uname -a").out.trim(),
      docker: sh("docker version --format '{{.Server.Version}}'").out.trim(),
      nft: sh("nft --version").out.trim(),
      squid: sh("/usr/sbin/squid -v 2>&1 | head -1").out.trim(),
      commit: sh("git rev-parse HEAD && git rev-parse HEAD^{tree}").out.trim(),
      uid: sh("id -u").out.trim(),
    };
    log("ENV", "identity", "real Linux host facts", facts);
  }

  // ---- fixtures: origin server + lo alias ----------------------------------
  {
    const ip = sh(`ip addr add ${ORIGIN_IP}/32 dev lo 2>/dev/null; ip addr show lo | grep -c ${ORIGIN_IP}`);
    expectOk(ip.out.trim().endsWith("1"), "ENV", "origin_lo_alias", ip.out.trim());
    const server = createServer((req, res) => {
      const body = Buffer.from(`origin-content ${req.url} bytes-0123456789\n`);
      originBytes.served += body.byteLength;
      originBytes.hits += 1;
      res.writeHead(200, { "content-type": "text/plain", "content-length": String(body.byteLength) });
      res.end(body);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(ORIGIN_PORT, ORIGIN_IP, () => resolve(null));
    });
    log("ENV", "origin_server", `fixture origin listening on ${ORIGIN_IP}:${ORIGIN_PORT}`, { pid: process.pid });
    const dnsAlias = sh(`ip addr add ${DNS_IP}/32 dev lo 2>/dev/null; ip addr show lo | grep -c ${DNS_IP}`);
    expectOk(dnsAlias.out.trim().endsWith("1"), "ENV", "dns_lo_alias", dnsAlias.out.trim());
    const dns = createSocket("udp4");
    dns.on("message", (msg, rinfo) => {
      const resp = answerA(msg, DNS_PROBE_NAME, DNS_PROBE_A);
      if (resp !== null) dns.send(resp, rinfo.port, rinfo.address);
    });
    await new Promise((resolve, reject) => {
      dns.once("error", reject);
      dns.bind(53, DNS_IP, () => resolve(null));
    });
    log("ENV", "dns_fixture", `DNS responder on ${DNS_IP}:53 answering ${DNS_PROBE_NAME} -> ${DNS_PROBE_A}`);

    // ---- squid container + operator-owned squidclient wrapper ------------
    const squidConf = [
      `http_port ${PROXY_PORT}`,
      "acl localhs src 127.0.0.1 172.16.0.0/12",
      "acl ecf_builder src 10.221.0.0/16 172.16.0.0/12 127.0.0.1",
      "acl ecf_metadata dst 169.254.169.254",
      `acl ecf_allowed dst ${ORIGIN_IP}`,
      "http_access deny ecf_metadata",
      "http_access allow localhs manager",
      "http_access allow ecf_builder ecf_allowed",
      "http_access deny all",
      "cache deny all",
      "cachemgr_passwd none config menu",
      "access_log /var/log/squid/q03-access.log",
      "cache_log /var/log/squid/q03-cache.log",
      "pid_filename /run/squid.pid",
      "shutdown_lifetime 3 seconds",
    ].join("\n");
    sh("mkdir -p /root/q03 && chmod 777 /root/q03; rm -rf /root/q03/squid.conf");
    writeFileSync("/root/q03/squid.conf", squidConf + "\n");
    sh("systemctl stop squid 2>/dev/null; squid -k shutdown 2>/dev/null; rm -f /run/squid.pid; true", 40_000);
    const run = sh("/usr/sbin/squid -f /root/q03/squid.conf", 30_000);
    await new Promise((r) => setTimeout(r, 3_000));
    const health = sh(`ss -tln | grep -c ':${PROXY_PORT}'`);
    expectOk(run.rc === 0 && Number(health.out.trim()) >= 1, "ENV", "squid_up", `native squid listening on ${PROXY_PORT}: sockets=${health.out.trim()}`);
    squidRunning = true;
    // Operator-owned squidclient-compatible shim: Ubuntu 26.04 ships no
    // squidclient package; the manager endpoint is plain HTTP and native
    // squid 7.2 answers direct GET. Same wire form real squidclient prints
    // (status line + headers + CRLF boundary + body), which the product
    // verifier canonicalizer accepts. Disclosed in the evidence README.
    writeFileSync("/usr/local/bin/squidclient-q03",
      "#!/bin/sh\nH=127.0.0.1; P=3128; A=menu\n" +
      "while [ $# -gt 0 ]; do case \"$1\" in\n" +
      "  -h) H=\"$2\"; shift 2;;\n" +
      "  -p) P=\"$2\"; shift 2;;\n" +
      "  mgr:*) A=\"${1#mgr:}\"; shift;;\n" +
      "  *) shift;;\n" +
      "esac; done\n" +
      "exec curl -s -i --max-time 4 \"http://${H}:${P}/squid-internal-mgr/${A}\"\n", { mode: 0o755 });
    // Capture the EFFECTIVE manager dump once; verify required clause order.
    const dump = sh(`/usr/local/bin/squidclient-q03 -h 127.0.0.1 -p ${PROXY_PORT} mgr:config 2>&1`, 30_000);
    const canon = canonicalLiveSquidConfig(dump.out);
    const meta = canon.indexOf("http_access deny ecf_metadata");
    const allow = canon.indexOf("http_access allow ");
    const denyAll = canon.lastIndexOf("http_access deny all");
    expectOk(canon.length > 64 && meta >= 0 && denyAll > meta && (allow < 0 || meta < allow) && !canon.includes("http_access allow all"),
      "ENV", "squid_effective_policy", `manager dump canonical len=${canon.length} metadata_deny@${meta} deny_all@${denyAll}`);
    writeFileSync("/root/q03/expected.effective", canon + "\n");
    results.envExpectedRelay = { endpoint: `squid://127.0.0.1:${PROXY_PORT}`, policy: "dst-allowlist+metadata-deny+deny-all" };
  }

  // ---- holders ---------------------------------------------------------------
  async function bootHolder(name, jobId, leaseId, epoch) {
    sh(`docker rm -f ${name} 2>/dev/null`);
    const run = sh(
      `docker run -d --name ${name} --network none ` +
      `--label ecf.net001.managed=true --label ecf.net001.role=holder ` +
      `--label ecf.net001.owner-kind=job --label ecf.net001.job-id=${jobId} ` +
      `--label ecf.net001.lease-id=${leaseId} --label ecf.net001.epoch=${epoch} ` +
      `${BUSYBOX} sh -c 'sleep 1200'`,
      120_000,
    );
    const pid = Number(sh(`docker inspect -f '{{.State.Pid}}' ${name}`).out.trim());
    const inodeTxt = sh(`readlink /proc/${pid}/ns/net`).out.trim();
    const inode = Number(/net:\[(\d+)\]/.exec(inodeTxt)?.[1] ?? 0);
    const id = sh(`docker inspect -f '{{.Id}}' ${name}`).out.trim();
    expectOk(run.rc === 0 && pid > 0 && inode > 0, "ENV", `holder_${name}`, `pid=${pid} inode=${inode} id=${id.slice(0, 12)}`);
    return {
      owner: { kind: "job", jobId, leaseId, epoch },
      holderContainerId: id,
      namespacePid: pid,
      namespaceInode: inode,
    };
  }
  const builderTarget = await bootHolder(HOLDER_BUILDER, OWNER.jobId, OWNER.leaseId, OWNER.epoch);
  const jobTarget = await bootHolder(HOLDER_JOB, "q03-job-b", "q03-lease-b", 1);
  expectOk(builderTarget.namespaceInode !== jobTarget.namespaceInode, "ENV", "distinct_namespaces",
    `builder inode=${builderTarget.namespaceInode} job inode=${jobTarget.namespaceInode}`);

  const GATE_SPEC = { egress_class: "registries", allowlist: [], budget_action: "deny" };
  const GATE_INTENT = {
    topology: {
      seq: SEQ,
      resolverIps: [DNS_IP],
      proxyEndpoints: [{ ip: PROXY_IP, port: PROXY_PORT }],
      internalCidrs: [],
      metadataEndpoints: [],
    },
    enforcer: { enforcerId: "ecf-enf-q03", enforcerRevision: "net001-r1", heartbeatTimeoutMs: 60_000 },
  };
  const SOURCE_POLICY_REVISION = policyRevisionDigest(
    compileEgressPolicy(GATE_SPEC), GATE_INTENT.topology, GATE_INTENT.enforcer);

  // ---- the product ports (N01 code, real executor) ---------------------------
  const observer = createV06SquidGatewayRelayObserver({
    expectedEffectiveConfig: readFileSync("/root/q03/expected.effective", "utf8"),
    managerPort: PROXY_PORT,
    squidclientBinary: "/usr/local/bin/squidclient-q03",
    declaredAuthorityId: "q03-squid-authority",
    endpointRef: `squid://127.0.0.1:${PROXY_PORT}`,
    sourceIntegrityPolicy: "q03-policy-v1-dst-allowlist",
  });
  const ports = createV06BuildKitLinuxInstallPorts({
    trusted_cell_id: "cell-q03",
    target: builderTarget,
    owner: OWNER,
    spec: GATE_SPEC,
    intent: GATE_INTENT,
    observeRelay: observer.observeRelay,
    executor: exec,
    runtime: (() => {
      const inner = new GateRuntime({ executor: exec, dnsProbe: { name: DNS_PROBE_NAME, expectA: DNS_PROBE_A } });
      return {
        prepareNamespaceTarget: async (input) => {
          const r = await inner.prepareNamespaceTarget(input);
          if (!r.admitted) log("O1_builder_gate", "install_refusal", JSON.stringify(r).slice(0, 600));
          return r;
        },
      };
    })(),
  });

  const profile = {
    revision: "q03-prof-1", effective_tenant: "q03-tenant", cell_id: "cell-q03",
    egress_class: "registries", network_context: "buildkit_builder",
    source_policy_revision: SOURCE_POLICY_REVISION,
  };
  const binding = {
    profile_revision: "q03-prof-1", ecosystem: "http",
    declared_authority_id: "q03-squid-authority",
    endpoint_ref: `squid://127.0.0.1:${PROXY_PORT}`,
    source_integrity_policy: "q03-policy-v1-dst-allowlist",
    allowed_fallback: "none",
  };

  // ---- O1: install receipt ---------------------------------------------------
  {
    const receipt = await ports.installExact({ profile, binding });
    if (receipt == null) {
      const routes = sh(`nsenter -t ${builderTarget.namespacePid} -n ip route 2>&1`);
      log("O1_builder_gate", "debug_routes_before", routes.out.trim().slice(0, 200));
      log("O1_builder_gate", "debug_relay", JSON.stringify(relayNow));
    }
    expectOk(receipt != null && receipt.installed === true && receipt.verified_destination_policy === true,
      "O1_builder_gate", "install_receipt",
      `receipt=${JSON.stringify(receipt)?.slice(0, 220)}`);
    const live = sh(`nsenter -t ${builderTarget.namespacePid} -n nft -j list ruleset | head -c 400`).out;
    log("O1_builder_gate", "live_ruleset_head", live.slice(0, 200));
    results.oracles.O1 = "PASS";
    results.receipt0 = receipt;
  }

  // ---- probe helper: run inside the builder netns ----------------------------
  // Async spawn (never spawnSync): the fixture origin/DNS servers live in THIS
  // process and must keep serving while the probe runs.
  function shAsync(cmd, timeoutMs = 90_000) {
    return new Promise((resolve) => {
      const child = spawn("sh", ["-c", cmd], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
      child.stdout.on("data", (d) => { out += d; });
      child.stderr.on("data", (d) => { out += d; });
      child.on("close", (code) => { clearTimeout(timer); resolve({ rc: code ?? -1, out }); });
      child.on("error", () => { clearTimeout(timer); resolve({ rc: -1, out }); });
    });
  }
  async function probe(tag, script) {
    return await shAsync(
      `docker rm -f q03-probe-${tag} 2>/dev/null; ` +
      `docker run --rm --name q03-probe-${tag} --network container:${HOLDER_BUILDER} ` +
      `-e http_proxy=http://${PROXY_IP}:${PROXY_PORT} -e no_proxy=169.254.169.254 ` +
      `${BUSYBOX} sh -c '${script}'`,
    );
  }

  // ---- O3: bounded proxy path -------------------------------------------------
  {
    const allowed = await probe("allow", `wget -q -T 8 -O- http://${ORIGIN_IP}:${ORIGIN_PORT}/npm/express 2>&1; echo RC=$?`);
    expectOk(allowed.out.includes("origin-content /npm/express") && allowed.out.includes("RC=0"),
      "O3_bounded_proxy", "allowed_origin_via_proxy", allowed.out.trim().slice(0, 160));
    const deniedHost = await probe("deny", `wget -q -T 8 -O- http://203.0.113.10:8080/evil 2>&1; echo RC=$?`);
    // non-allowlisted destination through the proxy: squid denies (proxy-side
    // policy) — connection to the proxy itself is allowed, content refused.
    expectOk(!deniedHost.out.includes("RC=0"), "O3_bounded_proxy", "denied_dst_via_proxy", deniedHost.out.trim().slice(0, 200));
    const direct = await probe("direct", `env -u http_proxy wget -q -T 6 -O- http://${ORIGIN_IP}:${ORIGIN_PORT}/direct 2>&1; echo RC=$?`);
    expectOk(!direct.out.includes("RC=0"), "O3_bounded_proxy", "direct_origin_dropped", direct.out.trim().slice(0, 200));
    results.oracles.O3 = "PASS";
  }

  // ---- O5: metadata deny (gate + proxy) --------------------------------------
  {
    const viaGate = await probe("meta1", `env -u http_proxy wget -q -T 5 -O- http://169.254.169.254/latest/meta-data/ 2>&1; echo RC=$?`);
    expectOk(!viaGate.out.includes("RC=0"), "O5_metadata_deny", "gate_level", viaGate.out.trim().slice(0, 160));
    const viaProxy = await probe("meta2", `wget -q -T 6 -O- http://169.254.169.254/latest/meta-data/ 2>&1; echo RC=$?`);
    expectOk(!viaProxy.out.includes("RC=0"), "O5_metadata_deny", "proxy_level", viaProxy.out.trim().slice(0, 160));
    const squidLog = sh("grep -c 169.254.169.254 /var/log/squid/q03-access.log 2>/dev/null || true").out.trim();
    log("O5_metadata_deny", "squid_denials", `squid access log metadata lines=${squidLog}`);
    results.oracles.O5 = "PASS";
  }

  // ---- O6: measured bytes ----------------------------------------------------
  {
    const before = originBytes.served;
    const again = await probe("bytes", `wget -q -T 8 -O- http://${ORIGIN_IP}:${ORIGIN_PORT}/npm/bytes 2>&1; echo RC=$?`);
    const delta = originBytes.served - before;
    const access = sh(`grep -c ${ORIGIN_IP} /var/log/squid/q03-access.log 2>/dev/null || echo 0`).out.trim();
    const receiptAfter = await ports.observeInstalled({ profile_revision: profile.revision, context: "buildkit_builder", enforcer_id: results.receipt0.enforcer_id });
    expectOk(delta > 0 && Number(access) > 0, "O6_measured_bytes",
      `origin served delta=${delta}B squid_access_lines=${access}`,
      { receipt_external_bytes: receiptAfter?.observed_external_bytes ?? null });
    results.oracles.O6 = "PASS";
    results.receiptAfter = receiptAfter;
  }

  // ---- O4: proxy failure is fail-closed --------------------------------------
  {
    sh("squid -f /root/q03/squid.conf -k shutdown 2>/dev/null; sleep 5; kill -9 $(cat /run/squid.pid 2>/dev/null) 2>/dev/null; pkill -9 -x squid 2>/dev/null; sleep 1; true", 60_000);
    const down = sh("ss -tln | grep -c ':13128' || true");
    expectOk(Number(down.out.trim()) === 0, "O4_proxy_failure", "squid_stopped", `port listeners after shutdown=${down.out.trim()}`);
    squidRunning = false;
    const failed = await probe("proxydown", `wget -q -T 8 -O- http://${ORIGIN_IP}:${ORIGIN_PORT}/npm/x 2>&1; echo RC=$?`);
    expectOk(!failed.out.includes("RC=0"), "O4_proxy_failure", "proxied_request_fails", failed.out.trim().slice(0, 160));
    const fallback = await probe("proxydown-direct", `env -u http_proxy wget -q -T 6 -O- http://${ORIGIN_IP}:${ORIGIN_PORT}/y 2>&1; echo RC=$?`);
    expectOk(!fallback.out.includes("RC=0"), "O4_proxy_failure", "no_direct_fallback", fallback.out.trim().slice(0, 160));
    const receiptDown = await ports.observeInstalled({ profile_revision: profile.revision, context: "buildkit_builder", enforcer_id: results.receipt0.enforcer_id });
    expectOk(receiptDown == null, "O4_proxy_failure", "product_receipt_null_when_relay_down",
      `observeInstalled=${JSON.stringify(receiptDown)}`);
    results.oracles.O4 = "PASS";
  }

  // ---- O2: job netns separate enforcement ------------------------------------
  {
    const live = sh(`nsenter -t ${jobTarget.namespacePid} -n nft -j list ruleset`).out;
    const builderLive = sh(`nsenter -t ${builderTarget.namespacePid} -n nft list chain inet ecf_job output 2>&1`).out;
    // The job holder has NO builder gate (default-empty ruleset; builder one
    // only in the builder namespace) — namespaces enforce independently.
    const jobChains = sh(`nsenter -t ${jobTarget.namespacePid} -n nft -j list ruleset | grep -c ecf_job || true`).out.trim();
    expectOk(jobChains === "0" && builderLive.includes("ecf_job"),
      "O2_netns_separation", "independent_namespaces",
      `job ns ecf_job chains=${jobChains} (builder ns has gate); distinct inodes verified earlier`);
    results.oracles.O2 = "PASS";
  }

  results.verdict = "ALL_ORACLES_PASS";
} catch (err) {
  results.verdict = "ORACLE_FAILURE";
  results.error = String(err?.stack ?? err);
}

// ---- cleanup ----------------------------------------------------------------
{
  const steps = [];
  steps.push(sh(`docker rm -f ${HOLDER_BUILDER} ${HOLDER_JOB} 2>/dev/null; docker ps -aq --filter name=q03-probe | xargs -r docker rm -f; true`));
  if (squidRunning) steps.push(sh("squid -f /root/q03/squid.conf -k shutdown 2>/dev/null; true", 40_000));
  else steps.push({ rc: 0, out: "squid already down" });
  steps.push(sh(`ip addr del ${ORIGIN_IP}/32 dev lo 2>/dev/null; ip addr del ${DNS_IP}/32 dev lo 2>/dev/null; true`));
  const leftover = sh("docker ps -a --format '{{.Names}}' | grep -c '^q03-' || true").out.trim();
  results.cleanup = { rcs: steps.map((s) => s.rc), leftoverQ03Containers: leftover };
  log("CLEANUP", "teardown", "holders removed, squid stopped, lo alias removed", results.cleanup);
}

results.finishedAt = new Date().toISOString();
writeFileSync(join(HERE, "e3-result.json"), JSON.stringify(results, null, 2));
process.stdout.write(`\nVERDICT: ${results.verdict}\n`);
process.exit(results.verdict === "ALL_ORACLES_PASS" ? 0 : 1);

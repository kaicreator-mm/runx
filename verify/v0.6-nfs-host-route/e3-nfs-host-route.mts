/**
 * Q03-E3-SUCCESSOR (#362 RELEASE-HOLD remediation #2) real-environment E3 —
 * dedicated Cell/NFS host-route egress, DISTINCT from the BuildKit builder and
 * ordinary Job netns evidence of #358.
 *
 * Runs INSIDE WSL Ubuntu as root (native dockerd + nftables + native squid), in
 * the repo clone at ~/runx-q03r checked out at the exact bound commit. All
 * host commands are real (HostCommandExecutor spawns argv on this Linux host).
 * Every resource is q03r_-prefixed and independently addressed (squid 13138,
 * origin/DNS lo aliases 10.220.79.x, cell storage net 172.31.79.0/24, gate
 * veth seq 249) so the run cannot collide with the #358 predecessor
 * (13128 / 10.220.53.x / seq 233) or sibling agents (q02f_/q06p_/q07r_).
 *
 * Real topology:
 *
 *   [q03r-host]  busybox holder, --network none, ecf.net001.* owner labels —
 *                the DEDICATED NFS/Cell host netns; product
 *                GateRuntime.prepareNamespaceTarget installs the real nft
 *                `inet ecf_job` gate into it via `nsenter -t <pid> -n`.
 *   [q03r-nfsclient] privileged container sharing q03r-host's netns
 *                (--network container:q03r-host) — real kernel nfs4 mount of
 *                the private export TRAVERSES the gate.
 *   [q03r-ganesha] 172.31.79.11 on q03r-nfsnet — NFSv4.1 ganesha, private
 *                export /ws (Access_Type NONE except the two cell subnets).
 *   squid 7.2    native, OWN instance on 0.0.0.0:13138 (/root/q03r/squid.conf):
 *                dst-allowlist + metadata-deny-before-allow + deny-all.
 *   origin       node http fixture on lo alias 10.220.79.1:8080.
 *   DNS fixture  udp responder on lo alias 10.220.79.53:53.
 *
 * Product face under test (read-only, unmodified):
 *   - contracts/v06-network: cell_host is a first-class network_context;
 *     V06NetworkProfile/Binding/EffectReceipt schemas + admitV06NetworkEffect
 *     (WRONG_CONTEXT guard).
 *   - control-plane/v06-network-effect: qualifyV06NetworkEffect qualifies the
 *     cell_host route with an ecosystem "http" binding (cell storage host is
 *     not a Job dependency relay).
 *   - control-plane/v06-network-gateway-config REFUSES the Job squid profile
 *     for cell_host ("requires separate trusted host route") — asserted below.
 *   - network/GateRuntime + job-gate (compileJobGate/verifyLiveRuleset/
 *     policyRevisionDigest/parseGateCounters) do the real install/readback.
 *   - control-plane/v06-squid-host-relay: real live-manager relay observation.
 *
 * Operator seam (disclosed): the product ships NO cell-host enforcer factory;
 * v06-buildkit-host-gate is documented as "X01 alone may compose/configure
 * this on the trusted deployment host". This driver therefore composes the
 * cell-host route installer from the SAME exported product mechanisms, bound
 * to network_context "cell_host" and http-only — the qualification, receipt
 * schema and admission decisions remain 100% product code.
 *
 * Oracles (RELEASE-HOLD remediation #2 / dispatch B / U-N1 / CJ3):
 *   O1 host-path enforcement + effective network revision + independence:
 *      install receipt, exact live readback, cell-host digest != recomputed
 *      #358 builder digest, WRONG_CONTEXT negative, unauthorized dst dropped.
 *   O2 source integrity: real NFSv4 export readback through the gated route
 *      (sha256 + byte count, client write verified server-side) + proxied
 *      origin content sha256.
 *   O3 metadata deny: 169.254.169.254 dropped at the gate (counted) and
 *      refused (403) at the proxy, logged by squid.
 *   O4 bounded origin/proxy: allowlisted origin via proxy 200; non-allowlisted
 *      dst via proxy rejected by squid policy.
 *   O5 proxy-down fail-closed: squid stopped -> proxied request fails, no
 *      direct fallback (gate still drops), product observeInstalled -> null.
 *   O6 measured bytes: gate nft counters (external + cell-internal) vs squid
 *      access log, receipt observed_external_bytes/observed_cell_bytes.
 * Execution order O1,O2,O4,O3,O6,O5 — O5 is destructive and runs last.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createSocket } from "node:dgram";
import { writeFileSync, mkdirSync, appendFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { HostCommandExecutor, GateRuntime } from "../../packages/network/src/gate-runtime.ts";
import { policyRevisionDigest, parseGateCounters } from "../../packages/network/src/job-gate.ts";
import { createV06SquidGatewayRelayObserver } from "../../packages/control-plane/src/v06-squid-host-relay.ts";
import { qualifyV06NetworkEffect } from "../../packages/control-plane/src/v06-network-effect.ts";
import { compileV06GatewayConfig } from "../../packages/control-plane/src/v06-network-gateway-config.ts";
import { compileEgressPolicy } from "../../packages/contracts/src/index.ts";
import {
  admitV06NetworkEffect,
} from "../../packages/contracts/src/v06-network.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const EVIDENCE = process.env.Q03R_EVIDENCE_DIR ?? HERE;
const REPO = join(process.env.HOME ?? "/root", "runx-q03r");
const BUSYBOX = "busybox@sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";
const GANESHA_IMAGE = "q05-ganesha:latest";

// ---- route identity (ALL independent from #358 and siblings) ----------------
const ORIGIN_IP = "10.220.79.1";
const DNS_IP = "10.220.79.53";
const DNS_PROBE_NAME = "probe.q03r.ecf.internal";
const DNS_PROBE_A = "198.51.100.77";
const ORIGIN_PORT = 8080;
const PROXY_PORT = 13138; // NOT 13128 (that is the #358 predecessor squid)
const SEQ = 249; // gate veth/addressing ordinal (busybox probe seq from #358 was 233)
const PROXY_IP = `10.221.${SEQ}.1`; // host-side veth end = host itself
const CELLHOST_SUBNET = `10.221.${SEQ}.0/30`;
const NFSNET = "q03r-nfsnet";
const NFSNET_SUBNET = "172.31.79.0/24";
const GANESHA_IP = "172.31.79.11";
const HOLDER = "q03r-host";
const NFSCLIENT = "q03r-nfsclient";
const OWNER = { kind: "job", jobId: "q03r-nfshost", leaseId: "q03r-lease-1", epoch: 1 } as const;
const SEED_NAME = "seed-cell.txt";
const MANIFEST_PATH = "/cell/manifest.json";
const SQUID_SHIM = "/usr/local/bin/squidclient-q03r";
const SQUID_CONF_DIR = "/root/q03r";

// #358 predecessor pinned intent (verify/v0.6-buildkit-egress/e3-buildkit-egress.mts)
const PRED_SPEC = { egress_class: "registries", allowlist: [], budget_action: "deny" };
const PRED_TOPOLOGY = {
  seq: 233,
  resolverIps: ["10.220.53.53"],
  proxyEndpoints: [{ ip: "10.221.233.1", port: 13128 }],
  internalCidrs: [],
  metadataEndpoints: [],
};
const PRED_ENFORCER = { enforcerId: "ecf-enf-q03", enforcerRevision: "net001-r1", heartbeatTimeoutMs: 60_000 };
const PRED_RECORDED_DIGEST = "2c12ab09afae9aec47f3541b81ab0e60a4c49ea2bc37b34509269828d3c4dda8";

// this run's cell-host route intent
const SPEC = { egress_class: "registries", allowlist: [], budget_action: "deny" };
const TOPOLOGY = {
  seq: SEQ,
  resolverIps: [DNS_IP],
  proxyEndpoints: [{ ip: PROXY_IP, port: PROXY_PORT }],
  internalCidrs: [`${GANESHA_IP}/32`], // the private cell storage path (NFS server)
  metadataEndpoints: [],
};
const ENFORCER = { enforcerId: "ecf-enf-q03r", enforcerRevision: "cellhost-r1", heartbeatTimeoutMs: 60_000 };

const events = [];
function log(oracle, step, note, detail) {
  const e = { t: new Date().toISOString(), oracle, step, note, detail };
  events.push(e);
  appendFileSync(join(EVIDENCE, "events.ndjson"), JSON.stringify(e) + "\n");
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
/** Async spawn (NEVER spawnSync for probes): the fixture origin/DNS servers
 * live in THIS process and must keep serving while probes run. */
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
/** Setup-time mirror of the product's private canonicalizer (the product's own
 * verifyV06SquidLiveReadback inside observeRelay stays authoritative). */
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
let squidConfPath = `${SQUID_CONF_DIR}/squid.conf`;

try {
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, "events.ndjson"), "");
  process.chdir(REPO);

  // ---- environment identity -------------------------------------------------
  {
    const facts = {
      uname: sh("uname -a").out.trim(),
      docker: sh("docker version --format '{{.Server.Version}}'").out.trim(),
      nft: sh("nft --version").out.trim(),
      squid: sh("/usr/sbin/squid -v 2>&1 | head -1").out.trim(),
      commit: sh("git rev-parse HEAD && git rev-parse HEAD^{tree}").out.trim(),
      uid: sh("id -u").out.trim(),
      sharedContainersBefore: sh("docker ps --format '{{.Names}}' | sort").out.trim(),
      ipForward: sh("sysctl -n net.ipv4.ip_forward").out.trim(),
    };
    log("ENV", "identity", "real Linux host facts (before-state recorded)", facts);
  }

  // ---- fixtures: cell storage network + ganesha private export ---------------
  let seedSha256 = "";
  let seedBytes = 0;
  {
    sh(`docker rm -f ${HOLDER} ${NFSCLIENT} q03r-ready 2>/dev/null; docker network rm ${NFSNET} 2>/dev/null; docker volume rm q03r-vol 2>/dev/null; true`);
    const net = sh(`docker network create ${NFSNET} --subnet ${NFSNET_SUBNET}`);
    expectOk(net.rc === 0, "ENV", "nfs_network", `${NFSNET} ${NFSNET_SUBNET} created`, net.out.trim().slice(0, 120));
    const vol = sh("docker volume create q03r-vol");
    expectOk(vol.rc === 0, "ENV", "nfs_volume", "q03r-vol created", vol.out.trim().slice(0, 80));
    const srv = sh(
      `docker run -d --name q03r-ganesha --network ${NFSNET} --ip ${GANESHA_IP} ` +
      `--cap-add DAC_READ_SEARCH --cap-add SYS_ADMIN -v q03r-vol:/exports ${GANESHA_IMAGE} sh -c 'sleep infinity'`,
      120_000,
    );
    expectOk(srv.rc === 0, "ENV", "ganesha_container", `q03r-ganesha at ${GANESHA_IP}`, srv.out.trim().slice(0, 80));
    sh("docker exec q03r-ganesha mkdir -p /ganesha");
    const cp = sh(`docker cp ${JSON.stringify(join(HERE, "ganesha-q03r.conf"))} q03r-ganesha:/ganesha/ganesha.conf`);
    expectOk(cp.rc === 0, "ENV", "ganesha_config", "q03r recipe copied into container", cp.out.trim().slice(0, 120));
    // init chain (recorded recipe): dirs, seed content, world-readable (Root squash),
    // rpcbind first, then ganesha in foreground-detached mode.
    const init = sh(
      `docker exec q03r-ganesha sh -c 'mkdir -p /exports/ws /var/run/ganesha && ` +
      `head -c 4096 /dev/urandom | base64 -w 76 > /exports/ws/${SEED_NAME} && ` +
      `printf "q03r-gated-write-probe\\n" > /exports/ws/write-canary-expected.txt && ` +
      `chmod 777 /exports/ws && chmod 644 /exports/ws/* && ` +
      `sha256sum /exports/ws/${SEED_NAME} | cut -d" " -f1 && wc -c < /exports/ws/${SEED_NAME} && ` +
      `rpcbind; echo INIT_RC=$?'`,
      60_000,
    );
    const lines = init.out.trim().split("\n").filter((x) => x.length > 0);
    seedSha256 = lines.find((l) => /^[0-9a-f]{64}$/.test(l.trim())) ?? "";
    seedBytes = Number(lines.find((l) => /^\d+$/.test(l.trim())) ?? 0);
    expectOk(init.out.includes("INIT_RC=0") && seedSha256.length === 64 && seedBytes > 0,
      "ENV", "ganesha_fs", `seed ${seedBytes}B sha256=${seedSha256.slice(0, 16)}…`, init.out.trim().slice(0, 200));
    const up = sh("docker exec -d q03r-ganesha /usr/bin/ganesha.nfsd -F -f /ganesha/ganesha.conf");
    expectOk(up.rc === 0, "ENV", "ganesha_start", "ganesha.nfsd detached", up.out.trim().slice(0, 80));
    // Kernel NFS client insurance: make sure the VM-wide nfs module is loaded
    // (WSL VM may have restarted since the last NFS E3). Not an assert — the
    // capability probe below is the real readiness gate.
    const mod = await shAsync(
      `docker run --rm --privileged --pid=host ${GANESHA_IMAGE} sh -c ` +
      `'nsenter -t 1 modprobe nfs 2>/dev/null; nsenter -t 1 modprobe nfs4 2>/dev/null; ` +
      `grep -c "^nfs" /proc/modules || true'`, 60_000);
    log("ENV", "kernel_nfs_module", "nfs module presence after modprobe insurance", mod.out.trim().slice(0, 80));
    await new Promise((r) => setTimeout(r, 22_000)); // init + 15s grace
    const readyLog = sh(`docker exec q03r-ganesha sh -c 'grep -c "NFS SERVER INITIALIZED" /tmp/ganesha.log; grep -c "EXPORT .*Initialization completed" /tmp/ganesha.log 2>/dev/null; true'`);
    log("ENV", "ganesha_log", "INITIALIZED/export counters", readyLog.out.trim().slice(0, 160));
    // CAPABILITY probe (not process-up): the export must REALLY mount from the
    // cell storage network and read back the exact seed bytes.
    const cap = await shAsync(
      `docker rm -f q03r-ready 2>/dev/null; ` +
      `docker run --rm --name q03r-ready --privileged --network ${NFSNET} ${GANESHA_IMAGE} sh -c ` +
      `'mkdir -p /mnt/ws && timeout 25 mount -t nfs4 -o vers=4.1,sec=sys ${GANESHA_IP}:/ws /mnt/ws && ` +
      `sha256sum /mnt/ws/${SEED_NAME} && wc -c < /mnt/ws/${SEED_NAME} && umount /mnt/ws; echo CAP_RC=$?'`,
      120_000,
    );
    const capSha = (cap.out.match(/^([0-9a-f]{64})\s/m) ?? [])[1] ?? "";
    expectOk(cap.rc === 0 && cap.out.includes("CAP_RC=0") && capSha === seedSha256,
      "ENV", "ganesha_capability", `export truly mountable, seed sha256 verified from cell net`,
      { rc: cap.rc, out: cap.out.trim().slice(0, 300) });
  }

  // ---- fixtures: origin + DNS on dedicated lo aliases ------------------------
  {
    const ip = sh(`ip addr add ${ORIGIN_IP}/32 dev lo 2>/dev/null; ip addr show lo | grep -c ${ORIGIN_IP}`);
    expectOk(ip.out.trim().endsWith("1"), "ENV", "origin_lo_alias", ip.out.trim());
    const dnsAlias = sh(`ip addr add ${DNS_IP}/32 dev lo 2>/dev/null; ip addr show lo | grep -c ${DNS_IP}`);
    expectOk(dnsAlias.out.trim().endsWith("1"), "ENV", "dns_lo_alias", dnsAlias.out.trim());

    const server = createServer((req, res) => {
      const body = Buffer.from(`q03r-origin-content path=${req.url} cell-host-route payload=0123456789abcdef\n`);
      originBytes.served += body.byteLength;
      originBytes.hits += 1;
      res.writeHead(200, { "content-type": "application/json", "content-length": String(body.byteLength) });
      res.end(body);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(ORIGIN_PORT, ORIGIN_IP, () => resolve(null));
    });
    log("ENV", "origin_server", `fixture origin listening on ${ORIGIN_IP}:${ORIGIN_PORT}`, { pid: process.pid });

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
  }

  // ---- squid: OWN native instance on 13138 (predecessor owns 13128) ----------
  {
    const squidConf = [
      `http_port ${PROXY_PORT}`,
      "acl localhs src 127.0.0.1",
      `acl ecf_cellhost src ${CELLHOST_SUBNET}`,
      "acl ecf_metadata dst 169.254.169.254",
      `acl ecf_allowed dst ${ORIGIN_IP}`,
      "http_access deny ecf_metadata",
      "http_access allow localhs manager",
      "http_access allow ecf_cellhost ecf_allowed",
      "http_access deny all",
      "cache deny all",
      "cachemgr_passwd none config menu",
      "access_log /var/log/squid/q03r-access.log",
      "cache_log /var/log/squid/q03r-cache.log",
      "pid_filename /run/q03r-squid.pid",
      "shutdown_lifetime 3 seconds",
    ].join("\n");
    sh(`mkdir -p ${SQUID_CONF_DIR} && chmod 777 ${SQUID_CONF_DIR}; rm -f ${SQUID_CONF_DIR}/squid.conf /var/log/squid/q03r-access.log`);
    writeFileSync(`${SQUID_CONF_DIR}/squid.conf`, squidConf + "\n");
    sh(`systemctl stop squid 2>/dev/null; squid -f ${SQUID_CONF_DIR}/squid.conf -k shutdown 2>/dev/null; rm -f /run/q03r-squid.pid; true`, 40_000);
    const run = sh(`/usr/sbin/squid -f ${SQUID_CONF_DIR}/squid.conf`, 30_000);
    await new Promise((r) => setTimeout(r, 3_000));
    const health = sh(`ss -tln | grep -c ':${PROXY_PORT}'`);
    expectOk(run.rc === 0 && Number(health.out.trim()) >= 1, "ENV", "squid_up",
      `native squid (own instance) listening on ${PROXY_PORT}: sockets=${health.out.trim()}`);
    squidRunning = true;
    // Operator-owned squidclient-compatible shim (independent name q03r):
    // Ubuntu 26.04 ships no squidclient package; the manager endpoint is plain
    // HTTP and native squid 7.2 answers a direct GET with the same wire form
    // real squidclient prints (status+headers+CRLF+body) — accepted by the
    // product canonicalizer. Disclosed in the evidence README.
    writeFileSync(SQUID_SHIM,
      "#!/bin/sh\nH=127.0.0.1; P=3128; A=menu\n" +
      "while [ $# -gt 0 ]; do case \"$1\" in\n" +
      "  -h) H=\"$2\"; shift 2;;\n" +
      "  -p) P=\"$2\"; shift 2;;\n" +
      "  mgr:*) A=\"${1#mgr:}\"; shift;;\n" +
      "  *) shift;;\n" +
      "esac; done\n" +
      "exec curl -s -i --max-time 4 \"http://${H}:${P}/squid-internal-mgr/${A}\"\n", { mode: 0o755 });
    const dump = sh(`${SQUID_SHIM} -h 127.0.0.1 -p ${PROXY_PORT} mgr:config 2>&1`, 30_000);
    const canon = canonicalLiveSquidConfig(dump.out);
    const meta = canon.indexOf("http_access deny ecf_metadata");
    const allow = canon.indexOf("http_access allow ");
    const denyAll = canon.lastIndexOf("http_access deny all");
    expectOk(canon.length > 64 && meta >= 0 && denyAll > meta && (allow < 0 || meta < allow) && !canon.includes("http_access allow all"),
      "ENV", "squid_effective_policy",
      `LIVE manager dump canonical len=${canon.length} metadata_deny@${meta} deny_all@${denyAll} (product observer re-verifies)`);
    writeFileSync(`${SQUID_CONF_DIR}/expected.effective`, canon + "\n");

    // The product's own gateway-config compiler must REFUSE the Job squid
    // profile for cell_host — the separate trusted host route is mandatory.
    let cellHostRefusal = "";
    try {
      compileV06GatewayConfig({
        profile: { revision: "q03r-prof-1", effective_tenant: "q03r-tenant", cell_id: "cell-q03r",
          egress_class: "registries", network_context: "cell_host", source_policy_revision: "x".repeat(16) },
        network_spec: SPEC,
        platform: {},
      });
      cellHostRefusal = "NO_THROW (unexpected)";
    } catch (err) {
      cellHostRefusal = String(err instanceof Error ? err.message : err);
    }
    expectOk(cellHostRefusal.includes("separate trusted host route"),
      "ENV", "product_cellhost_route_refusal", "compileV06GatewayConfig refuses the Job squid profile for cell_host",
      { error: cellHostRefusal.slice(0, 200) });
  }

  // ---- dedicated NFS/Cell host holder ----------------------------------------
  async function bootHolder(name, jobId, leaseId, epoch) {
    sh(`docker rm -f ${name} 2>/dev/null`);
    const run = sh(
      `docker run -d --name ${name} --network none ` +
      `--label ecf.net001.managed=true --label ecf.net001.role=holder ` +
      `--label ecf.net001.owner-kind=job --label ecf.net001.job-id=${jobId} ` +
      `--label ecf.net001.lease-id=${leaseId} --label ecf.net001.epoch=${epoch} ` +
      `${BUSYBOX} sh -c 'sleep 3600'`,
      120_000,
    );
    const pid = Number(sh(`docker inspect -f '{{.State.Pid}}' ${name}`).out.trim());
    const inodeTxt = sh(`readlink /proc/${pid}/ns/net`).out.trim();
    const inode = Number(/net:\[(\d+)\]/.exec(inodeTxt)?.[1] ?? 0);
    const id = sh(`docker inspect -f '{{.Id}}' ${name}`).out.trim();
    expectOk(run.rc === 0 && pid > 0 && inode > 0, "ENV", `holder_${name}`, `pid=${pid} netns inode=${inode} id=${id.slice(0, 12)}`);
    return {
      owner: { kind: "job", jobId, leaseId, epoch },
      holderContainerId: id,
      namespacePid: pid,
      namespaceInode: inode,
    };
  }
  const hostTarget = await bootHolder(HOLDER, OWNER.jobId, OWNER.leaseId, OWNER.epoch);

  // Host-routing provision (operator infrastructure, NOT policy): docker 29
  // installs raw-PREROUTING anti-spoof DROPs for every container IP
  // (`-d <ip>/32 ! -i <its bridge> -j DROP`), which would blackhole the
  // NFS-host route's traffic to the storage server (it arrives on the gate
  // veth, not on the storage bridge). Two scoped operator ACCEPT rules open
  // exactly this path — the GATE still meters and bounds it (internalCidrs).
  // (a) raw PREROUTING, before docker's DROP: gated-route -> ganesha IP only.
  // (b) DOCKER-USER (FORWARD): gated-route subnet -> storage subnet.
  {
    const beforeRaw = sh(`iptables -t raw -S PREROUTING | grep -c "${GANESHA_IP}" || true`).out.trim();
    sh(`iptables -t raw -C PREROUTING -s ${CELLHOST_SUBNET} -d ${GANESHA_IP}/32 -j ACCEPT 2>/dev/null || ` +
       `iptables -t raw -I PREROUTING 1 -s ${CELLHOST_SUBNET} -d ${GANESHA_IP}/32 -j ACCEPT`);
    const afterRaw = sh("iptables -t raw -S PREROUTING").out.trim();
    const beforeFwd = sh("iptables -S DOCKER-USER").out.trim();
    sh(`iptables -C DOCKER-USER -s ${CELLHOST_SUBNET} -d ${NFSNET_SUBNET} -j ACCEPT 2>/dev/null || ` +
       `iptables -I DOCKER-USER 1 -s ${CELLHOST_SUBNET} -d ${NFSNET_SUBNET} -j ACCEPT`);
    const afterFwd = sh("iptables -S DOCKER-USER").out.trim();
    const rawOk = afterRaw.includes(`-s ${CELLHOST_SUBNET} -d ${GANESHA_IP}/32 -j ACCEPT`);
    const fwdOk = afterFwd.includes(`-s ${CELLHOST_SUBNET}`) && afterFwd.includes(`-d ${NFSNET_SUBNET}`);
    expectOk(rawOk && fwdOk,
      "ENV", "host_route_provision", "scoped raw-PREROUTING + DOCKER-USER accepts gated-route -> cell-storage net (disclosed)",
      { dockerRawDropsForGaneshaBefore: beforeRaw,
        rawRule: afterRaw.split("\n").find((l) => l.includes(CELLHOST_SUBNET)) ?? "MISSING",
        dockerUserRule: afterFwd.split("\n").find((l) => l.includes(CELLHOST_SUBNET)) ?? "MISSING" });
  }

  // ---- policy digests: independence from the #358 builder/Job route ----------
  const DIGEST = policyRevisionDigest(compileEgressPolicy(SPEC), TOPOLOGY, ENFORCER);
  const PRED_DIGEST = policyRevisionDigest(compileEgressPolicy(PRED_SPEC), PRED_TOPOLOGY, PRED_ENFORCER);
  expectOk(PRED_DIGEST === PRED_RECORDED_DIGEST, "ENV", "predecessor_digest_recomputed",
    `product policyRevisionDigest over #358's pinned intent reproduces the recorded receipt digest`,
    { recomputed: PRED_DIGEST, recorded: PRED_RECORDED_DIGEST });
  expectOk(DIGEST !== PRED_DIGEST, "ENV", "digest_independence",
    "cell-host route digest differs from the #358 builder/Job route digest",
    { cellHostRoute: DIGEST, predecessorQ358: PRED_DIGEST });

  // ---- the product relay observer (real live manager readback) ---------------
  const observer = createV06SquidGatewayRelayObserver({
    expectedEffectiveConfig: readFileSync(`${SQUID_CONF_DIR}/expected.effective`, "utf8"),
    managerPort: PROXY_PORT,
    squidclientBinary: SQUID_SHIM,
    declaredAuthorityId: "q03r-squid-authority",
    endpointRef: `squid://127.0.0.1:${PROXY_PORT}`,
    sourceIntegrityPolicy: "q03r-policy-v1-cellhost-dst-allowlist",
  });

  const exec = new HostCommandExecutor({ defaultTimeoutMs: 20_000 });

  /**
   * Operator-composed Cell/NFS host-route installer (the documented trusted
   * deployment-host seam — the product ships the buildkit variant only).
   * Same skeleton as createV06BuildKitLinuxInstallPorts, bound to
   * network_context "cell_host" + http binding + owner labels of the
   * dedicated NFS host holder; receipts come from product schemas only.
   */
  function createCellHostRouteInstallPorts(config) {
    const rt = config.runtime ?? new GateRuntime({ executor: config.executor, dnsProbe: config.dnsProbe });
    let gate = null;
    let qualifiedProfile = null;
    let qualifiedBinding = null;
    async function holderCurrent() {
      const holder = config.target;
      if (holder.owner.kind !== "job") return false;
      const inspect = await config.executor.exec(
        ["docker", "inspect", "--format", "{{json .Config.Labels}}", holder.holderContainerId],
        { timeoutMs: 10_000 });
      if (inspect.code !== 0) return false;
      let labels;
      try { labels = JSON.parse(inspect.stdout); } catch { return false; }
      if (labels == null || typeof labels !== "object" || Array.isArray(labels)) return false;
      const known = labels;
      return known["ecf.net001.managed"] === "true" &&
        known["ecf.net001.role"] === "holder" &&
        known["ecf.net001.owner-kind"] === "job" &&
        known["ecf.net001.job-id"] === config.owner.jobId &&
        known["ecf.net001.lease-id"] === config.owner.leaseId &&
        known["ecf.net001.epoch"] === String(config.owner.epoch);
    }
    async function liveCounters() {
      const read = await config.executor.exec(
        ["nsenter", "-t", String(config.target.namespacePid), "-n", "nft", "-j", "list", "ruleset"],
        { timeoutMs: 10_000 });
      if (read.code !== 0) return null;
      try { return parseGateCounters(JSON.parse(read.stdout)); } catch { return null; }
    }
    async function observe() {
      const current = gate;
      const p = qualifiedProfile;
      const b = qualifiedBinding;
      if (current == null || p == null || b == null || current.binding.status !== "ready" ||
          p.network_context !== "cell_host") return null;
      const { verifyNamespaceTargetCurrent } = await import("../../packages/network/src/namespace-target.ts");
      const { compileJobGate, verifyLiveRuleset } = await import("../../packages/network/src/job-gate.ts");
      const holder = await verifyNamespaceTargetCurrent(config.executor, config.target);
      if (!holder.ok || !await holderCurrent()) return null;
      const expected = compileJobGate({
        identity: config.owner,
        spec: config.spec,
        policy: compileEgressPolicy(config.spec),
        topology: config.intent.topology,
        enforcer: config.intent.enforcer,
      }, new Date().toISOString());
      if (expected.policyRevision !== current.policyRevision ||
          expected.policyRevision !== p.source_policy_revision) return null;
      const read = await config.executor.exec(
        ["nsenter", "-t", String(config.target.namespacePid), "-n", "nft", "-j", "list", "ruleset"],
        { timeoutMs: 10_000 });
      if (read.code !== 0) return null;
      let parsed;
      try { parsed = JSON.parse(read.stdout); } catch { return null; }
      if (!verifyLiveRuleset({ policyRevision: expected.policyRevision, readbackRules: expected.readbackRules }, parsed).ok) return null;
      const monitored = await current.monitorTick();
      if (monitored.kind !== "ok" || !await current.heartbeat()) return null;
      const counters = await liveCounters();
      const relay = await config.observeRelay();
      if (relay == null || !relay.installed_destination_policy ||
          relay.fallback !== "none" ||
          relay.observed_authority_id !== b.declared_authority_id ||
          relay.endpoint_ref !== b.endpoint_ref ||
          relay.source_integrity_policy !== b.source_integrity_policy) return null;
      const { V06NetworkEffectReceiptSchema } = await import("../../packages/contracts/src/v06-network.ts");
      return V06NetworkEffectReceiptSchema.parse({
        profile_revision: p.revision, source_policy_revision: p.source_policy_revision,
        effective_tenant: p.effective_tenant, cell_id: p.cell_id,
        endpoint_ref: b.endpoint_ref, source_integrity_policy: b.source_integrity_policy,
        allowed_fallback: "none",
        declared_authority_id: b.declared_authority_id,
        observed_authority_id: relay.observed_authority_id,
        network_context: "cell_host",
        enforcer_id: current.binding.enforcerId, installed: true,
        verified_destination_policy: true, observed_external_bytes: monitored.externalBytes,
        // cell storage bytes = the gate's internal-allow counter (NFS leg)
        observed_cell_bytes: counters?.byComment["ecf:allow:internal"]?.bytes ?? 0,
      });
    }
    return {
      async installExact({ profile, binding }) {
        const { V06NetworkProfileSchema, V06DependencyAdapterBindingSchema } =
          await import("../../packages/contracts/src/v06-network.ts");
        const p = V06NetworkProfileSchema.parse(profile);
        const b = V06DependencyAdapterBindingSchema.parse(binding);
        if (p.network_context !== "cell_host" ||
            p.cell_id !== config.trusted_cell_id ||
            !["registries", "allowlist"].includes(p.egress_class) ||
            b.profile_revision !== p.revision || b.allowed_fallback !== "none" ||
            b.ecosystem !== "http" ||
            p.source_policy_revision.length === 0 ||
            config.target.owner.kind !== "job" ||
            config.target.owner.jobId !== config.owner.jobId ||
            config.target.owner.leaseId !== config.owner.leaseId ||
            config.target.owner.epoch !== config.owner.epoch) return null;
        if (!await holderCurrent()) return null;
        if (qualifiedProfile != null || gate != null) return null;
        const result = await rt.prepareNamespaceTarget({
          identity: config.owner, spec: config.spec, intent: config.intent,
          target: config.target,
        });
        if (!result.admitted) return null;
        gate = result;
        qualifiedProfile = p;
        qualifiedBinding = b;
        return await observe();
      },
      async observeInstalled({ profile_revision, context, enforcer_id }) {
        if (context !== "cell_host" || qualifiedProfile?.revision !== profile_revision ||
            gate?.binding.enforcerId !== enforcer_id) return null;
        return await observe();
      },
    };
  }

  const ports = createCellHostRouteInstallPorts({
    trusted_cell_id: "cell-q03r",
    target: hostTarget,
    owner: OWNER,
    spec: SPEC,
    intent: { topology: TOPOLOGY, enforcer: ENFORCER },
    observeRelay: observer.observeRelay,
    executor: exec,
    dnsProbe: { name: DNS_PROBE_NAME, expectA: DNS_PROBE_A },
    runtime: (() => {
      const inner = new GateRuntime({ executor: exec, dnsProbe: { name: DNS_PROBE_NAME, expectA: DNS_PROBE_A } });
      return {
        prepareNamespaceTarget: async (input) => {
          const r = await inner.prepareNamespaceTarget(input);
          if (!r.admitted) log("O1_host_path_enforcement", "install_refusal", JSON.stringify(r).slice(0, 600));
          return r;
        },
      };
    })(),
  });

  const profile = {
    revision: "q03r-prof-1", effective_tenant: "q03r-tenant", cell_id: "cell-q03r",
    egress_class: "registries", network_context: "cell_host",
    source_policy_revision: DIGEST,
  };
  const binding = {
    profile_revision: "q03r-prof-1", ecosystem: "http",
    declared_authority_id: "q03r-squid-authority",
    endpoint_ref: `squid://127.0.0.1:${PROXY_PORT}`,
    source_integrity_policy: "q03r-policy-v1-cellhost-dst-allowlist",
    allowed_fallback: "none",
  };

  // probe helper: run inside the DEDICATED NFS-host netns. opts.noProxy === ""
  // removes the no_proxy exemption (used by the proxy-level metadata probe so
  // the request REALLY traverses squid instead of bypassing it).
  async function probe(tag, script, opts = {}) {
    const noProxy = opts.noProxy === undefined ? " -e no_proxy=169.254.169.254" : "";
    return await shAsync(
      `docker rm -f q03r-probe-${tag} 2>/dev/null; ` +
      `docker run --rm --name q03r-probe-${tag} --network container:${HOLDER} ` +
      `-e http_proxy=http://${PROXY_IP}:${PROXY_PORT}${noProxy} ` +
      `${BUSYBOX} sh -c '${script}'`,
    );
  }

  // ---- O1: host-path enforcement + effective revision + independence ---------
  let receipt0 = null;
  {
    // negative first: the route installer refuses a foreign context (builder
    // profile can never ride the cell-host route).
    const wrongCtx = await ports.installExact({
      profile: { ...profile, revision: "q03r-prof-bk", network_context: "buildkit_builder", source_policy_revision: PRED_DIGEST },
      binding: { ...binding, profile_revision: "q03r-prof-bk", ecosystem: "http" },
    });
    expectOk(wrongCtx === null, "O1_host_path_enforcement", "foreign_context_refused",
      "installExact rejects a buildkit_builder profile on the cell-host route", { result: String(wrongCtx) });
    // cross-context admission guard (product code): a builder receipt never
    // qualifies a cell_host profile.
    const crossAdmission = admitV06NetworkEffect({
      profile, binding,
      receipt: {
        profile_revision: profile.revision, source_policy_revision: DIGEST,
        effective_tenant: "q03r-tenant", cell_id: "cell-q03r",
        endpoint_ref: binding.endpoint_ref, source_integrity_policy: binding.source_integrity_policy,
        allowed_fallback: "none", declared_authority_id: binding.declared_authority_id,
        observed_authority_id: binding.declared_authority_id,
        network_context: "buildkit_builder", enforcer_id: "ecf-enf-foreign",
        installed: true, verified_destination_policy: true,
        observed_external_bytes: 1, observed_cell_bytes: 0,
      },
    });
    expectOk(crossAdmission.admitted === false && crossAdmission.reason === "WRONG_CONTEXT",
      "O1_host_path_enforcement", "wrong_context_negative", "admitV06NetworkEffect -> WRONG_CONTEXT",
      crossAdmission);

    // product qualification of the cell_host route
    const disposition = await qualifyV06NetworkEffect(profile, binding, ports);
    expectOk(disposition.state === "QUALIFIED", "O1_host_path_enforcement", "qualify_cell_host_route",
      `qualifyV06NetworkEffect(cell_host/http) -> ${disposition.state}`,
      { reason: disposition.state !== "QUALIFIED" ? disposition.reason : null });
    receipt0 = disposition.state === "QUALIFIED" ? disposition.receipt : null;
    expectOk(receipt0 != null && receipt0.installed === true && receipt0.verified_destination_policy === true &&
        receipt0.network_context === "cell_host" && receipt0.enforcer_id === ENFORCER.enforcerId,
      "O1_host_path_enforcement", "install_receipt",
      `receipt=${JSON.stringify(receipt0)?.slice(0, 260)}`);
    results.receipt0 = receipt0;
    results.qualifyDisposition = { state: disposition.state, profile_revision: disposition.profile_revision, enforcer_id: disposition.enforcer_id };

    // real ruleset readback in the NFS-host netns (raw)
    const live = sh(`nsenter -t ${hostTarget.namespacePid} -n nft -j list ruleset | head -c 400`).out;
    const liveTag = sh(`nsenter -t ${hostTarget.namespacePid} -n nft -j list ruleset | grep -o "ecf:policy-rev=[0-9a-f]*" | head -1`).out.trim();
    expectOk(live.includes("ecf_job") && liveTag === `ecf:policy-rev=${DIGEST.slice(0, 16)}`,
      "O1_host_path_enforcement", "live_ruleset_revision",
      `NFS-host netns live nft carries revision tag ${liveTag}`, { head: live.slice(0, 200) });

    // unauthorized destination DROPPED in this path (direct, no proxy)
    const direct = await probe("o1direct", `env -u http_proxy wget -q -T 6 -O- http://${ORIGIN_IP}:${ORIGIN_PORT}/direct 2>&1; echo RC=$?`);
    expectOk(!direct.out.includes("RC=0"), "O1_host_path_enforcement", "unauthorized_dst_dropped",
      "direct (non-proxied) origin dropped by the NFS-host gate", direct.out.trim().slice(0, 200));
    const direct2 = await probe("o1direct2", `env -u http_proxy wget -q -T 6 -O- http://203.0.113.10:8080/evil 2>&1; echo RC=$?`);
    expectOk(!direct2.out.includes("RC=0"), "O1_host_path_enforcement", "foreign_dst_dropped",
      "direct foreign dst dropped", direct2.out.trim().slice(0, 200));
    results.oracles.O1 = "PASS";
  }

  // ---- O2: source integrity (real NFS through the gate + proxied origin) -----
  {
    // Real kernel nfs4 mount FROM INSIDE the gated netns (privileged client
    // sharing the holder's netns) — the storage leg traverses the gate's
    // internal allow; readback must be byte-identical to the server-side seed.
    const clientBoot = sh(
      `docker rm -f ${NFSCLIENT} 2>/dev/null; ` +
      `docker run -d --name ${NFSCLIENT} --privileged --network container:${HOLDER} ${GANESHA_IMAGE} sh -c 'sleep infinity'`,
      120_000);
    expectOk(clientBoot.rc === 0, "O2_source_integrity", "nfsclient_boot", "privileged client in gated netns");
    // Readiness warm-up: the routed path (netns -> host FORWARD -> bridge) can
    // drop the very first exchanges (ARP warm-up); retry a bare TCP connect to
    // the NFS port until the storage leg is REALLY passing packets.
    let warm = { rc: -1, out: "not-run" };
    for (let i = 1; i <= 6; i++) {
      warm = await shAsync(
        `docker rm -f q03r-warm 2>/dev/null; ` +
        `docker run --rm --name q03r-warm --network container:${HOLDER} ${BUSYBOX} sh -c ` +
        `'nc -z -w 3 ${GANESHA_IP} 2049 >/dev/null 2>&1; echo NC_RC=$?'`,
        30_000);
      log("O2_source_integrity", "storage_warmup", `attempt ${i}: ${warm.out.trim()}`);
      if (warm.out.includes("NC_RC=0")) break;
      await new Promise((r) => setTimeout(r, 2_000));
    }
    expectOk(warm.out.includes("NC_RC=0"), "O2_source_integrity", "storage_reachable_through_gate",
      `TCP ${GANESHA_IP}:2049 reachable from the gated netns`, warm.out.trim().slice(0, 120));
    const mount = await shAsync(
      `docker exec ${NFSCLIENT} sh -c 'mkdir -p /mnt/ws && timeout 45 mount -t nfs4 -o vers=4.1,sec=sys ${GANESHA_IP}:/ws /mnt/ws && echo MOUNT_OK'`,
      120_000);
    expectOk(mount.out.includes("MOUNT_OK"), "O2_source_integrity", "nfs4_mount_through_gate",
      `mount -t nfs4 ${GANESHA_IP}:/ws from the gated NFS-host netns`, mount.out.trim().slice(0, 200));
    const readback = await shAsync(
      `docker exec ${NFSCLIENT} sh -c 'sha256sum /mnt/ws/${SEED_NAME} | cut -d" " -f1; wc -c < /mnt/ws/${SEED_NAME}'`,
      60_000);
    const rlines = readback.out.split("\n").map((x) => x.trim()).filter((x) => x.length > 0);
    const gotSha = rlines.find((l) => /^[0-9a-f]{64}$/.test(l)) ?? "";
    const gotBytes = Number(rlines.find((l) => /^\d+$/.test(l)) ?? 0);
    expectOk(gotSha === seedSha256 && gotBytes === seedBytes, "O2_source_integrity", "nfs_readback_sha256",
      `gated NFS readback sha256+size == server-side seed (sha256=${gotSha.slice(0, 16)}… bytes=${gotBytes})`,
      { expected: seedSha256, got: readback.out.trim().slice(0, 120) });
    const writeBack = await shAsync(
      `docker exec ${NFSCLIENT} sh -c 'printf "q03r-gated-write-probe\\n" > /mnt/ws/write-canary-gated.txt && sync && echo WROTE'`,
      60_000);
    const srvVerify = sh(`docker exec q03r-ganesha sh -c 'sha256sum /exports/ws/write-canary-gated.txt 2>/dev/null; printf "q03r-gated-write-probe\\n" | sha256sum | cut -d" " -f1'`);
    const srvHashes = srvVerify.out.split("\n").map((l) => l.trim()).filter((l) => /^[0-9a-f]{64}\b/.test(l)).map((l) => l.slice(0, 64));
    expectOk(writeBack.out.includes("WROTE") && srvHashes.length === 2 && srvHashes[0] === srvHashes[1],
      "O2_source_integrity", "nfs_write_verified_server_side",
      "gated-route write verified by server-side sha256", { serverOut: srvVerify.out.trim().slice(0, 200) });
    sh(`docker exec ${NFSCLIENT} sh -c 'umount /mnt/ws' 2>/dev/null; true`);

    // dependency HTTP source integrity: proxied origin content sha256
    const manifestBody = Buffer.from(`q03r-origin-content path=${MANIFEST_PATH} cell-host-route payload=0123456789abcdef\n`);
    const manifestSha = createHash("sha256").update(manifestBody).digest("hex");
    const httpProbe = await probe("o2sha",
      `wget -q -T 8 -O /tmp/m http://${ORIGIN_IP}:${ORIGIN_PORT}${MANIFEST_PATH} && sha256sum /tmp/m | cut -d" " -f1; echo RC=$?`);
    const gotHttpSha = (httpProbe.out.match(/^[0-9a-f]{64}/m) ?? [""])[0];
    expectOk(httpProbe.out.includes("RC=0") && gotHttpSha === manifestSha,
      "O2_source_integrity", "proxied_origin_sha256",
      `proxied origin content sha256 verified (${gotHttpSha.slice(0, 16)}…, ${manifestBody.byteLength}B)`,
      { expected: manifestSha, out: httpProbe.out.trim().slice(0, 120) });
    results.oracles.O2 = "PASS";
  }

  // ---- O4: bounded origin/proxy ----------------------------------------------
  {
    const allowed = await probe("o4allow", `wget -q -T 8 -O- http://${ORIGIN_IP}:${ORIGIN_PORT}/npm/express 2>&1; echo RC=$?`);
    expectOk(allowed.out.includes("q03r-origin-content path=/npm/express") && allowed.out.includes("RC=0"),
      "O4_bounded_proxy", "allowed_origin_via_proxy", allowed.out.trim().slice(0, 160));
    const deniedHost = await probe("o4deny", `wget -q -T 8 -O- http://203.0.113.10:8080/evil 2>&1; echo RC=$?`);
    expectOk(!deniedHost.out.includes("RC=0"), "O4_bounded_proxy", "denied_dst_via_proxy",
      "non-allowlisted dst via the proxy refused by squid policy", deniedHost.out.trim().slice(0, 200));
    const squidDeny = sh(`grep -c "TCP_DENIED" /var/log/squid/q03r-access.log 2>/dev/null || echo 0`).out.trim();
    log("O4_bounded_proxy", "squid_denials_logged", `TCP_DENIED lines=${squidDeny}`);
    expectOk(Number(squidDeny) > 0, "O4_bounded_proxy", "squid_deny_evidence", "proxy-side denial logged");
    results.oracles.O4 = "PASS";
  }

  // ---- O3: metadata deny (gate + proxy) ---------------------------------------
  {
    const viaGate = await probe("o3gate", `env -u http_proxy wget -q -T 5 -O- http://169.254.169.254/latest/meta-data/ 2>&1; echo RC=$?`);
    expectOk(!viaGate.out.includes("RC=0"), "O3_metadata_deny", "gate_level", viaGate.out.trim().slice(0, 160));
    const viaProxy = await probe("o3proxy", `wget -q -T 6 -O- http://169.254.169.254/latest/meta-data/ 2>&1; echo RC=$?`, { noProxy: "" });
    expectOk(!viaProxy.out.includes("RC=0"), "O3_metadata_deny", "proxy_level", viaProxy.out.trim().slice(0, 200));
    const squidLog = sh(`grep -c 169.254.169.254 /var/log/squid/q03r-access.log 2>/dev/null || echo 0`).out.trim();
    const counters = parseGateCounters(JSON.parse(sh(`nsenter -t ${hostTarget.namespacePid} -n nft -j list ruleset`).out));
    expectOk(Number(squidLog) > 0 && counters.metadataDropBytes > 0, "O3_metadata_deny", "dual_layer_evidence",
      `squid metadata denials=${squidLog}; gate metadataDropBytes=${counters.metadataDropBytes}`,
      { metadataDropPackets: counters.metadataDropPackets });
    results.oracles.O3 = "PASS";
  }

  // ---- O6: measured bytes (gate counters vs squid access log) -----------------
  let receiptAfter = null;
  {
    const before = originBytes.served;
    const again = await probe("o6bytes", `wget -q -T 8 -O- http://${ORIGIN_IP}:${ORIGIN_PORT}/npm/bytes 2>&1; echo RC=$?`);
    const delta = originBytes.served - before;
    const access = sh(`grep -c ${ORIGIN_IP} /var/log/squid/q03r-access.log 2>/dev/null || echo 0`).out.trim();
    const counters = parseGateCounters(JSON.parse(sh(`nsenter -t ${hostTarget.namespacePid} -n nft -j list ruleset`).out));
    receiptAfter = await ports.observeInstalled({ profile_revision: profile.revision, context: "cell_host", enforcer_id: receipt0.enforcer_id });
    expectOk(delta > 0 && Number(access) > 0 && counters.externalBytes > 0 &&
        receiptAfter != null && receiptAfter.observed_external_bytes > 0,
      "O6_measured_bytes", "dual_source",
      `origin delta=${delta}B squid_lines=${access} gate_external_bytes=${counters.externalBytes} receipt=${receiptAfter?.observed_external_bytes}`,
      { gate_cell_internal_bytes: counters.byComment["ecf:allow:internal"]?.bytes ?? 0,
        receipt_cell_bytes: receiptAfter?.observed_cell_bytes ?? null });
    expectOk((counters.byComment["ecf:allow:internal"]?.bytes ?? 0) > 0 &&
        (receiptAfter?.observed_cell_bytes ?? 0) > 0,
      "O6_measured_bytes", "nfs_leg_counted",
      "cell storage (NFS) leg bytes counted by the gate internal-allow counter and carried in the receipt",
      { internal: counters.byComment["ecf:allow:internal"], receipt: receiptAfter?.observed_cell_bytes });
    results.receiptAfter = receiptAfter;
    results.oracles.O6 = "PASS";
  }

  // ---- O5: proxy failure is fail-closed (destructive — runs last) -------------
  {
    // Targeted shutdown ONLY of this run's squid instance (pid file + port
    // 13138 listeners); never a host-global pkill — sibling agents share WSL.
    sh(
      `squid -f ${SQUID_CONF_DIR}/squid.conf -k shutdown 2>/dev/null; sleep 5; ` +
      `kill -9 $(cat /run/q03r-squid.pid 2>/dev/null) 2>/dev/null; ` +
      `for p in $(ss -tlnp 2>/dev/null | grep ':${PROXY_PORT} ' | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do kill -9 $p 2>/dev/null; done; ` +
      `sleep 1; true`, 60_000);
    const down = sh(`ss -tln | grep -c ':${PROXY_PORT}' || true`);
    expectOk(Number(down.out.trim()) === 0, "O5_proxy_down_failclosed", "squid_stopped",
      `port ${PROXY_PORT} listeners after shutdown=${down.out.trim()}`);
    squidRunning = false;
    const failed = await probe("o5proxydown", `wget -q -T 8 -O- http://${ORIGIN_IP}:${ORIGIN_PORT}/npm/x 2>&1; echo RC=$?`);
    expectOk(!failed.out.includes("RC=0"), "O5_proxy_down_failclosed", "proxied_request_fails", failed.out.trim().slice(0, 160));
    const fallback = await probe("o5direct", `env -u http_proxy wget -q -T 6 -O- http://${ORIGIN_IP}:${ORIGIN_PORT}/y 2>&1; echo RC=$?`);
    expectOk(!fallback.out.includes("RC=0"), "O5_proxy_down_failclosed", "no_direct_fallback",
      "gate still drops the direct path while the relay is down", fallback.out.trim().slice(0, 160));
    const receiptDown = await ports.observeInstalled({ profile_revision: profile.revision, context: "cell_host", enforcer_id: receipt0.enforcer_id });
    expectOk(receiptDown == null, "O5_proxy_down_failclosed", "product_receipt_null_when_relay_down",
      `observeInstalled=${JSON.stringify(receiptDown)}`);
    results.oracles.O5 = "PASS";
  }

  results.verdict = "QUALIFIED_LOCAL_NFS_HOST_ROUTE";
} catch (err) {
  results.verdict = "ORACLE_FAILURE";
  results.error = String(err?.stack ?? err);
}

// ---- cleanup ----------------------------------------------------------------
{
  const steps = [];
  steps.push(sh(
    `docker rm -f ${HOLDER} ${NFSCLIENT} q03r-ganesha q03r-ready 2>/dev/null; ` +
    `docker ps -aq --filter name=q03r-probe | xargs -r docker rm -f; ` +
    `docker network rm ${NFSNET} 2>/dev/null; docker volume rm q03r-vol 2>/dev/null; true`));
  if (squidRunning) steps.push(sh(`squid -f ${SQUID_CONF_DIR}/squid.conf -k shutdown 2>/dev/null; true`, 40_000));
  else steps.push({ rc: 0, out: "squid already down" });
  steps.push(sh(`iptables -t raw -D PREROUTING -s ${CELLHOST_SUBNET} -d ${GANESHA_IP}/32 -j ACCEPT 2>/dev/null; iptables -D DOCKER-USER -s ${CELLHOST_SUBNET} -d ${NFSNET_SUBNET} -j ACCEPT 2>/dev/null; true`));
  steps.push(sh(`ip addr del ${ORIGIN_IP}/32 dev lo 2>/dev/null; ip addr del ${DNS_IP}/32 dev lo 2>/dev/null; true`));
  steps.push(sh(`rm -f ${SQUID_SHIM}; rm -rf ${SQUID_CONF_DIR}; rm -f /run/q03r-squid.pid; true`));
  const leftover = sh(`docker ps -a --format '{{.Names}}' | grep -c '^q03r' || true`).out.trim();
  const sharedAfter = sh("docker ps --format '{{.Names}}' | sort").out.trim();
  results.cleanup = {
    rcs: steps.map((s) => s.rc),
    leftoverQ03rContainers: leftover,
    sharedContainersAfter: sharedAfter,
  };
  log("CLEANUP", "teardown", "holders/ganesha/client/network/volume removed, squid stopped, DOCKER-USER rule removed, lo aliases removed, q03r files removed", {
    rcs: results.cleanup.rcs, leftover, sharedAfter: sharedAfter.split("\n"),
  });
}

results.finishedAt = new Date().toISOString();
writeFileSync(join(EVIDENCE, "e3-result.json"), JSON.stringify(results, null, 2));
process.stdout.write(`\nVERDICT: ${results.verdict}\n`);
process.exit(results.verdict === "QUALIFIED_LOCAL_NFS_HOST_ROUTE" ? 0 : 1);

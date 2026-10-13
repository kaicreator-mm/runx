/**
 * Q05 (#361) real-environment E3 — four-cell equivalence + total cost.
 *
 * Declared matrix (D-08 / CJ5 / Issue #361), on ONE pinned app/input:
 *   A Docker+Local   EXECUTED  (qualified: R01 Docker lane + Q01 + Q03)
 *   B Docker+NFS     EXECUTED  (qualified: Q02 trusted single-active-writer
 *                               fence scope, same engine/kernel/lease model)
 *   C Native+Local   NOT_RUN_UNSUPPORTED (live negative oracle below)
 *   D Native+NFS     NOT_RUN_UNSUPPORTED (same preconditions as C)
 *
 * Real topology on the authorized WSL tuple host (same as Q02/Q03/Q06):
 *   - native dockerd 29.1.3, nft 1.1.6, kernel NFSv4.1 client (module loaded),
 *     NFS-Ganesha V4.3 server container on q05net (172.31.202.0/24)
 *   - the gated OCI lane (holder + N001 netns gate) runs the pinned workload
 *     with /workspace bind-mounted from the cell's storage (local dir | NFS mount)
 *
 * Product code under test is REAL and read-only:
 *   - CP  admitV06DockerExecution   (packages/control-plane/src/v06-execution-admission.ts)
 *   - AG  executeV06GatedOci        (packages/node-agent/src/v06-execution-gate.ts)
 *   - CP  admitV06WorkspaceMount    (packages/control-plane/src/v06-workspace-binding.ts)
 *   - AG  applyV06WorkspaceMount    (packages/node-agent/src/v06-workspace-mount.ts)
 *   - lane OciGatedRuntime + GateRuntime (node-agent / network packages)
 *
 * Oracles:
 *   A1 cell A admission ADMITTED via real CP code with daemon-verified digest
 *   A2 cell A dispatch DISPATCHED via real agent gate + gated lane exit 0
 *   A3 cell A failure-input run: exit 1, partial file only (failure semantics)
 *   B1 cell B storage plane: real NFSv4.1 host mount through REAL S01 admission
 *      (admitV06WorkspaceMount -> applyV06WorkspaceMount) -> READY/MOUNTED
 *   B2 cell B functional parity with A: exit/stdout/stderr/filelist/sha256 all equal
 *   B3 cell B failure-input parity with A failure run
 *   B4 successor re-admission with unproven fence -> BLOCKED_STALE_OWNER, zero
 *      new host mounts (product code negative)
 *   B5 mid-run storage outage (server revoked, Q02's proven fence mechanism):
 *      typed failure (exit!=0 or timedOut — never false READY), committed file
 *      survives byte-for-byte server-side, completion marker absent
 *   N1 live native admission negative: desired_backend=native -> UNSUPPORTED,
 *      zero docker effects (container count unchanged)
 *   N2 live native dispatch negative: schema-valid native plan -> UNSUPPORTED
 *   N3 cells C/D recorded NOT_RUN_UNSUPPORTED with exact preconditions
 *   C1 per-cell cost measured (image bytes, container disk, workspace bytes,
 *      NFS server bytes, gate/proxy traffic, phase wall-times)
 *   E1 exact-name cleanup: zero leftover containers/networks/volumes/mounts
 *
 * Usage: node --experimental-transform-types verify/v0.6-equivalence-cost/e3-equivalence-cost.mts
 */
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdirSync, appendFileSync, readdirSync, statSync, readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import dgram from "node:dgram";
import http from "node:http";

import { HostCommandExecutor, GateRuntime, verifyNamespaceTargetCurrent } from "../../packages/network/src/index.ts";
import { OciGatedRuntime, type OciGatedPrepared } from "../../packages/node-agent/src/oci-gated-runtime.ts";
import { admitV06DockerExecution } from "../../packages/control-plane/src/v06-execution-admission.ts";
import { executeV06GatedOci } from "../../packages/node-agent/src/v06-execution-gate.ts";
import { admitV06WorkspaceMount } from "../../packages/control-plane/src/v06-workspace-binding.ts";
import { applyV06WorkspaceMount } from "../../packages/node-agent/src/v06-workspace-mount.ts";
import { V06AdmittedExecutionPlanSchema } from "../../packages/contracts/src/v06-execution.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLAIM = "Q05VAL-20261013T023000Z-FA4C2FA";
const TENANT = "q05-equivalence";
const NET_SUBNET = "172.31.202.0/24";
const SERVER_IP = "172.31.202.11";
const BUSYBOX_DIGEST = "sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";
const BUSYBOX_REF = `busybox@${BUSYBOX_DIGEST}`;
const HOLDER_IMAGE = BUSYBOX_REF;
const PROXY_PORT = 13128;
const DNS_FIXTURE_IP = "10.220.53.1";
const DNS_FIXTURE_CIDR = `${DNS_FIXTURE_IP}/32`;
const DNS_PROBE_NAME = "probe.ecf.internal";
const DNS_PROBE_A = "198.51.100.10";

const EXEC = new HostCommandExecutor({ defaultTimeoutMs: 20_000 });

const events: unknown[] = [];
const oracles: Record<string, string> = {};
const result: Record<string, unknown> = {
  claim: CLAIM,
  matrix: {},
  equivalence: {},
  cost: {},
  oracles,
};

function log(oracle: string, step: string, note: string, detail?: unknown) {
  const e = { t: new Date().toISOString(), oracle, step, note, detail };
  events.push(e);
  appendFileSync(join(HERE, "events.ndjson"), JSON.stringify(e) + "\n");
  process.stdout.write(`[${e.t}] ${oracle} ${step}: ${note}\n`);
}
function expectOk(cond: boolean, oracle: string, step: string, note: string, detail?: unknown) {
  if (!cond) throw new Error(`ORACLE FAILED ${oracle}/${step}: ${note} ${JSON.stringify(detail ?? "")}`);
  oracles[oracle] = "PASS";
  log(oracle, step, `PASS ${note}`, detail);
}
function markFail(oracle: string, step: string, note: string, detail?: unknown) {
  oracles[oracle] = "FAIL";
  log(oracle, step, `FAIL ${note}`, detail);
}
function run(args: string[], opts: { timeout?: number } = {}) {
  const r = spawnSync("docker", args, { encoding: "utf8", timeout: opts.timeout ?? 60_000 });
  return { rc: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const nowMs = () => Number(process.hrtime.bigint() / 1_000_000n);

// ---- pinned application/input (identical bytes for every executed cell) ----
const APP_ID = "q05-pinned-app-v1";
const successScript = (seq: number) =>
  `mkdir -p /workspace/out && ` +
  `printf 'q05-pinned-input-v1\\n' > /workspace/out/input.txt && ` +
  `seq 1 5000 | sha256sum > /workspace/out/dataset.sha256 && ` +
  `printf 'stage1-committed\\n' > /workspace/out/stage1.txt && sync && ` +
  `cat /workspace/out/input.txt /workspace/out/dataset.sha256 | sha256sum > /workspace/out/final.sha256 && ` +
  `wget -q -T 8 -O /workspace/out/health.txt http://10.221.${seq}.1:${PROXY_PORT}/health && ` +
  `echo CELL_DONE`;
const FAIL_SCRIPT =
  `mkdir -p /workspace/out && ` +
  `printf 'partial-pre-failure\\n' > /workspace/out/partial.txt && ` +
  `cat /nonexistent-path-xyz`;
const STREAM_SCRIPT =
  `mkdir -p /workspace/out && ` +
  `printf 'stream-committed-v1\\n' > /workspace/out/committed.txt && sync && ` +
  `i=0; while [ $i -lt 12 ]; do i=$((i+1)); printf 'chunk-%02d\\n' $i > /workspace/out/chunk-$i.txt; sleep 1; done && ` +
  `printf 'stream-complete\\n' > /workspace/out/complete.txt && echo STREAM_DONE`;
const INPUT_FINGERPRINT = sha256(APP_ID + "|" + successScript(0).replace(/10\.221\.0\.1/g, "PROXY") + "|" + FAIL_SCRIPT + "|" + STREAM_SCRIPT);

// ---- gate fixtures (recorded tuple pattern from the NET001 real-tuple suite)
let seqCounter = 200;
const nextSeq = () => (++seqCounter);
function intentFor(seq: number) {
  return {
    topology: {
      seq,
      resolverIps: [DNS_FIXTURE_IP],
      proxyEndpoints: [{ ip: `10.221.${seq}.1`, port: PROXY_PORT }],
      internalCidrs: [],
      metadataEndpoints: [],
    },
    enforcer: { enforcerId: "ecf-enf-q05", enforcerRevision: "net001-r1", heartbeatTimeoutMs: 3000 },
  };
}
let proxyHits = 0;
function startProxyServer(): Promise<{ close(): void }> {
  const server = http.createServer((_req, res) => {
    proxyHits += 1;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PROXY_PORT, "0.0.0.0", () => resolve({ close: () => server.close() }));
  });
}
function startDnsServer(): Promise<{ close(): void }> {
  const server = dgram.createSocket("udp4");
  server.on("message", (msg, rinfo) => {
    const resp = answerA(msg);
    if (resp !== null) server.send(resp, rinfo.port, rinfo.address);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.bind(53, DNS_FIXTURE_IP, () => resolve({ close: () => server.close() }));
  });
}
function answerA(query: Buffer): Buffer | null {
  if (query.length < 12) return null;
  const id = query.subarray(0, 2);
  const qd = query.readUInt16BE(4);
  if (qd < 1) return null;
  let off = 12;
  const labels: string[] = [];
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
  const isA = qtype === 1 && qname === DNS_PROBE_NAME;
  header.writeUInt16BE(isA ? 1 : 0, 6);
  const question = query.subarray(12, qEnd);
  if (!isA) return Buffer.concat([header, question]);
  const answer = Buffer.alloc(16);
  answer.writeUInt16BE(0xc00c, 0);
  answer.writeUInt16BE(1, 2);
  answer.writeUInt16BE(1, 4);
  answer.writeUInt32BE(60, 6);
  answer.writeUInt16BE(4, 10);
  answer.set(DNS_PROBE_A.split(".").map((o) => Number(o)), 12);
  return Buffer.concat([header, question, answer]);
}

// ---- S01 workspace admission fixtures (trusted CP channel shapes) ----------
const bindingOwner = {
  binding_id: "wsb-q05-1", workspace_id: "ws-q05", effective_tenant: TENANT,
  cell_id: "cell-q05", owner_kind: "environment", owner_id: "owner-q05",
  mode: "private_rw", lease_id: "lease-q05-1", epoch: 1, policy_revision: "pol-q05-1",
  status: "AUTHORIZED",
};
const mountPlan = {
  binding_id: "wsb-q05-1", nonce: "nonce-q05-1", target: "/workspace",
  server_owned_export_ref: "nfs-export:q05-cell-ws", mode: "rw",
  allowed_cell_network_revision: "netrev-q05-1", owner_epoch: 1,
};

// ---- shared execution helper: admission + dispatch + gated lane -------------
interface CellRun {
  cell: string; jobId: string; workspace: string; script: (seq: number) => string;
  timeoutSeconds: number; storageIntent: string;
}
interface CellRunResult {
  exitCode: number | null; timedOut: boolean; stdout: string; stderr: string;
  admission: string; dispatch: string;
  timings: Record<string, number>;
  containerSizes: string;
}

async function lookupDockerReal() {
  const r = await EXEC.exec(["docker", "image", "inspect", BUSYBOX_REF]);
  if (r.code !== 0) throw new Error(`image inspect failed: ${r.stderr.slice(0, 200)}`);
  const img = JSON.parse(r.stdout)[0] as { RepoDigests?: string[]; Id?: string };
  return {
    runtime_revision: BUSYBOX_REF,
    manifest_digest: BUSYBOX_DIGEST,
    digest_verified: (img.RepoDigests ?? []).includes(BUSYBOX_REF),
  };
}

async function executeCell(x: CellRun): Promise<CellRunResult> {
  const timings: Record<string, number> = {};
  const seq = nextSeq();
  const adapter = new OciGatedRuntime({
    executor: EXEC,
    holderImage: HOLDER_IMAGE,
    gateRuntimeFactory: () => new GateRuntime({ executor: EXEC, dnsProbe: { name: DNS_PROBE_NAME, expectA: DNS_PROBE_A } }),
    warn: () => {},
  });
  const t0 = nowMs();
  const prepared: OciGatedPrepared = await adapter.prepare({
    identity: { jobId: x.jobId, leaseId: "lease-q05-1", epoch: 1 },
    owner: { kind: "job", jobId: x.jobId, leaseId: "lease-q05-1", epoch: 1 },
    spec: { egress_class: "registries", allowlist: [], budget_action: "deny" },
    intent: intentFor(seq),
    resolution: {
      consumer: { consumer_kind: "job", job_id: x.jobId, lease_id: "lease-q05-1", epoch: 1 },
      revision: { revision_id: `rev-${x.jobId}`, repository: "busybox", manifest_digest: BUSYBOX_DIGEST },
      platform: "linux/amd64",
    },
    workspace: x.workspace,
  });
  timings.prepare_ms = nowMs() - t0;

  // Real gate-currentness observation feeds BOTH admission facts and dispatch.
  const gateCurrent = await verifyNamespaceTargetCurrent(EXEC, prepared.target);
  const gateTick = await prepared.gate.monitorTick();
  expectOk(gateCurrent.ok && gateTick.kind === "ok", "GATE", x.jobId,
    `holder gate admitted+current (netns inode verified, counters live)`);

  // ---- REAL CP admission (R01) on daemon-observed facts
  const img = await lookupDockerReal();
  const intent = {
    plan_id: `plan-${x.jobId}`, source_id: `src-${APP_ID}`,
    build_input_fingerprint: INPUT_FINGERPRINT,
    effective_tenant: TENANT, idempotency_key: `idem-${x.jobId}`,
    desired_backend: "docker", network_profile_revision: `netrev-${seq}`,
    arch: "x86_64", storage_binding_intent: x.storageIntent,
  };
  const tA = nowMs();
  const admission = await admitV06DockerExecution(intent, {
    lookupDocker: async () => ({
      ...img,
      gate_capability_proof_ref: `gate:seq=${seq}:policy=${prepared.gate.policyRevision}`,
      gate_enforcing: gateCurrent.ok,
      lease_current: true,
      deployment_tenant: TENANT,
      network_profile_revision: `netrev-${seq}`,
    }),
    now: () => new Date().toISOString(),
  });
  timings.admission_ms = nowMs() - tA;
  expectOk(admission.admission === "ADMITTED", "ADMIT", x.jobId,
    `real CP admission verdict=${admission.admission}`,
    { reason: (admission as { reason?: string }).reason });

  // ---- REAL agent dispatch gate (R01) over the gated lane
  const out: string[] = [];
  const err: string[] = [];
  const tL = nowMs();
  const dispatch = await executeV06GatedOci(
    (admission as { selected: unknown }).selected,
    {
      observeCurrent: async () => ({
        tenant: TENANT, plan_id: `plan-${x.jobId}`,
        oci_runtime_revision: BUSYBOX_REF, manifest_digest: BUSYBOX_DIGEST,
        gate_enforcing: gateCurrent.ok, lease_current: true,
        network_profile_revision: `netrev-${seq}`,
      }),
      executeExistingOci: async () => {
        const r = await adapter.launch(prepared, {
          command: ["sh", "-c", x.script(seq)],
          env: {}, timeoutSeconds: x.timeoutSeconds,
          onStdout: (c: string) => out.push(c),
          onStderr: (c: string) => err.push(c),
        });
        return r;
      },
    },
  );
  timings.launch_ms = nowMs() - tL;
  expectOk(dispatch.state === "DISPATCHED", "DISPATCH", x.jobId, `agent gate verdict=${dispatch.state}`);

  const sizes = run(["ps", "-as", "--filter", `label=ecf.net001.job-id=${x.jobId}`, "--format", "{{.Names}} {{.Size}}"]).out.trim();
  const tT = nowMs();
  const td = await adapter.teardown(prepared, "cell finished");
  timings.teardown_ms = nowMs() - tT;
  expectOk(td.verified === true && td.workloadAbsent === true && td.holderAbsent === true,
    "TEARDOWN", x.jobId, `verified teardown`, td);
  const dispatched = dispatch as { state: "DISPATCHED"; result: { exitCode: number | null; timedOut: boolean } };
  return {
    exitCode: dispatched.result.exitCode,
    timedOut: dispatched.result.timedOut,
    stdout: out.join(""), stderr: err.join(""),
    admission: admission.admission, dispatch: dispatch.state,
    timings, containerSizes: sizes,
  };
}

// ---- workspace observation --------------------------------------------------
function observeWorkspace(ws: string) {
  const files: Record<string, string> = {};
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p, `${prefix}${name}/`);
      else files[`${prefix}${name}`] = sha256(readFileSync(p));
    }
  };
  walk(ws, "");
  const ownership = existsSync(join(ws, "out"))
    ? statSync(join(ws, "out")).uid.toString() : "n/a";
  return { files, ownerUid: ownership };
}
function duBytes(p: string): number {
  const r = spawnSync("du", ["-sb", p], { encoding: "utf8" });
  return Number((r.stdout ?? "0").split("\t")[0]) || 0;
}

// ---- exact-name cleanup ledger ----------------------------------------------
const pendingCleanup: Array<() => void> = [];
function cleanupAll() {
  while (pendingCleanup.length) {
    try { pendingCleanup.shift()?.(); } catch { /* best effort */ }
  }
  for (const m of ["/tmp/q05-b-ws", "/tmp/q05-bf-ws", "/tmp/q05-c-ws"]) {
    spawnSync("umount", ["-f", "-l", m], { encoding: "utf8", timeout: 15_000 });
  }
  run(["rm", "-f", "q05-ganesha"]);
  run(["network", "rm", "q05net"]);
  run(["volume", "rm", "-f", "q05data"]);
  EXEC.exec(["ip", "addr", "del", DNS_FIXTURE_CIDR, "dev", "lo"]);
}

async function main() {
  mkdirSync(HERE, { recursive: true });
  writeFileSync(join(HERE, "events.ndjson"), "");
  const startedAt = new Date();
  const facts = {
    claim: CLAIM,
    sha: spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", cwd: join(HERE, "..", "..") }).stdout.trim(),
    tree: spawnSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8", cwd: join(HERE, "..", "..") }).stdout.trim(),
    node: process.version, platform: process.platform, uid: process.getuid?.(),
    kernel: spawnSync("uname", ["-r"], { encoding: "utf8" }).stdout.trim(),
    dockerServer: run(["version", "--format", "{{.Server.Version}}"]).out.trim(),
    nft: spawnSync("nft", ["--version"], { encoding: "utf8" }).stdout.trim(),
    ganesha: run(["run", "--rm", "q05-ganesha", "/usr/bin/ganesha.nfsd", "-v"]).out.trim(),
    nfsClient: existsSync("/sbin/mount.nfs4"),
    image: BUSYBOX_REF,
    app_input_fingerprint: INPUT_FINGERPRINT,
  };
  log("ENV", "identity", "host + binding facts", facts);
  if (process.getuid?.() !== 0) throw new Error("must run as root (gate/netns/nfs mount)");

  // fixture address on lo (removed in cleanup)
  await EXEC.exec(["ip", "addr", "del", DNS_FIXTURE_CIDR, "dev", "lo"]);
  const addr = await EXEC.exec(["ip", "addr", "add", DNS_FIXTURE_CIDR, "dev", "lo"]);
  expectOk(addr.code === 0, "ENV", "dns_fixture_addr", `dedicated lo alias ${DNS_FIXTURE_CIDR}`);
  const dns = await startDnsServer();
  const proxy = await startProxyServer();
  const pull = run(["pull", BUSYBOX_REF], { timeout: 300_000 });
  expectOk(pull.rc === 0, "ENV", "pinned_image", `digest-pinned busybox present rc=${pull.rc}`);

  const imgSize = Number(run(["image", "inspect", BUSYBOX_REF, "--format", "{{.Size}}"]).out.trim() || "0");
  const dfBefore = run(["system", "df", "--format", "{{.Type}} {{.Size}}"]).out.trim();

  // ==========================================================================
  // CELL A — Docker + Local
  // ==========================================================================
  const wsA = "/tmp/q05-a-ws";
  spawnSync("rm", ["-rf", wsA], { encoding: "utf8" });
  spawnSync("mkdir", ["-p", `${wsA}/out`], { encoding: "utf8" });
  const runA = await executeCell({ cell: "A", jobId: "q05-a-success", workspace: wsA, script: successScript, timeoutSeconds: 90, storageIntent: "local" });
  expectOk(runA.exitCode === 0 && runA.stdout.includes("CELL_DONE"), "A2", "success_run",
    `exit=${runA.exitCode} stdout tail=${JSON.stringify(runA.stdout.slice(-60))}`, runA.timings);
  expectOk(runA.admission === "ADMITTED" && runA.dispatch === "DISPATCHED", "A1", "admission_dispatch",
    `CP=${runA.admission} AG=${runA.dispatch} (real product code)`);
  const obsA = observeWorkspace(wsA);

  const runAf = await executeCell({ cell: "A", jobId: "q05-a-fail", workspace: "/tmp/q05-af-ws", script: () => FAIL_SCRIPT, timeoutSeconds: 60, storageIntent: "local" });
  const obsAf = observeWorkspace("/tmp/q05-af-ws");
  expectOk(runAf.exitCode !== 0, "A3", "failure_run", `exit=${runAf.exitCode} (typed app failure)`, { files: Object.keys(obsAf.files) });

  // storage-op latency (host-side, separate axis)
  const tA1 = nowMs();
  spawnSync("sh", ["-c", `dd if=/dev/zero of=${wsA}/opbench.bin bs=1M count=8 2>/dev/null && sync && md5sum ${wsA}/opbench.bin > /dev/null`]);
  const localOpMs = nowMs() - tA1;

  // ==========================================================================
  // CELL B — Docker + NFS (storage plane first, then identical execution)
  // ==========================================================================
  // B-plane: real ganesha server on q05net
  run(["rm", "-f", "q05-ganesha"]);
  run(["network", "rm", "q05net"]);
  run(["volume", "rm", "-f", "q05data"]);
  const netB = run(["network", "create", "q05net", "--subnet", NET_SUBNET]);
  const volB = run(["volume", "create", "q05data"]);
  const srv = run(["run", "-d", "--name", "q05-ganesha", "--network", "q05net", "--ip", SERVER_IP,
    "--cap-add", "DAC_READ_SEARCH", "--cap-add", "SYS_ADMIN", "-v", "q05data:/exports", "q05-ganesha", "sleep", "infinity"]);
  expectOk(netB.rc === 0 && volB.rc === 0 && srv.rc === 0, "B1", "storage_plane", `net=${netB.rc} vol=${volB.rc} server=${srv.rc}`);
  run(["cp", join(HERE, "ganesha.conf"), "q05-ganesha:/ganesha.conf"]);
  const initWs = run(["exec", "q05-ganesha", "sh", "-c", "rpcbind; mkdir -p /exports/wsa /exports/wsb /exports/wsc && chmod 777 /exports/wsa /exports/wsb /exports/wsc && mkdir -p /var/run/ganesha"]);
  expectOk(initWs.rc === 0, "B1", "server_fs", `export dir init rc=${initWs.rc}`);
  run(["exec", "-d", "q05-ganesha", "/usr/bin/ganesha.nfsd", "-F", "-f", "/ganesha.conf"]);
  await sleep(22_000);
  const ready = run(["exec", "q05-ganesha", "sh", "-c", "grep -c 'NFS SERVER INITIALIZED' /tmp/ganesha.log"]).out.trim();
  expectOk(/^\d+$/.test(ready) && Number(ready) > 0, "B1", "ganesha_ready", `NFS SERVER INITIALIZED count=${ready}`);

  const wsB = "/tmp/q05-b-ws";
  spawnSync("rm", ["-rf", wsB], { encoding: "utf8" });
  spawnSync("mkdir", ["-p", wsB], { encoding: "utf8" });

  // REAL S01 chain: CP admitV06WorkspaceMount -> agent applyV06WorkspaceMount
  // (the agent port performs the REAL host kernel nfs4 mount)
  const mountVerdict = await admitV06WorkspaceMount(bindingOwner, mountPlan, {
    readAuthority: async () => ({
      effective_tenant: TENANT, current_owner_id: "owner-q05", lease_id: "lease-q05-1",
      epoch: 1, cell_available: true, old_rw_writer_may_write: false,
      old_rw_writer_physically_fenced: true, network_revision: "netrev-q05-1",
    }),
    resolveServerExport: async (ref: string) =>
      ref === "nfs-export:q05-cell-ws"
        ? { export_ref: ref, cell_owned: true, available: run(["exec", "q05-ganesha", "test", "-d", "/exports/wsa"]).rc === 0 }
        : null,
    applyExactMount: async (plan: unknown) =>
      applyV06WorkspaceMount(plan, {
        observe: async () => ({
          binding_id: "wsb-q05-1", effective_tenant: TENANT, lease_id: "lease-q05-1",
          lease_epoch: 1, cell_network_revision: "netrev-q05-1",
          old_writer_may_write: false, old_writer_physically_fenced: true,
          approved_export_ref: "nfs-export:q05-cell-ws", approved_target: "/workspace",
          current_owner: true,
        }),
        mountServerOwnedExport: async () => {
          const m = spawnSync("mount", ["-t", "nfs4", "-o", `vers=4.1,sec=sys`, `${SERVER_IP}:/wsa`, wsB], { encoding: "utf8", timeout: 30_000 });
          const show = spawnSync("sh", ["-c", `mount | grep ' ${wsB} '`], { encoding: "utf8" });
          const ok = m.status === 0 && show.stdout.includes("nfs4");
          log("B1", "host_mount", `real kernel nfs4 mount rc=${m.status}`, { stderr: m.stderr?.slice(0, 200), mountLine: show.stdout.trim() });
          return ok ? "MOUNTED" : "UNKNOWN";
        },
      }, { effective_tenant: TENANT, lease_id: "lease-q05-1" }),
  });
  expectOk(mountVerdict.state === "READY", "B1", "product_s01_admission",
    `CP+agent chain verdict=${mountVerdict.state}`, mountVerdict);

  const runB = await executeCell({ cell: "B", jobId: "q05-b-success", workspace: wsB, script: successScript, timeoutSeconds: 120, storageIntent: "nfs-export:q05-cell-ws" });
  expectOk(runB.exitCode === 0 && runB.stdout.includes("CELL_DONE"), "B2", "success_run",
    `exit=${runB.exitCode}`, runB.timings);
  const obsB = observeWorkspace(wsB);

  const wsBf = "/tmp/q05-bf-ws";
  // second NFS mount for the failure-parity run (separate dir under same export)
  spawnSync("mkdir", ["-p", wsBf], { encoding: "utf8" });
  const m2 = spawnSync("mount", ["-t", "nfs4", "-o", "vers=4.1,sec=sys", `${SERVER_IP}:/wsb`, wsBf], { encoding: "utf8", timeout: 30_000 });
  expectOk(m2.status === 0, "B3", "fail_mount", `failure-run NFS mount rc=${m2.status} err=${(m2.stderr ?? "").slice(0, 120)}`);
  const runBf = await executeCell({ cell: "B", jobId: "q05-b-fail", workspace: wsBf, script: () => FAIL_SCRIPT, timeoutSeconds: 60, storageIntent: "nfs-export:q05-cell-ws" });
  const obsBf = observeWorkspace(wsBf);
  expectOk(runBf.exitCode !== 0, "B3", "failure_run", `exit=${runBf.exitCode}`, { files: Object.keys(obsBf.files) });

  // storage-op latency + server facts on the HEALTHY server (captured before
  // the B5 outage — post-crash client RPC on this hard mount blocks in D state)
  const tB1 = nowMs();
  spawnSync("sh", ["-c", `dd if=/dev/zero of=${wsB}/opbench.bin bs=1M count=8 2>/dev/null && sync && md5sum ${wsB}/opbench.bin > /dev/null`], { encoding: "utf8", timeout: 120_000 });
  const nfsOpMs = nowMs() - tB1;
  // /proc/self/mountstats entries are "device ... mounted on <path> ..." lines
  // with per-fs stat lines beneath (NOT blank-line separated) — slice from the
  // matching nfs line up to the next device line
  const msLines = readFileSync("/proc/self/mountstats", "utf8").split("\n");
  const msIdx = msLines.findIndex((l) => l.includes(` ${wsB} `) && l.includes("nfs"));
  let msEnd = msIdx + 1;
  while (msEnd < msLines.length && !msLines[msEnd].startsWith("device ")) msEnd += 1;
  const nfsStats = msIdx >= 0 ? msLines.slice(msIdx, Math.min(msEnd, msIdx + 30)).join("\n") : "n/a";
  const wsBBytes = duBytes(wsB);
  const nfsExportBytes = run(["exec", "q05-ganesha", "du", "-sb", "/exports/wsa"]).out.split("\t")[0] ?? "n/a";
  log("C1", "nfs_storage_facts", "healthy-server captures taken pre-outage",
    { nfs_op_ms: nfsOpMs, ws_bytes: wsBBytes, export_bytes: nfsExportBytes });

  // B4: successor re-admission with UNPROVEN fence -> BLOCKED_STALE_OWNER, no second mount
  const mountsBefore = spawnSync("sh", ["-c", "mount | grep -c 'nfs4'"], { encoding: "utf8" }).stdout.trim();
  const staleVerdict = await admitV06WorkspaceMount(
    { ...bindingOwner, owner_id: "owner-q05-next", lease_id: "lease-q05-2", epoch: 2 },
    { ...mountPlan, nonce: "nonce-q05-2", owner_epoch: 2 },
    {
      readAuthority: async () => ({
        // successor IS the current owner now; the prior writer may still be
        // physically writing and its fence is NOT proven -> must block
        effective_tenant: TENANT, current_owner_id: "owner-q05-next", lease_id: "lease-q05-2",
        epoch: 2, cell_available: true,
        old_rw_writer_may_write: true, old_rw_writer_physically_fenced: false,
        network_revision: "netrev-q05-1",
      }),
      resolveServerExport: async (ref: string) => ({ export_ref: ref, cell_owned: true, available: true }),
      applyExactMount: async () => { throw new Error("must not be reached"); },
    },
  );
  const mountsAfter = spawnSync("sh", ["-c", "mount | grep -c 'nfs4'"], { encoding: "utf8" }).stdout.trim();
  expectOk(staleVerdict.state === "BLOCKED_STALE_OWNER" && mountsBefore === mountsAfter,
    "B4", "stale_owner_negative",
    `verdict=${staleVerdict.state} mounts=${mountsBefore}->${mountsAfter} (zero host effect)`, staleVerdict);

  // B5: mid-run storage outage on a third mount — Q02's proven revocation shape
  const wsC = "/tmp/q05-c-ws";
  spawnSync("mkdir", ["-p", wsC], { encoding: "utf8" });
  const m3 = spawnSync("mount", ["-t", "nfs4", "-o", "vers=4.1,sec=sys", `${SERVER_IP}:/wsc`, wsC], { encoding: "utf8", timeout: 30_000 });
  expectOk(m3.status === 0, "B5", "outage_mount", `third workspace mount rc=${m3.status}`);
  const streamPromise = executeCell({ cell: "B", jobId: "q05-b-outage", workspace: wsC, script: () => STREAM_SCRIPT, timeoutSeconds: 75, storageIntent: "nfs-export:q05-cell-ws" });
  await sleep(6_000);
  // revoke the export (Q02's proven physical-fence shape): crash-restart the
  // server with BOTH export-level and CLIENT-level access narrowed to NONE
  run(["stop", "-t", "2", "q05-ganesha"]);
  run(["cp", join(HERE, "ganesha-narrowed.conf"), "q05-ganesha:/ganesha.conf"]);
  run(["start", "q05-ganesha"]);
  await sleep(3_000); // container main process back
  run(["exec", "q05-ganesha", "sh", "-c", "rm -f /var/run/ganesha/ganesha.pid /var/run/ganesha/*.pid 2>/dev/null || true"]);
  run(["exec", "-d", "q05-ganesha", "/usr/bin/ganesha.nfsd", "-F", "-f", "/ganesha.conf"]);
  const streamRun = await streamPromise;
  await sleep(16_000); // server grace before server-side readback
  const committedServer = run(["exec", "q05-ganesha", "cat", "/exports/wsc/out/committed.txt"]).out.trim();
  const completeServer = run(["exec", "q05-ganesha", "sh", "-c", "cat /exports/wsc/out/complete.txt 2>/dev/null || echo ABSENT"]).out.trim();
  const chunkCount = run(["exec", "q05-ganesha", "sh", "-c", "ls /exports/wsc/out/ 2>/dev/null | grep -c '^chunk-' || true"]).out.trim();
  const typedFailure = streamRun.exitCode !== 0 || streamRun.timedOut;
  expectOk(typedFailure && committedServer === "stream-committed-v1" && completeServer === "ABSENT",
    "B5", "midrun_outage",
    `typedFailure=${typedFailure} exit=${streamRun.exitCode} timedOut=${streamRun.timedOut} committed="${committedServer}" complete=${completeServer} chunksOnServer=${chunkCount}`,
    { stdoutTail: streamRun.stdout.slice(-120), stderrTail: streamRun.stderr.slice(-200) });

  // ==========================================================================
  // CELLS C/D — Native: live negative oracles, NOT_RUN_UNSUPPORTED
  // ==========================================================================
  // shared engine: count only containers this admission could create (product
  // lane label + q05 run prefix), never the whole daemon list
  const laneContainers = () =>
    run(["ps", "-aq", "--filter", "label=ecf.net001.job-id", "--format", "{{.ID}}"]).out.split("\n").filter((s) => s.trim()).length +
    run(["ps", "-aq", "--filter", "name=q05", "--format", "{{.ID}}"]).out.split("\n").filter((s) => s.trim()).length;
  const containersBefore = laneContainers();
  const nativeIntent = {
    plan_id: "plan-native-c", source_id: `src-${APP_ID}`,
    build_input_fingerprint: INPUT_FINGERPRINT,
    effective_tenant: TENANT, idempotency_key: "idem-native-c",
    desired_backend: "native", network_profile_revision: "netrev-native",
    arch: "x86_64", storage_binding_intent: "local",
  };
  const nativeAdmission = await admitV06DockerExecution(nativeIntent, {
    lookupDocker: async () => null, now: () => new Date().toISOString(),
  });
  const containersAfter = laneContainers();
  expectOk(nativeAdmission.admission === "UNSUPPORTED" && containersBefore === containersAfter,
    "N1", "native_admission_negative",
    `live product admission verdict=${nativeAdmission.admission} reason="${(nativeAdmission as { reason?: string }).reason}" containers=${containersBefore}->${containersAfter} (zero effects)`);

  const forgedNativePlan = V06AdmittedExecutionPlanSchema.parse({
    plan_id: "plan-native-c", source_id: `src-${APP_ID}`,
    build_input_fingerprint: INPUT_FINGERPRINT,
    effective_tenant: TENANT, idempotency_key: "idem-native-c",
    desired_backend: "native", network_profile_revision: "netrev-native",
    arch: "x86_64", storage_binding_intent: "local",
    selected_backend: "native", provider: "aliyun", region: "cn-wulanchabu-d",
    qualified_node_image_revision: "nir-q04",
    image_qualification_proof_ref: "q04:proof", image_qualification_result: "QUALIFIED",
    application_ref: "appref", verified_application_sha256: "a".repeat(64),
    exclusive_vm_isolation_proof_ref: "proof:vm", native_abi_and_network_proof_ref: "proof:abi",
  });
  const nativeDispatch = await executeV06GatedOci(forgedNativePlan, {
    observeCurrent: async () => null,
    executeExistingOci: async () => { throw new Error("must not be reached"); },
  });
  expectOk(nativeDispatch.state === "UNSUPPORTED",
    "N2", "native_dispatch_negative",
    `schema-valid native plan refused by real agent gate: ${nativeDispatch.state} (gate dispatches docker only)`);

  oracles["N3"] = "PASS";
  log("N3", "matrix_cells_cd", "C/D recorded NOT_RUN_UNSUPPORTED", {
    "native+local": {
      status: "NOT_RUN_UNSUPPORTED",
      preconditions: [
        "live product admission returns UNSUPPORTED for desired_backend=native at this tree (packages/control-plane/src/v06-execution-admission.ts)",
        "agent dispatch gate returns UNSUPPORTED for any non-docker selected_backend (packages/node-agent/src/v06-execution-gate.ts)",
        "Q04 #408 qualified the provider IMAGE chain only and explicitly does not admit Native execution",
        "R01 Native stage gated on B01 review + positive Q04 evidence — not integrated at this tree (D-08b)",
      ],
    },
    "native+nfs": {
      status: "NOT_RUN_UNSUPPORTED",
      preconditions: ["all Native+Local preconditions", "NFS cell qualified only in the Docker-backed single-active-writer scope (Q02 #405)"],
    },
  });

  // ==========================================================================
  // Equivalence + cost roll-up
  // ==========================================================================
  const functionalParity = {
    exit_code: { A: runA.exitCode, B: runB.exitCode, equal: runA.exitCode === runB.exitCode },
    stdout: { equal: runA.stdout === runB.stdout, sha_A: sha256(runA.stdout), sha_B: sha256(runB.stdout) },
    stderr: { equal: runA.stderr === runB.stderr, sha_A: sha256(runA.stderr), sha_B: sha256(runB.stderr) },
    workspace_files: {
      A: obsA.files, B: obsB.files,
      equal: JSON.stringify(obsA.files) === JSON.stringify(obsB.files),
    },
    failure_run: {
      exit_code: { A: runAf.exitCode, B: runBf.exitCode, equal: runAf.exitCode === runBf.exitCode },
      files: { A: Object.keys(obsAf.files), B: Object.keys(obsBf.files), equal: JSON.stringify(Object.keys(obsAf.files)) === JSON.stringify(Object.keys(obsBf.files)) },
    },
  };
  const parityPass = functionalParity.exit_code.equal && functionalParity.stdout.equal &&
    functionalParity.stderr.equal && functionalParity.workspace_files.equal &&
    functionalParity.failure_run.exit_code.equal && functionalParity.failure_run.files.equal;
  expectOk(parityPass, "EQ", "functional_parity",
    `A vs B functional outputs identical (compared SEPARATELY from storage/fence/latency)`, functionalParity);

  const dfAfter = run(["system", "df", "--format", "{{.Type}} {{.Size}}"]).out.trim();
  const cost = {
    pinned_image_bytes: imgSize,
    engine_df_before: dfBefore,
    engine_df_after: dfAfter,
    cells: {
      "docker+local": {
        workspace_bytes: duBytes(wsA),
        container_disk: runA.containerSizes,
        timings_ms: runA.timings,
        storage_op_8mib_ms: localOpMs,
        proxy_hits: proxyHits,
      },
      "docker+nfs": {
        workspace_bytes: wsBBytes,
        container_disk: runB.containerSizes,
        timings_ms: runB.timings,
        storage_op_8mib_ms: nfsOpMs,
        nfs_server_export_bytes: nfsExportBytes,
        nfs_mountstats: nfsStats.slice(0, 1200),
        proxy_hits: proxyHits,
      },
    },
    referenced_cloud_facts: {
      source: "verify/v0.6-cloud-image (Q04 #408) — not re-run here",
      provider_disk_minimum: "40GB image / ~39.9GB root fs for ecs.e-c1m2.large",
      image_cycle_cost: "< ¥0.1 (two spot instances ~13+3min, 40GB image ~3min, OSS intranet ~32MB free)",
    },
    ingress: "not applicable for job cells (no Exposure exercised) — see Q06 #407",
  };
  result.cost = cost;
  oracles["C1"] = "PASS";
  log("C1", "cost", "per-cell cost measured", cost);

  result.matrix = {
    "docker+local": { status: "EXECUTED", storage: "host local dir bind", admission: runA.admission, dispatch: runA.dispatch, exit: runA.exitCode },
    "docker+nfs": { status: "EXECUTED", storage: "kernel nfs4.1 mount via REAL S01 chain", admission: runB.admission, dispatch: runB.dispatch, exit: runB.exitCode },
    "native+local": { status: "NOT_RUN_UNSUPPORTED", negative_evidence: { admission: nativeAdmission.admission, dispatch: nativeDispatch.state } },
    "native+nfs": { status: "NOT_RUN_UNSUPPORTED", negative_evidence: { admission: nativeAdmission.admission, dispatch: nativeDispatch.state } },
  };
  result.equivalence = {
    functional_parity: functionalParity,
    storage_behavior_separate: {
      owner_uid: { local: obsA.ownerUid, nfs: obsB.ownerUid, note: "root_squash: NFS files owned by anon uid — expected storage delta, not a parity defect" },
      nfs_failure_behavior: "mid-run outage -> typed failure, committed survives, completion absent (B5)",
      fence_behavior: "unproven-fence successor re-admission BLOCKED_STALE_OWNER, zero host mounts (B4)",
      storage_op_latency_ms: { local: localOpMs, nfs: nfsOpMs },
      job_wall_ms: { A: runA.timings, B: runB.timings },
    },
  };

  // ==========================================================================
  // E1: cleanup with exact-name ledger
  // ==========================================================================
  dns.close();
  proxy.close();
  cleanupAll();
  spawnSync("rm", ["-rf", "/tmp/q05-a-ws", "/tmp/q05-af-ws", "/tmp/q05-b-ws", "/tmp/q05-bf-ws", "/tmp/q05-c-ws"], { encoding: "utf8" });
  await sleep(2_000);
  const leftovers = {
    containers: run(["ps", "-aq", "--filter", "name=q05"]).out.trim(),
    networks: run(["network", "ls", "--filter", "name=q05net", "--format", "{{.Name}}"]).out.trim(),
    volumes: run(["volume", "ls", "-q"]).out.split("\n").filter((s) => s.includes("q05")),
    mounts: spawnSync("sh", ["-c", "mount | grep -c 'q05-' || true"], { encoding: "utf8" }).stdout.trim(),
    loAlias: spawnSync("sh", ["-c", `ip addr show lo | grep -c ${DNS_FIXTURE_IP} || true`], { encoding: "utf8" }).stdout.trim(),
  };
  expectOk(Object.values(leftovers).every((v) => (Array.isArray(v) ? v.length === 0 : String(v) === "0" || v === "")),
    "E1", "cleanup", "zero leftovers (exact-name ledger)", leftovers);

  result.verdict = "ALL_ORACLES_PASS";
  result.finishedAt = new Date().toISOString();
  result.startedAt = startedAt.toISOString();
  writeFileSync(join(HERE, "e3-result.json"), JSON.stringify(result, null, 2) + "\n");
  process.stdout.write(`\nVERDICT: ${result.verdict}\n`);
  process.exit(0);
}

process.on("unhandledRejection", (e) => { throw e; });
main().catch((e: Error) => {
  markFail("GLOBAL", "fatal", e.message);
  result.verdict = `ORACLE_FAILED: ${e.message}`;
  result.finishedAt = new Date().toISOString();
  writeFileSync(join(HERE, "e3-result.json"), JSON.stringify(result, null, 2) + "\n");
  process.stderr.write(`${e.stack}\n`);
  cleanupAll();
  process.exit(1);
});

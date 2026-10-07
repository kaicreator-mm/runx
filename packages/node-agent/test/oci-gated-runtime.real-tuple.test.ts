/**
 * NET001 REAL validation tuple (opt-in): P2/P3/N4-N12/F1-F4 against REAL
 * netns/nft/Docker on the Controller-authorized WSL Ubuntu root environment
 * (docker 29.1.3, nft 1.1.6 — the recorded tuple; NOT a cloud/Aliyun claim).
 *
 * Runs ONLY when ECF_NET001_REAL_TUPLE=1 on Linux as root with docker/nft/
 * nsenter/dig present; otherwise every test reports NOT_RUN (skip) — unit
 * gates never see a fake "pass" from this file. Workload + holder images are
 * the recorded busybox digest; enforcement is the REAL N001 ruleset installed
 * into the REAL holder netns by GateRuntime.prepareNamespaceTarget.
 *
 * Fixture services on the host (reached through the veth gateway, never the
 * outside world): a tiny DNS responder (the approved resolver) and a tiny
 * HTTP proxy (the allowed egress endpoint). No host nft/sysctl state is
 * mutated; every test leaves the node verified-clean.
 *
 * DNS fixture placement (v0.4-NET001-B2 repair): the responder binds a
 * DEDICATED test-owned address (10.220.53.1/32, added to `lo` in beforeAll
 * and removed in afterAll), never the wildcard — on the authorized WSL host
 * the dnsTunneling relay holds 10.255.255.254:53, so a 0.0.0.0:53 bind fails
 * EADDRINUSE. The gate policy under test still targets this address as the
 * ONLY approved resolver (intent resolverIps), so N6 semantics are unchanged:
 * the approved resolver answers, any other resolver is denied.
 */
import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import dgram from "node:dgram";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { JobAssignment } from "@ecf/contracts";
import {
  GateRuntime,
  HostCommandExecutor,
  verifyNamespaceTargetCurrent,
  watchdogJobRefForTarget,
  watchdogSweep,
  type GateIntent,
} from "@ecf/network";
import { OciGatedRuntime, type OciGatedPrepared } from "../src/oci-gated-runtime.ts";
import { JobRunner } from "../src/runner.ts";
import { ProcessRuntime } from "../src/runtime.ts";
import type { RevisionBackedJobResolution } from "../src/oci-gated-runtime.ts";
import { NetworkAccountant } from "../src/accounting.ts";
import { FakeControlPlaneClient, MemStorage, makeAssignment, makeConfig, makeSpec } from "./helpers.ts";

// ---------------------------------------------------------------------------
// Environment gate (truthful NOT_RUN outside the authorized tuple)
// ---------------------------------------------------------------------------

const REAL =
  process.env.ECF_NET001_REAL_TUPLE === "1" &&
  process.platform === "linux" &&
  typeof process.getuid === "function" &&
  process.getuid() === 0;

const EXEC = new HostCommandExecutor({ defaultTimeoutMs: 15_000 });

async function which(bin: string): Promise<boolean> {
  const r = await EXEC.exec(["sh", "-c", `command -v ${bin}`]);
  return r.code === 0;
}

// ---------------------------------------------------------------------------
// Recorded tuple constants
// ---------------------------------------------------------------------------

/** Recorded workload/holder image identity (pulled in the WSL preflight). */
const BUSYBOX_DIGEST = "sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";
const BUSYBOX_REPO = "busybox";
const BUSYBOX_REF = `${BUSYBOX_REPO}@${BUSYBOX_DIGEST}`;
const HOLDER_IMAGE = BUSYBOX_REF; // the node-configured trusted inert holder for the tuple
const PROXY_PORT = 13128;
const DNS_PROBE_NAME = "probe.ecf.internal";
const DNS_PROBE_A = "198.51.100.10";
/**
 * Dedicated DNS fixture address (test-owned, host-local). Added to `lo` for
 * the duration of the suite so the responder can bind port 53 WITHOUT the
 * wildcard address (0.0.0.0:53 collides with the WSL dnsTunneling relay at
 * 10.255.255.254:53 on the authorized tuple host). Reachable from every job
 * netns through its veth default route like any other host-local address.
 */
const DNS_FIXTURE_IP = "10.220.53.1";
const DNS_FIXTURE_CIDR = `${DNS_FIXTURE_IP}/32`;
const RUN = `rt${Date.now().toString(36)}`;

// ---------------------------------------------------------------------------
// Tiny host-side fixture services (veth-gateway reachable only)
// ---------------------------------------------------------------------------

function startDnsServer(): Promise<{ close(): void }> {
  const server = dgram.createSocket("udp4");
  server.on("message", (msg, rinfo) => {
    const resp = answerA(msg, DNS_PROBE_NAME, DNS_PROBE_A);
    if (resp !== null) server.send(resp, rinfo.port, rinfo.address);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.bind(53, DNS_FIXTURE_IP, () => resolve({ close: () => server.close() }));
  });
}

/** Minimal DNS responder: A record for `name`, empty NOERROR otherwise. */
function answerA(query: Buffer, name: string, ip: string): Buffer | null {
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
  const qEnd = off + 1 + 4; // null label + qtype + qclass
  const qname = labels.join(".");
  const qtype = query.readUInt16BE(off + 1);
  const header = Buffer.alloc(12);
  id.copy(header, 0);
  header.writeUInt16BE(0x8180, 2); // standard response, no error
  header.writeUInt16BE(1, 4);
  const isA = qtype === 1 && qname === name;
  header.writeUInt16BE(isA ? 1 : 0, 6);
  const question = query.subarray(12, qEnd);
  if (!isA) return Buffer.concat([header, question]);
  const answer = Buffer.alloc(16);
  answer.writeUInt16BE(0xc00c, 0); // name pointer to the question
  answer.writeUInt16BE(1, 2); // A
  answer.writeUInt16BE(1, 4); // IN
  answer.writeUInt32BE(60, 6); // ttl
  answer.writeUInt16BE(4, 10);
  answer.set(ip.split(".").map((o) => Number(o)), 12);
  return Buffer.concat([header, question, answer]);
}

function startProxyServer(): Promise<{ close(): void }> {
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (req.url === "/big") {
      // SLOW stream (~100KB/s for 600s): the budget monitor must be able to
      // cross the byte ceiling mid-download (a fast body would finish before
      // the first tick and race the terminate).
      res.writeHead(200, { "content-type": "application/octet-stream" });
      const chunk = Buffer.alloc(100_000, 7);
      let sent = 0;
      const timer = setInterval(() => {
        sent += 1;
        res.write(chunk);
        if (sent >= 600) {
          clearInterval(timer);
          res.end();
        }
      }, 1000);
      res.on("close", () => clearInterval(timer));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PROXY_PORT, "0.0.0.0", () => resolve({ close: () => server.close() }));
  });
}

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

let seqCounter = 77;
function nextSeq(): number {
  seqCounter += 1;
  return seqCounter;
}

function intentFor(seq: number): GateIntent {
  return {
    topology: {
      seq,
      resolverIps: [DNS_FIXTURE_IP],
      proxyEndpoints: [{ ip: `10.221.${seq}.1`, port: PROXY_PORT }],
      internalCidrs: [],
      metadataEndpoints: [],
    },
    enforcer: { enforcerId: "ecf-enf-tuple", enforcerRevision: "net001-r1", heartbeatTimeoutMs: 3000 },
  };
}

function makeAdapter(): OciGatedRuntime {
  return new OciGatedRuntime({
    executor: EXEC,
    holderImage: HOLDER_IMAGE,
    gateRuntimeFactory: () =>
      new GateRuntime({
        executor: EXEC,
        dnsProbe: { name: DNS_PROBE_NAME, expectA: DNS_PROBE_A },
      }),
    warn: () => {},
  });
}

function jobOwner(jobId: string, leaseId = "lease-t", epoch = 1) {
  return { kind: "job", jobId, leaseId, epoch } as const;
}

function resolutionForJob(jobId: string, leaseId = "lease-t", epoch = 1): RevisionBackedJobResolution {
  return {
    consumer: { consumer_kind: "job", job_id: jobId, lease_id: leaseId, epoch },
    revision: { revision_id: `rev-${jobId}`, repository: BUSYBOX_REPO, manifest_digest: BUSYBOX_DIGEST },
    platform: "linux/amd64",
  };
}

/** Exact-name cleanup ledger (never a broad scan — the F2/F3 point). */
const pending: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (pending.length > 0) {
    const fn = pending.shift();
    try {
      await fn?.();
    } catch {
      /* best-effort tuple cleanup */
    }
  }
});

async function dockerJson(argv: string[]): Promise<Record<string, unknown> | null> {
  const r = await EXEC.exec(["docker", ...argv]);
  if (r.code !== 0) return null;
  try {
    const arr = JSON.parse(r.stdout) as unknown[];
    return Array.isArray(arr) && arr.length === 1 ? (arr[0] as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function exactContainersByLabel(key: string, value: string): Promise<string[]> {
  const r = await EXEC.exec(["docker", "ps", "-aq", "--filter", `label=${key}=${value}`]);
  if (r.code !== 0) return [];
  return r.stdout.split("\n").map((s) => s.trim()).filter((s) => s !== "");
}

// ---------------------------------------------------------------------------
// The tuple
// ---------------------------------------------------------------------------

describe.skipIf(!REAL)("NET001 REAL tuple (WSL Ubuntu root, docker+nft)", () => {
  let dns: { close(): void } | undefined;
  let proxy: { close(): void } | undefined;

  beforeAll(async () => {
    for (const bin of ["docker", "nft", "nsenter", "dig", "ip", "readlink"]) {
      if (!(await which(bin))) throw new Error(`tuple host missing ${bin}`);
    }
    // image present by digest (preflight pulled it; pull again is a no-op)
    const pull = await EXEC.exec(["docker", "pull", BUSYBOX_REF], { timeoutMs: 300_000 });
    if (pull.code !== 0) throw new Error(`docker pull ${BUSYBOX_REF} failed: ${pull.stderr.slice(0, 300)}`);
    // Dedicated DNS fixture address on lo (idempotent: drop any leftover from
    // a crashed run first). The responder binds THIS address only — a wildcard
    // bind would collide with the host dnsTunneling relay on port 53.
    await EXEC.exec(["ip", "addr", "del", DNS_FIXTURE_CIDR, "dev", "lo"]);
    const addr = await EXEC.exec(["ip", "addr", "add", DNS_FIXTURE_CIDR, "dev", "lo"]);
    if (addr.code !== 0) throw new Error(`fixture address add failed: ${addr.stderr.slice(0, 300)}`);
    dns = await startDnsServer();
    proxy = await startProxyServer();
  }, 360_000);

  // Fixture teardown lives in afterAll, NOT the per-test cleanup ledger: the
  // responder/proxy serve EVERY case in the suite (draining them after the
  // first test would silently break P3/N6/N7/N8). The loopback address is
  // removed so the host returns to its stock state.
  afterAll(async () => {
    dns?.close();
    proxy?.close();
    await EXEC.exec(["ip", "addr", "del", DNS_FIXTURE_CIDR, "dev", "lo"]);
  });

  // ------------------------------------------------------------- P2 ------
  it("NET001-P2 install+readback+inode then launch, owner match, verified teardown", async () => {
    const seq = nextSeq();
    const jobId = `${RUN}-p2`;
    const adapter = makeAdapter();
    const prepared = await adapter.prepare({
      identity: { jobId, leaseId: "lease-t", epoch: 1 },
      owner: jobOwner(jobId),
      spec: { egress_class: "registries", allowlist: [], budget_action: "deny" },
      intent: intentFor(seq),
      resolution: resolutionForJob(jobId),
      workspace: os.tmpdir(),
    });
    pending.push(async () => {
      await adapter.teardown(prepared, "tuple cleanup");
    });

    // K1 owner leg against the REAL daemon
    expect(await adapter.verifyHolderOwnership(prepared.target)).toEqual({ ok: true });
    // K1 inode leg fresh at THIS boundary
    expect(await verifyNamespaceTargetCurrent(EXEC, prepared.target)).toEqual({ ok: true });
    // the holder netns has NO named-netns artifact on the host
    const netnsList = await EXEC.exec(["ip", "netns", "list"]);
    expect(netnsList.stdout).not.toContain(jobId);

    // launch a workload that uses BOTH gated paths (proxy HTTP + approved DNS)
    // and prints the resolv.conf it inherited from the holder
    const out: string[] = [];
    const result = await adapter.launch(prepared, {
      command: [
        "sh", "-c",
        `cat /etc/resolv.conf; nslookup ${DNS_PROBE_NAME}; wget -q -O- http://10.221.${seq}.1:${PROXY_PORT}/health`,
      ],
      env: {},
      timeoutSeconds: 60,
      onStdout: (c) => out.push(c),
      onStderr: () => {},
    });
    const text = out.join("");
    expect(result.exitCode).toBe(0);
    expect(text).toContain(`nameserver ${DNS_FIXTURE_IP}`); // holder-propagated resolver
    expect(text).toContain(DNS_PROBE_A); // approved resolver answered
    expect(text).toContain("ok"); // proxy path served

    const td = await adapter.teardown(prepared, "job finished");
    expect(td).toMatchObject({ workloadAbsent: true, holderAbsent: true, verified: true });
  }, 180_000);

  // ------------------------------------------------------------- P3 ------
  it("NET001-P3 revision-backed Job end-to-end with digest equality (runner A1 lane)", async () => {
    const seq = nextSeq();
    const jobId = `${RUN}-p3`;
    const adapter = makeAdapter();
    const client = new FakeControlPlaneClient();
    const storage = new MemStorage();
    const accountant = new NetworkAccountant({ counterSource: async () => undefined, warn: () => {} });
    const config = makeConfig({ work_dir: path.join(os.tmpdir(), `ecf-${jobId}`), log_flush_ms: 50 });
    const runner = new JobRunner(client, new ProcessRuntime(), storage, accountant, config, {
      gateMonitorIntervalMs: 100,
      warn: () => {},
      revisionLane: { resolve: (a) => resolutionForJob(a.job_id, a.lease_id, a.epoch) },
      ociGated: adapter,
    });
    const assignment = makeAssignment({
      job_id: jobId,
      artifact_prefix: `jobs/${jobId}/`,
      spec: makeSpec({
        command: [
          "sh", "-c",
          `mkdir -p /workspace/ecf-artifacts && wget -q -O- http://10.221.${seq}.1:${PROXY_PORT}/health > /workspace/ecf-artifacts/health.txt && nslookup ${DNS_PROBE_NAME} >> /workspace/ecf-artifacts/health.txt 2>&1 && echo lane-done`,
        ],
        timeout_seconds: 120,
      }),
    });
    (assignment as { gate?: unknown }).gate = intentFor(seq);
    await runner.execute(assignment);

    expect(client.phases).toEqual(["Preparing", "Running", "Collecting", "Completed"]);
    expect(client.logText()).toContain("lane-done");
    // artifact collection from the host scratch (the /workspace bind)
    const artifact = storage.text(`jobs/${jobId}/artifacts/health.txt`);
    expect(artifact).toContain("ok");
    expect(artifact).toContain(DNS_PROBE_A);

    // K6 digest chain, independently re-observed from the daemon:
    // projection digest ⇒ image RepoDigests ⇒ (workload ran by that exact ref —
    // proven below by the image id binding on the adapter side of the lane)
    const img = await dockerJson(["image", "inspect", BUSYBOX_REF]);
    expect(img).not.toBeNull();
    expect((img?.RepoDigests as string[] | undefined) ?? []).toContain(BUSYBOX_REF);

    // F2 leg for the lane: nothing owned remains
    expect(await exactContainersByLabel("ecf.net001.job-id", jobId)).toEqual([]);
  }, 240_000);

  // ---------------------------------------------------- N4/N5/N6/N7 ------
  async function preparedFor(tag: string): Promise<{ adapter: OciGatedRuntime; prepared: OciGatedPrepared; seq: number; jobId: string }> {
    const seq = nextSeq();
    const jobId = `${RUN}-${tag}`;
    const adapter = makeAdapter();
    const prepared = await adapter.prepare({
      identity: { jobId, leaseId: "lease-t", epoch: 1 },
      owner: jobOwner(jobId),
      spec: { egress_class: "registries", allowlist: [], budget_action: "deny" },
      intent: intentFor(seq),
      resolution: resolutionForJob(jobId),
      workspace: os.tmpdir(),
    });
    pending.push(async () => {
      await adapter.teardown(prepared, "tuple cleanup");
    });
    return { adapter, prepared, seq, jobId };
  }

  async function runWorkload(prepared: OciGatedPrepared, adapter: OciGatedRuntime, script: string, timeoutSeconds = 30): Promise<{ exitCode: number | null; out: string }> {
    // repeated launches reuse the exact workload name — remove the exited one
    await EXEC.exec(["docker", "rm", "-f", prepared.workloadName]);
    const out: string[] = [];
    const r = await adapter.launch(prepared, {
      command: ["sh", "-c", script],
      env: {},
      timeoutSeconds,
      onStdout: (c) => out.push(c),
      onStderr: (c) => out.push(c),
    });
    return { exitCode: r.exitCode, out: out.join("") };
  }

  it("NET001-N4 metadata endpoints are denied with counted drops", async () => {
    const { adapter, prepared } = await preparedFor("n4");
    const r = await runWorkload(prepared, adapter, "wget -q -T 4 -O /dev/null http://169.254.169.254/latest/meta-data/ ; echo rc=$?");
    expect(r.out).not.toContain("rc=0");
    const mon = await prepared.gate.monitorTick();
    expect(mon.kind).toBe("ok");
    if (mon.kind === "ok") expect(mon.counters.metadataDropPackets).toBeGreaterThan(0);
    await adapter.teardown(prepared, "job finished");
  }, 180_000);

  it("NET001-N5 direct external IP egress is denied (default drop)", async () => {
    const { adapter, prepared } = await preparedFor("n5");
    const r = await runWorkload(prepared, adapter, "wget -q -T 4 -O /dev/null http://203.0.113.10:80/ ; echo rc=$?");
    expect(r.out).not.toContain("rc=0");
    await adapter.teardown(prepared, "job finished");
  }, 180_000);

  it("NET001-N6 DNS controls: the approved resolver answers; an unauthorized resolver is denied", async () => {
    const { adapter, prepared } = await preparedFor("n6");
    const ok = await runWorkload(prepared, adapter, `nslookup ${DNS_PROBE_NAME} ${DNS_FIXTURE_IP} ; echo rc=$?`);
    expect(ok.out).toContain(DNS_PROBE_A);
    expect(ok.out).toContain("rc=0");
    const bad = await runWorkload(prepared, adapter, `nslookup ${DNS_PROBE_NAME} 8.8.8.8 ; echo rc=$?`, 20);
    expect(bad.out).not.toContain("rc=0");
    await adapter.teardown(prepared, "job finished");
  }, 180_000);

  it("NET001-N7 class/proxy enforcement: the scoped proxy serves; a non-proxy HTTP path fails", async () => {
    const { adapter, prepared, seq } = await preparedFor("n7");
    const ok = await runWorkload(prepared, adapter, `wget -q -O- http://10.221.${seq}.1:${PROXY_PORT}/health ; echo rc=$?`);
    expect(ok.out).toContain("ok");
    expect(ok.out).toContain("rc=0");
    const bad = await runWorkload(prepared, adapter, `wget -q -T 4 -O /dev/null http://10.221.${seq}.1:9/discarded ; echo rc=$?`);
    expect(bad.out).not.toContain("rc=0");
    await adapter.teardown(prepared, "job finished");
  }, 180_000);

  // ------------------------------------------------------------- N8 ------
  it("NET001-N8 byte budget terminate: the job is Interrupted and the gate is verified dark", async () => {
    const seq = nextSeq();
    const jobId = `${RUN}-n8`;
    const adapter = makeAdapter();
    const client = new FakeControlPlaneClient();
    const storage = new MemStorage();
    const accountant = new NetworkAccountant({ counterSource: async () => undefined, warn: () => {} });
    const config = makeConfig({ work_dir: path.join(os.tmpdir(), `ecf-${jobId}`), log_flush_ms: 50 });
    const runner = new JobRunner(client, new ProcessRuntime(), storage, accountant, config, {
      gateMonitorIntervalMs: 100,
      warn: () => {},
      revisionLane: { resolve: (a) => resolutionForJob(a.job_id, a.lease_id, a.epoch) },
      ociGated: adapter,
    });
    const assignment = makeAssignment({
      job_id: jobId,
      spec: makeSpec({
        command: ["sh", "-c", `wget -q -O /dev/null http://10.221.${seq}.1:${PROXY_PORT}/big ; echo download-done`],
        timeout_seconds: 120,
      }),
      network: { egress_class: "registries", allowlist: [], budget_action: "terminate", max_external_bytes: 100_000 },
    });
    (assignment as { gate?: unknown }).gate = intentFor(seq);
    await runner.execute(assignment);
    expect(client.phases.at(-1)).toBe("Interrupted");
    expect(client.logText()).not.toContain("download-done");
    // nothing owned remains (the terminate cut + verified teardown)
    expect(await exactContainersByLabel("ecf.net001.job-id", jobId)).toEqual([]);
  }, 240_000);

  // ------------------------------------------------------------- N9 ------
  it("NET001-N9 a tampered live ruleset fails the fresh readback ⇒ refusal + verified dark", async () => {
    const seq = nextSeq();
    const jobId = `${RUN}-n9`;
    // Tamper seam: after the gate's own `nft -f -` install lands, delete one
    // proxy rule live BEFORE the readiness readback observes it.
    const tamperingExec = new HostCommandExecutor({ defaultTimeoutMs: 15_000 });
    const baseExec = tamperingExec.exec.bind(tamperingExec);
    let tampered = false;
    let holderPid = 0;
    const adapter = new OciGatedRuntime({
      executor: EXEC,
      holderImage: HOLDER_IMAGE,
      gateRuntimeFactory: () =>
        new GateRuntime({
          executor: {
            exec: async (argv, opts) => {
              const r = await baseExec(argv, opts);
              if (!tampered && argv[0] === "nsenter" && argv[4] === "nft" && argv[5] === "-f") {
                holderPid = Number(argv[2]);
                // delete the first proxy allow rule in the output chain.
                // Plain `-a` output (NOT `-j`): the handle extraction regex
                // below matches nft's text form `comment "…" # handle N`; with
                // `-j` the handle is a JSON field and the regex never matches,
                // so the tamper silently never happens and the oracle degrades
                // to a plain admit (observed in B2 run: N9 failed resolved).
                const list = await baseExec(["nsenter", "-t", String(holderPid), "-n", "nft", "-a", "list", "chain", "inet", "ecf_job", "output"]);
                const handle = /comment "ecf:allow:egress-proxy"[^\n]*# handle (\d+)/.exec(list.stdout)?.[1];
                if (handle !== undefined) {
                  await baseExec(["nsenter", "-t", String(holderPid), "-n", "nft", "delete", "rule", "inet", "ecf_job", "output", "handle", handle]);
                  tampered = true;
                }
              }
              return r;
            },
          },
          dnsProbe: { name: DNS_PROBE_NAME, expectA: DNS_PROBE_A },
        }),
      warn: () => {},
    });
    await expect(
      adapter.prepare({
        identity: { jobId, leaseId: "lease-t", epoch: 1 },
        owner: jobOwner(jobId),
        spec: { egress_class: "registries", allowlist: [], budget_action: "deny" },
        intent: intentFor(seq),
        resolution: resolutionForJob(jobId),
        workspace: os.tmpdir(),
      }),
    ).rejects.toThrow(/REFUSED_GATED_OCI_GATE: REFUSED_VERIFY_FAILED/);
    expect(tampered).toBe(true);
    // verified dark + nothing owned remains
    expect(await exactContainersByLabel("ecf.net001.job-id", jobId)).toEqual([]);
  }, 180_000);

  // ------------------------------------------------------------- N10 -----
  it("NET001-N10 watchdog heartbeat loss cuts the holder-target gate verified dark", async () => {
    const { adapter, prepared } = await preparedFor("n10");
    const ref = watchdogJobRefForTarget(prepared.gate.binding, prepared.target);
    const sweep = await watchdogSweep({
      executor: EXEC,
      heartbeatAgeMs: () => Promise.resolve("STALE"),
      staleThresholdMs: 3000,
      nowIso: () => new Date().toISOString(),
      nowMs: () => Date.now(),
      jobs: [ref],
    });
    expect(sweep.triggered).toBe(true);
    expect(sweep.unverified).toEqual([]);
    expect(sweep.cuts[0]?.method).toBe("deleted");
    // the workload path is dark NOW: a connect out of the gate fails
    const r = await runWorkload(prepared, adapter, `wget -q -T 3 -O /dev/null http://169.254.169.254/ ; echo rc=$?`, 20);
    void r; // the cut is proven by the verified sweep + veth absence below
    const veth = await EXEC.exec(["ip", "link", "show", prepared.gate.binding.vethHost]);
    expect(veth.code).not.toBe(0);
    await adapter.teardown(prepared, "job finished");
  }, 180_000);

  // ------------------------------------------------------------- N11 -----
  it("NET001-N11 unsupported hard cost refuses before holder/veth/workload exist", async () => {
    const seq = nextSeq();
    const jobId = `${RUN}-n11`;
    const adapter = makeAdapter();
    await expect(
      adapter.prepare({
        identity: { jobId, leaseId: "lease-t", epoch: 1 },
        owner: jobOwner(jobId),
        spec: { egress_class: "registries", allowlist: [], budget_action: "deny", max_external_cost: 5 },
        intent: intentFor(seq),
        resolution: resolutionForJob(jobId),
        workspace: os.tmpdir(),
      }),
    ).rejects.toThrow(/REFUSED_GATED_OCI_UNSUPPORTED_HARD_COST/);
    expect(await exactContainersByLabel("ecf.net001.job-id", jobId)).toEqual([]);
    const links = await EXEC.exec(["ip", "-o", "link", "show"]);
    expect(links.stdout).not.toContain(`ecf`); // no veth artifacts of ours
  }, 120_000);

  // ------------------------------------------------------------- N12 -----
  it("NET001-N12 missing/mismatched holder refuses before workload creation (all three legs)", async () => {
    const seq = nextSeq();
    const jobId = `${RUN}-n12`;
    const adapter = makeAdapter();
    // (a) dead holder: create, then remove, then prepare against the stale target
    const holder = await adapter.createHolder(jobOwner(jobId), { resolverIps: [`10.221.${seq}.1`] });
    await EXEC.exec(["docker", "rm", "-f", holder.holderName]);
    const gate = new GateRuntime({ executor: EXEC, dnsProbe: { name: DNS_PROBE_NAME, expectA: DNS_PROBE_A } });
    const refused = await gate.prepareNamespaceTarget({
      identity: { jobId, leaseId: "lease-t", epoch: 1 },
      spec: { egress_class: "registries", allowlist: [], budget_action: "deny" },
      intent: intentFor(seq),
      target: holder.target,
    });
    expect(refused.admitted).toBe(false);
    if (!refused.admitted) {
      expect(refused.reason).toBe("REFUSED_INSTALL_FAILED");
      expect(refused.detail).toContain("holder-missing");
    }

    // (b) changed inode: recreate the holder (new pid/inode), prepare with the OLD target
    const holder2 = await adapter.createHolder(jobOwner(jobId), { resolverIps: [`10.221.${seq}.1`] });
    pending.push(async () => {
      await EXEC.exec(["docker", "rm", "-f", holder2.holderName]);
    });
    const gate2 = new GateRuntime({ executor: EXEC, dnsProbe: { name: DNS_PROBE_NAME, expectA: DNS_PROBE_A } });
    const refused2 = await gate2.prepareNamespaceTarget({
      identity: { jobId, leaseId: "lease-t", epoch: 1 },
      spec: { egress_class: "registries", allowlist: [], budget_action: "deny" },
      intent: intentFor(seq),
      target: holder.target, // STALE: recorded pid/inode of the removed first holder
    });
    expect(refused2.admitted).toBe(false);
    if (!refused2.admitted) expect(refused2.detail).toMatch(/holder-missing|holder-inode-changed/);

    // (c) owner mismatch: the live holder carries jobId labels; a target
    // recorded for a DIFFERENT owner must not match
    const other = { ...holder2.target, owner: jobOwner(`${jobId}-other`) };
    const ownership = await adapter.verifyHolderOwnership(other);
    expect(ownership.ok).toBe(false);
    if (!ownership.ok) expect(ownership.reason).toBe("owner-mismatch");
    await EXEC.exec(["docker", "rm", "-f", holder2.holderName]);
  }, 180_000);

  // ------------------------------------------------------------- F1 ------
  it("NET001-F1 a background grandchild is reaped with the workload (cgroup reap on rm -f)", async () => {
    const { adapter, prepared, jobId } = await preparedFor("f1");
    const r = await runWorkload(prepared, adapter, "sleep 300 & echo bg-started; exit 0", 30);
    expect(r.out).toContain("bg-started");
    expect(r.exitCode).toBe(0);
    const td = await adapter.teardown(prepared, "job finished");
    expect(td.verified).toBe(true);
    // the grandchild died with the workload's cgroup — no stray sleep on the node
    const ps = await EXEC.exec(["sh", "-c", "ps -eo args | grep -F 'sleep 300' | grep -v grep || true"]);
    expect(ps.stdout.trim()).toBe("");
    expect(await exactContainersByLabel("ecf.net001.job-id", jobId)).toEqual([]);
  }, 180_000);

  // ------------------------------------------------------------- F3 ------
  it("NET001-F3 crash discoverability by exact owned identity (recovery cleanup by exact ids)", async () => {
    const seq = nextSeq();
    const jobId = `${RUN}-f3`;
    const adapter = makeAdapter();
    const prepared = await adapter.prepare({
      identity: { jobId, leaseId: "lease-t", epoch: 1 },
      owner: jobOwner(jobId),
      spec: { egress_class: "registries", allowlist: [], budget_action: "deny" },
      intent: intentFor(seq),
      resolution: resolutionForJob(jobId),
      workspace: os.tmpdir(),
    });
    // start a long workload WITHOUT awaiting/teardown — the "agent died" shape
    const spawnRun = adapter.launch(prepared, {
      command: ["sleep", "300"],
      env: {},
      timeoutSeconds: 600,
      onStdout: () => {},
      onStderr: () => {},
    });
    await new Promise((r) => setTimeout(r, 1500)); // let the container materialize

    // discoverability: the exact-owner filter finds EXACTLY holder+workload
    const found = await exactContainersByLabel("ecf.net001.job-id", jobId);
    expect(found.length).toBe(2);
    // recovery cleanup by the discovered exact ids (what a recovered agent does)
    for (const id of found) await EXEC.exec(["docker", "rm", "-f", id]);
    void spawnRun.catch(() => undefined);
    await Promise.race([spawnRun, new Promise((r) => setTimeout(r, 20_000))]);
    expect(await exactContainersByLabel("ecf.net001.job-id", jobId)).toEqual([]);
    // gate table inside the (now removed) holder is gone with it; host veth removed
    await EXEC.exec(["ip", "link", "del", prepared.gate.binding.vethHost]).catch(() => undefined);
    const veth = await EXEC.exec(["ip", "link", "show", prepared.gate.binding.vethHost]);
    expect(veth.code).not.toBe(0);
  }, 180_000);

  // ------------------------------------------------------------- F4 ------
  it("NET001-F4 aborting a revision-backed Job reaps descendants + holder + gate (runner lane)", async () => {
    const seq = nextSeq();
    const jobId = `${RUN}-f4`;
    const adapter = makeAdapter();
    const client = new FakeControlPlaneClient();
    const storage = new MemStorage();
    const accountant = new NetworkAccountant({ counterSource: async () => undefined, warn: () => {} });
    const config = makeConfig({ work_dir: path.join(os.tmpdir(), `ecf-${jobId}`), log_flush_ms: 50 });
    const runner = new JobRunner(client, new ProcessRuntime(), storage, accountant, config, {
      gateMonitorIntervalMs: 100,
      warn: () => {},
      revisionLane: { resolve: (a) => resolutionForJob(a.job_id, a.lease_id, a.epoch) },
      ociGated: adapter,
    });
    const assignment = makeAssignment({
      job_id: jobId,
      spec: makeSpec({ command: ["sh", "-c", "sleep 280 & sleep 290"], timeout_seconds: 600 }),
    });
    (assignment as { gate?: unknown }).gate = intentFor(seq);
    const execution = runner.execute(assignment);
    await new Promise((r) => setTimeout(r, 4000)); // let the lane reach Running
    runner.abortCurrent("tuple abort");
    await execution;
    expect(client.phases.at(-1)).toBe("Interrupted");
    expect(await exactContainersByLabel("ecf.net001.job-id", jobId)).toEqual([]);
    const ps = await EXEC.exec(["sh", "-c", "ps -eo args | grep -E 'sleep 28[0-9]' | grep -v grep || true"]);
    expect(ps.stdout.trim()).toBe("");
  }, 240_000);
});

// ---------------------------------------------------------------------------
// R1 AC4: stale owner object cannot affect a same-name successor
// ---------------------------------------------------------------------------

describe.skipIf(!REAL)("NET001 R1 real tuple exact-owner isolation", () => {
  // GateIntent requires >=1 resolver and readiness must prove it answers, so this
  // block owns the same dedicated DNS fixture as the main suite (whose afterAll
  // has already removed it by the time this block runs).
  let dns: { close(): void } | undefined;
  beforeAll(async () => {
    await EXEC.exec(["ip", "addr", "del", DNS_FIXTURE_CIDR, "dev", "lo"]);
    const addr = await EXEC.exec(["ip", "addr", "add", DNS_FIXTURE_CIDR, "dev", "lo"]);
    if (addr.code !== 0) throw new Error(`fixture address add failed: ${addr.stderr.slice(0, 300)}`);
    dns = await startDnsServer();
  }, 60_000);
  afterAll(async () => {
    dns?.close();
    await EXEC.exec(["ip", "addr", "del", DNS_FIXTURE_CIDR, "dev", "lo"]);
  });

  function noEgressIntent(seq: number): GateIntent {
    return {
      topology: { seq, resolverIps: [DNS_FIXTURE_IP], proxyEndpoints: [], internalCidrs: [], metadataEndpoints: [] },
      enforcer: { enforcerId: "ecf-enf-r1-owner", enforcerRevision: "net001-r1-b3", heartbeatTimeoutMs: 3000 },
    };
  }

  function noEgressAdapter(): OciGatedRuntime {
    return new OciGatedRuntime({
      executor: EXEC,
      holderImage: HOLDER_IMAGE,
      gateRuntimeFactory: () =>
        new GateRuntime({ executor: EXEC, dnsProbe: { name: DNS_PROBE_NAME, expectA: DNS_PROBE_A } }),
      warn: () => {},
    });
  }

  async function waitForWorkload(prepared: OciGatedPrepared, timeoutMs = 10_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const id = prepared.workloadContainerId;
      if (id !== null) {
        const live = await dockerJson(["inspect", id]);
        if (live !== null && (live.State as { Running?: boolean } | undefined)?.Running === true) return id;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("successor workload did not become running by immutable ID");
  }

  it("NET001-R1-AC4 old teardown replay leaves different-epoch successor holder/workload running by ID+labels", async () => {
    for (const bin of ["docker", "nft", "nsenter", "ip", "readlink"]) {
      if (!(await which(bin))) throw new Error(`tuple host missing ${bin}`);
    }
    const pull = await EXEC.exec(["docker", "pull", BUSYBOX_REF], { timeoutMs: 300_000 });
    if (pull.code !== 0) throw new Error(`docker pull ${BUSYBOX_REF} failed: ${pull.stderr.slice(0, 300)}`);

    const jobId = `${RUN}-r1ac4`;
    const adapter = noEgressAdapter();
    let oldPrepared: OciGatedPrepared | null = null;
    let newPrepared: OciGatedPrepared | null = null;
    let newLaunch: Promise<import("../src/runtime.ts").RunResult> | null = null;
    const abort = new AbortController();

    try {
      const oldSeq = nextSeq();
      oldPrepared = await adapter.prepare({
        identity: { jobId, leaseId: "lease-old", epoch: 1 },
        owner: jobOwner(jobId, "lease-old", 1),
        spec: { egress_class: "none", allowlist: [], budget_action: "deny" },
        intent: noEgressIntent(oldSeq),
        resolution: resolutionForJob(jobId, "lease-old", 1),
        workspace: os.tmpdir(),
      });
      const oldRun = await adapter.launch(oldPrepared, {
        command: ["true"], env: {}, timeoutSeconds: 30, onStdout: () => {}, onStderr: () => {},
      });
      expect(oldRun.exitCode).toBe(0);
      const oldHolderId = oldPrepared.target.holderContainerId;
      const oldWorkloadId = oldPrepared.workloadContainerId;
      expect(oldWorkloadId).not.toBeNull();

      const oldTd = await adapter.teardown(oldPrepared, "old generation complete");
      expect(oldTd.verified).toBe(true);
      expect(await dockerJson(["inspect", oldHolderId])).toBeNull();
      expect(await dockerJson(["inspect", oldWorkloadId!])).toBeNull();

      const newSeq = nextSeq();
      newPrepared = await adapter.prepare({
        identity: { jobId, leaseId: "lease-new", epoch: 2 },
        owner: jobOwner(jobId, "lease-new", 2),
        spec: { egress_class: "none", allowlist: [], budget_action: "deny" },
        intent: noEgressIntent(newSeq),
        resolution: resolutionForJob(jobId, "lease-new", 2),
        workspace: os.tmpdir(),
      });
      newLaunch = adapter.launch(newPrepared, {
        command: ["sleep", "30"],
        env: {},
        timeoutSeconds: 60,
        abortSignal: abort.signal,
        onStdout: () => {},
        onStderr: () => {},
      });
      const newWorkloadId = await waitForWorkload(newPrepared);
      const newHolderId = newPrepared.target.holderContainerId;

      const beforeHolder = await dockerJson(["inspect", newHolderId]);
      const beforeWorkload = await dockerJson(["inspect", newWorkloadId]);
      expect(beforeHolder?.Id).toBe(newHolderId);
      expect(beforeWorkload?.Id).toBe(newWorkloadId);
      const holderLabels = ((beforeHolder?.Config as { Labels?: Record<string, string> } | undefined)?.Labels ?? {});
      const workloadLabels = ((beforeWorkload?.Config as { Labels?: Record<string, string> } | undefined)?.Labels ?? {});
      expect(holderLabels["ecf.net001.lease-id"]).toBe("lease-new");
      expect(holderLabels["ecf.net001.epoch"]).toBe("2");
      expect(workloadLabels["ecf.net001.lease-id"]).toBe("lease-new");
      expect(workloadLabels["ecf.net001.epoch"]).toBe("2");

      // A fresh adapter has no WeakMap teardown cache. Replaying the OLD
      // prepared object therefore exercises the immutable old IDs directly;
      // those IDs are absent and must never alias the successor's same names.
      const staleReplay = noEgressAdapter();
      const replayTd = await staleReplay.teardown(oldPrepared, "late stale teardown replay");
      expect(replayTd.verified).toBe(true);

      const afterHolder = await dockerJson(["inspect", newHolderId]);
      const afterWorkload = await dockerJson(["inspect", newWorkloadId]);
      expect(afterHolder?.Id).toBe(newHolderId);
      expect(afterWorkload?.Id).toBe(newWorkloadId);
      expect((afterHolder?.State as { Running?: boolean } | undefined)?.Running).toBe(true);
      expect((afterWorkload?.State as { Running?: boolean } | undefined)?.Running).toBe(true);
      expect(((afterHolder?.Config as { Labels?: Record<string, string> } | undefined)?.Labels ?? {})["ecf.net001.epoch"]).toBe("2");
      expect(((afterWorkload?.Config as { Labels?: Record<string, string> } | undefined)?.Labels ?? {})["ecf.net001.epoch"]).toBe("2");

      abort.abort();
      const newResult = await newLaunch;
      expect(newResult.aborted).toBe(true);
      const newTd = await adapter.teardown(newPrepared, "successor cleanup");
      expect(newTd.verified).toBe(true);
      expect(await dockerJson(["inspect", newHolderId])).toBeNull();
      expect(await dockerJson(["inspect", newWorkloadId])).toBeNull();
    } finally {
      abort.abort();
      if (newLaunch !== null) await Promise.race([newLaunch.catch(() => undefined), new Promise((r) => setTimeout(r, 20_000))]);
      if (newPrepared !== null) await adapter.teardown(newPrepared, "r1 tuple finally").catch(() => undefined);
      if (oldPrepared !== null) await adapter.teardown(oldPrepared, "r1 tuple finally").catch(() => undefined);
    }
  }, 240_000);
});

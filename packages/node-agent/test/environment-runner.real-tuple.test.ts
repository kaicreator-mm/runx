/**
 * ENV003 REAL validation tuple (opt-in): ENV003-P5-REAL — the bound TEST_MATRIX
 * real oracle, executed against REAL netns/nft/Docker on the Controller-
 * authorized WSL Ubuntu root environment (the recorded NET001 tuple host,
 * docker 29.1.3 / nft 1.1.6 — NOT a cloud/Aliyun claim).
 *
 * Runs ONLY when all four pack gates are present — RUNX_ENV003_WSL_ROOT=1 &&
 * RUNX_ENV003_DOCKER=1 && RUNX_ENV003_NFT=1 && ECF_GATED_OCI_HOLDER_IMAGE —
 * otherwise every test reports NOT_RUN (skip); unit gates never see a fake
 * "pass" from this file. beforeAll additionally probes the recorded tuple:
 * root (id -u), uname -s, docker version, nft --version, and a private ext4
 * TMPDIR proven by `findmnt -T "$TMPDIR" -no FSTYPE` (WSL /tmp is tmpfs, so
 * TMPDIR must point at a private ext4 directory before the run).
 *
 * Drives the REAL EnvironmentRunner with the REAL OciGatedRuntime/GateRuntime
 * (the NET001 launch/teardown path is consumed, not reimplemented) through a
 * fake in-memory transport that feeds schema-validated prepare/execute
 * commands built with the @ecf/contracts environment-command schemas. The
 * holder/workload image is the same pinned busybox digest as the NET001 real
 * tuple.
 *
 * Fixture services on the host (reached through the veth gateway, never the
 * outside world): a tiny DNS responder on a DEDICATED test-owned address
 * (10.220.53.1/32 on `lo`, added in beforeAll and removed in afterAll — never
 * the wildcard, whose port 53 is held by the WSL dnsTunneling relay). Each
 * describe owns its fixtures and tears them down; no shared service (docker
 * daemon, woodpecker compose stack) is ever restarted; no nested daemon uses
 * host networking; every test leaves the node counted clean (containers,
 * veth, netns, nft table back to zero by exact Environment owner identity).
 */
import { describe, expect, it, beforeAll, afterAll, afterEach } from "vitest";
import dgram from "node:dgram";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import {
  CHK001_CONTRACT_VERSION,
  EnvironmentExecuteCommandSchema,
  EnvironmentPrepareCommandSchema,
  NetworkSpecSchema,
  WORKSPACE_CONTRACT_VERSION,
} from "@ecf/contracts";
import { GateRuntime, HostCommandExecutor } from "@ecf/network";
import { OciGatedRuntime, ociGatedContainerNames } from "../src/oci-gated-runtime.ts";
import { EnvironmentRunner, ownerWorkspacePath } from "../src/environment-runner.ts";
import type { EnvironmentAgentTransport } from "../src/environment-runner.ts";
import { MemStorage } from "./helpers.ts";
import type {
  EnvironmentAgentCommand,
  EnvironmentAgentPollRequest,
  EnvironmentAgentResult,
  EnvironmentAgentResultAck,
  EnvironmentExecuteCommand,
  EnvironmentPrepareCommand,
} from "../../contracts/src/environment-command.ts";

// ---------------------------------------------------------------------------
// Environment gate (truthful NOT_RUN outside the authorized tuple)
// ---------------------------------------------------------------------------

describe.skipIf(
  !(
    process.env.RUNX_ENV003_WSL_ROOT === "1" &&
    process.env.RUNX_ENV003_DOCKER === "1" &&
    process.env.RUNX_ENV003_NFT === "1" &&
    !!process.env.ECF_GATED_OCI_HOLDER_IMAGE
  ),
)("ENV003-P5-REAL tuple (WSL Ubuntu root, docker+nft, real EnvironmentRunner × OciGatedRuntime)", () => {
  const EXEC = new HostCommandExecutor({ defaultTimeoutMs: 15_000 });
  const PLATFORM = process.arch === "x64" ? "linux/amd64" : `linux/${process.arch}`;
  /** Recorded NET001 tuple holder/workload image identity (pulled in preflight). */
  const BUSYBOX_DIGEST = "sha256:bdf57e528e45e4433820e045b29b4597825a1c9e38353532d90a01445013f82e";
  const BUSYBOX_REF = `busybox@${BUSYBOX_DIGEST}`;
  const DNS_PROBE_NAME = "probe.ecf.internal";
  const DNS_PROBE_A = "198.51.100.10";
  /**
   * Dedicated DNS fixture address (test-owned, host-local) — the NET001
   * pattern: bound on `lo` for the suite so the responder can use port 53
   * without the wildcard (0.0.0.0:53 collides with the WSL dnsTunneling
   * relay at 10.255.255.254:53 on the authorized tuple host).
   */
  const DNS_FIXTURE_IP = "10.220.53.1";
  const DNS_FIXTURE_CIDR = `${DNS_FIXTURE_IP}/32`;
  const RUN = `env003r${Date.now().toString(36)}`;
  const LABEL_OWNER_KIND = "label=ecf.net001.owner-kind=environment";

  // ------------------------------------------------------------- fixtures

  let dns: { close(): void } | undefined;
  let scratchRoot: string | undefined;
  let seq = 200;
  function nextSeq(): number {
    seq += 1;
    if (seq > 250) throw new Error("gate intent seq exhausted");
    return seq;
  }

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

  // ustar writer for the seeded workspace source (same shape as the K6 unit
  // fixtures; the runner decodes+CHK001-validates before materializing).
  function tarField(block: Buffer, offset: number, length: number, value: string): void {
    block.write(value, offset, Math.min(length, Buffer.byteLength(value)), "ascii");
  }
  function tarOctal(block: Buffer, offset: number, length: number, value: number): void {
    const text = value.toString(8).padStart(length - 1, "0").slice(-(length - 1));
    tarField(block, offset, length, `${text}\0`);
  }
  function tarMember(input: { name: string; type?: string; data?: Uint8Array; mode?: number }): Uint8Array {
    const data = input.data ?? new Uint8Array();
    const block = Buffer.alloc(512);
    tarField(block, 0, 100, input.name);
    tarOctal(block, 100, 8, input.mode ?? 0o644);
    tarOctal(block, 108, 8, 0);
    tarOctal(block, 116, 8, 0);
    tarOctal(block, 124, 12, data.byteLength);
    tarOctal(block, 136, 12, 0);
    block.fill(0x20, 148, 156);
    tarField(block, 156, 1, input.type ?? "0");
    tarField(block, 257, 6, "ustar\0");
    tarField(block, 263, 2, "00");
    let checksum = 0;
    for (const byte of block) checksum += byte;
    tarField(block, 148, 8, `${checksum.toString(8).padStart(6, "0").slice(-6)}\0 `);
    const padding = Buffer.alloc(Math.ceil(data.byteLength / 512) * 512);
    Buffer.from(data).copy(padding);
    return Buffer.concat([block, padding]);
  }

  // ------------------------------------------------------- real machinery

  function makeAdapter(): OciGatedRuntime {
    return new OciGatedRuntime({
      executor: EXEC,
      holderImage: process.env.ECF_GATED_OCI_HOLDER_IMAGE as string,
      gateRuntimeFactory: () =>
        new GateRuntime({
          executor: EXEC,
          dnsProbe: { name: DNS_PROBE_NAME, expectA: DNS_PROBE_A },
        }),
      warn: () => {},
    });
  }

  class QueueTransport implements EnvironmentAgentTransport {
    readonly requests: EnvironmentAgentPollRequest[] = [];
    readonly results: EnvironmentAgentResult[] = [];
    readonly queue: EnvironmentAgentCommand[];
    constructor(commands: EnvironmentAgentCommand[]) {
      this.queue = [...commands];
    }
    async poll(request: EnvironmentAgentPollRequest): Promise<EnvironmentAgentCommand | null> {
      this.requests.push(request);
      return this.queue.shift() ?? null;
    }
    async result(result: EnvironmentAgentResult): Promise<EnvironmentAgentResultAck> {
      this.results.push(result);
      return { ack: true, disposition: "accepted", reason: null };
    }
  }

  function requirement(platform: string) {
    return {
      protocol: "runx-environment" as const,
      protocol_version: "1" as const,
      workspace_contract_version: WORKSPACE_CONTRACT_VERSION,
      checkpoint_contract_version: CHK001_CONTRACT_VERSION,
      platform,
      network_enforcer: "n001-netns-nft" as const,
      oci_runtime: "net001-gated-oci" as const,
    };
  }

  function network() {
    return NetworkSpecSchema.parse({ egress_class: "none", allowlist: [], budget_action: "deny" });
  }

  function intentFor(seq: number) {
    return {
      topology: {
        seq,
        resolverIps: [DNS_FIXTURE_IP],
        proxyEndpoints: [],
        internalCidrs: [],
        metadataEndpoints: [],
      },
      enforcer: {
        enforcerId: "ecf-enf-env003-real",
        enforcerRevision: "net001-r1",
        heartbeatTimeoutMs: 3000,
      },
    };
  }

  interface OwnerIdentity {
    env_id: string;
    generation: number;
    owner_id: string;
    allocation: { kind: "fixed_pool"; allocation_id: string };
  }

  function ownerIdentity(tag: string): OwnerIdentity {
    return {
      env_id: `${RUN}-${tag}`,
      generation: 1,
      owner_id: `${RUN}-${tag}-owner`,
      allocation: { kind: "fixed_pool", allocation_id: `${RUN}-${tag}-alloc` },
    };
  }

  function revisionFor(source: EnvironmentPrepareCommand["revision"]["source"]) {
    return {
      revision_id: `rev-${RUN}`,
      repository: "busybox",
      manifest_digest: BUSYBOX_DIGEST,
      platform: PLATFORM,
      source,
    };
  }

  function prepareCommand(
    incarnation: string,
    owner: OwnerIdentity,
    source: EnvironmentPrepareCommand["revision"]["source"],
  ): EnvironmentPrepareCommand {
    return EnvironmentPrepareCommandSchema.parse({
      command_kind: "prepare",
      command_id: `cmd-prepare-${owner.env_id}`,
      env_id: owner.env_id,
      generation: owner.generation,
      owner_id: owner.owner_id,
      agent_incarnation_id: incarnation,
      op_id: `op-create-${owner.env_id}`,
      execution_id: `exec-create-${owner.env_id}`,
      allocation: owner.allocation,
      required_capability: requirement(PLATFORM),
      revision: revisionFor(source),
      network: network(),
      gate: intentFor(nextSeq()),
      node_id: "node-env003-real",
      enforcer_id: "ecf-enf-env003-real",
    });
  }

  function executeCommand(
    incarnation: string,
    owner: OwnerIdentity,
    tag: string,
    script: string,
    timeoutSeconds = 90,
  ): EnvironmentExecuteCommand {
    return EnvironmentExecuteCommandSchema.parse({
      command_kind: "execute",
      command_id: `cmd-execute-${owner.env_id}-${tag}`,
      env_id: owner.env_id,
      generation: owner.generation,
      owner_id: owner.owner_id,
      agent_incarnation_id: incarnation,
      op_id: `op-exec-${owner.env_id}-${tag}`,
      execution_id: `exec-run-${owner.env_id}-${tag}`,
      allocation: owner.allocation,
      required_capability: requirement(PLATFORM),
      revision: revisionFor({ kind: "prebuilt" }),
      network: network(),
      gate: intentFor(nextSeq()),
      execution: {
        command: ["sh", "-c", script],
        timeout_seconds: timeoutSeconds,
        side_effects: "none",
        env: {},
        workdir: null,
      },
    });
  }

  function makeRunner(owner: OwnerIdentity, storage: MemStorage) {
    const transport = new QueueTransport([]);
    const runner = new EnvironmentRunner({
      agentId: `agent-env003-real-${owner.env_id}`,
      agentEpoch: 1,
      transport,
      oci: makeAdapter(),
      storage,
      workspaceBase: path.join(scratchRoot as string, `${owner.env_id}-ws`),
      pollIntervalMs: 250,
      warn: () => {},
    });
    return { transport, runner };
  }

  // exact-Environment-owner container discovery (never a broad scan)
  async function containersByOwner(envId: string): Promise<string[]> {
    const r = await EXEC.exec([
      "docker", "ps", "-aq",
      "--filter", LABEL_OWNER_KIND,
      "--filter", `label=ecf.net001.env-id=${envId}`,
    ]);
    if (r.code !== 0) return [];
    return r.stdout.split("\n").map((s) => s.trim()).filter((s) => s !== "");
  }

  async function dockerInspect(name: string): Promise<Record<string, unknown> | null> {
    const r = await EXEC.exec(["docker", "inspect", name]);
    if (r.code !== 0) return null;
    try {
      const arr = JSON.parse(r.stdout) as Array<Record<string, unknown>>;
      return arr.length === 1 ? (arr[0] ?? null) : null;
    } catch {
      return null;
    }
  }

  function labelsOf(inspect: Record<string, unknown> | null): Record<string, string> {
    const config = inspect?.Config as { Labels?: Record<string, string> } | undefined;
    return config?.Labels ?? {};
  }

  async function hostNetnsInode(): Promise<string> {
    const r = await EXEC.exec(["readlink", "/proc/self/ns/net"]);
    expect(r.code).toBe(0);
    return r.stdout.trim();
  }

  /** (d) independent post-run count: nothing Environment-owned remains. */
  async function expectCountedTrueIdle(envId: string): Promise<void> {
    expect(await containersByOwner(envId)).toEqual([]);
    const netns = await EXEC.exec(["ip", "netns", "list"]);
    expect(netns.stdout).not.toContain(envId);
    const tables = await EXEC.exec(["nft", "-a", "list", "tables"]);
    expect(tables.stdout).not.toContain("ecf_job");
    const links = await EXEC.exec(["ip", "-o", "link", "show"]);
    expect(links.stdout).not.toContain("ecf");
  }

  // exact-name cleanup ledger (best-effort; each test registers its owner)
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
  function registerSweep(envId: string): void {
    pending.push(async () => {
      for (const id of await containersByOwner(envId)) {
        await EXEC.exec(["docker", "rm", "-f", id]);
      }
    });
  }

  // --------------------------------------------------------------- suite

  beforeAll(async () => {
    // AC1 tuple probes on the executing host
    const uid = await EXEC.exec(["id", "-u"]);
    expect(uid.code).toBe(0);
    expect(uid.stdout.trim()).toBe("0");
    const uname = await EXEC.exec(["uname", "-s"]);
    expect(uname.code).toBe(0);
    expect(uname.stdout.trim()).toBe("Linux");
    expect((await EXEC.exec(["docker", "version"]).then((r) => r.code))).toBe(0);
    expect((await EXEC.exec(["nft", "--version"]).then((r) => r.code))).toBe(0);
    // TMPDIR must be a PRIVATE ext4 directory (WSL /tmp is tmpfs)
    const tmpdir = process.env.TMPDIR;
    if (tmpdir == null || tmpdir === "") {
      throw new Error("TMPDIR must point at a private ext4 directory for this tuple");
    }
    const fstype = await EXEC.exec(["findmnt", "-T", tmpdir, "-no", "FSTYPE"]);
    expect(fstype.code).toBe(0);
    expect(fstype.stdout.trim()).toBe("ext4");
    for (const bin of ["nsenter", "ip", "readlink"]) {
      if ((await EXEC.exec(["sh", "-c", `command -v ${bin}`])).code !== 0) {
        throw new Error(`tuple host missing ${bin}`);
      }
    }
    // pinned holder/workload image present by digest (pull is a no-op then)
    const pull = await EXEC.exec(["docker", "pull", BUSYBOX_REF], { timeoutMs: 300_000 });
    if (pull.code !== 0) throw new Error(`docker pull ${BUSYBOX_REF} failed: ${pull.stderr.slice(0, 300)}`);
    // dedicated DNS fixture address on lo (idempotent: drop leftovers first)
    await EXEC.exec(["ip", "addr", "del", DNS_FIXTURE_CIDR, "dev", "lo"]);
    const addr = await EXEC.exec(["ip", "addr", "add", DNS_FIXTURE_CIDR, "dev", "lo"]);
    if (addr.code !== 0) throw new Error(`fixture address add failed: ${addr.stderr.slice(0, 300)}`);
    dns = await startDnsServer();
    // private ext4 scratch for the Environment owner workspace roots
    scratchRoot = await mkdtemp(path.join(tmpdir, "env003-real-"));
  }, 360_000);

  afterAll(async () => {
    dns?.close();
    await EXEC.exec(["ip", "addr", "del", DNS_FIXTURE_CIDR, "dev", "lo"]);
    if (scratchRoot != null) await rm(scratchRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  // ------------------------------------------------------- (a)+(b)+(d)+(e)

  it("ENV003-P5-REAL prepare/execute: seeded workspace with digest-equal facts, gated netns run, counted true idle, no release capability", async () => {
    const owner = ownerIdentity("main");
    registerSweep(owner.env_id);
    const storage = new MemStorage();
    // dockerfile-backed revision: real RT003 seam read + hash verify + CHK001
    // decode + materialization inside the runner's owner Workspace Root
    const seed = Buffer.from(`env003-real-tuple seed ${RUN}\n`, "utf8");
    const contextRef = `contexts/${RUN}-main.tar`;
    const archive = Buffer.concat([
      Buffer.from(tarMember({ name: "seed/", type: "5", mode: 0o755 })),
      Buffer.from(tarMember({ name: "seed/hello.txt", data: seed, mode: 0o644 })),
      Buffer.alloc(1024),
    ]);
    storage.objects.set(contextRef, archive);
    const source = {
      kind: "dockerfile" as const,
      context_ref: contextRef,
      context_hash: `sha256:${createHash("sha256").update(archive).digest("hex")}`,
    };

    const { transport, runner } = makeRunner(owner, storage);
    const prepare = prepareCommand(runner.incarnationId, owner, source);
    const execute = executeCommand(
      runner.incarnationId,
      owner,
      "main",
      `cat /workspace/seed/hello.txt; echo netns=$(readlink /proc/self/ns/net); nslookup ${DNS_PROBE_NAME}`,
    );
    transport.queue.push(prepare, execute);

    await runner.runOnce(); // consumes prepare
    await runner.runOnce(); // consumes execute
    expect(transport.queue).toEqual([]);
    expect(transport.requests).toHaveLength(2);
    for (const request of transport.requests) {
      expect(request.agent_incarnation_id).toBe(runner.incarnationId);
      expect(request.capability.tuples).toContainEqual({
        platform: PLATFORM,
        network_enforcer: "n001-netns-nft",
        oci_runtime: "net001-gated-oci",
      });
    }
    expect(transport.results).toHaveLength(2);
    const prepareResult = transport.results[0];
    const executeResult = transport.results[1];
    if (prepareResult == null || executeResult == null) {
      throw new Error(`missing command results: ${JSON.stringify(transport.results).slice(0, 400)}`);
    }

    // (a) prepare: TERMINAL true idle + facts whose actual_digest equals the
    // command revision digest + the workspace really materialized on the host
    expect(prepareResult.command_kind).toBe("prepare");
    expect(prepareResult.status).toBe("TERMINAL");
    if (prepareResult.command_kind !== "prepare" || prepareResult.status !== "TERMINAL") {
      throw new Error(`prepare did not reach TERMINAL: ${JSON.stringify(prepareResult).slice(0, 400)}`);
    }
    expect(prepareResult.idle).toEqual({
      owned_descendants_reaped: true,
      owned_container_reaped: true,
      gate_torn_down: true,
    });
    expect(prepareResult.prepare.actual_digest).toBe(BUSYBOX_DIGEST);
    expect(prepareResult.prepare.actual_digest).toBe(prepare.revision.manifest_digest);
    expect(prepareResult.prepare.node_id).toBe("node-env003-real");
    expect(prepareResult.prepare.enforcer_id).toBe("ecf-enf-env003-real");
    expect(prepareResult.prepare.materialization_id).not.toBe("");
    expect(prepareResult.prepare.workspace_instance).not.toBe("");
    const workspaceRoot = ownerWorkspacePath(path.join(scratchRoot as string, `${owner.env_id}-ws`), prepare);
    const rootStat = await stat(workspaceRoot);
    expect(rootStat.isDirectory()).toBe(true);
    expect(rootStat.mode & 0o777).toBe(0o700);
    expect(await readFile(path.join(workspaceRoot, "seed/hello.txt"), "utf8")).toBe(
      `env003-real-tuple seed ${RUN}\n`,
    );

    // (b) execute: TERMINAL inside the gated holder netns — the seeded
    // workspace is visible at /workspace, the netns inode differs from the
    // host, and the nft gate lets ONLY the dedicated fixture resolver answer
    expect(executeResult.command_kind).toBe("execute");
    expect(executeResult.status).toBe("TERMINAL");
    if (executeResult.command_kind !== "execute" || executeResult.status !== "TERMINAL") {
      throw new Error(`execute did not reach TERMINAL: ${JSON.stringify(executeResult).slice(0, 400)}`);
    }
    expect(executeResult.idle).toEqual({
      owned_descendants_reaped: true,
      owned_container_reaped: true,
      gate_torn_down: true,
    });
    expect(executeResult.outcome.exit_code).toBe(0);
    const stdout = storage.text(executeResult.outcome.stdout_ref ?? "");
    expect(stdout).toContain(`env003-real-tuple seed ${RUN}`);
    const guestNetns = /netns=(net:\[\d+\])/.exec(stdout ?? "")?.[1];
    expect(guestNetns).toBeDefined();
    expect(guestNetns).not.toBe(await hostNetnsInode());
    expect(stdout).toContain(DNS_PROBE_A);

    // (d) teardown reached true idle — counted independently, post-runner
    await expectCountedTrueIdle(owner.env_id);

    // (e) no allocation-release capability: only the two command results were
    // delivered, and the runner surface exposes no release/dealloc operation
    expect(transport.results.map((r) => r.command_kind)).toEqual(["prepare", "execute"]);
    const runnerMethods = Object.getOwnPropertyNames(EnvironmentRunner.prototype);
    expect(runnerMethods.filter((m) => /releas|dealloc|unwinding|free.*alloc|alloc.*free/i.test(m))).toEqual([]);
  }, 300_000);

  // ------------------------------------------------------------- (b) labels

  it("ENV003-P5-REAL execute workload carries the Environment ownership labels and runs in the holder netns with the installed gate table", async () => {
    const owner = ownerIdentity("labels");
    registerSweep(owner.env_id);
    const storage = new MemStorage();
    const { transport, runner } = makeRunner(owner, storage);
    // execute requires the owner Workspace Root prepared by THIS owner
    transport.queue.push(prepareCommand(runner.incarnationId, owner, { kind: "prebuilt" }));
    await runner.runOnce();
    const execute = executeCommand(
      runner.incarnationId,
      owner,
      "labels",
      "sleep 8; echo netns=$(readlink /proc/self/ns/net)",
      60,
    );
    transport.queue.push(execute);
    const runPromise = runner.runOnce();

    // mid-flight: discover by the EXACT deterministic Environment owner names
    const names = ociGatedContainerNames({
      kind: "environment",
      envId: owner.env_id,
      ownerId: owner.owner_id,
      generation: owner.generation,
    });
    const deadline = Date.now() + 30_000;
    let workload: Record<string, unknown> | null = null;
    while (Date.now() < deadline) {
      workload = await dockerInspect(names.workload);
      const state = workload?.State as { Running?: boolean } | undefined;
      if (state?.Running === true) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const holder = await dockerInspect(names.holder);
    expect(holder).not.toBeNull();
    expect(workload?.State as { Running?: boolean } | undefined).toMatchObject({ Running: true });

    // Environment ownership labels/fence on BOTH owned containers
    for (const inspect of [holder, workload]) {
      const labels = labelsOf(inspect);
      expect(labels["ecf.net001.managed"]).toBe("true");
      expect(labels["ecf.net001.owner-kind"]).toBe("environment");
      expect(labels["ecf.net001.env-id"]).toBe(owner.env_id);
      expect(labels["ecf.net001.owner-id"]).toBe(owner.owner_id);
      expect(labels["ecf.net001.generation"]).toBe("1");
    }
    expect(labelsOf(holder)["ecf.net001.role"]).toBe("holder");
    expect(labelsOf(workload)["ecf.net001.role"]).toBe("workload");

    // the holder netns is a real separate namespace with the NET001 gate
    // ruleset installed inside it (consumed, not reimplemented)
    const holderPid = String((holder?.State as { Pid?: number } | undefined)?.Pid);
    expect(Number(holderPid)).toBeGreaterThan(0);
    const holderNetns = await EXEC.exec(["nsenter", "-t", holderPid, "-n", "readlink", "/proc/self/ns/net"]);
    expect(holderNetns.code).toBe(0);
    expect(holderNetns.stdout.trim()).not.toBe(await hostNetnsInode());
    const gateTables = await EXEC.exec(["nsenter", "-t", holderPid, "-n", "nft", "-a", "list", "tables"]);
    expect(gateTables.code).toBe(0);
    expect(gateTables.stdout).toContain("ecf_job");

    await runPromise;
    expect(transport.results).toHaveLength(2);
    const result = transport.results[1];
    if (result == null || result.command_kind !== "execute" || result.status !== "TERMINAL") {
      throw new Error(`labels execute did not reach TERMINAL: ${JSON.stringify(result).slice(0, 400)}`);
    }
    expect(result.command_kind).toBe("execute");
    expect(result.status).toBe("TERMINAL");
    const stdout = storage.text(result.outcome.stdout_ref ?? "");
    expect(stdout).toContain(holderNetns.stdout.trim()); // workload shared the holder netns
    await expectCountedTrueIdle(owner.env_id);
  }, 240_000);

  // ------------------------------------------------------------ (c) refusals

  it("ENV003-P5-REAL fencing: a stale-incarnation command is rejected and a foreign-owner command never executes", async () => {
    const owner = ownerIdentity("fence");
    registerSweep(owner.env_id);
    const storage = new MemStorage();
    const { transport, runner } = makeRunner(owner, storage);

    // stale incarnation: the runner refuses BEFORE any side effect and posts
    // no result for the foreign command
    const stale = prepareCommand("stale-incarnation-not-current", owner, { kind: "prebuilt" });
    transport.queue.push(stale);
    await expect(runner.runOnce()).rejects.toThrow(/different incarnation/);
    expect(transport.results).toEqual([]);
    expect(await containersByOwner(owner.env_id)).toEqual([]);

    // foreign owner: same current incarnation but a different env/owner
    // envelope — no owner Workspace Root exists for it, so the command is
    // refused as AMBIGUOUS without any container ever being created
    const foreign = executeCommand(
      runner.incarnationId,
      { ...owner, env_id: `${RUN}-foreign`, owner_id: `${RUN}-foreign-owner`, allocation: { kind: "fixed_pool", allocation_id: `${RUN}-foreign-alloc` } },
      "fence",
      "echo should-never-run",
      30,
    );
    registerSweep(`${RUN}-foreign`);
    transport.queue.push(foreign);
    await runner.runOnce();
    expect(transport.results).toHaveLength(1);
    const foreignResult = transport.results[0];
    if (foreignResult == null || foreignResult.command_kind !== "execute" || foreignResult.status !== "AMBIGUOUS") {
      throw new Error(`foreign-owner command was not refused: ${JSON.stringify(foreignResult).slice(0, 400)}`);
    }
    expect(foreignResult.command_kind).toBe("execute");
    expect(foreignResult.status).toBe("AMBIGUOUS");
    expect(foreignResult.outcome?.exit_code).toBeNull();
    expect(foreignResult.reason).toMatch(/teardown handle|Workspace Root/i);
    expect(await containersByOwner(`${RUN}-foreign`)).toEqual([]);
    expect(await containersByOwner(owner.env_id)).toEqual([]);
  }, 120_000);

  // ------------------------------------------------- (f) ENV003-F07 no-replay

  it("ENV003-P5-REAL ENV003-F07 no-replay: a redelivered completed command never re-executes and its result is never resubmitted", async () => {
    const owner = ownerIdentity("noreplay");
    registerSweep(owner.env_id);
    const storage = new MemStorage();
    const { transport, runner } = makeRunner(owner, storage);
    transport.queue.push(prepareCommand(runner.incarnationId, owner, { kind: "prebuilt" }));
    await runner.runOnce(); // prepare materializes the owner Workspace Root
    const execute = executeCommand(
      runner.incarnationId,
      owner,
      "noreplay",
      `echo noreplay-${RUN}; echo netns=$(readlink /proc/self/ns/net)`,
      60,
    );
    // the second copy models the control-plane redelivery of an already-
    // answered command (the R1 F1 replay window) on the REAL gated runtime
    transport.queue.push(execute, execute);
    await runner.runOnce(); // executes exactly once and submits the terminal result
    await runner.runOnce(); // redelivery → bounded duplicate-delivery observation only
    expect(transport.queue).toEqual([]);
    const executeResults = transport.results.filter((result) => result.command_id === execute.command_id);
    expect(executeResults).toHaveLength(1);
    if (executeResults[0]?.status !== "TERMINAL") {
      throw new Error(`no-replay execute did not reach TERMINAL: ${JSON.stringify(executeResults[0]).slice(0, 400)}`);
    }
    expect(runner.listDuplicateDeliveries().map((entry) => entry.command_id)).toEqual([execute.command_id]);
    expect(runner.submittedResult(execute.command_id)?.status).toBe("TERMINAL");
    expect(runner.submittedResult(`cmd-never-delivered-${RUN}`)).toBeNull();
    await expectCountedTrueIdle(owner.env_id);
  }, 240_000);
});

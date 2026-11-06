/**
 * INT001 Critical Journey fixtures (INT-U3/U4, INT-X3/X4/X5) — LOCAL,
 * deterministic, no cloud, no external network (CONVENTIONS rule 7).
 *
 * What these journeys prove (composition only — real-kernel netns truth stays
 * F1-I1/E3/VAL001-class):
 *   J1  CP start (D003 file-backed, single-active) -> admin bootstrap (S001)
 *       -> pool node + node-agent registration -> job submission -> CP builds
 *       the DETERMINISTIC gate intent -> gated agent (REAL GateRuntime +
 *       ProvisionedGateBoundary over a scripted fake kernel) admits -> job
 *       runs to Completed -> verified teardown -> binding stale; the agent-
 *       compiled policy_revision EQUALS the CP-persisted binding revision
 *       (one authoritative gate config path, both ends derive the same
 *       enforcement identity); then the stop/restart cycle reopens the same
 *       D003 store (binding + D002 active pin recovered), refuses a second
 *       active CP while live (X4), refuses a duplicate node-image payload,
 *       and an admin restarted on its existing DB boots without a bootstrap
 *       password (S001 restart-after-init).
 *   J2  CP stop/restart with an ACTIVE assignment: agent heartbeats fail
 *       during the outage (loop survives), the reopened store recovers the
 *       job + exactly ONE assignment row, and the reconciled agent is NOT
 *       redelivered the running job (no duplicate enforcement).
 *   J3  Admin bootstrap fail-closed (X5): fresh DB without an explicit
 *       bootstrap secret refuses to construct the server at all (S001 — no
 *       listener, no fallback credential); with a secret it bootstraps and
 *       the secret never appears in the login page.
 *
 * Fakes and their honest limits: the job gate speaks to a VENDORED copy of
 * @ecf/network's scripted FakeKernel (packages/network test helper; re-pointed
 * at the published APIs because test helpers are not a package's public
 * contract). The netns confinement of the launched process is MODELED by
 * stripping the `ip netns exec` prefix; the provisioning seam is a
 * pre-converged fake host. Everything else on the journey (HTTP API, gateway,
 * store, scheduler, admin server, agent loop, runner) is real production code.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { EcfError, isTerminalJobState } from "@ecf/contracts";
import type { JobState, NetworkSpec } from "@ecf/contracts";
import { compileEgressPolicy } from "@ecf/contracts";
import { SqliteSingleActiveError } from "@ecf/control-plane";
import { GateRuntime, compileJobGate } from "@ecf/network";
import {
  AgentLoop,
  HostNetworkProvisioner,
  HttpControlPlaneClient,
  JobRunner,
  LocalReaper,
  ProcessRuntime,
  ProductionGateBoundary,
  ProvisionedGateBoundary,
} from "@ecf/node-agent";
import type { AgentConfig, JobGateBoundary, RunOptions, RunResult } from "@ecf/node-agent";
import { createAdminServer } from "@ecf/admin";
import { createAgentConfig } from "../src/agent-config.ts";
import { CliConfigSchema } from "../src/config.ts";
import { buildSystem } from "../src/compose.ts";
import type { System } from "../src/compose.ts";
import { CpClient } from "../src/http-client.ts";
import { logFixingFetch } from "../src/workarounds.ts";
import {
  DNS_PROBE,
  FakeKernel,
  syntheticLive,
} from "./fixtures/gate-fake-kernel.ts";

// ---------------------------------------------------------------------------
// Shared identity (the ONE authoritative configuration path for the journeys)
// ---------------------------------------------------------------------------

const ADMIN_TOKEN = "int001-admin-token";
const AGENT_SECRET = "int001-agent-secret";
const NODE_ID = "int001-node";
const BOOTSTRAP_PASSWORD = "int001-bootstrap-secret-9c2f";

/** CP-side gate intent template (control-plane GateConfig shape). */
const GATE_CONFIG = {
  resolverIps: ["10.0.0.3"],
  // registries class requires >=1 scoped proxy endpoint (N001); the fake
  // kernel answers its TCP readiness probe (local reachability model only).
  proxyEndpoints: [{ ip: "10.0.0.7", port: 13128 }],
  internalCidrs: ["10.0.0.0/8"],
  metadataEndpoints: [],
  enforcerId: "ecf-enf-int001",
  enforcerRevision: "int001-r1",
  heartbeatTimeoutMs: 10_000,
};

/** EXACT spec.network both ends compile (schema-parsed shape, no budget). */
const NETWORK_SPEC: NetworkSpec = {
  egress_class: "registries",
  allowlist: [],
  budget_action: "deny",
};

const NODE_REVISION = {
  revision_id: "ni-int001",
  created_at: "2026-10-01T00:00:00.000Z",
  build_source: "int001-journey",
  kernel: "",
  container_runtime: "",
  node_agent_version: "",
  system_disk_gib: 5,
  images: [{ provider: "fake", region: "fake-east", image_id: "m-int001" }],
  hot_layers: [],
  notes: "",
};

function systemConfig(dbPath: string, storageRoot: string) {
  return CliConfigSchema.parse({
    deployment: "int001",
    homeRegion: "fake-east",
    agentSecret: AGENT_SECRET,
    adminToken: ADMIN_TOKEN,
    dbPath,
    nodeImages: [NODE_REVISION],
    activeNodeImageRevision: NODE_REVISION.revision_id,
    storage: { scheme: "fs", root: storageRoot },
    providers: { fake: true },
    listen: { host: "127.0.0.1", port: 0 },
    tuning: {
      intervals: { schedulerMs: 200, renewMs: 2_000, observeMs: 1_000, sweeperMs: 60_000, poolMs: 60_000, catalogMs: 600_000 },
      heartbeatIntervalSeconds: 1,
    },
  });
}

async function startSystem(
  dbPath: string,
  storageRoot: string,
  gate: Record<string, unknown> | null,
): Promise<{ system: System; cpUrl: string }> {
  const system = buildSystem(systemConfig(dbPath, storageRoot), {
    dev: true,
    env: {},
    controlPlane: gate === null ? {} : { gate },
  });
  await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
  system.cp.start();
  const addr = system.cp.api.server.address();
  if (typeof addr !== "object" || addr === null) throw new Error("control plane did not bind");
  return { system, cpUrl: `http://127.0.0.1:${(addr as AddressInfo).port}` };
}

async function pollUntil<T>(
  fn: () => Promise<T> | T,
  pred: (v: T) => boolean,
  timeoutMs: number,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!pred(last)) {
    if (Date.now() >= deadline) throw new Error(`pollUntil timeout (last=${JSON.stringify(last)})`);
    await new Promise((r) => setTimeout(r, intervalMs));
    last = await fn();
  }
  return last;
}

/** Job spec shaped like the e2e vertical slice, with a sentinel-hold option. */
function jobSpec(idempotencyKey: string, opts: { holdUntil?: string } = {}): Record<string, unknown> {
  const script = opts.holdUntil
    ? `const fs=require('node:fs');` +
      `const t=setInterval(()=>{if(fs.existsSync(process.env.ECF_SENTINEL)){clearInterval(t);` +
      `fs.mkdirSync('ecf-artifacts',{recursive:true});` +
      `fs.writeFileSync('ecf-artifacts/x.txt','held-ok');` +
      `console.log('HELD-MARKER');process.exit(0)}},50);`
    : // 800ms hold in Running so the journey can observe the live binding
      `setTimeout(()=>{const fs=require('node:fs');` +
      `fs.mkdirSync('ecf-artifacts',{recursive:true});` +
      `fs.writeFileSync('ecf-artifacts/hello.txt','int001-ok');` +
      `console.log('INT001-J1-MARKER');},800);`;
  return {
    job: { idempotency_key: idempotencyKey, tenant: "default", source: "generic" },
    compute: {
      cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, arch: "x86_64",
      interruptible: true, max_seconds: 120, isolation: "vm_or_trusted_pool",
      regions: [], capabilities: [], billing: ["spot", "on_demand"],
    },
    runtime: { image: "registry.local/int001/node", digest: `sha256:${"a".repeat(64)}` },
    storage: {},
    network: NETWORK_SPEC,
    execution: {
      command: ["node", "-e", script],
      timeout_seconds: 60,
      side_effects: "none",
      env: opts.holdUntil ? { ECF_SENTINEL: opts.holdUntil } : {},
    },
  };
}

/**
 * Models the kernel-executed confinement locally: the `ip netns exec` prefix
 * consumed by the real kernel on a worker is stripped; the rest runs on this
 * host. (Confinement semantics are F3/F1/E3-proven on real kernels.)
 */
class StripNetnsRuntime extends ProcessRuntime {
  override run(opts: RunOptions): Promise<RunResult> {
    const command =
      opts.command[0] === "ip" && opts.command[1] === "netns" && opts.command[2] === "exec"
        ? opts.command.slice(4)
        : opts.command;
    return super.run({ ...opts, command });
  }
}

/** An ALREADY-CONVERGED host for the provisioner's per-prepare detection. */
class ConvergedHostExecutor {
  exec(argv: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    if (argv[0] === "sysctl" && argv[1] === "-n" && argv[2] === "net.ipv4.ip_forward") {
      return Promise.resolve({ code: 0, stdout: "1\n", stderr: "" });
    }
    if (argv[0] === "nft" && argv[1] === "-j") {
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          nftables: [
            { metainfo: {} },
            { table: { family: "ip", name: "ecf_nat" } },
            { rule: {
                family: "ip", table: "ecf_nat", chain: "postrouting", handle: 1,
                comment: "ecf:job-nat",
                expr: [
                  { match: { op: "==", left: { payload: { protocol: "ip", field: "saddr" } }, right: { prefix: { addr: "10.221.0.0", len: 16 } } } },
                  { match: { op: "!=", left: { payload: { protocol: "meta", field: "oifname" } }, right: "lo" } },
                  { masquerade: null },
                ],
              } },
          ],
        }),
        stderr: "",
      });
    }
    return Promise.resolve({ code: 127, stdout: "", stderr: `journey fake host: unexpected ${argv.join(" ")}` });
  }
}

function agentConfigFor(cpUrl: string, token: string, workDir: string): AgentConfig {
  return createAgentConfig({
    control_plane_url: cpUrl,
    agent_token: token,
    agent_id: "int001-agent",
    role: "pool",
    epoch: 1,
    lease_id: NODE_ID,
    heartbeat_interval_seconds: 1,
    heartbeat_jitter_seconds: 0,
    missed_heartbeat_limit: 120,
    work_dir: workDir,
    runtime_backend: "process",
    internal_cidrs: [],
    log_flush_ms: 50,
    log_chunk_max_bytes: 4096,
  });
}

/**
 * The production gate composition under test (fake kernel + fake host). The
 * wrapper reproduces the DETERMINISTIC compile from the DELIVERED gate intent
 * (the actual assignment bytes on the wire) and pre-seeds the fake kernel's
 * live doc for the compiled netns — what a faithful kernel would carry —
 * before delegating to the production ProvisionedGateBoundary.
 */
function gatedBoundary(): {
  boundary: JobGateBoundary;
  admitted: string[];
  compiledFromIntent: string[];
} {
  const kernel = new FakeKernel();
  const provisioner = new HostNetworkProvisioner(new ConvergedHostExecutor());
  const inner = new ProductionGateBoundary(
    new GateRuntime({
      executor: kernel,
      dnsProbe: { name: DNS_PROBE.name, expectA: DNS_PROBE.expectA },
    }),
  );
  const provisioned = new ProvisionedGateBoundary(inner, provisioner);
  const admitted: string[] = [];
  const compiledFromIntent: string[] = [];
  const boundary: JobGateBoundary = {
    prepare: async (input) => {
      const a = input.assignment;
      if (a.gate) {
        const compiled = compileJobGate(
          {
            identity: { jobId: a.job_id, leaseId: a.lease_id, epoch: a.epoch },
            spec: a.network,
            policy: compileEgressPolicy(a.network),
            topology: a.gate.topology,
            enforcer: a.gate.enforcer,
          },
          "2026-10-01T00:00:00.000Z",
        );
        compiledFromIntent.push(compiled.policyRevision);
        kernel.setLiveDoc(compiled.binding.netnsName, syntheticLive(compiled));
      }
      const r = await provisioned.prepare(input);
      if (r.admitted) admitted.push(r.policyRevision);
      return r;
    },
  };
  return { boundary, admitted, compiledFromIntent };
}

function makeAgentLoop(
  system: System,
  cpUrl: string,
  workDir: string,
  gate?: JobGateBoundary,
): { loop: AgentLoop; runner: JobRunner; reaper: LocalReaper; warns: string[] } {
  const token = system.cp.gateway.issueToken("int001-agent", NODE_ID, 1);
  const config = agentConfigFor(cpUrl, token, workDir);
  const client = new HttpControlPlaneClient(cpUrl, token, { fetchImpl: logFixingFetch() });
  const warns: string[] = [];
  const runner = new JobRunner(client, new StripNetnsRuntime(), system.storage, null, config, {
    ...(gate ? { gate } : {}),
    networkReportIntervalMs: 60_000,
    gateMonitorIntervalMs: 500,
    warn: (m) => warns.push(m),
  });
  const reaper = new LocalReaper({
    missedHeartbeatLimit: 120,
    killJob: () => runner.abortCurrent("local reaper"),
    cleanup: async () => undefined,
    exitFn: () => undefined,
  });
  const loop = new AgentLoop(client, runner, reaper, config, {
    exitFn: () => undefined,
    random: () => 0,
    resources: () => ({ cpu_free: 4, memory_free_gib: 8, disk_free_gib: 10 }),
    warn: (m) => warns.push(`loop: ${m}`),
  });
  return { loop, runner, reaper, warns };
}

function heartbeatRequest(state: "idle" | "busy", running: string | null) {
  return {
    agent_id: "int001-agent",
    lease_id: NODE_ID,
    epoch: 1,
    role: "pool" as const,
    state,
    running_job_id: running,
    idle_since: new Date().toISOString(),
    node_image_revision: null,
    resources: { cpu_free: 4, memory_free_gib: 8, disk_free_gib: 10 },
    observed_at: new Date().toISOString(),
    agent_version: "0.1.0",
  };
}

/** light-my-house returns set-cookie as a string OR array depending on count. */
function firstCookie(headers: Record<string, unknown>): string {
  const v = headers["set-cookie"];
  const first = Array.isArray(v) ? v[0] : v;
  return typeof first === "string" ? first.split(";")[0] ?? "" : "";
}

// ---------------------------------------------------------------------------

describe("INT001 Critical Journeys", () => {
  it(
    "J1 (INT-U3/U4): CP start -> admin bootstrap -> gated assignment -> completion -> restart cycle; one authoritative gate path",
    { timeout: 120_000 },
    async () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), "ecf-int001-j1-"));
      let loop: AgentLoop | null = null;
      let system: System | null = null;
      let system2: System | null = null;
      let admin: ReturnType<typeof createAdminServer> | null = null;
      let admin2: ReturnType<typeof createAdminServer> | null = null;
      const dbPath = path.join(tmpDir, "ecf.sqlite");
      try {
        // ---- CP start (D003 single-active on a file-backed store) ----------
        const started = await startSystem(dbPath, path.join(tmpDir, "storage"), GATE_CONFIG);
        system = started.system;
        const cpUrl = started.cpUrl;
        expect(system.cp.config.gate?.enforcerId).toBe(GATE_CONFIG.enforcerId);

        // ---- admin bootstrap (S001): explicit secret, first start ---------
        const adminDb = path.join(tmpDir, "admin.sqlite");
        admin = createAdminServer({
          port: 0,
          dbPath: adminDb,
          controlPlaneUrl: cpUrl,
          controlPlaneAdminToken: ADMIN_TOKEN,
          bootstrapPassword: BOOTSTRAP_PASSWORD,
        });
        const loginPage = await admin.app.inject({ method: "GET", url: "/login" });
        expect(loginPage.statusCode).toBe(200);
        expect(loginPage.body).not.toContain(BOOTSTRAP_PASSWORD); // S001: secret never rendered
        const badLogin = await admin.app.inject({ method: "POST", url: "/login", payload: { username: "admin", password: "wrong" } });
        expect([401, 302, 403]).toContain(badLogin.statusCode);
        expect(badLogin.headers["set-cookie"] ?? []).toHaveLength(0);
        const login = await admin.app.inject({ method: "POST", url: "/login", payload: { username: "admin", password: BOOTSTRAP_PASSWORD } });
        expect(login.statusCode).toBe(302);
        const cookie = firstCookie(login.headers);
        expect(cookie.startsWith("ecf_session=")).toBe(true);
        const me = await admin.app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie } });
        expect(me.statusCode).toBe(200);
        expect(me.json()).toMatchObject({ username: "admin", role: "admin" });

        // ---- node-agent registration path ---------------------------------
        const cpAdmin = new CpClient({ baseUrl: cpUrl, token: ADMIN_TOKEN });
        const reg = await cpAdmin.registerPoolNode({
          node_id: NODE_ID,
          name: "int001 local node",
          arch: "x86_64",
          isolation: "trusted_pool",
          cpu_total: 4,
          memory_gib_total: 8,
          region: "fake-east",
        });
        expect(reg.node.node_id).toBe(NODE_ID);

        // ---- submit; scheduler places and queues the assignment ------------
        const sub = await cpAdmin.submitJob(jobSpec(`int001-j1-${Date.now()}`));
        const jobId = sub.job.job_id;
        const cpStore = system.cp.store;
        await pollUntil(
          () => cpStore.findAssignmentsForJob(jobId).length,
          (n) => n > 0, // assignment row exists (placement done, delivery pending)
          15_000,
        );

        // ---- gated agent loop (REAL GateRuntime behind the boundary) -------
        // The boundary wrapper compiles from the DELIVERED intent and pre-seeds
        // the fake kernel doc for the compiled netns, so the FIRST delivery
        // exercises install -> verify -> admit against a faithful kernel doc.
        const gated = gatedBoundary();
        const agent = makeAgentLoop(system, cpUrl, path.join(tmpDir, "agent"), gated.boundary);
        loop = agent.loop;
        await agent.loop.start();

        // ---- MID-RUN: the write-ahead binding is live and exactly one -------
        // assignment row exists (the 800ms job hold makes this deterministic).
        await pollUntil(
          async () => (await cpAdmin.getJob(jobId)).job.state,
          (s) => s === "Running",
          30_000,
        );
        const asg = cpStore.findAssignmentsForJob(jobId)[0];
        expect(asg).toBeDefined();
        expect(cpStore.findAssignmentsForJob(jobId)).toHaveLength(1);
        const binding = cpStore.getEnforcementBinding(jobId, asg?.lease_id ?? "", 1);
        expect(binding).not.toBeNull();
        expect(binding?.status).toBe("ready"); // admitted (Running implies the gate admitted)
        expect(binding?.enforcer_id).toBe(GATE_CONFIG.enforcerId);
        // INT-U4: ONE authoritative gate config path, deterministically
        // compiled on BOTH ends — the CP-persisted write-ahead binding equals
        // the agent-side compile from the delivered intent equals the revision
        // the gate actually admitted.
        expect(gated.compiledFromIntent).toEqual([binding?.policy_revision]);
        expect(gated.admitted).toEqual([binding?.policy_revision]);

        // ---- completion: verified teardown -> stale binding -----------------
        const job = await pollUntil(
          async () => (await cpAdmin.getJob(jobId)).job,
          (j) => isTerminalJobState(j.state as JobState),
          60_000,
        );
        expect(job.state, `job failed: ${job.last_error ?? "(no error)"}`).toBe("Completed");
        expect(job.result?.exit_code).toBe(0);
        const finalBinding = cpStore.getEnforcementBinding(jobId, asg?.lease_id ?? "", 1);
        expect(finalBinding?.status).toBe("stale"); // terminal -> gate released
        const logs = await cpAdmin.getLogs(jobId);
        expect(logs.logs.map((l) => l.text).join("\n")).toContain("INT001-J1-MARKER");

        // ---- stop/restart cycle -------------------------------------------
        await agent.loop.stop();
        loop = null;
        await system.cp.close();
        system = null;

        // D002 at composition level: the durable active pin survives restart;
        // config only seeds once.
        const restarted = await startSystem(dbPath, path.join(tmpDir, "storage"), GATE_CONFIG);
        system2 = restarted.system;
        const cp2 = restarted.system.cp;
        expect(cp2.nodeImages.activeRevisionId()).toBe(NODE_REVISION.revision_id);
        const recovered = cp2.store.getEnforcementBinding(
          jobId, asg?.lease_id ?? "", 1,
        );
        expect(recovered?.policy_revision).toBe(binding?.policy_revision); // recovered intact
        expect(recovered?.status).toBe("stale");

        // INT-X4 (duplicate authority): a second ACTIVE CP on the same store
        // is refused with a classified, clear error — no last-writer-wins.
        expect(() =>
          buildSystem(systemConfig(dbPath, path.join(tmpDir, "storage2")), { dev: true, env: {}, controlPlane: { gate: GATE_CONFIG } }),
        ).toThrow(SqliteSingleActiveError);

        // duplicate node-image authority: same id + different payload -> conflict
        expect(() =>
          cp2.nodeImages.register({ ...NODE_REVISION, digest: `sha256:${"b".repeat(64)}` }, false),
        ).toThrow(EcfError);

        // S001 restart-after-init: same admin DB, NO bootstrap secret -> boots
        admin2 = createAdminServer({
          port: 0,
          dbPath: adminDb,
          controlPlaneUrl: restarted.cpUrl,
          controlPlaneAdminToken: ADMIN_TOKEN,
        });
        const relogin = await admin2.app.inject({ method: "POST", url: "/login", payload: { username: "admin", password: BOOTSTRAP_PASSWORD } });
        expect(relogin.statusCode).toBe(302);
        const reCookie = firstCookie(relogin.headers);
        expect((await admin2.app.inject({ method: "GET", url: "/api/v1/me", headers: { cookie: reCookie } })).statusCode).toBe(200);

        // agent reconciles against the restarted CP with the SAME identity:
        // heartbeat acked, no duplicate assignment/binding.
        const token2 = cp2.gateway.issueToken("int001-agent", NODE_ID, 1);
        const client2 = new HttpControlPlaneClient(restarted.cpUrl, token2, { fetchImpl: logFixingFetch() });
        const hb = await client2.heartbeat(heartbeatRequest("idle", null));
        expect(hb.ack).toBe(true);
        expect(hb.assignment ?? null).toBeNull(); // job terminal -> nothing to redo
        // no duplicate enforcement: the single (job, lease, epoch) binding row
        // is unchanged and no new assignment work appears after the restart.
        expect(cp2.store.getEnforcementBinding(jobId, asg?.lease_id ?? "", 1)?.status).toBe("stale");
      } finally {
        if (loop) await loop.stop().catch(() => undefined);
        if (system) await system.cp.close().catch(() => undefined);
        if (system2) await system2.cp.close().catch(() => undefined);
        admin?.store.close();
        admin2?.store.close();
        // Windows: a just-closed sqlite handle can still briefly block the
        // dir remove — a leftover tmp dir is a hygiene note, not a failure.
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          /* leftover tmp dir accepted */
        }
      }
    },
  );

  it(
    "J2 (INT-X3): CP restart with an ACTIVE assignment — outage heartbeats fail, store recovers, no duplicate enforcement",
    { timeout: 90_000 },
    async () => {
      const tmpDir = mkdtempSync(path.join(tmpdir(), "ecf-int001-j2-"));
      let loop: AgentLoop | null = null;
      let system: System | null = null;
      let system2: System | null = null;
      const dbPath = path.join(tmpDir, "ecf.sqlite");
      const sentinel = path.join(tmpDir, "sentinel");
      try {
        // UNGATED system (X3 exercises CP/store/agent reconciliation, not the
        // gate) — the failure matrix item is about the restart cycle.
        const started = await startSystem(dbPath, path.join(tmpDir, "storage"), null);
        system = started.system;
        const cpUrl = started.cpUrl;
        const cpAdmin = new CpClient({ baseUrl: cpUrl, token: ADMIN_TOKEN });
        await cpAdmin.registerPoolNode({
          node_id: NODE_ID, name: "int001 j2 node", arch: "x86_64",
          isolation: "trusted_pool", cpu_total: 4, memory_gib_total: 8, region: "fake-east",
        });

        const agent = makeAgentLoop(system, cpUrl, path.join(tmpDir, "agent"));
        loop = agent.loop;
        await agent.loop.start();

        const sub = await cpAdmin.submitJob(jobSpec(`int001-j2-${Date.now()}`, { holdUntil: sentinel }));
        const jobId = sub.job.job_id;
        await pollUntil(
          async () => (await cpAdmin.getJob(jobId)).job.state,
          (s) => s === "Running", // ACTIVE assignment on the worker
          30_000,
        );

        // ---- CP dies mid-job; agent heartbeats fail but the loop survives --
        await system.cp.close();
        system = null;
        await pollUntil(
          () => agent.warns.some((w) => w.includes("heartbeat failed")),
          (found) => found,
          15_000,
        );
        expect(agent.runner.busy).toBe(true); // still executing locally
        expect(agent.reaper.missedHeartbeats).toBeGreaterThan(0);

        // ---- job finishes during the outage; status delivery fails honestly
        writeFileSync(sentinel, "go");
        await pollUntil(() => agent.runner.currentJobId, (id) => id === null, 30_000);
        expect(agent.runner.busy).toBe(false);

        // ---- D003 reopen: single active owner again ------------------------
        const restarted = await startSystem(dbPath, path.join(tmpDir, "storage"), null);
        system2 = restarted.system;
        const recoveredJob = (
          await new CpClient({ baseUrl: restarted.cpUrl, token: ADMIN_TOKEN }).getJob(jobId)
        ).job;
        expect(recoveredJob.state === "Running" || isTerminalJobState(recoveredJob.state as JobState)).toBe(true);
        // exactly ONE assignment row for the job — recovered, nothing
        // duplicated by the restart
        expect(system2.cp.store.findAssignmentsForJob(jobId)).toHaveLength(1);

        // agent reconciles with the SAME identity: acked, and the RUNNING job
        // is NOT redelivered (nextAssignment only re-queues while Acquiring) —
        // no duplicate enforcement.
        const token2 = system2.cp.gateway.issueToken("int001-agent", NODE_ID, 1);
        const client2 = new HttpControlPlaneClient(restarted.cpUrl, token2, { fetchImpl: logFixingFetch() });
        const hb = await client2.heartbeat(heartbeatRequest("idle", null));
        expect(hb.ack).toBe(true);
        expect(hb.assignment ?? null).toBeNull();
      } finally {
        if (loop) await loop.stop().catch(() => undefined);
        if (system) await system.cp.close().catch(() => undefined);
        if (system2) await system2.cp.close().catch(() => undefined);
        // Windows: a just-closed sqlite handle can still briefly block the
        // dir remove — a leftover tmp dir is a hygiene note, not a failure.
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          /* leftover tmp dir accepted */
        }
      }
    },
  );

  it(
    "J3 (INT-X5): admin bootstrap is fail-closed — no secret, no server; secret never rendered",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "ecf-int001-j3-"));
      let ok: ReturnType<typeof createAdminServer> | null = null;
      let restarted: ReturnType<typeof createAdminServer> | null = null;
      try {
        // Fresh DB + NO bootstrap secret -> construction fails (S001: no
        // listener can ever bind; no admin/admin fallback).
        expect(() =>
          createAdminServer({ port: 0, dbPath: path.join(dir, "fresh.sqlite"), controlPlaneUrl: "http://127.0.0.1:1" }),
        ).toThrow(/no users and no bootstrap password/i);

        // Fresh DB + explicit secret -> bootstraps; secret never in the page.
        ok = createAdminServer({
          port: 0,
          dbPath: path.join(dir, "boot.sqlite"),
          controlPlaneUrl: "http://127.0.0.1:1",
          bootstrapPassword: BOOTSTRAP_PASSWORD,
        });
        const page = await ok.app.inject({ method: "GET", url: "/login" });
        expect(page.statusCode).toBe(200);
        expect(page.body).not.toContain(BOOTSTRAP_PASSWORD);
        const login = await ok.app.inject({ method: "POST", url: "/login", payload: { username: "admin", password: BOOTSTRAP_PASSWORD } });
        expect(login.statusCode).toBe(302);

        // Restart on the SAME DB without a secret -> initialized, boots.
        restarted = createAdminServer({
          port: 0,
          dbPath: path.join(dir, "boot.sqlite"),
          controlPlaneUrl: "http://127.0.0.1:1",
        });
        expect(restarted.store.authenticate("admin", BOOTSTRAP_PASSWORD)?.role).toBe("admin");
      } finally {
        ok?.store.close();
        restarted?.store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

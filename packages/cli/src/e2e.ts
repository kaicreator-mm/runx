/**
 * runE2e — the LOCAL full-loop self-test (AC1 + AC2 vertical slice, §23/§27).
 * No cloud, no network beyond localhost. Used by both `ecf e2e` and
 * test/e2e.test.ts.
 *
 * AC1 (fixed pool): submit → fixed pool → runtime (ProcessRuntime) → command
 *   → logs → artifact (sha256, AC10) → evidence → cleanup.
 * AC2 (cloud overflow, faked provider): pool artificially full → same JobSpec
 *   shape → elastic placement via FakeProvider → private "worker" (in-process
 *   elastic AgentLoop) → run → artifact → lease released.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { hashJobSpec, isTerminalJobState, sha256Hex, signAgentToken } from "@ecf/contracts";
import type { JobState } from "@ecf/contracts";
import { FakeProvider } from "@ecf/spotpick";
import {
  AgentLoop,
  HttpControlPlaneClient,
  JobRunner,
  LocalReaper,
  ProcessRuntime,
} from "@ecf/node-agent";
import type { AgentConfig } from "@ecf/node-agent";
import { createAgentConfig } from "./agent-config.ts";
import { CliConfigSchema } from "./config.ts";
import { buildSystem } from "./compose.ts";
import type { System } from "./compose.ts";
import { CpClient } from "./http-client.ts";
import { logFixingFetch } from "./workarounds.ts";

export interface E2eCheck {
  name: string;
  pass: boolean;
  detail: string;
}

export interface E2eResult {
  pass: boolean;
  checks: E2eCheck[];
  cpUrl: string | null;
  tmpDir: string;
  job1Id: string | null;
  job2Id: string | null;
  leaseId: string | null;
}

export interface RunE2eOptions {
  /** Keep the tmp dir (prints its path) instead of removing it. */
  keep?: boolean;
  log?: (msg: string) => void;
  /** Per-job wait budget. Default 30s. */
  pollTimeoutMs?: number;
}

const PLACEHOLDER_DIGEST = `sha256:${"a".repeat(64)}`;
const ADMIN_TOKEN = "e2e-admin-token";
const AGENT_SECRET = "e2e-agent-secret";
const NODE_ID = "e2e-node";

function jobScript(file: string, content: string, marker: string): string {
  return (
    `require('node:fs').mkdirSync('ecf-artifacts',{recursive:true});` +
    `require('node:fs').writeFileSync('ecf-artifacts/${file}','${content}');` +
    `console.log('${marker}');`
  );
}

function makeSpec(idempotencyKey: string, cpu: number, memoryGib: number, file: string, content: string, marker: string): Record<string, unknown> {
  return {
    job: { idempotency_key: idempotencyKey, tenant: "default", source: "generic" },
    compute: {
      cpu,
      memory_gib: memoryGib,
      disk_gib: 5,
      scratch_gib: 0,
      arch: "x86_64",
      interruptible: true,
      max_seconds: 600,
      isolation: "vm_or_trusted_pool",
      regions: [],
      capabilities: [],
      billing: ["spot", "on_demand"],
    },
    runtime: { image: "registry.local/e2e/node", digest: PLACEHOLDER_DIGEST },
    storage: {},
    network: { egress_class: "registries", budget_action: "deny" },
    execution: {
      command: ["node", "-e", jobScript(file, content, marker)],
      timeout_seconds: 60,
      side_effects: "none",
      env: {},
    },
  };
}

function agentConfigFor(opts: {
  cpUrl: string;
  token: string;
  agentId: string;
  role: "pool" | "elastic";
  leaseId: string | null;
  epoch: number;
  workDir: string;
}): AgentConfig {
  return createAgentConfig({
    control_plane_url: opts.cpUrl,
    agent_token: opts.token,
    agent_id: opts.agentId,
    role: opts.role,
    epoch: opts.epoch,
    lease_id: opts.leaseId,
    heartbeat_interval_seconds: 1,
    heartbeat_jitter_seconds: 0,
    missed_heartbeat_limit: 120,
    work_dir: opts.workDir,
    runtime_backend: "process",
    internal_cidrs: [],
    log_flush_ms: 50,
    log_chunk_max_bytes: 4096,
  });
}

async function pollUntil<T>(
  fn: () => Promise<T>,
  pred: (v: T) => boolean,
  timeoutMs: number,
  intervalMs = 250,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await fn();
  while (!pred(last)) {
    if (Date.now() >= deadline) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
    last = await fn();
  }
  return last;
}

export async function runE2e(opts: RunE2eOptions = {}): Promise<E2eResult> {
  const log = opts.log ?? (() => undefined);
  const pollTimeout = opts.pollTimeoutMs ?? 30_000;
  const checks: E2eCheck[] = [];
  const check = (name: string, pass: boolean, detail = ""): boolean => {
    checks.push({ name, pass, detail });
    log(`${pass ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
    return pass;
  };

  const tmpDir = mkdtempSync(path.join(tmpdir(), "ecf-e2e-"));
  let system: System | null = null;
  let poolLoop: AgentLoop | null = null;
  let elasticLoop: AgentLoop | null = null;
  let cpUrl: string | null = null;
  let job1Id: string | null = null;
  let job2Id: string | null = null;
  let leaseId: string | null = null;

  try {
    // ---- bring up the full system (dev-style, hermetic) -------------------
    const config = CliConfigSchema.parse({
      deployment: "e2e",
      homeRegion: "fake-east",
      agentSecret: AGENT_SECRET,
      adminToken: ADMIN_TOKEN,
      dbPath: path.join(tmpDir, "ecf.sqlite"),
      storage: { scheme: "fs", root: path.join(tmpDir, "storage") },
      providers: { fake: true },
      listen: { host: "127.0.0.1", port: 0 },
      tuning: {
        intervals: { schedulerMs: 200, renewMs: 2_000, observeMs: 1_000, sweeperMs: 60_000, poolMs: 60_000, catalogMs: 600_000 },
        heartbeatIntervalSeconds: 1,
      },
    });
    system = buildSystem(config, { dev: true, env: {} });
    await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
    system.cp.start();
    const addr = system.cp.api.server.address();
    if (typeof addr !== "object" || addr === null) throw new Error("control plane did not bind an address");
    cpUrl = `http://127.0.0.1:${(addr as AddressInfo).port}`;
    log(`control plane up at ${cpUrl} (tmp ${tmpDir})`);

    const admin = new CpClient({ baseUrl: cpUrl, token: ADMIN_TOKEN });
    const health = await admin.health();
    check("control_plane_health", health.ok === true && health.deployment === "e2e", `deployment=${health.deployment}`);

    // ---- register the local process as a fixed pool node (§8.1) ----------
    const reg = await admin.registerPoolNode({
      node_id: NODE_ID,
      name: "e2e local node",
      arch: "x86_64",
      isolation: "trusted_pool",
      cpu_total: 4,
      memory_gib_total: 8,
      region: "fake-east",
    });
    check("pool_node_registered", reg.node.node_id === NODE_ID && reg.node.status === "online");

    // ---- in-process pool node agent (ProcessRuntime, real timers) --------
    const poolToken = system.cp.gateway.issueToken("e2e-agent", NODE_ID, 1);
    const poolAgentConfig = agentConfigFor({
      cpUrl,
      token: poolToken,
      agentId: "e2e-agent",
      role: "pool",
      leaseId: NODE_ID,
      epoch: 1,
      workDir: path.join(tmpDir, "agent-pool"),
    });
    const poolCpClient = new HttpControlPlaneClient(cpUrl, poolToken, { fetchImpl: logFixingFetch() });
    const poolRuntime = new ProcessRuntime();
    const poolRunner = new JobRunner(poolCpClient, poolRuntime, system.storage, null, poolAgentConfig, {
      networkReportIntervalMs: 60_000,
    });
    const poolReaper = new LocalReaper({
      missedHeartbeatLimit: 120,
      killJob: () => poolRunner.abortCurrent("local reaper"),
      cleanup: async () => poolRuntime.cleanup(),
      exitFn: () => undefined, // never kill the test process
    });
    poolLoop = new AgentLoop(poolCpClient, poolRunner, poolReaper, poolAgentConfig, {
      exitFn: () => undefined,
      random: () => 0,
      resources: () => ({ cpu_free: 4, memory_free_gib: 8, disk_free_gib: 10 }),
      warn: () => undefined,
    });
    await poolLoop.start();
    check("pool_agent_heartbeat_ack", true, "first heartbeat accepted");

    // ================= AC1 — fixed pool job ================================
    const spec1 = makeSpec(`e2e-ac1-${Date.now()}`, 1, 1, "hello.txt", "e2e-ok", "E2E-STDOUT-MARKER");
    const sub1 = await admin.submitJob(spec1);
    job1Id = sub1.job.job_id;
    check("job1_submitted", sub1.created === true, `job_id=${job1Id}`);

    const job1 = await pollUntil(
      async () => (await admin.getJob(job1Id as string)).job,
      (j) => isTerminalJobState(j.state as JobState),
      pollTimeout,
    );
    check("AC1 job1 Completed", job1.state === "Completed", `state=${job1.state} last_error=${job1.last_error ?? "-"}`);
    check("AC1 job1 exit_code 0", job1.result?.exit_code === 0, `exit_code=${String(job1.result?.exit_code)}`);

    const logs1 = await admin.getLogs(job1Id as string);
    const logText = logs1.logs.map((l) => l.text).join("\n");
    check("AC1 logs contain stdout marker", logText.includes("E2E-STDOUT-MARKER"), `${logs1.logs.length} log lines`);

    const artifactBytes = await system.storage.getBytes(`jobs/${job1Id}/artifacts/hello.txt`);
    const artifactText = artifactBytes ? Buffer.from(artifactBytes).toString("utf8") : null;
    check("AC1 artifact in storage (jobs/{id}/artifacts/)", artifactText === "e2e-ok", `content=${JSON.stringify(artifactText)}`);

    const arts1 = await admin.getArtifacts(job1Id as string);
    const helloRef = arts1.artifacts.find((a) => a.uri.endsWith("artifacts/hello.txt"));
    check(
      "AC10 artifact sha256 + size correct",
      helloRef?.sha256 === sha256Hex("e2e-ok") && helloRef?.size_bytes === 6,
      helloRef ? `sha256=${helloRef.sha256?.slice(0, 12)}… size=${String(helloRef.size_bytes)}` : "artifact ref missing",
    );

    const ev1res = await admin.getEvidence(job1Id as string);
    const ev1 = ev1res.evidence.find((e) => e.decision.selected !== null);
    const d1 = ev1?.decision;
    check("AC1 evidence recorded", d1 !== undefined, `${ev1res.evidence.length} decision(s)`);
    check(
      "AC1 evidence selected fixed_pool node",
      d1?.selected?.kind === "fixed_pool" && (d1.selected as { node_id?: string }).node_id === NODE_ID,
      d1?.selected ? `${d1.selected.kind}` : "no selection",
    );
    check("AC1 evidence spec_hash matches stored spec", d1 !== undefined && d1.spec_hash === hashJobSpec(job1.spec));
    check("AC1 evidence fallback_chain includes fixed_pool_capacity", d1?.fallback_chain.includes("fixed_pool_capacity") === true, d1?.fallback_chain.join("→") ?? "");
    check("AC1 evidence estimated_cost non-null (§20 congestion-priced)", d1?.estimated_cost != null && (d1.estimated_cost as { total?: number }).total != null);
    check("AC1 evidence runtime digest matches (AC6)", d1?.runtime?.digest === PLACEHOLDER_DIGEST);

    // ================= AC2 — elastic overflow (fake cloud) =================
    // Artificially occupy the pool (AC2: 人为占满固定池): leave 1cpu/1GiB free,
    // then submit a 2cpu/2GiB job — it must overflow to elastic spot.
    const occupied = system.cp.pool.allocate(NODE_ID, 3, 7);
    check("pool artificially occupied", occupied, "allocated 3cpu/7GiB of 4/8");

    const spec2 = makeSpec(`e2e-ac2-${Date.now()}`, 2, 2, "elastic.txt", "e2e-elastic-ok", "E2E-ELASTIC-MARKER");
    const sub2 = await admin.submitJob(spec2);
    job2Id = sub2.job.job_id;

    const job2placed = await pollUntil(
      async () => (await admin.getJob(job2Id as string)).job,
      (j) => j.lease_id !== null || isTerminalJobState(j.state as JobState),
      pollTimeout,
    );
    leaseId = job2placed.lease_id;
    check("AC2 job2 placed on an elastic lease", leaseId !== null, `state=${job2placed.state} lease=${leaseId ?? "-"}`);

    const ev2res = await admin.getEvidence(job2Id as string);
    const d2 = ev2res.evidence.find((e) => e.decision.selected !== null)?.decision;
    const sel2 = d2?.selected;
    check(
      "AC2 evidence selected elastic + provider fake",
      sel2?.kind === "elastic" && (sel2 as { offer?: { provider?: string } }).offer?.provider === "fake",
      sel2 ? `${sel2.kind}/${sel2.kind === "elastic" ? String(sel2.offer.provider) : ""}` : "no selection",
    );
    check("AC2 fallback_chain shows fixed_pool_capacity stage", d2?.fallback_chain.includes("fixed_pool_capacity") === true, d2?.fallback_chain.join("→") ?? "");
    check(
      "AC2 rejections explain why not the fixed pool (§19)",
      (d2?.rejections ?? []).some((r) => r.stage === "fixed_pool_capacity" && /capacity|allocated/i.test(r.reason)),
      (d2?.rejections ?? []).filter((r) => r.stage === "fixed_pool_capacity").map((r) => r.reason).join("; ") || "none",
    );

    if (leaseId && system) {
      // Simulate the elastic worker bootstrap: the LaunchSpec user_data carries
      // an agent token signed with agent_id = lease_id (§16); reproduce it here.
      const leaseRec = system.cp.leases.get(leaseId);
      const elasticToken = signAgentToken({ agent_id: leaseRec.lease_id, lease_id: leaseRec.lease_id, epoch: leaseRec.epoch }, AGENT_SECRET);
      const elasticAgentConfig = agentConfigFor({
        cpUrl: cpUrl as string,
        token: elasticToken,
        agentId: leaseRec.lease_id,
        role: "elastic",
        leaseId: leaseRec.lease_id,
        epoch: leaseRec.epoch,
        workDir: path.join(tmpDir, "agent-elastic"),
      });
      const elasticCpClient = new HttpControlPlaneClient(cpUrl as string, elasticToken, { fetchImpl: logFixingFetch() });
      const elasticRuntime = new ProcessRuntime();
      const elasticRunner = new JobRunner(elasticCpClient, elasticRuntime, system.storage, null, elasticAgentConfig, {
        networkReportIntervalMs: 60_000,
      });
      const elasticReaper = new LocalReaper({
        missedHeartbeatLimit: 120,
        killJob: () => elasticRunner.abortCurrent("local reaper"),
        cleanup: async () => elasticRuntime.cleanup(),
        exitFn: () => undefined,
      });
      elasticLoop = new AgentLoop(elasticCpClient, elasticRunner, elasticReaper, elasticAgentConfig, {
        exitFn: () => undefined,
        random: () => 0,
        resources: () => ({ cpu_free: 2, memory_free_gib: 4, disk_free_gib: 10 }),
        warn: () => undefined,
      });
      await elasticLoop.start();

      const job2 = await pollUntil(
        async () => (await admin.getJob(job2Id as string)).job,
        (j) => isTerminalJobState(j.state as JobState),
        pollTimeout,
      );
      check("AC2 job2 Completed on elastic worker", job2.state === "Completed", `state=${job2.state} last_error=${job2.last_error ?? "-"}`);
      check("AC2 job2 exit_code 0", job2.result?.exit_code === 0, `exit_code=${String(job2.result?.exit_code)}`);

      const logs2 = await admin.getLogs(job2Id as string);
      check("AC2 logs contain elastic marker", logs2.logs.map((l) => l.text).join("\n").includes("E2E-ELASTIC-MARKER"));

      const elasticBytes = await system.storage.getBytes(`jobs/${job2Id}/artifacts/elastic.txt`);
      check(
        "AC2 artifact uploaded by elastic worker",
        elasticBytes !== undefined && Buffer.from(elasticBytes).toString("utf8") === "e2e-elastic-ok",
      );

      // Terminal handling releases the lease automatically (§17.6).
      const releasedLease = await pollUntil(
        async () => system?.cp.leases.get(leaseId as string),
        (l) => l === undefined || l.state === "Released",
        10_000,
      );
      check("AC2 lease released after job completion", releasedLease?.state === "Released", `state=${releasedLease?.state ?? "?"}`);

      const fake = system.registry.get("fake") as FakeProvider | undefined;
      const resourceId = releasedLease?.resource_id ?? null;
      check(
        "AC2 fake instance gone (no resource leak)",
        fake !== undefined && resourceId !== null && fake.describe(resourceId) === undefined,
        `resource_id=${resourceId ?? "-"}`,
      );
    }

    // Give capacity back (bookkeeping symmetry; teardown follows anyway).
    if (system) system.cp.pool.release(NODE_ID, 3, 7);
  } catch (err) {
    check("infrastructure", false, err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err));
  } finally {
    try {
      await elasticLoop?.stop();
    } catch {
      /* best-effort */
    }
    try {
      await poolLoop?.stop();
    } catch {
      /* best-effort */
    }
    try {
      await system?.dispose();
    } catch {
      /* best-effort */
    }
    if (!opts.keep) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        log(`warning: could not remove tmp dir ${tmpDir}`);
      }
    } else {
      log(`tmp dir kept: ${tmpDir}`);
    }
  }

  const pass = checks.length > 0 && checks.every((c) => c.pass);
  return { pass, checks, cpUrl, tmpDir, job1Id, job2Id, leaseId };
}

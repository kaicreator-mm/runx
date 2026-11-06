/**
 * LocalNodeManager — in-process worker agents for `ecf admin --dev`.
 *
 * Implements the interface exported by @ecf/admin with the same wiring the
 * e2e self-test uses (AgentLoop + JobRunner + ProcessRuntime + LocalReaper),
 * so the admin UI can start/stop fixed-pool nodes on this machine without a
 * second terminal. The CLI stays the composition root (§21): only it imports
 * @ecf/node-agent.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { LocalNodeManager, LocalNodeStatus } from "@ecf/admin";
import {
  AgentLoop,
  HttpControlPlaneClient,
  JobRunner,
  LocalReaper,
  ProcessRuntime,
} from "@ecf/node-agent";
import type { AgentConfig } from "@ecf/node-agent";
import { createAgentConfig } from "./agent-config.ts";
import type { System } from "./compose.ts";
import { CpClient } from "./http-client.ts";
import { logFixingFetch } from "./workarounds.ts";

interface RunningNode {
  loop: AgentLoop;
  runtime: ProcessRuntime;
  runner: JobRunner;
  status: LocalNodeStatus;
}

const LOCAL_NODES_DIR = ".ecf/local-nodes";

export function createLocalNodeManager(system: System, cpUrl: string): LocalNodeManager {
  const running = new Map<string, RunningNode>();
  const admin = new CpClient({ baseUrl: cpUrl, token: system.config.adminToken ?? undefined });

  function agentConfig(nodeId: string, token: string): AgentConfig {
    const workDir = path.join(LOCAL_NODES_DIR, nodeId);
    mkdirSync(workDir, { recursive: true });
    return createAgentConfig({
      control_plane_url: cpUrl,
      agent_token: token,
      agent_id: `admin-${nodeId}`,
      role: "pool",
      epoch: 1,
      lease_id: nodeId,
      heartbeat_interval_seconds: 5,
      heartbeat_jitter_seconds: 1,
      missed_heartbeat_limit: 12,
      work_dir: workDir,
      runtime_backend: "process",
      internal_cidrs: [],
      log_flush_ms: 50,
      log_chunk_max_bytes: 4096,
    });
  }

  return {
    list(): LocalNodeStatus[] {
      return [...running.values()].map((n) => ({ ...n.status }));
    },

    async start(input): Promise<LocalNodeStatus> {
      if (running.has(input.node_id)) throw new Error(`节点 ${input.node_id} 的 Agent 已在运行`);
      await admin.registerPoolNode({
        node_id: input.node_id,
        name: `admin local node ${input.node_id}`,
        arch: input.arch || "x86_64",
        isolation: "trusted_pool",
        cpu_total: input.cpu,
        memory_gib_total: input.memory_gib,
        region: system.config.homeRegion,
      });
      const token = system.cp.gateway.issueToken(`admin-${input.node_id}`, input.node_id, 1);
      const cfg = agentConfig(input.node_id, token);
      const cpClient = new HttpControlPlaneClient(cpUrl, token, { fetchImpl: logFixingFetch() });
      const runtime = new ProcessRuntime();
      const runner = new JobRunner(cpClient, runtime, system.storage, null, cfg, { networkReportIntervalMs: 60_000 });
      const reaper = new LocalReaper({
        missedHeartbeatLimit: 12,
        killJob: () => runner.abortCurrent("local reaper"),
        cleanup: async () => runtime.cleanup(),
        exitFn: () => undefined, // never kill the admin process
      });
      const loop = new AgentLoop(cpClient, runner, reaper, cfg, {
        exitFn: () => undefined,
        random: () => 0,
        resources: () => ({ cpu_free: input.cpu, memory_free_gib: input.memory_gib, disk_free_gib: 100 }),
        warn: () => undefined,
      });
      await loop.start(); // first heartbeat must be accepted
      const status: LocalNodeStatus = {
        node_id: input.node_id,
        cpu: input.cpu,
        memory_gib: input.memory_gib,
        arch: input.arch || "x86_64",
        running: true,
        started_at: new Date().toISOString(),
      };
      running.set(input.node_id, { loop, runtime, runner, status });
      return { ...status };
    },

    async stop(nodeId): Promise<void> {
      const n = running.get(nodeId);
      if (!n) throw new Error(`节点 ${nodeId} 没有运行中的 Agent`);
      running.delete(nodeId);
      try {
        await n.loop.stop();
      } finally {
        await n.runtime.cleanup().catch(() => undefined);
      }
    },
  };
}

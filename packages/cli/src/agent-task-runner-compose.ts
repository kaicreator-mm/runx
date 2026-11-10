/**
 * Serving-CP AgentTask runner composition (#847 P1-C).
 *
 * ONE process, ONE Store: `ecf serve` composes the frozen A03 surfaces —
 * `AgentTaskOperations` (journal authority) + `AgentTaskRunner` (node-agent
 * library) — over the SAME control-plane Store and WorkerOperations lease
 * authority the serving CP already holds. The executor dispatches through
 * the in-process `AgentTaskDispatchBoard` to the lease-bound worker over the
 * authenticated agent channel; results persist through an immutable
 * filesystem sink under the Cell's private NFS root and publish atomically.
 * There is no second SQLite handle anywhere, so no MCP stop/start dance can
 * ever be needed for publication (the #637 E3 gap this closes).
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { AgentTaskOperations, WorkerOperations } from "@ecf/control-plane";
import { AgentTaskRunner } from "@ecf/node-agent";
import type { AgentTaskRunnerPort } from "@ecf/node-agent";
import type { AgentBootPublisher, AgentTaskDispatchBoard, Store } from "@ecf/control-plane";

/** Structural mirror of the CP server surface this composition needs. */
export interface RunnerSystemPort {
  store: Store;
  agentBoot: AgentBootPublisher | null;
  agentTaskDispatch: AgentTaskDispatchBoard | null;
  workerOperations: WorkerOperations;
  config: { effectiveTenant: string | null | undefined };
}

export interface ComposeAgentTaskRunnerOptions {
  system: RunnerSystemPort;
  /** Drain cadence for newly claimable rows (default 5000ms). */
  drainIntervalMs?: number;
  /** Injectable clock (tests); default wall ISO timestamps. */
  clock?: () => string;
  onEvent?: (event: { kind: string; opId: string; detail?: string }) => void;
}

/** Deterministic immutable result sink on the Cell's private NFS root. */
export class FsAgentTaskResultSink {
  private readonly root: string;
  constructor(root: string) {
    this.root = root;
  }
  private path(ref: string): string {
    const full = join(this.root, ref);
    if (full !== this.root && !full.startsWith(this.root + sep)) {
      throw new Error("result ref escapes the sink root");
    }
    return full;
  }
  async write(ref: string, bytes: Uint8Array): Promise<void> {
    const path = this.path(ref);
    mkdirSync(dirname(path), { recursive: true });
    // tmp + rename: a reader never observes a partial result document.
    const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, path);
  }
  async read(ref: string): Promise<{ bytes: Uint8Array } | null> {
    try {
      return { bytes: new Uint8Array(readFileSync(this.path(ref))) };
    } catch {
      return null;
    }
  }
}

export interface ComposedAgentTaskRunner {
  runner: AgentTaskRunner;
  operations: AgentTaskOperations;
  /** Restart recovery over the SAME journal (OUTCOME_UNKNOWN resolves from persisted bytes). */
  recover(): Promise<{ published: number; redriven: number; failed: number }>;
  /** Start the bounded drain loop (recover once, then claimable rows). */
  start(): void;
  stop(): void;
}

/**
 * Compose (or return a typed reason why not). Requires: the agentBoot NFS
 * root (result sink), a live dispatch board (P1-B identity configured) and
 * the effective tenant. Absent pieces keep the runner OFF — no silent
 * default that could ever write from a second process.
 */
export function composeServingAgentTaskRunner(
  options: ComposeAgentTaskRunnerOptions,
): ComposedAgentTaskRunner | { disabled: string } {
  const { system } = options;
  if (system.agentBoot == null) {
    return { disabled: "agent_task runner requires the agentBoot NFS root (manifest/identity lane) — not configured" };
  }
  if (system.agentTaskDispatch == null) {
    return { disabled: "agent_task runner requires the identity-configured dispatch board (agentIdentity) — not configured" };
  }
  const tenant = system.config.effectiveTenant;
  if (tenant == null || tenant.trim() === "") {
    return { disabled: "agent_task runner requires the effective tenant" };
  }

  const operations = new AgentTaskOperations({
    store: system.store,
    clock: options.clock ?? (() => new Date().toISOString()),
    leases: system.workerOperations,
  });
  // The runner's deterministic refs already carry the agent-task-results/
  // prefix; the sink root is the Cell NFS root itself.
  const sink = new FsAgentTaskResultSink(system.agentBoot.root);
  const board = system.agentTaskDispatch;
  const inFlight = new Set<string>();

  const runner = new AgentTaskRunner({
    tenant,
    port: operations as unknown as AgentTaskRunnerPort,
    sink,
    // Remote execution: hand the task to the lease-bound worker over the
    // authenticated agent channel and await its report. The guest sees only
    // {task_id, request}; the report is canonicalized into the immutable
    // result document this executor returns (the runner then digests and
    // persists it through the sink and publishes the typed pointer).
    execute: async (input) => {
      const report = await board.offer(input.lease_id, {
        task_id: input.task_id,
        request: input.request,
      });
      const document = {
        task_id: input.task_id,
        ok: report.ok === true,
        ...(report.output != null ? { output: report.output } : {}),
        ...(report.error != null ? { error: report.error } : {}),
      };
      return new TextEncoder().encode(JSON.stringify(document, null, 2) + "\n");
    },
    events: { onEvent: (e) => options.onEvent?.(e) },
    now: options.clock,
  });

  let drainTimer: ReturnType<typeof setInterval> | null = null;
  const composed: ComposedAgentTaskRunner = {
    runner,
    operations,
    recover() {
      return runner.recoverAll();
    },
    start() {
      void (async () => {
        try {
          await runner.recoverAll();
        } catch (err) {
          options.onEvent?.({ kind: "recover_error", opId: "-", detail: String((err as Error).message).slice(0, 160) });
        }
      })();
      if (drainTimer != null) return;
      drainTimer = setInterval(() => {
        void (async () => {
          // Single-writer discipline: a bounded batch, never overlapping
          // runs of the same op; the board enforces one dispatch per lease.
          const rows = operations.recoverableAgentTasks().filter((row) => !inFlight.has(row.op_id));
          for (const record of rows.slice(0, 4)) {
            inFlight.add(record.op_id);
            try {
              const row = record as unknown as {
                op_id: string;
                operation_token: string;
                status: "PENDING" | "RUNNING" | "OUTCOME_UNKNOWN" | "SUCCEEDED" | "FAILED";
                input: { task_id: string; lease_id: string; node_image_revision_id: string; request: string; note?: string };
              };
              await runner.runRow(row);
            } catch (err) {
              options.onEvent?.({ kind: "row_error", opId: record.op_id, detail: String((err as Error).message).slice(0, 160) });
            } finally {
              inFlight.delete(record.op_id);
            }
          }
        })();
      }, options.drainIntervalMs ?? 5_000);
      drainTimer.unref?.();
    },
    stop() {
      if (drainTimer != null) {
        clearInterval(drainTimer);
        drainTimer = null;
      }
    },
  };
  return composed;
}

export type { WorkerOperations };

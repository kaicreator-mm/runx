/**
 * AgentTaskRunner (A03, #661) — the headless node-agent driver for Tally
 * agent tasks claimed in the CP's ONE two-kind resource-operation journal.
 *
 * The runner owns NO scheduling, NO second task table and NO provider/cloud
 * I/O. It consumes recoverable journal rows through a structural port,
 * executes the task with an injectable executor, persists the immutable
 * result through an injectable result sink (e.g. the Cell's private NFS),
 * and commits the typed result pointer + terminal state through the CP
 * service's atomic publication. Crash semantics follow the frozen A03
 * acceptance: a lost client response is OUTCOME_UNKNOWN and recoverable —
 * never "unexecuted" — and restart recovery resolves the row from the REAL
 * persisted result bytes, not from memory.
 */
import { createHash } from "node:crypto";

/** Structural journal row the runner drives (bounded mirror of the CP record). */
export interface RunnerTaskRow {
  op_id: string;
  operation_token: string;
  status: "PENDING" | "RUNNING" | "OUTCOME_UNKNOWN" | "SUCCEEDED" | "FAILED";
  input: {
    task_id: string;
    lease_id: string;
    node_image_revision_id: string;
    request: string;
    note?: string;
  };
}

/** Immutable result pointer produced by a verified execution. */
export interface RunnerResultPointer {
  task_id: string;
  result_ref: string;
  result_sha256: string;
  result_bytes: number;
}

/**
 * The CP service surface the runner needs (implemented in-process by the CP
 * `AgentTaskOperations`; tests inject fakes). All methods are the service's
 * guarded forms — the runner never touches the Store directly.
 */
export interface AgentTaskRunnerPort {
  recoverableAgentTasks(): RunnerTaskRow[];
  startAgentTask(input: { tenant: string; opId: string; operationToken: string }): unknown;
  markAgentTaskOutcomeUnknown(input: { tenant: string; opId: string; operationToken: string; reason: string }): unknown;
  failAgentTask(input: { tenant: string; opId: string; operationToken: string; reason: string }): unknown;
  publishAgentTaskResult(input: {
    tenant: string;
    opId: string;
    operationToken: string;
    result: RunnerResultPointer;
  }): unknown;
}

/**
 * Immutable result sink: persists the result bytes OUTSIDE the session DB and
 * reads them back for restart recovery (the journal stores only the pointer).
 */
export interface AgentTaskResultSink {
  /** Persist bytes at the runner's deterministic reference (idempotent). */
  write(ref: string, bytes: Uint8Array): Promise<void>;
  /** Read back previously persisted bytes for a verified recovery decision. */
  read(ref: string): Promise<{ bytes: Uint8Array } | null>;
}

/** One task execution: pure work over the immutable task request. */
export type AgentTaskExecutor = (input: RunnerTaskRow["input"]) => Promise<Uint8Array>;

export interface AgentTaskRunnerEvents {
  onEvent?(event: { kind: string; opId: string; detail?: string }): void;
}

export interface AgentTaskRunnerOptions {
  readonly tenant: string;
  readonly port: AgentTaskRunnerPort;
  readonly sink: AgentTaskResultSink;
  readonly execute: AgentTaskExecutor;
  readonly events?: AgentTaskRunnerEvents;
  /** Injectable clock for deterministic timestamps in tests. */
  readonly now?: () => string;
}

/** sha256 over the exact result bytes — the pointer's integrity anchor. */
export function agentTaskResultDigest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export class AgentTaskRunner {
  private readonly opts: AgentTaskRunnerOptions;

  constructor(options: AgentTaskRunnerOptions) {
    if (options.tenant.trim() === "") throw new Error("agent task runner requires a tenant");
    this.opts = options;
  }

  private emit(kind: string, opId: string, detail?: string): void {
    this.opts.events?.onEvent?.({ kind, opId, detail });
  }

  /**
   * Drive ONE recoverable row to a terminal state. Duplicate-safe: a call on
   * an already-terminal row is a no-op; a lost publication response leaves
   * OUTCOME_UNKNOWN for `recoverAll` to resolve from the persisted bytes.
   */
  async runRow(row: RunnerTaskRow): Promise<"SUCCEEDED" | "FAILED" | "RECOVERED_UNKNOWN"> {
    const { port, sink, execute, tenant } = this.opts;
    if (row.status === "SUCCEEDED" || row.status === "FAILED") {
      this.emit("skip_terminal", row.op_id, row.status);
      return row.status;
    }
    let bytes: Uint8Array;
    try {
      if (row.status === "PENDING") {
        port.startAgentTask({ tenant, opId: row.op_id, operationToken: row.operation_token });
        this.emit("started", row.op_id);
      }
      // OUTCOME_UNKNOWN rows may already hold persisted bytes from the lost
      // window; re-executing would violate result identity, so probe first.
      if (row.status === "OUTCOME_UNKNOWN" && row.input.task_id) {
        const existing = await this.probeExisting(row.input.task_id);
        if (existing !== null) {
          port.publishAgentTaskResult({ tenant, opId: row.op_id, operationToken: row.operation_token, result: existing });
          this.emit("recovered_published", row.op_id, existing.result_ref);
          return "SUCCEEDED";
        }
      }
      bytes = await execute(row.input);
      const ref = this.resultRefFor(row.input.task_id);
      await sink.write(ref, bytes);
      const pointer: RunnerResultPointer = {
        task_id: row.input.task_id,
        result_ref: ref,
        result_sha256: agentTaskResultDigest(bytes),
        result_bytes: bytes.byteLength,
      };
      try {
        port.publishAgentTaskResult({ tenant, opId: row.op_id, operationToken: row.operation_token, result: pointer });
        this.emit("published", row.op_id, ref);
        return "SUCCEEDED";
      } catch (err) {
        // Lost/unconfirmed publication response: the bytes ARE persisted, so
        // the task is NOT failed — mark the recoverable window explicitly.
        port.markAgentTaskOutcomeUnknown({
          tenant,
          opId: row.op_id,
          operationToken: row.operation_token,
          reason: `result persisted at ${ref} but publication unconfirmed: ${String((err as Error).message).slice(0, 180)}`,
        });
        this.emit("publication_unknown", row.op_id, ref);
        return "RECOVERED_UNKNOWN";
      }
    } catch (err) {
      // Execution itself failed (before/without persisted result bytes).
      port.failAgentTask({
        tenant,
        opId: row.op_id,
        operationToken: row.operation_token,
        reason: String((err as Error).message).slice(0, 512),
      });
      this.emit("failed", row.op_id);
      return "FAILED";
    }
  }

  /**
   * Restart recovery: resolve every recoverable row from REAL persisted
   * bytes. Rows with a verifiable persisted result publish idempotently;
   * rows without one are re-driven (they were never executed to completion).
   */
  async recoverAll(): Promise<{ published: number; redriven: number; failed: number }> {
    const rows = this.opts.port.recoverableAgentTasks();
    let published = 0;
    let redriven = 0;
    let failed = 0;
    for (const row of rows) {
      if (row.status === "OUTCOME_UNKNOWN") {
        const existing = await this.probeExisting(row.input.task_id);
        if (existing !== null) {
          this.opts.port.publishAgentTaskResult({
            tenant: this.opts.tenant,
            opId: row.op_id,
            operationToken: row.operation_token,
            result: existing,
          });
          published += 1;
          this.emit("recovery_published", row.op_id, existing.result_ref);
          continue;
        }
      }
      const outcome = await this.runRow(row);
      if (outcome === "SUCCEEDED") published += 1;
      else if (outcome === "FAILED") failed += 1;
      else redriven += 1;
    }
    return { published, redriven, failed };
  }

  /** Read back persisted bytes for a task id and verify them into a pointer. */
  private async probeExisting(taskId: string): Promise<RunnerResultPointer | null> {
    const ref = this.resultRefFor(taskId);
    const read = await this.opts.sink.read(ref);
    if (read === null) return null;
    return {
      task_id: taskId,
      result_ref: ref,
      result_sha256: agentTaskResultDigest(read.bytes),
      result_bytes: read.bytes.byteLength,
    };
  }

  /** Deterministic result reference for one task id (stable across restarts). */
  resultRefFor(taskId: string): string {
    return `agent-task-results/${taskId}/result.json`;
  }
}

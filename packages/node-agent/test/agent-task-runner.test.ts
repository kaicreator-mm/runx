/**
 * A03 (#661) — headless AgentTaskRunner semantics with in-memory fakes of the
 * runner's own structural port/sink. No control-plane import, no provider,
 * no cloud, no session-DB side effects. Covers the frozen acceptance trio:
 * fake headless RESUME (restart recovery from persisted bytes), DUPLICATE
 * (idempotent terminal no-op, single execution) and UNKNOWN (lost
 * publication response ⇒ recoverable OUTCOME_UNKNOWN, never "unexecuted").
 */
import { describe, expect, it } from "vitest";
import { AgentTaskRunner, agentTaskResultDigest } from "../src/agent-task-runner.ts";
import type { AgentTaskRunnerPort, AgentTaskResultSink, RunnerResultPointer, RunnerTaskRow } from "../src/agent-task-runner.ts";

interface FakeRowState {
  row: RunnerTaskRow;
  published: RunnerResultPointer | null;
  unknownReason: string | null;
  failedReason: string | null;
}

/** In-memory fake of the CP service port the runner drives. */
class FakePort implements AgentTaskRunnerPort {
  rows = new Map<string, FakeRowState>();
  failPublishNext = false;
  readonly calls: string[] = [];

  add(row: RunnerTaskRow): void {
    this.rows.set(row.op_id, { row, published: null, unknownReason: null, failedReason: null });
  }

  recoverableAgentTasks(): RunnerTaskRow[] {
    return [...this.rows.values()].filter(s => s.row.status !== "SUCCEEDED" && s.row.status !== "FAILED").map(s => s.row);
  }

  private state(opId: string): FakeRowState {
    const s = this.rows.get(opId);
    if (s === undefined) throw new Error(`no row ${opId}`);
    return s;
  }

  startAgentTask(i: { opId: string }): unknown {
    const s = this.state(i.opId);
    if (s.row.status !== "PENDING") throw new Error(`start from ${s.row.status}`);
    s.row = { ...s.row, status: "RUNNING" };
    this.calls.push(`start:${i.opId}`);
    return {};
  }

  markAgentTaskOutcomeUnknown(i: { opId: string; reason: string }): unknown {
    const s = this.state(i.opId);
    if (s.row.status !== "RUNNING" && s.row.status !== "OUTCOME_UNKNOWN") throw new Error(`unknown from ${s.row.status}`);
    s.row = { ...s.row, status: "OUTCOME_UNKNOWN" };
    s.unknownReason = i.reason;
    this.calls.push(`unknown:${i.opId}`);
    return {};
  }

  failAgentTask(i: { opId: string; reason: string }): unknown {
    const s = this.state(i.opId);
    s.row = { ...s.row, status: "FAILED" };
    s.failedReason = i.reason;
    this.calls.push(`fail:${i.opId}`);
    return {};
  }

  publishAgentTaskResult(i: { opId: string; result: RunnerResultPointer }): unknown {
    const s = this.state(i.opId);
    if (this.failPublishNext) {
      this.failPublishNext = false;
      this.calls.push(`publish-loss:${i.opId}`);
      throw new Error("simulated lost publication response");
    }
    if (s.row.status !== "RUNNING" && s.row.status !== "OUTCOME_UNKNOWN") throw new Error(`publish from ${s.row.status}`);
    if (s.published !== null && (s.published.result_sha256 !== i.result.result_sha256 || s.published.task_id !== i.result.task_id)) {
      throw new Error("conflicting pointer");
    }
    s.published = i.result;
    s.row = { ...s.row, status: "SUCCEEDED" };
    this.calls.push(`publish:${i.opId}`);
    return {};
  }
}

/** In-memory fake of the Cell result sink (survives "restarts" in tests). */
class FakeSink implements AgentTaskResultSink {
  store = new Map<string, Uint8Array>();
  readonly writes: string[] = [];

  async write(ref: string, bytes: Uint8Array): Promise<void> {
    this.store.set(ref, bytes);
    this.writes.push(ref);
  }

  async read(ref: string): Promise<{ bytes: Uint8Array } | null> {
    return this.store.has(ref) ? { bytes: this.store.get(ref) as Uint8Array } : null;
  }
}

function taskRow(overrides?: Partial<RunnerTaskRow>): RunnerTaskRow {
  return {
    op_id: "rop-1",
    operation_token: "tok-1",
    status: "PENDING",
    input: { task_id: "task-1", lease_id: "lease-a", node_image_revision_id: "rev-z", request: "tally: count words" },
    ...overrides,
  };
}

function makeRunner(port: FakePort, sink: FakeSink, opts?: { execute?: (input: RunnerTaskRow["input"]) => Promise<Uint8Array> }) {
  const bytesOf = (t: string) => new TextEncoder().encode(t);
  return new AgentTaskRunner({
    tenant: "tenant-a",
    port,
    sink,
    execute: opts?.execute ?? (async input => bytesOf(`result-of:${input.task_id}`)),
  });
}

describe("A03 headless runner — fake resume/duplicate/unknown semantics", () => {
  it("drives PENDING→SUCCEEDED: execute, persist at the deterministic ref, publish typed pointer", async () => {
    const port = new FakePort();
    const sink = new FakeSink();
    port.add(taskRow());
    const runner = makeRunner(port, sink);
    const outcome = await runner.runRow(port.rows.get("rop-1")!.row);
    expect(outcome).toBe("SUCCEEDED");
    const ref = "agent-task-results/task-1/result.json";
    expect(sink.writes).toEqual([ref]);
    const published = port.rows.get("rop-1")!.published!;
    const bytes = sink.store.get(ref)!;
    expect(published).toEqual({
      task_id: "task-1",
      result_ref: ref,
      result_sha256: agentTaskResultDigest(bytes),
      result_bytes: bytes.byteLength,
    });
  });

  it("duplicate runRow on a terminal row is a no-op (one execution, one write)", async () => {
    const port = new FakePort();
    const sink = new FakeSink();
    port.add(taskRow());
    const runner = makeRunner(port, sink);
    await runner.runRow(port.rows.get("rop-1")!.row);
    const second = await runner.runRow(port.rows.get("rop-1")!.row);
    expect(second).toBe("SUCCEEDED");
    expect(sink.writes).toHaveLength(1);
    expect(port.calls.filter(c => c.startsWith("publish:"))).toHaveLength(1);
  });

  it("executor failure fails the row terminally; no bytes are persisted", async () => {
    const port = new FakePort();
    const sink = new FakeSink();
    port.add(taskRow());
    const runner = makeRunner(port, sink, { execute: async () => { throw new Error("tally engine exploded"); } });
    const outcome = await runner.runRow(port.rows.get("rop-1")!.row);
    expect(outcome).toBe("FAILED");
    expect(port.rows.get("rop-1")!.failedReason).toContain("tally engine exploded");
    expect(sink.writes).toHaveLength(0);
  });

  it("lost publication response ⇒ OUTCOME_UNKNOWN with bytes persisted, never failed/unexecuted", async () => {
    const port = new FakePort();
    const sink = new FakeSink();
    port.add(taskRow());
    port.failPublishNext = true;
    const runner = makeRunner(port, sink);
    const outcome = await runner.runRow(port.rows.get("rop-1")!.row);
    expect(outcome).toBe("RECOVERED_UNKNOWN");
    const state = port.rows.get("rop-1")!;
    expect(state.row.status).toBe("OUTCOME_UNKNOWN");
    expect(state.unknownReason).toContain("publication unconfirmed");
    // The result bytes ARE persisted — the work is not "unexecuted".
    expect(sink.writes).toHaveLength(1);
  });

  it("restart recovery resolves OUTCOME_UNKNOWN ONLY from verified persisted bytes (no re-execution)", async () => {
    const port = new FakePort();
    const sink = new FakeSink();
    port.add(taskRow());
    port.failPublishNext = true;
    const first = makeRunner(port, sink);
    await first.runRow(port.rows.get("rop-1")!.row);
    expect(port.rows.get("rop-1")!.row.status).toBe("OUTCOME_UNKNOWN");

    // "Restart": fresh runner over the same port/sink; both execute and write
    // throw — recovery may only read back and publish the persisted pointer.
    const recovered = new AgentTaskRunner({
      tenant: "tenant-a",
      port,
      sink,
      execute: async () => { throw new Error("recovery must not re-execute"); },
    });
    const stats = await recovered.recoverAll();
    expect(stats).toEqual({ published: 1, redriven: 0, failed: 0 });
    const state = port.rows.get("rop-1")!;
    expect(state.row.status).toBe("SUCCEEDED");
    const bytes = sink.store.get("agent-task-results/task-1/result.json")!;
    expect(state.published).toEqual({
      task_id: "task-1",
      result_ref: "agent-task-results/task-1/result.json",
      result_sha256: agentTaskResultDigest(bytes),
      result_bytes: bytes.byteLength,
    });
  });

  it("recovery re-drives recoverable rows with NO persisted bytes (never executed to completion)", async () => {
    const port = new FakePort();
    const sink = new FakeSink();
    // A row left RUNNING by a crash before any bytes existed.
    port.add(taskRow({ status: "RUNNING" }));
    const runner = new AgentTaskRunner({
      tenant: "tenant-a",
      port,
      sink,
      execute: async input => new TextEncoder().encode(`late-result:${input.task_id}`),
    });
    const stats = await runner.recoverAll();
    expect(stats.published).toBe(1);
    expect(port.rows.get("rop-1")!.row.status).toBe("SUCCEEDED");
    expect(sink.writes).toHaveLength(1);
  });

  it("requires a tenant and derives a stable result reference per task id", async () => {
    const port = new FakePort();
    const sink = new FakeSink();
    expect(() => new AgentTaskRunner({ tenant: " ", port, sink, execute: async () => new Uint8Array() })).toThrow();
    const runner = makeRunner(port, sink);
    expect(runner.resultRefFor("task-9")).toBe("agent-task-results/task-9/result.json");
    expect(runner.resultRefFor("task-9")).toBe(runner.resultRefFor("task-9"));
  });
});

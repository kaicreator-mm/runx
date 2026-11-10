/**
 * Serving-CP AgentTask runner composition (#847 P1-C) — the frozen A03
 * surfaces driving the REAL journal (SQLite), the real dispatch board and
 * the real filesystem sink, end to end inside ONE composition: MCP-style
 * claim → in-process runner → authenticated dispatch board → guest
 * simulation (poll/submit) → atomic typed publication. Also pins the
 * negative paths: dispatch timeout → FAILED, lost-response window →
 * OUTCOME_UNKNOWN resolved from persisted bytes on the next recover, and
 * the typed-disabled compositions.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStore, AgentBootPublisher, AgentTaskDispatchBoard } from "@ecf/control-plane";
import type { WorkerOperations } from "@ecf/control-plane";
import { composeServingAgentTaskRunner } from "../src/agent-task-runner-compose.ts";

const T0 = "2026-11-11T09:00:00Z";
const LEASE = "lease-p1c-1";
const REV = "rev-zcode-ubuntu-deb";

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop() as string, { recursive: true, force: true });
});

function makeFixture(dispatchOptions?: ConstructorParameters<typeof AgentTaskDispatchBoard>[0]) {
  const root = mkdtempSync(join(tmpdir(), "p1c-runner-"));
  temps.push(root);
  const store = new SqliteStore(":memory:");
  let nowMs = T0;
  const clock = { t: T0 };
  const agentBoot = new AgentBootPublisher({ root, defaultKind: "zcode-llm-agent", clock: () => clock.t });
  const board = new AgentTaskDispatchBoard({
    clock: () => clock.t,
    ...(dispatchOptions ?? {}),
  });
  const workerOperations = {
    statusWorker({ leaseId }: { leaseId: string }) {
      if (leaseId === LEASE) return { lease_id: leaseId, state: "Active", node_image_revision_id: REV };
      return undefined;
    },
  } as unknown as WorkerOperations;
  const composed = composeServingAgentTaskRunner({
    system: {
      store,
      agentBoot,
      agentTaskDispatch: board,
      workerOperations,
      config: { effectiveTenant: "tenant-a" },
    },
    clock: () => clock.t,
    drainIntervalMs: 3_600_000, // manual drain in tests
  });
  if ("disabled" in composed) throw new Error("fixture must compose: " + composed.disabled);
  void nowMs;
  return { root, store, clock, board, composed };
}

/** One full guest round: claim from the board, report a result. */
async function guestRound(
  board: AgentTaskDispatchBoard,
  leaseId: string,
  result: { ok: boolean; output?: string; error?: string },
): Promise<void> {
  const next = board.pollNext(leaseId);
  expect(next).not.toBeNull();
  const accepted = board.submit(leaseId, { task_id: (next as { task_id: string }).task_id, ...result });
  expect(accepted).toEqual({ accepted: true });
}

describe("serving-CP AgentTask runner composition (#847 P1-C)", () => {
  it("runs the full loop with the guest simulated concurrently", async () => {
    const { store, board, composed, root } = makeFixture();
    try {
      const created = composed.operations.createAgentTask({
        tenant: "tenant-a",
        requestKey: "req-p1c-2",
        input: { lease_id: LEASE, request: "zcode -p '17*3'" },
      });
      const row = {
        op_id: created.operation.op_id,
        operation_token: created.operation.operation_token,
        status: "PENDING" as const,
        input: created.operation.input as { task_id: string; lease_id: string; node_image_revision_id: string; request: string },
      };
      const running = composed.runner.runRow(row);
      // The guest polls and reports while the executor awaits.
      await guestRound(board, LEASE, { ok: true, output: "51" });
      expect(await running).toBe("SUCCEEDED");
      // Journal terminal + typed pointer + immutable persisted bytes.
      const readback = composed.operations.resultAgentTask({ tenant: "tenant-a", requestKey: "req-p1c-2" });
      expect(readback.status).toBe("SUCCEEDED");
      expect(readback.result?.result_sha256).toMatch(/^[a-f0-9]{64}$/);
      const persisted = readFileSync(join(root, readback.result!.result_ref), "utf8");
      expect(JSON.parse(persisted)).toMatchObject({ task_id: row.input.task_id, ok: true, output: "51" });
      // Digest matches the persisted bytes exactly.
      const { createHash } = await import("node:crypto");
      expect(createHash("sha256").update(persisted).digest("hex")).toBe(readback.result?.result_sha256);
    } finally {
      store.close();
    }
  });

  it("guest crash (no result ever) → dispatch timeout → typed FAILED", async () => {
    const { store, composed } = makeFixture({ dispatchTimeoutMs: 40 });
    try {
      const created = composed.operations.createAgentTask({
        tenant: "tenant-a",
        requestKey: "req-p1c-3",
        input: { lease_id: LEASE, request: "zcode -p 'hang'" },
      });
      const row = {
        op_id: created.operation.op_id,
        operation_token: created.operation.operation_token,
        status: "PENDING" as const,
        input: created.operation.input as { task_id: string; lease_id: string; node_image_revision_id: string; request: string },
      };
      // No guest ever polls: the executor times out, the runner FAILs the row.
      await expect(composed.runner.runRow(row)).resolves.toBe("FAILED");
      const readback = composed.operations.statusAgentTask({ tenant: "tenant-a", requestKey: "req-p1c-3" });
      expect(readback?.status).toBe("FAILED");
      expect(readback?.error).toContain("timed out");
    } finally {
      store.close();
    }
  });

  it("typed-disabled compositions: no agentBoot, no board, no tenant", () => {
    const root = mkdtempSync(join(tmpdir(), "p1c-disabled-"));
    temps.push(root);
    const store = new SqliteStore(":memory:");
    try {
      const base = {
        store,
        agentBoot: new AgentBootPublisher({ root, defaultKind: "zcode-llm-agent" }),
        agentTaskDispatch: new AgentTaskDispatchBoard(),
        workerOperations: {} as WorkerOperations,
        config: { effectiveTenant: "tenant-a" },
      };
      expect(composeServingAgentTaskRunner({ system: { ...base, agentBoot: null } })).toMatchObject({ disabled: expect.stringContaining("agentBoot") });
      expect(composeServingAgentTaskRunner({ system: { ...base, agentTaskDispatch: null } })).toMatchObject({ disabled: expect.stringContaining("dispatch board") });
      expect(composeServingAgentTaskRunner({ system: { ...base, config: { effectiveTenant: null } } })).toMatchObject({ disabled: expect.stringContaining("tenant") });
    } finally {
      store.close();
    }
  });

  it("OUTCOME_UNKNOWN recovery: persisted bytes publish idempotently on the next recover", async () => {
    const { store, board, composed, root } = makeFixture();
    try {
      const created = composed.operations.createAgentTask({
        tenant: "tenant-a",
        requestKey: "req-p1c-4",
        input: { lease_id: LEASE, request: "zcode -p 'A→B resume'" },
      });
      const row = {
        op_id: created.operation.op_id,
        operation_token: created.operation.operation_token,
        status: "PENDING" as const,
        input: created.operation.input as { task_id: string; lease_id: string; node_image_revision_id: string; request: string },
      };
      // Simulate the lost-response window: the guest executed and the result
      // bytes were persisted by a PREVIOUS run, but publication never
      // confirmed. Force it by writing the sink bytes then marking the row.
      const { FsAgentTaskResultSink } = await import("../src/agent-task-runner-compose.ts");
      const sink = new FsAgentTaskResultSink(root);
      const bytes = new TextEncoder().encode(JSON.stringify({ task_id: row.input.task_id, ok: true, output: "recovered" }, null, 2) + "\n");
      await sink.write(`agent-task-results/${row.input.task_id}/result.json`, bytes);
      composed.operations.startAgentTask({ tenant: "tenant-a", opId: row.op_id, operationToken: row.operation_token });
      composed.operations.markAgentTaskOutcomeUnknown({
        tenant: "tenant-a",
        opId: row.op_id,
        operationToken: row.operation_token,
        reason: "simulated lost response window",
      });
      // Recovery resolves from the persisted bytes without re-execution.
      const stats = await composed.recover();
      expect(stats.published).toBe(1);
      const readback = composed.operations.resultAgentTask({ tenant: "tenant-a", requestKey: "req-p1c-4" });
      expect(readback.status).toBe("SUCCEEDED");
      const persisted = readFileSync(join(root, readback.result!.result_ref), "utf8");
      expect(JSON.parse(persisted)).toMatchObject({ ok: true, output: "recovered" });
      void board;
    } finally {
      store.close();
    }
  });
});

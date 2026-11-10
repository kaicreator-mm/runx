/** #637/#633: project identity is a first-class immutable AgentTask input, not a note convention. */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAgentTaskTools } from "../src/tools/agent-task.ts";
import type { AgentTaskOperationsPort, AgentTaskOperationSnapshot } from "../src/tools/agent-task.ts";

const operation: AgentTaskOperationSnapshot = {
  op_id: "rop-a03-proj1",
  tenant: "tenant-tally",
  request_key: "runx-tally-01",
  kind: "agent_task",
  status: "PENDING",
  input_fingerprint: "a".repeat(64),
  input: { project_id: "tally" },
  output: null,
  error: null,
  created_at: "2026-11-11T00:00:00Z",
  updated_at: "2026-11-11T00:00:00Z",
};

describe("A03 MCP project_id on the single canonical AgentTask journal", () => {
  it("accepts a bounded tally project id and passes it through to the CP journal port", async () => {
    const port: AgentTaskOperationsPort = {
      createAgentTask: vi.fn(() => ({ kind: "created" as const, operation })),
      statusAgentTask: vi.fn(() => operation),
      resultAgentTask: vi.fn(() => ({ found: true, status: "PENDING", result: null, error: null })),
    };
    const tool = createAgentTaskTools(port, "tenant-tally").find((x) => x.name === "agent_task_create");
    expect(tool).toBeDefined();
    if (!tool) return;
    const schema = z.object(tool.inputSchema).strict();
    const args = {
      request_key: "runx-tally-01",
      lease_id: "lease-a01",
      project_id: "tally",
      request: "inspect knowledge.Store from the pinned tally commit",
    };
    const parsed = schema.parse(args);
    const result = await tool.run(parsed);
    expect(result.claim).toBe("created");
    expect(port.createAgentTask).toHaveBeenCalledWith({
      tenant: "tenant-tally",
      requestKey: args.request_key,
      input: {
        lease_id: args.lease_id,
        project_id: "tally",
        request: args.request,
      },
    });
    expect(z.object(tool.outputSchema).safeParse(result).success).toBe(true);

    // Malformed project names cannot be normalized into another project's journal.
    for (const invalid of ["", "../tally", "tally/child", "a".repeat(129), "TALLY"]) {
      expect(schema.safeParse({ ...args, project_id: invalid }).success).toBe(false);
    }
    // Existing callers remain valid; omitting project_id passes an identical legacy shape.
    const legacy = { request_key: "legacy-1", lease_id: "lease-a01", request: "legacy-task" };
    expect(schema.safeParse(legacy).success).toBe(true);
    await tool.run(schema.parse(legacy));
    expect(port.createAgentTask).toHaveBeenLastCalledWith({
      tenant: "tenant-tally",
      requestKey: "legacy-1",
      input: { lease_id: "lease-a01", request: "legacy-task" },
    });
  });
});

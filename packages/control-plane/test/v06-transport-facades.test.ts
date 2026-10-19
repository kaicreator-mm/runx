import { describe, expect, it, vi } from "vitest";
import { createV06CommandService } from "../src/v06-command-service.ts";
import { createV06HttpFacade, createV06McpFacade, createV06DockerStyleFacade } from "../src/v06-transport-facades.ts";

const principal = {
  principal_id: "principal-01", role: "admin" as const,
  authenticated_principal_tenant: "tenant-a",
  signed_assertion_tenant: "tenant-a", deployment_id: "cell-01", request_id: "req-01",
};
const command = {
  kind: "job.submit", request_id: "req-01", idempotency_key: "idem-01",
  input: { job_ref: "job-01" },
};
describe("A01 HTTP/MCP/Docker-style wrappers cannot become authorities", () => {
  it("parity across HTTP/MCP when principal is supplied only by trusted channel", async () => {
    const dispatched = vi.fn(async () => ({
      operation_id: "op-01", phase: "ADMITTED" as const, observed_at: "2026-10-12T08:00:00Z",
    }));
    const service = createV06CommandService({
      deployment: { tenant: "tenant-a", deployment_id: "cell-01" },
      ports: { commands: { "job.submit": dispatched }, queries: {} },
    });
    const readPrincipal = vi.fn(async () => principal);
    const http = createV06HttpFacade(service, readPrincipal);
    const mcp = createV06McpFacade(service, readPrincipal);
    expect((await http.postCommand(command)).status).toBe("OK");
    expect((await mcp.callCommandTool(command)).status).toBe("OK");
    expect(dispatched).toHaveBeenCalledTimes(2);
    expect(dispatched.mock.calls[0]).toEqual(dispatched.mock.calls[1]);
  });
  it("Docker-like unsupported must not bypass deployment-tenant gate", async () => {
    const service = createV06CommandService({
      deployment: { tenant: "tenant-a", deployment_id: "cell-01" },
      ports: { commands: {}, queries: {} },
    });
    const docker = createV06DockerStyleFacade(service, async () => ({
      ...principal, signed_assertion_tenant: "foreign",
    }));
    await expect(docker.command({ ...command, kind: "exposure.publish" })).rejects.toThrow();
  });
});

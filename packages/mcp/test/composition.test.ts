/**
 * M02 fake and production CP in-process integration oracles.
 * No cloud, provider mutations, external login, or paid model calls.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMcpHttpServer } from "../src/index.ts";
import type { ControlPlane } from "../../control-plane/src/server.ts";
import { createV06CommandService } from "../../control-plane/src/v06-command-service.ts";
import { composeM02McpTools } from "../../cli/src/mcp-composition.ts";
import { makeHarness, makeSpec } from "../../control-plane/test/fakes.ts";

function client() {
  return new Client({ name: "m02-integration-test", version: "0.6.3" });
}

function fakeCp() {
  const calls: Array<{ tenant: string; role: string }> = [];
  const service = createV06CommandService({
    deployment: { tenant: "tenant-a", deployment_id: "deployment-a" },
    ports: {
      commands: {
        "job.cancel": async ({ context }) => {
          calls.push({ tenant: context.effective_tenant, role: context.role });
          return {
            operation_id: "operation-1", phase: "COMPLETED",
            observed_at: "2026-11-01T00:00:00Z",
          };
        },
      },
      queries: {
        "job.status": async ({ context }) => {
          calls.push({ tenant: context.effective_tenant, role: context.role });
          return { state: "fake-status" };
        },
      },
    },
  });
  return {
    calls,
    cp: {
      v06CommandService: service,
      config: { deployment: "deployment-a", effectiveTenant: "tenant-a" },
    } as unknown as Pick<ControlPlane, "config" | "v06CommandService">,
  };
}

describe("M02 trusted CP command/query + official MCP SDK", () => {
  it("rejects unconfigured CP and refuses tool-name collisions before listener", () => {
    const { cp } = fakeCp();
    expect(() => composeM02McpTools({ ...cp, v06CommandService: null })).toThrow(/trusted live CP/);
    expect(() => composeM02McpTools({
      ...cp, config: { ...cp.config, effectiveTenant: null },
    })).toThrow(/trusted live CP/);
    const one = composeM02McpTools(cp);
    expect(one.tools.map(t => t.name)).toEqual(["v06_command", "v06_query"]);
    expect(() => composeM02McpTools(cp, { imageTools: [one.tools[0]!] })).toThrow(/duplicate/);
    const extension = {
      ...one.tools[0]!,
      name: "image_status",
    };
    const worker = { ...extension, name: "worker_status" };
    const withPorts = composeM02McpTools(cp, {
      imageTools: [extension], workerTools: [worker],
    });
    expect(withPorts.tools.map(t => t.name)).toEqual([
      "v06_command", "v06_query", "image_status", "worker_status",
    ]);
  });

  it("routes commands and queries through one CP, prevents caller tenant changes and viewer bypass", async () => {
    const { cp, calls } = fakeCp();
    const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
    const protocol = (await import("../src/index.ts")).buildMcpServer(composeM02McpTools(cp).tools);
    const mcp = client();
    await protocol.connect(sTransport);
    await mcp.connect(cTransport);
    try {
      const tools = await mcp.listTools();
      expect(tools.tools.map(t => t.name).sort()).toEqual(["v06_command", "v06_query"]);
      const command = await mcp.callTool({
        name: "v06_command",
        arguments: {
          kind: "job.cancel", request_id: "req-1", idempotency_key: "idem-1",
          input: { jobId: "job-1" },
        },
      });
      expect(command.isError).toBeFalsy();
      expect(command.structuredContent).toMatchObject({
        result: { status: "OK", outcome: { phase: "COMPLETED" } },
      });
      const query = await mcp.callTool({
        name: "v06_query",
        arguments: { kind: "job.status", resource_ref: "job-1" },
      });
      expect(query.structuredContent).toEqual({
        result: { status: "OK", result: { state: "fake-status" } },
      });
      const prior = calls.length;
      const tenantOverride = await mcp.callTool({
        name: "v06_command",
        arguments: {
          kind: "job.cancel", request_id: "req-2", idempotency_key: "idem-2",
          input: { tenant: "foreign-tenant" },
        },
      });
      expect(tenantOverride.isError).toBe(true);
      expect(calls).toHaveLength(prior);
      const cellSpoof = await mcp.callTool({
        name: "v06_query",
        arguments: { kind: "job.status", resource_ref: "job-1", cell: "foreign-cell" },
      });
      expect(cellSpoof.isError).toBe(true);
      expect(calls).toHaveLength(prior);
      const requestedDeployment = await mcp.callTool({
        name: "v06_command",
        arguments: {
          kind: "job.cancel", request_id: "req-3", idempotency_key: "idem-3",
          input: { jobId: "job-1" },
          deployment_id: "foreign-deployment",
        },
      });
      expect(requestedDeployment.isError).toBe(true);
      expect(calls).toHaveLength(prior);
      const spoof = await mcp.callTool({
        name: "v06_query",
        arguments: { kind: "job.status", resource_ref: "job-1", effective_tenant: "foreign-tenant" },
      });
      expect(spoof.isError).toBe(true);
      expect(calls).toHaveLength(prior);
      expect(calls).toEqual([
        { tenant: "tenant-a", role: "operator" },
        { tenant: "tenant-a", role: "operator" },
      ]);
    } finally {
      await mcp.close();
      await protocol.close();
    }
  });

  it("rejects snake_case and camelCase authority alias probes before any CP query or command effect", async () => {
    const { cp, calls } = fakeCp();
    const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
    const protocol = (await import("../src/index.ts")).buildMcpServer(composeM02McpTools(cp).tools);
    const mcp = client();
    await protocol.connect(sTransport);
    await mcp.connect(cTransport);
    try {
      const authorityFields = [
        "tenant", "tenant_id", "tenantId",
        "selected_tenant", "selectedTenant",
        "effective_tenant", "effectiveTenant",
        "deployment", "deployment_id", "deploymentId",
        "cell", "cell_id", "cellId", "cell_profile", "cellProfile",
        "provider", "provider_id", "providerId",
        "principal", "principal_id", "principalId", "role",
        "authenticated_principal_tenant", "authenticatedPrincipalTenant",
        "signed_assertion_tenant", "signedAssertionTenant",
      ];
      for (const field of authorityFields) {
        const q = await mcp.callTool({
          name: "v06_query",
          arguments: { kind: "job.status", resource_ref: "job-1", [field]: "foreign" },
        });
        expect(q.isError, `query should reject authority field ${field}`).toBe(true);
        expect(calls, `query ${field} must not reach CP`).toHaveLength(0);
        const cmd = await mcp.callTool({
          name: "v06_command",
          arguments: {
            kind: "job.cancel", request_id: "req-deny-1",
            idempotency_key: "idem-deny-1", input: { jobId: "job-1" },
            [field]: "foreign",
          },
        });
        expect(cmd.isError, `command should reject authority field ${field}`).toBe(true);
        expect(calls, `command ${field} must not reach CP`).toHaveLength(0);
      }
      const accepted = await mcp.callTool({
        name: "v06_query",
        arguments: { kind: "job.status", resource_ref: "job-1" },
      });
      expect(accepted.isError).toBeFalsy();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toEqual({ tenant: "tenant-a", role: "operator" });
    } finally {
      await mcp.close();
      await protocol.close();
    }
  });

  it("authenticates the official HTTP client before ANY CP effect", async () => {
    const { cp, calls } = fakeCp();
    const server = await startMcpHttpServer({
      token: "a".repeat(43), tools: composeM02McpTools(cp).tools,
    });
    try {
      const badClient = client();
      const bad = new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
        requestInit: { headers: { authorization: "Bearer " + "x".repeat(43) } },
      });
      await expect(badClient.connect(bad)).rejects.toThrow();
      expect(calls).toHaveLength(0);

      const goodClient = client();
      await goodClient.connect(new StreamableHTTPClientTransport(new URL(`${server.url}/mcp`), {
        requestInit: { headers: { authorization: "Bearer " + "a".repeat(43) } },
      }));
      try {
        const result = await goodClient.callTool({
          name: "v06_query", arguments: { kind: "job.status", resource_ref: "job-1" },
        });
        expect(result.isError).toBeFalsy();
        expect(calls).toHaveLength(1);
      } finally {
        await goodClient.close();
      }
    } finally {
      await server.close();
    }
  });

  it("persists an actual MCP-command-created job across real CP restart, preserving idempotency", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "runx-m02-"));
    const dbPath = path.join(dir, "real-cp.sqlite");
    const makeRealCp = () => makeHarness({
      dbPath, deployment: "deployment-a", effectiveTenant: "tenant-a",
    }, {
      v06DeploymentDomain: { tenant: "tenant-a", deployment_id: "deployment-a" },
    });
    const spec = makeSpec({
      job: { tenant: "tenant-a", idempotency_key: "m02-job-1" },
    });
    const command = {
      kind: "job.submit",
      request_id: "req-m02-1",
      idempotency_key: "m02-submit-1",
      input: spec,
    };
    let jobId = "";
    try {
      const a = makeRealCp();
      try {
        expect(a.cp.config.dbPath).toBe(dbPath);
        const tools = composeM02McpTools(a.cp).tools;
        const submit = tools.find(t => t.name === "v06_command")!;
        const result = await submit.run(command);
        expect(result).toMatchObject({
          result: { status: "OK", outcome: { phase: "ADMITTED" } },
        });
        const job = a.store.getJobByIdempotencyKey("tenant-a", "m02-job-1");
        expect(job).toBeDefined();
        jobId = job!.job_id;
        const query = tools.find(t => t.name === "v06_query")!;
        const read = await query.run({ kind: "job.status", resource_ref: jobId });
        expect(read).toMatchObject({
          result: { status: "OK", result: { job: { job_id: jobId } } },
        });
      } finally {
        await a.cp.close();
      }
      const b = makeRealCp();
      try {
        const tools = composeM02McpTools(b.cp).tools;
        const query = tools.find(t => t.name === "v06_query")!;
        const afterRestart = await query.run({ kind: "job.status", resource_ref: jobId });
        expect(afterRestart).toMatchObject({
          result: { status: "OK", result: { job: { job_id: jobId } } },
        });
        const replay = await tools.find(t => t.name === "v06_command")!.run(command);
        expect(replay).toMatchObject({
          result: { status: "OK", outcome: { operation_id: jobId } },
        });
        expect(b.store.getJobByIdempotencyKey("tenant-a", "m02-job-1")?.job_id).toBe(jobId);
        const forgedCp = {
          ...b.cp,
          config: { ...b.cp.config, effectiveTenant: "foreign" },
        };
        const forgedQuery = composeM02McpTools(forgedCp).tools.find(t => t.name === "v06_query")!;
        await expect(forgedQuery.run({
          kind: "job.status", resource_ref: jobId,
        })).rejects.toThrow();
      } finally {
        await b.cp.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

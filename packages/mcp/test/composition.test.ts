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
import { buildSystem } from "../../cli/src/compose.ts";
import { loadConfig } from "../../cli/src/config.ts";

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

  it("uses the actual file-backed CP store and preserves durable service state across restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "runx-m02-"));
    const dbPath = path.join(dir, "real-cp.sqlite");
    const config = loadConfig("", {}, {
      deployment: "deployment-a", tenant: "tenant-a", dbPath,
      providers: { fake: true }, storage: { scheme: "mem" },
      v06: { workspace: { enabled: true, profileRef: "approved-workspace-profile" } },
    }).config;
    const read = async (system: ReturnType<typeof buildSystem>) => {
      const tools = composeM02McpTools(system.cp).tools;
      const query = tools.find(t => t.name === "v06_query");
      expect(query).toBeDefined();
      return query!.run({ kind: "service.status", resource_ref: "service-1" });
    };
    try {
      const a = buildSystem(config, { env: {} });
      try {
        expect(a.cp.config.dbPath).toBe(dbPath);
        a.cp.store.createV06ProductRecord({
          effective_tenant: "tenant-a", record_kind: "service",
          record_id: "service-1", state: "READY",
          payload: { generation: 1 },
          create_request_key: "m02-record-1",
          created_at: "2026-11-01T00:00:00Z",
          updated_at: "2026-11-01T00:00:00Z",
        });
        expect(await read(a)).toMatchObject({
          result: { status: "OK", result: { state: "READY", payload: { generation: 1 } } },
        });
      } finally {
        await a.dispose();
      }
      const b = buildSystem(config, { env: {} });
      try {
        expect(await read(b)).toMatchObject({
          result: { status: "OK", result: { record_id: "service-1", state: "READY" } },
        });
        const wrong = { ...b.cp, config: { ...b.cp.config, effectiveTenant: "foreign" } };
        expect(() => composeM02McpTools(wrong)).not.toThrow();
        // The CP service still enforces the original deployment tenant,
        // even when a forged outer adapter config is injected into a test.
        const forged = composeM02McpTools(wrong).tools.find(t => t.name === "v06_query")!;
        await expect(forged.run({ kind: "service.status", resource_ref: "service-1" })).rejects.toThrow();
      } finally {
        await b.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/**
 * M01 protocol oracle set — official pinned SDK over in-memory and real
 * loopback HTTP transports. All tools are deterministic fakes; no cloud,
 * provider, or paid endpoints are contacted.
 * Oracle ids: M01-MEM-01, M01-MEM-NEG-01, M01-MEM-NEG-02, M01-HTTP-01,
 * M01-HTTP-02, M01-HTTP-03, M01-HTTP-NEG-01 (invalid bearer),
 * M01-HTTP-NEG-02 (missing bearer), M01-HTTP-NEG-03 (unknown path),
 * M01-HTTP-NEG-04 (bounded body), M01-HTTP-NEG-05 (GET on stateless /mcp),
 * M01-HTTP-NEG-06 (unknown tool), M01-HTTP-NEG-07 (non-loopback binding),
 * M01-STOP-01 (graceful stop).
 */
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import {
  buildMcpServer,
  createLoopbackToken,
  startMcpHttpServer,
  type McpToolDefinition,
} from "../src/index.ts";

const echoTool: McpToolDefinition = {
  name: "echo",
  description: "Deterministic echo fixture returning the validated input.",
  inputSchema: { message: z.string() },
  outputSchema: { echo: z.string() },
  run: async (args) => ({ echo: String(args["message"]) }),
};

const failTool: McpToolDefinition = {
  name: "fail_always",
  description: "Deterministic failing fixture for structured safe output.",
  inputSchema: {},
  outputSchema: { note: z.string() },
  run: async () => {
    throw new Error("internal secret stack detail that must never leak");
  },
};

function makeClient(): Client {
  return new Client({ name: "m01-oracle", version: "0.1.0" });
}

function extractText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as Array<{ type: string; text?: string }>)
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

async function postMcp(
  url: string,
  headers: Record<string, string>,
  body: string,
): Promise<Response> {
  return fetch(`${url}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body,
  });
}

const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "raw-probe", version: "0.0.0" },
  },
});

describe("M01 in-memory (official InMemoryTransport)", () => {
  it("M01-MEM-01: client initialize + tools/list + tools/call over linked pair", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = makeClient();
    const server = buildMcpServer([echoTool]);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("echo");
    const result = await client.callTool({ name: "echo", arguments: { message: "ping" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ echo: "ping" });
    await client.close();
    await server.close();
  });

  it("M01-MEM-NEG-01: unknown tool is refused as an error result, not executed", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = makeClient();
    const server = buildMcpServer([echoTool]);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({ name: "missing_tool", arguments: {} });
    expect(result.isError).toBe(true);
    expect(extractText(result)).toContain("missing_tool");
    await client.close();
    await server.close();
  });

  it("M01-MEM-NEG-02: invalid tool arguments are refused by schema validation", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = makeClient();
    const server = buildMcpServer([echoTool]);
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({ name: "echo", arguments: { message: 123 } });
    expect(result.isError).toBe(true);
    expect(extractText(result)).toContain("message");
    await client.close();
    await server.close();
  });
});

describe("M01 Streamable HTTP /mcp with one loopback token", () => {
  it("M01-HTTP-01..03: real SDK client initializes, lists, calls over HTTP", async () => {
    const token = createLoopbackToken();
    const handle = await startMcpHttpServer({ token, tools: [echoTool, failTool] });
    try {
      expect(handle.host).toBe("127.0.0.1");
      const client = makeClient();
      const transport = new StreamableHTTPClientTransport(new URL(`${handle.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      });
      await client.connect(transport);
      const who = client.getServerVersion();
      expect(who?.name).toBe("ecf-mcp");
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual(["echo", "fail_always"]);
      const result = await client.callTool({ name: "echo", arguments: { message: "over-http" } });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ echo: "over-http" });
      await client.close();
    } finally {
      await handle.close();
    }
  });

  it("M01-HTTP-NEG-07: non-loopback and wildcard hosts fail before socket bind", async () => {
    const token = createLoopbackToken();
    // Never open a public interface even if the caller possesses a token.
    for (const host of ["0.0.0.0", "::", "192.0.2.1", "2001:db8::1", "127.0.0.1.example.net", "127.0.0.256", ""]) {
      await expect(startMcpHttpServer({ token, tools: [echoTool], host })).rejects.toMatchObject({
        code: "MCP_NON_LOOPBACK_ADDRESS",
      });
    }
    // Exact loopback retains the established positive behavior.
    const handle = await startMcpHttpServer({ token, tools: [echoTool], host: "127.0.0.1" });
    try {
      expect(handle.host).toBe("127.0.0.1");
      const response = await postMcp(handle.url, { authorization: `Bearer ${token}` }, INITIALIZE_BODY);
      expect(response.status).toBe(200);
    } finally {
      await handle.close();
    }
  });

  it("M01-HTTP-NEG-01: invalid bearer is refused with 401 before protocol parsing", async () => {
    const token = createLoopbackToken();
    const handle = await startMcpHttpServer({ token, tools: [echoTool] });
    try {
      const wrong = await postMcp(handle.url, { authorization: `Bearer ${"x".repeat(token.length)}` }, INITIALIZE_BODY);
      expect(wrong.status).toBe(401);
      expect(wrong.headers.get("www-authenticate")).toContain("Bearer");
      const realClient = makeClient();
      const badTransport = new StreamableHTTPClientTransport(new URL(`${handle.url}/mcp`), {
        requestInit: { headers: { authorization: "Bearer definitely-wrong" } },
      });
      await expect(realClient.connect(badTransport)).rejects.toThrow();
    } finally {
      await handle.close();
    }
  });

  it("M01-HTTP-NEG-02: missing bearer is refused with 401", async () => {
    const token = createLoopbackToken();
    const handle = await startMcpHttpServer({ token, tools: [echoTool] });
    try {
      const anonymous = await postMcp(handle.url, {}, INITIALIZE_BODY);
      expect(anonymous.status).toBe(401);
      const body = (await anonymous.json()) as { error: string };
      expect(body.error).toContain("bearer");
    } finally {
      await handle.close();
    }
  });

  it("M01-HTTP-NEG-03: non-/mcp paths answer 404", async () => {
    const token = createLoopbackToken();
    const handle = await startMcpHttpServer({ token, tools: [echoTool] });
    try {
      const res = await fetch(`${handle.url}/other`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: INITIALIZE_BODY,
      });
      expect(res.status).toBe(404);
    } finally {
      await handle.close();
    }
  });

  it("M01-HTTP-NEG-04: oversized request body is bounded away with 413", async () => {
    const token = createLoopbackToken();
    const handle = await startMcpHttpServer({ token, tools: [echoTool], maxRequestBodyBytes: 64 });
    try {
      const oversized = await postMcp(
        handle.url,
        { authorization: `Bearer ${token}` },
        JSON.stringify({ pad: "y".repeat(512) }),
      );
      expect(oversized.status).toBe(413);
    } finally {
      await handle.close();
    }
  });

  it("M01-HTTP-NEG-05: GET stream on stateless /mcp is refused with 405", async () => {
    const token = createLoopbackToken();
    const handle = await startMcpHttpServer({ token, tools: [echoTool] });
    try {
      const res = await fetch(`${handle.url}/mcp`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toContain("POST");
    } finally {
      await handle.close();
    }
  });

  it("M01-HTTP-NEG-06: unknown tool over HTTP yields an error result; thrown tool stays redacted", async () => {
    const token = createLoopbackToken();
    const handle = await startMcpHttpServer({ token, tools: [echoTool, failTool] });
    try {
      const client = makeClient();
      const transport = new StreamableHTTPClientTransport(new URL(`${handle.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      });
      await client.connect(transport);
      const missing = await client.callTool({ name: "missing_tool", arguments: {} });
      expect(missing.isError).toBe(true);
      expect(extractText(missing)).toContain("missing_tool");
      const failed = await client.callTool({ name: "fail_always", arguments: {} });
      expect(failed.isError).toBe(true);
      expect(extractText(failed)).not.toContain("internal secret stack detail");
      await client.close();
    } finally {
      await handle.close();
    }
  });
});

describe("M01 lifecycle", () => {
  it("M01-STOP-01: graceful stop closes the listener; reconnect is refused; close is idempotent", async () => {
    const token = createLoopbackToken();
    const handle = await startMcpHttpServer({ token, tools: [echoTool] });
    await handle.close();
    await expect(handle.close()).resolves.toBeUndefined();
    await expect(postMcp(handle.url, { authorization: `Bearer ${token}` }, INITIALIZE_BODY)).rejects.toThrow();
  });
});

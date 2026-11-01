/**
 * M01 standard MCP protocol server — official pinned SDK, one Streamable HTTP
 * `/mcp` endpoint guarded by a single loopback bearer token. This package has
 * no cloud/control-plane/provider semantics: tools are injected by the caller
 * as plain JSON-in/JSON-out definitions and every protocol effect stays inside
 * this file's bounded server loop.
 */
import { createServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** Bytes bound applied to structured tool output before it is sent back. */
const MAX_STRUCTURED_OUTPUT_BYTES = 256 * 1024;

/** Default POST body bound delegated to the SDK transport (over-bound ⇒ 413). */
const DEFAULT_MAX_REQUEST_BODY_BYTES = 1024 * 1024;

const DEFAULT_MCP_PATH = "/mcp";
const DEFAULT_HOST = "127.0.0.1";

/** Fail-closed listener admission: never publish the single-token MCP admin endpoint. */
export class McpListenAddressError extends Error {
  readonly code = "MCP_NON_LOOPBACK_ADDRESS" as const;
  constructor() {
    super("MCP listener must bind to a loopback address");
    this.name = "McpListenAddressError";
  }
}

function isLoopbackListenHost(host: string): boolean {
  if (host === "localhost" || host === "::1") return true;
  // IP parsing rejects malformed dotted quads, DNS names, mapped/public IPv6
  // and octal/hex representations that could resolve outside loopback.
  return isIP(host) === 4 && host.split(".")[0] === "127";
}


/**
 * A caller-supplied deterministic tool. `run` receives the zod-validated
 * arguments and must return a JSON object; the server turns it into a
 * structured tool result, or a redacted `isError` result when it throws or
 * exceeds the output bound. Nothing here may reach into provider/CP paths.
 */
export interface McpToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: z.ZodRawShape;
  outputSchema: z.ZodRawShape;
  run: (args: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

export interface McpHttpServerOptions {
  /** The single loopback bearer token; every /mcp request must present it. */
  token: string;
  tools: readonly McpToolDefinition[];
  host?: string;
  port?: number;
  mcpPath?: string;
  maxRequestBodyBytes?: number;
}

export interface McpHttpServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly mcpPath: string;
  close: () => Promise<void>;
}

/** Cryptographically random loopback token (base64url, 256-bit entropy). */
export function createLoopbackToken(): string {
  return randomBytes(32).toString("base64url");
}

function constantTimeTokenEquals(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    // Burn a comparison anyway so length differences are not observable.
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

function extractBearerToken(authorization: string | undefined): string | null {
  if (authorization === undefined) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return match?.[1] ?? null;
}

/**
 * Build the MCP server instance (official SDK `McpServer`) with the given
 * tool set registered. Exported so the same protocol logic can be exercised
 * over the official in-memory transport and over real HTTP.
 */
export function buildMcpServer(tools: readonly McpToolDefinition[]): McpServer {
  const mcpServer = new McpServer(
    { name: "ecf-mcp", version: "0.1.0" },
    { instructions: "ECF local MCP boundary: loopback token required; tools are injected, not discovered." },
  );
  for (const tool of tools) {
    mcpServer.registerTool(
      tool.name,
      {
        title: tool.title ?? tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
      },
      async (args) => toCallToolResult(tool, (args ?? {}) as Record<string, unknown>),
    );
  }
  return mcpServer;
}

async function toCallToolResult(tool: McpToolDefinition, args: Record<string, unknown>): Promise<CallToolResult> {
  try {
    const structured = await tool.run(args);
    const serialized = JSON.stringify(structured);
    if (Buffer.byteLength(serialized, "utf8") > MAX_STRUCTURED_OUTPUT_BYTES) {
      return {
        content: [{ type: "text", text: "tool output exceeds the structured output bound" }],
        isError: true,
      };
    }
    return {
      content: [{ type: "text", text: serialized }],
      structuredContent: structured,
    };
  } catch {
    // Structured safe output: failures surface as protocol results, never as
    // leaked internals (stack traces, environment details, provider errors).
    return {
      content: [{ type: "text", text: "tool execution failed" }],
      isError: true,
    };
  }
}

/**
 * Start the Streamable HTTP `/mcp` endpoint bound to the loopback interface.
 * Stateless mode (no session IDs, JSON responses), one fresh transport plus
 * one fresh `McpServer` per request so concurrent tool calls stay isolated.
 */
export function startMcpHttpServer(options: McpHttpServerOptions): Promise<McpHttpServerHandle> {
  const host = options.host ?? DEFAULT_HOST;
  // Validate before creating a server or opening a socket. Public/wildcard
  // interfaces are forbidden even when an authenticated token is configured.
  if (!isLoopbackListenHost(host)) {
    return Promise.reject(new McpListenAddressError());
  }
  const mcpPath = options.mcpPath ?? DEFAULT_MCP_PATH;
  const maxRequestBodyBytes = options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
  const token = options.token;
  const tools = options.tools;

  return new Promise<McpHttpServerHandle>((resolve, reject) => {
    const httpServer: HttpServer = createServer((req, res) => {
      void handleHttpRequest(httpServer, req, res, { token, tools, mcpPath, maxRequestBodyBytes, host });
    });
    httpServer.on("clientError", (_err, socket) => {
      socket.destroy();
    });

    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolveClose, rejectClose) => {
        httpServer.close((err) => (err ? rejectClose(err) : resolveClose()));
        httpServer.closeAllConnections();
      });
    };

    httpServer.once("error", reject);
    httpServer.listen(options.port ?? 0, host, () => {
      const address = httpServer.address();
      if (address === null || typeof address === "string") {
        reject(new Error(`unexpected loopback listener address: ${String(address)}`));
        return;
      }
      httpServer.removeListener("error", reject);
      httpServer.once("error", () => {});
      resolve({
        url: `http://${host === "::1" ? "[::1]" : host}:${address.port}`,
        host,
        port: address.port,
        mcpPath,
        close,
      });
    });
  });
}

interface HandlerConfig {
  token: string;
  tools: readonly McpToolDefinition[];
  mcpPath: string;
  maxRequestBodyBytes: number;
  host: string;
}

async function handleHttpRequest(
  httpServer: HttpServer,
  req: IncomingMessage,
  res: ServerResponse,
  config: HandlerConfig,
): Promise<void> {
  try {
    const pathname = new URL(req.url ?? "/", `http://${config.host === "::1" ? "[::1]" : config.host}`).pathname;
    if (pathname !== config.mcpPath) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const presented = extractBearerToken(req.headers.authorization);
    if (presented === null || !constantTimeTokenEquals(presented, config.token)) {
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": 'Bearer realm="ecf-mcp"',
      });
      res.end(JSON.stringify({ error: "invalid or missing bearer token" }));
      return;
    }
    if (req.method === "GET") {
      // Stateless request/response profile: this server never sends
      // server-initiated notifications, so the standalone SSE stream of the
      // Streamable HTTP spec is refused (405 is the spec-sanctioned answer).
      res.writeHead(405, { allow: "POST, DELETE" });
      res.end();
      return;
    }

    // Fresh stateless transport + server per request; the transport enforces
    // the request body bound itself (Content-Length or streamed, 413 early).
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: config.maxRequestBodyBytes,
    });
    res.on("close", () => {
      void transport.close();
    });
    const mcpServer = buildMcpServer(config.tools);
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res);
  } catch {
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
    }
    if (!res.writableEnded) {
      res.end(JSON.stringify({ error: "internal server error" }));
    }
    httpServer.emit("mcpRequestError");
  }
}

/**
 * @ecf/mcp public surface — protocol-only MCP boundary for ECF.
 * No cloud, provider, or control-plane semantics live in this package.
 */
export {
  buildMcpServer,
  createLoopbackToken,
  startMcpHttpServer,
  type McpHttpServerHandle,
  type McpHttpServerOptions,
  type McpToolDefinition,
} from "./server.ts";

/**
 * @ecf/mcp public surface — protocol-only MCP boundary for ECF.
 * No cloud, provider, or control-plane semantics live in this package.
 */
export { createImageOperationTools } from "./tools/image.ts";
export type { ImageOperationsPort, ImageOperationSnapshot } from "./tools/image.ts";

export {
  buildMcpServer,
  createLoopbackToken,
  startMcpHttpServer,
  type McpHttpServerHandle,
  type McpHttpServerOptions,
  type McpToolDefinition,
} from "./server.ts";

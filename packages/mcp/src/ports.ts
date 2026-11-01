/**
 * M02 protocol-layer extension seam: future M03 (image) and M04 (worker)
 * tool definitions are injected through typed optional ports, without editing
 * the central CLI command registry or the M01 HTTP transport.
 *
 * No provider, control-plane or account authority is imported here.
 */
import type { McpToolDefinition } from "./server.ts";

export interface McpOperationExtensionPorts {
  readonly imageTools?: readonly McpToolDefinition[];
  readonly workerTools?: readonly McpToolDefinition[];
}

export function composeMcpOperationTools(
  core: readonly McpToolDefinition[],
  extensions: McpOperationExtensionPorts = {},
): readonly McpToolDefinition[] {
  const tools = [...core, ...(extensions.imageTools ?? []), ...(extensions.workerTools ?? [])];
  const names = new Set<string>();
  for (const tool of tools) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool.name) || names.has(tool.name)) {
      throw new Error("duplicate or invalid MCP operation tool name");
    }
    names.add(tool.name);
  }
  return Object.freeze(tools);
}

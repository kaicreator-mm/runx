/**
 * @ecf/mcp public surface — protocol-only MCP boundary for ECF.
 * No cloud, provider, or control-plane semantics live in this package.
 */
export { createImageOperationTools } from "./tools/image.ts";
export { createWorkerOperationTools } from "./tools/worker.ts";
// A03 tools reuse the CP agent_task resource journal; never own task storage.
export { createAgentTaskTools } from "./tools/agent-task.ts";
export type { AgentTaskOperationsPort, AgentTaskOperationSnapshot } from "./tools/agent-task.ts";
export type { WorkerListPage, WorkerOperationsPort, WorkerSnapshot } from "./tools/worker.ts";
export type { ImageOperationsPort, ImageOperationSnapshot } from "./tools/image.ts";
// M05 Worker SSH trust path (SUPPORT-M05-SSH).
export { createWorkerSshTools } from "./tools/ssh.ts";
export type {
  WorkerSshClientConfig,
  WorkerSshGatewayFact,
  WorkerSshInfoPort,
  WorkerSshInfoResult,
  WorkerSshTargetFact,
} from "./tools/ssh.ts";

export {
  buildMcpServer,
  createLoopbackToken,
  startMcpHttpServer,
  type McpHttpServerHandle,
  type McpHttpServerOptions,
  type McpToolDefinition,
} from "./server.ts";

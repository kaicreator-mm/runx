/**
 * T08 supervisor module — the shared execution lifecycle authority and the
 * independent gate watchdog composition (F-D01/F-D02/F-D03).
 */
export {
  ExecutionSupervisor,
  SupervisedExecutionFailure,
} from "./execution-supervisor.ts";
export type {
  ExecutionSupervisorOptions,
  SupervisedExecutionPorts,
  SupervisedMonitorOutcome,
  SupervisedMonitorPort,
  SupervisedRunIo,
  SupervisedTeardownResult,
  SupervisedTerminalOutcome,
  SupervisedWatchdogBinding,
  SupervisedWatchdogPort,
} from "./execution-supervisor.ts";

export {
  GateWatchdogService,
  clearWatchdogRunDir,
} from "./watchdog-service.ts";
export type {
  GateWatchdogServiceOptions,
  WatchdogCutReceipt,
} from "./watchdog-service.ts";

export { killProcessTree } from "./process-tree.ts";
export type { TreeKillSignal } from "./process-tree.ts";

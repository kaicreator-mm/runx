/**
 * @ecf/node-agent — the only常驻 component inside a worker (§11).
 * Outbound-only, epoch-fenced (§17.3), local reaper deadman (§17.4).
 * Explicit public API — composition happens in @ecf/cli.
 */
export {
  AGENT_ENV_MAP,
  AgentConfigSchema,
  RuntimeBackendSchema,
  dnsProbeFromConfig,
  loadAgentConfig,
  parseAgentTokenLoose,
  type AgentConfig,
  type AgentConfigInput,
  type AgentTokenParts,
  type RuntimeBackend,
} from "./config.ts";

export {
  AgentTaskRunner,
  agentTaskResultDigest,
  type AgentTaskExecutor,
  type AgentTaskResultSink,
  type AgentTaskRunnerEvents,
  type AgentTaskRunnerOptions,
  type AgentTaskRunnerPort,
  type RunnerResultPointer,
  type RunnerTaskRow,
} from "./agent-task-runner.ts";

export {
  HttpControlPlaneClient,
  type ControlPlaneClient,
  type FetchInitLike,
  type FetchLike,
  type FetchResponseLike,
  type HttpControlPlaneClientOptions,
} from "./client.ts";

export {
  CliContainerRuntime,
  ContainerdRuntime,
  DockerRuntime,
  ProcessRuntime,
  buildChildEnv,
  type CliRuntimeOptions,
  type ContainerRuntime,
  type ProcessRuntimeOptions,
  type RunOptions,
  type RunResult,
  type RuntimeRefInput,
  type SpawnFn,
} from "./runtime.ts";

export {
  LogStreamer,
  splitToBytes,
  type LogStreamMeta,
  type LogStreamerOptions,
  type TimerHandle,
} from "./logs.ts";

export {
  NetworkAccountant,
  ipv4InCidr,
  ipv4ToNumber,
  makeDefaultClassifier,
  parseProcNetDev,
  procNetDevCounterSource,
  type CounterSource,
  type DefaultClassifierOptions,
  type NetCounters,
  type NetworkAccountantOptions,
  type PeriodicReportContext,
  type TrafficClass,
  type TrafficClassifier,
} from "./accounting.ts";

export {
  JobRunner,
  sanitizeJobEnv,
  type JobExecutor,
  type JobRunnerOptions,
} from "./runner.ts";

export {
  LocalReaper,
  type ExitFn,
  type HeartbeatFenceInfo,
  type LocalReaperOptions,
  type ReaperClock,
  type ReaperTrip,
  type ReaperTripReason,
} from "./reaper.ts";

export {
  AgentLoop,
  defaultAgentResources,
  type AgentLoopClock,
  type AgentLoopOptions,
  type AgentResources,
} from "./agent.ts";

export {
  checkpointStorageDirFromEnv,
  composeAgentMainPorts,
  createAgentRuntimeRevisionLookup,
  createFsStorage,
  createRuntimeFor,
  main,
} from "./main.ts";

export {
  ProductionGateBoundary,
  type JobGateBoundary,
  type GatePreparation,
  type GateRuntimeLike,
} from "./gate.ts";

export {
  HostNetworkProvisioner,
  ProvisionedGateBoundary,
  JOB_PREFIX_CIDR,
  masqueradeRulePresent,
  NAT_CHAIN,
  NAT_RULE_COMMENT,
  NAT_TABLE,
  NAT_TABLE_RULESET,
  SYSCTL_KEY,
  SYSCTL_PERSIST_PATH,
  type HostProvisionReport,
  type HostProvisionStatus,
  type HostProvisionerOptions,
} from "./host-provision.ts";

export { NodeCheckpointCommandBridge } from "./checkpoint-bridge.ts";

export {
  buildWorkloadArgv,
  OciGatedRuntime,
  ociGatedContainerNames,
  ownerLabels,
  type GatedOciSupportVerdict,
  type HolderTargetGateRuntime,
  type OciGatedLaneRuntime,
  type OciGatedLaunchPolicy,
  type OciGatedPrepared,
  type OciGatedPrepareRequest,
  type OciGatedRuntimeOptions,
  type OciGatedTeardownResult,
  type RevisionBackedJobLane,
  type RevisionBackedJobResolution,
} from "./oci-gated-runtime.ts";
/**
 * Authorized CHK003 checkpoint-restore surface (CHK003 SEC1, #200). Only the
 * real restorer boundary, the closed result boundary, and their pure types are
 * public package API. The staged proof mint/install helpers
 * (`verifyStagedCheckpointRestore`, `installValidatedCheckpointRestore`), the
 * archive validator/extractor pair, staging cleanup, and the proof types
 * (`ValidatedStagedRestore`, `ValidatedArchiveInventory`,
 * `CheckpointArchiveSafetyScope`) are package-internal install-authority
 * surfaces: no package-level route may mint install authority outside the
 * `createCheckpointRestorer` chain (in-package direct-construction adversarial
 * tests import them from the module file, not from here).
 */
export {
  createCheckpointRestoreOutcome,
  createCheckpointRestorer,
  type CheckpointRestoreDeps,
  type CheckpointRestoreInput,
  type CheckpointRestoreLimitAuthority,
  type CheckpointRestoreOutcome,
  type CheckpointRestoreReadPort,
  type CheckpointRestorer,
  type CheckpointRestoreStatus,
} from "./checkpoint-restore.ts";
/**
 * @ecf/cli — the ECF composition root (§21 M6). The ONLY package allowed to
 * import every workspace package (CONVENTIONS rule 4 exception).
 *
 * Run: `node packages/cli/src/main.ts --help`
 * Public API (used by tests and embedders): config loading, system
 * composition, the control-plane HTTP client, the CLI entry and the local
 * AC1+AC2 self-test runner.
 */
export {
  CliConfigSchema,
  loadConfig,
  envOverrides,
  deepMerge,
  defaultControlPlaneUrl,
} from "./config.ts";
export type {
  CliConfig,
  CliAliyunConfig,
  CliTencentConfig,
  CliProviders,
  CliStorage,
  CliListen,
  CliWoodpecker,
  CliVerify,
  CliTuning,
  LoadedConfig,
} from "./config.ts";

export {
  buildSystem,
  buildRegistry,
  buildStorage,
  controlPlaneConfig,
  hasAliyunCredentials,
  hasTencentCredentials,
  resolveStorageEndpoint,
  v06DeploymentDomain,
} from "./compose.ts";
export type { System, BuildSystemOptions, BuildRegistryOptions, BuiltRegistry } from "./compose.ts";

export { CpClient } from "./http-client.ts";
export type {
  CpClientOptions,
  CliFetch,
  JobWire,
  LogWire,
  ArtifactWire,
  EvidenceWire,
  LeaseWire,
  PoolNodeWire,
  PoolStateWire,
} from "./http-client.ts";

export { runCli, USAGE, COMMAND_HELP } from "./main.ts";
export { defaultContext, formatTable, resolveCpTarget } from "./context.ts";
export type { CommandContext } from "./context.ts";

export { runE2e } from "./e2e.ts";
export type { E2eCheck, E2eResult, RunE2eOptions } from "./e2e.ts";

// v0.6 U01/X01 operator config + projection surface.
export * from "./v06-product-config.ts";
export { runV06Config } from "./commands/v06-config.ts";

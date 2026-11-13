/**
 * @ecf/network — egress policy engine, byte accounting and gateway config
 * generators (§10 Network Domain, P5 hard gate; §16.6 metadata protection).
 *
 * The Regional Egress Gateway itself is deployed infrastructure; this package
 * produces its configuration (squid/nftables/cloud-init) and the in-process
 * enforcement primitives (classifier, rate limiter, accountant, fetch wrapper)
 * that mirror the gateway's L7 duties.
 */

// classifier.ts — destination classification (§10.2/§10.4/§16.6)
export {
  ClassifierConfigSchema,
  DestinationClassifier,
  hostMatchesAny,
  hostMatchesPattern,
  isMetadataEndpoint,
  normalizeHost,
} from "./classifier.ts";
export type { ClassificationResult, ClassifierConfig, ClassifierConfigInput, ClassContext } from "./classifier.ts";

// cidr.ts — pure-TS IP helpers
export { ipv4InCidr, isIpv4Literal, isIpv6Literal, normalizeIpv6, parseIpv4 } from "./cidr.ts";

// rate-limit.ts — token bucket, per-key limiter, in-process egress wrapper (§10.5)
export {
  RateLimiter,
  TokenBucket,
  createFetchLikeWrapper,
  mbpsToBytesPerSecond,
  measureResponseBytes,
  policyToBudgetSpec,
} from "./rate-limit.ts";
export type {
  EgressWrapperOptions,
  FetchLike,
  FetchLikeInit,
  FetchLikeResponse,
  RateLimiterOptions,
  Sleeper,
  TakeResult,
  TokenBucketOptions,
} from "./rate-limit.ts";

// accountant.ts — hierarchical byte accounting + hard budget (§10.2/§10.5)
export { ByteAccountant, isInternalCategory, scopeKeyOf } from "./accountant.ts";
export type {
  AccountScope,
  AuditEntry,
  ByteAccountantOptions,
  RecordOptions,
  ViolationEvent,
} from "./accountant.ts";

// gateway-config.ts — squid / nftables / env / cloud-init generators (§10.2, §12)
export {
  generateGitConfig,
  generateMavenSettings,
  generateNftWorkerRules,
  generateSquidConf,
  generateUserDataBootstrap,
  generateWorkerEnv,
} from "./gateway-config.ts";
export type {
  NftWorkerOptions,
  SquidOptions,
  UserDataBootstrapInput,
  WorkerEnvOptions,
} from "./gateway-config.ts";

// policy.ts — spec validation + policy/classifier resolution (§10.4/§10.5)
export { PlatformNetworkConfigSchema, ProxyEndpointsSchema, resolvePolicy, validateNetworkSpec } from "./policy.ts";
export type { PlatformNetworkConfig, PlatformNetworkConfigInput, ProxyEndpoints, ResolvedPolicy } from "./policy.ts";

// job-gate.ts — N002 F3 per-job netns hard-gate compiler (N001 §3–§9; probe material, not wired)
export {
  ADMISSION_REASONS,
  BindingStatusSchema,
  EnforcerIdentitySchema,
  JobGateCompileInputSchema,
  JobGateIdentitySchema,
  JobGateProxyEndpointSchema,
  JobGateTopologySchema,
  NFT_COMMENT,
  NetworkEnforcementBindingSchema,
  THROTTLE_DEFAULT_KBYTES,
  compileJobGate,
  decideBudgetAction,
  effectiveMetadataEndpoints,
  evaluateAdmission,
  installPrecondition,
  jobGateAddrs,
  jobGateNetnsName,
  jobGateVethNames,
  maxMbpsToLimitBytes,
  parseGateCounters,
  policyRevisionDigest,
  verifyLiveRuleset,
} from "./job-gate.ts";
export type {
  AdmissionDecision,
  AdmissionInput,
  AdmissionReason,
  BindingStatus,
  BudgetActionRule,
  BudgetDecision,
  CompiledJobGate,
  EnforcerIdentity,
  GateCounters,
  GateRule,
  InstallPrecondition,
  JobGateCompileInput,
  JobGateIdentity,
  JobGateProxyEndpoint,
  JobGateTopology,
  NetworkEnforcementBinding,
  ReadbackExpectation,
  RulesetVerification,
} from "./job-gate.ts";

// gate-runtime.ts — N002 F1 production orchestrator (install → verify → admit
// → monitor → teardown) around the F3 core, speaking through an injectable
// executor (production: ip/nft like the F3 enforcer; tests: scripted fake)
export {
  GateRuntime,
  HostCommandExecutor,
  countEndpointRules,
  ecfJobTablePresent,
  killSwitchVerified,
  parseUptimeSecondsToMs,
} from "./gate-runtime.ts";
export type {
  AdmittedGate,
  FailCloseResult,
  GateExecOptions,
  GateExecResult,
  GateExecutor,
  GateIntent,
  GateMonitorOutcome,
  GateRefusal,
  GateRefusalReason,
  GateRuntimeOptions,
  ReadinessCheck,
  TeardownResult,
} from "./gate-runtime.ts";

// gate-watchdog.ts — N002 F1 INDEPENDENT watchdog (verified cuts + kill-switch
// fallback on the shared node monotonic clock; survives agent death when
// supervised as a node-local process)
export { startWatchdogLoop, watchdogCutJob, watchdogJobRefForTarget, watchdogJobsFromBindings, watchdogSweep } from "./gate-watchdog.ts";
export type { WatchdogCut, WatchdogDeps, WatchdogJobRef, WatchdogSweep } from "./gate-watchdog.ts";

// namespace-target.ts — NET001 additive seam: a structural, consumer-neutral
// description of a PRE-EXISTING trusted holder network namespace onto which
// the complete N001/N002 enforcement is installed (prepareNamespaceTarget)
export {
  GatedWorkloadOwnerSchema,
  NetworkNamespaceTargetSchema,
  observeNamespaceInode,
  parseNetnsInode,
  targetEnterArgv,
  verifyNamespaceTargetCurrent,
} from "./namespace-target.ts";
export type {
  GatedWorkloadOwner,
  NamespaceTargetVerification,
  NetworkNamespaceTarget,
} from "./namespace-target.ts";

// v0.6 G01 ingress surfaces — X01 single export convergence.
export * from "./v06-ingress-guard.ts";
export * from "./v06-ingress-provider.ts";
export * from "./v06-cloudflare-tunnel-adapter.ts";

// v0.6.3 C02 external-managed Cell proxy endpoint readiness probe.
export { probeCellProxyEndpoint } from "./cell-proxy.ts";
export type {
  CellProxyProbeFetcher,
  CellProxyProbeOptions,
  CellProxyProbeResult,
} from "./cell-proxy.ts";

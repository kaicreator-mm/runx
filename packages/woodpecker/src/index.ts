/**
 * @ecf/woodpecker — Woodpecker CI autoscaler adapter (§14, §21 M7).
 *
 * Queue-driven desired agent count → ECF agent leases (one lease = one
 * woodpecker agent) → bootstrap woodpecker-agent → idle timeout → release,
 * with exact lease accounting in an audit trail (§22 E6, AC9).
 *
 * Talks to the Woodpecker server API and the ECF control plane ONLY through
 * injected clients (WoodpeckerClient / EcfLeaseClient) — no cross-package
 * imports beyond @ecf/contracts (CONVENTIONS rule 4).
 */

// Woodpecker server API client + fake
export {
  HttpWoodpeckerClient,
  FakeWoodpeckerClient,
  parseQueueInfo,
  parseWpAgent,
  parseCreatedAgent,
} from "./client.ts";
export type {
  WoodpeckerClient,
  QueueInfo,
  WpAgent,
  CreatedAgent,
  HttpWoodpeckerClientOptions,
} from "./client.ts";

// Bootstrap spec + renderers (G3 digest pinning, P9 no cloud creds)
export {
  BootstrapSpecSchema,
  buildBootstrap,
  renderUserData,
  renderPoolCommand,
  pinnedAgentImage,
} from "./bootstrap.ts";
export type { BootstrapSpec, BuildBootstrapInput } from "./bootstrap.ts";

// ECF control-plane lease contract (structural, local — see src/ecf-http.ts
// for the REST mapping the integrator must expose/adjust)
export {
  AgentLeaseStateSchema,
  AgentLeaseInfoSchema,
  LeasePurposeSchema,
  AcquireAgentLeaseRequestSchema,
  COUNTED_LEASE_STATES,
} from "./types.ts";
export type {
  AgentLeaseState,
  AgentLeaseInfo,
  LeasePurpose,
  AcquireAgentLeaseRequest,
  EcfLeaseClient,
} from "./types.ts";
export { HttpEcfLeaseClient, ECF_LEASE_ENDPOINTS } from "./ecf-http.ts";
export type { HttpEcfLeaseClientOptions } from "./ecf-http.ts";
export { FakeEcfLeaseClient } from "./ecf-fake.ts";

// Autoscaler
export {
  AutoScaler,
  AutoScalerConfigSchema,
  AgentResourcesSchema,
  computeScaleDecision,
  classifyLease,
  acquireIdempotencyKey,
  agentShortId,
  DEFAULT_DESIRED_FROM_QUEUE,
} from "./scaler.ts";
export type {
  AutoScalerConfig,
  AutoScalerOptions,
  ScaleDecision,
  ScaleDecisionConfig,
  ScaleAuditEntry,
  AuditSink,
  LeaseActivity,
  LeaseActivitySource,
  AgentResources,
} from "./scaler.ts";

// Loop
export { runAutoScaler } from "./loop.ts";
export type {
  AutoScalerLike,
  AutoScalerHandle,
  RunAutoScalerOptions,
  SetTimerFn,
  TimerCancel,
} from "./loop.ts";

// Shared HTTP plumbing types (for integrators wiring custom fetch/sleepers)
export { defaultSleeper, zparse, errorMessage } from "./http.ts";
export type {
  FetchLike,
  FetchInitLike,
  FetchResponseLike,
  AdminTokenSource,
  Sleeper,
  RequestOptions,
} from "./http.ts";

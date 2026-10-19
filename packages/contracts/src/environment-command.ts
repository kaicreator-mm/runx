/**
 * ENV003 Environment owner command/result protocol.
 *
 * Dedicated Environment transport: legacy Job heartbeat/assignment remains
 * untouched. Every command/result carries the complete ENV001 ownership fence
 * and exact AllocationRef. Fixed-pool AllocationRef never grows an epoch.
 */
import { z } from "zod";
import { CHK001_CONTRACT_VERSION } from "./checkpoint.ts";
import { IdSchema } from "./common.ts";
import { AllocationRefSchema, ENV001_PROTOCOL, ENV001_PROTOCOL_VERSION } from "./environment.ts";
import { ExecutionSpecSchema } from "./job.ts";
import { NetworkSpecSchema } from "./network.ts";
import { OciDigestSchema } from "./runtime.ts";

export const ENV003_OCI_RUNTIME = "net001-gated-oci" as const;
export const ENV003_NETWORK_ENFORCER = "n001-netns-nft" as const;

const BoundedRefSchema = z.string().min(1).max(1024);
const ContextHashSchema = z.string().regex(/^(?:sha256:)?[0-9a-f]{64}$/);

export const EnvironmentWorkspaceSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("prebuilt") }).strict(),
  z.object({
    kind: z.literal("dockerfile"),
    context_ref: z.string().min(1),
    context_hash: ContextHashSchema,
  }).strict(),
]);
export type EnvironmentWorkspaceSource = z.infer<typeof EnvironmentWorkspaceSourceSchema>;

export const EnvironmentCommandCapabilityRequirementSchema = z.object({
  protocol: z.literal(ENV001_PROTOCOL),
  protocol_version: z.literal(ENV001_PROTOCOL_VERSION),
  workspace_contract_version: z.string().min(1),
  checkpoint_contract_version: z.literal(CHK001_CONTRACT_VERSION),
  platform: z.string().min(1),
  network_enforcer: z.literal(ENV003_NETWORK_ENFORCER),
  oci_runtime: z.literal(ENV003_OCI_RUNTIME),
}).strict();
export type EnvironmentCommandCapabilityRequirement = z.infer<typeof EnvironmentCommandCapabilityRequirementSchema>;

export const EnvironmentAgentCapabilitySchema = z.object({
  capability_id: z.string().min(1),
  protocol: z.literal(ENV001_PROTOCOL),
  protocol_version: z.literal(ENV001_PROTOCOL_VERSION),
  workspace_contract_version: z.string().min(1),
  checkpoint_contract_version: z.literal(CHK001_CONTRACT_VERSION),
  tuples: z.array(z.object({
    platform: z.string().min(1),
    network_enforcer: z.literal(ENV003_NETWORK_ENFORCER),
    oci_runtime: z.literal(ENV003_OCI_RUNTIME),
  }).strict()).min(1),
}).strict();
export type EnvironmentAgentCapability = z.infer<typeof EnvironmentAgentCapabilitySchema>;

export function environmentCapabilitySatisfies(
  advertised: EnvironmentAgentCapability,
  required: EnvironmentCommandCapabilityRequirement,
): boolean {
  if (
    advertised.protocol !== required.protocol ||
    advertised.protocol_version !== required.protocol_version ||
    advertised.workspace_contract_version !== required.workspace_contract_version ||
    advertised.checkpoint_contract_version !== required.checkpoint_contract_version
  ) return false;
  return advertised.tuples.some((tuple) =>
    tuple.platform === required.platform &&
    tuple.network_enforcer === required.network_enforcer &&
    tuple.oci_runtime === required.oci_runtime
  );
}

export const EnvironmentAgentPollRequestSchema = z.object({
  agent_id: z.string().min(1),
  agent_incarnation_id: z.string().min(1),
  capability: EnvironmentAgentCapabilitySchema,
}).strict();
export type EnvironmentAgentPollRequest = z.infer<typeof EnvironmentAgentPollRequestSchema>;

export const EnvironmentGateIntentSchema = z.object({
  topology: z.object({
    seq: z.number().int().min(1).max(250),
    resolverIps: z.array(z.string().min(1)).min(1),
    proxyEndpoints: z.array(z.object({
      ip: z.string().min(1),
      port: z.number().int().min(1).max(65535),
    }).strict()).default([]),
    internalCidrs: z.array(z.string().min(1)).default([]),
    metadataEndpoints: z.array(z.string().min(1)).default([]),
  }).strict(),
  enforcer: z.object({
    enforcerId: z.string().min(1),
    enforcerRevision: z.string().min(1),
    heartbeatTimeoutMs: z.number().int().min(100),
  }).strict(),
}).strict();
export type EnvironmentGateIntent = z.infer<typeof EnvironmentGateIntentSchema>;

const RevisionProjectionSchema = z.object({
  revision_id: IdSchema,
  repository: z.string().min(1),
  manifest_digest: OciDigestSchema,
  platform: z.string().min(1),
  source: EnvironmentWorkspaceSourceSchema,
}).strict();
export type EnvironmentCommandRevisionProjection = z.infer<typeof RevisionProjectionSchema>;

const CommandFenceShape = {
  command_id: z.string().min(1),
  env_id: IdSchema,
  generation: z.number().int().min(1),
  owner_id: IdSchema,
  agent_incarnation_id: z.string().min(1),
  op_id: IdSchema,
  execution_id: IdSchema,
  allocation: AllocationRefSchema,
  required_capability: EnvironmentCommandCapabilityRequirementSchema,
};

export const EnvironmentPrepareCommandSchema = z.object({
  ...CommandFenceShape,
  command_kind: z.literal("prepare"),
  revision: RevisionProjectionSchema,
  network: NetworkSpecSchema,
  gate: EnvironmentGateIntentSchema,
  node_id: z.string().min(1),
  enforcer_id: z.string().min(1),
}).strict();
export type EnvironmentPrepareCommand = z.infer<typeof EnvironmentPrepareCommandSchema>;

export const EnvironmentExecuteCommandSchema = z.object({
  ...CommandFenceShape,
  command_kind: z.literal("execute"),
  revision: RevisionProjectionSchema,
  network: NetworkSpecSchema,
  gate: EnvironmentGateIntentSchema,
  execution: ExecutionSpecSchema,
  /** Server-minted only by the existing Service K01/ENV002 owner, never caller input. */
  v06_service_id: IdSchema.optional(),
}).strict();
export type EnvironmentExecuteCommand = z.infer<typeof EnvironmentExecuteCommandSchema>;

export const EnvironmentAgentCommandSchema = z.discriminatedUnion("command_kind", [
  EnvironmentPrepareCommandSchema,
  EnvironmentExecuteCommandSchema,
]);
export type EnvironmentAgentCommand = z.infer<typeof EnvironmentAgentCommandSchema>;

export const EnvironmentAgentPollResponseSchema = z.object({
  command: EnvironmentAgentCommandSchema.nullable(),
}).strict();
export type EnvironmentAgentPollResponse = z.infer<typeof EnvironmentAgentPollResponseSchema>;

const ResultFenceShape = {
  command_id: z.string().min(1),
  env_id: IdSchema,
  generation: z.number().int().min(1),
  owner_id: IdSchema,
  agent_incarnation_id: z.string().min(1),
  op_id: IdSchema,
  execution_id: IdSchema,
  allocation: AllocationRefSchema,
};

export const EnvironmentIdleObservationSchema = z.object({
  owned_descendants_reaped: z.boolean(),
  owned_container_reaped: z.boolean(),
  gate_torn_down: z.boolean(),
}).strict();
export type EnvironmentIdleObservation = z.infer<typeof EnvironmentIdleObservationSchema>;

export const EnvironmentTrueIdleProofSchema = z.object({
  owned_descendants_reaped: z.literal(true),
  owned_container_reaped: z.literal(true),
  gate_torn_down: z.literal(true),
}).strict();
export type EnvironmentTrueIdleProof = z.infer<typeof EnvironmentTrueIdleProofSchema>;

const PrepareFactsSchema = z.object({
  node_id: z.string().min(1),
  materialization_id: z.string().min(1),
  actual_digest: OciDigestSchema,
  workspace_instance: z.string().min(1),
  capability_id: z.string().min(1),
  enforcer_id: z.string().min(1),
}).strict();

export const EnvironmentPrepareTerminalResultSchema = z.object({
  ...ResultFenceShape,
  command_kind: z.literal("prepare"),
  status: z.literal("TERMINAL"),
  idle: EnvironmentTrueIdleProofSchema,
  prepare: PrepareFactsSchema,
}).strict();

export const EnvironmentPrepareAmbiguousResultSchema = z.object({
  ...ResultFenceShape,
  command_kind: z.literal("prepare"),
  status: z.literal("AMBIGUOUS"),
  idle: EnvironmentIdleObservationSchema,
  reason: z.string().min(1).max(600),
  evidence_ref: BoundedRefSchema.nullable(),
}).strict();

const ExecuteOutcomeSchema = z.object({
  exit_code: z.number().int().nullable(),
  stdout_ref: BoundedRefSchema.nullable(),
  stderr_ref: BoundedRefSchema.nullable(),
}).strict();

export const EnvironmentExecuteTerminalResultSchema = z.object({
  ...ResultFenceShape,
  command_kind: z.literal("execute"),
  status: z.literal("TERMINAL"),
  idle: EnvironmentTrueIdleProofSchema,
  outcome: ExecuteOutcomeSchema,
}).strict();

export const EnvironmentExecuteAmbiguousResultSchema = z.object({
  ...ResultFenceShape,
  command_kind: z.literal("execute"),
  status: z.literal("AMBIGUOUS"),
  idle: EnvironmentIdleObservationSchema,
  reason: z.string().min(1).max(600),
  evidence_ref: BoundedRefSchema.nullable(),
  outcome: ExecuteOutcomeSchema.nullable(),
}).strict();

export const EnvironmentAgentResultSchema = z.union([
  EnvironmentPrepareTerminalResultSchema,
  EnvironmentPrepareAmbiguousResultSchema,
  EnvironmentExecuteTerminalResultSchema,
  EnvironmentExecuteAmbiguousResultSchema,
]);
export type EnvironmentAgentResult = z.infer<typeof EnvironmentAgentResultSchema>;

export const EnvironmentResultDispositionSchema = z.enum([
  "accepted",
  "duplicate",
  "conflict",
  "stale",
  "ambiguous",
]);
export type EnvironmentResultDisposition = z.infer<typeof EnvironmentResultDispositionSchema>;

export const EnvironmentAgentResultAckSchema = z.object({
  ack: z.literal(true),
  disposition: EnvironmentResultDispositionSchema,
  reason: z.string().max(600).nullable(),
}).strict();
export type EnvironmentAgentResultAck = z.infer<typeof EnvironmentAgentResultAckSchema>;

export function allocationRefEquals(
  left: z.infer<typeof AllocationRefSchema>,
  right: z.infer<typeof AllocationRefSchema>,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "fixed_pool") {
    return right.kind === "fixed_pool" && left.allocation_id === right.allocation_id;
  }
  return right.kind === "lease" && left.lease_id === right.lease_id && left.epoch === right.epoch;
}

export function environmentResultMatchesCommand(
  command: EnvironmentAgentCommand,
  result: EnvironmentAgentResult,
): boolean {
  return command.command_id === result.command_id &&
    command.command_kind === result.command_kind &&
    command.env_id === result.env_id &&
    command.generation === result.generation &&
    command.owner_id === result.owner_id &&
    command.agent_incarnation_id === result.agent_incarnation_id &&
    command.op_id === result.op_id &&
    command.execution_id === result.execution_id &&
    allocationRefEquals(command.allocation, result.allocation);
}

/**
 * T11 (#614, AD-6) — ENV003 environment agent registry CORE LEAF.
 *
 * Neutral types, pure helpers and structural ports of the environment agent
 * registry. This module is a LEAF: its only runtime value dependency is
 * @ecf/contracts (everything else is erased type-only imports), so both the
 * registry modules AND the v0.6 service start/readmission paths
 * (v06-service-start.ts) resolve `allocationRefFromRecord` and the shared
 * input/port types HERE — never through the registry facade's runtime. That
 * removes the runtime edge v06-service-start → environment-agent-registry.ts
 * which closed the registry ↔ v06-service-* import cycle (F0: same single
 * definitions, behavior unchanged).
 */
import { sha256Hex, stableStringify } from "@ecf/contracts";
import type {
  AgentTokenPayload,
  AllocationRef,
  Environment,
  ExecutionSpec,
} from "@ecf/contracts";
import type {
  EnvironmentAgentCommand,
  EnvironmentAgentResult,
  EnvironmentPrepareCommand,
} from "../../contracts/src/environment-command.ts";
import type { CheckpointSaveCaptureCommand } from "./checkpoint-save.ts";
import type { CheckpointRestoreInstallCommand } from "./resume-orchestration.ts";
import type { GateConfig } from "./config.ts";
// Erased type-only import: no runtime edge into environments.ts — the leaf
// stays runtime-dependent only on @ecf/contracts.
import type { EnvironmentService } from "./environments.ts";
import type {
  AllocationRecord,
  EnvironmentFence,
  Store,
} from "./store/sqlite.ts";
import type { TrustedRuntimePrincipal } from "./runtime-revisions.ts";

export interface EnvironmentRegistryEvidence {
  at: string;
  kind: "rejected-result" | "transition-race" | "incarnation-revoked" | "dispatch-refused";
  command_id: string | null;
  env_id: string | null;
  reason: string;
}

/**
 * Composition-Completion G3 (#220): the ENV003 registry's LIVE agent record —
 * the WIR001-Q6 resumeWorker derivation source. A record exists for every
 * agent incarnation that polled this registry (normal environment poll or the
 * G5 checkpoint-command bridge poll); a newer incarnation of the same agent
 * replaces the prior record. Read side is additive and read-only.
 */
export interface LiveEnvironmentAgentRecord {
  agent_id: string;
  agent_incarnation_id: string;
  capability_id: string;
  last_seen_at: string;
}

/**
 * Composition-Completion G5 (#220): one bridged checkpoint command awaiting
 * node delivery. The CP dispatch seams (dispatchCheckpointSaveCapture /
 * dispatchReleaseCheckpointCapture / dispatchCheckpointRestoreInstall) deliver
 * through handlers; the bridge registers handlers that QUEUE the minted
 * command for the owning agent incarnation and resolve when that node submits
 * the typed outcome through the result route — the ENV003 command-channel
 * machinery (agent-token authenticated poll/result over the same HTTP
 * transport), no new wire protocol and no new command schema.
 *
 * Composition-Completion R2 (#220): the RESUME resume-prepare command
 * (dispatchResumePrepare — an ENV003 environment command of the same bridge
 * shape class) rides the SAME queue and the same poll/result routes; its
 * per-incarnation handler registers at the bridge poll exactly like the
 * restore-install seam.
 */
export interface BridgedCheckpointCommand {
  command: CheckpointSaveCaptureCommand | CheckpointRestoreInstallCommand | EnvironmentPrepareCommand;
  submitted: boolean;
  resolve: (outcome: unknown) => void;
  cancelTimer: () => void;
}

export interface EnvironmentAgentRegistryDeps {
  store: Store;
  environments: EnvironmentService;
  gate?: GateConfig | null;
  now?: () => string;
  evidenceLimit?: number;
}

export interface QueuePrepareInput {
  principal: TrustedRuntimePrincipal;
  fence: EnvironmentFence;
  ownerId: string;
  allocation: AllocationRef;
}

export interface QueueExecuteInput {
  principal: TrustedRuntimePrincipal;
  fence: EnvironmentFence;
  allocation: AllocationRef;
  spec: ExecutionSpec;
  /** Only the trusted Service START source may assign an owned Service ID. */
  v06ServiceId?: string;
}

export interface PendingBase {
  intentId: string;
  principal: TrustedRuntimePrincipal;
  fence: EnvironmentFence;
  allocation: AllocationRef;
  delivery: Delivery | null;
  /**
   * #227 (v0.4-ENV003-RVK1): incarnations whose command for THIS intent was
   * revoked. K5 no-reattach is monotonic — a revoked incarnation never
   * regains the intent: its poll can neither revoke the current holder's
   * delivery nor be re-bound (which would re-mint its tombstoned command
   * identity — a command `handleResult` must refuse forever).
   */
  revokedIncarnations: Set<string>;
}
export interface PendingPrepare extends PendingBase { kind: "prepare"; ownerId: string; }
export interface PendingExecute extends PendingBase { kind: "execute"; spec: ExecutionSpec; v06ServiceId?: string; }
export type PendingIntent = PendingPrepare | PendingExecute;
export interface Delivery {
  command: EnvironmentAgentCommand;
  agentId: string;
  agentIncarnationId: string;
  capabilityId: string;
}

export type EnvironmentAgentAuthenticator = (authorization: string | undefined) => AgentTokenPayload;

export function boundedReason(value: unknown): string {
  const text = value instanceof Error ? value.message : String(value);
  return text.replace(/[\r\n\t]+/g, " ").slice(0, 600);
}

/**
 * Composition-Completion-2 (#225): derive the durable AllocationRef from a
 * live allocation record. Exported additively for the composition callers
 * (composition.ts prepares the dispatch input from the ENV002 create/claim
 * return facts); the derivation itself is unchanged.
 */
export function allocationRefFromRecord(record: AllocationRecord): AllocationRef | null {
  if (record.state !== "live") return null;
  if (record.resource_kind === "fixed_pool") return { kind: "fixed_pool", allocation_id: record.allocation_id };
  if (record.resource_kind === "lease" && record.lease_id != null && record.lease_epoch != null) {
    return { kind: "lease", lease_id: record.lease_id, epoch: record.lease_epoch };
  }
  return null;
}

export function currentAllocation(store: Store, envId: string, generation: number): AllocationRecord | null {
  return store.findLiveAllocation("environment", envId, generation) ?? null;
}

export function agentOwnsAllocation(store: Store, allocation: AllocationRecord, token: AgentTokenPayload): boolean {
  if (allocation.resource_kind === "lease") {
    return allocation.lease_id != null && allocation.lease_epoch != null &&
      token.lease_id === allocation.lease_id && token.epoch === allocation.lease_epoch;
  }
  if (allocation.resource_kind !== "fixed_pool" || allocation.node_id == null) return false;
  const agent = store.findAgentByLease(allocation.node_id);
  if (agent == null) return token.agent_id === allocation.node_id;
  return token.agent_id === agent.agent_id && token.epoch === agent.epoch;
}

export function environmentMatchesFence(environment: Environment, fence: EnvironmentFence): boolean {
  return environment.env_id === fence.envId &&
    environment.generation === fence.generation &&
    environment.state_version === fence.stateVersion &&
    environment.active_operation_id === fence.opId &&
    (environment.current_owner_id ?? null) === fence.ownerId;
}

/**
 * RES002 (Q3-A): the RESUMING authority has NO current owner (the previous
 * owner ended at RELEASE; the new owner attaches only at the READY commit).
 * The resume seams therefore fence on (env, post-claim generation,
 * state_version, active op) + a NULL current owner; the fence's new-owner
 * identity is verified separately against the durable allocation owner.
 */
export function resumeEnvironmentMatchesFence(environment: Environment, fence: EnvironmentFence): boolean {
  return environment.env_id === fence.envId &&
    environment.generation === fence.generation &&
    environment.state_version === fence.stateVersion &&
    environment.active_operation_id === fence.opId &&
    environment.current_owner_id == null;
}

export function commandId(kind: PendingIntent["kind"], fence: EnvironmentFence, incarnation: string, executionId: string): string {
  return `envcmd-${sha256Hex(stableStringify({
    kind,
    env_id: fence.envId,
    generation: fence.generation,
    op_id: fence.opId,
    incarnation,
    execution_id: executionId,
  })).slice(0, 40)}`;
}

export function prepareExecutionId(fence: EnvironmentFence, ownerId: string): string {
  return `env-prep-${sha256Hex(stableStringify({
    env_id: fence.envId,
    generation: fence.generation,
    op_id: fence.opId,
    owner_id: ownerId,
  })).slice(0, 40)}`;
}

/**
 * Composition-Completion R2 (#220): the bounded typed refusal for a bridged
 * resume-prepare command no live node claims within the delivery timeout —
 * the ENV003 AMBIGUOUS prepare result shape echoing the command fence, so the
 * resume orchestrator's prepare leg observes the exact owner fail-closed
 * surface (PREPARE_FAILED), never a hang.
 */
export function prepareDeliveryTimeoutOutcome(command: EnvironmentPrepareCommand): EnvironmentAgentResult {
  return {
    command_kind: "prepare",
    command_id: command.command_id,
    env_id: command.env_id,
    generation: command.generation,
    owner_id: command.owner_id,
    agent_incarnation_id: command.agent_incarnation_id,
    op_id: command.op_id,
    execution_id: command.execution_id,
    allocation: command.allocation,
    status: "AMBIGUOUS",
    idle: { owned_descendants_reaped: false, owned_container_reaped: false, gate_torn_down: false },
    reason: "node checkpoint delivery timed out without a live agent poll",
    evidence_ref: null,
  };
}

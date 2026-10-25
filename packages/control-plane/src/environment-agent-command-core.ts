/**
 * T11 (#614) — ENV003 registry COMMAND responsibility.
 *
 * Owns the Environment command/result machinery: the pending intent queue
 * (prepare/execute), delivery binding, result admission, the bounded evidence
 * ledger, the CHK002/RES001/RES002 checkpoint command seams and the E01 v0.6
 * Service RUNNING-evidence publisher seam. This is the behavior-preserving
 * extraction of the corresponding EnvironmentAgentRegistry members — every
 * method body, check order, refusal taxonomy and evidence string is unchanged
 * (helpers resolve from the environment-agent-registry-core.ts leaf, same
 * single definitions). No second state machine: the ENV002 service/store
 * transaction remains the only durable authority.
 */
import {
  EcfError,
  ExecutionSpecSchema,
  IdSchema,
  RuntimeOwnerSchema,
  isTerminalLeaseState,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  AgentTokenPayload,
  AllocationRef,
  Environment,
  EnvironmentExecution,
  RuntimeRevisionRecord,
} from "@ecf/contracts";
import {
  ENV003_NETWORK_ENFORCER,
  ENV003_OCI_RUNTIME,
  EnvironmentAgentCommandSchema,
  EnvironmentAgentPollRequestSchema,
  EnvironmentAgentResultSchema,
  EnvironmentGateIntentSchema,
  allocationRefEquals,
  environmentCapabilitySatisfies,
  environmentResultMatchesCommand,
} from "../../contracts/src/environment-command.ts";
import type {
  EnvironmentAgentCommand,
  EnvironmentAgentPollRequest,
  EnvironmentAgentResult,
  EnvironmentAgentResultAck,
  EnvironmentCommandCapabilityRequirement,
  EnvironmentCommandRevisionProjection,
  EnvironmentGateIntent,
} from "../../contracts/src/environment-command.ts";
import { EnvironmentServiceError } from "./environments.ts";
import { CheckpointSaveCaptureCommandSchema, CheckpointSaveCaptureOrderSchema } from "./checkpoint-save.ts";
import type { CheckpointSaveCaptureCommand, CheckpointSaveCaptureOrder } from "./checkpoint-save.ts";
import { CheckpointRestoreInstallCommandSchema, CheckpointRestoreInstallOrderSchema, ResumePrepareOrderSchema } from "./resume-orchestration.ts";
import type { CheckpointRestoreInstallCommand, CheckpointRestoreInstallOrder, ResumePrepareOrder } from "./resume-orchestration.ts";
import { gateSeqForJob } from "./config.ts";
import type { GateConfig } from "./config.ts";
import {
  allocationRefFromRecord,
  agentOwnsAllocation,
  boundedReason,
  commandId,
  currentAllocation,
  environmentMatchesFence,
  prepareExecutionId,
  resumeEnvironmentMatchesFence,
  type Delivery,
  type EnvironmentAgentRegistryDeps,
  type EnvironmentRegistryEvidence,
  type PendingIntent,
  type QueueExecuteInput,
  type QueuePrepareInput,
} from "./environment-agent-registry-core.ts";
import type { EnvironmentAgentPresence } from "./environment-agent-presence.ts";
import type { AllocationRecord, EnvironmentFence, Store } from "./store/sqlite.ts";
import type { TrustedRuntimePrincipal } from "./runtime-revisions.ts";

export class EnvironmentAgentCommandCore {
  private readonly store: Store;
  private readonly environments: EnvironmentAgentRegistryDeps["environments"];
  private readonly gate: GateConfig | null;
  private readonly now: () => string;
  private readonly evidenceLimit: number;
  private readonly presence: EnvironmentAgentPresence;
  private readonly pending = new Map<string, PendingIntent>();
  private readonly completedCommandIds = new Set<string>();
  private readonly revokedCommandIds = new Set<string>();
  private readonly retiredCommandIds = new Set<string>();
  private readonly evidence: EnvironmentRegistryEvidence[] = [];
  // CHK002: single minted checkpoint_save_capture command per Save op.
  private readonly saveCaptureCommands = new Map<
    string,
    { order: CheckpointSaveCaptureOrder; allocation: AllocationRef; command: CheckpointSaveCaptureCommand }
  >();
  private saveCaptureHandler: ((command: CheckpointSaveCaptureCommand) => Promise<unknown>) | null = null;
  // RES001 (Q3-A): additive release-scoped seam — single minted
  // checkpoint_save_capture command per RELEASE op, reusing the CHK002 command
  // schema and the op-kind-agnostic node handler unchanged.
  private readonly releaseCaptureCommands = new Map<
    string,
    { order: CheckpointSaveCaptureOrder; allocation: AllocationRef; command: CheckpointSaveCaptureCommand }
  >();
  private releaseCaptureHandler: ((command: CheckpointSaveCaptureCommand) => Promise<unknown>) | null = null;
  // RES002 (Q3-A): additive resume-scoped seams — one minted prepare command
  // and one minted checkpoint_restore_install command per RESUME op, handlers
  // registered per agent incarnation (multi-worker dispatch routing).
  private readonly resumePrepareCommands = new Map<
    string,
    { order: ResumePrepareOrder; allocation: AllocationRef; command: EnvironmentAgentCommand }
  >();
  private readonly resumePrepareHandlers = new Map<string, (command: EnvironmentAgentCommand) => Promise<unknown>>();
  private readonly restoreInstallCommands = new Map<
    string,
    { order: CheckpointRestoreInstallOrder; allocation: AllocationRef; command: CheckpointRestoreInstallCommand }
  >();
  private readonly restoreInstallHandlers = new Map<string, (command: CheckpointRestoreInstallCommand) => Promise<unknown>>();

  constructor(deps: EnvironmentAgentRegistryDeps, presence: EnvironmentAgentPresence) {
    this.store = deps.store;
    this.environments = deps.environments;
    this.gate = deps.gate ?? null;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.evidenceLimit = deps.evidenceLimit ?? 100;
    this.presence = presence;
  }

  /**
   * E01 bounded authenticated Service RUNNING evidence ingress seam.
   * X01 binds the actual transport and one publisher callback to the already
   * token-verifying ENV003 registry. There is deliberately NO independent
   * HTTP handler or fallback that accepts caller-provided Agent identity.
   */
  private v06ServiceRunningPublisher:
    | ((proof: unknown, token: AgentTokenPayload) => { state: "READY" | "DENIED"; revision?: number })
    | null = null;

  registerV06ServiceRunningPublisher(
    publisher: (proof: unknown, token: AgentTokenPayload) =>
      { state: "READY" | "DENIED"; revision?: number },
  ): void {
    if (this.v06ServiceRunningPublisher !== null) {
      throw new EcfError("conflict", "v0.6 Service running publisher registered twice");
    }
    this.v06ServiceRunningPublisher = publisher;
  }

  /** Whether the E01 running-evidence publisher seam is bound (route gate). */
  hasV06ServiceRunningPublisher(): boolean {
    return this.v06ServiceRunningPublisher !== null;
  }

  publishV06ServiceRunning(
    proof: unknown,
    token: AgentTokenPayload,
  ): { state: "READY" | "DENIED"; revision?: number } {
    // The live-current-Agent gate is the facade's responsibility (it routes
    // through the public listLiveEnvironmentAgents seam); this core invokes
    // the registered publisher only.
    if (this.v06ServiceRunningPublisher == null) return { state: "DENIED" };
    return this.v06ServiceRunningPublisher(proof, token);
  }

  listEvidence(): readonly EnvironmentRegistryEvidence[] { return [...this.evidence]; }

  queuePrepare(input: QueuePrepareInput): string {
    if (input.ownerId.trim() === "") throw new EnvironmentServiceError("validation", "ownerId must not be empty");
    this.assertQueueAuthority(input.principal, input.fence, input.allocation, "prepare", input.ownerId);
    const intentId = `prepare:${input.fence.opId}`;
    const prior = this.pending.get(intentId);
    if (prior != null) {
      if (prior.kind !== "prepare" || prior.ownerId !== input.ownerId || !allocationRefEquals(prior.allocation, input.allocation)) {
        throw new EnvironmentServiceError("conflict", "prepare intent is already bound to different immutable input");
      }
      return intentId;
    }
    this.pending.set(intentId, {
      kind: "prepare", intentId, principal: input.principal, fence: input.fence,
      allocation: input.allocation, ownerId: input.ownerId, delivery: null,
      revokedIncarnations: new Set(),
    });
    return intentId;
  }

  queueExecute(input: QueueExecuteInput): string {
    const spec = ExecutionSpecSchema.parse(input.spec);
    this.assertQueueAuthority(input.principal, input.fence, input.allocation, "execute", null);
    const intentId = `execute:${input.fence.opId}`;
    const prior = this.pending.get(intentId);
    if (prior != null) {
      if (prior.kind !== "execute" || stableStringify(prior.spec) !== stableStringify(spec) ||
          prior.v06ServiceId !== input.v06ServiceId ||
          !allocationRefEquals(prior.allocation, input.allocation)) {
        throw new EnvironmentServiceError("conflict", "execute intent is already bound to different immutable input");
      }
      return intentId;
    }
    this.pending.set(intentId, {
      kind: "execute", intentId, principal: input.principal, fence: input.fence,
      allocation: input.allocation, spec, delivery: null,
      ...(input.v06ServiceId == null ? {} : { v06ServiceId: IdSchema.parse(input.v06ServiceId) }),
      revokedIncarnations: new Set(),
    });
    return intentId;
  }

  async poll(raw: unknown, token: AgentTokenPayload): Promise<EnvironmentAgentCommand | null> {
    const request = EnvironmentAgentPollRequestSchema.parse(raw);
    if (request.agent_id !== token.agent_id) {
      throw new EcfError("unauthorized", "Environment poll agent_id does not match authenticated agent token");
    }
    // G3 (#220): every authenticated environment poll refreshes the live
    // agent record for the observed incarnation (a newer incarnation of the
    // same agent replaces the prior record — the resumeWorker derivation
    // never targets a superseded incarnation).
    this.presence.observe(request, token);

    for (const intent of this.pending.values()) {
      const delivery = intent.delivery;
      if (delivery == null || delivery.agentId !== token.agent_id) continue;
      if (delivery.agentIncarnationId === request.agent_incarnation_id) {
        if (!environmentCapabilitySatisfies(request.capability, delivery.command.required_capability)) return null;
        // ENV003-F07: redelivery of a live command requires current authority;
        // a delivery whose authority moved is retired here, never replayed.
        if (!this.redeliveryAuthorityCurrent(intent)) continue;
        return delivery.command;
      }
      if (!this.tokenTargetsIntent(intent, token)) continue;
      // #227 (v0.4-ENV003-RVK1): a previously-revoked incarnation has no
      // authority over this intent (K5 no-reattach is monotonic) — its poll
      // must neither revoke the current holder's delivery nor trigger a
      // re-bind below.
      if (intent.revokedIncarnations.has(request.agent_incarnation_id)) continue;
      await this.revokeOldIncarnation(intent, delivery, request.agent_incarnation_id);
    }

    for (const intent of this.pending.values()) {
      if (intent.delivery != null || !this.tokenTargetsIntent(intent, token)) continue;
      const environment = this.store.getEnvironment(intent.fence.envId);
      if (environment == null) continue;
      const required = this.requiredCapability(environment);
      if (!environmentCapabilitySatisfies(request.capability, required)) continue;
      try {
        return this.bindDelivery(intent, request, token, environment, required);
      } catch (error) {
        this.recordEvidence("dispatch-refused", null, intent.fence.envId, boundedReason(error));
        if (error instanceof EnvironmentServiceError || error instanceof EcfError) return null;
        throw error;
      }
    }
    return null;
  }

  handleResult(raw: unknown, token: AgentTokenPayload): EnvironmentAgentResultAck {
    const result = EnvironmentAgentResultSchema.parse(raw);
    if (this.completedCommandIds.has(result.command_id)) return { ack: true, disposition: "duplicate", reason: null };
    if (this.revokedCommandIds.has(result.command_id)) {
      this.recordEvidence("rejected-result", result.command_id, result.env_id, "result belongs to a revoked agent incarnation");
      return { ack: true, disposition: "stale", reason: "agent incarnation is stale" };
    }
    if (this.retiredCommandIds.has(result.command_id)) {
      this.recordEvidence("rejected-result", result.command_id, result.env_id, "result for a retired Environment delivery");
      return { ack: true, disposition: "stale", reason: "Environment delivery was retired after a terminal disposition" };
    }

    const intent = [...this.pending.values()].find((candidate) => candidate.delivery?.command.command_id === result.command_id);
    const delivery = intent?.delivery ?? null;
    if (intent == null || delivery == null) {
      this.recordEvidence("rejected-result", result.command_id, result.env_id, "unknown Environment command result");
      return { ack: true, disposition: "stale", reason: "unknown command identity" };
    }
    if (delivery.agentId !== token.agent_id || delivery.agentIncarnationId !== result.agent_incarnation_id ||
        !environmentResultMatchesCommand(delivery.command, result)) {
      this.recordEvidence("rejected-result", result.command_id, result.env_id, "full Environment result fence mismatch");
      return { ack: true, disposition: "stale", reason: "full Environment result fence mismatch" };
    }
    if (result.allocation.kind === "lease" &&
        (token.lease_id !== result.allocation.lease_id || token.epoch !== result.allocation.epoch)) {
      this.recordEvidence("rejected-result", result.command_id, result.env_id, "authenticated lease fence does not match AllocationRef");
      this.retireDelivery(intent, result.command_id);
      return { ack: true, disposition: "stale", reason: "authenticated lease fence mismatch" };
    }

    const preflight = this.preflightResult(intent, result);
    if (preflight !== null) {
      this.recordEvidence("rejected-result", result.command_id, result.env_id, preflight);
      this.retireDelivery(intent, result.command_id);
      return { ack: true, disposition: "conflict", reason: preflight };
    }

    try {
      if (result.command_kind === "prepare") {
        if (result.status === "AMBIGUOUS") {
          this.finishIntent(intent, result.command_id);
          this.recordEvidence("rejected-result", result.command_id, result.env_id, `prepare ambiguous: ${result.reason}`);
          return { ack: true, disposition: "ambiguous", reason: result.reason };
        }
        // A prepare result must answer a delivered prepare command; anything else is a stale identity.
        if (delivery.command.command_kind !== "prepare" ||
            result.prepare.capability_id !== delivery.capabilityId ||
            result.prepare.enforcer_id !== delivery.command.enforcer_id ||
            result.prepare.node_id !== delivery.command.node_id) {
          this.recordEvidence("rejected-result", result.command_id, result.env_id, "prepare node/capability/enforcer identity mismatch");
          this.retireDelivery(intent, result.command_id);
          return { ack: true, disposition: "stale", reason: "prepare node/capability/enforcer identity mismatch" };
        }
        if (result.prepare.actual_digest !== delivery.command.revision.manifest_digest) {
          this.recordEvidence("rejected-result", result.command_id, result.env_id, "materialized digest does not match RT003 projection");
          this.retireDelivery(intent, result.command_id);
          return { ack: true, disposition: "conflict", reason: "materialized digest mismatch" };
        }
        const owner = RuntimeOwnerSchema.parse({
          owner_id: result.owner_id,
          env_id: result.env_id,
          generation: result.generation,
          allocation: result.allocation,
          node_id: result.prepare.node_id,
          agent_incarnation_id: result.agent_incarnation_id,
          materialization_id: result.prepare.materialization_id,
          actual_digest: result.prepare.actual_digest,
          workspace_instance: result.prepare.workspace_instance,
          capability_id: result.prepare.capability_id,
          enforcer_id: result.prepare.enforcer_id,
          ended_at: null,
        });
        this.environments.commitReady(intent.principal, intent.fence, {
          owner,
          revisionId: delivery.command.revision.revision_id,
          actualDigest: result.prepare.actual_digest,
          rootMaterialized: true,
          enforcerReady: true,
        });
        this.finishIntent(intent, result.command_id);
        return { ack: true, disposition: "accepted", reason: null };
      }

      const outcome = result.status === "TERMINAL"
        ? {
            status: "TERMINAL" as const,
            stdoutRef: result.outcome.stdout_ref,
            stderrRef: result.outcome.stderr_ref,
            result: { exitCode: result.outcome.exit_code, idle: result.idle },
          }
        : {
            status: "AMBIGUOUS" as const,
            stdoutRef: result.outcome?.stdout_ref ?? null,
            stderrRef: result.outcome?.stderr_ref ?? null,
            result: { reason: result.reason, idle: result.idle },
          };
      this.environments.recordExecutionOutcome(intent.principal, intent.fence, result.execution_id, outcome);
      this.environments.completeOperation(
        intent.principal,
        intent.fence,
        result.status === "TERMINAL" ? "COMPLETED" : "FAILED",
        result.status === "TERMINAL"
          ? { executionId: result.execution_id, exitCode: result.outcome.exit_code }
          : { executionId: result.execution_id, ambiguous: true, reason: result.reason },
        result.status === "TERMINAL" ? null : result.reason,
      );
      this.finishIntent(intent, result.command_id);
      return {
        ack: true,
        disposition: result.status === "TERMINAL" ? "accepted" : "ambiguous",
        reason: result.status === "TERMINAL" ? null : result.reason,
      };
    } catch (error) {
      if (error instanceof EnvironmentServiceError && error.code === "conflict") {
        const reason = `ENV002 rejected result after preflight: ${boundedReason(error)}`;
        this.recordEvidence("transition-race", result.command_id, result.env_id, reason);
        this.retireDelivery(intent, result.command_id);
        return { ack: true, disposition: "conflict", reason };
      }
      throw error;
    }
  }

  // -- CHK002: additive typed checkpoint_save_capture seam ----------------------
  //
  // The S0 Environment command/result wire stays untouched; Save capture rides
  // this registry-owned typed seam. The command carries server-owned
  // identities, the op-scoped storage reference and bounds only — never a
  // workspace root path, a raw caller key, or a release callback. Exactly one
  // command exists per Save operation; a second queue with the same immutable
  // input observes the same command (F3/N4 dispatch-count authority).

  /** One-time registration of the node-side Save-capture delivery handler. */
  registerCheckpointSaveCaptureHandler(
    handler: (command: CheckpointSaveCaptureCommand) => Promise<unknown>,
  ): void {
    if (this.saveCaptureHandler != null) {
      throw new EnvironmentServiceError("conflict", "checkpoint save capture handler is already registered");
    }
    this.saveCaptureHandler = handler;
  }

  /**
   * Validate Save currentness (SAVING authority, active SAVE op, current
   * allocation/owner/op fence) and mint the single typed capture command.
   */
  queueCheckpointSaveCapture(input: {
    fence: EnvironmentFence;
    allocation: AllocationRef;
    order: CheckpointSaveCaptureOrder;
  }): CheckpointSaveCaptureCommand {
    const order = CheckpointSaveCaptureOrderSchema.parse(input.order);
    const environment = this.store.getEnvironment(input.fence.envId);
    if (environment == null) throw new EnvironmentServiceError("not_found", "environment is not visible");
    if (!environmentMatchesFence(environment, input.fence)) {
      throw new EnvironmentServiceError("conflict", "Environment fence is not current");
    }
    if (environment.state !== "SAVING") {
      throw new EnvironmentServiceError("conflict", "Save capture requires the SAVING Save authority");
    }
    if (environment.tenant !== order.tenant || environment.env_id !== order.env_id || input.fence.opId !== order.op_id) {
      throw new EnvironmentServiceError("conflict", "Save capture order identities differ from current authority");
    }
    if (input.fence.ownerId == null || input.fence.ownerId !== order.owner_id || order.generation !== input.fence.generation) {
      throw new EnvironmentServiceError("conflict", "Save capture order owner/generation is not current");
    }
    const operation = this.store.getEnvironmentOperation(input.fence.opId);
    if (operation == null || operation.env_id !== input.fence.envId ||
        operation.kind !== "SAVE" || operation.expected_generation !== input.fence.generation ||
        (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")) {
      throw new EnvironmentServiceError("conflict", "Save operation is not the current active SAVE authority");
    }
    const durable = currentAllocation(this.store, input.fence.envId, input.fence.generation);
    const durableRef = durable == null ? null : allocationRefFromRecord(durable);
    if (durable == null || durableRef == null || !allocationRefEquals(durableRef, input.allocation) ||
        !allocationRefEquals(durableRef, order.allocation)) {
      throw new EnvironmentServiceError("conflict", "Save capture allocation does not match the current durable allocation");
    }
    const intentId = `save-capture:${input.fence.opId}`;
    const prior = this.saveCaptureCommands.get(intentId);
    if (prior != null) {
      if (stableStringify(prior.order) !== stableStringify(order) || !allocationRefEquals(prior.allocation, input.allocation)) {
        throw new EnvironmentServiceError("conflict", "save capture intent is already bound to different immutable input");
      }
      return prior.command;
    }
    const command = CheckpointSaveCaptureCommandSchema.parse({
      command_kind: "checkpoint_save_capture",
      command_id: `envcmd-save-${sha256Hex(stableStringify({
        op_id: input.fence.opId,
        env_id: input.fence.envId,
        generation: input.fence.generation,
        checkpoint_id: order.checkpoint_id,
      })).slice(0, 40)}`,
      tenant: order.tenant,
      env_id: order.env_id,
      generation: order.generation,
      owner_id: order.owner_id,
      agent_incarnation_id: order.agent_incarnation_id,
      op_id: order.op_id,
      operation_token: order.operation_token,
      checkpoint_id: order.checkpoint_id,
      checkpoint_revision: order.checkpoint_revision,
      allocation: durableRef,
      storage: { op_prefix: order.storage_op_prefix },
      limits: order.limits,
    });
    this.saveCaptureCommands.set(intentId, { order, allocation: input.allocation, command });
    return command;
  }

  /**
   * Deliver the minted command through the registered handler. Unknown or
   * tampered command identities are refused before any dispatch.
   */
  async dispatchCheckpointSaveCapture(raw: unknown): Promise<unknown> {
    const command = CheckpointSaveCaptureCommandSchema.parse(raw);
    const intent = [...this.saveCaptureCommands.values()].find((candidate) => candidate.command.command_id === command.command_id);
    if (intent == null || stableStringify(intent.command) !== stableStringify(command)) {
      throw new EnvironmentServiceError("conflict", "checkpoint save capture command was not minted by this registry");
    }
    if (this.saveCaptureHandler == null) {
      throw new EnvironmentServiceError("unavailable", "no checkpoint save capture handler is registered");
    }
    return this.saveCaptureHandler(command);
  }

  //
  // RES001 release-internal capture seam (Q3-A, additive; zero deleted lines).
  // The release-internal Save dispatches the SAME typed checkpoint_save_capture
  // command through its own release-scoped admission: the environment must be
  // RELEASING with the RELEASE operation as the active authority and the live
  // durable allocation must match. CHK002-owned lines above are untouched; the
  // node handler stays op-kind agnostic and unchanged.

  /** One-time registration of the node-side release-capture delivery handler. */
  registerReleaseCheckpointCaptureHandler(
    handler: (command: CheckpointSaveCaptureCommand) => Promise<unknown>,
  ): void {
    if (this.releaseCaptureHandler != null) {
      throw new EnvironmentServiceError("conflict", "release checkpoint capture handler is already registered");
    }
    this.releaseCaptureHandler = handler;
  }

  /**
   * Validate release currentness (RELEASING authority, active RELEASE op,
   * current allocation/owner/op fence) and mint the single typed capture
   * command for the release-internal Save under the RELEASE op token.
   */
  queueReleaseCheckpointCapture(input: {
    fence: EnvironmentFence;
    allocation: AllocationRef;
    order: CheckpointSaveCaptureOrder;
  }): CheckpointSaveCaptureCommand {
    const order = CheckpointSaveCaptureOrderSchema.parse(input.order);
    const environment = this.store.getEnvironment(input.fence.envId);
    if (environment == null) throw new EnvironmentServiceError("not_found", "environment is not visible");
    if (!environmentMatchesFence(environment, input.fence)) {
      throw new EnvironmentServiceError("conflict", "Environment fence is not current");
    }
    if (environment.state !== "RELEASING") {
      throw new EnvironmentServiceError("conflict", "release capture requires the RELEASING Release authority");
    }
    if (environment.tenant !== order.tenant || environment.env_id !== order.env_id || input.fence.opId !== order.op_id) {
      throw new EnvironmentServiceError("conflict", "release capture order identities differ from current authority");
    }
    if (input.fence.ownerId == null || input.fence.ownerId !== order.owner_id || order.generation !== input.fence.generation) {
      throw new EnvironmentServiceError("conflict", "release capture order owner/generation is not current");
    }
    const operation = this.store.getEnvironmentOperation(input.fence.opId);
    if (operation == null || operation.env_id !== input.fence.envId ||
        operation.kind !== "RELEASE" || operation.expected_generation !== input.fence.generation ||
        (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")) {
      throw new EnvironmentServiceError("conflict", "Release operation is not the current active RELEASE authority");
    }
    const durable = currentAllocation(this.store, input.fence.envId, input.fence.generation);
    const durableRef = durable == null ? null : allocationRefFromRecord(durable);
    if (durable == null || durableRef == null || !allocationRefEquals(durableRef, input.allocation) ||
        !allocationRefEquals(durableRef, order.allocation)) {
      throw new EnvironmentServiceError("conflict", "release capture allocation does not match the current durable allocation");
    }
    const intentId = `release-capture:${input.fence.opId}`;
    const prior = this.releaseCaptureCommands.get(intentId);
    if (prior != null) {
      if (stableStringify(prior.order) !== stableStringify(order) || !allocationRefEquals(prior.allocation, input.allocation)) {
        throw new EnvironmentServiceError("conflict", "release capture intent is already bound to different immutable input");
      }
      return prior.command;
    }
    const command = CheckpointSaveCaptureCommandSchema.parse({
      command_kind: "checkpoint_save_capture",
      command_id: `envcmd-rel-${sha256Hex(stableStringify({
        op_id: input.fence.opId,
        env_id: input.fence.envId,
        generation: input.fence.generation,
        checkpoint_id: order.checkpoint_id,
      })).slice(0, 40)}`,
      tenant: order.tenant,
      env_id: order.env_id,
      generation: order.generation,
      owner_id: order.owner_id,
      agent_incarnation_id: order.agent_incarnation_id,
      op_id: order.op_id,
      operation_token: order.operation_token,
      checkpoint_id: order.checkpoint_id,
      checkpoint_revision: order.checkpoint_revision,
      allocation: durableRef,
      storage: { op_prefix: order.storage_op_prefix },
      limits: order.limits,
    });
    this.releaseCaptureCommands.set(intentId, { order, allocation: input.allocation, command });
    return command;
  }

  /**
   * Deliver the minted release-capture command through the registered
   * handler. Unknown or tampered command identities are refused before any
   * dispatch.
   */
  async dispatchReleaseCheckpointCapture(raw: unknown): Promise<unknown> {
    const command = CheckpointSaveCaptureCommandSchema.parse(raw);
    const intent = [...this.releaseCaptureCommands.values()].find((candidate) => candidate.command.command_id === command.command_id);
    if (intent == null || stableStringify(intent.command) !== stableStringify(command)) {
      throw new EnvironmentServiceError("conflict", "release capture command was not minted by this registry");
    }
    if (this.releaseCaptureHandler == null) {
      throw new EnvironmentServiceError("unavailable", "no release checkpoint capture handler is registered");
    }
    return this.releaseCaptureHandler(command);
  }

  //
  // RES002 resume seams (Q3-A, additive; zero deleted lines). The resume
  // prepare dispatch reuses the UNCHANGED ENV003 prepare command shape and
  // semantics (capability negotiation, RT003 revision projection, gate
  // intent); the restore-install dispatch carries the PINNED checkpoint
  // descriptor and the typed restore request only — never a workspace root
  // path or a raw caller storage key. Both seams admit ONLY the RESUMING +
  // active-RESUME authority (assertQueueAuthority's prepare is
  // CREATE+CREATING-guarded and stays untouched), mint exactly one command
  // per op with the immutable-input dedupe, and deliver through handlers
  // registered per agent incarnation (multi-worker; dispatch routes by the
  // command's incarnation and refuses unmatched identities).

  /** One-time-per-incarnation registration of the node-side resume prepare handler. */
  registerResumePrepareHandler(
    identity: { agent_incarnation_id: string },
    handler: (command: EnvironmentAgentCommand) => Promise<unknown>,
  ): void {
    if (identity.agent_incarnation_id.trim() === "") {
      throw new EnvironmentServiceError("validation", "resume prepare handler identity requires an agent incarnation");
    }
    if (this.resumePrepareHandlers.has(identity.agent_incarnation_id)) {
      throw new EnvironmentServiceError("conflict", "resume prepare handler is already registered for this incarnation");
    }
    this.resumePrepareHandlers.set(identity.agent_incarnation_id, handler);
  }

  hasResumePrepareHandler(incarnation: string): boolean {
    return this.resumePrepareHandlers.has(incarnation);
  }

  /**
   * Validate resume currentness (RESUMING authority, active RESUME op, new-
   * generation allocation fence) and mint the single typed prepare command
   * for the fresh generation-(N+1) owner with create-owner input shape.
   */
  queueResumePrepare(input: {
    fence: EnvironmentFence;
    allocation: AllocationRef;
    order: ResumePrepareOrder;
  }): EnvironmentAgentCommand {
    const order = ResumePrepareOrderSchema.parse(input.order);
    const environment = this.store.getEnvironment(input.fence.envId);
    if (environment == null) throw new EnvironmentServiceError("not_found", "environment is not visible");
    if (!resumeEnvironmentMatchesFence(environment, input.fence)) {
      throw new EnvironmentServiceError("conflict", "Environment fence is not current");
    }
    if (environment.state !== "RESUMING") {
      throw new EnvironmentServiceError("conflict", "resume prepare requires the RESUMING Resume authority");
    }
    if (environment.tenant !== order.tenant || environment.env_id !== order.env_id || input.fence.opId !== order.op_id) {
      throw new EnvironmentServiceError("conflict", "resume prepare order identities differ from current authority");
    }
    if (input.fence.ownerId == null || input.fence.ownerId !== order.owner_id || order.generation !== input.fence.generation) {
      throw new EnvironmentServiceError("conflict", "resume prepare order owner/generation is not current");
    }
    const operation = this.store.getEnvironmentOperation(input.fence.opId);
    if (operation == null || operation.env_id !== input.fence.envId ||
        operation.kind !== "RESUME" || operation.expected_generation !== input.fence.generation ||
        (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")) {
      throw new EnvironmentServiceError("conflict", "Resume operation is not the current active RESUME authority");
    }
    const durable = currentAllocation(this.store, input.fence.envId, input.fence.generation);
    const durableRef = durable == null ? null : allocationRefFromRecord(durable);
    if (durable == null || durableRef == null || !allocationRefEquals(durableRef, input.allocation) ||
        !allocationRefEquals(durableRef, order.allocation)) {
      throw new EnvironmentServiceError("conflict", "resume prepare allocation does not match the current durable allocation");
    }
    if (durable.owner_id !== order.owner_id) {
      throw new EnvironmentServiceError("conflict", "resume prepare owner does not match the durable allocation owner");
    }
    const intentId = `resume-prepare:${input.fence.opId}`;
    const prior = this.resumePrepareCommands.get(intentId);
    if (prior != null) {
      if (stableStringify(prior.order) !== stableStringify(order) || !allocationRefEquals(prior.allocation, input.allocation)) {
        throw new EnvironmentServiceError("conflict", "resume prepare intent is already bound to different immutable input");
      }
      return prior.command;
    }
    // The ENV003 dispatch semantics are unchanged: same capability
    // negotiation, same RT003 exact-revision projection, same gate intent.
    const required = this.requiredCapability(environment);
    const projection = this.revisionProjection(environment);
    const gate = this.requireGate();
    const executionId = prepareExecutionId(input.fence, order.owner_id);
    // Server-owned node coordinate: the durable allocation's node identity
    // (fixed-pool node or lease coordinate). The node handler echoes it into
    // the prepare facts; WIR001 owns richer composition.
    const nodeId = durable.resource_kind === "fixed_pool"
      ? durable.node_id
      : durable.lease_id;
    if (nodeId == null || nodeId === "") {
      throw new EnvironmentServiceError("conflict", "resume prepare has no durable node identity");
    }
    const command = EnvironmentAgentCommandSchema.parse({
      command_kind: "prepare",
      command_id: `envcmd-resprep-${sha256Hex(stableStringify({
        op_id: input.fence.opId,
        env_id: input.fence.envId,
        generation: input.fence.generation,
        owner_id: order.owner_id,
      })).slice(0, 40)}`,
      env_id: input.fence.envId,
      generation: input.fence.generation,
      owner_id: order.owner_id,
      agent_incarnation_id: order.agent_incarnation_id,
      op_id: input.fence.opId,
      execution_id: executionId,
      allocation: durableRef,
      required_capability: required,
      revision: projection,
      network: environment.network,
      gate: this.gateIntent(environment.env_id, executionId),
      node_id: nodeId,
      enforcer_id: gate.enforcerId,
    });
    this.resumePrepareCommands.set(intentId, { order, allocation: input.allocation, command });
    return command;
  }

  /**
   * Deliver the minted resume-prepare command through the handler registered
   * for the command's agent incarnation. Unknown or tampered command
   * identities are refused before any dispatch; an unmatched incarnation is
   * refused (never rerouted).
   */
  async dispatchResumePrepare(raw: unknown): Promise<unknown> {
    const command = EnvironmentAgentCommandSchema.parse(raw);
    if (command.command_kind !== "prepare") {
      throw new EnvironmentServiceError("conflict", "resume prepare dispatch requires a prepare command");
    }
    const intent = [...this.resumePrepareCommands.values()].find((candidate) => candidate.command.command_id === command.command_id);
    if (intent == null || stableStringify(intent.command) !== stableStringify(command)) {
      throw new EnvironmentServiceError("conflict", "resume prepare command was not minted by this registry");
    }
    const handler = this.resumePrepareHandlers.get(command.agent_incarnation_id);
    if (handler == null) {
      throw new EnvironmentServiceError("unavailable", "no resume prepare handler is registered for the command incarnation");
    }
    return handler(command);
  }

  /** One-time-per-incarnation registration of the node-side restore-install handler. */
  registerCheckpointRestoreInstallHandler(
    identity: { agent_incarnation_id: string },
    handler: (command: CheckpointRestoreInstallCommand) => Promise<unknown>,
  ): void {
    if (identity.agent_incarnation_id.trim() === "") {
      throw new EnvironmentServiceError("validation", "restore install handler identity requires an agent incarnation");
    }
    if (this.restoreInstallHandlers.has(identity.agent_incarnation_id)) {
      throw new EnvironmentServiceError("conflict", "restore install handler is already registered for this incarnation");
    }
    this.restoreInstallHandlers.set(identity.agent_incarnation_id, handler);
  }

  hasCheckpointRestoreInstallHandler(incarnation: string): boolean {
    return this.restoreInstallHandlers.has(incarnation);
  }

  /**
   * Validate resume currentness (RESUMING authority, active RESUME op,
   * new-generation allocation fence) and the PINNED CURRENCY (the order's
   * descriptor must be the environment's current checkpoint reference and the
   * op's pin — a restore order whose checkpoint_id differs is rejected before
   * dispatch; no historical/rollback restore), then mint the single typed
   * restore-install command.
   */
  queueCheckpointRestoreInstall(input: {
    fence: EnvironmentFence;
    allocation: AllocationRef;
    order: CheckpointRestoreInstallOrder;
  }): CheckpointRestoreInstallCommand {
    const order = CheckpointRestoreInstallOrderSchema.parse(input.order);
    const environment = this.store.getEnvironment(input.fence.envId);
    if (environment == null) throw new EnvironmentServiceError("not_found", "environment is not visible");
    if (!resumeEnvironmentMatchesFence(environment, input.fence)) {
      throw new EnvironmentServiceError("conflict", "Environment fence is not current");
    }
    if (environment.state !== "RESUMING") {
      throw new EnvironmentServiceError("conflict", "restore install requires the RESUMING Resume authority");
    }
    if (environment.tenant !== order.tenant || environment.env_id !== order.env_id || input.fence.opId !== order.op_id) {
      throw new EnvironmentServiceError("conflict", "restore install order identities differ from current authority");
    }
    if (input.fence.ownerId == null || input.fence.ownerId !== order.owner_id || order.generation !== input.fence.generation) {
      throw new EnvironmentServiceError("conflict", "restore install order owner/generation is not current");
    }
    const operation = this.store.getEnvironmentOperation(input.fence.opId);
    if (operation == null || operation.env_id !== input.fence.envId ||
        operation.kind !== "RESUME" || operation.expected_generation !== input.fence.generation ||
        (operation.phase !== "ADMITTED" && operation.phase !== "RUNNING")) {
      throw new EnvironmentServiceError("conflict", "Resume operation is not the current active RESUME authority");
    }
    // Pinned currency: current_checkpoint_id == op pin == order descriptor.
    // RES002 never restores a non-current (historical) checkpoint and never
    // relies on a null current_ref.
    if (environment.current_checkpoint_id == null ||
        environment.current_checkpoint_id !== operation.pinned_checkpoint_id ||
        environment.current_checkpoint_id !== order.descriptor.checkpoint_id ||
        order.checkpoint_id !== order.descriptor.checkpoint_id ||
        order.request.current_ref == null ||
        order.request.current_ref.checkpoint_id !== order.descriptor.checkpoint_id) {
      throw new EnvironmentServiceError("conflict", "restore install order is not the pinned current checkpoint (historical/rollback restore is unreachable)");
    }
    const durable = currentAllocation(this.store, input.fence.envId, input.fence.generation);
    const durableRef = durable == null ? null : allocationRefFromRecord(durable);
    if (durable == null || durableRef == null || !allocationRefEquals(durableRef, input.allocation) ||
        !allocationRefEquals(durableRef, order.allocation)) {
      throw new EnvironmentServiceError("conflict", "restore install allocation does not match the current durable allocation");
    }
    const intentId = `restore-install:${input.fence.opId}`;
    const prior = this.restoreInstallCommands.get(intentId);
    if (prior != null) {
      if (stableStringify(prior.order) !== stableStringify(order) || !allocationRefEquals(prior.allocation, input.allocation)) {
        throw new EnvironmentServiceError("conflict", "restore install intent is already bound to different immutable input");
      }
      return prior.command;
    }
    const command = CheckpointRestoreInstallCommandSchema.parse({
      command_kind: "checkpoint_restore_install",
      command_id: `envcmd-resrestore-${sha256Hex(stableStringify({
        op_id: input.fence.opId,
        env_id: input.fence.envId,
        generation: input.fence.generation,
        checkpoint_id: order.checkpoint_id,
        owner_id: order.owner_id,
      })).slice(0, 40)}`,
      tenant: order.tenant,
      env_id: order.env_id,
      generation: order.generation,
      owner_id: order.owner_id,
      agent_incarnation_id: order.agent_incarnation_id,
      op_id: order.op_id,
      operation_token: order.operation_token,
      allocation: durableRef,
      checkpoint_id: order.checkpoint_id,
      checkpoint_revision: order.checkpoint_revision,
      descriptor: order.descriptor,
      request: order.request,
      runtime_limits: order.runtime_limits,
    });
    this.restoreInstallCommands.set(intentId, { order, allocation: input.allocation, command });
    return command;
  }

  /**
   * Deliver the minted restore-install command through the handler registered
   * for the command's agent incarnation. Unknown or tampered command
   * identities are refused before any dispatch; an unmatched incarnation is
   * refused (never rerouted).
   */
  async dispatchCheckpointRestoreInstall(raw: unknown): Promise<unknown> {
    const command = CheckpointRestoreInstallCommandSchema.parse(raw);
    const intent = [...this.restoreInstallCommands.values()].find((candidate) => candidate.command.command_id === command.command_id);
    if (intent == null || stableStringify(intent.command) !== stableStringify(command)) {
      throw new EnvironmentServiceError("conflict", "restore install command was not minted by this registry");
    }
    const handler = this.restoreInstallHandlers.get(command.agent_incarnation_id);
    if (handler == null) {
      throw new EnvironmentServiceError("unavailable", "no restore install handler is registered for the command incarnation");
    }
    return handler(command);
  }

  private assertQueueAuthority(
    principal: TrustedRuntimePrincipal,
    fence: EnvironmentFence,
    allocation: AllocationRef,
    kind: PendingIntent["kind"],
    prepareOwnerId: string | null,
  ): void {
    const environment = this.environments.get(principal, fence.envId);
    if (environment == null) throw new EnvironmentServiceError("not_found", "environment is not visible");
    if (!environmentMatchesFence(environment, fence)) throw new EnvironmentServiceError("conflict", "Environment fence is not current");
    const operation = this.store.getEnvironmentOperation(fence.opId);
    if (operation == null || operation.env_id !== fence.envId || operation.expected_generation !== fence.generation) {
      throw new EnvironmentServiceError("conflict", "Environment operation is not current");
    }
    if (kind === "prepare") {
      if (operation.kind !== "CREATE" || environment.state !== "CREATING" || fence.ownerId !== null || prepareOwnerId == null) {
        throw new EnvironmentServiceError("conflict", "prepare requires the current CREATE authority");
      }
    } else if (operation.kind !== "EXECUTE" || environment.state !== "READY" || fence.ownerId == null) {
      throw new EnvironmentServiceError("conflict", "execute requires current READY owner authority");
    }
    const durable = currentAllocation(this.store, fence.envId, fence.generation);
    const durableRef = durable == null ? null : allocationRefFromRecord(durable);
    if (durable == null || durableRef == null || !allocationRefEquals(durableRef, allocation)) {
      throw new EnvironmentServiceError("conflict", "AllocationRef does not match current durable Environment allocation");
    }
    if (kind === "prepare" && durable.owner_id !== prepareOwnerId) {
      throw new EnvironmentServiceError("conflict", "prepare owner does not match current allocation owner");
    }
    if (kind === "execute" && durable.owner_id !== fence.ownerId) {
      throw new EnvironmentServiceError("conflict", "execution owner does not match current allocation owner");
    }
  }

  private requiredCapability(environment: Environment): EnvironmentCommandCapabilityRequirement {
    const revision = this.store.getRevision(environment.revision_id);
    if (revision == null || revision.state !== "READY" || revision.manifest_digest == null) {
      throw new EnvironmentServiceError("conflict", "Environment revision is not current READY authority");
    }
    return {
      protocol: "runx-environment",
      protocol_version: "1",
      workspace_contract_version: environment.workspace_contract.contract_version,
      checkpoint_contract_version: "0.4.0-chk001-r1",
      platform: revision.platform,
      network_enforcer: ENV003_NETWORK_ENFORCER,
      oci_runtime: ENV003_OCI_RUNTIME,
    };
  }

  private revisionProjection(environment: Environment): EnvironmentCommandRevisionProjection {
    const revision = this.store.getRevision(environment.revision_id);
    if (revision == null || revision.state !== "READY" || revision.repository == null || revision.manifest_digest == null) {
      throw new EnvironmentServiceError("conflict", "RT003 READY projection is unavailable");
    }
    if (revision.source_kind === "prebuilt") {
      return {
        revision_id: revision.revision_id,
        repository: revision.repository,
        manifest_digest: revision.manifest_digest,
        platform: revision.platform,
        source: { kind: "prebuilt" },
      };
    }
    if (revision.build_id == null) throw new EnvironmentServiceError("conflict", "dockerfile revision has no RT003 build identity");
    const build = this.store.getBuildOperation(revision.build_id);
    if (build == null || build.request.source.source_id !== revision.source_id) {
      throw new EnvironmentServiceError("conflict", "RT003 immutable source operation is unavailable");
    }
    return {
      revision_id: revision.revision_id,
      repository: revision.repository,
      manifest_digest: revision.manifest_digest,
      platform: revision.platform,
      source: {
        kind: "dockerfile",
        context_ref: build.request.source.context_ref,
        context_hash: build.request.source.context_hash,
      },
    };
  }

  private requireGate(): GateConfig {
    if (this.gate == null) {
      throw new EnvironmentServiceError("unavailable", "Environment gated-OCI execution requires deployment GateConfig");
    }
    return this.gate;
  }

  private gateIntent(envId: string, executionId: string): EnvironmentGateIntent {
    const gate = this.requireGate();
    return EnvironmentGateIntentSchema.parse({
      topology: {
        seq: gateSeqForJob(`environment:${envId}:${executionId}`),
        resolverIps: gate.resolverIps,
        proxyEndpoints: gate.proxyEndpoints,
        internalCidrs: gate.internalCidrs,
        metadataEndpoints: gate.metadataEndpoints,
      },
      enforcer: {
        enforcerId: gate.enforcerId,
        enforcerRevision: gate.enforcerRevision,
        heartbeatTimeoutMs: gate.heartbeatTimeoutMs,
      },
    });
  }

  private tokenTargetsIntent(intent: PendingIntent, token: AgentTokenPayload): boolean {
    const allocation = currentAllocation(this.store, intent.fence.envId, intent.fence.generation);
    if (allocation == null) return false;
    const ref = allocationRefFromRecord(allocation);
    return ref != null && allocationRefEquals(ref, intent.allocation) && agentOwnsAllocation(this.store, allocation, token);
  }

  /**
   * T02 (#605 — F-A05): the node-facing revision-read authority chain. The
   * revision must be visible to the token's bound tenant (own tenant, or the
   * explicit `shared` visibility), READY, and carry complete publication
   * facts (complete + platform-verified publication with an immutable
   * manifest identity) before any store result is returned. Every denial
   * collapses to the same `undefined` the absent case produces — the route
   * renders it as the identical typed not-found, so a foreign, non-READY,
   * incomplete, guessed or stale target leaks no private facts. The returned
   * record shape is the existing consumer contract (`{ revision }`).
   */
  authorizedRevisionForAgent(revisionId: string, token: AgentTokenPayload): RuntimeRevisionRecord | undefined {
    const tenant = this.agentTenantAuthority(token);
    if (tenant == null) return undefined;
    const revision = this.store.getRevision(revisionId);
    if (revision == null) return undefined;
    if (revision.visibility !== "shared" && revision.tenant !== tenant) return undefined;
    if (revision.state !== "READY") return undefined;
    if (revision.publication?.complete !== true || revision.publication.platform_verified !== true) return undefined;
    if (revision.manifest_digest == null || revision.repository == null) return undefined;
    return revision;
  }

  /**
   * T02 (#605 — F-A05): the ONE tenant an authenticated agent token may act
   * for on the node-facing read surface. Lease-bound (elastic) tokens resolve
   * through their durable lease — which must be current (epoch fence) and
   * non-terminal; leaseless (pool) tokens resolve through the live
   * environment allocation they currently own, the same ownership fence the
   * poll/result channel enforces (`agentOwnsAllocation`). No resolvable
   * authority ⇒ null ⇒ every read is denied.
   */
  private agentTenantAuthority(token: AgentTokenPayload): string | null {
    if (token.lease_id !== "") {
      const lease = this.store.getLease(token.lease_id);
      if (lease == null || lease.epoch !== token.epoch) return null;
      if (isTerminalLeaseState(lease.state)) return null;
      return lease.tenant;
    }
    for (const allocation of this.store.listLiveAllocations("environment")) {
      if (allocation.state !== "live") continue;
      if (!agentOwnsAllocation(this.store, allocation, token)) continue;
      const environment = this.store.getEnvironment(allocation.consumer_id);
      if (environment != null) return environment.tenant;
    }
    return null;
  }

  private bindDelivery(
    intent: PendingIntent,
    request: EnvironmentAgentPollRequest,
    token: AgentTokenPayload,
    environment: Environment,
    required: EnvironmentCommandCapabilityRequirement,
  ): EnvironmentAgentCommand {
    this.assertQueueAuthority(intent.principal, intent.fence, intent.allocation, intent.kind,
      intent.kind === "prepare" ? intent.ownerId : null);
    // #227 (v0.4-ENV003-RVK1): a revoked incarnation is never re-bound (K5
    // no-reattach) — re-binding would re-mint its tombstoned command identity.
    if (intent.revokedIncarnations.has(request.agent_incarnation_id)) {
      throw new EnvironmentServiceError("conflict", "agent incarnation was revoked for this intent and cannot be re-bound (K5 no-reattach)");
    }
    const projection = this.revisionProjection(environment);
    const gate = this.requireGate();
    const allocation = currentAllocation(this.store, intent.fence.envId, intent.fence.generation);
    if (allocation == null) throw new EnvironmentServiceError("conflict", "Environment allocation disappeared before dispatch");

    if (intent.kind === "prepare") {
      const executionId = prepareExecutionId(intent.fence, intent.ownerId);
      const nodeId = allocation.resource_kind === "fixed_pool" ? allocation.node_id : token.agent_id;
      if (nodeId == null || nodeId === "") throw new EnvironmentServiceError("conflict", "prepare has no durable node identity");
      const commandIdValue = commandId("prepare", intent.fence, request.agent_incarnation_id, executionId);
      if (this.retiredCommandIds.has(commandIdValue) || this.revokedCommandIds.has(commandIdValue)) {
        throw new EnvironmentServiceError("conflict", "prepare command identity was retired/revoked and must not be redelivered");
      }
      const command: EnvironmentAgentCommand = {
        command_kind: "prepare",
        command_id: commandIdValue,
        env_id: intent.fence.envId,
        generation: intent.fence.generation,
        owner_id: intent.ownerId,
        agent_incarnation_id: request.agent_incarnation_id,
        op_id: intent.fence.opId,
        execution_id: executionId,
        allocation: intent.allocation,
        required_capability: required,
        revision: projection,
        network: environment.network,
        gate: this.gateIntent(environment.env_id, executionId),
        node_id: nodeId,
        enforcer_id: gate.enforcerId,
      };
      intent.delivery = {
        command,
        agentId: token.agent_id,
        agentIncarnationId: request.agent_incarnation_id,
        capabilityId: request.capability.capability_id,
      };
      return command;
    }

    const execution: EnvironmentExecution = this.environments.admitExecution(intent.principal, intent.fence, {
      agentIncarnationId: request.agent_incarnation_id,
      spec: intent.spec,
      status: "ACCEPTED",
    });
    const commandIdValue = commandId("execute", intent.fence, request.agent_incarnation_id, execution.execution_id);
    if (this.retiredCommandIds.has(commandIdValue)) {
      throw new EnvironmentServiceError("conflict", "execute command identity was retired and must not be redelivered");
    }
    const command: EnvironmentAgentCommand = {
      command_kind: "execute",
      command_id: commandIdValue,
      env_id: intent.fence.envId,
      generation: intent.fence.generation,
      owner_id: intent.fence.ownerId as string,
      agent_incarnation_id: request.agent_incarnation_id,
      op_id: intent.fence.opId,
      execution_id: execution.execution_id,
      allocation: intent.allocation,
      required_capability: required,
      revision: projection,
      network: environment.network,
      gate: this.gateIntent(environment.env_id, execution.execution_id),
      execution: execution.spec,
      ...(intent.v06ServiceId == null ? {} : { v06_service_id: intent.v06ServiceId }),
    };
    intent.delivery = {
      command,
      agentId: token.agent_id,
      agentIncarnationId: request.agent_incarnation_id,
      capabilityId: request.capability.capability_id,
    };
    return command;
  }

  private preflightResult(intent: PendingIntent, result: EnvironmentAgentResult): string | null {
    const environment = this.store.getEnvironment(result.env_id);
    if (environment == null) return "Environment no longer exists";
    if (!environmentMatchesFence(environment, intent.fence)) return "Environment authority changed before result admission";
    if (intent.kind === "prepare" && environment.state !== "CREATING") return `Environment is transitional/non-creating (${environment.state})`;
    if (intent.kind === "execute" && environment.state !== "READY") return `Environment is transitional/non-ready (${environment.state})`;
    const allocation = currentAllocation(this.store, result.env_id, result.generation);
    const ref = allocation == null ? null : allocationRefFromRecord(allocation);
    if (ref == null || !allocationRefEquals(ref, result.allocation)) return "durable AllocationRef changed before result admission";
    if (intent.kind === "execute") {
      const execution = this.store.listEnvironmentHistory(result.env_id, 100).executions.find(
        (candidate) => candidate.execution_id === result.execution_id,
      );
      if (execution == null || execution.env_id !== result.env_id || execution.generation !== result.generation ||
          execution.owner_id !== result.owner_id || execution.op_id !== result.op_id ||
          execution.agent_incarnation_id !== result.agent_incarnation_id ||
          (execution.status !== "ACCEPTED" && execution.status !== "STARTED")) {
        return "durable execution identity/status changed before result admission";
      }
    }
    return null;
  }

  /**
   * K5 incarnation revoke, observed when a successor incarnation of the SAME
   * owner agent polls while a delivery is in flight.
   *
   * Execute window: the in-flight execution terminalizes AMBIGUOUS and the
   * EXECUTE op FAILED — the Environment returns to READY (admissible; a fresh
   * EXECUTE may be claimed) through the ENV002 outcome transaction.
   *
   * Prepare window (#227, v0.4-ENV003-RVK1): the intent RE-QUEUES to the
   * successor incarnation. The ENV002 frozen authority has exactly one durable
   * exit from CREATING — `commitEnvironmentReady` under the still-active
   * CREATE operation (store: READY commit requires `state='CREATING'` plus an
   * ADMITTED/RUNNING CREATE op; `advanceEnvironmentOperation` performs no
   * CREATING state transition; ENV001 admits no operation kind for an
   * existing CREATING environment). Terminalizing the CREATE op with a typed
   * failure would therefore seal the Environment in CREATING forever — the
   * #227 "typed terminal failure returning the Environment to an admissible
   * state" branch has no transaction in the frozen state machine, and the
   * merged-authority rule (ENV003 contract §2: only the ENV002
   * service/store transaction mutates; no second state machine) forbids
   * inventing one. The authority-prescribed convergence is re-queue: the
   * revoked incarnation's command is tombstoned above (never replayed or
   * adopted; its late result is stale evidence), the intent's immutable input
   * (principal / fence / allocation / CREATE owner) is incarnation-independent
   * and still current, and the successor incarnation binds a FRESH command —
   * command identity hashes the incarnation — under re-verified current
   * authority in bindDelivery (K1). Deleting the intent here was the #225
   * live-observed stranding defect: no re-queue, no terminal, CREATING
   * forever. The successor's own poll (the same one that observes the revoke)
   * re-binds immediately, so convergence is bounded by one poll cycle of the
   * successor incarnation.
   */
  private async revokeOldIncarnation(intent: PendingIntent, delivery: Delivery, observedIncarnation: string): Promise<void> {
    const command = delivery.command;
    this.revokedCommandIds.add(command.command_id);
    intent.revokedIncarnations.add(delivery.agentIncarnationId);
    if (intent.kind === "execute") {
      try {
        this.environments.recordExecutionOutcome(intent.principal, intent.fence, command.execution_id, {
          status: "AMBIGUOUS",
          result: {
            reason: "agent incarnation changed while Environment execution was in flight",
            prior_agent_incarnation_id: delivery.agentIncarnationId,
            observed_agent_incarnation_id: observedIncarnation,
          },
        });
        this.environments.completeOperation(intent.principal, intent.fence, "FAILED",
          { executionId: command.execution_id, ambiguous: true },
          "agent incarnation changed while Environment execution was in flight");
      } catch (error) {
        this.recordEvidence("transition-race", command.command_id, command.env_id,
          `incarnation revoke raced current authority: ${boundedReason(error)}`);
      }
      this.recordEvidence("incarnation-revoked", command.command_id, command.env_id,
        `old incarnation ${delivery.agentIncarnationId} revoked by ${observedIncarnation}; command will not be replayed`);
      this.pending.delete(intent.intentId);
      return;
    }
    this.recordEvidence("incarnation-revoked", command.command_id, command.env_id,
      `old incarnation ${delivery.agentIncarnationId} revoked by ${observedIncarnation}; prepare intent re-queued to the successor incarnation (prior command tombstoned, never replayed)`);
    intent.delivery = null;
  }

  /**
   * ENV003-F07/P3-OBS-1: a redelivered command must still be backed by current
   * Environment authority. A delivery whose fence/operation/allocation authority
   * moved is retired (tombstoned, dropped from the pending map) with bounded
   * evidence, so poll can neither replay it nor return it again.
   */
  private redeliveryAuthorityCurrent(intent: PendingIntent): boolean {
    try {
      this.assertQueueAuthority(intent.principal, intent.fence, intent.allocation, intent.kind,
        intent.kind === "prepare" ? intent.ownerId : null);
      return true;
    } catch (error) {
      if (!(error instanceof EnvironmentServiceError) && !(error instanceof EcfError)) throw error;
      const command = intent.delivery?.command;
      if (command != null) {
        this.recordEvidence("dispatch-refused", command.command_id, command.env_id,
          `delivery authority is no longer current; command retired without redelivery: ${boundedReason(error)}`);
        this.retireDelivery(intent, command.command_id);
      }
      return false;
    }
  }

  /** Tombstone a delivery after any terminal disposition; it can never be redelivered. */
  private retireDelivery(intent: PendingIntent, commandIdValue: string): void {
    this.retiredCommandIds.add(commandIdValue);
    intent.delivery = null;
    this.pending.delete(intent.intentId);
  }

  private finishIntent(intent: PendingIntent, commandIdValue: string): void {
    this.completedCommandIds.add(commandIdValue);
    this.pending.delete(intent.intentId);
  }

  /** Bounded evidence ledger append (shared by the command core and the bridge). */
  recordEvidence(
    kind: EnvironmentRegistryEvidence["kind"], commandIdValue: string | null, envId: string | null, reason: string,
  ): void {
    this.evidence.push({ at: this.now(), kind, command_id: commandIdValue, env_id: envId, reason: reason.slice(0, 600) });
    while (this.evidence.length > this.evidenceLimit) this.evidence.shift();
  }
}

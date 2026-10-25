/**
 * T11 (#614) — ENV003 registry BRIDGE responsibility.
 *
 * Composition-Completion G5/R2 (#220): the CP↔node checkpoint-command delivery
 * bridge. Owns the bridged-command queue, the armed flag and the delivery
 * timeout; the queue entries wait for the owning agent incarnation to poll
 * the bridge route, then resolve with the typed outcome that node submits.
 * Delivery is bounded — a command no live node claims within the timeout
 * resolves with a typed owner refusal (never a hang). The dispatch methods
 * themselves are UNCHANGED (they live in the command core and deliver
 * exclusively through the registered owner handlers); the bridge is pure
 * composition over those seams.
 *
 * Extracted from EnvironmentAgentRegistry (facade) — behavior, ordering,
 * refusal taxonomy and evidence recording are unchanged.
 */
import { z } from "zod";
import { EcfError } from "@ecf/contracts";
import type { AgentTokenPayload } from "@ecf/contracts";
import type {
  EnvironmentAgentCommand,
  EnvironmentAgentResultAck,
  EnvironmentPrepareCommand,
} from "../../contracts/src/environment-command.ts";
import { EnvironmentAgentPollRequestSchema } from "../../contracts/src/environment-command.ts";
import type { CheckpointSaveCaptureCommand } from "./checkpoint-save.ts";
import type { CheckpointRestoreInstallCommand } from "./resume-orchestration.ts";
import { EnvironmentServiceError } from "./environments.ts";
import {
  prepareDeliveryTimeoutOutcome,
  type BridgedCheckpointCommand,
  type EnvironmentRegistryEvidence,
} from "./environment-agent-registry-core.ts";
import type { EnvironmentAgentPresence } from "./environment-agent-presence.ts";

/** Command-core owner-handler seams the bridge composes over. */
export interface EnvironmentAgentBridgeHooks {
  registerCheckpointSaveCaptureHandler(handler: (command: CheckpointSaveCaptureCommand) => Promise<unknown>): void;
  registerReleaseCheckpointCaptureHandler(handler: (command: CheckpointSaveCaptureCommand) => Promise<unknown>): void;
  registerCheckpointRestoreInstallHandler(
    identity: { agent_incarnation_id: string },
    handler: (command: CheckpointRestoreInstallCommand) => Promise<unknown>,
  ): void;
  registerResumePrepareHandler(
    identity: { agent_incarnation_id: string },
    handler: (command: EnvironmentAgentCommand) => Promise<unknown>,
  ): void;
  hasCheckpointRestoreInstallHandler(incarnation: string): boolean;
  hasResumePrepareHandler(incarnation: string): boolean;
}

export class EnvironmentAgentBridge {
  private readonly presence: EnvironmentAgentPresence;
  private readonly recordEvidence: (
    kind: EnvironmentRegistryEvidence["kind"], commandId: string | null, envId: string | null, reason: string,
  ) => void;
  private readonly bridgedCommands: BridgedCheckpointCommand[] = [];
  private bridgeArmed = false;
  private bridgeDeliveryTimeoutMs = 30_000;

  constructor(deps: {
    presence: EnvironmentAgentPresence;
    recordEvidence: (
      kind: EnvironmentRegistryEvidence["kind"], commandId: string | null, envId: string | null, reason: string,
    ) => void;
  }) {
    this.presence = deps.presence;
    this.recordEvidence = deps.recordEvidence;
  }

  get armed(): boolean {
    return this.bridgeArmed;
  }

  /**
   * Arm the node dispatch bridge: register the CP dispatch seams (save
   * capture, release capture — restore install and resume prepare register
   * lazily per incarnation at bridgePoll) over the queued node delivery.
   */
  arm(
    options: { deliveryTimeoutMs?: number },
    hooks: Pick<EnvironmentAgentBridgeHooks, "registerCheckpointSaveCaptureHandler" | "registerReleaseCheckpointCaptureHandler">,
  ): void {
    if (this.bridgeArmed) {
      throw new EnvironmentServiceError("conflict", "node checkpoint dispatch bridge is already armed");
    }
    if (options.deliveryTimeoutMs != null && (!Number.isInteger(options.deliveryTimeoutMs) || options.deliveryTimeoutMs <= 0)) {
      throw new EnvironmentServiceError("validation", "bridge delivery timeout must be a positive integer");
    }
    this.bridgeArmed = true;
    this.bridgeDeliveryTimeoutMs = options.deliveryTimeoutMs ?? this.bridgeDeliveryTimeoutMs;
    const deliverCapture = (command: CheckpointSaveCaptureCommand): Promise<unknown> =>
      this.enqueueBridgedCommand(command, {
        disposition: "IO_FAILURE",
        path: null,
        detail: "node checkpoint delivery timed out without a live agent poll",
      });
    // Exactly-once owner registrations (the owner methods enforce them). The
    // restore-install handler is per-incarnation and registers lazily at the
    // first bridge poll of each observed incarnation (bridgePoll).
    hooks.registerCheckpointSaveCaptureHandler(deliverCapture);
    hooks.registerReleaseCheckpointCaptureHandler(deliverCapture);
  }

  private async enqueueBridgedCommand(
    command: CheckpointSaveCaptureCommand | CheckpointRestoreInstallCommand | EnvironmentPrepareCommand,
    timeoutOutcome: unknown,
  ): Promise<unknown> {
    return new Promise((resolve) => {
      const entry: BridgedCheckpointCommand = {
        command,
        submitted: false,
        resolve,
        cancelTimer: () => undefined,
      };
      const timer = setTimeout(() => {
        const index = this.bridgedCommands.indexOf(entry);
        if (index >= 0) this.bridgedCommands.splice(index, 1);
        resolve(timeoutOutcome);
      }, this.bridgeDeliveryTimeoutMs);
      timer.unref?.();
      entry.cancelTimer = () => clearTimeout(timer);
      this.bridgedCommands.push(entry);
    });
  }

  /** Bridge poll: deliver one queued command to the polling incarnation. */
  async poll(
    raw: unknown,
    token: AgentTokenPayload,
    hooks: Pick<EnvironmentAgentBridgeHooks, "registerCheckpointRestoreInstallHandler" | "registerResumePrepareHandler" |
      "hasCheckpointRestoreInstallHandler" | "hasResumePrepareHandler">,
  ): Promise<CheckpointSaveCaptureCommand | CheckpointRestoreInstallCommand | EnvironmentPrepareCommand | null> {
    const request = EnvironmentAgentPollRequestSchema.parse(raw);
    if (request.agent_id !== token.agent_id) {
      throw new EcfError("unauthorized", "checkpoint command poll agent_id does not match authenticated agent token");
    }
    this.presence.observe(request, token);
    // Per-incarnation owner handler registration (exactly-once per the owner
    // method): the restore-install and R2 resume-prepare dispatches route by
    // the command's incarnation, so every incarnation observed on the bridge
    // is registrable.
    if (!hooks.hasCheckpointRestoreInstallHandler(request.agent_incarnation_id)) {
      hooks.registerCheckpointRestoreInstallHandler(
        { agent_incarnation_id: request.agent_incarnation_id },
        (command) =>
          this.enqueueBridgedCommand(command, {
            status: "RESTORE_INSTALL_REFUSED",
            reason: "node checkpoint delivery timed out without a live agent poll",
          }),
      );
    }
    // Composition-Completion R2 (#220): the resume-prepare dispatch resolves
    // with the ENV003 AMBIGUOUS prepare result on an unclaimed delivery —
    // the resume prepare leg fail-closes typed (PREPARE_FAILED), never hangs.
    if (!hooks.hasResumePrepareHandler(request.agent_incarnation_id)) {
      hooks.registerResumePrepareHandler(
        { agent_incarnation_id: request.agent_incarnation_id },
        (command) => {
          // dispatchResumePrepare itself refuses a non-prepare command before
          // any dispatch; a foreign kind here is an honest typed refusal.
          if (command.command_kind !== "prepare") {
            throw new EnvironmentServiceError("validation", "resume prepare handler requires a prepare command");
          }
          return this.enqueueBridgedCommand(command, prepareDeliveryTimeoutOutcome(command));
        },
      );
    }
    for (const entry of this.bridgedCommands) {
      if (entry.submitted || entry.command.agent_incarnation_id !== request.agent_incarnation_id) continue;
      // Lease-fence delivery: a lease-scoped checkpoint command is delivered
      // only to the agent holding that exact lease/epoch (fixed-pool commands
      // have no epoch; incarnation identity is the fence).
      if (entry.command.allocation.kind === "lease") {
        const allocation = entry.command.allocation as { lease_id: string; epoch: number };
        if (token.lease_id !== allocation.lease_id || token.epoch !== allocation.epoch) continue;
      }
      entry.submitted = true;
      return entry.command;
    }
    return null;
  }

  /** Bridge result: resolve the waiter for a submitted command (idempotent). */
  result(raw: unknown, token: AgentTokenPayload): EnvironmentAgentResultAck {
    const parsed = z.object({
      command_id: z.string().min(1),
      agent_incarnation_id: z.string().min(1),
      outcome: z.unknown(),
    }).strict().safeParse(raw);
    if (!parsed.success) {
      throw new EcfError("validation", "checkpoint command result shape is invalid");
    }
    const result = parsed.data;
    const index = this.bridgedCommands.findIndex(
      (entry) => entry.command.command_id === result.command_id,
    );
    const entry = index >= 0 ? this.bridgedCommands[index] : undefined;
    if (entry == null) {
      return { ack: true, disposition: "stale", reason: "unknown checkpoint command result" };
    }
    if (entry.command.agent_incarnation_id !== result.agent_incarnation_id) {
      this.recordEvidence("rejected-result", result.command_id, entry.command.env_id, "checkpoint command result incarnation fence mismatch");
      return { ack: true, disposition: "stale", reason: "checkpoint command result incarnation fence mismatch" };
    }
    this.bridgedCommands.splice(index, 1);
    entry.cancelTimer();
    entry.resolve(result.outcome);
    return { ack: true, disposition: "accepted", reason: null };
  }
}

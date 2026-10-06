/**
 * Composition-Completion G5 (#220) — the node side of the CP↔node checkpoint
 * dispatch bridge.
 *
 * A bounded polling loop over the SAME ENV003 command-channel machinery the
 * environment runner already uses (agent-token authenticated HTTP poll/result
 * on the control plane). Each tick polls the bridge route; a delivered
 * checkpoint command is routed by `command_kind` to the OWNER runner handlers
 * (`handleCheckpointSaveCapture` / `handleCheckpointRestoreInstall` — and,
 * per R2 (#220), `handleEnvironmentPrepare` for the RESUME resume-prepare
 * environment command) and the typed outcome is submitted back through the
 * result route. No new transport, no new command schema: the wire shapes are
 * the existing owner-typed checkpoint/prepare commands and outcomes, fenced
 * by the agent incarnation.
 *
 * Owner semantics are untouched: the runner's own quiescence/incarnation/
 * workspace-root fences apply verbatim inside its handlers; a handler refusal
 * (typed outcome or typed error) is submitted as the outcome so the CP-side
 * orchestrators observe the exact owner refusal — never a hang, never a
 * silent swallow.
 */
import { EcfError } from "@ecf/contracts";
import type { EnvironmentAgentTransport, BridgedCheckpointCommand } from "./environment-runner.ts";
import { environmentPrepareRefusal } from "./environment-runner.ts";
import type { EnvironmentRunner } from "./environment-runner.ts";

const DEFAULT_BRIDGE_POLL_INTERVAL_MS = 1000;

export interface NodeCheckpointBridgeDeps {
  runner: EnvironmentRunner;
  transport: EnvironmentAgentTransport;
  pollIntervalMs?: number;
  warn?: (message: string) => void;
}

export class NodeCheckpointCommandBridge {
  private readonly runner: EnvironmentRunner;
  private readonly transport: EnvironmentAgentTransport;
  private readonly pollIntervalMs: number;
  private readonly warn: (message: string) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy = false;

  constructor(deps: NodeCheckpointBridgeDeps) {
    if (deps.runner == null || deps.transport == null) {
      throw new EcfError("validation", "checkpoint command bridge requires the environment runner and its transport");
    }
    this.runner = deps.runner;
    this.transport = deps.transport;
    this.pollIntervalMs = Math.max(250, deps.pollIntervalMs ?? DEFAULT_BRIDGE_POLL_INTERVAL_MS);
    this.warn = deps.warn ?? (() => undefined);
  }

  start(): void {
    if (this.timer != null) return;
    if (typeof this.transport.checkpointPoll !== "function" || typeof this.transport.checkpointResult !== "function") {
      this.warn("checkpoint dispatch bridge unavailable: transport carries no bridge surface");
      return;
    }
    const tick = (): void => {
      void this.runOnce().catch((error: unknown) => {
        this.warn(`checkpoint bridge poll failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    };
    tick();
    this.timer = setInterval(tick, this.pollIntervalMs);
  }

  stop(): void {
    if (this.timer == null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async runOnce(): Promise<unknown> {
    if (this.busy) return null;
    this.busy = true;
    try {
      const poll = this.transport.checkpointPoll;
      const submit = this.transport.checkpointResult;
      if (poll == null || submit == null) return null;
      const command: BridgedCheckpointCommand | null = await poll.call(this.transport, {
        agent_id: this.runner.agentId,
        agent_incarnation_id: this.runner.incarnationId,
        capability: this.runner.capability,
      });
      if (command == null) return null;
      const outcome = await this.executeCommand(command);
      return await submit.call(this.transport, {
        command_id: command.command_id,
        agent_incarnation_id: this.runner.incarnationId,
        outcome,
      });
    } finally {
      this.busy = false;
    }
  }

  /** Route by command_kind to the OWNER runner handlers; typed refusals ride the outcome. */
  private async executeCommand(command: BridgedCheckpointCommand): Promise<unknown> {
    try {
      if (command.command_kind === "checkpoint_save_capture") {
        return await this.runner.handleCheckpointSaveCapture(command);
      }
      if (command.command_kind === "prepare") {
        return await this.runner.handleEnvironmentPrepare(command);
      }
      return await this.runner.handleCheckpointRestoreInstall(command);
    } catch (error) {
      // The owner handlers throw typed only for schema-invalid commands or an
      // unregistered handler; both are honest typed refusals — submit them as
      // the outcome so the CP waiter resolves (never hangs).
      const detail = (error instanceof Error ? error.message : String(error)).slice(0, 300);
      this.warn(`checkpoint bridge command ${command.command_id} refused: ${detail}`);
      if (command.command_kind === "checkpoint_save_capture") {
        return { disposition: "IO_FAILURE", path: null, detail };
      }
      if (command.command_kind === "prepare") {
        // R2 (#220): the ENV003 AMBIGUOUS prepare result is the typed refusal
        // shape — the resume prepare leg fail-closes typed on it.
        return environmentPrepareRefusal(command, detail);
      }
      return { status: "RESTORE_INSTALL_REFUSED", reason: detail };
    }
  }
}

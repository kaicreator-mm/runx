/**
 * T08 ExecutionSupervisor — the ONE lifecycle authority for covered execution
 * phases on both lanes (F-D01): prepare → (watchdog health + binding handoff)
 * → launch (monitored) → abort-drain → verified-teardown → collection →
 * terminal reporting.
 *
 * Lane adapters (JobRunner legacy/revision-backed, EnvironmentRunner execute)
 * supply the lane-specific seams; everything lifecycle-shaped — the abort
 * controller, the fail-closed monitor loop (budget/counter/heartbeat via the
 * lane's monitor port + independent-watchdog health), the verified-teardown
 * ladder (terminal attempt + safety net), and the watchdog binding release —
 * happens exactly once, here. There is no second lifecycle copy in a lane.
 *
 * Fail-closed rules (F-D02):
 *  - a gated execution whose watchdog binding cannot be handed off (child
 *    dead/unacked) is refused BEFORE any workload process;
 *  - a monitor port error, a budget TERMINATE or a failed-closed outcome
 *    aborts the in-flight launch and is reported to the terminal hook as a
 *    monitor violation;
 *  - an unverified teardown throws typed (never a completed execution with an
 *    unverified gate) and still runs the idempotent safety-net teardown.
 */
import { EcfError } from "@ecf/contracts";
import type { WatchdogJobRef } from "@ecf/network";
import type { RunResult } from "../runtime.ts";

/** One gated binding handed to the independent watchdog for an execution. */
export interface SupervisedWatchdogBinding extends WatchdogJobRef {
  staleThresholdMs?: number;
}

export type SupervisedMonitorOutcome =
  | { kind: "ok" }
  | { kind: "budget"; action: "deny" | "throttle"; actionId: string; externalBytes?: number }
  | { kind: "terminate"; actionId: string; externalBytes?: number }
  | { kind: "failed-closed"; detail: string };

/** Structural monitor port a lane derives from its admitted gate. */
export interface SupervisedMonitorPort {
  tick(): Promise<SupervisedMonitorOutcome>;
}

/** Structural teardown result: verified + lane-specific human description. */
export interface SupervisedTeardownResult {
  verified: boolean;
  describe(): string;
}

/** Structural subset of GateWatchdogService (test doubles implement this). */
export interface SupervisedWatchdogPort {
  handoff(binding: SupervisedWatchdogBinding): Promise<void>;
  release(jobId: string): Promise<void>;
  checkHealth(): Promise<void>;
}

export interface SupervisedTerminalOutcome {
  /** Non-null when the monitor failed closed / terminated during the launch. */
  monitorViolation: string | null;
  teardownVerified: boolean;
  teardownDescribe: string;
}

export interface SupervisedExecutionPorts<Prepared, Out = void> {
  /** Execution identity used for logs and watchdog binding keys. */
  name: string;
  /** Lane prepare/admission. Throws typed → nothing is torn down (nothing prepared). */
  prepare(): Promise<Prepared>;
  /** Lane monitor port over the admitted gate (null ⇒ unmonitored legacy execution). */
  monitor?(prepared: Prepared): SupervisedMonitorPort | null;
  /** The gated binding for the independent watchdog (null ⇒ no handoff). */
  watchdogBinding?(prepared: Prepared): SupervisedWatchdogBinding | null;
  /** Lane launch. Resolves on completion, timeout AND abort. */
  launch(prepared: Prepared, policy: { signal: AbortSignal }): Promise<RunResult>;
  /**
   * Lane teardown. `phase: "terminal"` runs BEFORE the terminal hook
   * (verified teardown is a terminal precondition); `phase: "safety"` is the
   * idempotent catch-all for abort/error paths. Adapters choose their exact
   * reason strings (contract-preserving).
   */
  teardown(prepared: Prepared, phase: "terminal" | "safety", result: RunResult | null): Promise<SupervisedTeardownResult>;
  /** Lane collection (artifacts/logs/final reports) after verified teardown. */
  collect?(prepared: Prepared, result: RunResult): Promise<void>;
  /** Lane terminal reporting. Its return value becomes run()'s result. */
  terminal(prepared: Prepared, result: RunResult, outcome: SupervisedTerminalOutcome): Promise<Out>;
}

/** Typed failure with the supervised teardown evidence attached. */
export class SupervisedExecutionFailure extends EcfError {
  readonly phase: "watchdog" | "launch" | "teardown" | "collect" | "terminal";
  teardownResult: SupervisedTeardownResult | null;
  readonly monitorViolation: string | null;

  constructor(
    phase: SupervisedExecutionFailure["phase"],
    kind: ConstructorParameters<typeof EcfError>[0],
    message: string,
    teardownResult: SupervisedTeardownResult | null,
    monitorViolation: string | null,
  ) {
    super(kind, message);
    this.name = "SupervisedExecutionFailure";
    this.phase = phase;
    this.teardownResult = teardownResult;
    this.monitorViolation = monitorViolation;
  }
}

export interface ExecutionSupervisorOptions {
  warn?: (message: string) => void;
  /** The independent watchdog service (composition; null ⇒ no handoff). */
  watchdog?: SupervisedWatchdogPort | null;
  /** Monitor cadence for gated executions. Default 2000ms (the Job cadence). */
  monitorIntervalMs?: number;
}

export interface SupervisedRunIo {
  /** Lane receives the supervisor's abort controller (fence semantics stay lane-owned). */
  onAbortController?(controller: AbortController): void;
  /** Always called when the execution settles (launch resolved/rejected + teardown ladder done). */
  onSettled?(): void;
}

export class ExecutionSupervisor {
  private readonly warn: (message: string) => void;
  private readonly watchdog: SupervisedWatchdogPort | null;
  private readonly monitorIntervalMs: number;

  constructor(options: ExecutionSupervisorOptions = {}) {
    this.warn = options.warn ?? (() => {});
    this.watchdog = options.watchdog ?? null;
    this.monitorIntervalMs = options.monitorIntervalMs ?? 2_000;
  }

  get watchdogPort(): SupervisedWatchdogPort | null {
    return this.watchdog;
  }

  async run<Prepared, Out = void>(
    ports: SupervisedExecutionPorts<Prepared, Out>,
    io: SupervisedRunIo = {},
  ): Promise<Out> {
    // ---------------- prepare (lane admission) ----------------
    let prepared: Prepared;
    try {
      prepared = await ports.prepare();
    } catch (err) {
      // Nothing was prepared: no teardown, no watchdog involvement.
      throw err instanceof EcfError ? err : new EcfError("internal", describeErr(err));
    }

    const monitorPort = ports.monitor?.(prepared) ?? null;
    // The watchdog binding is only derived when a watchdog is composed —
    // without the independent watchdog there is nothing to hand off to (the
    // legacy ungated/dev composition; production main() always composes one).
    const binding = this.watchdog !== null ? ports.watchdogBinding?.(prepared) ?? null : null;
    // M1: watchdog health is polled ONLY for executions that actually carry a
    // binding or a monitor port — ungated work neither polls the watchdog nor
    // aborts when it dies.
    const superviseWatchdog = binding !== null || monitorPort !== null;

    // ---------------- watchdog ownership: health + handoff ----------------
    if (binding !== null && this.watchdog !== null) {
      try {
        await this.watchdog.checkHealth();
      } catch (err) {
        throw new SupervisedExecutionFailure(
          "watchdog",
          "internal",
          `REFUSED_EXECUTION_WATCHDOG_UNHEALTHY: ${describeErr(err)}`,
          null,
          null,
        );
      }
      try {
        await this.watchdog.handoff(binding);
      } catch (err) {
        // No silent untracked bindings: an unacked handoff refuses the launch.
        throw new SupervisedExecutionFailure(
          "watchdog",
          "internal",
          `REFUSED_EXECUTION_WATCHDOG_HANDOFF: ${describeErr(err)}`,
          null,
          null,
        );
      }
    }

    // ---------------- launch under the shared monitor ----------------
    const controller = new AbortController();
    io.onAbortController?.(controller);
    const monitorState: { monitorViolation: string | null } = { monitorViolation: null };
    const monitor = this.startMonitor(monitorPort, controller, binding?.jobId ?? ports.name, monitorState, superviseWatchdog);

    let terminalTeardown: SupervisedTeardownResult | null = null;
    try {
      let result: RunResult;
      try {
        result = await ports.launch(prepared, { signal: controller.signal });
      } catch (err) {
        throw new SupervisedExecutionFailure("launch", err instanceof EcfError ? err.code : "internal", describeErr(err), null, monitorState.monitorViolation);
      }

      // ---------------- verified teardown BEFORE terminal ----------------
      let td: SupervisedTeardownResult;
      try {
        td = await ports.teardown(prepared, "terminal", result);
      } catch (err) {
        throw new SupervisedExecutionFailure("teardown", err instanceof EcfError ? err.code : "internal", describeErr(err), null, monitorState.monitorViolation);
      }
      terminalTeardown = td;
      if (!td.verified) {
        throw new SupervisedExecutionFailure("teardown", "internal", `gate teardown not verified (${td.describe()})`, td, monitorState.monitorViolation);
      }

      // ---------------- collection + terminal ----------------
      if (ports.collect != null) {
        try {
          await ports.collect(prepared, result);
        } catch (err) {
          throw new SupervisedExecutionFailure("collect", err instanceof EcfError ? err.code : "internal", describeErr(err), td, monitorState.monitorViolation);
        }
      }
      try {
        return await ports.terminal(prepared, result, {
          monitorViolation: monitorState.monitorViolation,
          teardownVerified: true,
          teardownDescribe: td.describe(),
        });
      } catch (err) {
        throw new SupervisedExecutionFailure("terminal", err instanceof EcfError ? err.code : "internal", describeErr(err), td, monitorState.monitorViolation);
      }
    } catch (err) {
      const failure =
        err instanceof SupervisedExecutionFailure
          ? err
          : new SupervisedExecutionFailure(
              "terminal",
              err instanceof EcfError ? err.code : "internal",
              describeErr(err),
              terminalTeardown,
              monitorState.monitorViolation,
            );
      // ---------------- safety-net teardown (idempotent) ----------------
      try {
        const safety = await ports.teardown(prepared, "safety", null);
        if (!safety.verified) {
          this.warn(`${ports.name}: safety-net teardown NOT verified (${safety.describe()}) — heartbeat withdrawn for watchdog`);
          if (failure.teardownResult === null || failure.teardownResult.verified) failure.teardownResult = safety;
        }
      } catch (safetyErr) {
        this.warn(`${ports.name}: safety-net teardown failed: ${describeErr(safetyErr)}`);
        if (failure.teardownResult === null) {
          failure.teardownResult = { verified: false, describe: () => describeErr(safetyErr) };
        }
      }
      throw failure;
    } finally {
      monitor.stop();
      io.onSettled?.();
      if (binding !== null && this.watchdog !== null) {
        try {
          await this.watchdog.release(binding.jobId);
        } catch (err) {
          // Post-teardown release is dark-safe: a watchdog that never learns
          // of the release errs on the side of cutting later. Never hide it.
          this.warn(`${ports.name}: watchdog binding release unacked: ${describeErr(err)}`);
        }
      }
    }
  }

  /**
   * The shared fail-closed monitor loop: every tick runs the lane monitor
   * port and — when the watchdog is composed — the watchdog health check. A
   * TERMINATE budget action, a failed-closed outcome, a tick error or a dead
   * watchdog aborts the execution (fail-closed; the packet side has already
   * gone verified-dark via the gate's own cut).
   */
  private startMonitor(
    port: SupervisedMonitorPort | null,
    controller: AbortController,
    name: string,
    state: { monitorViolation: string | null },
    superviseWatchdog: boolean,
  ): { stop(): void } {
    // Ungated executions (no monitor port, no binding) run NO interval at all.
    if (port === null && !(superviseWatchdog && this.watchdog !== null)) return { stop(): void {} };
    const pollWatchdog = superviseWatchdog && this.watchdog !== null;
    const tick = async (): Promise<void> => {
      if (controller.signal.aborted) return;
      try {
        if (pollWatchdog) await this.watchdog.checkHealth();
      } catch (err) {
        const violation = `gate watchdog unhealthy: ${describeErr(err)}`;
        this.warn(`${name}: ${violation} — aborting fail-closed`);
        if (state.monitorViolation === null) state.monitorViolation = violation;
        controller.abort(new Error(violation));
        return;
      }
      if (port === null) return;
      try {
        const outcome = await port.tick();
        if (outcome.kind === "terminate") {
          const violation = `network budget terminate (${outcome.actionId}${outcome.externalBytes !== undefined ? `, ${outcome.externalBytes}B` : ""})`;
          this.warn(`${name}: ${violation} — aborting; gate verified-dark`);
          if (state.monitorViolation === null) state.monitorViolation = violation;
          controller.abort(new Error(violation));
        } else if (outcome.kind === "failed-closed") {
          const violation = `network gate failed closed: ${outcome.detail}`;
          this.warn(`${name}: ${violation} — aborting`);
          if (state.monitorViolation === null) state.monitorViolation = violation;
          controller.abort(new Error(violation));
        }
      } catch (err) {
        // A broken monitor must never leave the execution running ungated.
        const violation = `network gate monitor error: ${describeErr(err)}`;
        this.warn(`${name}: ${violation} — aborting fail-closed`);
        if (state.monitorViolation === null) state.monitorViolation = violation;
        controller.abort(new Error(violation));
      }
    };
    const timer = setInterval(() => void tick(), this.monitorIntervalMs);
    // First tick immediately so a violation surfaces before a long launch.
    void tick();
    return {
      stop(): void {
        clearInterval(timer);
      },
    };
  }
}

function describeErr(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

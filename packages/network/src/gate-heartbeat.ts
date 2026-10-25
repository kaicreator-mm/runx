/**
 * T11 (#614) — GateRuntime internal HEARTBEAT ownership (bounded extraction)
 * + the T08 (#611) follow-up atomic publish.
 *
 * Owns the enforcer heartbeat lifecycle of one gate: the last observed uptime
 * sample, the withdrawn flag, the cross-process freshness publication and the
 * monotonic-clock age calculation. Extracted from GateRuntime
 * (gate-runtime.ts) — the readiness/admission algorithms stay there; this
 * module only owns the heartbeat state transitions, unchanged (F0).
 *
 * Heartbeat clock: the node's monotonic /proc/uptime clock — the SAME clock
 * the independent watchdog (gate-watchdog.ts) reads, mirroring F3 P1-3 (no
 * wall-clock jumps, no cross-clock skew). On a host without /proc/uptime the
 * heartbeat is STALE and every boundary fails closed.
 *
 * ATOMIC PUBLISH (T08 follow-up, #611): the cross-process heartbeat file is
 * published by writing the uptime seconds to a SAME-DIRECTORY UNIQUE temp
 * file and atomically renaming it over the heartbeat path. The previous
 * truncate-in-place shape (`printf > path`) could expose a partially written
 * file to the independent watchdog mid-refresh; a single FIXED shared temp
 * name could interleave concurrent refreshes (one refresh renaming another's
 * in-flight temp → manufactured ENOENT/mv failures and false-stale cuts). The
 * temp name is unique per refresh attempt, the path and value travel as
 * positional argv parameters (`sh -c '...' name tmp dst seconds` → $1/$2/$3)
 * — never interpolated into the shell text, so no path/value shell injection
 * is possible. A failed write OR rename invalidates freshness and returns
 * false (the orphaned unique temp is removed best-effort); the heartbeat is
 * never claimed fresh unless the rename succeeded. Withdraw stays fail-closed.
 */
import type { GateExecOptions, GateExecutor } from "./gate-runtime.ts";

/** Process-unique temp sequence shared by all gate heartbeats in-process. */
let heartbeatTempSeq = 0;

export interface GateHeartbeatDeps {
  executor: GateExecutor;
  /**
   * When set, every successful refresh publishes the uptime seconds to this
   * path (the F3 /run/ecf/heartbeat seam) so the INDEPENDENT watchdog process
   * can fail jobs closed without the agent. File writes go through the
   * executor, atomically (unique temp + rename).
   */
  heartbeatPath?: string | null;
  readUptimeMs: () => Promise<number | "STALE">;
  execTimeoutMs: number;
  warn?: (message: string) => void;
}

export class GateHeartbeat {
  private readonly executor: GateExecutor;
  private readonly heartbeatPath: string | null;
  private readonly readUptime: () => Promise<number | "STALE">;
  private readonly execTimeoutMs: number;
  private readonly warn: (message: string) => void;
  private lastHeartbeatUptimeMs: number | null = null;
  private heartbeatWithdrawn = false;

  constructor(deps: GateHeartbeatDeps) {
    this.executor = deps.executor;
    this.heartbeatPath = deps.heartbeatPath ?? null;
    this.readUptime = deps.readUptimeMs;
    this.execTimeoutMs = deps.execTimeoutMs;
    this.warn = deps.warn ?? (() => {});
  }

  /** Whether the cross-process heartbeat file publication is configured. */
  get pathConfigured(): boolean {
    return this.heartbeatPath !== null;
  }

  /** Current heartbeat age in ms on the node monotonic clock, or "STALE". */
  async ageMs(): Promise<number | "STALE"> {
    if (this.lastHeartbeatUptimeMs === null || this.heartbeatWithdrawn) return "STALE";
    const nowMs = await this.readUptime();
    if (nowMs === "STALE") return "STALE";
    return Math.max(0, nowMs - this.lastHeartbeatUptimeMs);
  }

  /**
   * Refresh the enforcement heartbeat: the monitor calls this every cycle and
   * the readiness gate demands a fresh one. When heartbeatPath is configured
   * the uptime seconds are also persisted for the INDEPENDENT watchdog —
   * atomically (unique same-directory temp + rename; argv positional
   * parameters only). A failed write or rename invalidates any previous age
   * and returns false; the heartbeat is never claimed fresh on a failed
   * publish.
   */
  async refresh(): Promise<boolean> {
    const up = await this.readUptime();
    if (up === "STALE") {
      this.lastHeartbeatUptimeMs = null;
      return false;
    }
    // The in-memory heartbeat is NOT proof of watchdog liveness. When the
    // external heartbeat file is configured, publish freshness only after
    // the atomic rename succeeds; a failed refresh invalidates any previous
    // age.
    if (this.heartbeatPath !== null) {
      const seconds = (up / 1000).toFixed(2);
      // UNIQUE temp per refresh (never one fixed shared name): concurrent
      // refreshes cannot rename each other's in-flight temp file.
      const tmp = `${this.heartbeatPath}.tmp-${process.pid}-${heartbeatTempSeq++}`;
      const w = await this.executor.exec(
        // Positional parameters: $1=tmp $2=dst $3=seconds. No path or value
        // is interpolated into the shell text (no injection surface).
        ["sh", "-c", 'printf %s "$3" > "$1" && mv -f -- "$1" "$2"', "ecf-heartbeat", tmp, this.heartbeatPath, seconds],
        { timeoutMs: this.execTimeoutMs },
      );
      if (w.code !== 0) {
        this.lastHeartbeatUptimeMs = null;
        // Best-effort cleanup of the orphaned UNIQUE temp (never the
        // destination); the failed publish still invalidates freshness.
        await this.executor.exec(
          ["sh", "-c", 'rm -f -- "$1"', "ecf-heartbeat", tmp],
          { timeoutMs: this.execTimeoutMs },
        );
        this.warn(`heartbeat write failed: ${w.stderr.trim()}`);
        return false;
      }
    }
    this.lastHeartbeatUptimeMs = up;
    return true;
  }

  /** Last-resort: withdraw the heartbeat so the independent watchdog cuts EVERYTHING. */
  async withdraw(): Promise<void> {
    this.heartbeatWithdrawn = true;
    if (this.heartbeatPath !== null) {
      await this.executor.exec(
        ["sh", "-c", 'rm -f -- "$1"', "ecf-heartbeat", this.heartbeatPath],
        { timeoutMs: this.execTimeoutMs },
      );
    }
  }
}

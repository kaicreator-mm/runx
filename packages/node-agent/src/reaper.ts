/**
 * Local reaper (§17.4 pool deadman) + epoch fencing (§17.3).
 *
 * Elastic workers are killed by the provider TTL when the control plane dies.
 * Pool workers have no provider TTL, so the agent runs a LOCAL reaper:
 *   (a) heartbeat response with epoch_ok === false → the agent is fenced:
 *       kill the running job, clean up, exit code 3 (§17.3 — a stale agent
 *       must stop acting immediately);
 *   (b) missed heartbeats > limit AND (no known lease expiry OR now past
 *       expiry + grace) → the control plane is gone: kill, clean up, exit 4.
 * Missed-but-before-expiry does NOT trip: the lease is still valid and the
 * provider/control plane may recover.
 *
 * `onTrip` + injectable `exitFn`/`clock` let tests assert without a real
 * process exit.
 */
import type { TimerHandle } from "./logs.ts";

export interface ReaperClock {
  /** Epoch milliseconds. */
  now(): number;
}

export type ExitFn = (code: number) => void;

export type ReaperTripReason = "stale_epoch" | "deadman";

export interface ReaperTrip {
  reason: ReaperTripReason;
  exitCode: number;
  missedHeartbeats: number;
  at: number;
}

/** Heartbeat-response fields the reaper watches. */
export interface HeartbeatFenceInfo {
  epoch_ok?: boolean | null;
  lease_expires_at?: string | null;
}

export interface LocalReaperOptions {
  missedHeartbeatLimit: number;
  /** Extra time past lease expiry before the deadman fires. Default 120s. */
  graceSeconds?: number;
  clock?: ReaperClock;
  exitFn?: ExitFn;
  onTrip?: (trip: ReaperTrip) => void;
  /** Abort the running job (JobRunner.abortCurrent → runtime kill). */
  killJob?: (reason: ReaperTripReason) => void;
  /** Scratch/runtime cleanup before exit (§11 scratch cleanup). */
  cleanup?: () => void | Promise<void>;
  /** Periodic re-evaluation interval (expiry can pass without new failures). */
  checkIntervalMs?: number;
  setIntervalFn?: (cb: () => void, ms: number) => TimerHandle;
  clearIntervalFn?: (h: TimerHandle) => void;
  warn?: (msg: string) => void;
}

export class LocalReaper {
  private readonly limit: number;
  private readonly graceMs: number;
  private readonly clock: ReaperClock;
  private readonly exitFn: ExitFn;
  private readonly onTrip: ((trip: ReaperTrip) => void) | undefined;
  private readonly killJob: ((reason: ReaperTripReason) => void) | undefined;
  private readonly cleanupFn: (() => void | Promise<void>) | undefined;
  private readonly checkIntervalMs: number;
  private readonly setIntervalFn: (cb: () => void, ms: number) => TimerHandle;
  private readonly clearIntervalFn: (h: TimerHandle) => void;
  private readonly warn: (msg: string) => void;

  private missed = 0;
  private leaseExpiresAt: number | null = null;
  private trippedFlag = false;
  private timer: TimerHandle | null = null;

  constructor(opts: LocalReaperOptions) {
    this.limit = opts.missedHeartbeatLimit;
    this.graceMs = (opts.graceSeconds ?? 120) * 1000;
    this.clock = opts.clock ?? { now: () => Date.now() };
    this.exitFn = opts.exitFn ?? ((code) => process.exit(code));
    this.onTrip = opts.onTrip;
    this.killJob = opts.killJob;
    this.cleanupFn = opts.cleanup;
    this.checkIntervalMs = opts.checkIntervalMs ?? 5000;
    this.setIntervalFn = opts.setIntervalFn ?? ((cb, ms) => setInterval(cb, ms));
    this.clearIntervalFn = opts.clearIntervalFn ?? ((h) => clearInterval(h));
    this.warn = opts.warn ?? ((msg) => console.warn(`[ecf-agent] ${msg}`));
  }

  get isTripped(): boolean {
    return this.trippedFlag;
  }

  get missedHeartbeats(): number {
    return this.missed;
  }

  get knownLeaseExpiresAt(): number | null {
    return this.leaseExpiresAt;
  }

  /** Feed a heartbeat response (fencing + lease-expiry tracking). */
  recordHeartbeatResponse(res: HeartbeatFenceInfo): void {
    if (res.epoch_ok === false) {
      // §17.3: fenced — a newer epoch owns this node. Stop immediately.
      this.trip("stale_epoch", 3);
      return;
    }
    this.missed = 0;
    if (res.lease_expires_at) {
      const t = Date.parse(res.lease_expires_at);
      if (!Number.isNaN(t)) this.leaseExpiresAt = t;
    }
  }

  /** Feed a heartbeat failure (transport error after client-level retries). */
  recordHeartbeatFailure(): void {
    this.missed++;
    this.evaluate();
  }

  /** Start periodic deadman re-evaluation (safe to skip in tests). */
  start(intervalMs: number = this.checkIntervalMs): void {
    this.stop();
    this.timer = this.setIntervalFn(() => this.evaluate(), intervalMs);
  }

  stop(): void {
    if (this.timer !== null) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
  }

  private evaluate(): void {
    if (this.trippedFlag) return;
    if (this.missed <= this.limit) return;
    const now = this.clock.now();
    const pastExpiry = this.leaseExpiresAt === null || now > this.leaseExpiresAt + this.graceMs;
    if (pastExpiry) this.trip("deadman", 4); // §17.4 pool deadman
  }

  private trip(reason: ReaperTripReason, exitCode: number): void {
    if (this.trippedFlag) return;
    this.trippedFlag = true;
    this.stop();
    this.warn(`local reaper tripped: ${reason} (exit ${exitCode}, missed=${this.missed})`);
    try {
      this.killJob?.(reason);
    } catch (err) {
      this.warn(`reaper killJob failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const trip: ReaperTrip = { reason, exitCode, missedHeartbeats: this.missed, at: this.clock.now() };
    try {
      this.onTrip?.(trip);
    } catch {
      /* observer must not block the deadman */
    }
    const finish = (): void => {
      try {
        this.exitFn(exitCode);
      } catch (err) {
        this.warn(`exitFn failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    if (!this.cleanupFn) {
      finish();
      return;
    }
    void Promise.resolve()
      .then(() => this.cleanupFn?.())
      .then(
        finish,
        (err: unknown) => {
          // Never report a successfully fenced/clean exit if the active
          // NET001 holder+workload teardown failed. The trip stops future
          // heartbeats, allowing the independent network watchdog to cut
          // egress. Do not conceal the unverified leftover behind exit 3/4.
          this.warn(`reaper cleanup unverified; refusing exit: ${err instanceof Error ? err.message : String(err)}`);
        },
      );
  }
}

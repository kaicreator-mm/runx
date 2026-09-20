/**
 * runAutoScaler — the scaler loop (§14). setInterval-style with an injectable
 * timer: awaits tick(), catches errors per tick (records them in the audit
 * trail and continues — the autoscaler must never crash its host), and stops
 * cleanly via stop() or an AbortSignal.
 */

/** Structural view of the scaler the loop drives (AutoScaler satisfies it). */
export interface AutoScalerLike {
  tick(): Promise<unknown>;
  /** Records a failed tick in the audit trail; called by the loop on error. */
  auditError?(error: unknown): void;
  /** Default tick interval when opts.intervalMs is absent. */
  intervalMs?: number;
}

export type TimerCancel = () => void;
export type SetTimerFn = (fn: () => void, ms: number) => TimerCancel;

export interface RunAutoScalerOptions {
  stopSignal?: AbortSignal;
  onError?: (error: unknown) => void;
  /** Tick interval; defaults to scaler.intervalMs, else 15_000. */
  intervalMs?: number;
  /** Injectable timer (default setTimeout/clearTimeout; tests use fake timers). */
  setTimer?: SetTimerFn;
}

export interface AutoScalerHandle {
  /** Stop the loop; a tick already in flight is allowed to finish. */
  stop(): void;
  /** Resolves once the loop has exited. */
  done: Promise<void>;
}

const defaultSetTimer: SetTimerFn = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

export function runAutoScaler(scaler: AutoScalerLike, opts: RunAutoScalerOptions = {}): AutoScalerHandle {
  const intervalMs = opts.intervalMs ?? scaler.intervalMs ?? 15_000;
  const setTimer = opts.setTimer ?? defaultSetTimer;
  const signal = opts.stopSignal;

  let stopped = signal?.aborted ?? false;
  let cancelTimer: TimerCancel | undefined;
  let pendingWake: (() => void) | undefined;

  const sleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      if (stopped) {
        resolve();
        return;
      }
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        pendingWake = undefined;
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      pendingWake = finish;
      signal?.addEventListener("abort", finish, { once: true });
      cancelTimer = setTimer(finish, ms);
    });

  const done = (async () => {
    while (!stopped && !(signal?.aborted ?? false)) {
      try {
        await scaler.tick();
      } catch (err) {
        // Per-tick error handling: audit + continue, never crash (§14 loop).
        try {
          scaler.auditError?.(err);
        } catch {
          // an audit failure must not kill the loop either
        }
        try {
          opts.onError?.(err);
        } catch {
          // ignore misbehaving error handlers
        }
      }
      await sleep(intervalMs);
    }
  })();

  return {
    stop(): void {
      stopped = true;
      cancelTimer?.();
      pendingWake?.();
    },
    done,
  };
}

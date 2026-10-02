/**
 * N002 F1 independent watchdog: when the enforcement heartbeat (node
 * monotonic /proc/uptime clock, shared with GateRuntime) goes stale beyond
 * the trigger threshold, EVERY active job goes DARK, VERIFIED (P1-R2-4):
 *
 *   - a veth delete is only trusted once the interface is VERIFIED ABSENT
 *     (retried while the stale episode persists); a marker alone is never
 *     accepted as packet darkness;
 *   - when deletion keeps failing, a head-of-chain kill-switch drop rule pair
 *     is installed in BOTH chains of the job namespace and VERIFIED live —
 *     recorded as method="blocked" (darkness by policy);
 *   - a cut that is NEITHER verified-absent NOR verified-blocked is reported
 *     as method="failed" and stays listed so the next sweep retries it — a
 *     stale result must never masquerade as darkness.
 *
 * The watchdog is INDEPENDENT of the agent/monitor process: it reads the
 * heartbeat the GateRuntime persists (heartbeatPath seam) and runs on the
 * executor seam, so the agent's death cannot disable it. Process
 * supervision/daemonization (OpenRC units on the I001 Alpine image seam) is
 * consumed downstream — this module is the supervised logic plus its tests.
 */
import {
  NFT_COMMENT,
  type NetworkEnforcementBinding,
} from "./job-gate.ts";
import { killSwitchVerified, type GateExecutor, type GateExecOptions } from "./gate-runtime.ts";
import { targetEnterArgv, type NetworkNamespaceTarget } from "./namespace-target.ts";

export interface WatchdogJobRef {
  jobId: string;
  netnsName: string;
  vethHost: string;
  /**
   * NET001: when set, the job's namespace is entered BY PID
   * (`nsenter -t <pid> -n`) instead of by name — the holder-target gate shape,
   * where the namespace is a trusted holder container's and has no netns name.
   * The watchdog stays fail-closed by design: on a stale heartbeat it cuts via
   * the recorded pid without re-validating holder identity (a cut into a
   * reused-pid namespace errs dark, never open).
   */
  netnsPid?: number;
}

export interface WatchdogCut {
  jobId: string;
  method: "deleted" | "blocked" | "failed";
  attempts: number;
  /** Duration of THIS cut attempt (decision → last verified state). */
  durationMs: number;
  at: string;
}

export interface WatchdogSweep {
  triggered: boolean;
  reason: string | null;
  /** Jobs that remain unverified after this sweep (retried next sweep). */
  unverified: string[];
  cuts: WatchdogCut[];
}

export interface WatchdogDeps {
  executor: GateExecutor;
  /** Fresh heartbeat age in ms, or "STALE" (missing/garbage). */
  heartbeatAgeMs(): Promise<number | "STALE">;
  /** Trigger threshold (<= the binding's declared heartbeatTimeoutMs). */
  staleThresholdMs: number;
  /** Wall-clock timestamp source for the ledger (event records only). */
  nowIso: () => string;
  /** Monotonic milliseconds for cut durations. */
  nowMs: () => number;
  /** Jobs currently expected to be gated (the live binding set). */
  jobs: readonly WatchdogJobRef[];
  deleteAttempts?: number;
  execTimeoutMs?: number;
}

const KILL_SWITCH_OUTPUT = `insert rule inet ecf_job output counter drop comment "${NFT_COMMENT.killSwitch}"`;
const KILL_SWITCH_INPUT = `insert rule inet ecf_job input counter drop comment "${NFT_COMMENT.killSwitch}"`;

/** Namespace-entry argv for a job ref: by pid when netnsPid is set (NET001), else by name (byte-identical legacy). */
function nsArgv(job: WatchdogJobRef, ...cmd: string[]): string[] {
  if (job.netnsPid !== undefined) return targetEnterArgv({ namespacePid: job.netnsPid }, ...cmd);
  return ["ip", "netns", "exec", job.netnsName, ...cmd];
}

/** Cut ONE job dark, VERIFIED. Mirrors the F3 watchdog __cut_job semantics. */
export async function watchdogCutJob(
  deps: Pick<WatchdogDeps, "executor" | "deleteAttempts" | "execTimeoutMs" | "nowMs">,
  job: WatchdogJobRef,
  startedAtMs: number,
  nowIso: () => string,
): Promise<WatchdogCut> {
  const execOpts: GateExecOptions = { timeoutMs: deps.execTimeoutMs ?? 10_000 };
  const attemptsMax = deps.deleteAttempts ?? 3;
  let attempts = 0;
  let method: WatchdogCut["method"] = "failed";
  for (let i = 1; i <= attemptsMax; i++) {
    attempts = i;
    await deps.executor.exec(["ip", "link", "del", job.vethHost], execOpts);
    const check = await deps.executor.exec(["ip", "link", "show", job.vethHost], execOpts);
    if (check.code !== 0) {
      method = "deleted";
      break;
    }
  }
  if (method === "failed") {
    await deps.executor.exec(nsArgv(job, "nft", ...KILL_SWITCH_OUTPUT.split(/\s+/)), execOpts);
    await deps.executor.exec(nsArgv(job, "nft", ...KILL_SWITCH_INPUT.split(/\s+/)), execOpts);
    const r = await deps.executor.exec(nsArgv(job, "nft", "-j", "list", "ruleset"), execOpts);
    if (r.code === 0) {
      try {
        if (killSwitchVerified(JSON.parse(r.stdout) as unknown)) method = "blocked";
      } catch {
        /* unreadable ruleset stays "failed" — retried next sweep */
      }
    }
  }
  return {
    jobId: job.jobId,
    method,
    attempts,
    durationMs: Math.max(0, deps.nowMs() - startedAtMs),
    at: nowIso(),
  };
}

/** One watchdog sweep: trigger on stale/missing heartbeat, cut everything dark. */
export async function watchdogSweep(deps: WatchdogDeps): Promise<WatchdogSweep> {
  const age = await deps.heartbeatAgeMs();
  const triggered = age === "STALE" || age > deps.staleThresholdMs;
  if (!triggered) {
    return { triggered: false, reason: null, unverified: [], cuts: [] };
  }
  const reason = age === "STALE" ? "enforcement heartbeat stale or missing" : `heartbeat age ${age}ms > ${deps.staleThresholdMs}ms`;
  const cuts: WatchdogCut[] = [];
  const unverified: string[] = [];
  for (const job of deps.jobs) {
    const cut = await watchdogCutJob(deps, job, deps.nowMs(), deps.nowIso);
    cuts.push(cut);
    if (cut.method === "failed") unverified.push(job.jobId);
  }
  return { triggered: true, reason, unverified, cuts };
}

/**
 * Polling watchdog loop (default 50ms — the F3 poll cadence). Returns a stop
 * function; sweeps are serialized (a slow cut never overlaps the next poll).
 * The caller owns process supervision; every sweep result is delivered to
 * `onSweep` so a supervisor can log/persist it.
 */
export function startWatchdogLoop(
  deps: WatchdogDeps,
  opts: { pollMs?: number; onSweep?: (sweep: WatchdogSweep) => void } = {},
): { stop(): void } {
  const pollMs = opts.pollMs ?? 50;
  let stopped = false;
  let sweeping = false;
  const tick = async (): Promise<void> => {
    if (stopped || sweeping) return;
    sweeping = true;
    try {
      const sweep = await watchdogSweep(deps);
      if (sweep.triggered || sweep.cuts.length > 0) opts.onSweep?.(sweep);
    } catch {
      /* a sweep error must never kill the loop — the next poll retries */
    } finally {
      sweeping = false;
    }
  };
  const timer = setInterval(() => void tick(), pollMs);
  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** Build watchdog job refs from the live (non-terminal) binding set. */
export function watchdogJobsFromBindings(bindings: ReadonlyArray<NetworkEnforcementBinding>): WatchdogJobRef[] {
  return bindings
    .filter((b) => b.status === "ready" || b.status === "installing")
    .map((b) => ({ jobId: b.jobId, netnsName: b.netnsName, vethHost: b.vethHost }));
}

/**
 * NET001: build the watchdog ref for a holder-target gate — the binding's
 * compiled identity (jobId/netnsName/vethHost for ledger continuity with the
 * legacy shape) plus the recorded holder namespace pid for nsenter cuts.
 */
export function watchdogJobRefForTarget(
  binding: NetworkEnforcementBinding,
  target: NetworkNamespaceTarget,
): WatchdogJobRef {
  return {
    jobId: binding.jobId,
    netnsName: binding.netnsName,
    vethHost: binding.vethHost,
    netnsPid: target.namespacePid,
  };
}

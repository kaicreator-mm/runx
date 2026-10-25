/**
 * SSH S3 — parent-side supervisor of the independent OS watchdog child (T07).
 *
 * The supervisor owns the child lifecycle: it forks the detached child,
 * writes the validated options file, requires an acknowledged `ready`
 * handshake, health-checks the channel with pings, and routes CP authority
 * reads (`readGrant` / `admitGatewayKey`) and binding/fencing round-trips.
 * Every binding and fence is acknowledged; an unacknowledged or timed-out
 * operation is a fail-closed outcome for the caller (no keyline, UNKNOWN
 * fence verdict) — never silently assumed success.
 */
import { execFile, fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  V06_SSH_WATCHDOG_ARG, V06_SSH_WATCHDOG_CHILD_FILE,
  V06_SSH_WATCHDOG_LOCK_FILE, V06_SSH_WATCHDOG_OPTIONS_FILE,
  v06PidAlive, validateV06SshWatchdogFileOptions,
} from "./v06-ssh-watchdog-child-protocol.ts";
import type {
  V06SshSessionFencingOutcome, V06SshSystemdSession,
} from "./v06-ssh-session-fencing.ts";

const clamp = (v: number, min: number, max: number) =>
  Math.floor(Math.min(Math.max(v, min), max));
const HEARTBEAT_MIN = 250, HEARTBEAT_MAX = 60_000, HEARTBEAT_DEFAULT = 1_500;
const TIMEOUT_MIN = 250, TIMEOUT_MAX = 30_000, TIMEOUT_DEFAULT = 8_000;

/**
 * Which child exits count as EXPECTED. A child-reported exit reason is
 * evidence, not proof of an operator-requested stop: a heartbeat-timeout,
 * a parent-lost cleanup, or even a controlled-stop performed by ANOTHER
 * supervisor's restart are all guardian deaths this supervisor did not
 * request — the composition must fail closed on them (close the intake,
 * fence tracked sessions). Expected is limited to THIS supervisor's own
 * stop() and the startup already-running refusal (exit 3, no guardian was
 * started).
 */
export function classifyV06WatchdogChildExit(input: {
  stopRequested: boolean;
  exitCode: number | null;
  reportedReason: string | null;
}): { expected: boolean; reason: string | null } {
  return {
    expected: input.stopRequested || input.exitCode === 3,
    reason: input.reportedReason ??
      (input.exitCode === 3 ? "already-running" : null),
  };
}

export interface V06SshWatchdogSupervisorOptions {
  run_id: string;
  run_dir: string;
  heartbeat_ms?: number;
  request_timeout_ms?: number;
  sweep_interval_ms?: number;
  sweep_batch_limit?: number;
  /** Resolved absolute driver module path (production: the Linux systemd driver). */
  driver_module_path: string;
}

export interface V06SshWatchdogAuthority {
  /** Authoritative by-id grant read; grant row or null. */
  readGrant(grantId: string): unknown;
  /** Full owner/Lease/principal/key admission currentness. */
  admitGatewayKey(clientGatewayKeyFingerprint: string): Promise<boolean>;
}

export type V06SshWatchdogSupervisorEvent =
  | { t: "ready"; pid: number }
  | { t: "child-exit"; exit_code: number | null; expected: boolean; reason: string | null };

export type V06SshWatchdogStartResult =
  | { state: "READY"; pid: number }
  | { state: "BLOCKED"; reason: string };

type BoundReply =
  | { state: "BOUND"; unit: string; grant_id: string }
  | { state: "DENIED" | "UNAVAILABLE"; reason: string };

export interface V06SshWatchdogSupervisor {
  start(): Promise<V06SshWatchdogStartResult>;
  stop(): Promise<void>;
  /** Child process alive, handshaken and heartbeat-fresh. */
  running(): boolean;
  ticks(): number;
  bindSession(grant: unknown, session: V06SshSystemdSession): Promise<BoundReply>;
  fenceGrant(grantId: string): Promise<V06SshSessionFencingOutcome[] | null>;
  knownUnitCount(): number;
  pid(): number | null;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Controlled-restart identity proof: the holder pid is only ever stopped
 * when the OS command line of THAT EXACT process references this run dir's
 * options file — proving it is the previous run dir's watchdog child and
 * not an unrelated process that reused the pid. POSIX reads /proc; Windows
 * queries the process command line via CIM. Unverifiable platforms (and
 * any mismatch) refuse the restart instead of killing an unproven pid.
 */
async function holderCommandLine(pid: number, timeoutMs: number): Promise<string | null> {
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch { return null; }
  }
  if (process.platform === "win32") {
    const script = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`;
    return new Promise((resolve) => {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
        { timeout: timeoutMs, encoding: "utf8", windowsHide: true },
        (error, stdout) => {
          if (error != null && stdout === "") { resolve(null); return; }
          resolve(String(stdout).trim());
        });
    });
  }
  return null;
}

function samePath(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/\//g, "\\").toLowerCase();
  return process.platform === "win32" ? norm(a) === norm(b) : a === b;
}

export function createV06SshWatchdogSupervisor(
  options: V06SshWatchdogSupervisorOptions,
  authority: V06SshWatchdogAuthority,
  onEvent: (event: V06SshWatchdogSupervisorEvent) => void = () => undefined,
): V06SshWatchdogSupervisor {
  const heartbeat = clamp(options.heartbeat_ms ?? HEARTBEAT_DEFAULT, HEARTBEAT_MIN, HEARTBEAT_MAX);
  const requestTimeout = clamp(options.request_timeout_ms ?? TIMEOUT_DEFAULT, TIMEOUT_MIN, TIMEOUT_MAX);
  const heartbeatTimeoutMs = clamp(heartbeat * 4, 750, 300_000);
  const childModule = fileURLToPath(
    new URL("./" + V06_SSH_WATCHDOG_CHILD_FILE, import.meta.url),
  );

  let child: ChildProcess | null = null;
  let phase: "idle" | "starting" | "running" | "stopped" = "idle";
  let stopRequested = false;
  let pid: number | null = null;
  let lastPongAt = 0;
  let cachedTicks = 0;
  let cachedBound = 0;
  let pendingExitReason: string | null = null;
  let seq = 0;
  const pending = new Map<number, { resolve: (value: unknown) => void; timer: NodeJS.Timeout }>();
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let helloRetryTimer: NodeJS.Timeout | null = null;
  let resolveStart: ((result: V06SshWatchdogStartResult) => void) | null = null;
  let resolveStop: (() => void) | null = null;

  function send(message: Record<string, unknown>): boolean {
    if (child == null || child.exitCode != null || child.connected !== true) return false;
    try { child.send(message); return true; } catch { return false; }
  }
  function request(message: Record<string, unknown>, timeoutMs = requestTimeout): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (phase !== "running") {
        reject(new Error("watchdog child not running"));
        return;
      }
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("watchdog request timeout (" + String(message.t) + ")"));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      if (!send({ ...message, id })) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error("watchdog channel unavailable"));
      }
    });
  }
  function settlePending(): void {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.resolve(undefined); // callers treat a void ack as an unavailable outcome
    }
    pending.clear();
  }
  function clearHeartbeat(): void {
    if (heartbeatTimer != null) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (helloRetryTimer != null) { clearInterval(helloRetryTimer); helloRetryTimer = null; }
  }
  function killChild(): void {
    if (child != null && child.exitCode == null) {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }
  }

  function lockHolderPid(): number | null {
    const lockPath = join(options.run_dir, V06_SSH_WATCHDOG_LOCK_FILE);
    if (!existsSync(lockPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number };
      return typeof parsed.pid === "number" ? parsed.pid : null;
    } catch { return null; }
  }
  function pidAlive(pidToCheck: number): boolean {
    // Fail-closed and zombie-aware: an unreaped zombie holder is dead, but
    // an unreadable /proc (EACCES/hidepid/transient) is NOT proof of death.
    return v06PidAlive(pidToCheck);
  }

  async function awaitPidExit(pidToCheck: number, deadlineMs: number): Promise<boolean> {
    const deadline = Date.now() + deadlineMs;
    while (Date.now() < deadline) {
      if (!pidAlive(pidToCheck)) return true;
      await sleep(50);
    }
    return !pidAlive(pidToCheck);
  }

  /**
   * Controlled restart of a verified previous watchdog for THIS run dir:
   * the holder pid is identity-proven against this run dir's options file
   * before any signal, asked to stop gracefully (the child fences its bound
   * sessions, writes the receipt and releases the lock), awaited to exit,
   * and only escalates to SIGKILL when the graceful window lapses. An
   * unproven or unstoppable holder never gets killed — start() refuses.
   */
  async function stopVerifiedHolder(holder: number, lockPath: string):
    Promise<{ ok: true } | { ok: false; reason: string }> {
    const optionsPath = join(options.run_dir, V06_SSH_WATCHDOG_OPTIONS_FILE);
    // Identity proof is a rare restart-path call: it gets a generous,
    // clamped budget of its own (a cold CIM query must not fail the
    // restart) plus one retry before the holder counts as unproven.
    const identityTimeout = Math.max(requestTimeout, 15_000);
    let commandLine = await holderCommandLine(holder, identityTimeout);
    if (commandLine == null) {
      await sleep(250);
      commandLine = await holderCommandLine(holder, identityTimeout);
    }
    if (commandLine == null ||
        !commandLine.split(/\s+/).some((arg) => samePath(arg, optionsPath))) {
      return {
        ok: false,
        reason: "watchdog already running for this run dir (pid " + holder +
          ", identity unverified — refusing to stop a foreign process)",
      };
    }
    try { process.kill(holder, "SIGTERM"); } catch { /* died between checks */ }
    if (!(await awaitPidExit(holder, requestTimeout))) {
      try { process.kill(holder, "SIGKILL"); } catch { /* already gone */ }
      if (!(await awaitPidExit(holder, requestTimeout))) {
        return { ok: false, reason: "previous watchdog (pid " + holder + ") did not exit" };
      }
    }
    // The child releases its lock itself; if the platform could not run the
    // handler, the holder pid is now PROVABLY dead — clear the stale lock.
    const deadline = Date.now() + requestTimeout;
    while (existsSync(lockPath) && Date.now() < deadline) {
      await sleep(25);
    }
    if (existsSync(lockPath)) {
      try { rmSync(lockPath, { force: true }); } catch { /* fork takeover re-checks */ }
    }
    return { ok: true };
  }

  async function onChildMessage(raw: unknown): Promise<void> {
    if (raw == null || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    switch (msg.t) {
      case "ready": {
        if (helloRetryTimer != null) { clearInterval(helloRetryTimer); helloRetryTimer = null; }
        pid = typeof msg.pid === "number" ? msg.pid : null;
        lastPongAt = Date.now();
        const resolve = resolveStart;
        resolveStart = null;
        resolve?.({ state: "READY", pid: pid ?? -1 });
        onEvent({ t: "ready", pid: pid ?? -1 });
        return;
      }
      case "pong": {
        lastPongAt = Date.now();
        if (typeof msg.ticks === "number") cachedTicks = msg.ticks;
        if (typeof msg.bound === "number") cachedBound = msg.bound;
        return;
      }
      case "cp-read": {
        const id = typeof msg.id === "number" ? msg.id : -1;
        let ok = false;
        let value: unknown = null;
        try {
          if (msg.kind === "readGrant") {
            value = authority.readGrant(String(msg.key ?? ""));
            ok = true;
          } else if (msg.kind === "admit") {
            value = await authority.admitGatewayKey(String(msg.key ?? ""));
            ok = true;
          }
        } catch { ok = false; }
        send({ t: "cp-read:res", id, ok, value });
        return;
      }
      case "bind:res": {
        const id = typeof msg.id === "number" ? msg.id : -1;
        const p = pending.get(id);
        if (p == null) return;
        pending.delete(id);
        clearTimeout(p.timer);
        if (typeof msg.bound === "number") cachedBound = msg.bound;
        p.resolve(msg.outcome);
        return;
      }
      case "fence:res": {
        const id = typeof msg.id === "number" ? msg.id : -1;
        const p = pending.get(id);
        if (p == null) return;
        pending.delete(id);
        clearTimeout(p.timer);
        if (typeof msg.bound === "number") cachedBound = msg.bound;
        p.resolve(msg.outcomes);
        return;
      }
      case "count:res": {
        const id = typeof msg.id === "number" ? msg.id : -1;
        const p = pending.get(id);
        if (p == null) return;
        pending.delete(id);
        clearTimeout(p.timer);
        if (typeof msg.n === "number") cachedBound = msg.n;
        if (typeof msg.ticks === "number") cachedTicks = msg.ticks;
        p.resolve(msg.n);
        return;
      }
      case "exit": {
        pendingExitReason = typeof msg.reason === "string" ? msg.reason : "child-reported";
        return;
      }
      case "stop:ack": {
        if (typeof msg.bound === "number") cachedBound = msg.bound;
        return;
      }
      default: return;
    }
  }

  async function start(): Promise<V06SshWatchdogStartResult> {
    if (phase === "running" && child != null && child.exitCode == null) {
      return { state: "READY", pid: pid ?? -1 };
    }
    if (phase === "starting") {
      return { state: "BLOCKED", reason: "watchdog start already in progress" };
    }
    // Serialize BEFORE the first await: everything up to the fork that can
    // block (holder identity proof, signal, exit await) must never run
    // twice for one restart — a second concurrent start() observes the
    // in-progress phase and refuses instead of verifying/stopping the same
    // holder in parallel.
    phase = "starting";
    try {
      const validated = validateV06SshWatchdogFileOptions({
        run_id: options.run_id,
        run_dir: options.run_dir,
        driver_module_path: options.driver_module_path,
        heartbeat_ms: heartbeat,
        request_timeout_ms: requestTimeout,
        sweep_interval_ms: options.sweep_interval_ms ?? 30_000,
        sweep_batch_limit: options.sweep_batch_limit ?? 64,
      });
      if (validated == null) {
        phase = "idle";
        return { state: "BLOCKED", reason: "unsafe ssh watchdog options (run dir/driver path)" };
      }
      // Single-instance with a CONTROLLED RESTART path: a live holder for
      // this run dir is identity-verified, stopped gracefully and awaited
      // before the replacement forks. An unproven holder (foreign pid or
      // unverifiable platform) is never killed — start() refuses instead.
      const holder = lockHolderPid();
      if (holder != null && pidAlive(holder)) {
        const stopped = await stopVerifiedHolder(holder,
          join(options.run_dir, V06_SSH_WATCHDOG_LOCK_FILE));
        if (!stopped.ok) {
          phase = "idle";
          return { state: "BLOCKED", reason: stopped.reason };
        }
      }
      if (holder != null) {
        try { rmSync(join(options.run_dir, V06_SSH_WATCHDOG_LOCK_FILE), { force: true }); } catch { /* child re-checks */ }
      }
      mkdirSync(options.run_dir, { recursive: true });
      const optionsPath = join(options.run_dir, V06_SSH_WATCHDOG_OPTIONS_FILE);
      writeFileSync(optionsPath, JSON.stringify(validated));

      stopRequested = false;
      pendingExitReason = null;
      const started = new Promise<V06SshWatchdogStartResult>((resolve) => { resolveStart = resolve; });
      child = fork(childModule, [V06_SSH_WATCHDOG_ARG, optionsPath], {
        detached: true,
        execArgv: [],
        env: { ...process.env },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      child.unref();
      child.on("message", (raw) => { void onChildMessage(raw); });
      // Protocol: the parent opens with hello; the child answers ready and
      // then requires the parent heartbeat for the whole lifetime. The hello
      // is retried until the ready ack (first-send races are tolerated).
      let helloRetries = 0;
      helloRetryTimer = setInterval(() => {
        helloRetries += 1;
        if (helloRetries > 100 || !send({ t: "hello", run_id: options.run_id })) {
          if (helloRetryTimer != null) { clearInterval(helloRetryTimer); helloRetryTimer = null; }
        }
      }, 100);
      helloRetryTimer.unref();
      send({ t: "hello", run_id: options.run_id });
      child.on("exit", (exitCode) => {
        clearHeartbeat();
        settlePending();
        const classification = classifyV06WatchdogChildExit({
          stopRequested, exitCode, reportedReason: pendingExitReason,
        });
        const expected = classification.expected;
        const wasRunning = phase === "running";
        phase = stopRequested ? "stopped" : "idle";
        pid = null;
        if (resolveStart != null) {
          const effectiveReason = classification.reason;
          resolveStart({
            state: "BLOCKED",
            reason: effectiveReason === "already-running"
              ? "watchdog already running for this run dir"
              : "watchdog child exited before handshake (" +
                (effectiveReason ?? "exit " + String(exitCode)) + ")",
          });
          resolveStart = null;
        }
        if (resolveStop != null) { resolveStop(); resolveStop = null; }
        if (wasRunning || expected) {
          onEvent({ t: "child-exit", exit_code: exitCode, expected,
            reason: classification.reason });
        }
      });
      const startGuard = setTimeout(() => {
        if (phase !== "starting" || resolveStart == null) return;
        resolveStart({ state: "BLOCKED", reason: "watchdog handshake timeout" });
        resolveStart = null;
        killChild();
      }, requestTimeout);
      const result = await started;
      clearTimeout(startGuard);
      if (result.state === "READY") {
        phase = "running";
        lastPongAt = Date.now();
        heartbeatTimer = setInterval(() => { send({ t: "ping" }); }, heartbeat);
        heartbeatTimer.unref();
      } else {
        phase = "idle";
        killChild();
      }
      return result;
    } catch (err) {
      // Every exception path resets the phase: a failed start must never
      // leave the supervisor stuck "starting" (all later starts refused).
      phase = "idle";
      killChild();
      throw err;
    }
  }

  async function stop(): Promise<void> {
    if (child == null || child.exitCode != null) {
      clearHeartbeat();
      phase = "stopped";
      return;
    }
    stopRequested = true;
    await new Promise<void>((resolve) => {
      resolveStop = resolve;
      if (!send({ t: "stop" })) { resolveStop = null; resolve(); return; }
      setTimeout(() => {
        if (resolveStop != null) { resolveStop(); resolveStop = null; }
      }, requestTimeout).unref();
    });
    if (child.exitCode == null) killChild();
    clearHeartbeat();
    settlePending();
    phase = "stopped";
    pid = null;
  }

  return {
    start,
    stop,
    running(): boolean {
      return phase === "running" && child != null && child.exitCode == null &&
        Date.now() - lastPongAt <= heartbeatTimeoutMs;
    },
    ticks(): number { return cachedTicks; },
    async bindSession(grant: unknown, session: V06SshSystemdSession): Promise<BoundReply> {
      try {
        const outcome = await request({ t: "bind", grant, session }) as BoundReply | undefined;
        if (outcome == null || typeof outcome !== "object" || typeof outcome.state !== "string") {
          return { state: "UNAVAILABLE", reason: "watchdog bind outcome unavailable" };
        }
        return outcome;
      } catch {
        // Fail closed: an unacknowledged binding is never treated as BOUND,
        // so sshd gets no authorized key line for this session.
        return { state: "UNAVAILABLE", reason: "watchdog unavailable for binding" };
      }
    },
    async fenceGrant(grantId: string): Promise<V06SshSessionFencingOutcome[] | null> {
      try {
        const outcomes = await request({ t: "fence", grant_id: grantId });
        return Array.isArray(outcomes) ? outcomes as V06SshSessionFencingOutcome[] : null;
      } catch {
        return null; // caller reports the truthful UNKNOWN fence verdict
      }
    },
    knownUnitCount(): number { return cachedBound; },
    pid(): number | null { return pid; },
  };
}

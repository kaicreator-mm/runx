/**
 * SSH S3 — the INDEPENDENT OS watchdog child (T07).
 *
 * A detached child process (Node fork) that OWNS the session fencer bindings
 * and the bounded sweep loop. It is deliberately not a timer inside the
 * serve/CP process: when the parent is SIGKILLed (or its IPC/heartbeat is
 * lost) this process stays alive, treats every bound Grant as no longer
 * provable, terminates its known bound sessions through its own OS driver,
 * VERIFIES each kill (unit no longer alive) and writes a receipt file as
 * proof. Grant/currentness authority is never assumed locally: reads go to
 * the parent over IPC and ANY failure (CP outage, IPC loss, timeout) fails
 * closed — the affected sessions are fenced, never left authorized.
 *
 * Single-instance: an exclusive lock file in the run dir prevents a second
 * watchdog for the same run dir; a lock whose recorded pid is provably dead
 * is taken over.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createV06SshSessionFencer, startV06SshSweepWatchdog } from "./v06-ssh-session-fencing.ts";
import type { V06SshSessionFencingOutcome, V06SshSystemdSession } from "./v06-ssh-session-fencing.ts";
import type {
  V06SshAccessGrant,
} from "@ecf/contracts";
import {
  V06_SSH_WATCHDOG_ARG, V06_SSH_WATCHDOG_RECEIPT_FILE,
  validateV06SshWatchdogFileOptions, v06PidAlive,
} from "./v06-ssh-watchdog-child-protocol.ts";
import type {
  V06SshWatchdogChildIo, V06SshWatchdogChildOptions, V06SshWatchdogChildResult,
  V06SshWatchdogOsDriver, V06SshWatchdogReceipt,
} from "./v06-ssh-watchdog-child-protocol.ts";

export {
  V06_SSH_WATCHDOG_ARG, V06_SSH_WATCHDOG_OPTIONS_FILE, V06_SSH_WATCHDOG_LOCK_FILE,
  V06_SSH_WATCHDOG_RECEIPT_FILE, V06_SSH_WATCHDOG_CHILD_FILE,
  validateV06SshWatchdogFileOptions,
} from "./v06-ssh-watchdog-child-protocol.ts";
export type {
  V06SshWatchdogOsDriver, V06SshWatchdogChildOptions, V06SshWatchdogChildResult,
  V06SshWatchdogReceipt, V06SshWatchdogChildIo,
} from "./v06-ssh-watchdog-child-protocol.ts";

const MAX_CLEANUP_ROUNDS = 64;

/**
 * Conservative per-unit merge of cleanup fence outcomes for the receipt:
 * one logical binding gets ONE verdict, and an UNCONFIRMED (UNKNOWN)
 * outcome must dominate any success — for the same unit, an earlier
 * FENCED must never hide a later unconfirmed kill (and vice versa the
 * unit stays listed as unconfirmed). Non-UNKNOWN outcomes keep the first
 * (they are equivalent for the receipt: FENCED/ALREADY_GONE both mean the
 * unit is gone).
 */
export function mergeV06CleanupOutcomes(
  outcomes: readonly V06SshSessionFencingOutcome[],
): V06SshSessionFencingOutcome[] {
  const byUnit = new Map<string, V06SshSessionFencingOutcome>();
  for (const o of outcomes) {
    const prev = byUnit.get(o.unit);
    if (prev == null || (prev.state !== "UNKNOWN" && o.state === "UNKNOWN")) {
      byUnit.set(o.unit, o);
    }
  }
  return [...byUnit.values()];
}

function pidAlive(pid: number): boolean {
  // Fail-closed and zombie-aware (shared semantics with the supervisor):
  // only /proc state Z or a proven ESRCH counts as dead; an unreadable
  // /proc is not proof of death.
  return v06PidAlive(pid);
}

async function defaultDriverLoader(modulePath: string): Promise<V06SshWatchdogOsDriver> {
  const mod: unknown = await import(pathToFileURL(modulePath).href);
  const candidate = ((mod as { default?: unknown }).default ?? mod) as Record<string, unknown>;
  if (typeof candidate.attestUnit !== "function" ||
      typeof candidate.unitAlive !== "function" ||
      typeof candidate.terminateUnit !== "function") {
    throw new Error("watchdog OS driver does not expose the required ports");
  }
  return candidate as unknown as V06SshWatchdogOsDriver;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => { setTimeout(resolve, ms); });

/** Acquire the single-instance lock. Returns null when a live watchdog
 * already holds it (never two watchdogs for one run dir). */
async function acquireLock(runDir: string, runId: string, lockFile: string,
                           note: (n: string) => void): Promise<{ release(): void } | null> {
  const lockPath = runDir + "/" + lockFile;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      writeFileSync(fd, JSON.stringify({
        pid: process.pid, run_id: runId, started_at: new Date().toISOString(),
      }));
      return {
        release(): void {
          try { closeSync(fd); } catch { /* already closed */ }
          // Never unlink a REPLACEMENT holder's lock: a takeover deletes
          // the stale file and creates a fresh one; unlinking blindly
          // could remove that replacement's lock and admit a second
          // watchdog for the run dir. Only remove the file while it still
          // records OUR pid and run id.
          try {
            const recorded = JSON.parse(readFileSync(lockPath, "utf8")) as {
              pid?: unknown; run_id?: unknown;
            };
            if (recorded.pid === process.pid && recorded.run_id === runId) {
              rmSync(lockPath, { force: true });
            }
          } catch { /* lock already gone: nothing to release */ }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // The winner writes its pid right after the exclusive create: a read
      // that races that write sees an empty/corrupt file. Retry the read
      // before declaring the lock stale — never delete a live watchdog's
      // lock (that would allow two watchdogs for one run dir).
      let holderPid = -1;
      for (let readAttempt = 0; readAttempt < 10; readAttempt++) {
        try {
          holderPid = (JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number }).pid ?? -1;
          break;
        } catch {
          if (readAttempt === 9) break;
          await sleep(20);
        }
      }
      if (pidAlive(holderPid)) return null;
      // Provably dead holder (or provably corrupt file): take over.
      note("stale watchdog lock taken over (holder pid " + holderPid + ")");
      try { rmSync(lockPath, { force: true }); } catch { /* retried below */ }
    }
  }
  return null;
}

function isBoundOutcome(outcome: unknown): outcome is { state: "BOUND"; unit: string; grant_id: string } {
  return typeof outcome === "object" && outcome != null &&
    (outcome as { state?: unknown }).state === "BOUND";
}

export async function runV06SshWatchdogChild(
  rawOptions: unknown,
  io: V06SshWatchdogChildIo,
  driverLoader: (modulePath: string) => Promise<V06SshWatchdogOsDriver> = defaultDriverLoader,
  paths: { receiptFile?: string; lockFile?: string } = {},
): Promise<V06SshWatchdogChildResult> {
  const options = validateV06SshWatchdogFileOptions(rawOptions);
  if (options == null) return { reason: "invalid-options", exit_code: 2 };
  // Register the IPC listeners BEFORE any await: a parent hello that races
  // the (async) driver load must be buffered, never lost.
  const early: unknown[] = [];
  let handlerReady = false;
  let handleMessage: (raw: unknown) => void = () => undefined;
  let earlyCleanupReason: V06SshWatchdogReceipt["reason"] | null = null;
  io.onMessage((raw) => {
    if (handlerReady) handleMessage(raw);
    else early.push(raw);
  });
  io.onDisconnect(() => {
    if (handlerReady) void parentLostCleanup("ipc-lost");
    else earlyCleanupReason ??= "ipc-lost";
  });
  // Controlled restart request from a verified supervisor: fence, receipt,
  // release the lock and exit so the replacement starts clean. A signal that
  // arrives before the async driver load finishes is deferred until all
  // cleanup-owned state exists; it must never hit a TDZ and crash the child.
  try {
    process.on("SIGTERM", () => {
      if (handlerReady) void parentLostCleanup("controlled-stop");
      else earlyCleanupReason ??= "controlled-stop";
    });
  } catch { /* signal handling unavailable */ }
  const notes: string[] = [];
  try { mkdirSync(options.run_dir, { recursive: true }); } catch { /* lock acquisition surfaces it */ }
  const lock = await acquireLock(options.run_dir, options.run_id,
    paths.lockFile ?? "v06-ssh-watchdog.lock", (n) => notes.push(n));
  if (lock == null) {
    try { io.send({ t: "exit", reason: "already-running", exit_code: 3, notes }); }
    catch { /* parent gone */ }
    return { reason: "already-running", exit_code: 3 };
  }
  const receiptPath = options.run_dir + "/" + (paths.receiptFile ?? V06_SSH_WATCHDOG_RECEIPT_FILE);

  let driver: V06SshWatchdogOsDriver;
  try { driver = await driverLoader(options.driver_module_path); }
  catch {
    lock.release();
    return { reason: "invalid-options", exit_code: 2 };
  }

  // -- CP authority over IPC: any failure is a fail-closed stale verdict. ---
  let cpSeq = 0;
  const cpPending = new Map<number, {
    resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout;
  }>();
  const cpRequest = (kind: "readGrant" | "admit", key: string): Promise<unknown> => {
    return new Promise<unknown>((resolve, reject) => {
      const id = ++cpSeq;
      const timer = setTimeout(() => {
        cpPending.delete(id);
        reject(new Error("watchdog CP read timeout (" + kind + ")"));
      }, options.request_timeout_ms);
      cpPending.set(id, { resolve, reject, timer });
      try { io.send({ t: "cp-read", id, kind, key }); }
      catch (err) {
        clearTimeout(timer);
        cpPending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  };
  const failAllCpPending = (): void => {
    for (const pendingEntry of cpPending.values()) {
      clearTimeout(pendingEntry.timer);
      pendingEntry.reject(new Error("watchdog parent channel lost"));
    }
    cpPending.clear();
  }

  // The fencer's own map is the sole authoritative binding state; nothing
  // parent-visible is derived from a child-side copy.
  // Admissions in flight: cleanup must not finish (and publish its receipt)
  // while a bind could still land a binding — the drain loop below waits
  // for these as well as for the fencer map to empty.
  let inFlightBinds = 0;
  const fencer = createV06SshSessionFencer({
    readGrant: async (id) => (await cpRequest("readGrant", id)) as V06SshAccessGrant | null,
    isStillAdmitted: async (grant) =>
      (await cpRequest("admit", grant.client_gateway_key_fingerprint)) === true,
    attestUnit: (session) => driver.attestUnit(session),
    unitAlive: (unit) => driver.unitAlive(unit),
    terminateUnit: (unit) => driver.terminateUnit(unit),
    onKill: (outcome) => {
      if (cleanupCollect != null) cleanupCollect.push(outcome);
    },
    now: () => new Date().toISOString(),
  });
  let ticks = 0;
  // While a cleanup is running, EVERY kill verdict — from the cleanup
  // drain below, a periodic sweep tick (in flight or completing late), an
  // explicit fence message, or a bind's post-set refusal — is reported
  // into the cleanup outcome list through the fencer's onKill hook, so no
  // physical fence can escape the receipt.
  let cleanupCollect: V06SshSessionFencingOutcome[] | null = null;
  const sweep = startV06SshSweepWatchdog({
    fencer,
    intervalMs: options.sweep_interval_ms,
    batchLimit: options.sweep_batch_limit,
    onTick: () => { ticks += 1; },
  });
  // -- Lifecycle ------------------------------------------------------------
  let finished = false;
  let cleanupStarted = false;
  let helloSeen = false;
  let lastPingAt = 0;
  let helloTimer: NodeJS.Timeout | null = null;
  let monitor: NodeJS.Timeout | null = null;
  let finish: (result: V06SshWatchdogChildResult) => void = () => undefined;
  const done = new Promise<V06SshWatchdogChildResult>((resolve) => { finish = resolve; });
  const heartbeatTimeoutMs = Math.max(
    750, Math.min(options.heartbeat_ms * 4, 300_000),
  );

  const releaseAndFinish = (result: V06SshWatchdogChildResult): void => {
    if (finished) return;
    finished = true;
    if (helloTimer != null) { clearTimeout(helloTimer); helloTimer = null; }
    if (monitor != null) { clearInterval(monitor); monitor = null; }
    void sweep.stop();
    lock.release();
    finish(result);
  };

  const parentLostCleanup = async (reason: V06SshWatchdogReceipt["reason"]): Promise<void> => {
    if (cleanupStarted) return;
    cleanupStarted = true;
    failAllCpPending();
    const outcomes: V06SshSessionFencingOutcome[] = [];
    // A receipt from an EARLIER cleanup must never be misattributed to
    // this one if the drain is interrupted: clear the published evidence
    // before starting, and publish the fresh verdict tmp+rename at the end.
    try { rmSync(receiptPath, { force: true }); } catch { /* best effort */ }
    // From this point every fence — the drain below or a periodic sweep
    // tick completing (it may have started earlier) — merges into this
    // list and therefore into the receipt.
    cleanupCollect = outcomes;
    // Serialize with the periodic sweep: stop the timer and await any
    // in-flight tick so no sweep interleaves with the drain (both drive
    // the same fencer map). No deadlock: pending CP reads were just failed
    // closed, so an in-flight tick can always complete.
    await sweep.stop();
    // Unconditionally fence EVERY bound unit — drainBindings() never consults
    // CP currentness. On a controlled stop the parent CP is still alive and
    // would keep admitting these very sessions; on parent loss no grant is
    // provable at all. Either way the guard going away must take its guarded
    // sessions with it. Each kill re-attests the exact invocation and
    // verifies the unit is gone; unconfirmed outcomes stay UNKNOWN (and
    // remaining_bound) in the receipt.
    // First await in-flight admissions to a BOUNDED completion: an
    // admission that is still awaiting (e.g. a slow OS attestation) can
    // still land a binding — never publish remaining_bound=0 / exit 0
    // while that is possible. The budget is defensible: every remaining
    // step is fail-closed and each CP read carries its own timeout, so a
    // whole admission is bounded by a small multiple of request_timeout.
    const admissionBudgetMs = Math.min(
      Math.max(options.request_timeout_ms * 6, 2_000), 60_000);
    const admissionDeadline = Date.now() + admissionBudgetMs;
    while (inFlightBinds > 0 && Date.now() < admissionDeadline) {
      await sleep(20);
    }
    const admissionsUnresolved = inFlightBinds > 0;
    let rounds = 0;
    while (fencer.knownUnitCount() > 0 && rounds < MAX_CLEANUP_ROUNDS) {
      rounds += 1;
      outcomes.push(...await fencer.drainBindings(options.sweep_batch_limit));
    }
    // One unit, one conservative verdict: UNKNOWN dominates success.
    const finalOutcomes = mergeV06CleanupOutcomes(outcomes);
    const verified = finalOutcomes.filter((o) => o.state === "FENCED").length;
    const unconfirmed = finalOutcomes.filter((o) => o.state === "UNKNOWN").length +
      (admissionsUnresolved ? inFlightBinds : 0);
    const receipt: V06SshWatchdogReceipt = {
      schema: "runx/v06-ssh-watchdog-receipt/v1",
      run_id: options.run_id,
      pid: process.pid,
      reason,
      finished_at: new Date().toISOString(),
      units: finalOutcomes.map((o) => ({
        unit: o.unit, grant_id: o.grant_id, outcome: o.state,
        verified: o.state === "FENCED",
      })),
      verified_kills: verified,
      unconfirmed,
      remaining_bound: fencer.knownUnitCount() +
        (admissionsUnresolved ? inFlightBinds : 0),
    };
    let receiptWritten = false;
    try {
      // Publish tmp+rename: receipt readers must never observe torn JSON.
      const tmpPath = receiptPath + ".tmp";
      writeFileSync(tmpPath, JSON.stringify(receipt, null, 1));
      renameSync(tmpPath, receiptPath);
      receiptWritten = true;
    } catch { /* best effort: surfaced through the exit code */ }
    const exitCode: 0 | 1 = receiptWritten && receipt.remaining_bound === 0 && unconfirmed === 0 ? 0 : 1;
    const result: V06SshWatchdogChildResult = reason === "controlled-stop"
      ? { reason: "stopped", exit_code: exitCode, receipt: receiptWritten ? receipt : null }
      : { reason: "parent-lost", exit_code: exitCode, receipt: receiptWritten ? receipt : null };
    try {
      // Report the RECEIPT reason (controlled-stop / ipc-lost /
      // heartbeat-timeout): it is the precise evidence the supervisor
      // classifies on, unlike the coarser result reason "stopped".
      io.send({ t: "exit", reason, exit_code: exitCode, notes });
    } catch { /* parent gone */ }
    releaseAndFinish(result);
  };

  // -- Message handling -----------------------------------------------------
  handleMessage = (raw) => {
    if (finished || raw == null || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    switch (msg.t) {
      case "hello": {
        // Stale-generation parent guard: the options file name is constant
        // per run dir, so a cross-process restart race can overwrite it
        // between this child's fork and its read — the child would then
        // serve a DIFFERENT run id. Never become ready for the wrong
        // generation: ignore the hello; the timer expires and the child
        // exits cleanly, releasing the lock for the correct child.
        if (msg.run_id !== options.run_id) return;
        if (helloSeen) return;
        helloSeen = true;
        lastPingAt = Date.now();
        if (helloTimer != null) { clearTimeout(helloTimer); helloTimer = null; }
        try { io.send({ t: "ready", run_id: options.run_id, pid: process.pid }); } catch { /* parent gone */ }
        return;
      }
      case "ping": {
        lastPingAt = Date.now();
        try { io.send({ t: "pong", ticks, bound: fencer.knownUnitCount() }); } catch { /* parent gone */ }
        return;
      }
      case "cp-read:res": {
        const id = typeof msg.id === "number" ? msg.id : -1;
        const pendingEntry = cpPending.get(id);
        if (pendingEntry == null) return;
        cpPending.delete(id);
        clearTimeout(pendingEntry.timer);
        if (msg.ok === true) pendingEntry.resolve(msg.value);
        else pendingEntry.reject(new Error("watchdog CP read refused"));
        return;
      }
      case "bind": {
        if (cleanupStarted || finished) {
          // The guard is going away: a new admission must fail closed and
          // never leave a session bound to a dying watchdog.
          try {
            io.send({
              t: "bind:res", id: msg.id,
              outcome: { state: "UNAVAILABLE", reason: "watchdog cleanup in progress" },
              bound: fencer.knownUnitCount(), ticks,
            });
          } catch { /* parent gone: cleanup will run */ }
          return;
        }
        inFlightBinds += 1;
        void (async () => {
          const session = msg.session as V06SshSystemdSession;
          let outcome: unknown;
          try { outcome = await fencer.bind(msg.grant, session); }
          catch { outcome = { state: "UNAVAILABLE", reason: "watchdog bind failed" }; }
          if (isBoundOutcome(outcome) && (cleanupStarted || finished)) {
            // Cleanup (or process exit) won the race while admission was in
            // flight: never report BOUND and never record the session as
            // guarded. During cleanup the binding stays in the fencer map
            // so the drain (which also waits for in-flight binds) fences
            // the unit and lists it in the receipt.
            outcome = { state: "UNAVAILABLE", reason: "watchdog cleanup in progress" };
          }
          try {
            io.send({ t: "bind:res", id: msg.id, outcome, bound: fencer.knownUnitCount(), ticks });
          } catch { /* parent gone: cleanup will run */ }
        })().finally(() => { inFlightBinds -= 1; });
        return;
      }
      case "fence": {
        void (async () => {
          let outcomes: V06SshSessionFencingOutcome[] = [];
          try { outcomes = await fencer.fenceGrant(String(msg.grant_id ?? "")); }
          catch { /* truthfully empty; an UNKNOWN binding is re-swept */ }
          // The kills above were already reported into the cleanup receipt
          // list through the fencer's onKill hook.
          try {
            io.send({
              t: "fence:res", id: msg.id, outcomes,
              bound: fencer.knownUnitCount(), ticks,
            });
          } catch { /* parent gone: cleanup will run */ }
        })();
        return;
      }
      case "count": {
        try {
          io.send({ t: "count:res", id: msg.id, n: fencer.knownUnitCount(), ticks });
        } catch { /* parent gone */ }
        return;
      }
      case "stop": {
        // Controlled stop: the watchdog is going away, so its guarded
        // sessions must not outlive the guard. Same verified, receipted
        // cleanup as parent loss.
        try { io.send({ t: "stop:ack", bound: fencer.knownUnitCount() }); } catch { /* parent gone */ }
        void parentLostCleanup("controlled-stop");
        return;
      }
      default: return;
    }
  };
  handlerReady = true;
  // Replay anything the parent sent before setup completed (hello, pings).
  for (const buffered of early.splice(0)) handleMessage(buffered);
  if (earlyCleanupReason !== null) {
    void parentLostCleanup(earlyCleanupReason);
    return await done;
  }

  // Hello must arrive; afterwards the parent must keep its heartbeat.
  helloTimer = setTimeout(() => {
    if (!helloSeen) releaseAndFinish({ reason: "no-hello", exit_code: 0 });
  }, options.request_timeout_ms);
  monitor = setInterval(() => {
    if (helloSeen && !cleanupStarted && Date.now() - lastPingAt > heartbeatTimeoutMs) {
      void parentLostCleanup("heartbeat-timeout");
    }
  }, Math.max(50, Math.floor(options.heartbeat_ms / 2)));
  monitor.unref();

  return await done;
}

/** True when these argv launch this process as the watchdog child. */
export function isV06SshWatchdogChildArgv(argv: readonly string[]): boolean {
  return argv[0] === V06_SSH_WATCHDOG_ARG && typeof argv[1] === "string";
}

/** Fork entry point: returns the process exit code. */
export async function mainV06SshWatchdogChild(argv: readonly string[]): Promise<number> {
  if (!isV06SshWatchdogChildArgv(argv)) return 2;
  // The parent is EXPECTED to die violently (SIGKILL). A queued IPC write
  // then surfaces as a broken-pipe 'error' on the channel; swallowing it
  // here is what lets the child reach its fail-closed cleanup instead of
  // crashing mid-flight. The subsequent 'disconnect' drives the cleanup.
  try {
    (process.channel as unknown as {
      on?(event: string, listener: () => void): unknown;
    } | null)?.on?.("error", () => undefined);
  } catch { /* channel unavailable in this launch mode */ }
  const optionsPath = argv[1]!;
  if (!existsSync(optionsPath)) return 2;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(optionsPath, "utf8")); }
  catch { return 2; }
  const result = await runV06SshWatchdogChild(raw, {
    send: (message) => {
      if (process.send == null) throw new Error("watchdog IPC channel unavailable");
      process.send(message);
    },
    onMessage: (listener) => { process.on("message", listener); },
    onDisconnect: (listener) => { process.on("disconnect", listener); },
  });
  return result.exit_code;
}

// Direct execution as the fork target (never when imported by the parent).
if (process.argv[1] != null) {
  try {
    // The parent is EXPECTED to die violently (SIGKILL). An IPC write that
    // races that death fails asynchronously with a closed-channel error and
    // Node reports it as an uncaughtException. Swallow exactly that class:
    // the fail-closed cleanup is owned by the 'disconnect' path. Every other
    // error keeps crashing loudly.
    process.on("uncaughtException", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      const message = (err as Error)?.message ?? String(err);
      if (code === "ERR_IPC_CHANNEL_CLOSED" || code === "EPIPE" ||
          message.includes("Channel closed")) {
        return;
      }
      throw err;
    });
  } catch { /* non-fork context */ }
  try {
    const self = pathToFileURL(process.argv[1]).href;
    const here = import.meta.url;
    const sameFile = self === here || (process.platform === "win32" &&
      self.toLowerCase() === here.toLowerCase());
    if (sameFile) {
      void mainV06SshWatchdogChild(process.argv.slice(2)).then(
        (code) => process.exit(code),
        () => process.exit(1),
      );
    }
  } catch { /* non-file argv[1]: imported context */ }
}

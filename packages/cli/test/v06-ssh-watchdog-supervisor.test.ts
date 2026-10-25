/**
 * T07 R5 supervisor hardening regressions:
 * - exit classification: a child-reported exit reason is evidence, not
 *   proof of an operator stop — only THIS supervisor's requested stop and
 *   the startup already-running refusal count as expected;
 * - start() concurrency: serialized before the first await, phase reset
 *   on every BLOCKED/exception path;
 * - v06PidAlive fail-closed liveness semantics (injected seams).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  classifyV06WatchdogChildExit, createV06SshWatchdogSupervisor,
} from "../src/v06-ssh-watchdog-supervisor.ts";
import type { V06SshWatchdogSupervisorEvent } from "../src/v06-ssh-watchdog-supervisor.ts";
import { v06PidAlive } from "../src/v06-ssh-watchdog-child-protocol.ts";

const driverPath = fileURLToPath(
  new URL("./fixtures/v06-ssh-watchdog/file-os-driver.mjs", import.meta.url));

function pidGone(pid: number): boolean {
  if (process.platform !== "linux") {
    try { process.kill(pid, 0); return false; } catch { return true; }
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).trimStart().split(" ")[0] === "Z";
  } catch { return true; }
}

async function waitFor<T>(probe: () => T | null | undefined, deadlineMs: number): Promise<T> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const found = probe();
    if (found != null) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("condition not reached in time");
}

function forkRig() {
  const dir = mkdtempSync(join(tmpdir(), "runx-wd-sup-"));
  const runDir = join(dir, "run");
  const statePath = join(dir, "os.json");
  writeFileSync(statePath, JSON.stringify({ units: {} }));
  const previous = process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE;
  process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE = statePath;
  const events: V06SshWatchdogSupervisorEvent[] = [];
  const make = (runId: string) => createV06SshWatchdogSupervisor({
    run_id: runId, run_dir: runDir,
    heartbeat_ms: 500, request_timeout_ms: 8_000,
    sweep_interval_ms: 60_000, sweep_batch_limit: 4,
    driver_module_path: driverPath,
  }, {
    readGrant: () => null,
    admitGatewayKey: async () => false,
  }, (event) => { events.push(event); });
  return {
    dir, runDir, events, make,
    cleanup() {
      if (previous === undefined) delete process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE;
      else process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("watchdog child exit classification (T07 R5)", () => {
  it("counts only this supervisor's requested stop and the startup already-running refusal as expected", () => {
    // This supervisor's own stop(): expected, reason preserved.
    expect(classifyV06WatchdogChildExit({
      stopRequested: true, exitCode: 0, reportedReason: "parent-lost",
    })).toEqual({ expected: true, reason: "parent-lost" });
    // Startup refusal: no guardian was started.
    expect(classifyV06WatchdogChildExit({
      stopRequested: false, exitCode: 3, reportedReason: null,
    })).toEqual({ expected: true, reason: "already-running" });
    // Everything a child reports on its own is an UNEXPECTED guardian
    // death — including a controlled-stop performed by ANOTHER supervisor's
    // restart and a stop() this supervisor never requested.
    for (const reason of ["controlled-stop", "heartbeat-timeout", "ipc-lost", null]) {
      expect(classifyV06WatchdogChildExit({
        stopRequested: false, exitCode: 0, reportedReason: reason,
      })).toEqual({ expected: false, reason });
    }
  });

  it("an externally-controlled-stopped child is reported as an UNEXPECTED exit", async () => {
    const rig = forkRig();
    try {
      const supervisor = rig.make("wd-sup-a");
      const started = await supervisor.start();
      expect(started.state).toBe("READY");
      const childPid = started.state === "READY" ? started.pid : -1;
      // An EXTERNAL actor (another supervisor's controlled restart, or an
      // operator kill -TERM) stops the child — this supervisor never asked.
      process.kill(childPid, "SIGTERM");
      const exit = await waitFor(
        () => rig.events.find((e) => e.t === "child-exit") ?? null, 10_000);
      expect(exit).toMatchObject({ t: "child-exit", expected: false });
      if (process.platform !== "win32") {
        // POSIX runs the handler: the child reports its controlled-stop
        // reason, which is still NOT an expected exit for this supervisor.
        expect(exit.reason).toBe("controlled-stop");
      }
      await supervisor.stop();
    } finally { rig.cleanup(); }
  }, 30_000);
});

describe("watchdog start() concurrency (T07 R5)", () => {
  it("serializes racing start() calls: one controlled stop of the holder, one live child, no stuck starting phase", async () => {
    const rig = forkRig();
    try {
      // A first-generation supervisor owns the run dir.
      const first = rig.make("wd-sup-a");
      const startedA = await first.start();
      expect(startedA.state).toBe("READY");
      const pidA = startedA.state === "READY" ? startedA.pid : -1;

      // A replacement supervisor races two start() calls on the same dir.
      const second = rig.make("wd-sup-b");
      const racing = second.start();
      const refused = second.start();
      const [r1, r2] = await Promise.all([racing, refused]);
      expect([r1.state, r2.state].sort()).toEqual(["BLOCKED", "READY"]);
      const ready = r1.state === "READY" ? r1 : r2 as { state: "READY"; pid: number };
      const blocked = r1.state === "BLOCKED" ? r1 : r2 as { state: "BLOCKED"; reason: string };
      expect(blocked.reason).toMatch(/already in progress/);
      expect(ready.pid).not.toBe(pidA);
      // The holder was stopped exactly once (the racing call did not get to
      // verify/signal it a second time).
      expect(pidGone(pidA)).toBe(true);
      // No stuck "starting" phase: a later start short-circuits to the SAME
      // supervised child instead of refusing or forking a duplicate.
      expect(await second.start()).toEqual({ state: "READY", pid: ready.pid });
      expect(second.pid()).toBe(ready.pid);
      await second.stop();
      await first.stop();
    } finally { rig.cleanup(); }
  }, 60_000);
});

describe("v06PidAlive fail-closed liveness (T07 R5)", () => {
  const err = (code: string): Error => Object.assign(new Error(code), { code });
  it("treats only /proc state Z or proven ESRCH as dead", () => {
    // Zombie: dead.
    expect(v06PidAlive(10, { readStat: () => "10 (x) Z 1 1", kill0: () => undefined }))
      .toBe(false);
    // Running: alive.
    expect(v06PidAlive(10, { readStat: () => "10 (x) S 1 1", kill0: () => undefined }))
      .toBe(true);
    // Unreadable /proc (EACCES/hidepid/transient) is NOT proof of death:
    // the kill probe decides.
    expect(v06PidAlive(10, { readStat: () => { throw err("EACCES"); }, kill0: () => { throw err("EPERM"); } }))
      .toBe(true);
    expect(v06PidAlive(10, { readStat: () => { throw err("EACCES"); }, kill0: () => { throw err("ESRCH"); } }))
      .toBe(false);
    expect(v06PidAlive(10, { readStat: () => { throw err("EIO"); }, kill0: () => { throw err("EIO"); } }))
      .toBe(true);
    // Invalid pids are not alive.
    expect(v06PidAlive(0, { readStat: () => "0 (x) R 0 0" })).toBe(false);
    expect(v06PidAlive(-5, { readStat: () => "" })).toBe(false);
    expect(v06PidAlive(1.5, { readStat: () => "" })).toBe(false);
  });
});

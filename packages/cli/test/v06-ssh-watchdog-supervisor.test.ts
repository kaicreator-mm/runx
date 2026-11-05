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
import type {
  V06SshWatchdogSupervisorEvent, V06SshWatchdogSupervisorOptions,
} from "../src/v06-ssh-watchdog-supervisor.ts";
import { v06PidAlive } from "../src/v06-ssh-watchdog-child-protocol.ts";
import type { V06SshAccessGrant } from "@ecf/contracts";
import type { V06SshSystemdSession } from "../src/v06-ssh-session-fencing.ts";

const fp = (c: string) => "SHA256:" + c.repeat(43);
const grant: V06SshAccessGrant = {
  grant_id: "grant-a", effective_tenant: "tenant-a",
  deployment_id: "deployment-a", principal_ref: "user-a",
  instance_id: "instance-a", owner_id: "owner-a", generation: 2,
  lease_id: "lease-a", epoch: 4, agent_incarnation_id: "inc-a",
  gateway_id: "gateway-a", gateway_key_fingerprint: fp("a"),
  client_gateway_key_fingerprint: fp("b"),
  target_private_ip: "10.20.0.15", target_ssh_port: 22,
  target_host_key_fingerprint: fp("c"),
  issued_at: new Date(Date.now() - 60_000).toISOString(),
  expires_at: new Date(Date.now() + 300_000).toISOString(),
  state: "ACTIVE", revision: 1,
};
const victim: V06SshSystemdSession = {
  unit: "runx-ssh@victim.service",
  cgroup: "/system.slice/runx-ssh@victim.service",
  invocation_id: "a".repeat(32),
};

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
  const make = (runId: string, driverOverride?: string,
                optionOverrides: Partial<V06SshWatchdogSupervisorOptions> = {}) =>
    createV06SshWatchdogSupervisor({
      run_id: runId, run_dir: runDir,
      heartbeat_ms: 500, request_timeout_ms: 8_000,
      sweep_interval_ms: 60_000, sweep_batch_limit: 4,
      driver_module_path: driverOverride ?? driverPath,
      ...optionOverrides,
    }, {
      readGrant: (id) => (id === grant.grant_id ? grant : null),
      admitGatewayKey: async () => true,
    }, (event) => { events.push(event); });
  return {
    dir, runDir, statePath, events, make,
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

// ---------------------------------------------------------------------------
// A2 (R7): the graceful path must NEVER SIGKILL a child mid-verified-drain.
// ---------------------------------------------------------------------------

function writeDelayedDriver(dir: string, delayMs: number): string {
  const path = join(dir, "delayed-driver.mjs");
  writeFileSync(path, `await new Promise((resolve) => setTimeout(resolve, ${delayMs}));
export default {
  async attestUnit() { return false; },
  async unitAlive() { return false; },
  async terminateUnit() { return "ALREADY_GONE"; },
};
`);
  return path;
}

// Records its pid so the parent can prove the fail-closed startup path
// reaped the child, then never finishes importing: no IPC hello ever ships.
function writeNeverReadyDriver(dir: string, pidFile: string): string {
  const path = join(dir, "never-ready-driver.mjs");
  writeFileSync(path, `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
await new Promise(() => {});
export default {
  async attestUnit() { return false; },
  async unitAlive() { return false; },
  async terminateUnit() { return "ALREADY_GONE"; },
};
`);
  return path;
}

function writeSlowDriver(dir: string, terminateDelayMs: number,
                         outcome: "TERMINATED" | "UNKNOWN"): string {
  const path = join(dir, "slow-driver.mjs");
  writeFileSync(path, `import { readFileSync, writeFileSync } from "node:fs";
const statePath = process.env.V06_SSH_WATCHDOG_FAKE_OS_STATE;
const read = () => JSON.parse(readFileSync(statePath, "utf8"));
const write = (s) => writeFileSync(statePath, JSON.stringify(s));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export default {
  async attestUnit(s) {
    const u = read().units[s.unit];
    return u != null && u.alive === true && u.invocation_id === s.invocation_id;
  },
  async unitAlive(unit) {
    const u = read().units[unit];
    return u != null && u.alive === true;
  },
  async terminateUnit(unit) {
    const st = read();
    const u = st.units[unit];
    if (u == null || u.alive !== true) return "ALREADY_GONE";
    await sleep(${terminateDelayMs});
    if (${JSON.stringify(outcome)} === "UNKNOWN") return "UNKNOWN";
    u.alive = false;
    write(st);
    return "TERMINATED";
  },
};
`);
  return path;
}

const receiptPathFor = (runDir: string) => join(runDir, "v06-ssh-watchdog-receipt.json");

describe("watchdog startup deadline isolation", () => {
  it("accepts a delayed valid child handshake even when the later IPC request timeout is short", async () => {
    const rig = forkRig();
    try {
      // Simulate a slow Linux/WSL module load. The child has registered and
      // buffers its early IPC hello before awaiting the driver import.
      const driver = writeDelayedDriver(rig.dir, 1_500);
      const supervisor = rig.make("wd-sup-delayed", driver, { request_timeout_ms: 1_000 });
      const started = await supervisor.start();
      expect(started.state).toBe("READY");
      expect(await supervisor.stop()).toEqual({ state: "STOPPED" });
    } finally { rig.cleanup(); }
  }, 60_000);

  // Fail-closed counterpart of the delayed-handshake positive above: the
  // bounded startup deadline (never the short request_timeout) still turns a
  // child that never becomes ready into BLOCKED, and the child is reaped.
  it("a child that never handshakes still ends BLOCKED at the startup deadline and is cleaned up", async () => {
    const rig = forkRig();
    try {
      const pidFile = join(rig.dir, "never-ready-child.pid");
      const driver = writeNeverReadyDriver(rig.dir, pidFile);
      const supervisor = rig.make("wd-sup-never-ready", driver, { request_timeout_ms: 1_000 });
      const started = await supervisor.start();
      expect(started.state).toBe("BLOCKED");
      if (started.state === "BLOCKED") {
        expect(started.reason).toBe("watchdog handshake timeout");
      }
      const childPid = Number(readFileSync(pidFile, "utf8"));
      expect(Number.isInteger(childPid)).toBe(true);
      await waitFor(() => (pidGone(childPid) ? true : null), 10_000);
    } finally { rig.cleanup(); }
  }, 90_000);
});

describe("cleanup-aware graceful stop (T07 R7 A2)", () => {
  it("a drain slower than request_timeout is awaited to its verified receipt — no SIGKILL, STOPPED only after exit 0", async () => {
    const rig = forkRig();
    let childPid = -1;
    try {
      writeFileSync(rig.statePath, JSON.stringify({ units: {
        [victim.unit]: { alive: true, invocation_id: victim.invocation_id },
      } }));
      // request_timeout is 1s: the OLD stop semantics would SIGKILL the
      // child at ~1s, mid-drain, before any receipt existed. The drain
      // below takes ~1.5s.
      const driver = writeSlowDriver(rig.dir, 1_500, "TERMINATED");
      const supervisor = rig.make("wd-sup-a", driver, { request_timeout_ms: 1_000 });
      const started = await supervisor.start();
      expect(started.state).toBe("READY");
      childPid = started.state === "READY" ? started.pid : -1;
      const bound = await supervisor.bindSession(grant, victim);
      expect(bound.state).toBe("BOUND");

      const t0 = Date.now();
      const result = await supervisor.stop();
      // The stop waited for the real drain (> request_timeout) instead of
      // killing at the 1s mark, and only reports STOPPED on exit 0.
      expect(result).toEqual({ state: "STOPPED" });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(1_400);
      const receipt = JSON.parse(readFileSync(receiptPathFor(rig.runDir), "utf8")) as {
        reason: string; verified_kills: number; remaining_bound: number; units: unknown[];
      };
      expect(receipt).toMatchObject({
        reason: "controlled-stop", verified_kills: 1, remaining_bound: 0,
      });
      expect(receipt.units).toEqual([{
        unit: victim.unit, grant_id: grant.grant_id, outcome: "FENCED", verified: true,
      }]);
      expect(pidGone(childPid)).toBe(true);
    } finally { rig.cleanup(); }
  }, 30_000);

  it("a cleanup that outlasts the bounded deadline is INCOMPLETE: no SIGKILL, no stale receipt, child left running to finish", async () => {
    const rig = forkRig();
    let childPid = -1;
    try {
      writeFileSync(rig.statePath, JSON.stringify({ units: {
        [victim.unit]: { alive: true, invocation_id: victim.invocation_id },
      } }));
      // Deadline 5s; the drain's terminate sleeps 8s.
      const driver = writeSlowDriver(rig.dir, 8_000, "TERMINATED");
      const supervisor = rig.make("wd-sup-b", driver, {
        request_timeout_ms: 1_000, cleanup_deadline_ms: 5_000,
      });
      const started = await supervisor.start();
      expect(started.state).toBe("READY");
      // A stale receipt from a PREVIOUS cleanup must never be misattributed
      // to this interrupted cleanup: seeded after startup, it must be gone
      // once this cleanup begins draining.
      writeFileSync(receiptPathFor(rig.runDir), JSON.stringify({ schema: "stale" }));
      childPid = started.state === "READY" ? started.pid : -1;
      expect((await supervisor.bindSession(grant, victim)).state).toBe("BOUND");

      const result = await supervisor.stop();
      expect(result.state).toBe("INCOMPLETE");
      if (result.state !== "INCOMPLETE") throw new Error("unreachable");
      expect(result.reason).toMatch(/cleanup did not complete within the bounded deadline/);
      expect(result.pid).toBe(childPid);
      // The child was NOT killed: it is still running its cleanup.
      expect(pidGone(childPid)).toBe(false);
      // No stale and no torn receipt may be read as the current verdict.
      expect(existsSync(receiptPathFor(rig.runDir))).toBe(false);
      expect(existsSync(receiptPathFor(rig.runDir) + ".tmp")).toBe(false);

      // The abandoned guardian finishes its fail-closed cleanup on its own:
      // the receipt lands and the child exits, with no replacement started.
      await waitFor(() => {
        if (!existsSync(receiptPathFor(rig.runDir))) return null;
        try {
          return JSON.parse(readFileSync(receiptPathFor(rig.runDir), "utf8")) as unknown;
        } catch { return null; }
      }, 15_000);
      await waitFor(() => pidGone(childPid) ? true : null, 15_000);
      const receipt = JSON.parse(readFileSync(receiptPathFor(rig.runDir), "utf8")) as {
        reason: string; verified_kills: number;
      };
      expect(receipt).toMatchObject({ reason: "controlled-stop", verified_kills: 1 });
    } finally { rig.cleanup(); }
  }, 60_000);

  it("an unconfirmed cleanup (exit 1 receipt) is never reported as a clean stop", async () => {
    const rig = forkRig();
    try {
      writeFileSync(rig.statePath, JSON.stringify({ units: {
        [victim.unit]: { alive: true, invocation_id: victim.invocation_id },
      } }));
      const driver = writeSlowDriver(rig.dir, 0, "UNKNOWN");
      const supervisor = rig.make("wd-sup-c", driver, { request_timeout_ms: 1_000 });
      const started = await supervisor.start();
      expect(started.state).toBe("READY");
      expect((await supervisor.bindSession(grant, victim)).state).toBe("BOUND");
      const result = await supervisor.stop();
      expect(result.state).toBe("INCOMPLETE");
      if (result.state !== "INCOMPLETE") throw new Error("unreachable");
      expect(result.reason).toMatch(/unconfirmed/);
      // An idempotent retry after the child already exited must not bypass
      // the exit-code check and turn the same unconfirmed cleanup into success.
      expect(await supervisor.stop()).toMatchObject({ state: "INCOMPLETE" });
      const receipt = JSON.parse(readFileSync(receiptPathFor(rig.runDir), "utf8")) as {
        unconfirmed: number; remaining_bound: number;
      };
      expect(receipt).toMatchObject({ unconfirmed: 1, remaining_bound: 1 });
    } finally { rig.cleanup(); }
  }, 30_000);
});

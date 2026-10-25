/**
 * T07 PROCESS-INDEPENDENCE regression: the SSH watchdog is a detached OS
 * process, not a timer inside the serve/CP process.
 *
 * Real fork, real detached child, real parent SIGKILL. After the parent
 * dies the watchdog child must detect the IPC loss by itself, fence its
 * BOUND session (and nothing else), verify the kill and write a receipt
 * that outlives both processes.
 */
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const driverScript = fileURLToPath(new URL("./fixtures/v06-ssh-watchdog/parent-driver.mjs", import.meta.url));
const earlyStopScript = fileURLToPath(new URL("./fixtures/v06-ssh-watchdog/early-stop-child.mjs", import.meta.url));
const VICTIM = "runx-ssh@victim.service";
const BYSTANDER = "runx-ssh@bystander.service";

interface Marker { ok: boolean; reason?: string; parent_pid?: number; watchdog_pid?: number }

async function waitForFile(path: string, deadlineMs: number): Promise<unknown> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      try { return JSON.parse(readFileSync(path, "utf8")); } catch { /* partial write */ }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("file not written in time: " + path);
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

/** Zombie-aware death check: a SIGKILLed/exited child whose parent has not
 * reaped it yet still answers kill(pid, 0); /proc shows state Z. Only a
 * truly gone (or zombie = already dead) pid counts as gone. */
function pidGone(pid: number): boolean {
  if (process.platform !== "linux") return !pidAlive(pid);
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).trimStart().split(" ")[0] === "Z";
  } catch { return true; }
}

describe("SSH watchdog process independence (T07)", () => {
  it("survives parent SIGKILL: detects IPC loss, kills EXACTLY the bound unit, writes a verified receipt", async () => {
    // Windows CI/worker process trees can, nondeterministically, take the
    // detached grandchild down with the SIGKILLed middle process; that is an
    // environment defect, not a watchdog defect. The scenario is retried and
    // EVERY attempt must still satisfy the strict outcome checks below.
    const details: string[] = [];
    let passed = false;
    for (let attempt = 1; attempt <= 3 && !passed; attempt++) {
      try {
        await runKillScenario();
        passed = true;
      } catch (err) {
        details.push(`attempt ${attempt}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    expect(details).toEqual([]);
  }, 120_000);

  async function runKillScenario(): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "runx-wd-proc-"));
    const statePath = join(dir, "units.json");
    writeFileSync(statePath, JSON.stringify({ units: {
      [VICTIM]: { alive: true, invocation_id: "a".repeat(32) },
      [BYSTANDER]: { alive: true, invocation_id: "b".repeat(32) },
    } }));
    const runDir = join(dir, "run");
    const markerPath = join(dir, "parent-marker.json");
    const driverPath = join(dir, "fake-os-driver.mjs");
    const receiptPath = join(runDir, "v06-ssh-watchdog-receipt.json");

    const parent = spawn(process.execPath, [driverScript, statePath, runDir, markerPath, driverPath], {
      stdio: "ignore",
    });
    try {
      const marker = await waitForFile(markerPath, 30_000) as Marker;
      expect(marker.ok).toBe(true);
      if (marker.ok !== true) throw new Error("unreachable");
      expect(pidAlive(marker.watchdog_pid!)).toBe(true);

      // SIGKILL the serve/CP parent. No graceful path, no cleanup handler.
      parent.kill("SIGKILL");

      // The DETACHED watchdog child survives the parent and performs the
      // verified cleanup on its own — proven by the receipt file.
      const receipt = await waitForFile(receiptPath, 20_000) as {
        schema: string; reason: string; pid: number; verified_kills: number;
        unconfirmed: number; remaining_bound: number;
        units: Array<{ unit: string; grant_id: string; outcome: string; verified: boolean }>;
      };
      expect(receipt.schema).toBe("runx/v06-ssh-watchdog-receipt/v1");
      expect(receipt.reason).toBe("ipc-lost");
      expect(receipt.verified_kills).toBe(1);
      expect(receipt.unconfirmed).toBe(0);
      expect(receipt.remaining_bound).toBe(0);
      expect(receipt.units).toEqual([
        { unit: VICTIM, grant_id: "grant-a", outcome: "FENCED", verified: true },
      ]);
      // Exactly the bound unit died; the unrelated unit was untouched.
      const state = JSON.parse(readFileSync(statePath, "utf8")) as {
        units: Record<string, { alive: boolean }>;
      };
      expect(state.units[VICTIM]?.alive).toBe(false);
      expect(state.units[BYSTANDER]?.alive).toBe(true);
      // The child exits by itself once the cleanup receipt is written.
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && pidAlive(receipt.pid)) {
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(pidAlive(receipt.pid)).toBe(false);
    } catch (err) {
      const wdStillAlive = markerPidAlive(markerPath);
      throw new Error(`${err instanceof Error ? err.message : String(err)}` +
        ` [watchdog pid alive after parent kill: ${String(wdStillAlive)}]`);
    } finally {
      if (parent.exitCode == null && parent.pid != null && pidAlive(parent.pid)) {
        parent.kill("SIGKILL");
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }

  function markerPidAlive(markerPath: string): boolean {
    try {
      const m = JSON.parse(readFileSync(markerPath, "utf8")) as Marker;
      return m.ok === true && pidAlive(m.watchdog_pid!);
    } catch { return false; }
  }

  it.skipIf(process.platform === "win32")("defers a controlled stop received during async driver initialization", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-wd-early-stop-"));
    const runDir = join(dir, "run");
    const started = join(dir, "loader-started.json");
    const release = join(dir, "release-loader.json");
    const resultPath = join(dir, "result.json");
    const child = spawn(process.execPath, [earlyStopScript, runDir, started, release, resultPath], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    try {
      await waitForFile(started, 10_000);
      child.kill("SIGTERM");
      writeFileSync(release, "1");
      const result = await waitForFile(resultPath, 10_000) as {
        reason: string; exit_code: number;
        receipt: { reason: string; remaining_bound: number; unconfirmed: number };
      };
      expect(result).toMatchObject({ reason: "stopped", exit_code: 0 });
      expect(result.receipt).toMatchObject({
        reason: "controlled-stop", remaining_bound: 0, unconfirmed: 0,
      });
      expect(stderr).not.toContain("before initialization");
      const exit = child.exitCode ?? await new Promise<number | null>((resolve) => {
        child.once("close", (code) => resolve(code));
      });
      expect(exit).toBe(0);
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)} [stderr=${stderr.slice(0, 800)}]`);
    } finally {
      if (child.exitCode == null && child.pid != null && pidAlive(child.pid)) child.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("controlled restart: starting B on the same run dir stops the verified A watchdog before B starts, leaves exactly one live watchdog with fence continuity and no duplicate lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-wd-restart-"));
    const statePath = join(dir, "units.json");
    writeFileSync(statePath, JSON.stringify({ units: {
      [VICTIM]: { alive: true, invocation_id: "a".repeat(32) },
      [BYSTANDER]: { alive: true, invocation_id: "b".repeat(32) },
      "runx-ssh@victim2.service": { alive: true, invocation_id: "d".repeat(32) },
    } }));
    const runDir = join(dir, "run");
    const markerA = join(dir, "marker-a.json");
    const markerB = join(dir, "marker-b.json");
    const driverA = join(dir, "driver-a.mjs");
    const driverB = join(dir, "driver-b.mjs");
    const triggerPath = join(dir, "revoke-trigger.json");
    const fencedMarker = join(dir, "fenced-marker.json");
    const lockPath = join(runDir, "v06-ssh-watchdog.lock");

    const env = (mode: string) => ({
      stdio: ["ignore", "pipe", "pipe"] as ("ignore" | "pipe")[],
      env: { ...process.env, WATCHDOG_DRIVER_MODE: mode },
    });
    const stderrText: { A: string; B: string } = { A: "", B: "" };
    let parentB: ChildProcess | undefined;
    let resultA: Marker | undefined;
    let resultB: Marker | undefined;
    // A: the first CLI/CP generation — binds the victim through its watchdog.
    const parentA: ChildProcess = spawn(process.execPath,
      [driverScript, statePath, runDir, markerA, driverA], env("bind"));
    parentA.stderr?.on("data", (d: Buffer) => { stderrText.A += d.toString("utf8"); });
    try {
      // A must be FULLY started (watchdog live, lock held, victim bound)
      // before B starts, so B exercises the CONTROLLED RESTART path.
      resultA = await waitForFile(markerA, 30_000) as Marker;
      if (resultA.ok !== true) {
        throw new Error("A marker: " + JSON.stringify(resultA) +
          " [A-stderr=" + JSON.stringify(stderrText.A.slice(0, 600)) + "]");
      }
      const watchdogAPid = resultA.ok === true ? resultA.watchdog_pid! : -1;
      const lockDeadline = Date.now() + 10_000;
      while (!existsSync(lockPath) && Date.now() < lockDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(lockPath)).toBe(true);
      expect(pidAlive(watchdogAPid)).toBe(true);

      // B: a NEW CLI/CP generation on the SAME run dir — must controlled-restart:
      // identity-verify A's watchdog, stop it, await exit, then start B's own.
      parentB = spawn(process.execPath,
        [driverScript, statePath, runDir, markerB, driverB, triggerPath, fencedMarker], env("restart"));
      parentB.stderr?.on("data", (d: Buffer) => { stderrText.B += d.toString("utf8"); });
      resultB = await waitForFile(markerB, 60_000) as Marker;
      if (resultB.ok !== true) {
        throw new Error("B marker: " + JSON.stringify(resultB));
      }
      const watchdogBPid = resultB.ok === true ? resultB.watchdog_pid! : -1;

      // The controlled stop COMPLETED before the replacement went READY:
      // B's start() awaits the verified holder exit, and A's SIGTERM handler
      // writes this receipt before exiting. Reason controlled-stop with a
      // verified kill proves the drain fenced A's victim unconditionally
      // (the CP was still alive and admitting). POSIX only: Windows
      // TerminateProcess cannot run the JS SIGTERM handler, so the
      // replacement's startup barrier owns the leftover there.
      if (process.platform !== "win32") {
        const receiptA = JSON.parse(readFileSync(join(runDir, "v06-ssh-watchdog-receipt.json"), "utf8")) as {
          reason: string; verified_kills: number; unconfirmed: number; remaining_bound: number;
          units: Array<{ unit: string; grant_id: string; outcome: string; verified: boolean }>;
        };
        expect(receiptA).toMatchObject({
          reason: "controlled-stop", verified_kills: 1, unconfirmed: 0, remaining_bound: 0,
        });
        expect(receiptA.units).toEqual([
          { unit: VICTIM, grant_id: "grant-a", outcome: "FENCED", verified: true },
        ]);
      }

      // A's watchdog was stopped BEFORE B's replacement started (B's start()
      // awaits the verified stop before forking) — the old pid is gone and
      // the live watchdog pid changed to B's.
      expect(pidGone(watchdogAPid)).toBe(true);
      expect(watchdogBPid).not.toBe(watchdogAPid);
      expect(pidAlive(watchdogBPid)).toBe(true);

      // Exactly one live watchdog and no duplicate lock: the lock records
      // B's watchdog as the single holder (read before B exits).
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number };
      expect(lock.pid).toBe(watchdogBPid);

      // Fence/currentness continuity: the replacement watchdog still fences
      // through fresh CP currentness (victim2 BOUND after restart, then
      // FENCED on revoke); the bystander was never touched.
      writeFileSync(triggerPath, "{}");
      const fenced = await waitForFile(fencedMarker, 30_000) as {
        ok: boolean;
        outcomes: Array<{ unit: string; state: string }>;
      };
      expect(fenced.ok).toBe(true);
      expect(fenced.outcomes).toEqual([
        { unit: "runx-ssh@victim2.service", grant_id: "grant-a", state: "FENCED" },
      ]);
      const state = JSON.parse(readFileSync(statePath, "utf8")) as {
        units: Record<string, { alive: boolean }>;
      };
      expect(state.units["runx-ssh@victim2.service"]?.alive).toBe(false);
      expect(state.units[BYSTANDER]?.alive).toBe(true);
      // POSIX: A's child handled the controlled stop (SIGTERM) and fenced
      // its own victim before exiting. Windows cannot run the handler — the
      // replacement's startup barrier owns that leftover there.
      if (process.platform !== "win32") {
        expect(state.units[VICTIM]?.alive).toBe(false);
      }
      // Exactly one watchdog remains alive after B exits.
      await new Promise((r) => setTimeout(r, 2500));
      expect(pidGone(watchdogBPid)).toBe(true);
      expect(pidGone(watchdogAPid)).toBe(true);
    } catch (err) {
      const aAlive = markerPidAlive(markerA);
      const bAlive = markerPidAlive(markerB);
      const markerDump = JSON.stringify({
        A: existsSync(markerA) ? readFileSync(markerA, "utf8") : "absent",
        B: existsSync(markerB) ? readFileSync(markerB, "utf8") : "absent",
      });
      throw new Error(`${err instanceof Error ? err.message : String(err)}` +
        ` [A-wd-alive=${aAlive} B-wd-alive=${bAlive}` +
        ` markers=${markerDump}` +
        ` A-stderr=${JSON.stringify(stderrText.A.slice(0, 400))}` +
        ` B-stderr=${JSON.stringify(stderrText.B.slice(0, 400))}]`);
    } finally {
      for (const p of [parentA, parentB]) {
        if (p != null && p.exitCode == null && p.pid != null && pidAlive(p.pid)) p.kill("SIGKILL");
      }
      if (resultA?.ok === true && resultB?.ok === true) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    }, 120_000);

  it("cross-process concurrent restart: two parents stop the same old holder, exactly ONE live watchdog survives (no blind lock deletion)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-wd-xrestart-"));
    const statePath = join(dir, "units.json");
    writeFileSync(statePath, JSON.stringify({ units: {
      [VICTIM]: { alive: true, invocation_id: "a".repeat(32) },
    } }));
    const runDir = join(dir, "run");
    const markerO = join(dir, "marker-o.json");
    const markerA = join(dir, "marker-a.json");
    const markerB = join(dir, "marker-b.json");
    const driverO = join(dir, "driver-o.mjs");
    const driverA = join(dir, "driver-a.mjs");
    const driverB = join(dir, "driver-b.mjs");
    const lockPath = join(runDir, "v06-ssh-watchdog.lock");
    const env = (mode: string) => ({
      stdio: ["ignore", "pipe", "pipe"] as ("ignore" | "pipe")[],
      env: { ...process.env, WATCHDOG_DRIVER_MODE: mode },
    });
    const parents: ChildProcess[] = [];
    let winnerPid = -1;
    try {
      // Old generation owns the run dir (watchdog holds the lock, victim
      // bound). It stays ALIVE: both new parents must controlled-stop the
      // SAME holder — the cross-process race under test.
      const parentO = spawn(process.execPath,
        [driverScript, statePath, runDir, markerO, driverO], env("bind"));
      parents.push(parentO);
      const startedO = await waitForFile(markerO, 30_000) as Marker;
      expect(startedO.ok).toBe(true);
      if (startedO.ok !== true) throw new Error("unreachable");
      const pidO = startedO.watchdog_pid!;

      // Two INDEPENDENT parent processes race the restart simultaneously.
      const parentA = spawn(process.execPath,
        [driverScript, statePath, runDir, markerA, driverA], env("start-only"));
      const parentB = spawn(process.execPath,
        [driverScript, statePath, runDir, markerB, driverB], env("start-only"));
      parents.push(parentA, parentB);
      const [a, b] = (await Promise.all([
        waitForFile(markerA, 60_000), waitForFile(markerB, 60_000),
      ])) as [Marker, Marker];

      // Exactly one parent got READY; the other was refused by the child's
      // single-instance lock (start BLOCKED, marker ok:false).
      const okMarkers = [a, b].filter((m) => m.ok === true);
      expect(okMarkers).toHaveLength(1);
      const winner = okMarkers[0]!;
      winnerPid = winner.watchdog_pid!;
      expect(winnerPid).toBeGreaterThan(0);

      // The old holder was stopped; exactly one live watchdog remains.
      expect(pidGone(pidO)).toBe(true);
      expect(pidAlive(winnerPid)).toBe(true);
      const liveWatchdogs = [a, b]
        .map((m) => (m.ok === true ? m.watchdog_pid! : -1))
        .filter((p) => p > 0 && pidAlive(p));
      expect(liveWatchdogs).toEqual([winnerPid]);
      // The lock records exactly the winner — nobody deleted a live
      // replacement's lock.
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { pid: number };
      expect(lock.pid).toBe(winnerPid);
      // The race has settled: still exactly one live watchdog.
      await new Promise((r) => setTimeout(r, 1_000));
      expect(pidAlive(winnerPid)).toBe(true);
      expect([a, b]
        .map((m) => (m.ok === true ? m.watchdog_pid! : -1))
        .filter((p) => p > 0 && pidAlive(p))).toEqual([winnerPid]);
    } finally {
      for (const p of parents) {
        if (p.exitCode == null && p.pid != null && pidAlive(p.pid)) p.kill("SIGKILL");
      }
      if (winnerPid > 0 && pidAlive(winnerPid)) {
        try { process.kill(winnerPid, "SIGKILL"); } catch { /* gone */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

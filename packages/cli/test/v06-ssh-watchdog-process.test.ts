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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const driverScript = fileURLToPath(new URL("./fixtures/v06-ssh-watchdog/parent-driver.mjs", import.meta.url));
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

  it("refuses a second watchdog for the same run dir while the first is alive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "runx-wd-single-"));
    const statePath = join(dir, "units.json");
    writeFileSync(statePath, JSON.stringify({ units: {} }));
    const runDir = join(dir, "run");
    const markerA = join(dir, "marker-a.json");
    const markerB = join(dir, "marker-b.json");
    const driverA = join(dir, "driver-a.mjs");
    const driverB = join(dir, "driver-b.mjs");

    const parentA = spawn(process.execPath, [driverScript, statePath, runDir, markerA, driverA], {
      stdio: "ignore",
      env: { ...process.env, WATCHDOG_DRIVER_BIND_ONLY: "0" },
    });
    const parentB = spawn(process.execPath, [driverScript, statePath, runDir, markerB, driverB], {
      stdio: "ignore",
      env: { ...process.env, WATCHDOG_DRIVER_BIND_ONLY: "0" },
    });
    try {
      // Both start concurrently for the SAME run dir: exactly one wins the
      // single-instance lock, the loser is refused with the exact reason.
      const firstMarker = await waitForFile(markerA, 30_000) as Marker;
      const secondMarker = await waitForFile(markerB, 30_000) as Marker;
      const outcomes = [firstMarker, secondMarker];
      const winners = outcomes.filter((m) => m.ok === true);
      const losers = outcomes.filter((m) => m.ok === false);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0]?.reason).toContain("already running");
    } finally {
      for (const p of [parentA, parentB]) {
        if (p.exitCode == null && p.pid != null && pidAlive(p.pid)) p.kill("SIGKILL");
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

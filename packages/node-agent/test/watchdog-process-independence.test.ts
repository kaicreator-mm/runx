/**
 * T08 F-D03 THE process-independence proof (real processes, no simulation):
 *
 *   1. a real AGENT process (fixtures/watchdog-agent-fixture.ts) starts the
 *      GateWatchdogService, which spawns a real independent watchdog child
 *      (node watchdog-child.ts), hands off the gated binding, and keeps the
 *      enforcement heartbeat fresh like the gate monitor does;
 *   2. the test SIGKILLs the agent process (SIGKILL-class, not a monitor-
 *      function failure);
 *   3. the watchdog child is observed STILL ALIVE;
 *   4. with the heartbeat going stale (nothing refreshes it any more), the
 *      child performs a VERIFIED cut on the gated workload and records the
 *      receipt — all by itself.
 *
 * The cut executor here is the isolated file-backed fixture stand-in for the
 * privileged nft/netns ladder (dev machines have neither); the sweep ladder,
 * receipt semantics, heartbeat reading, generation handoff and process
 * independence are the real ones. This fixture is NOT a real E3 tuple and is
 * never claimed as one.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GateWatchdogService } from "../src/supervisor/index.ts";

const UPTIME_START = "1000.00";

async function waitForFile<T>(file: string, parse: (text: string) => T, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return parse(await readFile(file, "utf8"));
    } catch {
      /* not there yet */
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Retry the aliveness probe so a slow job-object/console edge cannot flake. */
async function eventuallyAlive(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (alive(pid)) return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

function killTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", shell: false }).on("error", () => undefined);
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    /* already gone */
  }
}

describe("F-D03 acceptance: watchdog survives agent SIGKILL and completes the verified cut", () => {
  it("agent process SIGKILLed → watchdog process alive → stale heartbeat → verified cut receipt", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ecf-watchdog-kill-"));
    const runDir = path.join(root, "run");
    const linksDir = path.join(root, "links");
    const heartbeatPath = path.join(root, "heartbeat");
    const uptimeFile = path.join(root, "uptime");
    await mkdir(runDir, { recursive: true });
    await mkdir(linksDir, { recursive: true });
    await writeFile(path.join(linksDir, "veth-x"), "gated-link");
    await writeFile(uptimeFile, UPTIME_START);
    await writeFile(heartbeatPath, UPTIME_START);

    const agentFixture = fileURLToPath(new URL("./fixtures/watchdog-agent-fixture.ts", import.meta.url));
    let agent: ChildProcess | null = spawn(
      process.execPath,
      [agentFixture, runDir, heartbeatPath, uptimeFile, linksDir],
      { stdio: ["ignore", "pipe", "pipe"], shell: false },
    );
    let agentStdout = "";
    agent.stdout?.setEncoding("utf8");
    agent.stdout?.on("data", (d: unknown) => {
      agentStdout += String(d);
    });
    let agentStderr = "";
    agent.stderr?.setEncoding("utf8");
    agent.stderr?.on("data", (d: unknown) => {
      agentStderr += String(d);
    });

    try {
      // 1. the agent becomes ready only after handoff was acked by the child.
      await waitForFile(path.join(runDir, "ack.json"), (t) => JSON.parse(t) as { generation: number }, 20_000, "watchdog ack");
      const readyLine = await (async () => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const match = /AGENT_READY watchdog_pid=(\d+)/.exec(agentStdout);
          if (match) return match;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`agent never became ready. stdout=${agentStdout} stderr=${agentStderr}`);
      })();
      const watchdogPid = Number.parseInt(readyLine[1] ?? "", 10);
      expect(watchdogPid).toBeGreaterThan(0);
      expect(watchdogPid).not.toBe(agent.pid);
      const agentPid = agent.pid!;
      expect(alive(watchdogPid)).toBe(true);

      // 2. SIGKILL the agent — the SIGKILL-class kill, not a simulated
      //    monitor-function failure.
      agent.kill("SIGKILL");
      await new Promise<void>((resolve) => {
        const current = agent;
        if (current == null) return resolve();
        current.once("exit", () => resolve());
        setTimeout(() => resolve(), 5_000);
      });
      expect(alive(agentPid)).toBe(false);
      agent = null;

      // 3. the independent watchdog is STILL ALIVE.
      expect(await eventuallyAlive(watchdogPid, 3_000)).toBe(true);

      // 4. the heartbeat goes stale (the agent was its only refresher) and the
      //    watchdog cuts the gated workload BY ITSELF, verified, with receipt.
      await writeFile(uptimeFile, "1003.00"); // 3s > 500ms stale threshold
      const receipt = await waitForFile(
        path.join(runDir, "receipts", "job-x.json"),
        (t) => JSON.parse(t) as { jobId: string; method: string; verified: boolean; attempts: number; reason: string },
        8_000,
        "post-SIGKILL verified cut receipt",
      );
      expect(receipt.jobId).toBe("job-x");
      expect(receipt.method).toBe("deleted");
      expect(receipt.verified).toBe(true);
      // The gated link is verifiably absent — the cut was verified, not
      // fire-and-forget.
      await expect(readFile(path.join(linksDir, "veth-x"))).rejects.toThrow();
      await expect(readFile(path.join(linksDir, "veth-x.cut"))).resolves.toBeTruthy();

      // The watchdog keeps running after the cut (it is still on duty).
      expect(await eventuallyAlive(watchdogPid, 1_000)).toBe(true);

      // Kill the watchdog from the test via the same service seam the
      // supervisor owns — proving the service can stop an adopted child.
      const svc = new GateWatchdogService({
        runDir,
        heartbeatPath,
        staleThresholdMs: 500,
        pollMs: 60,
        extraArgs: ["--uptime-file", uptimeFile, "--fixture-links", linksDir],
        warn: () => {},
      });
      await svc.start(); // adopts the LIVE child (never spawns a second one)
      expect(svc.pid).toBe(watchdogPid);
      await svc.stop();
      expect(alive(watchdogPid)).toBe(false);
    } finally {
      if (agent != null && agent.exitCode === null) killTree(agent.pid!);
      // Never leak the independent watchdog into the next test run.
      try {
        const health = JSON.parse(await readFile(path.join(runDir, "health.json"), "utf8")) as { pid: number };
        if (alive(health.pid)) killTree(health.pid);
      } catch {
        /* nothing to clean */
      }
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  }, 60_000);
});

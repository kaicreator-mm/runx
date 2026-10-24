/**
 * T08 F-D03: the gate watchdog runs as an INDEPENDENT OS process. The
 * supervisor-owned GateWatchdogService spawns a real `node watchdog-child.ts`
 * process, owns its start/stop/health and the binding handoff (generation
 * file + ack — no silent untracked bindings), and the child performs VERIFIED
 * cuts when the heartbeat goes stale (fixture cut backend: no privileged
 * nft/netns on dev machines — the cut ladder and receipt semantics are the
 * real ones, the executor is a file-backed stand-in; this is NOT a real E3
 * tuple and is never claimed as one).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EcfError } from "@ecf/contracts";
import { GateWatchdogService } from "../src/supervisor/index.ts";

interface Fixture {
  runDir: string;
  heartbeatPath: string;
  uptimeFile: string;
  linksDir: string;
  cleanup: () => Promise<void>;
}

async function makeFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), "ecf-watchdog-svc-"));
  const runDir = path.join(root, "run");
  const linksDir = path.join(root, "links");
  await mkdir(runDir, { recursive: true });
  await mkdir(linksDir, { recursive: true });
  const heartbeatPath = path.join(root, "heartbeat");
  const uptimeFile = path.join(root, "uptime");
  await writeFile(heartbeatPath, "1000.00");
  await writeFile(uptimeFile, "1000.00");
  return {
    runDir,
    heartbeatPath,
    uptimeFile,
    linksDir,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

function makeService(fx: Fixture, overrides: Record<string, unknown> = {}): GateWatchdogService {
  return new GateWatchdogService({
    runDir: fx.runDir,
    heartbeatPath: fx.heartbeatPath,
    staleThresholdMs: 500,
    pollMs: 60,
    startTimeoutMs: 15_000,
    ackTimeoutMs: 5_000,
    extraArgs: ["--uptime-file", fx.uptimeFile, "--fixture-links", fx.linksDir],
    warn: () => {},
    ...overrides,
  });
}

async function waitUntil<T>(probe: () => Promise<T | null>, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("GateWatchdogService (independent OS process)", () => {
  it("start() spawns a real child process, health is observable, stop() terminates it", async () => {
    const fx = await makeFixture();
    const svc = makeService(fx);
    try {
      await svc.start();
      expect(svc.pid).toBeGreaterThan(0);
      expect(alive(svc.pid!)).toBe(true);
      // The child wrote its own health record with its real pid.
      const health = JSON.parse(await readFile(path.join(fx.runDir, "health.json"), "utf8")) as { pid: number };
      expect(health.pid).toBe(svc.pid);
      await svc.checkHealth();
      await svc.stop();
      expect(alive(svc.pid!)).toBe(false);
      await expect(svc.checkHealth()).rejects.toBeInstanceOf(EcfError);
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);

  it("binding handoff is generation-acked by the child process (no silent untracked bindings)", async () => {
    const fx = await makeFixture();
    const svc = makeService(fx);
    try {
      await svc.start();
      await svc.handoff({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" });
      const ack = JSON.parse(await readFile(path.join(fx.runDir, "ack.json"), "utf8")) as { generation: number };
      expect(ack.generation).toBe(1);
      const bindings = JSON.parse(await readFile(path.join(fx.runDir, "bindings.json"), "utf8")) as {
        generation: number;
        jobs: Array<{ jobId: string; vethHost: string }>;
      };
      expect(bindings.generation).toBe(1);
      expect(bindings.jobs).toEqual([{ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" }]);
      await svc.release("job-x");
      const after = JSON.parse(await readFile(path.join(fx.runDir, "bindings.json"), "utf8")) as { generation: number; jobs: unknown[] };
      expect(after.generation).toBe(2);
      expect(after.jobs).toEqual([]);
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);

  it("handoff to a DEAD child fails closed with a typed error (never a silent untracked binding)", async () => {
    const fx = await makeFixture();
    const svc = makeService(fx, { ackTimeoutMs: 1_500 });
    try {
      await svc.start();
      const pid = svc.pid!;
      killPid(pid);
      await new Promise((r) => setTimeout(r, 300));
      await expect(svc.handoff({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" })).rejects.toBeInstanceOf(EcfError);
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);

  it("stale heartbeat → the child performs a VERIFIED cut and records a receipt (fixture cut backend)", async () => {
    const fx = await makeFixture();
    const svc = makeService(fx);
    try {
      await writeFile(path.join(fx.linksDir, "veth-x"), "link");
      await svc.start();
      await svc.handoff({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" });
      await svc.checkHealth();

      // The agent stops refreshing the heartbeat; the monotonic clock advances
      // past the stale threshold → the independent child cuts by itself.
      await writeFile(fx.uptimeFile, "1002.00");
      const receipt = await waitUntil(async () => {
        try {
          return JSON.parse(await readFile(path.join(fx.runDir, "receipts", "job-x.json"), "utf8")) as {
            method: string;
            verified: boolean;
            attempts: number;
          };
        } catch {
          return null;
        }
      }, 6_000, "verified cut receipt");
      expect(receipt.method).toBe("deleted");
      expect(receipt.verified).toBe(true);
      // The fixture link is verifiably absent (the verified-cut ladder ran).
      await expect(readFile(path.join(fx.linksDir, "veth-x"))).rejects.toThrow();
      await expect(readFile(path.join(fx.linksDir, "veth-x.cut"))).resolves.toBeTruthy();
      // A fresh heartbeat ends the episode; the child is still healthy.
      await svc.checkHealth();
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);

  it("fresh heartbeat → no cut, no receipt (the child stays quiet)", async () => {
    const fx = await makeFixture();
    const svc = makeService(fx);
    try {
      await writeFile(path.join(fx.linksDir, "veth-x"), "link");
      await svc.start();
      await svc.handoff({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" });
      // advance BOTH the clock and the heartbeat: age stays fresh
      await writeFile(fx.uptimeFile, "1001.00");
      await writeFile(fx.heartbeatPath, "1000.90");
      await new Promise((r) => setTimeout(r, 700));
      await expect(readFile(path.join(fx.runDir, "receipts", "job-x.json"))).rejects.toThrow();
      await expect(readFile(path.join(fx.linksDir, "veth-x"))).resolves.toBeTruthy();
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid: number): void {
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

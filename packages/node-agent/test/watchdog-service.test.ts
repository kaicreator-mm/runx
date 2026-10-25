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
  root: string;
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
    root,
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
      // M3 write order: persist the heartbeat FIRST, then advance the clock —
      // advancing the clock first would leave a window where the fixture
      // itself presents an age above the threshold (an artificial cut trigger).
      await writeFile(fx.heartbeatPath, "1000.90");
      await writeFile(fx.uptimeFile, "1001.00");
      await new Promise((r) => setTimeout(r, 700));
      await expect(readFile(path.join(fx.runDir, "receipts", "job-x.json"))).rejects.toThrow();
      await expect(readFile(path.join(fx.linksDir, "veth-x"))).resolves.toBeTruthy();
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Review round 3 (M3): stale-confirmation. One torn/unparsable heartbeat read
// must NEVER cut healthy workloads; a sweep only fires after TWO consecutive
// stale/over-threshold determinations across polls (bounded read retries
// inside each determination), and a genuinely dead agent still cuts.
// ---------------------------------------------------------------------------

describe("watchdog stale confirmation (M3)", () => {
  it("transient garbage/partial heartbeat content never causes a cut", async () => {
    const fx = await makeFixture();
    const svc = makeService(fx);
    try {
      await writeFile(path.join(fx.linksDir, "veth-x"), "link");
      await svc.start();
      await svc.handoff({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" });
      // Torn-writer simulation: each garbage/partial episode lasts <1 poll
      // (~25ms) and is followed by a fresh valid heartbeat, so at most ONE
      // stale determination ever accumulates (confirmation needs two across
      // polls) — exactly the transient tearing a real writer produces.
      for (const garbage of ["", "1000.", "garbage", "10"]) {
        await writeFile(fx.heartbeatPath, garbage);
        await new Promise((r) => setTimeout(r, 25));
        await writeFile(fx.heartbeatPath, "1000.00"); // fresh again (uptime stays 1000.00)
        await new Promise((r) => setTimeout(r, 150));
      }
      await new Promise((r) => setTimeout(r, 1_000));
      await expect(readFile(path.join(fx.runDir, "receipts", "job-x.json"))).rejects.toThrow();
      await expect(readFile(path.join(fx.linksDir, "veth-x"))).resolves.toBeTruthy();
      await svc.checkHealth();
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);

  it("a persistent stale heartbeat still cuts after the bounded confirmation", async () => {
    const fx = await makeFixture();
    const svc = makeService(fx);
    try {
      await writeFile(path.join(fx.linksDir, "veth-x"), "link");
      await svc.start();
      await svc.handoff({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" });
      // The agent is gone: the heartbeat never refreshes and the clock runs
      // past the threshold. Two consecutive stale determinations → cut.
      await writeFile(fx.uptimeFile, "1002.00");
      const receipt = await waitUntil(async () => {
        try {
          return JSON.parse(await readFile(path.join(fx.runDir, "receipts", "job-x.json"), "utf8")) as {
            method: string;
            verified: boolean;
          };
        } catch {
          return null;
        }
      }, 6_000, "confirmed stale cut receipt");
      expect(receipt.method).toBe("deleted");
      expect(receipt.verified).toBe(true);
      await expect(readFile(path.join(fx.linksDir, "veth-x"))).rejects.toThrow();
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Review-fix regressions: generation continuity on adopt, and ack records
// that can NEVER falsely acknowledge a handoff (exact pid + fresh + written
// at/after the publish + not stopping).
// ---------------------------------------------------------------------------

describe("watchdog restart/ack correctness (review fix)", () => {
  it("an adopted child at generation N receives generation N+1 and ACTUALLY adopts the new binding", async () => {
    const fx = await makeFixture();
    try {
      await writeFile(path.join(fx.linksDir, "veth-y"), "link");
      // First incarnation: handoff job-x → generation 1, child acks.
      const first = makeService(fx);
      await first.start();
      const childPid = first.pid!;
      await first.handoff({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" });
      const health1 = JSON.parse(await readFile(path.join(fx.runDir, "health.json"), "utf8")) as { generation: number };
      expect(health1.generation).toBe(1);

      // Second incarnation (agent restart): adopts the SAME live child —
      // and its next publish must be generation 2 (never reset to 1).
      const second = makeService(fx);
      await second.start();
      expect(second.pid).toBe(childPid);
      await second.handoff({ jobId: "job-y", netnsName: "ns-y", vethHost: "veth-y" });
      const bindings = JSON.parse(await readFile(path.join(fx.runDir, "bindings.json"), "utf8")) as { generation: number; jobs: Array<{ jobId: string }> };
      expect(bindings.generation).toBe(2);
      const ack = JSON.parse(await readFile(path.join(fx.runDir, "ack.json"), "utf8")) as { generation: number };
      expect(ack.generation).toBe(2);

      // Actual adoption proof: with the heartbeat stale, the adopted child
      // cuts the NEW binding (job-y) by itself — a falsely-acked handoff
      // would leave no receipt.
      await writeFile(fx.uptimeFile, "1002.00");
      const receipt = await waitUntil(async () => {
        try {
          return JSON.parse(await readFile(path.join(fx.runDir, "receipts", "job-y.json"), "utf8")) as { method: string; verified: boolean };
        } catch {
          return null;
        }
      }, 6_000, "post-adopt verified cut receipt for job-y");
      expect(receipt.method).toBe("deleted");
      expect(receipt.verified).toBe(true);
      await expect(readFile(path.join(fx.linksDir, "veth-y"))).rejects.toThrow();

      await second.stop();
      await first.stop().catch(() => undefined);
    } finally {
      await fx.cleanup();
    }
  }, 40_000);

  it("a forged FRESH health record from the WRONG PID can never acknowledge a handoff", async () => {
    const fx = await makeFixture();
    const svc = makeService(fx, { ackTimeoutMs: 1_500 });
    try {
      await svc.start();
      const childPid = svc.pid!;
      await svc.handoff({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" });
      killPid(childPid);
      await new Promise((r) => setTimeout(r, 300));
      // Forged: fresh `at`, generation equal to the NEXT publish — but from
      // an unrelated live process. It must never satisfy awaitAck.
      await writeFile(
        path.join(fx.runDir, "health.json"),
        JSON.stringify({ pid: process.pid, generation: 2, at: new Date().toISOString() }),
      );
      await expect(svc.handoff({ jobId: "job-y", netnsName: "ns-y", vethHost: "veth-y" })).rejects.toThrow(/GATE_WATCHDOG_HANDOFF_UNACKED/);
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);

  it("a STALE health record (predating the publish) can never acknowledge a handoff", async () => {
    const fx = await makeFixture();
    const svc = makeService(fx, { ackTimeoutMs: 1_500 });
    try {
      await svc.start();
      const childPid = svc.pid!;
      await svc.handoff({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" });
      killPid(childPid);
      await new Promise((r) => setTimeout(r, 300));
      // Forged: exact child pid and an (absurdly) high generation, but `at`
      // sits two minutes in the past — before any future publish. It must
      // never satisfy awaitAck.
      await writeFile(
        path.join(fx.runDir, "health.json"),
        JSON.stringify({ pid: childPid, generation: 99, at: new Date(Date.now() - 120_000).toISOString() }),
      );
      await expect(svc.handoff({ jobId: "job-z", netnsName: "ns-z", vethHost: "veth-z" })).rejects.toThrow(/GATE_WATCHDOG_HANDOFF_UNACKED/);
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);

  it("checkHealth fails closed when the health record is from another process", async () => {
    const fx = await makeFixture();
    // Slow poll so the real child does not immediately overwrite the forged record.
    const svc = makeService(fx, { pollMs: 5_000 });
    try {
      await svc.start();
      await writeFile(
        path.join(fx.runDir, "health.json"),
        JSON.stringify({ pid: process.pid, generation: 9, at: new Date().toISOString() }),
      );
      await expect(svc.checkHealth()).rejects.toThrow(/not the supervised child/);
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);

  it("never adopts a child whose health says stopping (spawns a fresh one)", async () => {
    const fx = await makeFixture();
    // Slow poll so the stopping marker survives until the second start().
    const first = makeService(fx, { pollMs: 5_000 });
    try {
      await first.start();
      const oldPid = first.pid!;
      const health = JSON.parse(await readFile(path.join(fx.runDir, "health.json"), "utf8")) as Record<string, unknown>;
      await writeFile(path.join(fx.runDir, "health.json"), JSON.stringify({ ...health, state: "stopping" }));
      const second = makeService(fx, { pollMs: 5_000 });
      try {
        await second.start();
        expect(second.pid).toBeGreaterThan(0);
        expect(second.pid).not.toBe(oldPid);
        expect(alive(oldPid)).toBe(true); // the draining child was left alone
      } finally {
        await second.stop().catch(() => undefined);
        killPid(oldPid); // the draining child is intentionally left unadopted — reap it
      }
    } finally {
      await fx.cleanup();
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------
// Review round 2 (M1): atomic health/ack publishes + tolerant readers.
// ---------------------------------------------------------------------------

describe("watchdog state-file races under parallel load (M1)", () => {
  it("torn-read stress: parallel readers never observe torn writes and checkHealth never spuriously fails", async () => {
    const fx = await makeFixture();
    // 20ms poll ⇒ the child rewrites health.json ~50x/s while we hammer it.
    const svc = makeService(fx, { pollMs: 20 });
    try {
      await svc.start();
      await svc.handoff({ jobId: "job-x", netnsName: "ns-x", vethHost: "veth-x" });
      const healthPath = path.join(fx.runDir, "health.json");
      const ackPath = path.join(fx.runDir, "ack.json");
      const deadline = Date.now() + 1_500;
      const errors: unknown[] = [];
      let healthReads = 0;
      let ackReads = 0;
      let healthChecks = 0;
      const reader = (file: string, onRead: () => void, everyMs: number): Promise<void> =>
        (async () => {
          while (Date.now() < deadline) {
            try {
              JSON.parse(await readFile(file, "utf8"));
              onRead();
            } catch (err) {
              errors.push(err);
            }
            await new Promise((r) => setTimeout(r, everyMs));
          }
        })();
      await Promise.all([
        reader(healthPath, () => { healthReads += 1; }, 2),
        reader(ackPath, () => { ackReads += 1; }, 3),
        (async () => {
          while (Date.now() < deadline) {
            try {
              await svc.checkHealth();
              healthChecks += 1;
            } catch (err) {
              errors.push(err);
            }
            await new Promise((r) => setTimeout(r, 2));
          }
        })(),
      ]);
      expect(errors).toEqual([]);
      expect(healthReads).toBeGreaterThan(50);
      expect(ackReads).toBeGreaterThan(20);
      expect(healthChecks).toBeGreaterThan(10);
    } finally {
      await svc.stop().catch(() => undefined);
      await fx.cleanup();
    }
  }, 30_000);

  it("a transient unreadable health record during the adoption probe adopts (never spawns a duplicate)", async () => {
    const fx = await makeFixture();
    try {
      const first = makeService(fx);
      await first.start();
      const childPid = first.pid!;
      // Two consecutive transient read misses (rename window under load), then
      // the real record: the adoption probe must retry, not spawn a second child.
      let flakyCalls = 0;
      const adopter = makeService(fx) as GateWatchdogService & { __readHealth?: () => Promise<unknown> };
      (adopter as unknown as { readHealth: () => Promise<unknown> }).readHealth = async () => {
        flakyCalls += 1;
        if (flakyCalls <= 2) return null;
        return (GateWatchdogService.prototype as unknown as { readHealth: () => Promise<unknown> }).readHealth.call(adopter);
      };
      await adopter.start();
      expect(flakyCalls).toBeGreaterThanOrEqual(3);
      expect(adopter.pid).toBe(childPid);
      await adopter.stop();
      await first.stop().catch(() => undefined);
    } finally {
      await fx.cleanup();
    }
  }, 30_000);

  it("parallel service instances under health-write load ALL adopt the same child (no duplicate watchdogs)", async () => {
    const fx = await makeFixture();
    try {
      const first = makeService(fx, { pollMs: 20 });
      await first.start();
      const childPid = first.pid!;
      const adopters = Array.from({ length: 4 }, () => makeService(fx, { pollMs: 20 }));
      await Promise.all(adopters.map((s) => s.start()));
      for (const adopter of adopters) expect(adopter.pid).toBe(childPid);
      // One publish from an adopter acks through the SAME child.
      await adopters[0]?.handoff({ jobId: "job-k", netnsName: "ns-k", vethHost: "veth-k" });
      const ack = JSON.parse(await readFile(path.join(fx.runDir, "ack.json"), "utf8")) as { generation: number };
      expect(ack.generation).toBe(1);
      await Promise.all(adopters.map((s) => s.stop().catch(() => undefined)));
      await first.stop().catch(() => undefined);
    } finally {
      await fx.cleanup();
    }
  }, 40_000);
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

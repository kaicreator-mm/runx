/**
 * N002 F1 independent watchdog tests (F1-X7, node-local half): stale/missing
 * heartbeat triggers VERIFIED cuts for every live job — veth-absence trusted
 * only after verification, kill-switch block only when verified live, and an
 * unverified cut STAYS LISTED (retried next sweep). The watchdog runs on the
 * same node monotonic clock as the gate heartbeat and survives agent death
 * when supervised as a node-local process (process supervision is the I001
 * image seam — consumed downstream, honestly not proven here).
 */
import { describe, expect, it } from "vitest";
import { NFT_COMMENT, jobGateNetnsName } from "../src/job-gate.ts";
import { startWatchdogLoop, watchdogJobsFromBindings, watchdogSweep } from "../src/gate-watchdog.ts";
import { ENFORCER, FakeKernel, IDENTITY, TOPOLOGY, compileFor, registriesSpec, syntheticLive } from "./helpers/fake-kernel.ts";

const NS = jobGateNetnsName(IDENTITY);

function kernelWithLiveGate(): FakeKernel {
  const kernel = new FakeKernel();
  kernel.uptimeMs = 100_000;
  kernel.netns.set(NS, { exists: true, rulesetInstalled: true, doc: syntheticLive(compileFor(registriesSpec())), jobAddr: "10.221.7.2/30", defaultRoute: "default via 10.221.7.1", resolvConf: null, jobVeth: "ecfj7" });
  kernel.hostLinks.add("ecfv7");
  return kernel;
}

const JOB = { jobId: IDENTITY.jobId, netnsName: NS, vethHost: "ecfv7" };

function deps(kernel: FakeKernel, overrides: Partial<Parameters<typeof watchdogSweep>[0]> = {}) {
  return {
    executor: kernel,
    heartbeatAgeMs: async (): Promise<number | "STALE"> => 100,
    staleThresholdMs: 2500,
    nowIso: () => "2026-10-01T00:00:00.000Z",
    nowMs: () => kernel.uptimeMs,
    jobs: [JOB],
    ...overrides,
  } as Parameters<typeof watchdogSweep>[0];
}

describe("watchdog sweep (F1-X7)", () => {
  it("fresh heartbeat: no trigger, no cuts", async () => {
    const kernel = kernelWithLiveGate();
    const sweep = await watchdogSweep(deps(kernel));
    expect(sweep.triggered).toBe(false);
    expect(sweep.cuts).toEqual([]);
    expect(kernel.hostLinks.has("ecfv7")).toBe(true);
  });

  it("stale heartbeat: veth deleted and VERIFIED absent", async () => {
    const kernel = kernelWithLiveGate();
    const sweep = await watchdogSweep(deps(kernel, { heartbeatAgeMs: async () => 2600 }));
    expect(sweep.triggered).toBe(true);
    expect(sweep.reason).toContain("2600ms");
    expect(sweep.cuts).toHaveLength(1);
    expect(sweep.cuts[0]?.method).toBe("deleted");
    expect(sweep.unverified).toEqual([]);
    expect(kernel.hostLinks.has("ecfv7")).toBe(false);
  });

  it("MISSING heartbeat (agent dead, STALE): cut everything", async () => {
    const kernel = kernelWithLiveGate();
    const sweep = await watchdogSweep(deps(kernel, { heartbeatAgeMs: async () => "STALE" }));
    expect(sweep.triggered).toBe(true);
    expect(sweep.cuts[0]?.method).toBe("deleted");
  });

  it("veth deletion keeps failing: kill-switch installed in BOTH chains and VERIFIED live (blocked)", async () => {
    const kernel = kernelWithLiveGate();
    const inner = kernel.exec.bind(kernel);
    kernel.exec = async (argv, opts) => {
      if (argv[1] === "link" && (argv[2] === "del" || argv[2] === "show")) {
        return argv[2] === "del"
          ? { code: 1, stdout: "", stderr: "device busy" }
          : { code: 0, stdout: "still here", stderr: "" };
      }
      return inner(argv, opts);
    };
    const sweep = await watchdogSweep(deps(kernel, { heartbeatAgeMs: async () => 2600 }));
    expect(sweep.cuts[0]?.method).toBe("blocked");
    expect(sweep.unverified).toEqual([]);
    const kill = (kernel.netns.get(NS)?.doc?.nftables ?? []).filter((i) => {
      const r = i.rule as { comment?: string } | undefined;
      return r?.comment === NFT_COMMENT.killSwitch;
    });
    const chains = new Set(kill.map((i) => (i.rule as { chain: string }).chain));
    expect(chains.has("output")).toBe(true);
    expect(chains.has("input")).toBe(true);
  });

  it("cut that CANNOT be verified stays unverified and is retried next sweep (never silent darkness)", async () => {
    const kernel = kernelWithLiveGate();
    const inner = kernel.exec.bind(kernel);
    let rulesetReadable = false; // first sweep: unreadable → cut unverified
    kernel.exec = async (argv, opts) => {
      if (argv[1] === "link" && (argv[2] === "del" || argv[2] === "show")) {
        return argv[2] === "del"
          ? { code: 1, stdout: "", stderr: "device busy" }
          : { code: 0, stdout: "still here", stderr: "" };
      }
      if (argv.includes("list") && argv.includes("ruleset") && !rulesetReadable) {
        return { code: 1, stdout: "", stderr: "nft unreadable" };
      }
      return inner(argv, opts);
    };
    const first = await watchdogSweep(deps(kernel, { heartbeatAgeMs: async () => 2600 }));
    expect(first.cuts[0]?.method).toBe("failed");
    expect(first.unverified).toEqual([IDENTITY.jobId]);
    // second sweep retries and, with the ruleset readable again, blocks verified
    rulesetReadable = true;
    const second = await watchdogSweep(deps(kernel, { heartbeatAgeMs: async () => 2600 }));
    expect(second.cuts[0]?.method).toBe("blocked");
    expect(second.unverified).toEqual([]);
  });

  it("multiple live jobs are ALL cut on a stale episode", async () => {
    const kernel = kernelWithLiveGate();
    const jobs = [
      JOB,
      { jobId: "job-2", netnsName: "ecf-j-job-2", vethHost: "ecfv8" },
      { jobId: "job-3", netnsName: "ecf-j-job-3", vethHost: "ecfv9" },
    ];
    const sweep = await watchdogSweep(deps(kernel, { jobs, heartbeatAgeMs: async () => 2900 }));
    expect(sweep.cuts.map((c) => c.jobId).sort()).toEqual(["job-2", "job-3", IDENTITY.jobId]);
    expect(sweep.cuts.every((c) => c.method === "deleted" || c.method === "blocked")).toBe(true);
  });
});

describe("watchdog loop + binding wiring", () => {
  it("watchdogJobsFromBindings selects only live (ready/installing) bindings", () => {
    const mk = (status: string) => ({
      jobId: `j-${status}`,
      leaseId: "l",
      epoch: 1,
      policyRevision: "r",
      enforcerId: "e",
      enforcerRevision: "v",
      boundAt: "t",
      status: status as "ready" | "installing" | "stale" | "failed",
      netnsName: `ns-${status}`,
      vethHost: `vh-${status}`,
      vethJob: "vj",
      jobAddrCidr: "10.0.0.2/30",
      jobGateway: "10.0.0.1",
    });
    const refs = watchdogJobsFromBindings([mk("ready"), mk("installing"), mk("stale"), mk("failed")]);
    expect(refs.map((r) => r.jobId).sort()).toEqual(["j-installing", "j-ready"]);
  });

  it("startWatchdogLoop polls, fires on staleness, and stops cleanly", async () => {
    const kernel = kernelWithLiveGate();
    let stale = false;
    const sweeps: unknown[] = [];
    const loop = startWatchdogLoop(
      deps(kernel, { heartbeatAgeMs: async () => (stale ? 2600 : 100) }),
      { pollMs: 10, onSweep: (s) => sweeps.push(s) },
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(sweeps).toHaveLength(0);
    stale = true;
    await new Promise((r) => setTimeout(r, 60));
    loop.stop();
    expect(sweeps.length).toBeGreaterThanOrEqual(1);
    expect(kernel.hostLinks.has("ecfv7")).toBe(false);
  });
});

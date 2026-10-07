/**
 * NET001 gate-watchdog holder-target tests: the INDEPENDENT watchdog cuts a
 * holder-target gate dark through the recorded namespace pid (nsenter argv)
 * while the legacy by-name shape stays byte-identical (the read-only legacy
 * watchdog suite pins that side). Scripted kernels only.
 */
import { describe, expect, it } from "vitest";
import {
  watchdogCutJob,
  watchdogJobRefForTarget,
  watchdogSweep,
  type WatchdogJobRef,
} from "../src/gate-watchdog.ts";
import type { GateExecOptions, GateExecResult, GateExecutor } from "../src/gate-runtime.ts";
import type { NetworkNamespaceTarget } from "../src/namespace-target.ts";
import { compileFor, registriesSpec, syntheticLive, ENFORCER, IDENTITY } from "./helpers/fake-kernel.ts";

const HOLDER_PID = 4321;
const TARGET: NetworkNamespaceTarget = {
  holderContainerId: "ctr-holder-1",
  namespacePid: HOLDER_PID,
  namespaceInode: 4026539999,
  owner: { kind: "job", jobId: IDENTITY.jobId, leaseId: IDENTITY.leaseId, epoch: IDENTITY.epoch },
};

/** Minimal executor: host veth model + nsenter kill-switch/readback into a scripted live doc. */
class WatchdogKernel implements GateExecutor {
  readonly log: string[][] = [];
  hostLinks = new Set<string>();
  liveDoc: { nftables: Array<Record<string, unknown>> } | null = null;
  vethDeleteFails = false;

  exec(argv: readonly string[], _opts: GateExecOptions = {}): Promise<GateExecResult> {
    this.log.push([...argv].map(String));
    if (argv[0] === "ip" && argv[1] === "link" && argv[2] === "del") {
      if (this.vethDeleteFails) return Promise.resolve({ code: 1, stdout: "", stderr: "device busy" });
      this.hostLinks.delete(String(argv[3]));
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }
    if (argv[0] === "ip" && argv[1] === "link" && argv[2] === "show") {
      return this.hostLinks.has(String(argv[3]))
        ? Promise.resolve({ code: 0, stdout: `3: ${String(argv[3])}: <UP>`, stderr: "" })
        : Promise.resolve({ code: 1, stdout: "", stderr: "does not exist" });
    }
    if (argv[0] === "nsenter" && argv[1] === "-t" && String(argv[2]) === String(HOLDER_PID) && argv[3] === "-n" && argv[4] === "nft") {
      if (argv[5] === "insert" && argv[6] === "rule") {
        if (this.liveDoc === null) return Promise.resolve({ code: 1, stdout: "", stderr: "no table" });
        const commentIdx = argv.lastIndexOf("comment");
        const comment = String(argv[commentIdx + 1] ?? "").replace(/^"(.*)"$/, "$1");
        this.liveDoc.nftables.unshift({
          rule: { family: "inet", table: "ecf_job", chain: String(argv[9]), handle: -1, comment, expr: [{ counter: {} }, { drop: null }] },
        });
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      if (argv[5] === "-j" && argv[6] === "list" && argv[7] === "ruleset") {
        if (this.liveDoc === null) return Promise.resolve({ code: 0, stdout: `{"nftables":[{"metainfo":{}}]}`, stderr: "" });
        return Promise.resolve({ code: 0, stdout: JSON.stringify(this.liveDoc), stderr: "" });
      }
    }
    return Promise.resolve({ code: 127, stdout: "", stderr: `unsupported ${argv.join(" ").slice(0, 40)}` });
  }
}

const DEPS = { deleteAttempts: 3, execTimeoutMs: 1_000, nowMs: () => 1000 };

describe("watchdogJobRefForTarget", () => {
  it("maps the compiled binding identity + the recorded namespace pid", () => {
    const binding = compileFor(registriesSpec()).binding;
    const ref = watchdogJobRefForTarget(binding, TARGET);
    expect(ref).toEqual({
      jobId: binding.jobId,
      netnsName: binding.netnsName,
      vethHost: binding.vethHost,
      netnsPid: HOLDER_PID,
    });
  });
});

describe("watchdogCutJob on a holder-target ref (N10 class)", () => {
  it("verified veth absence ⇒ deleted, with ZERO namespace entries", async () => {
    const kernel = new WatchdogKernel();
    const ref: WatchdogJobRef = { jobId: "job-1", netnsName: "ecf-j-job-1", vethHost: "ecfv1", netnsPid: HOLDER_PID };
    kernel.hostLinks.add("ecfv1");
    const cut = await watchdogCutJob({ executor: kernel, ...DEPS }, ref, 900, () => "2026-10-02T00:00:00.000Z");
    expect(cut.method).toBe("deleted");
    expect(cut.attempts).toBe(1);
    expect(kernel.log.filter((c) => c[0] === "nsenter")).toEqual([]);
  });

  it("veth survives ⇒ head-of-chain kill-switch installed + verified INSIDE the target via nsenter (blocked)", async () => {
    const kernel = new WatchdogKernel();
    kernel.hostLinks.add("ecfv1");
    kernel.vethDeleteFails = true;
    kernel.liveDoc = syntheticLive(compileFor(registriesSpec()));
    const ref: WatchdogJobRef = { jobId: "job-1", netnsName: "ecf-j-job-1", vethHost: "ecfv1", netnsPid: HOLDER_PID };
    const cut = await watchdogCutJob({ executor: kernel, ...DEPS }, ref, 900, () => "2026-10-02T00:00:00.000Z");
    expect(cut.method).toBe("blocked");
    // both kill-switch inserts AND the verification readback went by pid
    const nsenterNft = kernel.log.filter((c) => c[0] === "nsenter");
    expect(nsenterNft.length).toBe(3);
    for (const c of nsenterNft) {
      expect(c.slice(0, 5)).toEqual(["nsenter", "-t", String(HOLDER_PID), "-n", "nft"]);
    }
    expect(nsenterNft.filter((c) => c[5] === "insert")).toHaveLength(2);
    // the legacy by-name shape was NOT used
    expect(kernel.log.filter((c) => c[0] === "ip" && c[1] === "netns")).toEqual([]);
  });

  it("legacy ref (no netnsPid) keeps the byte-identical by-name argv", async () => {
    const kernel = new WatchdogKernel();
    kernel.hostLinks.add("ecfv1");
    kernel.vethDeleteFails = true;
    const ref: WatchdogJobRef = { jobId: "job-1", netnsName: "ecf-j-job-1", vethHost: "ecfv1" };
    const cut = await watchdogCutJob({ executor: kernel, ...DEPS }, ref, 900, () => "2026-10-02T00:00:00.000Z");
    expect(cut.method).toBe("failed"); // no live doc seeded — unreadable stays failed honestly
    const nsExec = kernel.log.filter((c) => c[0] === "ip" && c[1] === "netns");
    expect(nsExec.length).toBe(3);
    for (const c of nsExec) {
      expect(c.slice(0, 5)).toEqual(["ip", "netns", "exec", "ecf-j-job-1", "nft"]);
    }
    expect(kernel.log.filter((c) => c[0] === "nsenter")).toEqual([]);
  });
});

describe("watchdogSweep over holder-target refs", () => {
  it("stale heartbeat cuts every listed job verified dark", async () => {
    const kernel = new WatchdogKernel();
    kernel.hostLinks.add("ecfv1");
    const ref: WatchdogJobRef = { jobId: "job-1", netnsName: "ecf-j-job-1", vethHost: "ecfv1", netnsPid: HOLDER_PID };
    const sweep = await watchdogSweep({
      executor: kernel,
      heartbeatAgeMs: () => Promise.resolve("STALE"),
      staleThresholdMs: ENFORCER.heartbeatTimeoutMs,
      nowIso: () => "2026-10-02T00:00:00.000Z",
      nowMs: () => 1000,
      jobs: [ref],
    });
    expect(sweep.triggered).toBe(true);
    expect(sweep.unverified).toEqual([]);
    expect(sweep.cuts).toHaveLength(1);
    expect(sweep.cuts[0]?.method).toBe("deleted");
  });
});

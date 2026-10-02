/**
 * NET001 GateRuntime.prepareNamespaceTarget tests: the complete N001/N002
 * enforcement installed into a PRE-EXISTING trusted holder namespace (entered
 * by pid), with the legacy path byte-untouched (K4/K8 — the read-only legacy
 * suites pin that side).
 *
 * HolderKernel models a faithful kernel for a holder-shaped world: the holder
 * netns pre-exists (never created/deleted by the gate), nsenter argv is
 * translated to named-netns ops on the wrapped FakeKernel, the veth job end
 * is moved BY PID, and a successfully installed compiled ruleset reads back
 * as exactly the compiled readback spec (the FakeKernel contract). Real
 * netns/nft/Docker truth is the WSL tuple — these tests prove ORCHESTRATOR
 * LOGIC only.
 */
import { describe, expect, it } from "vitest";
import {
  GateRuntime,
  ecfJobTablePresent,
  type AdmittedGate,
  type GateExecOptions,
  type GateExecResult,
  type GateExecutor,
  type GateIntent,
  type GateRefusal,
  type GateRuntimeOptions,
} from "../src/gate-runtime.ts";
import { NFT_COMMENT } from "../src/job-gate.ts";
import type { NetworkNamespaceTarget } from "../src/namespace-target.ts";
import {
  ENFORCER,
  FakeKernel,
  IDENTITY,
  TOPOLOGY,
  compileFor,
  registriesSpec,
  syntheticLive,
  type FakeKernelOptions,
} from "./helpers/fake-kernel.ts";

// ---------------------------------------------------------------------------
// HolderKernel — FakeKernel wrapped for the holder-target shape
// ---------------------------------------------------------------------------

const HOLDER_NS = "holder-ns";
const HOLDER_PID = 4321;
const HOLDER_INODE = 4026539999;

const TARGET: NetworkNamespaceTarget = {
  holderContainerId: "ctr-holder-1",
  namespacePid: HOLDER_PID,
  namespaceInode: HOLDER_INODE,
  owner: { kind: "job", jobId: IDENTITY.jobId, leaseId: IDENTITY.leaseId, epoch: IDENTITY.epoch },
};

class HolderKernel implements GateExecutor {
  readonly inner: FakeKernel;
  alive = true;
  inode = HOLDER_INODE;
  /** When set, a successful ruleset install flips the observed inode (recreate seam). */
  flipInodeOnInstall: number | null = null;
  private faithful: { nftables: Array<Record<string, unknown>> } | null = null;

  constructor(opts: FakeKernelOptions = {}) {
    this.inner = new FakeKernel(opts);
    // The holder namespace PRE-EXISTS (created dark by the runtime adapter);
    // the gate never adds/deletes it.
    this.inner.seedNetns(HOLDER_NS);
  }

  /**
   * Raw argv log (what the ORCHESTRATOR issued: nsenter/by-pid shapes), kept
   * alongside the inner fake's own translated log.
   */
  readonly rawLog: string[][] = [];

  get execLog(): string[][] {
    return this.rawLog;
  }

  /** The doc a faithful kernel materializes on every successful `nft -f -`. */
  seedFaithfulDoc(doc: { nftables: Array<Record<string, unknown>> }): void {
    this.faithful = doc;
  }

  state() {
    return this.inner.netns.get(HOLDER_NS);
  }

  async exec(argv: readonly string[], opts: GateExecOptions = {}): Promise<GateExecResult> {
    this.rawLog.push([...argv].map(String));
    if (argv[0] === "nsenter" && argv[1] === "-t") {
      if (!this.alive || String(argv[2]) !== String(HOLDER_PID)) {
        return { code: 1, stdout: "", stderr: "nsenter: reassociate to namespace 'net' failed: No such process" };
      }
      const cmd = argv.slice(4).map(String); // skip "-n"
      // `nft delete table inet ecf_job` — the holder-path table flush.
      if (cmd[0] === "nft" && cmd[1] === "delete" && cmd[2] === "table") {
        const st = this.inner.netns.get(HOLDER_NS);
        if (st) {
          st.rulesetInstalled = false;
          st.doc = null;
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      const res = await this.inner.exec(["ip", "netns", "exec", HOLDER_NS, ...cmd], opts);
      if (res.code === 0 && cmd[0] === "nft" && cmd[1] === "-f") {
        // a faithful kernel materializes the compiled ruleset; the test
        // precomputed it (deterministic compile — the FakeKernel contract)
        if (this.faithful !== null) this.inner.setLiveDoc(HOLDER_NS, this.faithful);
        if (this.flipInodeOnInstall !== null) this.inode = this.flipInodeOnInstall;
      }
      return res;
    }
    if (argv[0] === "readlink") {
      const m = /^\/proc\/(\d+)\/ns\/net$/.exec(String(argv[1] ?? ""));
      if (m && this.alive && Number(m[1]) === HOLDER_PID) {
        return { code: 0, stdout: `net:[${this.inode}]\n`, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `readlink: ${String(argv[1])}: No such file or directory` };
    }
    // `ip link set <vj> netns <pid>` — the by-pid veth move.
    if (argv[0] === "ip" && argv[1] === "link" && argv[2] === "set" && argv[4] === "netns" && String(argv[5]) === String(HOLDER_PID)) {
      if (!this.alive) return { code: 1, stdout: "", stderr: "no such process" };
      return this.inner.exec(["ip", "link", "set", String(argv[3]), "netns", HOLDER_NS], opts);
    }
    return this.inner.exec(argv, opts);
  }
}

function runtime(kernel: HolderKernel, opts: Omit<GateRuntimeOptions, "executor"> = {}): GateRuntime {
  return new GateRuntime({
    executor: kernel,
    dnsProbe: { name: "registry.ecf.internal", expectA: "198.51.100.10" },
    ...opts,
  });
}

/** Fresh holder kernel wired so a faithful install reads back as the compiled spec. */
function wiredHolderKernel(spec = registriesSpec(), opts: FakeKernelOptions = {}): HolderKernel {
  const kernel = new HolderKernel(opts);
  kernel.seedFaithfulDoc(syntheticLive(compileFor(spec)));
  return kernel;
}

function prepareTarget(
  kernel: HolderKernel,
  spec = registriesSpec(),
  intent: GateIntent | null = { topology: TOPOLOGY, enforcer: ENFORCER },
) {
  return runtime(kernel).prepareNamespaceTarget({ identity: IDENTITY, spec, intent, target: TARGET });
}

function expectRefusal(r: AdmittedGate | GateRefusal): asserts r is GateRefusal {
  if (r.admitted) throw new Error(`expected refusal, got ADMIT (${r.policyRevision})`);
}

function expectAdmit(r: AdmittedGate | GateRefusal): asserts r is AdmittedGate {
  if (!r.admitted) throw new Error(`expected ADMIT, got refusal ${r.reason}: ${r.detail}`);
}

const NSENTER = ["nsenter", "-t", String(HOLDER_PID), "-n"];

function isNsenterNft(argv: readonly string[], ...nft: string[]): boolean {
  return argv.slice(0, 4).join(" ") === NSENTER.join(" ") && argv[4] === "nft" && nft.every((t, i) => argv[5 + i] === t);
}

// ---------------------------------------------------------------------------
// Admission + K4/N2 compile identity
// ---------------------------------------------------------------------------

describe("prepareNamespaceTarget admission (K1 legs before any workload process)", () => {
  it("admits with the SAME compiled identity/hash as the legacy path and the target process prefix", async () => {
    const spec = registriesSpec();
    const kernel = wiredHolderKernel(spec);
    const r = await prepareTarget(kernel, spec);
    expectAdmit(r);

    // K4/N2: identical inputs compile to the identical gate — the holder path
    // installs exactly the legacy compile product (identity, hash, policy).
    const compiled = compileFor(spec);
    expect(r.policyRevision).toBe(compiled.policyRevision);
    expect(r.binding.netnsName).toBe(compiled.binding.netnsName);
    expect(r.binding.vethHost).toBe(compiled.binding.vethHost);
    expect(r.binding.vethJob).toBe(compiled.binding.vethJob);
    expect(r.binding.jobAddrCidr).toBe(compiled.binding.jobAddrCidr);
    expect(r.binding.jobGateway).toBe(compiled.binding.jobGateway);

    // The truthful in-ns prefix for a process consumer (the adapter uses the
    // Docker join instead).
    expect(r.processPrefix).toEqual(NSENTER);

    // The holder namespace was NEVER created/deleted by the gate...
    expect(kernel.execLog.filter((c) => c[0] === "ip" && c[1] === "netns" && (c[2] === "add" || c[2] === "del"))).toEqual([]);
    // ...the veth job end was moved BY PID...
    expect(
      kernel.execLog.some(
        (c) => c[0] === "ip" && c[1] === "link" && c[2] === "set" && c[3] === compiled.binding.vethJob && c[4] === "netns" && c[5] === String(HOLDER_PID),
      ),
    ).toBe(true);
    // ...the ruleset was installed and read back INSIDE the target via nsenter...
    expect(kernel.execLog.some((c) => isNsenterNft(c, "-f", "-"))).toBe(true);
    expect(kernel.execLog.some((c) => isNsenterNft(c, "-j", "list", "ruleset"))).toBe(true);
    // ...and NO per-netns resolv.conf was written (the workload inherits the holder's).
    expect(kernel.execLog.some((c) => c.join(" ").includes("/etc/netns/"))).toBe(false);

    // Readiness ledger: the K1 inode leg re-observed equal.
    const readiness = await r.monitorTick();
    expect(readiness.kind).toBe("ok");
  });

  it("REFUSED_NO_GATE_INTENT: no intent, zero node commands", async () => {
    const kernel = new HolderKernel();
    const r = await prepareTarget(kernel, registriesSpec(), null);
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_NO_GATE_INTENT");
    expect(kernel.execLog).toEqual([]);
  });

  it("REFUSED_UNSUPPORTED_HARD_COST: refused BEFORE any namespace/veth write (N11)", async () => {
    const kernel = new HolderKernel();
    const r = await prepareTarget(kernel, registriesSpec({ max_external_cost: 5 }));
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_UNSUPPORTED_HARD_COST");
    expect(kernel.execLog.filter((c) => c[0] === "ip" || c[0] === "nsenter")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// K1 identity guards (N12 class): never write into an in-doubt namespace
// ---------------------------------------------------------------------------

describe("namespace identity guards (K1/N12)", () => {
  it("dead holder BEFORE install: refusal with zero writes into the namespace", async () => {
    const kernel = wiredHolderKernel();
    kernel.alive = false;
    const r = await prepareTarget(kernel);
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_INSTALL_FAILED");
    expect(r.detail).toContain("namespace target not current");
    expect(r.detail).toContain("holder-missing");
    // Zero namespace writes: no ruleset install, no veth, no leftover flush —
    // the in-doubt namespace is never touched.
    expect(kernel.execLog.filter((c) => c[0] === "nsenter")).toEqual([]);
    expect(kernel.execLog.filter((c) => c[0] === "ip" && c[1] === "link" && c[2] === "add")).toEqual([]);
  });

  it("inode changed after install: readiness FAILS, verified-dark cut, and the in-doubt namespace is never written again", async () => {
    const kernel = wiredHolderKernel();
    kernel.flipInodeOnInstall = HOLDER_INODE + 7; // recreate under the same pid
    const r = await prepareTarget(kernel);
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_VERIFY_FAILED");
    const failed = r.checks.filter((c) => c.result === "FAIL").map((c) => c.id);
    expect(failed).toContain("namespace-target-current");
    const detail = r.checks.find((c) => c.id === "namespace-target-current")?.detail ?? "";
    expect(detail).toContain("holder-inode-changed");
    // Verified dark: the host veth end is verified absent (fail-close ladder).
    expect(r.failClose?.method).toBe("deleted");
    expect(r.failClose?.verified).toBe(true);
    expect(kernel.inner.hostLinks.size).toBe(0);
    // The ONLY table flush is the pre-install leftover cleanup (identity was
    // still current then); after the flip the namespace is never written:
    // no second flush, no kill-switch inserts.
    expect(kernel.execLog.filter((c) => isNsenterNft(c, "delete", "table"))).toHaveLength(1);
    expect(kernel.execLog.filter((c) => isNsenterNft(c, "insert", "rule"))).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Teardown (K3): verified absence of the gate's own state, holder untouched
// ---------------------------------------------------------------------------

describe("holder-target teardown (K3)", () => {
  it("verified absence: host veth deleted AND the ecf_job table removed; the holder netns is never deleted", async () => {
    const kernel = wiredHolderKernel();
    const r = await prepareTarget(kernel);
    expectAdmit(r);
    const td = await r.teardown("job finished");
    expect(td).toEqual({ method: "deleted", verified: true, reason: "job finished" });
    // veth verified absent + table delete issued inside the target...
    expect(kernel.inner.hostLinks.size).toBe(0);
    expect(kernel.execLog.some((c) => isNsenterNft(c, "delete", "table", "inet", "ecf_job"))).toBe(true);
    // ...and verified absent on readback (table gone from the live doc).
    expect(kernel.state()?.rulesetInstalled).toBe(false);
    // the holder namespace was NEVER deleted
    expect(kernel.execLog.filter((c) => c[0] === "ip" && c[1] === "netns" && c[2] === "del")).toEqual([]);
    expect(kernel.state()?.exists).toBe(true);
    // idempotent
    const again = await r.teardown("job finished");
    expect(again).toEqual(td);
  });

  it("veth refuses to die: verified kill-switch block via nsenter (darkness by policy)", async () => {
    const compiled = compileFor(registriesSpec());
    const vh = compiled.binding.vethHost;
    const kernel = wiredHolderKernel(registriesSpec(), {
      failOn: (argv) => (argv[0] === "ip" && argv[1] === "link" && argv[2] === "del" && argv[3] === vh ? "device busy" : null),
    });
    const r = await prepareTarget(kernel);
    expectAdmit(r);
    const td = await r.teardown("job finished");
    expect(td.method).toBe("blocked");
    expect(td.verified).toBe(true);
    // kill-switch installed + read back INSIDE the target by pid
    expect(kernel.execLog.filter((c) => isNsenterNft(c, "insert", "rule")).length).toBeGreaterThanOrEqual(2);
    expect(kernel.state()?.doc?.nftables.some((item) => {
      const rule = (item as { rule?: { comment?: string } }).rule;
      return rule?.comment === NFT_COMMENT.killSwitch;
    })).toBe(true);
  });

  it("holder died before teardown: absence stands verified by the holder's death + veth cut; the foreign namespace is never touched", async () => {
    const kernel = wiredHolderKernel();
    const r = await prepareTarget(kernel);
    expectAdmit(r);
    kernel.alive = false; // holder gone: its netns (and the gate state in it) died with it
    const td = await r.teardown("job finished");
    expect(td).toEqual({ method: "deleted", verified: true, reason: "job finished" });
    // no table flush / kill-switch was attempted against the in-doubt pid
    expect(kernel.execLog.filter((c) => isNsenterNft(c, "delete", "table"))).toHaveLength(1); // pre-install leftover flush only
    expect(kernel.execLog.filter((c) => isNsenterNft(c, "insert", "rule"))).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Budget monitor on the holder path: the SAME verify-then-mark semantics,
// with per-endpoint actions applied through nsenter argv
// ---------------------------------------------------------------------------

describe("budget monitor on the holder path", () => {
  it("budget deny rules are applied + verified inside the target via nsenter (idempotent)", async () => {
    const spec = registriesSpec({ max_external_bytes: 1_000_000 });
    const kernel = wiredHolderKernel(spec);
    const r = await prepareTarget(kernel, spec);
    expectAdmit(r);

    kernel.inner.setCounterBytes(HOLDER_NS, NFT_COMMENT.proxy, 2_000_000);
    const applied = await r.monitorTick();
    expect(applied.kind).toBe("budget");
    if (applied.kind === "budget") {
      expect(applied.action).toBe("deny");
      expect(applied.appliedNow).toBe(true);
    }
    // applied inside the target namespace by pid, verified exactly once each
    expect(kernel.execLog.filter((c) => isNsenterNft(c, "insert", "rule")).length).toBeGreaterThanOrEqual(1);

    const again = await r.monitorTick();
    expect(again.kind).toBe("budget");
    if (again.kind === "budget") expect(again.appliedNow).toBe(false); // idempotent re-evaluation
  });
});

// ---------------------------------------------------------------------------
// Idempotent retry: leftover state for the same gate identity is cleared first
// ---------------------------------------------------------------------------

describe("leftover cleanup (idempotent retry)", () => {
  it("a leftover ecf_job table in the target and a leftover host veth are flushed BEFORE install", async () => {
    const spec = registriesSpec();
    const compiled = compileFor(spec);
    const kernel = new HolderKernel();
    kernel.seedFaithfulDoc(syntheticLive(compiled));
    // dirty the world: leftover table (installed doc) + leftover host veth
    const st = kernel.state();
    if (!st) throw new Error("holder netns missing");
    st.rulesetInstalled = true;
    st.doc = syntheticLive(compileFor(registriesSpec({ max_external_bytes: 5_000_000 }))); // a DIFFERENT leftover revision
    kernel.inner.hostLinks.add(compiled.binding.vethHost);

    const r = await prepareTarget(kernel, spec);
    expectAdmit(r);
    const installIdx = kernel.execLog.findIndex((c) => isNsenterNft(c, "-f", "-"));
    const flushIdx = kernel.execLog.findIndex((c) => isNsenterNft(c, "delete", "table", "inet", "ecf_job"));
    const vethDelIdx = kernel.execLog.findIndex((c) => c[0] === "ip" && c[1] === "link" && c[2] === "del" && c[3] === compiled.binding.vethHost);
    expect(flushIdx).toBeGreaterThanOrEqual(0);
    expect(vethDelIdx).toBeGreaterThanOrEqual(0);
    expect(flushIdx).toBeLessThan(installIdx);
    expect(vethDelIdx).toBeLessThan(installIdx);
    // the readback after install is the FRESH compile, not the leftover revision
    expect(r.policyRevision).toBe(compiled.policyRevision);
  });
});

// ---------------------------------------------------------------------------
// ecfJobTablePresent helper
// ---------------------------------------------------------------------------

describe("ecfJobTablePresent", () => {
  it("detects the gate table in a live readback", () => {
    expect(ecfJobTablePresent(syntheticLive(compileFor(registriesSpec())))).toBe(true);
    expect(ecfJobTablePresent({ nftables: [{ metainfo: {} }] })).toBe(false);
    expect(ecfJobTablePresent({ nftables: [{ table: { family: "ip", name: "ecf_job" } }] })).toBe(false);
    expect(ecfJobTablePresent(null)).toBe(false);
  });
});

/**
 * N002 F1 GateRuntime production-orchestrator tests (F1-U2 + F1-U5).
 *
 * Refusal paths fail CLOSED before any process could ever spawn: every test
 * asserting a refusal also asserts the node resource state it left behind
 * (verified teardown / verified dark) and — for the cost precondition — that
 * ZERO netns/veth commands were ever issued (F1-X5).
 *
 * The FakeKernel is a faithful kernel model (installing the compiled ruleset
 * reads back as the compiled readback); real-kernel evidence is F1-I1/E3
 * class and is NOT claimed here.
 */
import { describe, expect, it } from "vitest";
import { METADATA_ENDPOINTS } from "@ecf/contracts";
import {
  GateRuntime,
  parseUptimeSecondsToMs,
  type AdmittedGate,
  type GateIntent,
  type GateRefusal,
  type GateRuntimeOptions,
} from "../src/gate-runtime.ts";
import { jobGateNetnsName, jobGateVethNames, NFT_COMMENT } from "../src/job-gate.ts";
import {
  ENFORCER,
  FakeKernel,
  IDENTITY,
  PROXY,
  RESOLVER,
  TOPOLOGY,
  compileFor,
  registriesSpec,
  syntheticLive,
} from "./helpers/fake-kernel.ts";

function netns(): string {
  return jobGateNetnsName(IDENTITY);
}

function runtime(kernel: FakeKernel, opts: Omit<GateRuntimeOptions, "executor"> = {}): GateRuntime {
  return new GateRuntime({
    executor: kernel,
    dnsProbe: { name: "registry.ecf.internal", expectA: "198.51.100.10" },
    ...opts,
  });
}

/** Fresh kernel wired so a faithful install reads back as the compiled spec. */
function wiredKernel(spec = registriesSpec(), opts: ConstructorParameters<typeof FakeKernel>[0] = {}): FakeKernel {
  const kernel = new FakeKernel(opts);
  kernel.setLiveDoc(netns(), syntheticLive(compileFor(spec)));
  return kernel;
}

function prepare(
  kernel: FakeKernel,
  spec = registriesSpec(),
  intent: GateIntent | null = { topology: TOPOLOGY, enforcer: ENFORCER },
) {
  return runtime(kernel).prepare({ identity: IDENTITY, spec, intent });
}

function expectRefusal(r: AdmittedGate | GateRefusal): asserts r is GateRefusal {
  if (r.admitted) throw new Error(`expected refusal, got ADMIT (${r.policyRevision})`);
}

function expectAdmit(r: AdmittedGate | GateRefusal): asserts r is AdmittedGate {
  if (!r.admitted) throw new Error(`expected ADMIT, got refusal ${r.reason}: ${r.detail}`);
}

// ---------------------------------------------------------------------------
// F1-U1 (shared basis): the deterministic compile the orchestrator installs —
// identical intent => identical policy_revision on production-shaped topology
// inputs (core determinism itself lives in job-gate.test.ts; this binds the
// WRAPPER's compile to it).
// ---------------------------------------------------------------------------

describe("F1-U1 wrapper compile is deterministic on production topology inputs", () => {
  it("two prepare() runs with identical intent produce identical policy_revision", async () => {
    const a = await prepare(wiredKernel());
    const b = await prepare(wiredKernel());
    expectAdmit(a);
    expectAdmit(b);
    expect(b.policyRevision).toBe(a.policyRevision);
  });

  it("any topology field change (resolver, proxy, internal, metadata deny union) changes the revision", async () => {
    const base = compileFor(registriesSpec(), TOPOLOGY).policyRevision;
    expect(compileFor(registriesSpec(), { ...TOPOLOGY, resolverIps: ["172.28.0.4"] }).policyRevision).not.toBe(base);
    expect(compileFor(registriesSpec(), { ...TOPOLOGY, proxyEndpoints: [{ ip: "172.28.0.28", port: 13128 }] }).policyRevision).not.toBe(base);
    expect(compileFor(registriesSpec(), { ...TOPOLOGY, internalCidrs: ["172.28.1.0/24"] }).policyRevision).not.toBe(base);
    expect(compileFor(registriesSpec(), { ...TOPOLOGY, metadataEndpoints: ["100.100.100.201"] }).policyRevision).not.toBe(base);
    // the frozen metadata set is ALWAYS part of the effective deny set
    const gate = compileFor(registriesSpec(), { ...TOPOLOGY, metadataEndpoints: [] });
    const metaRules = gate.readbackRules.filter((r) => r.comment === NFT_COMMENT.metadata);
    expect(metaRules).toHaveLength(METADATA_ENDPOINTS.length * 2); // both directions
  });
});

// ---------------------------------------------------------------------------
// F1-U2: fail-closed refusal paths
// ---------------------------------------------------------------------------

describe("F1-U2 gate install/verify/admit refusal paths (fail-closed)", () => {
  it("REFUSED_NO_GATE_INTENT: no intent, no node resources", async () => {
    const kernel = new FakeKernel();
    const r = await prepare(kernel, registriesSpec(), null);
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_NO_GATE_INTENT");
    expect(r.failClose).toBeNull();
    expect(kernel.execLog.filter((c) => c[0] === "ip")).toEqual([]);
  });

  it("REFUSED_UNSUPPORTED_HARD_COST: refused BEFORE any namespace/veth exists (F1-X5)", async () => {
    const kernel = new FakeKernel();
    const r = await prepare(kernel, registriesSpec({ max_external_cost: 5 }));
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_UNSUPPORTED_HARD_COST");
    const mutating = kernel.execLog.filter((c) => c[0] === "ip");
    expect(mutating).toEqual([]); // zero namespaces, zero veths, zero processes
    expect(r.failClose).toBeNull();
  });

  it("REFUSED_INSTALL_FAILED on netns-add failure leaves nothing behind", async () => {
    const kernel = new FakeKernel({
      failOn: (argv) => (argv[1] === "netns" && argv[2] === "add" ? "netns add blocked" : null),
    });
    const r = await prepare(kernel);
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_INSTALL_FAILED");
    expect(r.failClose?.verified).toBe(true);
  });

  it("REFUSED_INSTALL_FAILED on ruleset rejection destroys the dark netns (no partial path, F1-X1)", async () => {
    const kernel = new FakeKernel({
      failOn: (argv) => (argv[4] === "nft" && argv[5] === "-f" ? "syntax error" : null),
    });
    const r = await prepare(kernel);
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_INSTALL_FAILED");
    // install order: netns add BEFORE nft -f, and NO veth before the ruleset
    const order = kernel.execLog.map((c) => c.join(" "));
    const addIdx = order.findIndex((o) => o.startsWith("ip netns add"));
    const nftIdx = order.findIndex((o) => o.includes("nft -f"));
    const vethIdx = order.findIndex((o) => o.startsWith("ip link add"));
    expect(addIdx).toBeGreaterThanOrEqual(0);
    expect(nftIdx).toBeGreaterThan(addIdx);
    expect(vethIdx).toBe(-1); // veth never created when the ruleset is rejected
    expect(kernel.netns.get(netns())?.exists ?? false).toBe(false);
  });

  it("REFUSED_VERIFY_FAILED on live-readback mismatch at install verify (F1-X1 drift) — netns destroyed", async () => {
    const kernel = wiredKernel(registriesSpec(), {
      tamperOnRead: (idx, doc) => {
        if (idx !== 1) return; // tamper before the FIRST verify read
        for (const item of doc.nftables) {
          const r = item.rule as { comment?: string; expr?: Array<Record<string, unknown>> } | undefined;
          if (r?.comment !== NFT_COMMENT.proxy || !r.expr) continue;
          r.expr = r.expr.map((e) => {
            const m = e.match as { left?: { payload?: { field?: string } }; right?: unknown } | undefined;
            if (m?.left?.payload?.field === "dport" && m.right === PROXY.port) {
              return { match: { ...m, right: PROXY.port + 1 } }; // widened port
            }
            return e;
          });
        }
      },
    });
    const r = await prepare(kernel);
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_VERIFY_FAILED");
    expect(r.checks.find((c) => c.id === "ruleset-installed")?.result).toBe("FAIL");
    expect(r.failClose?.verified).toBe(true);
    expect(kernel.netns.get(netns())?.exists ?? false).toBe(false);
  });

  it("REFUSED_VERIFY_FAILED on stale heartbeat at verify (install can never be ready, F1-X3)", async () => {
    const kernel = wiredKernel();
    // scripted monotonic clock: 1st read = heartbeat refresh, 2nd read = the
    // verify boundary — aged past the declared budget.
    const reads: number[] = [1_000_000, 1_000_000 + ENFORCER.heartbeatTimeoutMs + 1];
    let i = 0;
    const r = await runtime(kernel, { readUptimeMs: async () => reads[Math.min(i++, reads.length - 1)] ?? 0 }).prepare({
      identity: IDENTITY,
      spec: registriesSpec(),
      intent: { topology: TOPOLOGY, enforcer: ENFORCER },
    });
    expectRefusal(r);
    expect(r.checks.find((c) => c.id === "enforcer-current")?.result).toBe("FAIL");
    expect(r.failClose?.verified).toBe(true);
    expect(kernel.netns.get(netns())?.exists ?? false).toBe(false);
  });

  it("REFUSED_VERIFY_FAILED when no DNS probe is configured (resolver never proven)", async () => {
    const kernel = wiredKernel();
    const rt = new GateRuntime({ executor: kernel }); // no dnsProbe
    const r = await rt.prepare({ identity: IDENTITY, spec: registriesSpec(), intent: { topology: TOPOLOGY, enforcer: ENFORCER } });
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_VERIFY_FAILED");
    expect(r.checks.filter((c) => c.id === "resolver-reachable").every((c) => c.result === "FAIL")).toBe(true);
    expect(kernel.netns.get(netns())?.exists ?? false).toBe(false);
  });

  it("REFUSED_VERIFY_FAILED when the scoped proxy is unreachable (readiness incomplete)", async () => {
    const kernel = wiredKernel();
    kernel.proxyProbeOk = false;
    const r = await prepare(kernel);
    expectRefusal(r);
    expect(r.checks.filter((c) => c.id === "proxy-reachable").every((c) => c.result === "FAIL")).toBe(true);
    expect(kernel.netns.get(netns())?.exists ?? false).toBe(false);
  });

  it("REFUSED_LIVE_RULESET_MISMATCH at the ADMISSION boundary (tampered AFTER install verify, F1-X2) — verified dark", async () => {
    const kernel = wiredKernel(registriesSpec(), {
      tamperOnRead: (idx, doc) => {
        if (idx !== 2) return; // 1st read = install verify, 2nd = fresh admission evidence
        doc.nftables.push({
          rule: {
            family: "inet",
            table: "ecf_job",
            chain: "output",
            comment: NFT_COMMENT.proxy,
            expr: [
              { match: { op: "==", left: { payload: { protocol: "ip", field: "daddr" } }, right: "203.0.113.9" } },
              { counter: { packets: 0, bytes: 0 } },
              { accept: null },
            ],
          },
        });
      },
    });
    const r = await prepare(kernel);
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_LIVE_RULESET_MISMATCH");
    expect(r.failClose?.verified).toBe(true);
    expect(kernel.netns.get(netns())?.exists ?? false).toBe(false);
  });

  it("binding identity + enforcer identity compile from the intent exactly (the persisted binding must match them)", async () => {
    const kernel = wiredKernel();
    const r = await prepare(kernel);
    expectAdmit(r);
    expect(r.binding).toMatchObject({
      jobId: IDENTITY.jobId,
      leaseId: IDENTITY.leaseId,
      epoch: IDENTITY.epoch,
      enforcerId: ENFORCER.enforcerId,
      enforcerRevision: ENFORCER.enforcerRevision,
      status: "ready",
    });
    // identity/revision/enforcer/not-ready refusals are evaluateAdmission()
    // decisions over the PERSISTED binding — proven at core level
    // (job-gate.test.ts) and end-to-end via the CP binding lifecycle tests.
  });
});

// ---------------------------------------------------------------------------
// E3-1: the resolver-reachable probe must judge dig's OWN result, not a grep
// pipeline. Defect (record #43; evidence e3-20261001T090601Z-aliyun-r1
// raw/26-dns-verbose.log): `dig +short … | grep -q .` observed grep's exit
// code, and dig prints its failure chatter (";; communications error …",
// ";; no servers could be reached") to STDOUT — raw/26 "=== A" captured rc=0
// for this exact failure (without the pipe: rc=9, chatter on stdout). The
// false-pass shape is therefore: failure chatter on stdout, zero real
// answers, non-zero dig exit. Tests here feed the probe through the
// FakeKernel's verbatim `dnsRaw` seam (model of the pipe-free command).
// ---------------------------------------------------------------------------

describe("E3-1 resolver-reachable probe truthfulness", () => {
  /** Verbatim E3 r1 raw/26 "=== B" stdout — BIND dig on an unreachable resolver. */
  const E3_CHATTER = ";; communications error to 100.100.2.136#53: timed out\n;; no servers could be reached\n";

  it("OLD false-pass shape (failure chatter on stdout, empty answers, non-zero exit) now FAILS readiness", async () => {
    // The chatter is non-empty stdout — exactly what `grep -q .` false-matched.
    expect(E3_CHATTER.split("\n").some((l) => l.trim() !== "")).toBe(true);
    const kernel = wiredKernel();
    kernel.dnsRaw = { code: 9, stdout: E3_CHATTER, stderr: "" };
    const r = await prepare(kernel);
    expectRefusal(r);
    expect(r.reason).toBe("REFUSED_VERIFY_FAILED");
    const dns = r.checks.filter((c) => c.id === "resolver-reachable");
    expect(dns.length).toBeGreaterThanOrEqual(1);
    expect(dns.every((c) => c.result === "FAIL")).toBe(true);
    expect(kernel.netns.get(netns())?.exists ?? false).toBe(false);
  });

  it("chatter-only stdout with a lenient exit 0 STILL FAILS (answers, not chatter, are the evidence)", async () => {
    // Defense in depth: even a dig build that exits 0 while printing only
    // comment lines proves nothing — zero non-comment answer records fails.
    const kernel = wiredKernel();
    kernel.dnsRaw = { code: 0, stdout: E3_CHATTER, stderr: "" };
    const r = await prepare(kernel);
    expectRefusal(r);
    expect(r.checks.filter((c) => c.id === "resolver-reachable").every((c) => c.result === "FAIL")).toBe(true);
  });

  it("NOERROR with zero answer records (NODATA) FAILS — 'answered the name' requires >=1 record", async () => {
    const kernel = wiredKernel();
    kernel.dnsRaw = { code: 0, stdout: "", stderr: "" };
    const r = await prepare(kernel);
    expectRefusal(r);
    expect(r.checks.filter((c) => c.id === "resolver-reachable").every((c) => c.result === "FAIL")).toBe(true);
  });

  it("exit 0 with a real answer that is NOT expectA FAILS (expectA stays an exact-match requirement)", async () => {
    const kernel = wiredKernel();
    kernel.dnsRaw = { code: 0, stdout: "203.0.113.99\n", stderr: "" };
    const r = await prepare(kernel);
    expectRefusal(r);
    expect(r.checks.filter((c) => c.id === "resolver-reachable").every((c) => c.result === "FAIL")).toBe(true);
  });

  it("one unreachable resolver among several blocks admission (EVERY approved resolver is probed)", async () => {
    const topo = { ...TOPOLOGY, resolverIps: [RESOLVER, "172.28.0.4"] };
    const spec = registriesSpec();
    const gate = compileFor(spec, topo);
    const kernel = new FakeKernel();
    kernel.setLiveDoc(netns(), syntheticLive(gate));
    kernel.dnsRaw = { code: 9, stdout: E3_CHATTER, stderr: "" };
    const r = await runtime(kernel).prepare({ identity: IDENTITY, spec, intent: { topology: topo, enforcer: ENFORCER } });
    expectRefusal(r);
    // Both approved resolvers got their own probe — both observed failing.
    expect(r.checks.filter((c) => c.id === "resolver-reachable")).toHaveLength(2);
    expect(r.checks.filter((c) => c.id === "resolver-reachable").every((c) => c.result === "FAIL")).toBe(true);
    expect(kernel.netns.get(netns())?.exists ?? false).toBe(false);
  });

  it("POSITIVE: a real answer section (CNAME chain + expectA) admits; the dig command carries NO grep pipe", async () => {
    const kernel = wiredKernel();
    kernel.dnsRaw = { code: 0, stdout: "registry-edge.ecf.internal.\n198.51.100.10\n", stderr: "" };
    const r = await prepare(kernel);
    expectAdmit(r);
    const digCmds = kernel.execLog.map((c) => c.join(" ")).filter((o) => o.includes("dig +short"));
    expect(digCmds.length).toBeGreaterThanOrEqual(1);
    expect(digCmds.every((o) => !o.includes("grep"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// F1-U2 happy path + confinement seam
// ---------------------------------------------------------------------------

describe("F1-U2 install → verify → admit happy path", () => {
  it("admits only after a full ordered install; binding ready; process prefix confines to the job netns", async () => {
    const kernel = wiredKernel();
    const r = await prepare(kernel);
    expectAdmit(r);
    const ns = netns();
    const st = kernel.netns.get(ns);
    expect(st?.exists).toBe(true);
    expect(st?.rulesetInstalled).toBe(true);
    expect(st?.jobAddr).toBe(r.binding.jobAddrCidr);
    expect(st?.defaultRoute).toBe(`default via ${r.binding.jobGateway}`);
    expect(st?.resolvConf).toBe(RESOLVER);
    expect(kernel.hostLinks.has(r.binding.vethHost)).toBe(true);
    expect(r.binding.status).toBe("ready");
    expect(r.policyRevision).toBe(compileFor(registriesSpec()).policyRevision);
    expect([...r.processPrefix]).toEqual(["ip", "netns", "exec", ns]);

    // install ORDER: netns dark first, ruleset before ANY address in the ns
    const order = kernel.execLog.map((c) => c.join(" "));
    const addIdx = order.findIndex((o) => o.startsWith("ip netns add"));
    const nftIdx = order.findIndex((o) => o.includes(" nft -f -"));
    const firstAddrInNs = order.findIndex((o) => o.includes("netns exec") && o.includes("ip addr add"));
    expect(addIdx).toBeLessThan(nftIdx);
    expect(nftIdx).toBeLessThan(firstAddrInNs);

    // readiness gate ran with fresh live evidence + heartbeat + probes
    expect(kernel.execLog.some((c) => c.join(" ").includes("dig +short"))).toBe(true);
    expect(
      kernel.execLog.some((c) => c.join(" ").includes(`host:'${PROXY.ip}'`) && c.join(" ").includes(`port:${PROXY.port}`)),
    ).toBe(true);

    // verified teardown on completion
    const td = await r.teardown("job finished");
    expect(td).toEqual({ method: "deleted", verified: true, reason: "job finished" });
    expect(kernel.netns.get(ns)?.exists ?? false).toBe(false);
    expect(kernel.hostLinks.has(r.binding.vethHost)).toBe(false);
    // idempotent second teardown
    expect(await r.teardown("again")).toEqual(td);
  });

  it("leftover resources from a previous crashed attempt are cleaned before install", async () => {
    const kernel = wiredKernel();
    kernel.seedNetns(netns());
    kernel.hostLinks.add(jobGateVethNames(TOPOLOGY.seq).host);
    const r = await prepare(kernel);
    expectAdmit(r);
  });

  it("teardown when the netns refuses to die falls back to a VERIFIED kill-switch block", async () => {
    const kernel = wiredKernel();
    const r = await prepare(kernel);
    expectAdmit(r);
    const inner = kernel.exec.bind(kernel);
    kernel.exec = async (argv, opts) => {
      if (argv[1] === "netns" && argv[2] === "del") {
        return { code: 1, stdout: "", stderr: "device busy" };
      }
      return inner(argv, opts);
    };
    const td = await r.teardown("stubborn netns");
    expect(td.method).toBe("blocked");
    expect(td.verified).toBe(true);
    const doc = kernel.netns.get(netns())?.doc ?? { nftables: [] };
    const kill = doc.nftables.filter((i) => {
      const rule = i.rule as { comment?: string } | undefined;
      return rule?.comment === NFT_COMMENT.killSwitch;
    });
    const chains = new Set(kill.map((i) => (i.rule as { chain: string }).chain));
    expect(chains.has("output")).toBe(true);
    expect(chains.has("input")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// F1-U5: budget action + rate-cap semantics on the production wrapper (mirror F3)
// ---------------------------------------------------------------------------

describe("F1-U5 budget + rate-cap semantics on the wrapper", () => {
  it("deny threshold crossing installs EXACT per-(endpoint, direction) rules, exactly once (F1-X4)", async () => {
    const kernel = wiredKernel();
    const gate = await prepare(kernel);
    expectAdmit(gate);
    const ns = netns();

    // below threshold: ok (the meter sums BOTH directions — 2x 400k < 1M)
    kernel.setCounterBytes(ns, NFT_COMMENT.proxy, 400_000);
    const below = await gate.monitorTick();
    expect(below.kind).toBe("ok");

    // cross the 1_000_000 budget: per-endpoint output+input deny rules
    kernel.setCounterBytes(ns, NFT_COMMENT.proxy, 600_000);
    const cross = await gate.monitorTick();
    expect(cross.kind).toBe("budget");
    if (cross.kind !== "budget") return;
    expect(cross.action).toBe("deny");
    expect(cross.appliedNow).toBe(true);

    const withComment = (chain: string): number =>
      (kernel.netns.get(ns)?.doc?.nftables ?? []).filter((i) => {
        const r = i.rule as { chain?: string; comment?: string } | undefined;
        return r?.chain === chain && r.comment === `${NFT_COMMENT.budgetDeny}:${cross.actionId}`;
      }).length;
    expect(withComment("output")).toBe(1);
    expect(withComment("input")).toBe(1);

    // second tick: idempotent no-op, not a duplicate install
    const again = await gate.monitorTick();
    expect(again.kind).toBe("budget");
    if (again.kind !== "budget") return;
    expect(again.appliedNow).toBe(false);
    expect(withComment("output")).toBe(1);
    expect(withComment("input")).toBe(1);
  });

  it("budget rule install failure fails the job closed VERIFIED (never a silent skip)", async () => {
    const kernel = wiredKernel();
    const gate = await prepare(kernel);
    expectAdmit(gate);
    const ns = netns();
    kernel.setCounterBytes(ns, NFT_COMMENT.proxy, 1_500_000);
    const inner = kernel.exec.bind(kernel);
    kernel.exec = async (argv, opts) => {
      if (argv.includes("insert") && argv.includes("rule")) {
        return { code: 1, stdout: "", stderr: "insert refused" };
      }
      return inner(argv, opts);
    };
    const out = await gate.monitorTick();
    expect(out.kind).toBe("failed-closed");
    if (out.kind !== "failed-closed") return;
    expect(out.cut.verified).toBe(true);
    expect(out.cut.method).toBe("deleted");
    // darkness: the veth is GONE (verified absent) — the dark netns itself
    // remains until teardown (a mid-run cut is packet-darkness, not destroy)
    expect(kernel.hostLinks.has(gate.binding.vethHost)).toBe(false);
  });

  it("counter-read failure fails closed immediately (P1-4), verified dark", async () => {
    const kernel = wiredKernel();
    const gate = await prepare(kernel);
    expectAdmit(gate);
    const inner = kernel.exec.bind(kernel);
    kernel.exec = async (argv, opts) => {
      if (argv.includes("list") && argv.includes("ruleset")) {
        return { code: 1, stdout: "", stderr: "nft broken" };
      }
      return inner(argv, opts);
    };
    const out = await gate.monitorTick();
    expect(out.kind).toBe("failed-closed");
    if (out.kind !== "failed-closed") return;
    expect(out.cut.verified).toBe(true);
    expect(kernel.hostLinks.has(gate.binding.vethHost)).toBe(false);
  });

  it("terminate budget action cuts the gate verified-dark and reports terminate (F1-X4)", async () => {
    const spec = registriesSpec({ budget_action: "terminate" });
    const kernel = wiredKernel(spec);
    const gate = await prepare(kernel, spec);
    expectAdmit(gate);
    const ns = netns();
    kernel.setCounterBytes(ns, NFT_COMMENT.proxy, 1_000_000);
    const out = await gate.monitorTick();
    expect(out.kind).toBe("terminate");
    if (out.kind !== "terminate") return;
    expect(out.cut.verified).toBe(true);
    expect(kernel.hostLinks.has(gate.binding.vethHost)).toBe(false);
  });

  it("throttle compiles kernel rate tokens and installs them exactly once per direction", async () => {
    const spec = registriesSpec({ budget_action: "throttle", max_mbps: 8 });
    const kernel = wiredKernel(spec);
    const gate = await prepare(kernel, spec);
    expectAdmit(gate);
    const ns = netns();
    // rate-cap drop rule precedes the proxy allow and the established accept
    const order = (kernel.netns.get(ns)?.doc?.nftables ?? []).map((i) => (i.rule as { comment?: string })?.comment);
    const capIdx = order.indexOf(NFT_COMMENT.rateCap);
    const proxyIdx = order.indexOf(NFT_COMMENT.proxy);
    const estIdx = order.indexOf(NFT_COMMENT.established);
    expect(capIdx).toBeGreaterThanOrEqual(0);
    expect(capIdx).toBeLessThan(proxyIdx);
    expect(proxyIdx).toBeLessThan(estIdx);

    kernel.setCounterBytes(ns, NFT_COMMENT.proxy, 2_000_000);
    const out = await gate.monitorTick();
    expect(out.kind).toBe("budget");
    if (out.kind !== "budget") return;
    expect(out.action).toBe("throttle");
    // per-direction throttle rule with a REAL kernel limit token (burst included)
    const throttleRules = (kernel.netns.get(ns)?.doc?.nftables ?? []).filter((i) => {
      const r = i.rule as { comment?: string } | undefined;
      return r?.comment === `${NFT_COMMENT.budgetThrottle}:${out.actionId}`;
    });
    expect(throttleRules).toHaveLength(2); // output + input
    for (const item of throttleRules) {
      const exprs = (item.rule as { expr: Array<Record<string, unknown>> }).expr;
      const lim = exprs.find((e) => "limit" in e) as
        | { limit: { rate: number; burst: number; inv?: boolean; per: string } }
        | undefined;
      expect(lim?.limit.rate).toBe(compileFor(spec).budget.throttleRateKbytes); // deterministic from max_mbps
      expect(lim?.limit.per).toBe("second");
      expect(lim?.limit.inv).toBe(true);
      expect(lim?.limit.burst).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Heartbeat plumbing (node monotonic clock)
// ---------------------------------------------------------------------------

describe("heartbeat clock", () => {
  it("parseUptimeSecondsToMs: strict /proc/uptime form, garbage is STALE", () => {
    expect(parseUptimeSecondsToMs("12345.67 0.00\n")).toBe(12_345_670);
    expect(parseUptimeSecondsToMs("")).toBeNull();
    expect(parseUptimeSecondsToMs("garbage")).toBeNull();
    expect(parseUptimeSecondsToMs("-1.0")).toBeNull();
  });

  it("non-Linux hosts (uptime unreadable) fail the readiness gate closed", async () => {
    const kernel = wiredKernel();
    const rt = new GateRuntime({
      executor: kernel,
      dnsProbe: { name: "x", expectA: "1.2.3.4" },
      readUptimeMs: async () => "STALE",
    });
    const r = await rt.prepare({ identity: IDENTITY, spec: registriesSpec(), intent: { topology: TOPOLOGY, enforcer: ENFORCER } });
    expectRefusal(r);
    expect(r.checks.find((c) => c.id === "enforcer-current")?.result).toBe("FAIL");
  });

  it("refuses a gate at prepare when watchdog heartbeat file cannot be written", async () => {
    const kernel = wiredKernel();
    const origExec = kernel.exec.bind(kernel);
    kernel.exec = async (argv, opts) => {
      if (argv[0] === "sh" && argv[1] === "-c" &&
          argv[2]?.includes("printf %s") && argv[2]?.includes("/run/ecf/heartbeat")) {
        return { code: 1, stdout: "", stderr: "/run/ecf: no such directory" };
      }
      return origExec(argv, opts);
    };
    const warnings: string[] = [];
    const gate = runtime(kernel, { heartbeatPath: "/run/ecf/heartbeat", warn: (m) => warnings.push(m) });
    const result = await gate.prepare({
      identity: IDENTITY, spec: registriesSpec(), intent: { topology: TOPOLOGY, enforcer: ENFORCER },
    });
    expectRefusal(result);
    expect(result.reason).toBe("REFUSED_VERIFY_FAILED");
    expect(result.detail).toContain("heartbeat not persisted");
    expect(result.failClose?.verified).toBe(true);
    expect(kernel.netns.get(netns())?.exists ?? false).toBe(false);
    expect(await gate.heartbeatAge()).toBe("STALE");
    expect(warnings.some((w) => w.includes("heartbeat write failed"))).toBe(true);
  });

  it("a failed watchdog refresh revokes previously valid in-memory heartbeat freshness", async () => {
    const kernel = wiredKernel();
    const gate = runtime(kernel, { heartbeatPath: "/run/ecf/heartbeat" });
    const ready = await gate.prepare({
      identity: IDENTITY, spec: registriesSpec(), intent: { topology: TOPOLOGY, enforcer: ENFORCER },
    });
    expectAdmit(ready);
    const origExec = kernel.exec.bind(kernel);
    kernel.exec = async (argv, opts) => {
      if (argv[0] === "sh" && argv[1] === "-c" &&
          argv[2]?.includes("printf %s") && argv[2]?.includes("/run/ecf/heartbeat")) {
        return { code: 1, stdout: "", stderr: "disk unavailable" };
      }
      return origExec(argv, opts);
    };
    expect(await ready.heartbeat()).toBe(false);
    expect(await gate.heartbeatAge()).toBe("STALE");
    const cut = await ready.failClose("heartbeat write failed after admission");
    expect(cut.verified).toBe(true);
  });

  it("heartbeatPath writes the uptime seconds for the independent watchdog; an UNVERIFIED cut withdraws it (watchdog cuts everything)", async () => {
    const kernel = wiredKernel();
    const rt = new GateRuntime({ executor: kernel, heartbeatPath: "/run/ecf/heartbeat", dnsProbe: { name: "x" } });
    const gate = await rt.prepare({ identity: IDENTITY, spec: registriesSpec(), intent: { topology: TOPOLOGY, enforcer: ENFORCER } });
    expectAdmit(gate);
    expect(kernel.heartbeatWrites.filter((w) => w !== "REMOVED").length).toBeGreaterThan(0);

    // force the LAST-RESORT path: veth refuses to die AND the ruleset is
    // unreadable (kill-switch can never be verified) → method=failed and the
    // heartbeat file is removed so the independent watchdog cuts EVERYTHING.
    const inner = kernel.exec.bind(kernel);
    kernel.exec = async (argv, opts) => {
      if (argv[1] === "link" && (argv[2] === "del" || argv[2] === "show")) {
        return argv[2] === "del" ? { code: 1, stdout: "", stderr: "device busy" } : { code: 0, stdout: "still here", stderr: "" };
      }
      if (argv.includes("list") && argv.includes("ruleset")) {
        return { code: 1, stdout: "", stderr: "nft unreadable" };
      }
      return inner(argv, opts);
    };
    const cut = await gate.failClose("everything stuck");
    expect(cut.method).toBe("failed");
    expect(cut.verified).toBe(false);
    expect(kernel.heartbeatWrites).toContain("REMOVED");
  });
});

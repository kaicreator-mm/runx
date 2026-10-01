/**
 * INT001 E3-2 convergence tests (INT-U1/U2/X1/X2): worker-host network
 * provisioning through the SAME injectable executor seam the F1 GateRuntime
 * uses (production: HostCommandExecutor shells out to sysctl/nft; here: a
 * scripted fake host). Proves: idempotent convergence + double-apply safety,
 * fail-closed refusal of gate-dependent work on an unprovisionable host, and
 * structural verification of the MASQUERADE readback. Real-kernel proof of the
 * provisioned STATE is E3 registry evidence + VAL001-class; nothing here
 * claims real-kernel behavior.
 *
 * VAL001-1: the fake host models nft's STRICT non-interactive parser for the
 * MASQUERADE add (byte-exact argv, comment as a literally-quoted string
 * token) — the defect class that reached real nft 1.1.1 as
 * `syntax error, unexpected colon` in the VAL001 FAIL record can no longer
 * pass this suite silently.
 */
import { describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import { EcfError, type JobAssignment } from "@ecf/contracts";
import type { GateExecOptions, GateExecResult, GateExecutor } from "@ecf/network";
import {
  HostNetworkProvisioner,
  JOB_PREFIX_CIDR,
  NAT_RULE_COMMENT,
  NAT_TABLE,
  ProvisionedGateBoundary,
  masqueradeRulePresent,
  nftQuoted,
} from "../src/host-provision.ts";
import { ProductionGateBoundary, type JobGateBoundary, type GatePreparation } from "../src/gate.ts";
import { JobRunner } from "../src/runner.ts";
import { ProcessRuntime, type RunOptions, type RunResult } from "../src/runtime.ts";
import { NetworkAccountant } from "../src/accounting.ts";
import { FakeControlPlaneClient, MemStorage, makeAssignment, makeConfig } from "./helpers.ts";

/**
 * Models the kernel-executed confinement for local runs: the netns prefix is
 * consumed by `ip netns exec` on a real worker; here the stripped argv runs on
 * the host (confinement semantics themselves are F3/F1/E3-proven on real
 * kernels — this fake proves RUNNER ORCHESTRATION only).
 */
class StripNetnsPrefixRuntime extends ProcessRuntime {
  override run(opts: RunOptions): Promise<RunResult> {
    if (opts.command[0] === "ip" && opts.command[1] === "netns" && opts.command[2] === "exec") {
      return super.run({ ...opts, command: opts.command.slice(4) });
    }
    return super.run(opts);
  }
}

/** Byte-exact argv equality (length AND every element). */
function argvShapeEqual(argv: readonly string[], expected: readonly string[]): boolean {
  return argv.length === expected.length && expected.every((t, i) => argv[i] === t);
}

/** First differing token (for the fake's parse-error message). */
function unquotedToken(argv: readonly string[], expected: readonly string[]): string {
  for (let i = 0; i < Math.max(argv.length, expected.length); i++) {
    if (argv[i] !== expected[i]) return String(argv[i] ?? "<missing>");
  }
  return "<none>";
}

// ---------------------------------------------------------------------------
// Fake host: a tiny model of the sysctl(8)/nft(8) surface the provisioner uses
// ---------------------------------------------------------------------------

interface FakeRule {
  comment: string;
  chain: string;
  masquerade: boolean;
  prefix: { addr: string; len: number } | null;
}

/**
 * VAL001-1 regression guard: the EXACT argv the provisioner must issue for the
 * MASQUERADE add. The comment value arrives as ONE argv token that literally
 * carries the double-quote characters (`"ecf:job-nat"`) — nft's non-interactive
 * parser rejects the bare token (`syntax error, unexpected colon`, rc=1 on
 * nftables 1.1.1, the exact VAL001 FAIL signature). Mirrors the kill-switch
 * idiom in @ecf/network (`comment "ecf:…"` embedded quotes, N002 E3-1).
 */
const EXPECTED_MASQ_ADD_ARGV = [
  "nft", "add", "rule", "ip", NAT_TABLE, "postrouting",
  "ip", "saddr", JOB_PREFIX_CIDR, "oifname", "!=", "lo",
  "masquerade", "comment", `"${NAT_RULE_COMMENT}"`,
];

class FakeHost implements GateExecutor {
  ipForward: "0" | "1" = "0";
  persisted = false;
  natTable = false;
  rules: FakeRule[] = [];
  readonly execLog: string[][] = [];
  /** Return a failure reason to force a failing exec for this argv. */
  failOn?: (argv: readonly string[]) => string | null;
  /** The Nth `nft -j list table` read (1-based) hides the rules (drift seam). */
  hideRuleOnRead?: number;
  private ruleReads = 0;

  exec(argv: readonly string[], opts: GateExecOptions = {}): Promise<GateExecResult> {
    this.execLog.push([...argv]);
    const reason = this.failOn?.(argv);
    if (reason !== null && reason !== undefined) {
      return Promise.resolve({ code: 1, stdout: "", stderr: reason });
    }
    return Promise.resolve(this.apply(argv, opts));
  }

  private apply(argv: readonly string[], opts: GateExecOptions): GateExecResult {
    // sysctl -n net.ipv4.ip_forward
    if (argv[0] === "sysctl" && argv[1] === "-n") {
      return { code: 0, stdout: `${this.ipForward}\n`, stderr: "" };
    }
    // sysctl -w net.ipv4.ip_forward=1
    if (argv[0] === "sysctl" && argv[1] === "-w") {
      if (argv[2] !== "net.ipv4.ip_forward=1") return { code: 7, stdout: "", stderr: "unknown key" };
      this.ipForward = "1";
      return { code: 0, stdout: "net.ipv4.ip_forward = 1\n", stderr: "" };
    }
    // sh -c persistence write
    if (argv[0] === "sh" && argv[1] === "-c") {
      const script = String(argv[2] ?? "");
      if (script.includes("/etc/sysctl.d")) {
        this.persisted = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 127, stdout: "", stderr: `fake host: unsupported sh -c ${script.slice(0, 40)}` };
    }
    if (argv[0] === "nft") {
      // nft -j list table ip ecf_nat
      if (argv[1] === "-j" && argv[2] === "list" && argv[5] === NAT_TABLE) {
        this.ruleReads += 1;
        if (!this.natTable) {
          return { code: 1, stdout: "", stderr: "Error: No such file or directory" };
        }
        const doc = this.liveDoc(this.ruleReads === this.hideRuleOnRead);
        return { code: 0, stdout: JSON.stringify(doc), stderr: "" };
      }
      if (argv[1] === "-f" && argv[2] === "-") {
        // The skeleton ruleset arrives on stdin; creating over an existing
        // table is a real nft error — the provisioner must pre-check.
        if (this.natTable) return { code: 1, stdout: "", stderr: "table already exists" };
        if (!String(opts.input ?? "").includes(NAT_TABLE)) {
          return { code: 1, stdout: "", stderr: "syntax error" };
        }
        this.natTable = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (argv[1] === "add" && argv[2] === "rule") {
        // STRICT parser model (VAL001-1): real nft only accepts the exact
        // rule shape with the comment as a literally-quoted string token; an
        // unquoted colon-bearing token is `syntax error, unexpected colon`.
        // Any drift from EXPECTED_MASQ_ADD_ARGV therefore FAILS convergence in
        // every test below — this class cannot regress silently again.
        if (!argvShapeEqual(argv, EXPECTED_MASQ_ADD_ARGV)) {
          const unquotedColon = argv.find(
            (t) => t.includes(":") && !(t.startsWith(`"`) && t.endsWith(`"`)),
          );
          return {
            code: 1,
            stdout: "",
            stderr: unquotedColon
              ? "Error: syntax error, unexpected colon, expecting end of file or newline or semicolon"
              : `Error: syntax error, unexpected '${unquotedToken(argv, EXPECTED_MASQ_ADD_ARGV)}'`,
          };
        }
        if (!this.natTable) return { code: 1, stdout: "", stderr: "no such table" };
        this.rules.push({
          // nft STORES the unquoted value (`"comment": "ecf:job-nat"` in the
          // live `nft -j` JSON) — the stored form the detector matches.
          comment: NAT_RULE_COMMENT,
          chain: "postrouting",
          masquerade: true,
          prefix: { addr: "10.221.0.0", len: 16 },
        });
        return { code: 0, stdout: "", stderr: "" };
      }
    }
    return { code: 127, stdout: "", stderr: `fake host: unsupported ${argv.join(" ").slice(0, 40)}` };
  }

  /** Live `nft -j` JSON for the table (hide: rules dropped — drift injection). */
  private liveDoc(hideRules: boolean): { nftables: Array<Record<string, unknown>> } {
    const doc: Array<Record<string, unknown>> = [
      { metainfo: {} },
      { table: { family: "ip", name: NAT_TABLE } },
      {
        chain: {
          family: "ip", table: NAT_TABLE, name: "postrouting",
          type: "nat", hook: "postrouting", prio: 100, policy: "accept",
        },
      },
    ];
    if (!hideRules) {
      for (const [i, r] of this.rules.entries()) {
        doc.push({
          rule: {
            family: "ip", table: NAT_TABLE, chain: r.chain, handle: i + 1,
            ...(r.comment ? { comment: r.comment } : {}),
            expr: [
              {
                match: {
                  op: "==",
                  left: { payload: { protocol: "ip", field: "saddr" } },
                  ...(r.prefix ? { right: { prefix: r.prefix } } : {}),
                },
              },
              { match: { op: "!=", left: { payload: { protocol: "meta", field: "oifname" } }, right: "lo" } },
              ...(r.masquerade ? [{ masquerade: null }] : []),
            ],
          },
        });
      }
    }
    return { nftables: doc };
  }

  /** How many times the mutating MASQUERADE add was invoked. */
  get masqueradeAdds(): number {
    return this.execLog.filter((a) => a[0] === "nft" && a[1] === "add" && a[2] === "rule").length;
  }
}

function provisioner(host: FakeHost, opts = {}): HostNetworkProvisioner {
  return new HostNetworkProvisioner(host, { warn: () => {}, ...opts });
}

// ---------------------------------------------------------------------------

describe("INT-U1 host provisioning convergence (fake host, E3-2)", () => {
  it("verify() detects the bare-image state (ip_forward=0, no NAT table)", async () => {
    const st = await provisioner(new FakeHost()).verify();
    expect(st.ok).toBe(false);
    expect(st.ipForward).toBe(false);
    expect(st.masquerade).toBe(false);
    expect(st.detail).toContain("not provisioned");
  });

  it("converges a bare host: sysctl enabled + persisted, table+chain+rule added, verified", async () => {
    const host = new FakeHost();
    const p = provisioner(host);
    const report = await p.ensureProvisioned();
    expect(report.converged).toBe(true);
    expect(report.ipForward).toBe("enabled");
    expect(report.masquerade).toBe("added");
    expect(host.ipForward).toBe("1");
    expect(host.persisted).toBe(true);
    expect(host.natTable).toBe(true);
    expect(host.masqueradeAdds).toBe(1);
    expect(host.rules[0]?.comment).toBe(NAT_RULE_COMMENT);
    const st = await p.verify();
    expect(st.ok).toBe(true);
  });

  it("is a NO-OP on an already-provisioned host (no mutating command)", async () => {
    const host = new FakeHost();
    const p = provisioner(host);
    await p.ensureProvisioned();
    host.execLog.length = 0;
    const report = await p.ensureProvisioned();
    expect(report.converged).toBe(true);
    expect(report.ipForward).toBe("already-forwarding");
    expect(report.masquerade).toBe("already-present");
    expect(host.execLog.some((a) => a[0] === "sysctl" && a[1] === "-w")).toBe(false);
    expect(host.execLog.some((a) => a[0] === "sh")).toBe(false);
    expect(host.masqueradeAdds).toBe(0);
    expect(host.natTable).toBe(true);
  });

  it("INT-X2: double-apply (restart / re-registration) adds NO duplicate rule, no error", async () => {
    const host = new FakeHost();
    const p = provisioner(host);
    const first = await p.ensureProvisioned();
    const second = await p.ensureProvisioned();
    const third = await p.ensureProvisioned();
    expect(first.converged && second.converged && third.converged).toBe(true);
    expect(host.masqueradeAdds).toBe(1);
    expect(host.rules).toHaveLength(1);
  });

  it("table present but rule missing → adds ONLY the rule (no table re-create)", async () => {
    const host = new FakeHost();
    host.natTable = true;
    const report = await provisioner(host).ensureProvisioned();
    expect(report.converged).toBe(true);
    expect(report.masquerade).toBe("added");
    expect(host.execLog.some((a) => a[0] === "nft" && a[1] === "-f")).toBe(false);
  });

  it("persist failure is a WARN, not a convergence failure (runtime value is verified)", async () => {
    const host = new FakeHost();
    host.failOn = (argv) => (argv[0] === "sh" ? "ro filesystem" : null);
    const warns: string[] = [];
    const report = await new HostNetworkProvisioner(host, { warn: (m) => warns.push(m) }).ensureProvisioned();
    expect(report.converged).toBe(true);
    expect(report.ipForward).toBe("enabled");
    expect(warns.join(" ")).toContain("/etc/sysctl.d");
  });
});

describe("VAL001-1 MASQUERADE add-argv quoting (regression guard; FAIL record #45 comment 5931824979)", () => {
  it("the add argv is byte-exact INCLUDING the literally-quoted comment token", async () => {
    const host = new FakeHost();
    const report = await provisioner(host).ensureProvisioned();
    expect(report.converged).toBe(true);
    expect(report.masquerade).toBe("added");
    const addArgv = host.execLog.find((a) => a[0] === "nft" && a[1] === "add" && a[2] === "rule");
    expect(addArgv).toBeDefined();
    // EXACT argv shape — this assertion FAILS on the pre-VAL001-1 source,
    // whose token after `comment` was the bare `ecf:job-nat`.
    expect(addArgv).toEqual(EXPECTED_MASQ_ADD_ARGV);
    const commentToken = addArgv![addArgv!.indexOf("comment") + 1] ?? "";
    // The double quotes are literal CHARACTERS of the argv element (nft gets
    // no shell): the token is 13 chars `"ecf:job-nat"`, not 11.
    expect(commentToken).toBe('"ecf:job-nat"');
    expect(commentToken.startsWith(`"`)).toBe(true);
    expect(commentToken.endsWith(`"`)).toBe(true);
    expect(commentToken.length).toBe(NAT_RULE_COMMENT.length + 2);
    // and the STORED comment (what real nft keeps + `nft -j` reports back) is
    // the unquoted value the exact-equality readback detector matches.
    expect(host.rules[0]?.comment).toBe(NAT_RULE_COMMENT);
  });

  it("the OLD unquoted shape is rejected like real nft (syntax error, unexpected colon)", async () => {
    const host = new FakeHost();
    host.natTable = true;
    const oldBuggyArgv = [
      "nft", "add", "rule", "ip", NAT_TABLE, "postrouting",
      "ip", "saddr", JOB_PREFIX_CIDR, "oifname", "!=", "lo",
      "masquerade", "comment", NAT_RULE_COMMENT, // ← the defect: no quote chars
    ];
    const r = await host.exec(oldBuggyArgv);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("syntax error, unexpected colon");
    expect(host.rules).toHaveLength(0);
    // A provisioner regressing to this shape fails convergence in EVERY test
    // above (the strict fake refuses the add) — the class cannot recur silently.
  });

  it("nftQuoted: wraps in literal double quotes, idempotent, refuses values needing escapes", () => {
    expect(nftQuoted(NAT_RULE_COMMENT)).toBe('"ecf:job-nat"');
    expect(nftQuoted('"ecf:job-nat"')).toBe('"ecf:job-nat"');
    expect(() => nftQuoted('say "hi"')).toThrow(/escaping/);
    expect(() => nftQuoted("back\\slash")).toThrow(/escaping/);
  });
});

describe("INT-X1 fail-closed provisioning failures (fake host)", () => {
  it("sysctl write failure → not converged, report names the failure", async () => {
    const host = new FakeHost();
    host.failOn = (argv) => (argv[0] === "sysctl" && argv[1] === "-w" ? "permission denied" : null);
    const report = await provisioner(host).ensureProvisioned();
    expect(report.converged).toBe(false);
    expect(report.ipForward).toBe("failed");
    expect(report.detail).toContain("permission denied");
  });

  it("missing nft binary → not converged, reason carried in the report", async () => {
    const host = new FakeHost();
    host.ipForward = "1";
    host.failOn = (argv) => (argv[0] === "nft" ? "nft: not found" : null);
    const st = await provisioner(host).verify();
    expect(st.ok).toBe(false);
    const report = await provisioner(host).ensureProvisioned();
    expect(report.converged).toBe(false);
    expect(report.masquerade).toBe("failed");
    expect(report.detail).toContain("nft: not found");
  });

  it("rule add succeeds but live readback does not show it → FAILED, never a false success", async () => {
    const host = new FakeHost();
    host.hideRuleOnRead = 2; // 1st read: bare; create+add; 2nd read (verify): rule hidden
    const report = await provisioner(host).ensureProvisioned();
    expect(report.converged).toBe(false);
    expect(report.masquerade).toBe("failed");
    expect(report.detail).toContain("not verified in live readback");
  });

  it("sysctl returns garbage → treated as unprovisioned", async () => {
    const host = new FakeHost();
    host.failOn = (argv) => (argv[0] === "sysctl" && argv[1] === "-n" ? "boom" : null);
    const st = await provisioner(host).verify();
    expect(st.ipForward).toBe(false);
    expect(st.ok).toBe(false);
  });
});

describe("masqueradeRulePresent (structural readback)", () => {
  const liveRule = {
    nftables: [
      { metainfo: {} },
      { table: { family: "ip", name: NAT_TABLE } },
      { rule: {
          family: "ip", table: NAT_TABLE, chain: "postrouting", handle: 4,
          comment: NAT_RULE_COMMENT,
          expr: [
            { match: { op: "==", left: { payload: { protocol: "ip", field: "saddr" } }, right: { prefix: { addr: "10.221.0.0", len: 16 } } } },
            { masquerade: null },
          ],
        } },
    ],
  };

  it("accepts the exact provisioned rule", () => {
    expect(masqueradeRulePresent(liveRule)).toBe(true);
  });

  it("rejects wrong comment / wrong prefix / missing masquerade / foreign tables", () => {
    const clone = (over: (r: Record<string, unknown>) => void): unknown => {
      const doc = JSON.parse(JSON.stringify(liveRule)) as { nftables: Array<Record<string, unknown>> };
      const item = doc.nftables.find((i) => i.rule !== undefined) as Record<string, unknown>;
      over(item.rule as Record<string, unknown>);
      return doc;
    };
    expect(masqueradeRulePresent(clone((r) => { r.comment = "someone-else"; }))).toBe(false);
    expect(masqueradeRulePresent(clone((r) => {
      const expr = (r.expr as Array<Record<string, unknown>>)[0] as Record<string, unknown>;
      expr.match = { op: "==", left: { payload: { protocol: "ip", field: "saddr" } }, right: { prefix: { addr: "192.168.0.0", len: 16 } } };
    }))).toBe(false);
    expect(masqueradeRulePresent(clone((r) => { r.expr = (r.expr as unknown[]).slice(0, 1); }))).toBe(false);
    expect(masqueradeRulePresent(clone((r) => { r.table = "other"; }))).toBe(false);
    expect(masqueradeRulePresent({ nftables: [{ metainfo: {} }] })).toBe(false);
    expect(masqueradeRulePresent(null)).toBe(false);
    expect(masqueradeRulePresent("garbage")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// INT-U2: gate-dependent work refusal through the boundary and the runner
// ---------------------------------------------------------------------------

class RecordingInnerBoundary implements JobGateBoundary {
  prepareCalls: JobAssignment[] = [];
  async prepare(input: { assignment: JobAssignment }): Promise<GatePreparation> {
    this.prepareCalls.push(input.assignment);
    throw new Error("inner boundary must not be reached when provisioning fails");
  }
}

function runnerWith(gate: JobGateBoundary) {
  const client = new FakeControlPlaneClient();
  const accountant = new NetworkAccountant({ counterSource: async () => undefined, warn: () => {} });
  const config = makeConfig({ work_dir: path.join(os.tmpdir(), "ecf-host-provision") });
  const runner = new JobRunner(client, new StripNetnsPrefixRuntime(), new MemStorage(), accountant, config, {
    gate,
    warn: () => {},
  });
  return { client, runner };
}

describe("INT-U2 fail-closed refusal without provisioning", () => {
  it("ProvisionedGateBoundary refuses BEFORE the inner boundary (no gate resources)", async () => {
    const host = new FakeHost();
    host.failOn = () => "host cannot be provisioned";
    const inner = new RecordingInnerBoundary();
    const boundary = new ProvisionedGateBoundary(inner, provisioner(host));
    await expect(boundary.prepare({ assignment: makeAssignment({ job_id: "job-1" }) })).rejects.toThrow(
      /host network provisioning unavailable.*refusing gate-dependent work/s,
    );
    expect(inner.prepareCalls).toHaveLength(0);
    // and nothing was mutated on the host (the failure happened at sysctl -n)
    expect(host.masqueradeAdds).toBe(0);
  });

  it("converged host → inner boundary receives the assignment (after convergence)", async () => {
    const host = new FakeHost();
    const inner = new RecordingInnerBoundary();
    const boundary = new ProvisionedGateBoundary(inner, provisioner(host));
    await expect(boundary.prepare({ assignment: makeAssignment({ job_id: "job-2" }) })).rejects.toThrow(
      "inner boundary",
    );
    expect(inner.prepareCalls).toHaveLength(1);
    expect(host.ipForward).toBe("1");
    expect(host.masqueradeAdds).toBe(1);
  });

  it("runner: unprovisionable host fails the assignment at Preparing, spawns NO process", async () => {
    const host = new FakeHost();
    host.failOn = () => "nft: not found";
    const inner = new ProductionGateBoundary({
      prepare: async () => {
        throw new Error("must not be reached");
      },
    });
    const { client, runner } = runnerWith(new ProvisionedGateBoundary(inner, provisioner(host)));
    await runner.execute(makeAssignment({ job_id: "job-3" }));
    expect(client.phases).toEqual(["Preparing", "Failed"]);
    const failed = client.statuses.find((s) => s.phase === "Failed");
    expect(failed?.message).toContain("host network provisioning unavailable");
    expect(failed?.message).toContain("nft: not found");
    expect(runner.busy).toBe(false);
  });

  it("runner: converged host lets the gated job proceed to Running/Completed (fake boundary)", async () => {
    const host = new FakeHost();
    const inner: JobGateBoundary = {
      prepare: async ({ assignment }) => ({
        admitted: true,
        policyRevision: "a".repeat(64),
        binding: {
          jobId: assignment.job_id, leaseId: assignment.lease_id, epoch: assignment.epoch,
          policyRevision: "a".repeat(64), enforcerId: "enf", enforcerRevision: "rev",
          boundAt: "2026-10-01T00:00:00.000Z", status: "ready",
          netnsName: "ecf-j-job-4", vethHost: "ecfv1", vethJob: "ecfj1",
          jobAddrCidr: "10.221.1.2/30", jobGateway: "10.221.1.1",
        },
        processPrefix: ["ip", "netns", "exec", "ecf-j-job-4"],
        monitorTick: async () => ({
          kind: "ok", externalBytes: 0,
          counters: { externalBytes: 0, externalPackets: 0, metadataDropBytes: 0, metadataDropPackets: 0, totalOutputBytes: 0, byComment: {} },
        }),
        heartbeat: async () => true,
        failClose: async () => ({ method: "deleted", attempts: 1, verified: true, detail: "" }),
        teardown: async (reason) => ({ method: "deleted", verified: true, reason }),
      }),
    };
    const { client, runner } = runnerWith(new ProvisionedGateBoundary(inner, provisioner(host)));
    await runner.execute(makeAssignment({ job_id: "job-4" }));
    expect(client.phases).toEqual(["Preparing", "Running", "Collecting", "Completed"]);
    expect(host.ipForward).toBe("1");
  });
});

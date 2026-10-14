/**
 * N002 F1 production gate orchestrator: install → verify → admit → monitor →
 * teardown around the F3-PROVEN job-gate core (compileJobGate /
 * verifyLiveRuleset / parseGateCounters / decideBudgetAction /
 * evaluateAdmission / installPrecondition — deliberately UNCHANGED).
 *
 * This is the production seam the F3 enforcer.sh modelled (dual 130/130
 * real-kernel runs): the orchestrator performs, in order, with fail-closed
 * semantics at every boundary:
 *
 *   install  — cost precondition FIRST (REFUSED_UNSUPPORTED_HARD_COST before
 *              ANY namespace/veth/process), then the netns created DARK, the
 *              nft ruleset, the veth/addressing, resolver config;
 *   verify   — the ordered readiness gate: netns exists, veth materialized,
 *              EXACT live readback (chain attachment + ordered rule sequence
 *              via verifyLiveRuleset), revision tag, enforcer heartbeat,
 *              proxy/resolver reachability;
 *   admit    — evaluateAdmission with FRESH live evidence taken at THIS
 *              boundary (P1-R2-1: never an earlier verify call's result) and
 *              a fresh heartbeat age;
 *   monitor  — parseGateCounters + decideBudgetAction with verify-then-mark
 *              idempotent per-(endpoint, direction) action application
 *              (P1-R2-2 cardinality, N001 §9 exactly-once), fail-closed on
 *              any counter-read failure (P1-4);
 *   teardown — VERIFIED destruction: a veth/netns delete is only trusted
 *              once absence is verified; when deletion keeps failing, a
 *              head-of-chain kill-switch drop pair is installed in BOTH
 *              chains and VERIFIED live (darkness by policy, P1-R2-4).
 *
 * Execution seam (the honest one): this Windows/host-agnostic codebase CANNOT
 * run real netns here. The orchestrator speaks exclusively through a small
 * injectable GateExecutor (production impl shells out to ip/nft exactly like
 * the F3 enforcer did; tests inject a scripted fake kernel). Real-kernel
 * integration evidence is F1-I1 (TEST-NET class on authorized Linux); real
 * Aliyun proof is F1-E3, owned downstream. Nothing here claims either.
 *
 * Heartbeat clock: the node's monotonic /proc/uptime clock — the SAME clock
 * the independent watchdog (gate-watchdog.ts) reads, mirroring F3 P1-3 (no
 * wall-clock jumps, no cross-clock skew). On a host without /proc/uptime the
 * heartbeat is STALE and every boundary fails closed.
 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import {
  compileEgressPolicy,
  type NetworkSpec,
} from "@ecf/contracts";
import { validateNetworkSpec } from "./policy.ts";
import {
  NFT_COMMENT,
  compileJobGate,
  decideBudgetAction,
  evaluateAdmission,
  installPrecondition,
  parseGateCounters,
  verifyLiveRuleset,
  JobGateTopologySchema,
  EnforcerIdentitySchema,
  type AdmissionDecision,
  type CompiledJobGate,
  type EnforcerIdentity,
  type GateCounters,
  type JobGateIdentity,
  type JobGateTopology,
  type NetworkEnforcementBinding,
} from "./job-gate.ts";
import {
  NetworkNamespaceTargetSchema,
  targetEnterArgv,
  verifyNamespaceTargetCurrent,
  type NetworkNamespaceTarget,
} from "./namespace-target.ts";

// ---------------------------------------------------------------------------
// Executor seam — the ONLY way this module touches the node
// ---------------------------------------------------------------------------

export interface GateExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GateExecOptions {
  /** Kill the child after this many ms (default GateRuntimeOptions.execTimeoutMs). */
  timeoutMs?: number;
  /** Stdin payload (used for `nft -f -`). */
  input?: string;
}

/**
 * One host command. The production implementation shells out to ip/nft; the
 * test fake models a tiny kernel. No other I/O exists in this module.
 */
export interface GateExecutor {
  exec(argv: readonly string[], opts?: GateExecOptions): Promise<GateExecResult>;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

/**
 * Production executor: spawns argv on the host (ip netns exec ... / nft ...),
 * captures stdout/stderr, enforces a timeout (SIGTERM → SIGKILL). A spawn
 * error or timeout is a nonzero exit with the reason on stderr — always a
 * fail-closed observation, never an exception path that skips teardown.
 */
export class HostCommandExecutor implements GateExecutor {
  private readonly spawnFn: SpawnFn;
  private readonly defaultTimeoutMs: number;

  constructor(opts: { spawnFn?: SpawnFn; defaultTimeoutMs?: number } = {}) {
    this.spawnFn = opts.spawnFn ?? ((cmd, args, o) => nodeSpawn(cmd, args, o));
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 10_000;
  }

  exec(argv: readonly string[], opts: GateExecOptions = {}): Promise<GateExecResult> {
    const [cmd, ...args] = argv;
    if (!cmd) return Promise.resolve({ code: -1, stdout: "", stderr: "empty argv" });
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = this.spawnFn(cmd, args, { shell: false, stdio: ["pipe", "pipe", "pipe"] });
      } catch (err) {
        resolve({ code: -1, stdout: "", stderr: `spawn failed: ${msg(err)}` });
        return;
      }
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;
      const timer = setTimeout(() => {
        try {
          child.kill("SIGTERM");
          setTimeout(() => {
            try {
              child.kill("SIGKILL");
            } catch {
              /* gone */
            }
          }, 500);
        } catch {
          /* gone */
        }
      }, timeoutMs);
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (d: unknown) => {
        stdout += String(d);
      });
      child.stderr?.on("data", (d: unknown) => {
        stderr += String(d);
      });
      if (opts.input !== undefined) child.stdin?.end(opts.input);
      else child.stdin?.end();
      child.on("error", (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: `${stderr}${stderr ? "\n" : ""}${cmd} failed to run: ${err.message}` });
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? -1, stdout, stderr });
      });
    });
  }
}

// ---------------------------------------------------------------------------
// Heartbeat — node monotonic clock (/proc/uptime), shared with the watchdog
// ---------------------------------------------------------------------------

/** Parses /proc/uptime seconds (centisecond resolution) into integer ms. */
export function parseUptimeSecondsToMs(stdout: string): number | null {
  const firstToken = stdout.trim().split(/\s+/)[0] ?? "";
  if (firstToken === "" || !/^[0-9]+\.[0-9]+$/.test(firstToken)) return null;
  return Math.round(Number(firstToken) * 1000);
}

// ---------------------------------------------------------------------------
// Orchestrator types
// ---------------------------------------------------------------------------

/** The compiled gate intent delivered with the assignment (deterministic). */
export interface GateIntent {
  topology: JobGateTopology;
  enforcer: EnforcerIdentity;
}

export type GateRefusalReason =
  | "REFUSED_NO_GATE_INTENT"
  | "REFUSED_COMPILE_FAILED"
  | "REFUSED_INSTALL_FAILED"
  | "REFUSED_VERIFY_FAILED"
  | import("./job-gate.ts").AdmissionReason;

export interface GateRefusal {
  admitted: false;
  reason: GateRefusalReason;
  detail: string;
  /** Verified fail-close outcome for the partial install (null: nothing built). */
  failClose: FailCloseResult | null;
  /** Readiness check ledger when the refusal happened at/after verify. */
  checks: ReadonlyArray<ReadinessCheck>;
}

export interface ReadinessCheck {
  id: string;
  result: "PASS" | "FAIL";
  detail: string;
}

export interface AdmittedGate {
  admitted: true;
  policyRevision: string;
  binding: NetworkEnforcementBinding;
  /** The process backend launch prefix confining argv to this job's netns. */
  processPrefix: readonly string[];
  /** Fresh counters + budget decision (idempotent action application). */
  monitorTick(): Promise<GateMonitorOutcome>;
  /** Refresh the enforcement heartbeat (node monotonic clock). */
  heartbeat(): Promise<boolean>;
  /** Fail-closed cut: verified dark (veth absent or kill-switch live). */
  failClose(reason: string, detail?: string): Promise<FailCloseResult>;
  /** Verified destruction of the gate. Idempotent. */
  teardown(reason: string): Promise<TeardownResult>;
}

export type GateMonitorOutcome =
  | { kind: "ok"; externalBytes: number; counters: GateCounters }
  | { kind: "budget"; action: "deny" | "throttle"; actionId: string; appliedNow: boolean; externalBytes: number }
  | { kind: "terminate"; actionId: string; externalBytes: number; cut: FailCloseResult }
  | { kind: "failed-closed"; detail: string; cut: FailCloseResult };

export interface FailCloseResult {
  /** deleted: veth verified absent; blocked: kill-switch verified live; failed: NOT verified. */
  method: "deleted" | "blocked" | "failed";
  attempts: number;
  verified: boolean;
  detail: string;
}

export interface TeardownResult {
  method: "deleted" | "blocked" | "failed";
  verified: boolean;
  reason: string;
}

export interface GateRuntimeOptions {
  executor: GateExecutor;
  /**
   * Node monotonic milliseconds (/proc/uptime on production workers). Default:
   * read via the executor (`cut -d' ' -f1 /proc/uptime`) so the enforcer-side
   * heartbeat and the independent watchdog share ONE clock (F3 P1-3). A read
   * failure is STALE (fail-closed), never a guessed value.
   */
  readUptimeMs?: () => Promise<number | "STALE">;
  now?: () => string;
  /**
   * When set, every heartbeat refresh writes the uptime seconds to this path
   * (the F3 /run/ecf/heartbeat seam) so the INDEPENDENT watchdog process can
   * fail jobs closed without the agent. File writes go through the executor.
   */
  heartbeatPath?: string;
  execTimeoutMs?: number;
  /** TCP-connect timeout for the proxy readiness probe (default 3000ms). */
  probeTimeoutMs?: number;
  /**
   * DNS readiness probe: resolver must ANSWER this name (and, when expectA is
   * set, return that A record). REQUIRED when resolverIps is configured — a
   * resolver that was never proven to answer is not an approved resolver, so
   * absence of a probe FAILS the readiness gate (fail-closed).
   */
  dnsProbe?: { name: string; expectA?: string };
  /** Attempts for verified deletes (default 3, 50ms apart — F3 timing). */
  deleteAttempts?: number;
  warn?: (message: string) => void;
}

const KILL_SWITCH_RULE_OUTPUT = `insert rule inet ecf_job output counter drop comment "${NFT_COMMENT.killSwitch}"`;
const KILL_SWITCH_RULE_INPUT = `insert rule inet ecf_job input counter drop comment "${NFT_COMMENT.killSwitch}"`;

// ---------------------------------------------------------------------------
// GateRuntime — one instance per job gate lifecycle
// ---------------------------------------------------------------------------

export class GateRuntime {
  private readonly executor: GateExecutor;
  private readonly readUptime: () => Promise<number | "STALE">;
  private readonly now: () => string;
  private readonly heartbeatPath: string | null;
  private readonly execTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly dnsProbe: { name: string; expectA?: string } | null;
  private readonly deleteAttempts: number;
  private readonly warn: (message: string) => void;

  private compiled: CompiledJobGate | null = null;
  private topology: JobGateTopology | null = null;
  private enforcer: EnforcerIdentity | null = null;
  /**
   * NET001 namespace discriminator: which namespace THIS gate lifecycle is
   * installed into. `prepare` sets owned-netns (the gate creates/destroys the
   * netns; argv sequences stay byte-identical to the pre-NET001 behavior);
   * `prepareNamespaceTarget` sets holder-target (a pre-existing trusted holder
   * namespace entered by pid; the gate never creates/deletes that namespace).
   */
  private nsEntry:
    | { kind: "owned-netns"; name: string }
    | { kind: "holder-target"; target: NetworkNamespaceTarget }
    | null = null;
  private lastHeartbeatUptimeMs: number | null = null;
  private heartbeatWithdrawn = false;
  private appliedActions = new Set<string>();
  private tornDown: TeardownResult | null = null;
  private failClosed = false;

  constructor(opts: GateRuntimeOptions) {
    this.executor = opts.executor;
    this.readUptime =
      opts.readUptimeMs ??
      (() => this.readUptimeViaExecutor());
    this.now = opts.now ?? (() => new Date().toISOString());
    this.heartbeatPath = opts.heartbeatPath ?? null;
    this.execTimeoutMs = opts.execTimeoutMs ?? 10_000;
    this.probeTimeoutMs = opts.probeTimeoutMs ?? 3_000;
    this.dnsProbe = opts.dnsProbe ?? null;
    this.deleteAttempts = opts.deleteAttempts ?? 3;
    this.warn = opts.warn ?? (() => {});
  }

  private async readUptimeViaExecutor(): Promise<number | "STALE"> {
    const r = await this.executor.exec(["sh", "-c", "cut -d' ' -f1 /proc/uptime"], {
      timeoutMs: this.execTimeoutMs,
    });
    if (r.code !== 0) return "STALE";
    return parseUptimeSecondsToMs(r.stdout) ?? "STALE";
  }

  /**
   * argv that runs `cmd` inside THIS gate's namespace. On the legacy path this
   * is exactly the pre-NET001 `["ip","netns","exec",<ns>,...]`; on the holder
   * target path it is `["nsenter","-t",<pid>,"-n",...]` (same probes/readback,
   * namespace selected by the recorded holder pid).
   */
  private inNsArgv(...cmd: string[]): string[] {
    const e = this.nsEntry;
    if (e?.kind === "holder-target") return targetEnterArgv(e.target, ...cmd);
    const ns = e?.kind === "owned-netns" ? e.name : (this.compiled?.binding.netnsName ?? "");
    return ["ip", "netns", "exec", ns, ...cmd];
  }

  /** Current heartbeat age in ms on the node monotonic clock, or "STALE". */
  private async heartbeatAgeMs(): Promise<number | "STALE"> {
    if (this.lastHeartbeatUptimeMs === null || this.heartbeatWithdrawn) return "STALE";
    const nowMs = await this.readUptime();
    if (nowMs === "STALE") return "STALE";
    return Math.max(0, nowMs - this.lastHeartbeatUptimeMs);
  }

  /**
   * PUBLIC heartbeat age — the composition seam for the INDEPENDENT watchdog:
   * an external supervisor wires GateRuntime#heartbeatAge into
   * watchdogSweep's heartbeatAgeMs so cuts trigger from the SAME clock the
   * gate refreshes (or, cross-process, from the heartbeatPath file).
   */
  heartbeatAge(): Promise<number | "STALE"> {
    return this.heartbeatAgeMs();
  }

  /**
   * Refresh the enforcement heartbeat: the monitor calls this every cycle and
   * the readiness gate demands a fresh one. When heartbeatPath is configured
   * the uptime seconds are also persisted for the INDEPENDENT watchdog.
   */
  async heartbeat(): Promise<boolean> {
    const up = await this.readUptime();
    if (up === "STALE") {
      this.lastHeartbeatUptimeMs = null;
      return false;
    }
    // The in-memory heartbeat is NOT proof of watchdog liveness. When the
    // external heartbeat file is configured, publish freshness only after
    // the write succeeds; a failed refresh invalidates any previous age.
    if (this.heartbeatPath !== null) {
      const seconds = (up / 1000).toFixed(2);
      const w = await this.executor.exec(
        ["sh", "-c", `printf %s '${seconds}' > '${this.heartbeatPath}'`],
        { timeoutMs: this.execTimeoutMs },
      );
      if (w.code !== 0) {
        this.lastHeartbeatUptimeMs = null;
        this.warn(`heartbeat write failed: ${w.stderr.trim()}`);
        return false;
      }
    }
    this.lastHeartbeatUptimeMs = up;
    return true;
  }

  /** Last-resort: withdraw the heartbeat so the independent watchdog cuts EVERYTHING. */
  private async withdrawHeartbeat(): Promise<void> {
    this.heartbeatWithdrawn = true;
    if (this.heartbeatPath !== null) {
      await this.executor.exec(["sh", "-c", `rm -f '${this.heartbeatPath}'`], {
        timeoutMs: this.execTimeoutMs,
      });
    }
  }

  // -------------------------------------------------------------------------
  // prepare: install → verify → admit (fail-closed at every step)
  // -------------------------------------------------------------------------

  async prepare(
    input: { identity: JobGateIdentity; spec: NetworkSpec; intent: GateIntent | null },
    hardCostCapability: { registered: boolean; capabilityId: string | null } = {
      registered: false,
      capabilityId: null,
    },
  ): Promise<AdmittedGate | GateRefusal> {
    // ---- compile (pure; no resources yet) ---------------------------------
    if (input.intent === null) {
      return await this.refusal("REFUSED_NO_GATE_INTENT", "assignment carries no gate intent (spec.network + topology + enforcer identity) — refusing without any node resource");
    }
    let topology: JobGateTopology;
    let enforcer: EnforcerIdentity;
    try {
      topology = JobGateTopologySchema.parse(input.intent.topology);
      enforcer = EnforcerIdentitySchema.parse(input.intent.enforcer);
    } catch (err) {
      return await this.refusal("REFUSED_COMPILE_FAILED", `gate intent failed schema validation: ${msg(err)}`);
    }
    this.topology = topology;
    this.enforcer = enforcer;

    let policy;
    try {
      // Frozen N001 validation + deterministic policy compile (spec -> policy).
      validateNetworkSpec(input.spec);
      policy = compileEgressPolicy(input.spec);
    } catch (err) {
      return await this.refusal("REFUSED_COMPILE_FAILED", `network spec validation failed: ${msg(err)}`);
    }

    // ---- installer precondition BEFORE any resource (F1-X5 / F3 P1-5) -----
    const pre = installPrecondition(policy, hardCostCapability);
    if (!pre.ok) {
      return await this.refusal("REFUSED_UNSUPPORTED_HARD_COST", pre.detail);
    }

    let gate: CompiledJobGate;
    try {
      gate = compileJobGate(
        { identity: input.identity, spec: input.spec, policy, topology, enforcer },
        this.now(),
      );
    } catch (err) {
      return await this.refusal("REFUSED_COMPILE_FAILED", `gate compilation refused: ${msg(err)}`);
    }
    this.compiled = gate;
    const binding = { ...gate.binding };
    const ns = binding.netnsName;
    const vh = binding.vethHost;
    const vj = binding.vethJob;
    this.nsEntry = { kind: "owned-netns", name: ns };

    // ---- install (netns DARK first, ruleset, then veth) --------------------
    binding.status = "installing";
    // 0) clear any leftover resources for THIS gate identity (idempotent retry).
    await this.executor.exec(["ip", "netns", "del", ns], { timeoutMs: this.execTimeoutMs });
    await this.executor.exec(["ip", "link", "del", vh], { timeoutMs: this.execTimeoutMs });

    // 1) namespace created DARK: only loopback, no addresses, no routes.
    const add = await this.executor.exec(["ip", "netns", "add", ns], { timeoutMs: this.execTimeoutMs });
    if (add.code !== 0) {
      const cut = await this.failClose(`netns add failed: ${add.stderr.trim()}`);
      return await this.refusal("REFUSED_INSTALL_FAILED", `ip netns add ${ns} failed: ${add.stderr.trim()}`, cut);
    }

    // 2) nft ruleset BEFORE any interface exists: an unverified namespace has
    //    no path out at all (F3 install order).
    const nft = await this.executor.exec(["ip", "netns", "exec", ns, "nft", "-f", "-"], {
      timeoutMs: this.execTimeoutMs,
      input: gate.ruleset,
    });
    if (nft.code !== 0) {
      const cut = await this.failClose(`nft -f rejected the compiled gate: ${nft.stderr.trim()}`);
      return await this.refusal("REFUSED_INSTALL_FAILED", `ruleset install rejected: ${nft.stderr.trim()}`, cut);
    }

    // 3) materialize connectivity: veth + addresses + default route + resolver.
    const gwCidr = `${binding.jobGateway}/30`;
    const steps: Array<{ argv: string[]; what: string }> = [
      { argv: ["ip", "link", "add", vh, "type", "veth", "peer", "name", vj], what: "veth create" },
      { argv: ["ip", "link", "set", vj, "netns", ns], what: "veth move" },
      { argv: ["ip", "addr", "add", gwCidr, "dev", vh], what: "host address" },
      { argv: ["ip", "link", "set", vh, "up"], what: "host link up" },
      { argv: ["ip", "netns", "exec", ns, "ip", "addr", "add", binding.jobAddrCidr, "dev", vj], what: "job address" },
      { argv: ["ip", "netns", "exec", ns, "ip", "link", "set", "lo", "up"], what: "job loopback up" },
      { argv: ["ip", "netns", "exec", ns, "ip", "link", "set", vj, "up"], what: "job link up" },
      { argv: ["ip", "netns", "exec", ns, "ip", "route", "add", "default", "via", binding.jobGateway], what: "default route" },
      {
        argv: [
          "sh", "-c",
          `mkdir -p /etc/netns/${ns} && printf 'nameserver ${[...topology.resolverIps].sort()[0] ?? ""}\\n' > /etc/netns/${ns}/resolv.conf`,
        ],
        what: "resolver config",
      },
    ];
    for (const step of steps) {
      const r = await this.executor.exec(step.argv, { timeoutMs: this.execTimeoutMs });
      if (r.code !== 0) {
        const cut = await this.failClose(`${step.what} failed: ${r.stderr.trim()}`);
        return await this.refusal("REFUSED_INSTALL_FAILED", `${step.what} failed: ${r.stderr.trim()}`, cut);
      }
    }

    // 4) A missing watchdog heartbeat is an immediate refused installation,
    // not an in-memory readiness success followed by a late build failure.
    const heartbeatReady = await this.heartbeat();
    if (!heartbeatReady && this.heartbeatPath !== null) {
      binding.status = "unavailable";
      const cut = await this.failClose("independent watchdog heartbeat unavailable during prepare");
      return await this.refusal(
        "REFUSED_VERIFY_FAILED", "enforcer heartbeat not persisted for independent watchdog", cut,
      );
    }

    // ---- verify (ordered readiness gate) -----------------------------------
    const checks = await this.verifyReadiness(gate);
    const failed = checks.filter((c) => c.result === "FAIL");
    if (failed.length > 0) {
      binding.status = "unavailable";
      // A namespace that has not passed verification has no path out: destroy
      // it verified-dark (F1-X1: no partial network path).
      const cut = await this.failClose(`readiness verification failed: ${failed.map((f) => f.id).join(",")}`);
      return await this.refusal(
        "REFUSED_VERIFY_FAILED",
        `readiness failed: ${failed.map((f) => `${f.id} (${f.detail})`).join("; ")}`,
        cut,
        checks,
      );
    }
    binding.status = "ready";

    // ---- admit with FRESH live evidence at THIS boundary (P1-R2-1) ---------
    const fresh = await this.freshLiveEvidence(gate);
    const decision: AdmissionDecision = evaluateAdmission({
      requested: {
        egressClass: policy.egress_class,
        maxExternalBytes: policy.max_external_bytes ?? null,
        maxExternalCost: policy.max_external_cost ?? null,
      },
      identity: input.identity,
      expected: {
        policyRevision: gate.policyRevision,
        enforcerId: enforcer.enforcerId,
        enforcerRevision: enforcer.enforcerRevision,
      },
      binding,
      live: {
        rulesetVerified: fresh.rulesetVerified,
        heartbeatAgeMs: fresh.heartbeatAgeMs,
        heartbeatBudgetMs: enforcer.heartbeatTimeoutMs,
      },
      hardCostCapability,
    });
    if (decision.decision !== "ADMIT") {
      const cut = await this.failClose(`admission ${decision.reason}: ${decision.detail}`);
      return await this.refusal(decision.reason, decision.detail, cut, checks);
    }

    // ---- admitted ----------------------------------------------------------
    return {
      admitted: true,
      policyRevision: gate.policyRevision,
      binding,
      processPrefix: ["ip", "netns", "exec", ns],
      monitorTick: () => this.monitorTick(gate),
      heartbeat: () => this.heartbeat(),
      failClose: (reason, detail) => this.failClose(detail ? `${reason}: ${detail}` : reason),
      teardown: (reason) => this.teardown(reason),
    };
  }

  // -------------------------------------------------------------------------
  // prepareNamespaceTarget (NET001): the same install → verify → admit
  // pipeline, installed into a PRE-EXISTING trusted holder namespace (entered
  // by pid) instead of a gate-owned named netns. The pure compile core
  // (compileJobGate / verifyLiveRuleset / evaluateAdmission — K4) is reused
  // unmodified; only the namespace-entry argv and the lifecycle boundaries
  // differ (the holder namespace is never created or deleted by the gate).
  //
  // K1 legs enforced here: the recorded namespace identity is verified CURRENT
  // (holder alive + inode equality) BEFORE any write, and again inside the
  // ordered readiness gate (after install, before any workload process). The
  // owner-match leg belongs to the runtime adapter (it owns the holder).
  // DNS: no per-netns resolv.conf is written — the workload joins the holder's
  // namespace and inherits the holder's resolver configuration.
  // -------------------------------------------------------------------------

  async prepareNamespaceTarget(
    input: {
      identity: JobGateIdentity;
      spec: NetworkSpec;
      intent: GateIntent | null;
      target: NetworkNamespaceTarget;
    },
    hardCostCapability: { registered: boolean; capabilityId: string | null } = {
      registered: false,
      capabilityId: null,
    },
  ): Promise<AdmittedGate | GateRefusal> {
    // ---- compile (pure; no resources yet) ---------------------------------
    if (input.intent === null) {
      return await this.refusal("REFUSED_NO_GATE_INTENT", "assignment carries no gate intent (spec.network + topology + enforcer identity) — refusing without any node resource");
    }
    let topology: JobGateTopology;
    let enforcer: EnforcerIdentity;
    try {
      topology = JobGateTopologySchema.parse(input.intent.topology);
      enforcer = EnforcerIdentitySchema.parse(input.intent.enforcer);
    } catch (err) {
      return await this.refusal("REFUSED_COMPILE_FAILED", `gate intent failed schema validation: ${msg(err)}`);
    }
    this.topology = topology;
    this.enforcer = enforcer;

    let target: NetworkNamespaceTarget;
    try {
      target = NetworkNamespaceTargetSchema.parse(input.target);
    } catch (err) {
      return await this.refusal("REFUSED_COMPILE_FAILED", `namespace target failed schema validation: ${msg(err)}`);
    }

    let policy;
    try {
      validateNetworkSpec(input.spec);
      policy = compileEgressPolicy(input.spec);
    } catch (err) {
      return await this.refusal("REFUSED_COMPILE_FAILED", `network spec validation failed: ${msg(err)}`);
    }

    // ---- installer precondition BEFORE any resource (F1-X5 / F3 P1-5) -----
    const pre = installPrecondition(policy, hardCostCapability);
    if (!pre.ok) {
      return await this.refusal("REFUSED_UNSUPPORTED_HARD_COST", pre.detail);
    }

    let gate: CompiledJobGate;
    try {
      gate = compileJobGate(
        { identity: input.identity, spec: input.spec, policy, topology, enforcer },
        this.now(),
      );
    } catch (err) {
      return await this.refusal("REFUSED_COMPILE_FAILED", `gate compilation refused: ${msg(err)}`);
    }
    this.compiled = gate;
    const binding = { ...gate.binding };
    const vh = binding.vethHost;
    const vj = binding.vethJob;
    this.nsEntry = { kind: "holder-target", target };

    // ---- K1 pre-write identity: the recorded namespace must be CURRENT ----
    // (holder alive, inode equal) before ANY write into it. A stale target
    // means the recorded holder is gone; writing could hit a foreign
    // namespace after pid reuse.
    const preCurrent = await verifyNamespaceTargetCurrent(this.executor, target, this.execTimeoutMs);
    if (!preCurrent.ok) {
      return await this.refusal(
        "REFUSED_INSTALL_FAILED",
        `namespace target not current before install (${preCurrent.reason}: ${preCurrent.detail}) — refusing to write into an in-doubt namespace`,
      );
    }

    // ---- install (ruleset into the DARK target first, then veth) -----------
    binding.status = "installing";
    // 0) clear any leftover state for THIS gate identity (idempotent retry):
    //    a leftover ecf_job table inside the target, a leftover host veth.
    await this.executor.exec(targetEnterArgv(target, "nft", "delete", "table", "inet", "ecf_job"), {
      timeoutMs: this.execTimeoutMs,
    });
    await this.executor.exec(["ip", "link", "del", vh], { timeoutMs: this.execTimeoutMs });

    // 1) nft ruleset BEFORE any interface exists: an unverified namespace has
    //    no path out at all (F3 install order). The holder is dark by
    //    construction (created with no network); the compiled default-drop
    //    posture lands before the first link.
    const nft = await this.executor.exec(targetEnterArgv(target, "nft", "-f", "-"), {
      timeoutMs: this.execTimeoutMs,
      input: gate.ruleset,
    });
    if (nft.code !== 0) {
      const cut = await this.failClose(`nft -f rejected the compiled gate: ${nft.stderr.trim()}`);
      return await this.refusal("REFUSED_INSTALL_FAILED", `ruleset install rejected: ${nft.stderr.trim()}`, cut);
    }

    // 2) materialize connectivity: veth pair, job end moved BY PID, host
    //    addressing, then addressing/route inside the target via nsenter.
    //    No resolver config: the workload inherits the holder's resolver.
    const gwCidr = `${binding.jobGateway}/30`;
    const inNs = (...argv: string[]): string[] => targetEnterArgv(target, ...argv);
    const steps: Array<{ argv: string[]; what: string }> = [
      { argv: ["ip", "link", "add", vh, "type", "veth", "peer", "name", vj], what: "veth create" },
      { argv: ["ip", "link", "set", vj, "netns", String(target.namespacePid)], what: "veth move" },
      { argv: ["ip", "addr", "add", gwCidr, "dev", vh], what: "host address" },
      { argv: ["ip", "link", "set", vh, "up"], what: "host link up" },
      { argv: inNs("ip", "addr", "add", binding.jobAddrCidr, "dev", vj), what: "job address" },
      { argv: inNs("ip", "link", "set", "lo", "up"), what: "job loopback up" },
      { argv: inNs("ip", "link", "set", vj, "up"), what: "job link up" },
      { argv: inNs("ip", "route", "add", "default", "via", binding.jobGateway), what: "default route" },
    ];
    for (const step of steps) {
      const r = await this.executor.exec(step.argv, { timeoutMs: this.execTimeoutMs });
      if (r.code !== 0) {
        const cut = await this.failClose(`${step.what} failed: ${r.stderr.trim()}`);
        return await this.refusal("REFUSED_INSTALL_FAILED", `${step.what} failed: ${r.stderr.trim()}`, cut);
      }
    }

    // 3) Holder-target BuildKit gates must refuse before READY if the
    // independent watchdog cannot observe a durable heartbeat.
    const heartbeatReady = await this.heartbeat();
    if (!heartbeatReady && this.heartbeatPath !== null) {
      binding.status = "unavailable";
      const cut = await this.failClose("independent watchdog heartbeat unavailable during holder prepare");
      return await this.refusal(
        "REFUSED_VERIFY_FAILED", "enforcer heartbeat not persisted for independent watchdog", cut,
      );
    }

    // ---- verify (ordered readiness gate; namespace leg = target-current) ---
    const checks = await this.verifyReadiness(gate);
    const failed = checks.filter((c) => c.result === "FAIL");
    if (failed.length > 0) {
      binding.status = "unavailable";
      const cut = await this.failClose(`readiness verification failed: ${failed.map((f) => f.id).join(",")}`);
      return await this.refusal(
        "REFUSED_VERIFY_FAILED",
        `readiness failed: ${failed.map((f) => `${f.id} (${f.detail})`).join("; ")}`,
        cut,
        checks,
      );
    }
    binding.status = "ready";

    // ---- admit with FRESH live evidence at THIS boundary (P1-R2-1) ---------
    const fresh = await this.freshLiveEvidence(gate);
    const decision: AdmissionDecision = evaluateAdmission({
      requested: {
        egressClass: policy.egress_class,
        maxExternalBytes: policy.max_external_bytes ?? null,
        maxExternalCost: policy.max_external_cost ?? null,
      },
      identity: input.identity,
      expected: {
        policyRevision: gate.policyRevision,
        enforcerId: enforcer.enforcerId,
        enforcerRevision: enforcer.enforcerRevision,
      },
      binding,
      live: {
        rulesetVerified: fresh.rulesetVerified,
        heartbeatAgeMs: fresh.heartbeatAgeMs,
        heartbeatBudgetMs: enforcer.heartbeatTimeoutMs,
      },
      hardCostCapability,
    });
    if (decision.decision !== "ADMIT") {
      const cut = await this.failClose(`admission ${decision.reason}: ${decision.detail}`);
      return await this.refusal(decision.reason, decision.detail, cut, checks);
    }

    // ---- admitted ----------------------------------------------------------
    return {
      admitted: true,
      policyRevision: gate.policyRevision,
      binding,
      processPrefix: targetEnterArgv(target),
      monitorTick: () => this.monitorTick(gate),
      heartbeat: () => this.heartbeat(),
      failClose: (reason, detail) => this.failClose(detail ? `${reason}: ${detail}` : reason),
      teardown: (reason) => this.teardown(reason),
    };
  }

  /** Ordered readiness gate — every check is an executor observation. */
  private async verifyReadiness(gate: CompiledJobGate): Promise<ReadinessCheck[]> {
    const binding = gate.binding;
    const checks: ReadinessCheck[] = [];
    const inNs = (...argv: string[]): string[] => this.inNsArgv(...argv);

    // namespace presence: legacy lists the owned netns; the holder target
    // re-observes the namespace inode and demands equality with the recorded
    // one (NET001-K1 inode leg — after install, before any workload process).
    if (this.nsEntry?.kind === "holder-target") {
      const target = this.nsEntry.target;
      const cur = await verifyNamespaceTargetCurrent(this.executor, target, this.execTimeoutMs);
      checks.push({
        id: "namespace-target-current",
        result: cur.ok ? "PASS" : "FAIL",
        detail: cur.ok
          ? `holder ${target.holderContainerId} namespace inode ${target.namespaceInode} re-observed equal`
          : `${cur.reason}: ${cur.detail}`,
      });
    } else {
      const ns = binding.netnsName;
      const list = await this.executor.exec(["ip", "netns", "list"], { timeoutMs: this.execTimeoutMs });
      checks.push({
        id: "netns-exists",
        result: list.code === 0 && new RegExp(`(^|\\s)${escapeRe(ns)}\\b`).test(list.stdout) ? "PASS" : "FAIL",
        detail: list.code === 0 ? `ip netns list` : `ip netns list failed: ${list.stderr.trim()}`,
      });
    }

    // veth-materialized (job-side address + default route + host link)
    const addr = await this.executor.exec(inNs("ip", "addr", "show", "dev", binding.vethJob), { timeoutMs: this.execTimeoutMs });
    const addrOk = addr.code === 0 && addr.stdout.includes(binding.jobAddrCidr.split("/")[0] ?? "");
    checks.push({
      id: "veth-materialized",
      result: addrOk ? "PASS" : "FAIL",
      detail: addrOk ? `${binding.vethJob} carries ${binding.jobAddrCidr}` : `veth/address missing: ${addr.stderr.trim() || addr.stdout.trim()}`,
    });
    const route = await this.executor.exec(inNs("ip", "route", "show", "default"), { timeoutMs: this.execTimeoutMs });
    const routeOk = route.code === 0 && route.stdout.includes(`via ${binding.jobGateway}`);
    checks.push({
      id: "default-route",
      result: routeOk ? "PASS" : "FAIL",
      detail: routeOk ? `default via ${binding.jobGateway}` : `default route missing`,
    });

    // ruleset-installed + revision-current: EXACT ordered readback (P1-2 +
    // P1-R2-1 incl. chain attachment), via the F3 verifier — unmodified.
    const live = await this.readLiveRuleset();
    if (live === null) {
      checks.push({ id: "ruleset-installed", result: "FAIL", detail: "nft -j list ruleset unreadable" });
      checks.push({ id: "revision-current", result: "FAIL", detail: "no live ruleset" });
    } else {
      const v = verifyLiveRuleset(
        { policyRevision: gate.policyRevision, readbackRules: gate.readbackRules },
        live,
      );
      checks.push({
        id: "ruleset-installed",
        result: v.ok ? "PASS" : "FAIL",
        detail: v.ok ? "exact ordered readback equals the compiled spec" : v.mismatches.join("; "),
      });
      const revTag = `${NFT_COMMENT.revision}=${gate.policyRevision.slice(0, 16)}`;
      const revOk = JSON.stringify(live).includes(revTag);
      checks.push({ id: "revision-current", result: revOk ? "PASS" : "FAIL", detail: `live ruleset carries ${revTag}` });
    }

    // enforcer-current (P1-3): stale/missing heartbeat can never be ready.
    const age = await this.heartbeatAgeMs();
    const budget = this.enforcer?.heartbeatTimeoutMs ?? 0;
    checks.push({
      id: "enforcer-current",
      result: age !== "STALE" && age <= budget ? "PASS" : "FAIL",
      detail: age === "STALE" ? "heartbeat stale or missing" : `heartbeat age ${age}ms <= ${budget}ms`,
    });

    // proxy-reachable: every scoped proxy endpoint must accept TCP from inside.
    // The probe runs node (present on every worker — the agent itself is node):
    // no /dev/tcp bash-ism (dash/busybox `sh` lack it), no extra tooling.
    for (const p of this.topology?.proxyEndpoints ?? []) {
      const probeScript =
        `const net=require('node:net');` +
        `const s=net.connect({host:'${p.ip}',port:${p.port},timeout:${this.probeTimeoutMs}});` +
        `s.on('connect',()=>{console.log('ok');s.destroy();process.exit(0)});` +
        `s.on('timeout',()=>process.exit(1));` +
        `s.on('error',()=>process.exit(1));`;
      const probe = await this.executor.exec(inNs("node", "-e", probeScript), {
        timeoutMs: this.probeTimeoutMs + 2_000,
      });
      checks.push({
        id: "proxy-reachable",
        result: probe.code === 0 ? "PASS" : "FAIL",
        detail: probe.code === 0 ? `tcp ${p.ip}:${p.port} reachable` : `tcp ${p.ip}:${p.port} unreachable from netns`,
      });
    }

    // resolver-reachable: an approved resolver must ANSWER (configurable probe;
    // no probe configured = FAIL, fail-closed by direction).
    for (const r of this.topology?.resolverIps ?? []) {
      if (this.dnsProbe === null) {
        checks.push({
          id: "resolver-reachable",
          result: "FAIL",
          detail: `no DNS probe configured; resolver ${r} was never proven to answer`,
        });
        continue;
      }
      // E3-1 (record #43, evidence e3-20261001T090601Z-aliyun-r1 raw/26): dig
      // prints its failure chatter (";; communications error …", ";; no
      // servers could be reached") to STDOUT and exits non-zero (rc=9 there).
      // The former `dig … | grep -q .` pipeline false-PASSED exactly then: the
      // exit code observed was GREP's, and any non-empty stdout line (the
      // chatter itself) satisfied it. So the probe runs dig WITHOUT a pipe and
      // judges dig's own result. PASS requires ALL of:
      //   1. dig's own exit status is 0, AND
      //   2. >=1 real answer record in the +short output — chatter lines start
      //      with ";" (zone-file comment syntax) and are never answers, AND
      //   3. when expectA is set, one answer line equals it exactly.
      // Plain `dig +short` + these two checks are the busybox/alpine-safe
      // shape (bind-tools dig on the worker image; no /dev/tcp, no jq, no
      // assumptions about which stream carries diagnostics).
      const dig = await this.executor.exec(
        inNs("sh", "-c", `dig +short +time=2 +tries=1 @${r} ${this.dnsProbe.name}`),
        { timeoutMs: this.probeTimeoutMs },
      );
      const answers = dig.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith(";"));
      const expectA = this.dnsProbe.expectA;
      const ok = dig.code === 0 && answers.length >= 1 && (expectA === undefined || answers.includes(expectA));
      checks.push({
        id: "resolver-reachable",
        result: ok ? "PASS" : "FAIL",
        detail: ok
          ? `resolver ${r} answered ${this.dnsProbe.name} (${answers.length} answer record(s)${expectA ? `, expectA ${expectA} matched` : ""})`
          : `DNS probe via ${r} failed (dig exit=${dig.code}, answer records=${answers.length})`,
      });
    }
    return checks;
  }

  /** COMPULSORY fresh evidence for an admission boundary (never cached). */
  private async freshLiveEvidence(gate: CompiledJobGate): Promise<{ rulesetVerified: boolean; heartbeatAgeMs: number | "STALE" }> {
    const live = await this.readLiveRuleset();
    const rulesetVerified =
      live !== null &&
      verifyLiveRuleset({ policyRevision: gate.policyRevision, readbackRules: gate.readbackRules }, live).ok;
    return { rulesetVerified, heartbeatAgeMs: await this.heartbeatAgeMs() };
  }

  private async readLiveRuleset(): Promise<unknown | null> {
    const r = await this.executor.exec(this.inNsArgv("nft", "-j", "list", "ruleset"), {
      timeoutMs: this.execTimeoutMs,
    });
    if (r.code !== 0) return null;
    try {
      return JSON.parse(r.stdout) as unknown;
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // monitor: counters + budget decision + idempotent per-endpoint actions
  // -------------------------------------------------------------------------

  private async monitorTick(gate: CompiledJobGate): Promise<GateMonitorOutcome> {
    const live = await this.readLiveRuleset();
    if (live === null) {
      // P1-4: a counter-read FAILURE fails the job closed — never a healthy skip.
      const cut = await this.failClose("monitor counter read failed");
      return { kind: "failed-closed", detail: "nft -j list ruleset unreadable during monitor", cut };
    }
    await this.heartbeat();
    const counters = parseGateCounters(live);
    const decision = decideBudgetAction(
      {
        maxExternalBytes: gate.budget.maxExternalBytes,
        action: gate.budget.action,
        actionId: gate.budget.actionId,
      },
      counters.externalBytes,
    );
    if (decision.action === "none") {
      return { kind: "ok", externalBytes: counters.externalBytes, counters };
    }
    if (decision.action === "terminate") {
      // Budget terminate: the agent kills the job; the gate goes verified-dark
      // NOW (the kill-switch cut is the packet-side half of the termination).
      const cut = await this.failClose(`budget terminate ${decision.reason ?? ""}`);
      return { kind: "terminate", actionId: decision.actionId ?? gate.budget.actionId, externalBytes: counters.externalBytes, cut };
    }
    // deny | throttle: apply EXACTLY the compiled per-(endpoint, direction)
    // rules, verify-then-mark (a rule-install failure never marks the actionId
    // durably applied and fails the job closed; a safe retry detects the
    // already-installed rules and finalizes idempotently — F3 monitor).
    const actionId = decision.actionId ?? gate.budget.actionId;
    if (this.appliedActions.has(actionId)) {
      return { kind: "budget", action: decision.action, actionId, appliedNow: false, externalBytes: counters.externalBytes };
    }
    const rules = decision.action === "deny" ? gate.budget.denyRules : gate.budget.throttleRules;
    for (const rule of rules) {
      const insert = await this.executor.exec(
        this.inNsArgv("nft", ...rule.text.split(/\s+/)),
        { timeoutMs: this.execTimeoutMs },
      );
      if (insert.code !== 0) {
        const cut = await this.failClose(`budget ${decision.action} rule install failed (${rule.chain} ${rule.ip}:${rule.port}): ${insert.stderr.trim()}`);
        return { kind: "failed-closed", detail: `budget action install failed: ${insert.stderr.trim()}`, cut };
      }
    }
    // VERIFY exact per-(endpoint, direction) presence == 1 (P1-R2-2) before
    // the actionId is durably marked applied.
    const verify = await this.readLiveRuleset();
    if (verify === null) {
      const cut = await this.failClose("budget action verification read failed");
      return { kind: "failed-closed", detail: "post-action ruleset unreadable", cut };
    }
    const missing: string[] = [];
    for (const rule of rules) {
      const present = countEndpointRules(verify, rule);
      if (present !== 1) missing.push(`${rule.chain} ${rule.ip}:${rule.port} count=${present}`);
    }
    if (missing.length > 0) {
      const cut = await this.failClose(`budget action verification failed: ${missing.join(", ")}`);
      return { kind: "failed-closed", detail: `budget action not exactly present: ${missing.join("; ")}`, cut };
    }
    this.appliedActions.add(actionId);
    return { kind: "budget", action: decision.action, actionId, appliedNow: true, externalBytes: counters.externalBytes };
  }

  // -------------------------------------------------------------------------
  // fail-close: verified darkness (veth absent OR kill-switch live)
  // -------------------------------------------------------------------------

  async failClose(reason: string, detail = ""): Promise<FailCloseResult> {
    this.failClosed = true;
    const gate = this.compiled;
    const vh = gate?.binding.vethHost;
    const ns = gate?.binding.netnsName;
    let attempts = 0;
    // Verified veth cut: a delete is only trusted once absence is VERIFIED.
    if (vh) {
      while (attempts < this.deleteAttempts) {
        attempts += 1;
        await this.executor.exec(["ip", "link", "del", vh], { timeoutMs: this.execTimeoutMs });
        const check = await this.executor.exec(["ip", "link", "show", vh], { timeoutMs: this.execTimeoutMs });
        if (check.code !== 0) {
          const result: FailCloseResult = { method: "deleted", attempts, verified: true, detail: `${reason}${detail ? ` — ${detail}` : ""} (veth verified absent)` };
          this.markBindingFailed();
          return result;
        }
      }
    }
    // Darkness by policy: head-of-chain kill-switch in BOTH chains, VERIFIED live.
    // NET001: on the holder-target path, never write into a namespace whose
    // identity is in doubt (holder pid reuse must not turn THIS job's cut into
    // collateral damage on another job's gate) — degrade honestly to the
    // watchdog-backed last resort below.
    const nsWritable =
      ns !== undefined &&
      (this.nsEntry?.kind !== "holder-target" ||
        (await verifyNamespaceTargetCurrent(this.executor, this.nsEntry.target, this.execTimeoutMs)).ok);
    if (nsWritable) {
      await this.executor.exec(this.inNsArgv("nft", ...KILL_SWITCH_RULE_OUTPUT.split(/\s+/)), { timeoutMs: this.execTimeoutMs });
      await this.executor.exec(this.inNsArgv("nft", ...KILL_SWITCH_RULE_INPUT.split(/\s+/)), { timeoutMs: this.execTimeoutMs });
      const live = await this.readLiveRuleset();
      if (live !== null && killSwitchVerified(live)) {
        this.markBindingFailed();
        return {
          method: "blocked",
          attempts,
          verified: true,
          detail: `${reason}${detail ? ` — ${detail}` : ""} (kill-switch verified live in both chains)`,
        };
      }
    }
    // NOT verified: withdraw the heartbeat so the independent watchdog fails
    // EVERYTHING closed (it retries the cut itself) — the honest last resort.
    await this.withdrawHeartbeat();
    this.markBindingFailed();
    return {
      method: "failed",
      attempts,
      verified: false,
      detail: `${reason}${detail ? ` — ${detail}` : ""} (cut NOT verified; heartbeat withdrawn for watchdog)`,
    };
  }

  private markBindingFailed(): void {
    if (this.compiled) this.compiled.binding = { ...this.compiled.binding, status: "failed" };
  }

  /**
   * Refusal cleanup: the job will NEVER run for this attempt, so besides the
   * packet-dark cut the gate namespace itself is destroyed and its absence
   * VERIFIED (mirror of the F3 enforcer's non-ready install teardown — no
   * partial network path and no orphan dark namespaces, F1-X1).
   *
   * NET001 holder-target: the namespace belongs to the runtime adapter and is
   * NEVER deleted here. The gate removes only its own state — the
   * `inet ecf_job` table, verified absent — and only while the recorded
   * namespace identity still verifies (an in-doubt namespace is never touched:
   * flushing could destroy ANOTHER job's gate after holder pid reuse).
   */
  private async destroyRefusedGate(): Promise<void> {
    if (this.nsEntry?.kind === "holder-target") {
      const target = this.nsEntry.target;
      const cur = await verifyNamespaceTargetCurrent(this.executor, target, this.execTimeoutMs);
      if (!cur.ok) {
        this.warn(
          `refused holder-target gate: namespace identity in doubt (${cur.reason}: ${cur.detail}); table flush skipped, heartbeat withdrawn for watchdog`,
        );
        await this.withdrawHeartbeat();
        return;
      }
      for (let i = 0; i < this.deleteAttempts; i++) {
        await this.executor.exec(targetEnterArgv(target, "nft", "delete", "table", "inet", "ecf_job"), {
          timeoutMs: this.execTimeoutMs,
        });
        const live = await this.readLiveRuleset();
        if (live !== null && !ecfJobTablePresent(live)) return;
      }
      this.warn(`refused holder-target gate table inet ecf_job could not be removed; heartbeat withdrawn for watchdog`);
      await this.withdrawHeartbeat();
      return;
    }
    const ns = this.compiled?.binding.netnsName;
    if (!ns) return;
    for (let i = 0; i < this.deleteAttempts; i++) {
      await this.executor.exec(["ip", "netns", "del", ns], { timeoutMs: this.execTimeoutMs });
      const list = await this.executor.exec(["ip", "netns", "list"], { timeoutMs: this.execTimeoutMs });
      if (list.code !== 0 || !new RegExp(`(^|\\s)${escapeRe(ns)}\\b`).test(list.stdout)) return;
    }
    this.warn(`refused gate netns ${ns} could not be destroyed; heartbeat withdrawn for watchdog`);
    await this.withdrawHeartbeat();
  }

  // -------------------------------------------------------------------------
  // teardown: verified destruction (idempotent)
  // -------------------------------------------------------------------------

  async teardown(reason: string): Promise<TeardownResult> {
    if (this.tornDown) return this.tornDown;
    const gate = this.compiled;
    if (!gate) {
      this.tornDown = { method: "deleted", verified: true, reason };
      return this.tornDown;
    }
    if (this.nsEntry?.kind === "holder-target") {
      return await this.teardownNamespaceTarget(reason, gate, this.nsEntry.target);
    }
    const ns = gate.binding.netnsName;
    const vh = gate.binding.vethHost;
    let attempts = 0;
    while (attempts < this.deleteAttempts) {
      attempts += 1;
      await this.executor.exec(["ip", "netns", "del", ns], { timeoutMs: this.execTimeoutMs });
      const list = await this.executor.exec(["ip", "netns", "list"], { timeoutMs: this.execTimeoutMs });
      const hostLink = await this.executor.exec(["ip", "link", "show", vh], { timeoutMs: this.execTimeoutMs });
      const nsGone = list.code !== 0 || !new RegExp(`(^|\\s)${escapeRe(ns)}\\b`).test(list.stdout);
      const vethGone = hostLink.code !== 0;
      if (nsGone && vethGone) {
        gate.binding = { ...gate.binding, status: "stale" };
        this.tornDown = { method: "deleted", verified: true, reason };
        return this.tornDown;
      }
    }
    // Namespace refuses to die: verified kill-switch block, honestly reported.
    await this.executor.exec(["ip", "netns", "exec", ns, "nft", ...KILL_SWITCH_RULE_OUTPUT.split(/\s+/)], { timeoutMs: this.execTimeoutMs });
    await this.executor.exec(["ip", "netns", "exec", ns, "nft", ...KILL_SWITCH_RULE_INPUT.split(/\s+/)], { timeoutMs: this.execTimeoutMs });
    const live = await this.readLiveRuleset();
    if (live !== null && killSwitchVerified(live)) {
      gate.binding = { ...gate.binding, status: "failed" };
      this.tornDown = { method: "blocked", verified: true, reason };
      return this.tornDown;
    }
    await this.withdrawHeartbeat();
    gate.binding = { ...gate.binding, status: "failed" };
    this.tornDown = { method: "failed", verified: false, reason };
    return this.tornDown;
  }

  /**
   * NET001 holder-target teardown (K3): the gate's own state is destroyed and
   * its absence VERIFIED — the host veth end AND the `inet ecf_job` table
   * inside the recorded holder namespace. The holder namespace itself is the
   * runtime adapter's lifecycle and is NEVER deleted here.
   *
   * Order matters: the veth is cut first, because while a link exists the
   * ruleset must stay in place (deleting the table first would open an
   * unfiltered path if the veth delete then failed). The honesty ladder
   * mirrors the legacy path: unverifiable deletion → verified kill-switch
   * block → heartbeat withdrawal for the independent watchdog. Idempotent via
   * the shared tornDown cache. The kill-switch and table deletes are only ever
   * written into a namespace whose recorded identity still verifies — after
   * holder pid reuse the recorded state is gone with the dead namespace and
   * the live one belongs to someone else.
   */
  private async teardownNamespaceTarget(
    reason: string,
    gate: CompiledJobGate,
    target: NetworkNamespaceTarget,
  ): Promise<TeardownResult> {
    const vh = gate.binding.vethHost;
    const cur = await verifyNamespaceTargetCurrent(this.executor, target, this.execTimeoutMs);
    // 1) veth cut, verified absent.
    let vethGone = false;
    for (let attempts = 0; attempts < this.deleteAttempts; attempts++) {
      await this.executor.exec(["ip", "link", "del", vh], { timeoutMs: this.execTimeoutMs });
      const hostLink = await this.executor.exec(["ip", "link", "show", vh], { timeoutMs: this.execTimeoutMs });
      vethGone = hostLink.code !== 0;
      if (vethGone) break;
    }
    if (vethGone) {
      if (!cur.ok) {
        // The recorded holder is gone (or its pid reused): the recorded
        // namespace died with its holder process, taking the veth peer and the
        // ecf_job table with it — and the namespace now at that pid, if any,
        // belongs to someone else and is never touched. Absence stands
        // verified by the holder's death plus the veth cut above.
        gate.binding = { ...gate.binding, status: "stale" };
        this.tornDown = { method: "deleted", verified: true, reason };
        return this.tornDown;
      }
      // 2) namespace dark (no link): remove the gate's table, verified absent.
      for (let i = 0; i < this.deleteAttempts; i++) {
        await this.executor.exec(targetEnterArgv(target, "nft", "delete", "table", "inet", "ecf_job"), {
          timeoutMs: this.execTimeoutMs,
        });
        const live = await this.readLiveRuleset();
        if (live !== null && !ecfJobTablePresent(live)) {
          gate.binding = { ...gate.binding, status: "stale" };
          this.tornDown = { method: "deleted", verified: true, reason };
          return this.tornDown;
        }
      }
    }
    // 3) verified kill-switch block (see the identity rule in the doc comment).
    if (cur.ok) {
      await this.executor.exec(targetEnterArgv(target, "nft", ...KILL_SWITCH_RULE_OUTPUT.split(/\s+/)), { timeoutMs: this.execTimeoutMs });
      await this.executor.exec(targetEnterArgv(target, "nft", ...KILL_SWITCH_RULE_INPUT.split(/\s+/)), { timeoutMs: this.execTimeoutMs });
      const live = await this.readLiveRuleset();
      if (live !== null && killSwitchVerified(live)) {
        gate.binding = { ...gate.binding, status: "failed" };
        this.tornDown = { method: "blocked", verified: true, reason };
        return this.tornDown;
      }
    }
    await this.withdrawHeartbeat();
    gate.binding = { ...gate.binding, status: "failed" };
    this.tornDown = { method: "failed", verified: false, reason };
    return this.tornDown;
  }

  private async refusal(
    reason: GateRefusalReason,
    detail: string,
    failClose: FailCloseResult | null = null,
    checks: ReadonlyArray<ReadinessCheck> = [],
  ): Promise<GateRefusal> {
    if (reason !== "REFUSED_UNSUPPORTED_HARD_COST" && reason !== "REFUSED_NO_GATE_INTENT" && reason !== "REFUSED_COMPILE_FAILED") {
      this.warn(`gate refusal ${reason}: ${detail}`);
    }
    // A refused gate is never left behind: destroy the namespace verified
    // (no-op when nothing was ever built — no intent / cost refusal / compile
    // refusal happen before any resource exists).
    if (this.compiled !== null) await this.destroyRefusedGate();
    return { admitted: false, reason, detail, failClose, checks };
  }
}

// ---------------------------------------------------------------------------
// Live-JSON helpers shared by monitor verification and the watchdog
// ---------------------------------------------------------------------------

interface RawRuleShape {
  chain?: unknown;
  comment?: unknown;
  expr?: unknown;
}

/**
 * Exact per-(endpoint, direction) presence count (F3 __rule_present, P1-R2-2):
 * rules with this exact comment in this chain matching this endpoint ip+port.
 * ">=1 per direction" would let a second still-allowed proxy keep an ungated
 * external path, so the count must be EXACTLY 1.
 */
export function countEndpointRules(liveJson: unknown, rule: { chain: string; ip: string; port: number; comment: string }): number {
  const root = liveJson as { nftables?: Array<Record<string, unknown>> };
  let count = 0;
  for (const item of root?.nftables ?? []) {
    const r = item.rule as RawRuleShape | undefined;
    if (!r || r.chain !== rule.chain || r.comment !== rule.comment) continue;
    const exprs = Array.isArray(r.expr) ? (r.expr as Array<Record<string, unknown>>) : [];
    let ipHit = false;
    let portHit = false;
    for (const e of exprs) {
      const m = e.match as
        | { left?: { payload?: { field?: string } }; right?: unknown }
        | undefined;
      if (!m?.left?.payload?.field) continue;
      const val = typeof m.right === "object" && m.right !== null && "prefix" in (m.right as Record<string, unknown>)
        ? `${(m.right as { prefix: { addr: unknown } }).prefix.addr}`
        : String(m.right);
      if ((m.left.payload.field === "daddr" || m.left.payload.field === "saddr") && val === rule.ip) ipHit = true;
      if ((m.left.payload.field === "dport" || m.left.payload.field === "sport") && val === String(rule.port)) portHit = true;
    }
    if (ipHit && portHit) count += 1;
  }
  return count;
}

/** Verified kill-switch: >=1 kill-switch drop rule live in EACH chain. */
export function killSwitchVerified(liveJson: unknown): boolean {
  const root = liveJson as { nftables?: Array<Record<string, unknown>> };
  let output = false;
  let input = false;
  for (const item of root?.nftables ?? []) {
    const r = item.rule as RawRuleShape | undefined;
    if (!r || r.comment !== NFT_COMMENT.killSwitch) continue;
    if (r.chain === "output") output = true;
    if (r.chain === "input") input = true;
  }
  return output && input;
}

/**
 * NET001: is the gate's `inet ecf_job` table present in a live ruleset
 * readback? The holder-target teardown/refusal legs verify absence with this
 * (an unreadable ruleset is never a verified absence — callers treat a null
 * read as unknown).
 */
export function ecfJobTablePresent(liveJson: unknown): boolean {
  const root = liveJson as { nftables?: Array<Record<string, unknown>> };
  for (const item of root?.nftables ?? []) {
    const t = item.table as { family?: unknown; name?: unknown } | undefined;
    if (t?.family === "inet" && t?.name === "ecf_job") return true;
  }
  return false;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type { NetworkEnforcementBinding, GateCounters, JobGateIdentity, JobGateTopology, EnforcerIdentity, CompiledJobGate };

/**
 * Scripted fake kernel for GateRuntime/watchdog tests: a tiny in-memory model
 * of the ip(8)/nft(8) command subset the production orchestrator uses, with
 * deterministic failure/tamper injection. It models a FAITHFUL kernel: a
 * successfully installed compiled ruleset reads back as exactly the compiled
 * readback spec (the same inversion the F3 probe driver used for TS
 * cross-verification of live kernel state). Real-kernel truth is F1-I1/E3
 * class — this fake proves ORCHESTRATOR LOGIC only.
 */
import {
  compileEgressPolicy,
  NetworkSpecSchema,
  type NetworkSpec,
} from "@ecf/contracts";
import {
  compileJobGate,
  type CompiledJobGate,
  type JobGateIdentity,
  type JobGateTopology,
  type EnforcerIdentity,
} from "../../src/job-gate.ts";
import type { GateExecOptions, GateExecResult, GateExecutor } from "../../src/gate-runtime.ts";

// ---------------------------------------------------------------------------
// token -> nft JSON inversion (mirror of the F3 test helper) so a fake
// "kernel" can materialize the compiled ruleset as live `nft -j` JSON.
// ---------------------------------------------------------------------------

export function tokenToExpr(token: string): Record<string, unknown> {
  if (token === "counter") return { counter: { packets: 0, bytes: 0 } };
  const limit = /^limit\(rate=([\d.]+) (\w+)\/(\w+),burst=([\d.]+) (\w+)(,inv)?\)$/.exec(token);
  if (limit && limit[1] && limit[2] && limit[3] && limit[4] && limit[5]) {
    const l: Record<string, unknown> = {
      rate: Number(limit[1]),
      rate_unit: limit[2],
      burst: Number(limit[4]),
      burst_unit: limit[5],
      per: limit[3],
    };
    if (limit[6] !== undefined) l.inv = true;
    return { limit: l };
  }
  const m = /^(.+?)(==| in )(.+)$/.exec(token);
  if (!m || !m[1] || m[2] === undefined || !m[3]) return { "unknown-stmt": token };
  const left = m[1];
  const op = m[2].trim();
  const right = m[3];
  let leftJson: Record<string, unknown>;
  if (left.startsWith("meta.")) leftJson = { meta: { key: left.slice(5) } };
  else if (left.startsWith("ct.")) leftJson = { ct: { key: left.slice(3) } };
  else {
    const dot = left.indexOf(".");
    leftJson = { payload: { protocol: left.slice(0, dot), field: left.slice(dot + 1) } };
  }
  let rightJson: unknown = right;
  if (/^\d+$/.test(right)) rightJson = Number(right);
  else if (right.includes("/")) {
    const slash = right.indexOf("/");
    const addr = right.slice(0, slash);
    const len = right.slice(slash + 1);
    if (/^\d+$/.test(len)) rightJson = { prefix: { addr, len: Number(len) } };
  } else if (op === "in") rightJson = right.split(",");
  return { match: { op, left: leftJson, right: rightJson } };
}

export function syntheticLive(gate: CompiledJobGate): { nftables: Array<Record<string, unknown>> } {
  const doc: Array<Record<string, unknown>> = [
    { metainfo: {} },
    { table: { family: "inet", name: "ecf_job" } },
    { chain: { family: "inet", table: "ecf_job", name: "input", type: "filter", hook: "input", prio: 0, policy: "drop" } },
    { chain: { family: "inet", table: "ecf_job", name: "output", type: "filter", hook: "output", prio: 0, policy: "drop" } },
  ];
  for (const chain of ["input", "output"] as const) {
    for (const r of gate.readbackRules.filter((x) => x.chain === chain)) {
      const expr = r.tokens.map(tokenToExpr);
      if (r.verdict !== "") expr.push({ [r.verdict]: null });
      doc.push({
        rule: { family: "inet", table: "ecf_job", chain, handle: doc.length, ...(r.comment ? { comment: r.comment } : {}), expr },
      });
    }
  }
  return { nftables: doc };
}

// ---------------------------------------------------------------------------
// Deterministic compile inputs shared by the fake and the tests
// ---------------------------------------------------------------------------

export const PROXY = { ip: "172.28.0.27", port: 13128 };
export const RESOLVER = "172.28.0.3";
export const TOPOLOGY: JobGateTopology = {
  seq: 7,
  resolverIps: [RESOLVER],
  proxyEndpoints: [PROXY],
  internalCidrs: ["172.28.0.0/24"],
  metadataEndpoints: [],
};
export const ENFORCER: EnforcerIdentity = {
  enforcerId: "ecf-enf-w1",
  enforcerRevision: "f1-1",
  heartbeatTimeoutMs: 3000,
};
export const IDENTITY: JobGateIdentity = { jobId: "job-f1-1", leaseId: "lease-f1", epoch: 2 };
export const DNS_PROBE = { name: "registry.ecf.internal", expectA: "198.51.100.10" };

export function compileFor(spec: NetworkSpec, topology: JobGateTopology = TOPOLOGY): CompiledJobGate {
  const policy = compileEgressPolicy(spec);
  return compileJobGate(
    { identity: IDENTITY, spec, policy, topology, enforcer: ENFORCER },
    "2026-10-01T00:00:00.000Z",
  );
}

export function registriesSpec(overrides: Partial<NetworkSpec> = {}): NetworkSpec {
  return NetworkSpecSchema.parse({
    egress_class: "registries",
    allowlist: [],
    budget_action: "deny",
    max_external_bytes: 1_000_000,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// FakeKernel
// ---------------------------------------------------------------------------

interface NetnsState {
  exists: boolean;
  rulesetInstalled: boolean;
  doc: { nftables: Array<Record<string, unknown>> } | null;
  jobAddr: string | null;
  defaultRoute: string | null;
  resolvConf: string | null;
  jobVeth?: string;
  /** Host-side veth of the pair moved into this netns (kernel destroys it on netns del). */
  hostVeth?: string;
}

export interface FakeKernelOptions {
  /** Returns a failure reason when this argv must fail (injection seam). */
  failOn?: (argv: readonly string[]) => string | null;
  /** Mutates the live doc on the Nth ruleset read (tamper seam, 1-based). */
  tamperOnRead?: (readIndex: number, doc: { nftables: Array<Record<string, unknown>> }) => void;
}

export class FakeKernel implements GateExecutor {
  readonly netns = new Map<string, NetnsState>();
  readonly hostLinks = new Set<string>();
  readonly execLog: string[][] = [];
  uptimeMs = 10_000;
  /**
   * Successful heartbeat publishes, in order (seconds value; "REMOVED" on
   * withdraw). The published-file store below models the atomic rename: a
   * torn write or a failed rename never changes `heartbeatFiles`.
   */
  heartbeatWrites: string[] = [];
  /** Live heartbeat-path contents as the independent watchdog would read them. */
  readonly heartbeatFiles = new Map<string, string>();
  /** Raw temp-file writes ([tmpPath, seconds]) before the rename publishes. */
  readonly heartbeatTempWrites: Array<[string, string]> = [];
  dnsAnswer: string | null = DNS_PROBE.expectA;
  /** Verbatim dig result seam — real-kernel probe shapes (E3 r1 raw/26 etc.). */
  dnsRaw: GateExecResult | null = null;
  proxyProbeOk = true;
  private readonly opts: FakeKernelOptions;
  private readCounters = new Map<string, number>();

  constructor(opts: FakeKernelOptions = {}) {
    this.opts = opts;
  }

  /** Pre-seed a leftover netns (leftover-cleanup tests), preserving a wired live doc. */
  seedNetns(ns: string): void {
    const prev = this.netns.get(ns);
    this.netns.set(ns, {
      exists: true,
      rulesetInstalled: prev?.rulesetInstalled ?? false,
      doc: prev?.doc ?? null,
      jobAddr: prev?.jobAddr ?? null,
      defaultRoute: prev?.defaultRoute ?? null,
      resolvConf: prev?.resolvConf ?? null,
    });
  }

  /** Set bytes on every rule carrying `comment` (meter/threshold tests). */
  setCounterBytes(ns: string, comment: string, bytes: number): void {
    const st = this.netns.get(ns);
    if (!st?.doc) return;
    for (const item of st.doc.nftables) {
      const r = item.rule as { comment?: string; expr?: Array<Record<string, unknown>> } | undefined;
      if (r?.comment === comment && Array.isArray(r.expr)) {
        for (const e of r.expr) {
          if (e.counter !== undefined) e.counter = { packets: 1, bytes };
        }
      }
    }
  }

  private state(ns: string): NetnsState {
    let st = this.netns.get(ns);
    if (!st) {
      st = { exists: false, rulesetInstalled: false, doc: null, jobAddr: null, defaultRoute: null, resolvConf: null };
      this.netns.set(ns, st);
    }
    return st;
  }

  private failFor(argv: readonly string[]): GateExecResult | null {
    const reason = this.opts.failOn?.(argv);
    return reason === null || reason === undefined ? null : { code: 1, stdout: "", stderr: reason };
  }

  exec(argv: readonly string[], opts: GateExecOptions = {}): Promise<GateExecResult> {
    this.execLog.push([...argv]);
    const forced = this.failFor(argv);
    if (forced) return Promise.resolve(forced);
    return Promise.resolve(this.apply(argv, opts));
  }

  private apply(argv: readonly string[], opts: GateExecOptions): GateExecResult {
    if (argv[0] === "sh" && argv[1] === "-c") return this.shell(argv);
    if (argv[0] === "node" && argv[1] === "-e") return this.shellProbe(String(argv[2] ?? "")); // readiness probes run node
    if (argv[0] !== "ip") return { code: 127, stdout: "", stderr: `fake kernel: unsupported command ${argv[0] ?? ""}` };
    if (argv[1] === "netns") return this.ipNetns(argv.slice(2), opts);
    if (argv[1] === "link") return this.ipLink(argv.slice(2));
    if (argv[1] === "addr") return this.ipAddr(argv.slice(2), null);
    return { code: 127, stdout: "", stderr: `fake kernel: unsupported ip ${String(argv[1])}` };
  }

  // -- sh -c -----------------------------------------------------------------

  private shell(argv: readonly string[]): GateExecResult {
    const script = String(argv[2] ?? "");
    // Positional-parameter heartbeat scripts (T11 atomic publish):
    //   write+rename : printf %s "$3" > "$1" && mv -f -- "$1" "$2"
    //                  (argv: sh -c <script> <name=$0> <tmp=$1> <dst=$2> <seconds=$3>)
    //   cleanup/withdraw: rm -f -- "$1"           (argv: sh -c <script> <name=$0> <path=$1>)
    if (script === 'printf %s "$3" > "$1" && mv -f -- "$1" "$2"') {
      const tmp = String(argv[4] ?? "");
      const dst = String(argv[5] ?? "");
      const seconds = String(argv[6] ?? "");
      // Model the atomic rename: the temp holds the bytes; only the rename
      // publishes (torn/interleaved writes never reach `dst`).
      this.heartbeatTempWrites.push([tmp, seconds]);
      this.heartbeatFiles.set(dst, seconds);
      this.heartbeatWrites.push(seconds);
      return ok();
    }
    if (script === 'rm -f -- "$1"') {
      const target = String(argv[4] ?? "");
      this.heartbeatFiles.delete(target);
      this.heartbeatWrites.push("REMOVED");
      return ok();
    }
    if (script.includes("/proc/uptime")) {
      return { code: 0, stdout: `${(this.uptimeMs / 1000).toFixed(2)} 0.00\n`, stderr: "" };
    }
    const resolv = /mkdir -p \/etc\/netns\/(\S+) && printf 'nameserver (\S+)\\n' > \/etc\/netns\/\S+\/resolv\.conf/.exec(script);
    if (resolv) {
      const st = this.state(resolv[1] ?? "");
      if (!st.exists) return { code: 1, stdout: "", stderr: "netns missing" };
      st.resolvConf = resolv[2] ?? "";
      return ok();
    }
    // E3-1: the readiness probe runs `dig +short` WITHOUT a grep pipe (its own
    // exit code and stdout are judged), so the model returns a verbatim
    // result: dnsRaw when scripted (real-kernel failure shapes), else a plain
    // answer line from dnsAnswer, else a dig-style failure.
    const dig = /dig \+short \+time=2 \+tries=1 @(\S+) (\S+)$/.exec(script.trim());
    if (dig) {
      if (this.dnsRaw !== null) return this.dnsRaw;
      if (this.dnsAnswer === null) return { code: 9, stdout: ";; no servers could be reached\n", stderr: "" };
      return { code: 0, stdout: `${this.dnsAnswer}\n`, stderr: "" };
    }
    return { code: 127, stdout: "", stderr: `fake kernel: unsupported sh -c ${script.slice(0, 60)}` };
  }

  /** The readiness proxy probe is a `node -e` script (TCP connect oracle). */
  private shellProbe(script: string): GateExecResult {
    const tcp = /net\.connect\(\{host:'([\d.]+)',port:(\d+),/.exec(script);
    if (tcp) {
      return this.proxyProbeOk ? ok() : { code: 1, stdout: "", stderr: "connect refused" };
    }
    return { code: 127, stdout: "", stderr: "fake kernel: unsupported node -e probe" };
  }

  // -- ip netns ----------------------------------------------------------------

  private ipNetns(argv: readonly string[], opts: GateExecOptions): GateExecResult {
    const sub = argv[0];
    if (sub === "add") {
      const ns = String(argv[1]);
      if (this.netns.get(ns)?.exists) return { code: 1, stdout: "", stderr: "netns exists" };
      this.state(ns).exists = true;
      return ok();
    }
    if (sub === "del") {
      const st = this.netns.get(String(argv[1]));
      if (!st?.exists) return ok(); // idempotent like `ip netns del || true`
      st.exists = false;
      st.rulesetInstalled = false;
      // kernel semantics: destroying the netns destroys the peer veth pair
      if (st.hostVeth) this.hostLinks.delete(st.hostVeth);
      return ok();
    }
    if (sub === "list") {
      const names = [...this.netns.entries()].filter(([, st]) => st.exists).map(([ns]) => ns);
      return { code: 0, stdout: `${names.join("\n")}${names.length ? "\n" : ""}`, stderr: "" };
    }
    if (sub === "exec") {
      const ns = String(argv[1]);
      const st = this.netns.get(ns);
      if (!st?.exists) return { code: 1, stdout: "", stderr: `no such netns ${ns}` };
      return this.inNetns(st, ns, argv.slice(2), opts);
    }
    return { code: 127, stdout: "", stderr: `fake kernel: unsupported ip netns ${String(sub)}` };
  }

  private inNetns(
    st: NetnsState,
    ns: string,
    argv: readonly string[],
    opts: GateExecOptions,
  ): GateExecResult {
    if (argv[0] === "sh" && argv[1] === "-c") return this.shell(argv);
    if (argv[0] === "node" && argv[1] === "-e") return this.shellProbe(String(argv[2] ?? "")); // readiness probes run node
    if (argv[0] === "nft") return this.nft(st, ns, argv.slice(1), opts);
    if (argv[0] === "ip") {
      if (argv[1] === "addr" && argv[2] === "add") {
        st.jobAddr = String(argv[3]);
        return ok();
      }
      if (argv[1] === "addr" && argv[2] === "show") {
        if (!st.jobAddr) return { code: 1, stdout: "", stderr: `Device ${String(argv[4] ?? "?")} does not exist` };
        return { code: 0, stdout: `2: ${String(argv[4])}: <UP> inet ${st.jobAddr}`, stderr: "" };
      }
      if (argv[1] === "route" && argv[2] === "add") {
        st.defaultRoute = argv.slice(3).join(" ");
        return ok();
      }
      if (argv[1] === "route" && argv[2] === "show") {
        if (!st.defaultRoute) return { code: 0, stdout: "", stderr: "" };
        return { code: 0, stdout: `default ${st.defaultRoute}`, stderr: "" };
      }
      if (argv[1] === "link" && argv[2] === "set") return ok();
    }
    return { code: 127, stdout: "", stderr: `fake kernel: unsupported netns exec ${argv.join(" ").slice(0, 40)}` };
  }

  // -- nft -----------------------------------------------------------------

  private nft(
    st: NetnsState,
    ns: string,
    argv: readonly string[],
    opts: GateExecOptions,
  ): GateExecResult {
    if (argv[0] === "-f" && argv[1] === "-") {
      if (typeof opts.input !== "string" || !opts.input.includes("table inet ecf_job")) {
        return { code: 1, stdout: "", stderr: "syntax error" };
      }
      st.rulesetInstalled = true;
      // A faithful kernel materializes the compiled ruleset; the actual JSON
      // is supplied by the test via setLiveDoc (deterministic compile lets the
      // test precompute exactly what the kernel would read back).
      return ok();
    }
    if (argv[0] === "-j" && argv[1] === "list" && argv[2] === "ruleset") {
      if (!st.rulesetInstalled) return { code: 0, stdout: `{"nftables":[{"metainfo":{}}]}`, stderr: "" };
      const idx = (this.readCounters.get(ns) ?? 0) + 1;
      this.readCounters.set(ns, idx);
      if (!st.doc) return { code: 1, stdout: "", stderr: "no ruleset doc" };
      this.opts.tamperOnRead?.(idx, st.doc);
      return { code: 0, stdout: JSON.stringify(st.doc), stderr: "" };
    }
    if (argv[0] === "insert" && argv[1] === "rule") {
      // argv[2..] = ["inet","ecf_job",<chain>, ...tokens..., "comment", <c>]
      const rule = parseInsertRule(argv.slice(2));
      if (!st.doc) return { code: 1, stdout: "", stderr: "no table" };
      st.doc.nftables.unshift({
        rule: { family: "inet", table: "ecf_job", chain: rule.chain, handle: -Date.now(), comment: rule.comment, expr: rule.expr },
      });
      return ok();
    }
    return { code: 127, stdout: "", stderr: `fake kernel: unsupported nft ${argv.join(" ").slice(0, 40)}` };
  }

  /** Test seam: the live JSON a faithful kernel would carry after install. */
  setLiveDoc(ns: string, doc: { nftables: Array<Record<string, unknown>> }): void {
    this.state(ns).doc = doc;
  }

  // -- host-side ip link / addr -----------------------------------------------

  private ipLink(argv: readonly string[]): GateExecResult {
    if (argv[0] === "add" && argv[2] === "type" && argv[3] === "veth") {
      const vh = String(argv[1]);
      const vj = String(argv[argv.indexOf("name") + 1] ?? "");
      this.hostLinks.add(vh);
      this.pendingPeer = { vh, vj };
      return ok();
    }
    if (argv[0] === "set" && argv[2] === "netns") {
      const peer = this.pendingPeer;
      if (peer !== null && peer.vj === argv[1]) {
        this.hostLinks.add(peer.vh);
        const st = this.state(String(argv[3]));
        st.jobVeth = peer.vj;
        st.hostVeth = peer.vh;
        this.pendingPeer = null;
      }
      return ok();
    }
    if (argv[0] === "set") return ok(); // link set <dev> up
    if (argv[0] === "del") {
      this.hostLinks.delete(String(argv[1]));
      return ok();
    }
    if (argv[0] === "show") {
      return this.hostLinks.has(String(argv[1]))
        ? { code: 0, stdout: `3: ${String(argv[1])}: <UP> state UP`, stderr: "" }
        : { code: 1, stdout: '', stderr: `Device "${String(argv[1])}" does not exist` };
    }
    return { code: 127, stdout: "", stderr: `fake kernel: unsupported ip link ${argv.join(" ").slice(0, 40)}` };
  }

  private pendingPeer: { vh: string; vj: string } | null = null;

  private ipAddr(argv: readonly string[], _ns: string | null): GateExecResult {
    if (argv[0] === "add") return ok(); // host-side gw address on the veth
    return { code: 127, stdout: "", stderr: "unsupported" };
  }
}

function parseInsertRule(argv: readonly string[]): { chain: string; comment: string; expr: Array<Record<string, unknown>> } {
  // ["inet","ecf_job",<chain>, ...tokens..., "comment", <c>] | head-of-chain kill switch
  const chain = String(argv[2] ?? "");
  const commentIdx = argv.lastIndexOf("comment");
  // nft joins argv and runs its own lexer: surrounding quotes are syntax.
  const comment = String(argv[commentIdx + 1] ?? "").replace(/^"(.*)"$/, "$1");
  const expr: Array<Record<string, unknown>> = [];
  for (let i = 3; i < (commentIdx < 0 ? argv.length : commentIdx); i++) {
    const t = String(argv[i]);
    if (t === "counter") expr.push({ counter: { packets: 0, bytes: 0 } });
    else if (t === "drop") expr.push({ drop: null });
    else if (t === "ip" && (argv[i + 1] === "daddr" || argv[i + 1] === "saddr")) {
      expr.push({
        match: { op: "==", left: { payload: { protocol: "ip", field: String(argv[i + 1]) } }, right: String(argv[i + 2]) },
      });
      i += 2;
    } else if (t === "tcp" && (argv[i + 1] === "dport" || argv[i + 1] === "sport")) {
      expr.push({
        match: { op: "==", left: { payload: { protocol: "tcp", field: String(argv[i + 1]) } }, right: Number(argv[i + 2]) },
      });
      i += 2;
    } else if (t === "limit") {
      // limit rate over <v> <unit>/second burst <b> <unit> (rest-of-argv prefix)
      const m = /^rate (over )?(\d+) (\w+)\/(\w+) burst (\d+) (\w+)/.exec(argv.slice(i + 1).join(" "));
      if (m) {
        const lim: Record<string, unknown> = {
          rate: Number(m[2]),
          rate_unit: m[3],
          per: m[4],
          burst: Number(m[5]),
          burst_unit: m[6],
        };
        if (m[1]) lim.inv = true;
        expr.push({ limit: lim });
        i += argv.slice(i + 1).indexOf(String(m[6])) + 1;
      }
    }
  }
  return { chain, comment, expr };
}

function ok(): GateExecResult {
  return { code: 0, stdout: "", stderr: "" };
}

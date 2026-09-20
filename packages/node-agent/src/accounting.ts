/**
 * Network accounting integration (§10.2 byte accounting, §11 agent duty).
 *
 * MVP SIMPLIFICATION (documented): hard per-connection classification would
 * require egress-gateway or netfilter-level accounting, which lives outside
 * the agent (§10.2). The agent instead:
 *   1. samples TOTAL node RX/TX bytes (Linux: /proc/net/dev sum; other
 *      platforms: injectable counter source or zeros + one-time warning), and
 *   2. attributes bytes to known internal destinations (control-plane host,
 *      storage endpoint host, internal_cidrs) via a pluggable classifier —
 *      callers report those bytes with `noteTraffic(host, bytes)` (e.g. the
 *      control-plane client and storage backend traffic).
 *   external = max(0, totalSampled - notedInternal); when no counter source
 *   exists (non-Linux dev), noted traffic alone is used.
 * Real per-flow enforcement/accounting is the Regional Egress Gateway's job.
 */
import { readFile } from "node:fs/promises";
import { nowIso, type NetworkReport } from "@ecf/contracts";

export interface NetCounters {
  rxBytes: number;
  txBytes: number;
}

/** Returns undefined when counters are unavailable on this platform. */
export type CounterSource = () => Promise<NetCounters | undefined>;

export type TrafficClass = "internal" | "external";

export interface TrafficClassifier {
  classify(host: string): TrafficClass;
}

export type TimerHandle = ReturnType<typeof setInterval>;

/**
 * Parse Linux /proc/net/dev and sum RX/TX bytes over physical interfaces.
 * Loopback ("lo") is excluded — it is not egress (§10).
 */
export function parseProcNetDev(content: string): NetCounters {
  let rxBytes = 0;
  let txBytes = 0;
  for (const line of content.split("\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue; // skips the two header lines
    const iface = line.slice(0, colon).trim();
    if (iface === "" || iface === "lo") continue;
    const fields = line.slice(colon + 1).trim().split(/\s+/);
    const rx = Number(fields[0]);
    const tx = Number(fields[8]);
    if (Number.isFinite(rx)) rxBytes += rx;
    if (Number.isFinite(tx)) txBytes += tx;
  }
  return { rxBytes, txBytes };
}

export function ipv4ToNumber(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

export function ipv4InCidr(ip: string, cidr: string): boolean {
  const slash = cidr.indexOf("/");
  const base = slash >= 0 ? cidr.slice(0, slash) : cidr;
  const bits = slash >= 0 ? Number(cidr.slice(slash + 1)) : 32;
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const a = ipv4ToNumber(ip);
  const b = ipv4ToNumber(base);
  if (a === null || b === null) return false;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (a & mask) === (b & mask);
}

export interface DefaultClassifierOptions {
  /** Exact hosts or parent domains (".suffix" match) treated as internal. */
  internalHosts?: readonly string[];
  /** IPv4 CIDRs treated as internal (§10.3 internal first). */
  internalCidrs?: readonly string[];
}

export function makeDefaultClassifier(opts: DefaultClassifierOptions = {}): TrafficClassifier {
  const hosts = (opts.internalHosts ?? []).map((h) => h.toLowerCase());
  const cidrs = opts.internalCidrs ?? [];
  return {
    classify(host: string): TrafficClass {
      const h = host.toLowerCase().trim();
      if (h === "") return "external";
      for (const internal of hosts) {
        if (h === internal || h.endsWith(`.${internal}`)) return "internal";
      }
      if (ipv4ToNumber(h) !== null) {
        for (const cidr of cidrs) {
          if (ipv4InCidr(h, cidr)) return "internal";
        }
      }
      return "external";
    },
  };
}

function hostFromEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    // Bare host[:port]
    return endpoint.split("/")[0]?.split(":")[0] ?? endpoint;
  }
}

/** Default source: /proc/net/dev on Linux; unavailable elsewhere (§ conventions rule 8). */
export function procNetDevCounterSource(
  read: (path: string) => Promise<string> = (p) => readFile(p, "utf8"),
): CounterSource {
  return async () => {
    if (process.platform !== "linux") return undefined;
    try {
      return parseProcNetDev(await read("/proc/net/dev"));
    } catch {
      return undefined;
    }
  };
}

export interface PeriodicReportContext {
  leaseId: string;
  epoch: number;
  jobId?: string;
}

export interface NetworkAccountantOptions {
  counterSource?: CounterSource;
  classifier?: TrafficClassifier;
  /** Seeded into the default classifier's internal hosts. */
  controlPlaneUrl?: string;
  storageEndpoint?: string;
  internalHosts?: readonly string[];
  internalCidrs?: readonly string[];
  intervalMs?: number;
  now?: () => string;
  warn?: (msg: string) => void;
  setIntervalFn?: (cb: () => void, ms: number) => TimerHandle;
  clearIntervalFn?: (h: TimerHandle) => void;
}

export class NetworkAccountant {
  private readonly counterSource: CounterSource;
  private readonly classifier: TrafficClassifier;
  private readonly intervalMs: number;
  private readonly now: () => string;
  private readonly warn: (msg: string) => void;
  private readonly setIntervalFn: (cb: () => void, ms: number) => TimerHandle;
  private readonly clearIntervalFn: (h: TimerHandle) => void;

  private baseline: NetCounters | null = null;
  private last: NetCounters | null = null;
  private notedInternal = 0;
  private notedExternal = 0;
  private warned = false;
  private timer: TimerHandle | null = null;

  constructor(opts: NetworkAccountantOptions = {}) {
    this.counterSource = opts.counterSource ?? procNetDevCounterSource();
    const internalHosts = [...(opts.internalHosts ?? [])];
    if (opts.controlPlaneUrl) internalHosts.push(hostFromEndpoint(opts.controlPlaneUrl));
    if (opts.storageEndpoint) internalHosts.push(hostFromEndpoint(opts.storageEndpoint));
    this.classifier =
      opts.classifier ?? makeDefaultClassifier({ internalHosts, internalCidrs: opts.internalCidrs ?? [] });
    this.intervalMs = opts.intervalMs ?? 10_000;
    this.now = opts.now ?? nowIso;
    this.warn = opts.warn ?? ((msg) => console.warn(`[ecf-agent] ${msg}`));
    this.setIntervalFn = opts.setIntervalFn ?? ((cb, ms) => setInterval(cb, ms));
    this.clearIntervalFn = opts.clearIntervalFn ?? ((h) => clearInterval(h));
  }

  /** Establish the sampling baseline. Call once when the agent boots. */
  async start(): Promise<void> {
    this.baseline = await this.sample();
  }

  async sample(): Promise<NetCounters | null> {
    const c = await this.counterSource();
    if (c) {
      this.last = c;
      if (this.baseline === null) this.baseline = c;
    } else if (!this.warned) {
      this.warned = true;
      this.warn(
        `network counters unavailable on ${process.platform}; accounting degrades to noted traffic only (§10.2)`,
      );
    }
    return c ?? null;
  }

  /** Attribute observed traffic to a destination host (classified internal/external). */
  noteTraffic(host: string, bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    if (this.classifier.classify(host) === "internal") this.notedInternal += bytes;
    else this.notedExternal += bytes;
  }

  totals(): { total: number; internal: number; external: number } {
    if (!this.baseline || !this.last) {
      return { total: this.notedInternal + this.notedExternal, internal: this.notedInternal, external: this.notedExternal };
    }
    const total = Math.max(
      0,
      this.last.rxBytes + this.last.txBytes - (this.baseline.rxBytes + this.baseline.txBytes),
    );
    const internal = Math.min(this.notedInternal, total);
    return { total, internal, external: Math.max(0, total - internal) };
  }

  report(leaseId: string, epoch: number, jobId?: string): NetworkReport {
    const t = this.totals();
    return {
      job_id: jobId ?? null,
      lease_id: leaseId,
      epoch,
      external_bytes: Math.round(t.external),
      internal_bytes: Math.round(t.internal),
      at: this.now(),
    };
  }

  /** Periodic report emission during a job (interval injectable). */
  startPeriodic(
    emit: (report: NetworkReport) => void | Promise<void>,
    ctx: PeriodicReportContext,
    intervalMs: number = this.intervalMs,
  ): void {
    this.stopPeriodic();
    this.timer = this.setIntervalFn(() => {
      void (async () => {
        try {
          await this.sample();
          await emit(this.report(ctx.leaseId, ctx.epoch, ctx.jobId));
        } catch (err) {
          this.warn(`periodic network report failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      })();
    }, intervalMs);
  }

  stopPeriodic(): void {
    if (this.timer !== null) {
      this.clearIntervalFn(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Network accounting tests: /proc/net/dev parsing from a fixture string,
 * default classifier behavior, report shape (validated against the contract
 * schema), periodic emission with an injected interval.
 */
import { describe, expect, it, vi } from "vitest";
import { NetworkReportSchema } from "@ecf/contracts";
import {
  NetworkAccountant,
  ipv4InCidr,
  ipv4ToNumber,
  makeDefaultClassifier,
  parseProcNetDev,
  procNetDevCounterSource,
} from "../src/accounting.ts";

// Realistic /proc/net/dev shape: two header lines, then per-interface rows
// "iface: rx_bytes rx_packets ... (8 rx fields) tx_bytes tx_packets ...".
const PROC_FIXTURE = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo:  999999    1000    0    0    0     0          0         0  999999    1000    0    0    0     0       0          0
  eth0: 1000000  10000    0    0    0     0          0         0  500000    8000    0    0    0     0       0          0
  eth1:     100       2    0    0    0     0          0         0      50       1    0    0    0     0       0          0
`;

describe("parseProcNetDev", () => {
  it("sums RX/TX bytes over physical interfaces, excluding loopback", () => {
    expect(parseProcNetDev(PROC_FIXTURE)).toEqual({ rxBytes: 1_000_100, txBytes: 500_050 });
  });

  it("returns zeros for empty/garbage input", () => {
    expect(parseProcNetDev("")).toEqual({ rxBytes: 0, txBytes: 0 });
    expect(parseProcNetDev("no colons here\nstill none")).toEqual({ rxBytes: 0, txBytes: 0 });
  });
});

describe("ipv4 helpers", () => {
  it("parses and matches CIDRs", () => {
    expect(ipv4ToNumber("10.0.0.1")).toBe(10 * 2 ** 24 + 1);
    expect(ipv4ToNumber("10.0.0")).toBeNull();
    expect(ipv4ToNumber("10.0.0.256")).toBeNull();
    expect(ipv4InCidr("10.1.2.3", "10.0.0.0/8")).toBe(true);
    expect(ipv4InCidr("11.1.2.3", "10.0.0.0/8")).toBe(false);
    expect(ipv4InCidr("192.168.1.42", "192.168.1.0/24")).toBe(true);
    expect(ipv4InCidr("192.168.2.42", "192.168.1.0/24")).toBe(false);
    expect(ipv4InCidr("1.2.3.4", "0.0.0.0/0")).toBe(true);
    expect(ipv4InCidr("not-an-ip", "10.0.0.0/8")).toBe(false);
  });
});

describe("makeDefaultClassifier", () => {
  const classifier = makeDefaultClassifier({
    internalHosts: ["cp.internal", "oss-internal.aliyuncs.com"],
    internalCidrs: ["10.0.0.0/8"],
  });

  it("matches exact hosts and subdomains", () => {
    expect(classifier.classify("cp.internal")).toBe("internal");
    expect(classifier.classify("api.cp.internal")).toBe("internal");
    expect(classifier.classify("CP.Internal")).toBe("internal"); // case-insensitive
    expect(classifier.classify("notcp.internal.evil.com")).toBe("external");
  });

  it("matches IPs against internal CIDRs (§10.3 internal first)", () => {
    expect(classifier.classify("10.9.8.7")).toBe("internal");
    expect(classifier.classify("8.8.8.8")).toBe("external");
  });

  it("everything else is external", () => {
    expect(classifier.classify("example.com")).toBe("external");
    expect(classifier.classify("")).toBe("external");
  });
});

describe("NetworkAccountant", () => {
  it("reports internal/external splits from sampled counters + noted traffic", async () => {
    const samples = [
      { rxBytes: 100, txBytes: 50 }, // baseline
      { rxBytes: 300, txBytes: 150 }, // delta total = 300
    ];
    let i = 0;
    const accountant = new NetworkAccountant({
      counterSource: async () => samples[Math.min(i++, samples.length - 1)],
      controlPlaneUrl: "https://cp.internal:8443/base",
      storageEndpoint: "oss-internal.example.com",
      warn: () => {},
    });
    await accountant.start();
    accountant.noteTraffic("cp.internal", 120); // internal (control-plane host)
    accountant.noteTraffic("oss-internal.example.com", 80); // internal (storage host)
    accountant.noteTraffic("pypi.example.com", 40); // external
    await accountant.sample();

    const totals = accountant.totals();
    expect(totals).toEqual({ total: 300, internal: 200, external: 100 });

    const report = accountant.report("lease-1", 7, "job-1");
    // Contract shape validated with the real schema.
    expect(NetworkReportSchema.parse(report)).toEqual(report);
    expect(report).toMatchObject({
      job_id: "job-1",
      lease_id: "lease-1",
      epoch: 7,
      internal_bytes: 200,
      external_bytes: 100,
    });
  });

  it("degrades to noted traffic with a one-time warning when counters are unavailable", async () => {
    const warn = vi.fn();
    const accountant = new NetworkAccountant({ counterSource: async () => undefined, warn });
    await accountant.start();
    await accountant.sample();
    expect(warn).toHaveBeenCalledTimes(1); // one-time only
    accountant.noteTraffic("internal.host", 0); // ignored (non-positive)
    accountant.noteTraffic("external.host", 42);
    const report = accountant.report("lease-1", 1);
    expect(report.external_bytes).toBe(42);
    expect(report.internal_bytes).toBe(0);
    expect(report.job_id).toBeNull();
  });

  it("emits periodic reports through the injected interval", async () => {
    let tick: (() => void) | null = null;
    const clearSpy = vi.fn();
    const emitted: unknown[] = [];
    const accountant = new NetworkAccountant({
      counterSource: async () => ({ rxBytes: 0, txBytes: 0 }),
      warn: () => {},
      setIntervalFn: (cb) => {
        tick = cb;
        return 123 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: clearSpy,
    });
    await accountant.start();
    accountant.startPeriodic((r) => {
      emitted.push(r);
    }, { leaseId: "lease-2", epoch: 3, jobId: "job-2" }, 1000);
    expect(tick).not.toBeNull();
    (tick as unknown as () => void)();
    await new Promise((r) => setTimeout(r, 5)); // let the async tick land
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ lease_id: "lease-2", epoch: 3, job_id: "job-2" });
    accountant.stopPeriodic();
    expect(clearSpy).toHaveBeenCalled();
  });

  it("procNetDevCounterSource returns undefined off Linux (graceful degradation)", async () => {
    const source = procNetDevCounterSource(async () => PROC_FIXTURE);
    const result = await source();
    if (process.platform === "linux") {
      expect(result).toEqual({ rxBytes: 1_000_100, txBytes: 500_050 });
    } else {
      expect(result).toBeUndefined(); // dev machines: no-op + zeros, never crash
    }
  });
});

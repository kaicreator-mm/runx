import { describe, expect, it, vi } from "vitest";
import { probeCellProxyEndpoint } from "../src/cell-proxy.ts";

const endpoint = {
  id: "proxy-main",
  purpose: "http" as const,
  listenHost: "10.12.1.7",
  listenPort: 3128,
  workerProxyUrl: "http://10.12.1.7:3128/",
  allowedCidrs: ["10.12.0.0/16"],
  readiness: { path: "/health", intervalSeconds: 3 },
};

describe("probeCellProxyEndpoint (external-managed, injectable only)", () => {
  it("probes the exact configured private readiness path and returns typed readiness evidence", async () => {
    const fetcher = vi.fn(async () => ({ status: 204 }));
    const result = await probeCellProxyEndpoint(endpoint, {
      fetcher,
      now: (() => { let value = 100; return () => value += 7; })(),
    });
    expect(fetcher).toHaveBeenCalledWith("http://10.12.1.7:3128/health", expect.objectContaining({ method: "GET", redirect: "manual" }));
    expect(result).toMatchObject({
      status: "ready", endpointId: "proxy-main", httpStatus: 204, checkedAtMs: 114, durationMs: 7,
    });
  });

  it("reports non-2xx as not-ready rather than healthy", async () => {
    const result = await probeCellProxyEndpoint(endpoint, {
      fetcher: async () => ({ status: 503 }),
    });
    expect(result).toMatchObject({ status: "not_ready", reason: "http_status", httpStatus: 503 });
  });

  it("bounds a hung fetcher and aborts its signal", async () => {
    let signal: AbortSignal | undefined;
    const result = await probeCellProxyEndpoint(endpoint, {
      timeoutMs: 5,
      fetcher: async (_url, init) => {
        signal = init.signal;
        return new Promise(() => {});
      },
    });
    expect(result).toMatchObject({ status: "not_ready", reason: "timeout", endpointId: "proxy-main" });
    expect(signal?.aborted).toBe(true);
  });

  it("rejects invalid endpoint identity without performing a fetch", async () => {
    const fetcher = vi.fn(async () => ({ status: 200 }));
    const result = await probeCellProxyEndpoint({ ...endpoint, workerProxyUrl: "http://0.0.0.0:3128/" }, { fetcher });
    expect(result).toMatchObject({ status: "not_ready", reason: "invalid_endpoint" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects a scheme-relative readiness path to prevent redirecting the probe to another host", async () => {
    const fetcher = vi.fn(async () => ({ status: 200 }));
    const result = await probeCellProxyEndpoint({ ...endpoint, readiness: { ...endpoint.readiness, path: "//169.254.169.254/latest/meta-data" } }, { fetcher });
    expect(result).toMatchObject({ status: "not_ready", reason: "invalid_endpoint" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects an unbounded timeout configuration", async () => {
    await expect(probeCellProxyEndpoint(endpoint, { timeoutMs: 30_001 })).rejects.toThrow(/1..30000ms/);
  });
});

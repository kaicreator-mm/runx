/** CQ08: never infer listener health from elapsed time or fake response success. */
import { describe, expect, it, vi, afterEach } from "vitest";
import { probeHttpListener } from "../src/inspection/listener-probe.ts";

afterEach(() => vi.useRealTimers());

describe("CQ08 configured HTTP listener reachability", () => {
  it("returns UNKNOWN without a configured endpoint and never fetches", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 200 })) as unknown as typeof fetch;
    expect(await probeHttpListener(null, { fetchImpl })).toEqual({
      state: "unknown", httpStatus: null, latencyMs: null,
    });
    expect(await probeHttpListener("", { fetchImpl })).toMatchObject({ state: "unknown" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a quick fetch REJECTION is unavailable, never a healthy listener", async () => {
    const fetchImpl = vi.fn(async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
    const result = await probeHttpListener("http://127.0.0.1:3128/", { fetchImpl });
    expect(result).toEqual({ state: "unavailable", httpStatus: null, latencyMs: null });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("real HTTP error responses prove only reachability, and cancel body", async () => {
    let cancelled = false;
    const body = new ReadableStream({
      pull() { /* stream remains open until cancelled */ },
      cancel() { cancelled = true; },
    });
    const fetchImpl = vi.fn(async () => new Response(body, { status: 400 })) as unknown as typeof fetch;
    const result = await probeHttpListener("http://127.0.0.1:3128/", { fetchImpl });
    expect(result.state).toBe("reachable");
    expect(result.httpStatus).toBe(400);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    await Promise.resolve();
    expect(cancelled).toBe(true);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("bounds noncooperative hanging fetch with AbortController and clears timers", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>(() => {});
    }) as unknown as typeof fetch;
    const pending = probeHttpListener("http://127.0.0.1:3128/", { fetchImpl, timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(11);
    expect(await pending).toEqual({ state: "unavailable", httpStatus: null, latencyMs: null });
    expect(signals[0]?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("rejects invalid target schemes and credentialed URL without network access", async () => {
    const fetchImpl = vi.fn(async () => new Response("ok", { status: 200 })) as unknown as typeof fetch;
    for (const url of ["file:///etc/passwd", "http://user:pass@example.com/", "javascript:alert(1)", "http://[", "http://localhost/#secret"]) {
      expect((await probeHttpListener(url, { fetchImpl })).state).toBe("unavailable");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("cleans early success timer and does not retry on HTTP 500", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    const result = await probeHttpListener("http://127.0.0.1:3128/", { fetchImpl, timeoutMs: 10 });
    expect(result).toMatchObject({ state: "reachable", httpStatus: 500 });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(11);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

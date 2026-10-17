import { describe, expect, it, vi } from "vitest";
import { createV06OperatorProxyServer } from "../src/v06-operator-proxy.ts";
import { observeV06PublicGuardPreflight } from "../src/v06-guard-preflight.ts";

const secret = "operator-owned-very-long-32bytes-secret-123";
const identity = "cell-guard-a";
async function rig() {
  const readRoute = vi.fn(async () => null);
  const resolveApprovedPrivateTarget = vi.fn(async () => null);
  const guard = {
    admit: vi.fn(async () => ({ admitted: false as const, reason: "EXPOSURE_STALE" as const })),
    revalidateStream: vi.fn(async () => ({ keep_open: false as const, decision: { admitted: false as const, reason: "EXPOSURE_STALE" as const } })),
  };
  const proxy = createV06OperatorProxyServer({
    token: secret, preflightGuardIdentity: identity,
    readRoute, resolveApprovedPrivateTarget, guard,
  });
  const port = await proxy.listenLoopback(0);
  const fetcher: typeof fetch = async (input, init) => {
    const external = new URL(String(input));
    expect(external.origin).toBe("https://gateway.example.com");
    return fetch("http://127.0.0.1:" + port + external.pathname, init);
  };
  return {
    proxy, port, fetcher, readRoute, resolveApprovedPrivateTarget,
    close: () => proxy.close(),
  };
}
const fixed = {
  publicOrigin: "https://gateway.example.com/",
  approvedGuardIdentity: identity,
  exposureId: "exp-a",
  operatorSecret: secret,
  nonce: "a".repeat(32),
};

describe("CJ6 pre-HEALTHY public edge → Guard identity proof", () => {
  it("matches trusted challenge without a Service K01 route or private Worker side effect", async () => {
    const x = await rig();
    try {
      expect(await observeV06PublicGuardPreflight({ ...fixed, fetcher: x.fetcher }))
        .toEqual({ state: "REACHABLE", observed_guard_identity: identity });
      expect(x.readRoute).not.toHaveBeenCalled();
      expect(x.resolveApprovedPrivateTarget).not.toHaveBeenCalled();
      const noRoute = await fetch("http://127.0.0.1:" + x.port + "/e/exp-a/");
      expect(noRoute.status).toBe(403);
    } finally { await x.close(); }
  });
  it("rejects forged guard identity or operator secret, no route opened", async () => {
    const x = await rig();
    try {
      for (const changed of [
        { approvedGuardIdentity: "other-guard" },
        { operatorSecret: "wrong-secret-with-at-least-32-characters" },
      ]) {
        expect((await observeV06PublicGuardPreflight({
          ...fixed, ...changed, fetcher: x.fetcher,
        })).state).toBe("UNAVAILABLE");
      }
      expect(x.resolveApprovedPrivateTarget).not.toHaveBeenCalled();
    } finally { await x.close(); }
  });
  it("rejects internal/plaintext/unqualified origins before network access", async () => {
    const fetcher = vi.fn(async () => new Response(null, { status: 200 }));
    for (const publicOrigin of [
      "http://gateway.example.com/",
      "https://127.0.0.1/",
      "https://localhost/",
      "https://gateway.example.com:8443/",
      "https://gateway.example.com/secret",
      "https://gateway.example.com/?x=1",
      "https://gateway.local/",
    ]) {
      expect((await observeV06PublicGuardPreflight({
        ...fixed, publicOrigin, fetcher,
      })).state).toBe("UNAVAILABLE");
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects 302, stale header and outage without fabricating success", async () => {
    for (const response of [
      new Response(null, { status: 302, headers: { location: "/login" } }),
      new Response("", { status: 200 }),
      new Response("", { status: 200, headers: { "x-runx-guard-preflight": "f".repeat(64) } }),
    ]) {
      expect((await observeV06PublicGuardPreflight({
        ...fixed, fetcher: async () => response,
      })).state).toBe("UNAVAILABLE");
    }
    expect((await observeV06PublicGuardPreflight({
      ...fixed, fetcher: async () => { throw new Error("external DNS down"); },
    })).state).toBe("UNAVAILABLE");
  });
});

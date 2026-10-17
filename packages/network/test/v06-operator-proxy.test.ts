import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import type { V06ExposureRoutePlan } from "../../contracts/src/v06-service.ts";
import { createV06CellIngressGuard } from "../src/v06-ingress-guard.ts";
import type { V06IngressCurrentnessResult } from "../src/v06-ingress-guard.ts";
import { createV06OperatorProxyServer } from "../src/v06-operator-proxy.ts";

const TOKEN = "operator-private-example-opaque-secret-token-01";
const route: V06ExposureRoutePlan = {
  exposure_id: "exp-test", service_id: "service-test",
  effective_tenant: "tenant-a", deployment_id: "deployment-test",
  visibility: "authenticated", protocol: "http", public_visibility_approved: false,
  policy_revision: "policy-one", generation: 1, lease_id: "lease-one", epoch: 1,
  owner_id: "owner-one", agent_incarnation_id: "inc-one", execution_id: "exec-one",
  route_target: "cell_ingress_guard", approved_cell_ingress_identity: "cell-guard-one",
  private_target_ref: "cell-private:approved-app", route_generation: 1,
  expires_at: "2030-10-15T00:00:00Z", receipt_nonce: "receipt-one",
};
function snapshot(r = route) {
  return {
    exposure_id: r.exposure_id, service_id: r.service_id,
    effective_tenant: r.effective_tenant, deployment_id: r.deployment_id,
    visibility: r.visibility, protocol: r.protocol, public_visibility_approved: r.public_visibility_approved,
    policy_revision: r.policy_revision, generation: r.generation,
    lease_id: r.lease_id, epoch: r.epoch, owner_id: r.owner_id,
    agent_incarnation_id: r.agent_incarnation_id, execution_id: r.execution_id,
    approved_cell_ingress_identity: r.approved_cell_ingress_identity,
    private_target_ref: r.private_target_ref, route_generation: r.route_generation,
  };
}
async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address == null || typeof address === "string") throw new Error("missing address");
  return { port: address.port, close: async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } };
}
function guard(readCurrent: (route: V06ExposureRoutePlan) => Promise<V06IngressCurrentnessResult>) {
  return createV06CellIngressGuard({
    approved_cell_ingress_identity: "cell-guard-one", currentness: { readCurrent },
    now: () => "2026-10-15T00:00:00Z",
  });
}

describe("CJ6 bounded operator proxy Cell HTTP lane", () => {
  it("proxies approved HTTP only and revalidates CP on each request without leaking ingress token", async () => {
    const seen: Array<{ path: string | undefined; auth: string | undefined }> = [];
    const backend = await serve((req, res) => {
      seen.push({ path: req.url, auth: req.headers.authorization });
      res.end("approved private app");
    });
    const readCurrent = vi.fn(async () => ({ available: true as const, current: snapshot() }));
    const proxy = createV06OperatorProxyServer({
      token: TOKEN,
      verifiedCaller: async () => ({ authenticated_principal: true, private_network: false }),
      readRoute: async () => route, guard: guard(readCurrent),
      resolveApprovedPrivateTarget: async () => ({ address: "127.0.0.1", port: backend.port }),
    });
    try {
      const port = await proxy.listenLoopback(0);
      for (let i = 0; i < 2; i++) {
        const response = await fetch("http://127.0.0.1:" + port + "/e/exp-test/path?q=1", {
          headers: { authorization: "Bearer " + TOKEN },
        });
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("approved private app");
      }
      expect(readCurrent).toHaveBeenCalledTimes(4); // initial + pre-dial, twice
      expect(seen).toEqual([
        { path: "/path?q=1", auth: undefined }, { path: "/path?q=1", auth: undefined },
      ]);
    } finally { await proxy.close(); await backend.close(); }
  });

  it("does not treat the bridge bearer or forged headers as authenticated clients", async () => {
    let privateEffects = 0;
    const backend = await serve((_req, res) => { privateEffects++; res.end("unexpected"); });
    const proxy = createV06OperatorProxyServer({
      token: TOKEN, readRoute: async () => route,
      guard: guard(async () => ({ available: true, current: snapshot() })),
      resolveApprovedPrivateTarget: async () => ({ address: "127.0.0.1", port: backend.port }),
      // No trusted client verifier: authenticated/private policy MUST deny.
    });
    try {
      const port = await proxy.listenLoopback(0);
      const response = await fetch("http://127.0.0.1:" + port + "/e/exp-test/", {
        headers: {
          authorization: "Bearer " + TOKEN,
          "x-runx-authenticated": "true",
          "x-forwarded-user": "admin",
        },
      });
      expect(response.status).toBe(403);
      expect(privateEffects).toBe(0);
    } finally { await proxy.close(); await backend.close(); }
  });

  it("revalidates trusted caller proof before dialing, not just the CP Lease", async () => {
    let effects = 0;
    let calls = 0;
    const backend = await serve((_req, res) => { effects++; res.end("unsafe"); });
    const proxy = createV06OperatorProxyServer({
      token: TOKEN, readRoute: async () => route,
      guard: guard(async () => ({ available: true, current: snapshot() })),
      verifiedCaller: async () => ({
        authenticated_principal: ++calls === 1, private_network: false,
      }),
      resolveApprovedPrivateTarget: async () => ({ address: "127.0.0.1", port: backend.port }),
    });
    try {
      const port = await proxy.listenLoopback(0);
      const res = await fetch("http://127.0.0.1:" + port + "/e/exp-test/", {
        headers: { authorization: "Bearer " + TOKEN },
      });
      expect(res.status).toBe(503);
      expect(calls).toBe(2);
      expect(effects).toBe(0);
    } finally { await proxy.close(); await backend.close(); }
  });

  it("denies bad/missing token, unknown route, and unavailable CP before backend effect", async () => {
    let effects = 0;
    const backend = await serve((_req, res) => { effects++; res.end("unexpected"); });
    const readCurrent = vi.fn(async () => ({
      available: false as const, reason: "INGRESS_UNAVAILABLE" as const,
    }));
    const proxy = createV06OperatorProxyServer({
      token: TOKEN,
      verifiedCaller: async () => ({ authenticated_principal: true, private_network: false }),
      readRoute: async (id) => id === "exp-test" ? route : null,
      guard: guard(readCurrent),
      resolveApprovedPrivateTarget: async () => ({ address: "127.0.0.1", port: backend.port }),
    });
    try {
      const port = await proxy.listenLoopback(0);
      const base = "http://127.0.0.1:" + port;
      expect((await fetch(base + "/e/exp-test/")).status).toBe(403);
      expect((await fetch(base + "/e/exp-test/", {
        headers: { authorization: "Bearer wrong" },
      })).status).toBe(403);
      const h = { authorization: "Bearer " + TOKEN };
      expect((await fetch(base + "/e/unknown/", { headers: h })).status).toBe(503);
      expect((await fetch(base + "/e/exp-test/", { headers: h })).status).toBe(503);
      expect(effects).toBe(0);
    } finally { await proxy.close(); await backend.close(); }
  });

  it("fails closed if CP owner is revoked while the trusted target resolver is running", async () => {
    let effects = 0;
    const backend = await serve((_req, res) => { effects++; res.end("unsafe"); });
    let reads = 0;
    const readCurrent = vi.fn(async () => (++reads === 1
      ? { available: true as const, current: snapshot() }
      : { available: false as const, reason: "EXPOSURE_STALE" as const }));
    const proxy = createV06OperatorProxyServer({
      token: TOKEN,
      verifiedCaller: async () => ({ authenticated_principal: true, private_network: false }),
      readRoute: async () => route, guard: guard(readCurrent),
      resolveApprovedPrivateTarget: async () => ({ address: "127.0.0.1", port: backend.port }),
    });
    try {
      const port = await proxy.listenLoopback(0);
      const response = await fetch("http://127.0.0.1:" + port + "/e/exp-test/", {
        headers: { authorization: "Bearer " + TOKEN },
      });
      expect(response.status).toBe(503);
      expect(reads).toBe(2);
      expect(effects).toBe(0);
    } finally { await proxy.close(); await backend.close(); }
  });

  it("never dials public-IP backend and does not expose unsafe mutation methods", async () => {
    const readCurrent = vi.fn(async () => ({ available: true as const, current: snapshot() }));
    const proxy = createV06OperatorProxyServer({
      token: TOKEN,
      verifiedCaller: async () => ({ authenticated_principal: true, private_network: false }),
      readRoute: async () => route, guard: guard(readCurrent),
      resolveApprovedPrivateTarget: async () => ({ address: "8.8.8.8", port: 80 }),
    });
    try {
      const port = await proxy.listenLoopback(0);
      const url = "http://127.0.0.1:" + port + "/e/exp-test/";
      expect((await fetch(url, { headers: { authorization: "Bearer " + TOKEN } })).status).toBe(503);
      expect((await fetch(url, { method: "DELETE", headers: { authorization: "Bearer " + TOKEN } })).status).toBe(405);
    } finally { await proxy.close(); }
  });

  it("terminates a live streaming response after CP currentness revocation", async () => {
    const backend = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data:first\n\n");
      const t = setInterval(() => res.write("data:next\n\n"), 25);
      res.once("close", () => clearInterval(t));
    });
    let current = true;
    const readCurrent = vi.fn(async () => current
      ? { available: true as const, current: snapshot() }
      : { available: false as const, reason: "EXPOSURE_STALE" as const });
    const proxy = createV06OperatorProxyServer({
      token: TOKEN,
      verifiedCaller: async () => ({ authenticated_principal: true, private_network: false }),
      readRoute: async () => route, guard: guard(readCurrent),
      resolveApprovedPrivateTarget: async () => ({ address: "127.0.0.1", port: backend.port }),
      streamRecheckMs: 50,
    });
    try {
      const port = await proxy.listenLoopback(0);
      const response = await fetch("http://127.0.0.1:" + port + "/e/exp-test/events", {
        headers: { authorization: "Bearer " + TOKEN },
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      current = false;
      const end = await Promise.race([
        (async () => {
          while (true) { const part = await reader.read(); if (part.done) return "closed"; }
        })().catch(() => "closed"),
        new Promise<string>((resolve) => setTimeout(() => resolve("timed_out"), 1500)),
      ]);
      expect(end).toBe("closed");
      expect(readCurrent.mock.calls.length).toBeGreaterThan(1);
    } finally { await proxy.close(); await backend.close(); }
  });
});

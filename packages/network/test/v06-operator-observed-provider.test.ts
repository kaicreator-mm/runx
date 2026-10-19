import { createHmac } from "node:crypto";
import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createV06OperatorObservedIngressProvider } from "../src/v06-operator-observed-provider.ts";
import { ensureV06IngressProviderRoute } from "../src/v06-ingress-provider.ts";

const secret = "operator-provisioned-ingress-secret-32-characters";
const route = {
  exposure_id: "exp-one", service_id: "svc-one",
  effective_tenant: "tenant-a", deployment_id: "deployment-a",
  visibility: "authenticated" as const, protocol: "https" as const,
  public_visibility_approved: false, policy_revision: "policy-one",
  generation: 2, lease_id: "lease-one", epoch: 3,
  owner_id: "owner-one", agent_incarnation_id: "inc-one",
  execution_id: "exec-one", route_target: "cell_ingress_guard" as const,
  approved_cell_ingress_identity: "guard-one",
  private_target_ref: "cell-private:app",
  route_generation: 1, expires_at: "2026-10-18T10:00:00Z",
  receipt_nonce: "nonce-one",
};
const now = "2026-10-18T09:00:00Z";
async function fixture() {
  const backend = createServer(socket => socket.end());
  await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
  const address = backend.address();
  if (address == null || typeof address === "string") throw new Error("missing backend");
  const resolver = vi.fn(async (ref: string) =>
    ref === route.private_target_ref ? { address: "127.0.0.1", port: address.port } : null);
  const fetcher = vi.fn(async (value: string | URL | Request) => {
    const url = new URL(String(value));
    const match = /^\/e\/exp-one\/__runx\/guard-probe\/([0-9a-f]{32})$/.exec(url.pathname);
    if (url.origin !== "https://gateway.example.com" || match == null)
      return new Response(null, { status: 404 });
    const digest = createHmac("sha256", secret).update(
      "runx-v06-guard-preflight:guard-one:exp-one:" + match[1]!,
    ).digest("hex");
    return new Response(null, {
      status: 200, headers: { "x-runx-guard-preflight": digest },
    });
  });
  function provider(override: Partial<Parameters<typeof createV06OperatorObservedIngressProvider>[0]> = {}) {
    return createV06OperatorObservedIngressProvider({
      publicOrigin: "https://gateway.example.com/",
      approvedGuardIdentity: "guard-one", operatorSecret: secret,
      resolveApprovedPrivateTarget: resolver, now: () => now,
      fetcher: fetcher as typeof fetch, allowLoopbackForTest: true,
      ...override,
    });
  }
  return {
    resolver, fetcher, provider, backend,
    async close() { await new Promise<void>(resolve => backend.close(() => resolve())); },
  };
}

describe("CJ6 operator-provisioned ingress real-observation seam", () => {
  it("requires a positive public Guard challenge AND actual private target TCP", async () => {
    const x = await fixture();
    try {
      const result = await ensureV06IngressProviderRoute({
        route, provider: x.provider(), now: () => now,
      });
      expect(result.state).toBe("READY");
      if (result.state === "READY") {
        expect(result.receipt).toMatchObject({
          route_generation: 1, owner_id: "owner-one",
          lease_id: "lease-one", epoch: 3,
          observed_cell_ingress_identity: "guard-one",
          verified_target_ref: "cell-private:app", observed_health: "healthy",
        });
      }
      expect(x.fetcher).toHaveBeenCalledTimes(2);
      expect(x.resolver).toHaveBeenCalledTimes(2);
    } finally { await x.close(); }
  });
  it("requires explicit operator edge reservation to cover the entire approved route", async () => {
    const x = await fixture();
    try {
      const reserved = x.provider({ approvedEdgeLeaseUntil: route.expires_at });
      const proof = await reserved.observeRoute(route);
      expect(proof?.active_until).toBe(new Date(route.expires_at).toISOString());
      expect(await x.provider({
        approvedEdgeLeaseUntil: "2026-10-18T09:30:00Z",
      }).observeRoute(route)).toBeNull();
      expect(await x.provider({
        approvedEdgeLeaseUntil: "2026-10-19T09:30:00Z",
      }).observeRoute(route)).toBeNull();
    } finally { await x.close(); }
  });
  it("never issues a receipt for forged public Guard or unknown private ref", async () => {
    const x = await fixture();
    try {
      expect(await x.provider({ operatorSecret: "different-operator-secret-with-32chars" })
        .ensureRoute(route)).toBeNull();
      expect(x.resolver).not.toHaveBeenCalled();
      expect(await x.provider().ensureRoute({
        ...route, private_target_ref: "cell-private:unknown",
      })).toBeNull();
    } finally { await x.close(); }
  });
  it("does not report route healthy if target is unavailable or public front down", async () => {
    const x = await fixture();
    try {
      expect(await x.provider({ fetcher: async () => { throw new Error("offline"); } })
        .observeRoute(route)).toBeNull();
      expect(x.resolver).not.toHaveBeenCalled();
      const dead = x.provider({
        resolveApprovedPrivateTarget: async () => ({ address: "8.8.8.8", port: 22 }),
      });
      expect(await dead.ensureRoute(route)).toBeNull();
    } finally { await x.close(); }
  });
  it("reports physical withdraw uncertain; never asserts control over external edge", async () => {
    const x = await fixture();
    try {
      expect(await x.provider().withdrawRoute({ exposure_id: "exp-one", route_generation: 1 }))
        .toBe(false);
    } finally { await x.close(); }
  });
});

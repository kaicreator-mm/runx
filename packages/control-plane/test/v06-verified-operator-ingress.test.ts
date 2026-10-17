import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createV06VerifiedOperatorIngress } from "../src/v06-verified-operator-ingress.ts";

const secret = "operator-approved-ingress-bridge-secret-32chars";
const origin = "https://gateway.example.com/";
const identity = "guard-one";
const clock = "2026-10-18T06:00:00Z";
const route = {
  exposure_id: "exposure-one", service_id: "service-one",
  effective_tenant: "tenant-a", deployment_id: "deployment-a",
  visibility: "authenticated" as const, protocol: "https" as const,
  public_visibility_approved: false, policy_revision: "policy-a",
  generation: 2, lease_id: "lease-one", epoch: 3,
  owner_id: "owner-one", agent_incarnation_id: "inc-one",
  execution_id: "exec-one", route_target: "cell_ingress_guard" as const,
  approved_cell_ingress_identity: identity,
  private_target_ref: "cell-private:app", route_generation: 1,
  expires_at: "2026-10-18T09:00:00Z", receipt_nonce: "nonce-one",
};
const receipt = {
  exposure_id: route.exposure_id, route_generation: 1,
  owner_id: route.owner_id, lease_id: route.lease_id, epoch: 3,
  agent_incarnation_id: route.agent_incarnation_id,
  observed_cell_ingress_identity: identity,
  verified_target_ref: route.private_target_ref,
  active_until: "2026-10-18T08:00:00Z",
  observed_health: "healthy" as const,
};
function rig() {
  const provider = {
    ensureRoute: vi.fn(async () => receipt),
    observeRoute: vi.fn(async () => receipt),
    withdrawRoute: vi.fn(async () => true),
  };
  const fetcher = vi.fn(async (url: string | URL | Request) => {
    const pathname = new URL(String(url)).pathname;
    const match = /^\/e\/exposure-one\/__runx\/guard-probe\/([a-f0-9]{32})$/.exec(pathname);
    if (match == null) return new Response(null, { status: 404 });
    const digest = createHmac("sha256", secret).update(
      "runx-v06-guard-preflight:" + identity + ":exposure-one:" + match[1]!,
    ).digest("hex");
    return new Response(null, {
      status: 200, headers: { "x-runx-guard-preflight": digest },
    });
  });
  const verify = createV06VerifiedOperatorIngress({
    provider, publicOrigin: origin, approvedGuardIdentity: identity,
    operatorSecret: secret, now: () => clock,
    fetcher: fetcher as typeof fetch,
  });
  return { provider, fetcher, verify };
}
describe("CJ6 bounded operator ingress evidence chain", () => {
  it("requires both physical provider ensure+independent observe and matching public Guard challenge", async () => {
    const x = rig();
    expect(await x.verify(route)).toEqual(receipt);
    expect(x.provider.ensureRoute).toHaveBeenCalledExactlyOnceWith(route);
    expect(x.provider.observeRoute).toHaveBeenCalledExactlyOnceWith(route);
    expect(x.fetcher).toHaveBeenCalledTimes(1);
    const url = String(x.fetcher.mock.calls[0]?.[0]);
    expect(url).toMatch(/^https:\/\/gateway\.example\.com\/e\/exposure-one\/__runx\/guard-probe\/[0-9a-f]{32}$/);
  });
  it("never probes the public edge if the provider receipt does not match owner or Lease", async () => {
    const x = rig();
    x.provider.observeRoute.mockResolvedValueOnce({ ...receipt, epoch: 4 });
    expect(await x.verify(route)).toBeNull();
    expect(x.fetcher).not.toHaveBeenCalled();
  });
  it("denies wrong Guard identity before even calling provider", async () => {
    const x = rig();
    expect(await x.verify({
      ...route, approved_cell_ingress_identity: "other-guard",
    })).toBeNull();
    expect(x.provider.ensureRoute).not.toHaveBeenCalled();
  });
  it("does not fabricate a route receipt when public Guard is absent", async () => {
    const x = rig();
    x.fetcher.mockRejectedValueOnce(new Error("public DNS unavailable"));
    expect(await x.verify(route)).toBeNull();
    expect(x.provider.observeRoute).toHaveBeenCalledTimes(1);
  });
});

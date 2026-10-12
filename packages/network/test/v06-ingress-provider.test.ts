import { describe, expect, it, vi } from "vitest";
import type {
  V06ExposureRoutePlan,
  V06ExposureRouteReceipt,
} from "../../contracts/src/v06-service.ts";
import {
  ensureV06IngressProviderRoute,
  withdrawV06IngressProviderRoute,
} from "../src/v06-ingress-provider.ts";
import { createV06CloudflareTunnelProvider } from "../src/v06-cloudflare-tunnel-adapter.ts";

const route: V06ExposureRoutePlan = {
  exposure_id: "exp-01", service_id: "svc-01",
  effective_tenant: "tenant-a", deployment_id: "dep-a",
  visibility: "authenticated", protocol: "https",
  public_visibility_approved: false, policy_revision: "policy-01",
  generation: 2, lease_id: "lease-01", epoch: 3,
  owner_id: "owner-01", agent_incarnation_id: "inc-01",
  execution_id: "exec-01", route_target: "cell_ingress_guard",
  approved_cell_ingress_identity: "guard-a",
  private_target_ref: "cell-private:service-a", route_generation: 7,
  expires_at: "2026-10-12T12:00:00Z", receipt_nonce: "nonce-01",
};
const receipt: V06ExposureRouteReceipt = {
  exposure_id: "exp-01", route_generation: 7, owner_id: "owner-01",
  lease_id: "lease-01", epoch: 3, agent_incarnation_id: "inc-01",
  observed_cell_ingress_identity: "guard-a",
  verified_target_ref: "cell-private:service-a",
  active_until: "2026-10-12T12:00:00Z", observed_health: "healthy",
};

describe("G01 IngressProvider", () => {
  it("requires ensure + independent observation at the stable Cell guard", async () => {
    const provider = {
      ensureRoute: vi.fn(async () => receipt),
      observeRoute: vi.fn(async () => receipt),
      withdrawRoute: vi.fn(async () => true),
    };
    await expect(ensureV06IngressProviderRoute({
      route, provider, now: () => "2026-10-12T11:00:00Z",
    })).resolves.toEqual({ state: "READY", receipt });
    expect(provider.ensureRoute).toHaveBeenCalledWith(route);
    expect(provider.observeRoute).toHaveBeenCalledWith(route);
  });

  it("does not accept provider health for the wrong guard/target", async () => {
    const provider = {
      ensureRoute: vi.fn(async () => receipt),
      observeRoute: vi.fn(async () => ({ ...receipt, observed_cell_ingress_identity: "other-guard" })),
      withdrawRoute: vi.fn(async () => true),
    };
    await expect(ensureV06IngressProviderRoute({
      route, provider, now: () => "2026-10-12T11:00:00Z",
    })).resolves.toMatchObject({ state: "INGRESS_UNAVAILABLE" });
  });

  it("rejects direct Worker routes before any provider effect", async () => {
    const provider = {
      ensureRoute: vi.fn(async () => receipt),
      observeRoute: vi.fn(async () => receipt),
      withdrawRoute: vi.fn(async () => true),
    };
    await expect(ensureV06IngressProviderRoute({
      route: { ...route, route_target: "worker_direct" },
      provider, now: () => "2026-10-12T11:00:00Z",
    })).resolves.toMatchObject({ state: "UNSUPPORTED_INGRESS" });
    expect(provider.ensureRoute).not.toHaveBeenCalled();
  });

  it("treats failed provider withdrawal as uncertain, never proof of route revocation", async () => {
    const provider = {
      ensureRoute: vi.fn(async () => receipt),
      observeRoute: vi.fn(async () => receipt),
      withdrawRoute: vi.fn(async () => false),
    };
    await expect(withdrawV06IngressProviderRoute({ route, provider }))
      .resolves.toEqual({ state: "WITHDRAW_UNCERTAIN" });
  });

  it("Cloudflare candidate receives only the approved Cell-private origin", async () => {
    const ensure = vi.fn(async () => ({
      active_until: "2026-10-12T12:00:00Z",
      observed_cell_ingress_identity: "guard-a",
      verified_target_ref: "cell-private:service-a",
      healthy: true,
    }));
    const provider = createV06CloudflareTunnelProvider({
      ensure,
      observe: vi.fn(async () => ({
        active_until: "2026-10-12T12:00:00Z",
        observed_cell_ingress_identity: "guard-a",
        verified_target_ref: "cell-private:service-a",
        healthy: true,
      })),
      withdraw: vi.fn(async () => true),
    });
    await expect(provider.ensureRoute(route)).resolves.toEqual(receipt);
    expect(ensure).toHaveBeenCalledWith(expect.objectContaining({
      origin_ref: "cell-private:service-a",
      approved_cell_ingress_identity: "guard-a",
    }));
  });
});

import { describe, expect, it, vi } from "vitest";
import type { V06ExposureRoutePlan } from "../../contracts/src/v06-service.ts";
import { createV06CellIngressGuard } from "../src/v06-ingress-guard.ts";

const route: V06ExposureRoutePlan = {
  exposure_id: "exp-01",
  service_id: "svc-01",
  effective_tenant: "tenant-a",
  deployment_id: "dep-a",
  visibility: "authenticated",
  protocol: "https",
  public_visibility_approved: false,
  policy_revision: "policy-01",
  generation: 2,
  lease_id: "lease-01",
  epoch: 3,
  owner_id: "owner-01",
  agent_incarnation_id: "inc-01",
  execution_id: "exec-01",
  route_target: "cell_ingress_guard",
  approved_cell_ingress_identity: "guard-a",
  private_target_ref: "cell-private:service-a",
  route_generation: 7,
  expires_at: "2026-10-12T12:00:00Z",
  receipt_nonce: "nonce-01",
};

function current(r: V06ExposureRoutePlan = route) {
  return {
    exposure_id: r.exposure_id, service_id: r.service_id,
    effective_tenant: r.effective_tenant, deployment_id: r.deployment_id,
    visibility: r.visibility, protocol: r.protocol,
    public_visibility_approved: r.public_visibility_approved,
    policy_revision: r.policy_revision, generation: r.generation,
    lease_id: r.lease_id, epoch: r.epoch, owner_id: r.owner_id,
    agent_incarnation_id: r.agent_incarnation_id, execution_id: r.execution_id,
    approved_cell_ingress_identity: r.approved_cell_ingress_identity,
    private_target_ref: r.private_target_ref, route_generation: r.route_generation,
  };
}

const authenticated = { authenticated_principal: true, private_network: false };

describe("G01 Cell ingress guard", () => {
  it("performs a fresh CP currentness read for every admitted request", async () => {
    const readCurrent = vi.fn(async () => ({ available: true as const, current: current() }));
    const guard = createV06CellIngressGuard({
      approved_cell_ingress_identity: "guard-a",
      currentness: { readCurrent },
      now: () => "2026-10-12T11:00:00Z",
    });
    await expect(guard.admit(route, authenticated)).resolves.toEqual({
      admitted: true, exposure_id: "exp-01", route_generation: 7,
    });
    await expect(guard.admit(route, authenticated)).resolves.toEqual({
      admitted: true, exposure_id: "exp-01", route_generation: 7,
    });
    expect(readCurrent).toHaveBeenCalledTimes(2);
  });

  it("fails closed on CP outage and epoch/route rollover", async () => {
    const unavailable = createV06CellIngressGuard({
      approved_cell_ingress_identity: "guard-a",
      currentness: { readCurrent: async () => ({ available: false as const, reason: "INGRESS_UNAVAILABLE" as const }) },
      now: () => "2026-10-12T11:00:00Z",
    });
    await expect(unavailable.admit(route, authenticated)).resolves.toEqual({
      admitted: false, reason: "INGRESS_UNAVAILABLE",
    });

    const stale = createV06CellIngressGuard({
      approved_cell_ingress_identity: "guard-a",
      currentness: {
        readCurrent: async () => ({
          available: true as const,
          current: { ...current(), epoch: 4, route_generation: 8 },
        }),
      },
      now: () => "2026-10-12T11:00:00Z",
    });
    await expect(stale.admit(route, authenticated)).resolves.toEqual({
      admitted: false, reason: "EXPOSURE_STALE",
    });
  });

  it("rejects direct Worker/public bypass and public exposure without explicit approval", async () => {
    const readCurrent = vi.fn(async () => ({ available: true as const, current: current() }));
    const guard = createV06CellIngressGuard({
      approved_cell_ingress_identity: "guard-a",
      currentness: { readCurrent },
      now: () => "2026-10-12T11:00:00Z",
    });
    await expect(guard.admit({ ...route, route_target: "worker_direct" }, authenticated)).resolves.toEqual({
      admitted: false, reason: "UNSUPPORTED_INGRESS",
    });
    await expect(guard.admit({ ...route, private_target_ref: "https://worker.example" }, authenticated)).resolves.toEqual({
      admitted: false, reason: "UNSUPPORTED_INGRESS",
    });
    await expect(guard.admit({
      ...route, visibility: "public", public_visibility_approved: false,
    }, authenticated)).resolves.toEqual({ admitted: false, reason: "POLICY_DENIED" });
    expect(readCurrent).not.toHaveBeenCalled();
  });

  it("requires runx auth/private classification for non-public visibility", async () => {
    const readCurrent = vi.fn(async () => ({ available: true as const, current: current() }));
    const guard = createV06CellIngressGuard({
      approved_cell_ingress_identity: "guard-a",
      currentness: { readCurrent },
      now: () => "2026-10-12T11:00:00Z",
    });
    await expect(guard.admit(route, {
      authenticated_principal: false, private_network: false,
    })).resolves.toEqual({ admitted: false, reason: "POLICY_DENIED" });
    await expect(guard.admit({ ...route, visibility: "private" }, {
      authenticated_principal: true, private_network: false,
    })).resolves.toEqual({ admitted: false, reason: "POLICY_DENIED" });
    expect(readCurrent).not.toHaveBeenCalled();
  });

  it("closes a long-lived stream when fresh currentness is lost", async () => {
    const readCurrent = vi.fn()
      .mockResolvedValueOnce({ available: true, current: current() })
      .mockResolvedValueOnce({ available: false, reason: "EXPOSURE_STALE" });
    const guard = createV06CellIngressGuard({
      approved_cell_ingress_identity: "guard-a",
      currentness: { readCurrent },
      now: () => "2026-10-12T11:00:00Z",
    });
    await expect(guard.revalidateStream(route, authenticated)).resolves.toMatchObject({ keep_open: true });
    await expect(guard.revalidateStream(route, authenticated)).resolves.toEqual({
      keep_open: false,
      decision: { admitted: false, reason: "EXPOSURE_STALE" },
    });
  });
});

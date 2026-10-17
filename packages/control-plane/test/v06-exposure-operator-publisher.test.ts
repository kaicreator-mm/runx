import { describe, expect, it, vi } from "vitest";
import { SqliteStore } from "../src/store/sqlite.ts";
import { createV06OperatorExposurePublisher } from "../src/v06-exposure-operator-publisher.ts";
import type { V06ExposureRoutePlan, V06ExposureRouteReceipt } from "../../contracts/src/v06-service.ts";

const now = "2026-10-15T12:00:00Z";
const approval = {
  exposure_id: "exposure-one", service_id: "service-one",
  deployment_id: "deployment-one", effective_tenant: "tenant-one",
  visibility: "authenticated" as const, protocol: "https" as const,
  public_visibility_approved: false, policy_revision: "policy-one",
  approved_cell_ingress_identity: "guard-one",
  private_target_ref: "cell-private:app-one",
  route_generation: 1, expires_at: "2026-10-16T12:00:00Z",
  receipt_nonce: "nonce-one",
};
const service = {
  service_id: "service-one", desired_state: "RUNNING",
  environment_id: "env-one", oci_runtime_revision_ref: "oci-one",
  execution_id: "execution-one", owner_id: "owner-one", generation: 2,
  admitted_owner_lease_id: "lease-one", admitted_owner_epoch: 3,
  agent_incarnation_id: "inc-one", observed_health: "READY",
};
const env = {
  env_id: "env-one", tenant: "tenant-one", state: "READY",
  current_owner_id: "owner-one", generation: 2,
};
const owner = {
  owner_id: "owner-one", env_id: "env-one", node_id: "agent-one",
  generation: 2, agent_incarnation_id: "inc-one", ended_at: null,
  allocation: { kind: "lease", lease_id: "lease-one", epoch: 3 },
};
const allocation = {
  allocation_id: "allocation-one", state: "live", resource_kind: "lease",
  owner_id: "owner-one", lease_id: "lease-one", lease_epoch: 3,
};
function receipt(route: V06ExposureRoutePlan) {
  return {
    exposure_id: route.exposure_id, route_generation: route.route_generation,
    owner_id: route.owner_id, lease_id: route.lease_id, epoch: route.epoch,
    agent_incarnation_id: route.agent_incarnation_id,
    observed_cell_ingress_identity: route.approved_cell_ingress_identity,
    verified_target_ref: route.private_target_ref,
    active_until: route.expires_at, observed_health: "healthy" as const,
  };
}
function rig() {
  const store = new SqliteStore(":memory:");
  store.createV06ProductRecord({
    effective_tenant: "tenant-one", record_kind: "service", record_id: "service-one",
    state: "READY", payload: service, create_request_key: "seed-service-one",
    created_at: now, updated_at: now,
  });
  const getEnv = vi.spyOn(store, "getEnvironment").mockReturnValue(env as never);
  const getOwner = vi.spyOn(store, "getEnvironmentOwner").mockReturnValue(owner as never);
  const findLiveAllocation = vi.spyOn(store, "findLiveAllocation")
    .mockReturnValue(allocation as never);
  const history = vi.spyOn(store, "listEnvironmentHistory").mockReturnValue({
    executions: [{
      execution_id: "execution-one", status: "STARTED",
      owner_id: "owner-one", generation: 2, agent_incarnation_id: "inc-one",
    }], operations: [],
  } as never);
  const registry = {
    listLiveEnvironmentAgents: vi.fn(() => [{
      agent_id: "agent-one", agent_incarnation_id: "inc-one",
    }]),
  };
  const ensureVerifiedOperatorIngress = vi.fn(async (route: V06ExposureRoutePlan): Promise<V06ExposureRouteReceipt | null> => receipt(route));
  const publisher = createV06OperatorExposurePublisher({
    store, registry: registry as never, approval,
    ensureVerifiedOperatorIngress, now: () => now,
  });
  const exposed = () => store.getV06ProductRecord({
    effective_tenant: "tenant-one", record_kind: "exposure", record_id: "exposure-one",
  });
  return {
    store, getEnv, getOwner, findLiveAllocation, history, registry,
    ensureVerifiedOperatorIngress, publisher, exposed,
  };
}
describe("CJ7 bounded operator-owned Exposure publication", () => {
  it("persists PREPARING and verifies external receipt + exact live CP Lease before HEALTHY", async () => {
    const x = rig();
    try {
      x.ensureVerifiedOperatorIngress.mockImplementationOnce(async (route) => {
        expect(x.exposed()).toMatchObject({ state: "INSTALLING", revision: 2 });
        expect(route).toMatchObject({
          lease_id: "lease-one", epoch: 3, owner_id: "owner-one",
          private_target_ref: "cell-private:app-one",
          approved_cell_ingress_identity: "guard-one",
          route_target: "cell_ingress_guard",
        });
        return receipt(route);
      });
      expect(await x.publisher.publish()).toEqual({
        state: "HEALTHY", exposure_id: "exposure-one", route_generation: 1,
      });
      expect(x.exposed()).toMatchObject({
        revision: 3, state: "HEALTHY", payload: {
          route_target: "cell_ingress_guard", lease_id: "lease-one",
          receipt_nonce: "nonce-one",
        },
      });
      // No second external effect, even on exact idempotent replay.
      expect((await x.publisher.publish()).state).toBe("AMBIGUOUS");
      expect(x.ensureVerifiedOperatorIngress).toHaveBeenCalledOnce();
    } finally { x.store.close(); }
  });

  it("blocks missing/foreign/stale Service owner or an expired route before any external call", async () => {
    for (const invalid of ["owner", "lease", "allocation-owner", "tenant", "expiry"]) {
      const x = rig();
      try {
        if (invalid === "owner") x.getOwner.mockReturnValueOnce({
          ...owner, ended_at: now,
        } as never);
        if (invalid === "lease") x.findLiveAllocation.mockReturnValueOnce({
          ...allocation, lease_epoch: 4,
        } as never);
        if (invalid === "allocation-owner") x.findLiveAllocation.mockReturnValueOnce({
          ...allocation, owner_id: "owner-foreign",
        } as never);
        if (invalid === "tenant") x.getEnv.mockReturnValueOnce({
          ...env, tenant: "foreign",
        } as never);
        if (invalid === "expiry") {
          const expired = createV06OperatorExposurePublisher({
            store: x.store, registry: x.registry as never,
            approval: { ...approval, expires_at: "2026-10-14T12:00:00Z" },
            ensureVerifiedOperatorIngress: x.ensureVerifiedOperatorIngress,
            now: () => now,
          });
          expect((await expired.publish()).state).toBe("BLOCKED");
        } else {
          expect((await x.publisher.publish()).state).toBe("BLOCKED");
        }
        expect(x.ensureVerifiedOperatorIngress).not.toHaveBeenCalled();
        expect(x.exposed()).toBeUndefined();
      } finally { x.store.close(); }
    }
  });

  it("fails closed on post-install lease rollover without publishing HEALTHY or retrying installer", async () => {
    const x = rig();
    try {
      x.findLiveAllocation
        .mockReturnValueOnce(allocation as never)
        .mockReturnValueOnce({ ...allocation, lease_epoch: 4 } as never);
      expect((await x.publisher.publish()).state).toBe("AMBIGUOUS");
      expect(x.exposed()).toMatchObject({ state: "INSTALLING", revision: 2 });
      expect(x.ensureVerifiedOperatorIngress).toHaveBeenCalledOnce();
      expect((await x.publisher.publish()).state).toBe("AMBIGUOUS");
      expect(x.ensureVerifiedOperatorIngress).toHaveBeenCalledOnce();
    } finally { x.store.close(); }
  });

  it("rejects false operator receipt target/owner/expiry and never mints HEALTHY", async () => {
    for (const drift of [
      { verified_target_ref: "cell-private:unapproved" },
      { owner_id: "other-owner" },
      { observed_health: "unknown" as const },
      { active_until: "2026-10-15T12:05:00Z" },
    ]) {
      const x = rig();
      try {
        x.ensureVerifiedOperatorIngress.mockImplementationOnce(async (route) => ({
          ...receipt(route), ...drift,
        }));
        expect((await x.publisher.publish()).state).toBe("AMBIGUOUS");
        expect(x.exposed()?.state).toBe("INSTALLING");
      } finally { x.store.close(); }
    }
  });

  it("rotates A→B under the SAME Exposure identity and revokes the old route before provider install", async () => {
    const x = rig();
    try {
      expect((await x.publisher.publish()).state).toBe("HEALTHY");
      const oldRoute = x.exposed()!.payload as V06ExposureRoutePlan;
      const nextService = {
        ...service, execution_id: "execution-b", owner_id: "owner-b",
        generation: 3, admitted_owner_lease_id: "lease-b",
        admitted_owner_epoch: 4, agent_incarnation_id: "inc-b",
      };
      x.store.compareAndSwapV06ProductRecord({
        effective_tenant: "tenant-one", record_kind: "service",
        record_id: "service-one", expected_revision: 1,
        next_state: "READY", next_payload: nextService, updated_at: now,
      });
      x.getEnv.mockReturnValue({ ...env, current_owner_id: "owner-b", generation: 3 } as never);
      x.getOwner.mockReturnValue({
        ...owner, owner_id: "owner-b", generation: 3,
        agent_incarnation_id: "inc-b",
        allocation: { kind: "lease", lease_id: "lease-b", epoch: 4 },
      } as never);
      x.findLiveAllocation.mockReturnValue({
        ...allocation, owner_id: "owner-b", lease_id: "lease-b", lease_epoch: 4,
      } as never);
      x.history.mockReturnValue({
        executions: [{
          execution_id: "execution-b", status: "STARTED", owner_id: "owner-b",
          generation: 3, agent_incarnation_id: "inc-b",
        }], operations: [],
      } as never);
      x.registry.listLiveEnvironmentAgents.mockReturnValue([
        { agent_id: "agent-one", agent_incarnation_id: "inc-b" },
      ]);
      const nextPublisher = createV06OperatorExposurePublisher({
        store: x.store, registry: x.registry as never,
        approval: {
          ...approval, route_generation: 2, receipt_nonce: "nonce-b",
          private_target_ref: "cell-private:app-b",
          expires_at: "2026-10-18T12:00:00Z",
        },
        ensureVerifiedOperatorIngress: x.ensureVerifiedOperatorIngress,
        now: () => now,
      });
      x.ensureVerifiedOperatorIngress.mockImplementationOnce(async route => {
        // A is no longer HEALTHY while external installation for B occurs.
        expect(x.exposed()).toMatchObject({ revision: 5, state: "INSTALLING" });
        expect(route).toMatchObject({
          exposure_id: oldRoute.exposure_id, owner_id: "owner-b",
          lease_id: "lease-b", epoch: 4, route_generation: 2,
          private_target_ref: "cell-private:app-b",
        });
        return receipt(route);
      });
      expect(await nextPublisher.publish()).toEqual({
        state: "HEALTHY", exposure_id: "exposure-one", route_generation: 2,
      });
      expect(x.exposed()).toMatchObject({
        revision: 6, state: "HEALTHY", payload: {
          exposure_id: oldRoute.exposure_id, owner_id: "owner-b",
          route_generation: 2, receipt_nonce: "nonce-b",
        },
      });
      expect((await x.publisher.publish()).state).toBe("BLOCKED");
      expect(x.ensureVerifiedOperatorIngress).toHaveBeenCalledTimes(2);
    } finally { x.store.close(); }
  });

  it("rejects skipped generations and duplicated nonces without mutating a healthy route", async () => {
    const x = rig();
    try {
      expect((await x.publisher.publish()).state).toBe("HEALTHY");
      for (const change of [
        { route_generation: 3, receipt_nonce: "new-nonce" },
        { route_generation: 2, receipt_nonce: approval.receipt_nonce },
        { route_generation: 2, receipt_nonce: "new-nonce", service_id: "other-service" },
        { route_generation: 2, receipt_nonce: "new-nonce", approved_cell_ingress_identity: "other-guard" },
      ]) {
        const different = createV06OperatorExposurePublisher({
          store: x.store, registry: x.registry as never,
          approval: { ...approval, ...change },
          ensureVerifiedOperatorIngress: x.ensureVerifiedOperatorIngress,
          now: () => now,
        });
        expect((await different.publish()).state).toBe("BLOCKED");
        expect(x.exposed()).toMatchObject({ state: "HEALTHY", revision: 3 });
      }
      expect(x.ensureVerifiedOperatorIngress).toHaveBeenCalledOnce();
    } finally { x.store.close(); }
  });

  it("leaves ambiguous external replacement effects fenced, never retries them", async () => {
    const x = rig();
    try {
      expect((await x.publisher.publish()).state).toBe("HEALTHY");
      const second = createV06OperatorExposurePublisher({
        store: x.store, registry: x.registry as never,
        approval: {
          ...approval, route_generation: 2, receipt_nonce: "nonce-b",
          expires_at: "2026-10-18T12:00:00Z",
        },
        ensureVerifiedOperatorIngress: x.ensureVerifiedOperatorIngress,
        now: () => now,
      });
      x.ensureVerifiedOperatorIngress.mockImplementationOnce(async () => null);
      expect((await second.publish()).state).toBe("AMBIGUOUS");
      expect(x.exposed()).toMatchObject({ revision: 5, state: "INSTALLING" });
      expect((await second.publish()).state).toBe("AMBIGUOUS");
      const next = createV06OperatorExposurePublisher({
        store: x.store, registry: x.registry as never,
        approval: {
          ...approval, route_generation: 3, receipt_nonce: "nonce-c",
          expires_at: "2026-10-19T12:00:00Z",
        },
        ensureVerifiedOperatorIngress: x.ensureVerifiedOperatorIngress,
        now: () => now,
      });
      expect((await next.publish()).state).toBe("AMBIGUOUS");
      expect(x.ensureVerifiedOperatorIngress).toHaveBeenCalledTimes(2);
    } finally { x.store.close(); }
  });

  it("rejects unauthorized public visibility at composition, before Store or side effects", () => {
    const x = rig();
    try {
      expect(() => createV06OperatorExposurePublisher({
        store: x.store, registry: x.registry as never,
        approval: { ...approval, visibility: "public", public_visibility_approved: false },
        ensureVerifiedOperatorIngress: x.ensureVerifiedOperatorIngress, now: () => now,
      })).toThrow();
      expect(x.ensureVerifiedOperatorIngress).not.toHaveBeenCalled();
    } finally { x.store.close(); }
  });
});

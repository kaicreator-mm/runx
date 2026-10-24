import { describe, expect, it, vi } from "vitest";
import type { SqliteStore } from "../src/store/sqlite.ts";
import { makeHarness, TEST_DEPLOYMENT } from "./fakes.ts";

const VALID_SHAPE = {
  service_id: "svc-one", env_id: "env-one", execution_id: "execution-one",
  owner_id: "owner-one", generation: 2, lease_id: "lease-one", epoch: 3,
  agent_incarnation_id: "inc-one", workload_container_id: "container-one",
  enforcer_id: "nft-one", checked_at: "2026-09-20T00:00:00Z",
  live_container_and_gate_verified: true,
};
function harness(withV06: boolean) {
  return makeHarness({ effectiveTenant: withV06 ? "default" : null }, {
    ...(withV06 ? {
      v06DeploymentDomain: { tenant: "default", deployment_id: TEST_DEPLOYMENT },
    } : {}),
  });
}
const ENDPOINT = "/v1/agent/environment/service-running";
describe("CJ6 ENV003 authenticated RUNNING evidence ingress source composition", () => {
  it("does not expose the evidence route in unqualified legacy deployments", async () => {
    const h = harness(false);
    try {
      const token = h.gateway.issueToken("agent-one", "lease-one", 3);
      const result = await h.api.inject({
        method: "POST", url: ENDPOINT, headers: { authorization: "Bearer " + token },
        payload: VALID_SHAPE,
      });
      expect(result.statusCode).toBe(404);
    } finally { await h.cp.close(); }
  });
  it("requires a genuine ENV003 Agent token; signed but not polled agent cannot promote Service", async () => {
    const h = harness(true);
    try {
      const token = h.gateway.issueToken("agent-one", "lease-one", 3);
      const unsigned = await h.api.inject({
        method: "POST", url: ENDPOINT, payload: VALID_SHAPE,
      });
      expect(unsigned.statusCode).not.toBe(200);
      const signed = await h.api.inject({
        method: "POST", url: ENDPOINT,
        headers: { authorization: "Bearer " + token }, payload: VALID_SHAPE,
      });
      expect(signed.statusCode).toBe(200);
      expect(signed.json()).toEqual({ state: "DENIED" });
    } finally { await h.cp.close(); }
  });
  it("strictly rejects false/missing workload inspection, extra caller authority and malformed epoch", async () => {
    const h = harness(true);
    try {
      const token = h.gateway.issueToken("agent-one", "lease-one", 3);
      for (const proof of [
        { ...VALID_SHAPE, live_container_and_gate_verified: false },
        { ...VALID_SHAPE, provider_secret: "attacker" },
        { ...VALID_SHAPE, epoch: -3 },
      ]) {
        const r = await h.api.inject({
          method: "POST", url: ENDPOINT,
          headers: { authorization: "Bearer " + token }, payload: proof,
        });
        expect(r.statusCode).toBe(200);
        expect(r.json()).toEqual({ state: "DENIED" });
      }
    } finally { await h.cp.close(); }
  });
});

/**
 * Route-level positive + failing-allocation proof. The product K01 record and
 * CAS, CP/Fastify server, HMAC token verifier, ENV003 publisher and Zod wire
 * are REAL. The Environment/Lease read side is explicitly stubbed as a
 * fixed, approved current owner tuple; never classify this as physical E3.
 */
function admittedHarness() {
  const h = harness(true);
  const store = h.store as SqliteStore;
  const service = {
    service_id: "svc-one", desired_state: "RUNNING",
    environment_id: "env-one", oci_runtime_revision_ref: "revision-one",
    execution_id: null, owner_id: null, generation: null,
    admitted_owner_lease_id: null, admitted_owner_epoch: null,
    agent_incarnation_id: null, observed_health: "UNKNOWN",
  };
  store.createV06ProductRecord({
    effective_tenant: "default", record_kind: "service", record_id: "svc-one",
    state: "QUEUED", payload: service, create_request_key: "service-start-key",
    created_at: h.clock.now, updated_at: h.clock.now,
  });
  // Mirror the durable receipt actually persisted by Service START after
  // ENV003 queueExecute; op_id is the only valid bridge from the Agent's
  // execution_id to the Service intent (#536 binding).
  store.createV06ProductRecord({
    effective_tenant: "default", record_kind: "effect_receipt",
    record_id: "service-start:svc-one", state: "QUEUED",
    payload: {
      service_id: "svc-one", environment_id: "env-one", intent_id: "execute:op-one",
      owner_id: "owner-one", generation: 2, lease_id: "lease-one",
      epoch: 3, agent_incarnation_id: "inc-one",
      control_key: "service-start-key", oci_runtime_revision_ref: "revision-one",
    },
    create_request_key: "service-start-key", created_at: h.clock.now, updated_at: h.clock.now,
  });
  vi.spyOn(store, "getEnvironment").mockReturnValue({
    env_id: "env-one", tenant: "default", state: "READY",
    revision_id: "revision-one", current_owner_id: "owner-one", generation: 2,
  } as never);
  vi.spyOn(store, "getEnvironmentOwner").mockReturnValue({
    owner_id: "owner-one", env_id: "env-one", node_id: "agent-one",
    generation: 2, agent_incarnation_id: "inc-one",
    ended_at: null, enforcer_id: "nft-one",
    allocation: { kind: "lease", lease_id: "lease-one", epoch: 3 },
  } as never);
  vi.spyOn(store, "listEnvironmentHistory").mockReturnValue({
    operations: [],
    executions: [{
      execution_id: "execution-one", op_id: "op-one", status: "STARTED",
      owner_id: "owner-one", generation: 2, agent_incarnation_id: "inc-one",
    }],
  } as never);
  vi.spyOn(h.cp.environmentAgents!, "listLiveEnvironmentAgents").mockReturnValue([{
    agent_id: "agent-one", agent_incarnation_id: "inc-one",
    capability_id: "cap-approved", last_seen_at: h.clock.now,
  }]);
  const liveAllocation = {
    allocation_id: "allocation-one",
    consumer_kind: "environment", consumer_id: "env-one", generation: 2,
    state: "live", resource_kind: "lease",
    lease_id: "lease-one", lease_epoch: 3,
  };
  const readAllocation = vi.spyOn(store, "findLiveAllocation")
    .mockReturnValue(liveAllocation as never);
  const read = () => store.getV06ProductRecord({
    effective_tenant: "default", record_kind: "service", record_id: "svc-one",
  });
  const send = async (proof: Record<string, unknown> = VALID_SHAPE) => {
    const token = h.gateway.issueToken("agent-one", "lease-one", 3);
    const result = await h.api.inject({
      method: "POST", url: ENDPOINT, headers: { authorization: "Bearer " + token },
      payload: proof,
    });
    expect(result.statusCode).toBe(200);
    return result.json() as { state: string; revision?: number };
  };
  return { h, read, send, readAllocation, liveAllocation };
}

describe("CJ6 live durable AllocationRef end-to-end Agent route evidence", () => {
  it("publishes READY via authenticated Fastify route and current Store Lease, never on replay", async () => {
    const x = admittedHarness();
    try {
      expect(x.read()?.state).toBe("QUEUED");
      expect(await x.send()).toEqual({ state: "READY", revision: 2 });
      expect(x.read()).toMatchObject({
        state: "READY", revision: 2,
        payload: {
          execution_id: "execution-one", owner_id: "owner-one",
          admitted_owner_lease_id: "lease-one", admitted_owner_epoch: 3,
          observed_health: "READY",
        },
      });
      expect(x.readAllocation).toHaveBeenCalledWith("environment", "env-one", 2);
      expect(await x.send()).toEqual({ state: "DENIED" });
      expect(x.read()?.revision).toBe(2);
    } finally { await x.h.cp.close(); }
  });

  it("does not promote a Service using a real but unrelated ENV003 execution (#536)", async () => {
    const x = admittedHarness();
    try {
      vi.mocked(x.h.store.listEnvironmentHistory).mockReturnValue({
        operations: [],
        executions: [{
          execution_id: "execution-one", op_id: "op-foreign", status: "STARTED",
          owner_id: "owner-one", generation: 2, agent_incarnation_id: "inc-one",
        }],
      } as never);
      expect(await x.send()).toEqual({ state: "DENIED" });
      expect(x.read()).toMatchObject({ state: "QUEUED", revision: 1 });
    } finally { await x.h.cp.close(); }
  });

  it("denies missing, releasing, epoch-mismatched, foreign Lease and Store outage before any READY CAS", async () => {
    const variants: Array<{ name: string; allocation?: Record<string, unknown>; fail?: boolean }> = [
      { name: "missing" },
      { name: "releasing", allocation: { state: "releasing" } },
      { name: "old epoch", allocation: { lease_epoch: 2 } },
      { name: "foreign lease", allocation: { lease_id: "lease-foreign" } },
      { name: "Store outage", fail: true },
    ];
    for (const v of variants) {
      const x = admittedHarness();
      try {
        if (v.fail) x.readAllocation.mockImplementation(() => { throw new Error("store unavailable"); });
        else if (v.allocation == null) x.readAllocation.mockReturnValue(undefined);
        else x.readAllocation.mockReturnValue({ ...x.liveAllocation, ...v.allocation } as never);
        expect(await x.send()).toEqual({ state: "DENIED" });
        expect(x.read()).toMatchObject({ state: "QUEUED", revision: 1 });
      } finally { await x.h.cp.close(); }
    }
  });
});

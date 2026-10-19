import { describe, expect, it, vi } from "vitest";
import { createV06ServiceRunningPublisher } from "../src/v06-service-running-publisher.ts";

const service = {
  service_id: "svc-01", desired_state: "RUNNING",
  environment_id: "env-01", oci_runtime_revision_ref: "oci-revision-01",
  execution_id: null, owner_id: null, generation: null,
  admitted_owner_lease_id: null, admitted_owner_epoch: null,
  agent_incarnation_id: null, observed_health: "UNKNOWN",
};
const env = {
  env_id: "env-01", tenant: "tenant-one", state: "READY",
  revision_id: "oci-revision-01", current_owner_id: "owner-01", generation: 2,
};
const owner = {
  owner_id: "owner-01", env_id: "env-01", generation: 2,
  ended_at: null, node_id: "worker-one",
  agent_incarnation_id: "inc-one", actual_digest: "sha256:good",
  allocation: { kind: "lease", lease_id: "lease-one", epoch: 3 },
};
const execution = {
  execution_id: "exec-one", owner_id: "owner-01", generation: 2,
  agent_incarnation_id: "inc-one", status: "STARTED",
};
const proof = {
  service_id: "svc-01", env_id: "env-01", execution_id: "exec-one",
  owner_id: "owner-01", generation: 2, lease_id: "lease-one", epoch: 3,
  agent_incarnation_id: "inc-one", actual_manifest_digest: "sha256:good",
  workload_container_running: true as const, gate_enforcing: true as const,
  observed_at: "2026-10-15T12:00:00Z",
};
function rig() {
  const record = {
    state: "QUEUED", revision: 1, payload: service,
  };
  const store = {
    getV06ProductRecord: vi.fn(() => record),
    compareAndSwapV06ProductRecord: vi.fn(() => ({ ...record, state: "READY" })),
    getEnvironment: vi.fn(() => env),
    getEnvironmentOwner: vi.fn(() => owner),
    listEnvironmentHistory: vi.fn(() => ({ executions: [execution] })),
  };
  const registry = {
    listLiveEnvironmentAgents: vi.fn(() => [
      { agent_id: "worker-one", agent_incarnation_id: "inc-one" },
    ]),
  };
  const readVerifiedAgentRunning = vi.fn(async () => proof);
  const publish = createV06ServiceRunningPublisher({
    store: store as never, registry: registry as never,
    readVerifiedAgentRunning, now: () => "2026-10-15T12:00:01Z",
  });
  return { store, registry, readVerifiedAgentRunning, publish };
}

describe("CJ6 B1b verified Service RUNNING publisher", () => {
  it("CAS-publishes READY only with current ENV/owner/Lease and authenticated Agent running evidence", async () => {
    const x = rig();
    expect(await x.publish({ effective_tenant: "tenant-one", service_id: "svc-01" }))
      .toEqual({ state: "PUBLISHED", service_id: "svc-01", execution_id: "exec-one" });
    expect(x.readVerifiedAgentRunning).toHaveBeenCalledOnce();
    expect(x.store.compareAndSwapV06ProductRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        expected_revision: 1, record_kind: "service", record_id: "svc-01",
        effective_tenant: "tenant-one", next_state: "READY",
        next_payload: expect.objectContaining({
          observed_health: "READY", execution_id: "exec-one",
          admitted_owner_lease_id: "lease-one", admitted_owner_epoch: 3,
        }),
      }),
    );
  });
  it("never publishes without exact live owner, started execution and agent registry incarnation", async () => {
    const x = rig();
    x.registry.listLiveEnvironmentAgents.mockReturnValueOnce([] as never);
    expect((await x.publish({ effective_tenant: "tenant-one", service_id: "svc-01" })).state)
      .toBe("NOT_READY");
    expect(x.readVerifiedAgentRunning).not.toHaveBeenCalled();
    expect(x.store.compareAndSwapV06ProductRecord).not.toHaveBeenCalled();
  });
  it("refuses stale digest, stale timestamp and missing gated workload proof", async () => {
    for (const drift of [
      { actual_manifest_digest: "sha256:foreign" },
      { observed_at: "2026-10-15T11:59:00Z" },
      { workload_container_running: false },
      { gate_enforcing: false },
      { epoch: 4 },
    ]) {
      const x = rig();
      x.readVerifiedAgentRunning.mockResolvedValueOnce({ ...proof, ...drift } as never);
      expect((await x.publish({ effective_tenant: "tenant-one", service_id: "svc-01" })).state)
        .toBe("NOT_READY");
      expect(x.store.compareAndSwapV06ProductRecord).not.toHaveBeenCalled();
    }
  });
  it("rejects race if owner changes while awaiting Agent read, without publishing READY", async () => {
    const x = rig();
    x.store.getEnvironmentOwner
      .mockReturnValueOnce(owner)
      .mockReturnValueOnce({ ...owner, allocation: { kind: "lease", lease_id: "new-owner-lease", epoch: 4 } });
    const decision = await x.publish({ effective_tenant: "tenant-one", service_id: "svc-01" });
    expect(decision.state).toBe("NOT_READY");
    expect(x.store.compareAndSwapV06ProductRecord).not.toHaveBeenCalled();
  });
  it("fails safe on concurrent stop CAS and never promotes unchecked QUEUED", async () => {
    const x = rig();
    x.store.compareAndSwapV06ProductRecord.mockImplementationOnce(() => { throw new Error("concurrent stop"); });
    expect((await x.publish({ effective_tenant: "tenant-one", service_id: "svc-01" })).state)
      .toBe("AMBIGUOUS");
    expect(x.store.compareAndSwapV06ProductRecord).toHaveBeenCalledTimes(1);
  });
});

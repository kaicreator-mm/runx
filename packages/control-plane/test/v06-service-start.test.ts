import { describe, expect, it, vi } from "vitest";
import {
  startV06ExistingEnvironmentService, createV06StoreServiceStartPorts, admitV06ServiceSaveOrRelease,
  admitV06ServiceRunningEvidence, preflightV06ServiceReadmission, readmitV06ServiceOnReplacementOwner,
} from "../src/v06-service-start.ts";
import type { EnvironmentAgentRegistry, QueueExecuteInput } from "../src/environment-agent-registry.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { V06Service } from "../../contracts/src/v06-service.ts";
import type { ExecutionSpec } from "@ecf/contracts";

const service: V06Service = {
  service_id: "svc-01", desired_state: "RUNNING", environment_id: "env-01",
  oci_runtime_revision_ref: "runtime-oci-1",
  execution_id: null, owner_id: null, generation: null,
  admitted_owner_lease_id: null, admitted_owner_epoch: null,
  agent_incarnation_id: null, observed_health: "UNKNOWN",
};
const fence = {
  envId: "env-01", opId: "existing-env-execute-op-01",
  operationToken: "existing-env-op-token-01",
  generation: 2, ownerId: "owner-01", stateVersion: 4,
};
const owner = {
  ready: true, env_id: "env-01", owner_id: "owner-01",
  generation: 2, lease_id: "lease-01", epoch: 3,
  agent_incarnation_id: "agent-inc-01", existing_active_execution: false,
  stop_in_progress: false,
};
const expected = { service, tenant: "tenant-a",
  principal: { tenant: "tenant-a", isAdmin: false },
  fence, allocation: { kind: "lease" as const, lease_id: "lease-01", epoch: 3 },
  execution_spec: {} as ExecutionSpec,
  expected_lease_id: "lease-01", expected_epoch: 3,
  control_key: "ctl-start-01", now: () => "2026-10-12T08:00:00Z",
};
function rig() {
  const store = new SqliteStore(":memory:");
  const queueExecute = vi.fn((_input: QueueExecuteInput) => "execute:existing-env-execute-op-01");
  const observeReadyOwner = vi.fn(async () => owner);
  const deps = {
    registry: { queueExecute } as Pick<EnvironmentAgentRegistry, "queueExecute">,
    store, ports: { observeReadyOwner },
  };
  return { deps, store, queueExecute, observeReadyOwner };
}
describe("E01 READY Environment -> ENV003 queued Service EXECUTE", () => {
  it("queues the one exact ENV003 command; never invents STARTED from a CP ack", async () => {
    const x = rig();
    try {
      expect(await startV06ExistingEnvironmentService(expected, x.deps))
        .toEqual({ state: "QUEUED", intent_id: "execute:existing-env-execute-op-01" });
      expect(x.queueExecute).toHaveBeenCalledOnce();
      expect(x.queueExecute.mock.calls[0]?.[0]).toEqual({
        principal: expected.principal, fence,
        allocation: expected.allocation, spec: expected.execution_spec,
        v06ServiceId: "svc-01",
      });
      expect(x.store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt",
        record_id: "service-start:svc-01",
      })?.state).toBe("QUEUED");
    } finally { x.store.close(); }
  });
  it("never enqueues duplicate EXECUTE on a retry after durable claim", async () => {
    const x = rig();
    try {
      await startV06ExistingEnvironmentService(expected, x.deps);
      expect((await startV06ExistingEnvironmentService(expected, x.deps)).state).toBe("AMBIGUOUS");
      expect(x.queueExecute).toHaveBeenCalledTimes(1);
    } finally { x.store.close(); }
  });
  it("rejects owner, Lease, state or concurrent STOP before any queue effect", async () => {
    for (const drift of [
      { ready: false }, { existing_active_execution: true }, { stop_in_progress: true },
      { owner_id: "foreign-owner" }, { generation: 5 },
      { lease_id: "stale-lease" }, { epoch: 4 }, { agent_incarnation_id: "" },
    ]) {
      const x = rig();
      try {
        x.observeReadyOwner.mockResolvedValue({ ...owner, ...drift });
        expect((await startV06ExistingEnvironmentService(expected, x.deps)).state).toBe("BLOCKED");
        expect(x.queueExecute).not.toHaveBeenCalled();
      } finally { x.store.close(); }
    }
    const x = rig();
    try {
      expect((await startV06ExistingEnvironmentService({
        ...expected, allocation: { kind: "lease", lease_id: "foreign", epoch: 3 },
      }, x.deps)).state).toBe("BLOCKED");
      expect(x.queueExecute).not.toHaveBeenCalled();
    } finally { x.store.close(); }
  });
  it("store-backed READY observer treats unresolved AMBIGUOUS and non-EXECUTE ops as busy", async () => {
    const store = {
      getEnvironment: () => ({
        env_id: "env-01", tenant: "tenant-a", state: "READY",
        current_owner_id: "owner-01", generation: 2, active_operation_id: "stop-op",
      }),
      getEnvironmentOwner: () => ({
        owner_id: "owner-01", env_id: "env-01", generation: 2,
        ended_at: null, agent_incarnation_id: "agent-inc-01",
        allocation: { kind: "lease", lease_id: "lease-01", epoch: 3 },
      }),
      listEnvironmentHistory: () => ({
        executions: [{ status: "AMBIGUOUS" }],
        operations: [{ op_id: "stop-op", kind: "RELEASE" }],
      }),
    };
    const observed = await createV06StoreServiceStartPorts(store as never, expected.principal)
      .observeReadyOwner("env-01");
    expect(observed).toMatchObject({
      existing_active_execution: true, stop_in_progress: true,
      lease_id: "lease-01", epoch: 3,
    });
  });
  it("rejects conflicting idempotency control key with a typed BLOCKED result", async () => {
    const x = rig();
    try {
      await startV06ExistingEnvironmentService(expected, x.deps);
      const conflict = await startV06ExistingEnvironmentService({
        ...expected, control_key: "control-key-different",
      }, x.deps);
      expect(conflict.state).toBe("BLOCKED");
      expect(x.queueExecute).toHaveBeenCalledTimes(1);
    } finally { x.store.close(); }
  });
  it("never upgrades QUEUED to healthy without exact current Agent container/gate proof", () => {
    const active: V06Service = {
      ...service, execution_id: "exec-real-01", owner_id: "owner-01",
      generation: 2, admitted_owner_lease_id: "lease-01",
      admitted_owner_epoch: 3, agent_incarnation_id: "agent-inc-01",
      observed_health: "READY",
    };
    const probe = {
      service: active, observed_execution_id: "exec-real-01",
      observed_owner_id: "owner-01", observed_generation: 2,
      observed_lease_id: "lease-01", observed_epoch: 3,
      observed_agent_incarnation_id: "agent-inc-01",
      live_container_and_gate_verified: true, agent_evidence_current: true,
    };
    expect(admitV06ServiceRunningEvidence(probe)).toBe(true);
    expect(admitV06ServiceRunningEvidence({ ...probe, live_container_and_gate_verified: false })).toBe(false);
    expect(admitV06ServiceRunningEvidence({ ...probe, observed_epoch: 4 })).toBe(false);
    expect(admitV06ServiceRunningEvidence({ ...probe, agent_evidence_current: false })).toBe(false);
    expect(admitV06ServiceRunningEvidence({ ...probe, service })).toBe(false);
  });
  it("does not allow Save/Release before exact STOP and true idle", () => {
    const stopped: V06Service = { ...service, desired_state: "STOPPED", observed_health: "STOPPED" };
    const proof = { service: stopped, execution_status: "TERMINAL" as const,
      owned_descendants_reaped: true, owned_container_reaped: true,
      gate_torn_down: true, exact_current_owner: true,
    };
    expect(admitV06ServiceSaveOrRelease(proof)).toBe(true);
    expect(admitV06ServiceSaveOrRelease({ ...proof, execution_status: "STARTED" })).toBe(false);
    expect(admitV06ServiceSaveOrRelease({ ...proof, execution_status: "AMBIGUOUS" })).toBe(false);
    expect(admitV06ServiceSaveOrRelease({ ...proof, gate_torn_down: false })).toBe(false);
    expect(admitV06ServiceSaveOrRelease({ ...proof, exact_current_owner: false })).toBe(false);
    expect(admitV06ServiceSaveOrRelease({ ...proof, service })).toBe(false);
  });
  it("uncertain queue result cannot be retried automatically or report STARTED", async () => {
    const x = rig();
    try {
      x.queueExecute.mockImplementation(() => { throw new Error("lost queue ACK"); });
      expect((await startV06ExistingEnvironmentService(expected, x.deps)).state).toBe("AMBIGUOUS");
      expect((await startV06ExistingEnvironmentService(expected, x.deps)).state).toBe("AMBIGUOUS");
      expect(x.queueExecute).toHaveBeenCalledTimes(1);
    } finally { x.store.close(); }
  });
});

describe("CJ6 restart recovery: bounded Service re-admission on a replacement owner", () => {
  const admittedReady: V06Service = {
    service_id: "svc-01", desired_state: "RUNNING", environment_id: "env-old",
    oci_runtime_revision_ref: "runtime-oci-0",
    execution_id: "exec-old-01", owner_id: "owner-old", generation: 7,
    admitted_owner_lease_id: "lease-old", admitted_owner_epoch: 1,
    agent_incarnation_id: "agent-inc-old", observed_health: "READY",
  };
  const rebindInput = {
    ...expected, control_key: "ctl-rebind-01",
  };
  function rebindRig(priorState: string, priorPayload: unknown = admittedReady) {
    const x = rig();
    if (priorPayload != null) {
      x.store.createV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-01",
        state: priorState, payload: priorPayload, create_request_key: "ctl-start-original",
        created_at: "2026-10-12T07:00:00Z", updated_at: "2026-10-12T07:00:00Z",
      });
    }
    return x;
  }
  it("re-queues the pinned Service on the replacement owner exactly once after the admitted Lease ended", async () => {
    const x = rebindRig("READY");
    vi.spyOn(x.store, "findLiveAllocation").mockImplementation((() => undefined) as never);
    try {
      expect(await readmitV06ServiceOnReplacementOwner(rebindInput, x.deps))
        .toEqual({ state: "QUEUED", intent_id: "execute:existing-env-execute-op-01" });
      expect(x.queueExecute).toHaveBeenCalledOnce();
      const record = x.store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-01",
      });
      expect(record?.state).toBe("QUEUED");
      expect(record?.payload).toMatchObject({
        environment_id: "env-01", execution_id: null, observed_health: "UNKNOWN",
      });
      const receipt = x.store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt",
        record_id: "service-start:svc-01:lease-01",
      });
      expect(receipt?.state).toBe("QUEUED");
      expect(receipt?.payload).toMatchObject({
        owner_id: "owner-01", lease_id: "lease-01",
        replaces: { owner_id: "owner-old", lease_id: "lease-old", execution_id: "exec-old-01" },
      });
      // a retry of the same round reconciles as AMBIGUOUS, never a second intent
      expect((await readmitV06ServiceOnReplacementOwner(rebindInput, x.deps)).state).not.toBe("QUEUED");
      expect(x.queueExecute).toHaveBeenCalledTimes(1);
    } finally { x.store.close(); }
  });
  it("refuses to rebind while the admitted owner Lease is still live (no hijack)", async () => {
    const x = rebindRig("READY");
    vi.spyOn(x.store, "findLiveAllocation").mockImplementation((() => ({
      owner_id: "owner-old", state: "live", resource_kind: "lease",
      lease_id: "lease-old", lease_epoch: 1,
    })) as never);
    try {
      const outcome = await readmitV06ServiceOnReplacementOwner(rebindInput, x.deps);
      expect(outcome).toEqual({ state: "BLOCKED", reason: "admitted owner Lease still live; replacement refused" });
      expect(x.queueExecute).not.toHaveBeenCalled();
      expect(x.store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-01",
      })?.state).toBe("READY");
    } finally { x.store.close(); }
  });
  it("refuses when the replacement tuple is the admitted owner itself", async () => {
    const x = rebindRig("READY", {
      ...admittedReady, environment_id: "env-01", owner_id: "owner-01",
      admitted_owner_lease_id: "lease-01", admitted_owner_epoch: 3,
    });
    vi.spyOn(x.store, "findLiveAllocation").mockImplementation((() => undefined) as never);
    try {
      const outcome = await readmitV06ServiceOnReplacementOwner(rebindInput, x.deps);
      expect(outcome).toEqual({ state: "BLOCKED", reason: "replacement owner is the admitted owner" });
      expect(x.queueExecute).not.toHaveBeenCalled();
    } finally { x.store.close(); }
  });
  it("refuses when there is no replaceable READY admission (missing, in-flight, stopped, or foreign)", async () => {
    for (const prior of [
      null,
      { state: "QUEUED", payload: { ...service } },
      { state: "STOPPED", payload: { ...admittedReady, desired_state: "STOPPED", observed_health: "STOPPED" } },
      { state: "READY", payload: { ...admittedReady, service_id: "svc-other" } },
      { state: "READY", payload: { ...admittedReady, execution_id: null } },
    ]) {
      const x = rebindRig(prior?.state ?? "READY", prior == null ? null : prior.payload);
      vi.spyOn(x.store, "findLiveAllocation").mockImplementation((() => undefined) as never);
      try {
        expect((await readmitV06ServiceOnReplacementOwner(rebindInput, x.deps)).state).toBe("BLOCKED");
        expect(x.queueExecute).not.toHaveBeenCalled();
      } finally { x.store.close(); }
    }
  });
  it("re-checks replacement owner currentness before any queue effect", async () => {
    const x = rebindRig("READY");
    vi.spyOn(x.store, "findLiveAllocation").mockImplementation((() => undefined) as never);
    x.observeReadyOwner.mockResolvedValue({ ...owner, lease_id: "stale-lease" });
    try {
      expect((await readmitV06ServiceOnReplacementOwner(rebindInput, x.deps)).state).toBe("BLOCKED");
      expect(x.queueExecute).not.toHaveBeenCalled();
    } finally { x.store.close(); }
  });
  it("preflight shares the exact gate so callers can refuse before any Environment claim", () => {
    const x = rebindRig("READY");
    const live = vi.spyOn(x.store, "findLiveAllocation");
    try {
      const call = () => preflightV06ServiceReadmission({
        service_id: "svc-01", tenant: "tenant-a",
        replacement_owner_id: "owner-01", replacement_lease_id: "lease-01", replacement_epoch: 3,
      }, { store: x.store });
      live.mockImplementation((() => undefined) as never);
      expect(call().state).toBe("ELIGIBLE");
      live.mockImplementation((() => ({
        owner_id: "owner-old", state: "live", resource_kind: "lease",
        lease_id: "lease-old", lease_epoch: 1,
      })) as never);
      expect(call()).toEqual({ state: "BLOCKED", reason: "admitted owner Lease still live; replacement refused" });
      // an allocation reallocated to a DIFFERENT owner also proves the admitted owner ended
      live.mockImplementation((() => ({
        owner_id: "owner-someone-else", state: "live", resource_kind: "lease",
        lease_id: "lease-new", lease_epoch: 9,
      })) as never);
      expect(call().state).toBe("ELIGIBLE");
    } finally { x.store.close(); }
  });
});

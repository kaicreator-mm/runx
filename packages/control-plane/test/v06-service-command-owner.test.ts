import { describe, expect, it, vi } from "vitest";
import { SqliteStore } from "../src/store/sqlite.ts";
import { createV06ServiceStartCommand } from "../src/v06-service-command-owner.ts";
import type { V06EffectiveContext } from "../../contracts/src/v06-command.ts";

const ctx: V06EffectiveContext = {
  principal_id: "principal-one", role: "operator", deployment_id: "dep-one",
  effective_tenant: "tenant-a", tenant_source: "deployment",
  request_id: "request-one", idempotency_key: "control-key-one",
};
const env = {
  env_id: "env-one", tenant: "tenant-a", state: "READY",
  revision_id: "oci-revision-one", state_version: 4, generation: 2,
  current_owner_id: "owner-one", active_operation_id: "execute-op",
};
const owner = {
  owner_id: "owner-one", env_id: "env-one", generation: 2, ended_at: null,
  agent_incarnation_id: "agent-inc-one",
  allocation: { kind: "lease", lease_id: "lease-one", epoch: 3 },
};
const allocation = {
  owner_id: "owner-one", state: "live", resource_kind: "lease",
  lease_id: "lease-one", lease_epoch: 3,
};
const command = { command: ["sleep", "10"], timeout_seconds: 100,
  side_effects: "none" as const, env: {} };
const input = { service_id: "svc-one", environment_id: "env-one",
  revision_id: "oci-revision-one", profile_ref: "approved-service-command" };
function rig() {
  const store = new SqliteStore(":memory:");
  vi.spyOn(store, "getEnvironment").mockImplementation(() => env as never);
  vi.spyOn(store, "getEnvironmentOwner").mockImplementation(() => owner as never);
  vi.spyOn(store, "findLiveAllocation").mockImplementation(() => allocation as never);
  vi.spyOn(store, "listEnvironmentHistory").mockImplementation(() => ({
    executions: [], operations: [{ op_id: "execute-op", kind: "EXECUTE" }],
  }) as never);
  const get = vi.fn((_principal, _id: string) => env as never);
  const claimOperation = vi.fn(() => ({
    kind: "created" as const, operation: { op_id: "execute-op" },
    operationToken: "trusted-opaque-token",
    environment: { ...env, state_version: 5 },
  }) as never);
  const completeOperation = vi.fn(() => ({ op_id: "execute-op", phase: "FAILED" }) as never);
  const queueExecute = vi.fn(() => "execute-intent-one");
  const approvedProfile = vi.fn(async () => command);
  const handler = createV06ServiceStartCommand({
    store,
    environments: { get, claimOperation, completeOperation } as never,
    registry: { queueExecute } as never,
    approvedProfile, now: () => "2026-10-15T00:00:00Z",
  });
  const call = (overrides: Record<string, unknown> = {}) => handler({
    input, expected_revision: "4", context: ctx, input_fingerprint: "verified-fingerprint",
    ...overrides,
  } as never);
  return { store, get, claimOperation, completeOperation, queueExecute, approvedProfile, call };
}

describe("CJ6 B1a Service start command uses existing ENV002/ENV003 owner", () => {
  it("claims existing EXECUTE exactly once, returns ADMITTED (not READY) and queues only approved profile", async () => {
    const x = rig();
    try {
      expect(await x.call()).toMatchObject({
        phase: "ADMITTED", resource_ref: "svc-one",
        operation_id: "execute-op",
      });
      expect(x.approvedProfile).toHaveBeenCalledWith("approved-service-command", "oci-revision-one");
      expect(x.claimOperation).toHaveBeenCalledWith(
        { tenant: "tenant-a", isAdmin: false }, "env-one", "EXECUTE",
        "control-key-one", "verified-fingerprint", 4,
      );
      expect(x.queueExecute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        principal: { tenant: "tenant-a", isAdmin: false },
        fence: expect.objectContaining({ opId: "execute-op", operationToken: "trusted-opaque-token" }),
        allocation: { kind: "lease", lease_id: "lease-one", epoch: 3 },
        spec: command,
      }));
      expect(x.store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "service",
        record_id: "svc-one",
      })?.state).toBe("QUEUED");
      const replay = await x.call();
      expect(replay.phase).not.toBe("ADMITTED");
      expect(x.claimOperation).toHaveBeenCalledTimes(1);
      expect(x.queueExecute).toHaveBeenCalledTimes(1);
    } finally { x.store.close(); }
  });
  it("rejects caller supplied execution spec or owner before any effect", async () => {
    const x = rig();
    try {
      await expect(x.call({ input: { ...input, command: ["curl", "http://unsafe"] } }))
        .rejects.toThrow();
      await expect(x.call({ input: { ...input, lease_id: "foreign" } }))
        .rejects.toThrow();
      expect(x.claimOperation).not.toHaveBeenCalled();
      expect(x.queueExecute).not.toHaveBeenCalled();
    } finally { x.store.close(); }
  });
  it("rejects stale or missing expected state version, different tenant, or wrong revision", async () => {
    const x = rig();
    try {
      for (const patch of [
        { expected_revision: undefined },
        { expected_revision: "5" },
        { context: { ...ctx, effective_tenant: "foreign" } },
        { input: { ...input, revision_id: "wrong" } },
      ]) {
        const outcome = await x.call(patch);
        expect(outcome.phase).toBe("FAILED");
      }
      expect(x.claimOperation).not.toHaveBeenCalled();
      expect(x.queueExecute).not.toHaveBeenCalled();
    } finally { x.store.close(); }
  });
  it("never issues effects if approved profile is missing or owner lease differs", async () => {
    const x = rig();
    try {
      x.approvedProfile.mockResolvedValueOnce(null as never);
      expect((await x.call()).phase).toBe("FAILED");
      const a = vi.mocked(x.store.findLiveAllocation);
      a.mockReturnValueOnce({ ...allocation, lease_epoch: 99 } as never);
      expect((await x.call()).phase).toBe("FAILED");
      expect(x.claimOperation).not.toHaveBeenCalled();
      expect(x.queueExecute).not.toHaveBeenCalled();
    } finally { x.store.close(); }
  });
});

describe("Service start BLOCKED after claim releases the claimed EXECUTE operation", () => {
  it("fails the claimed op (no queue effect) and reports FAILED, not AMBIGUOUS", async () => {
    const x = rig();
    // A still non-TERMINAL execution makes the post-claim owner gate BLOCK.
    vi.mocked(x.store.listEnvironmentHistory).mockImplementation(() => ({
      executions: [{ execution_id: "exec-prior", status: "STARTED" }],
      operations: [{ op_id: "execute-op", kind: "EXECUTE" }],
    }) as never);
    try {
      const outcome = await x.call();
      expect(outcome).toMatchObject({ phase: "FAILED", operation_id: "execute-op" });
      expect(x.claimOperation).toHaveBeenCalledTimes(1);
      expect(x.queueExecute).not.toHaveBeenCalled();
      expect(x.completeOperation).toHaveBeenCalledExactlyOnceWith(
        { tenant: "tenant-a", isAdmin: false },
        expect.objectContaining({
          envId: "env-one", opId: "execute-op",
          operationToken: "trusted-opaque-token", stateVersion: 5,
        }),
        "FAILED", undefined, expect.any(String),
      );
    } finally { x.store.close(); }
  });
  it("reports AMBIGUOUS when the claimed op cannot be released", async () => {
    const x = rig();
    vi.mocked(x.store.listEnvironmentHistory).mockImplementation(() => ({
      executions: [{ execution_id: "exec-prior", status: "STARTED" }],
      operations: [{ op_id: "execute-op", kind: "EXECUTE" }],
    }) as never);
    x.completeOperation.mockImplementationOnce(() => { throw new Error("fence CAS lost"); });
    try {
      expect((await x.call()).phase).toBe("AMBIGUOUS");
      expect(x.queueExecute).not.toHaveBeenCalled();
    } finally { x.store.close(); }
  });
  it("releases the claimed EXECUTE if the pre-queue Store read throws", async () => {
    const x = rig();
    vi.mocked(x.store.listEnvironmentHistory).mockImplementation(() => {
      throw new Error("sqlite read unavailable");
    });
    try {
      expect(await x.call()).toMatchObject({ phase: "FAILED", operation_id: "execute-op" });
      expect(x.completeOperation).toHaveBeenCalledOnce();
      expect(x.queueExecute).not.toHaveBeenCalled();
    } finally { x.store.close(); }
  });

  it("releases this claim but preserves AMBIGUOUS for a preexisting effect receipt", async () => {
    const x = rig();
    try {
      x.store.createV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt",
        record_id: "service-start:svc-one", state: "CLAIMED",
        payload: { service_id: "svc-one", historical_queue_outcome: "unknown" },
        create_request_key: "previous-control-key",
        created_at: "2026-10-14T00:00:00Z", updated_at: "2026-10-14T00:00:00Z",
      });
      expect(await x.call()).toMatchObject({ phase: "AMBIGUOUS", operation_id: "execute-op" });
      expect(x.completeOperation).toHaveBeenCalledExactlyOnceWith(
        { tenant: "tenant-a", isAdmin: false },
        expect.objectContaining({ opId: "execute-op", stateVersion: 5 }),
        "FAILED", undefined, expect.any(String),
      );
      expect(x.queueExecute).not.toHaveBeenCalled();
      expect(x.store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt", record_id: "service-start:svc-one",
      })?.state).toBe("CLAIMED");
    } finally { x.store.close(); }
  });

  it("does not release the op once the ENV003 intent was queued", async () => {
    const x = rig();
    try {
      expect((await x.call()).phase).toBe("ADMITTED");
      expect(x.completeOperation).not.toHaveBeenCalled();
    } finally { x.store.close(); }
  });
});

describe("CJ6 restart recovery: service.setDesired on an existing Service record", () => {
  const admittedReady = {
    service_id: "svc-one", desired_state: "RUNNING", environment_id: "env-old",
    oci_runtime_revision_ref: "oci-revision-zero",
    execution_id: "exec-old", owner_id: "owner-old", generation: 9,
    admitted_owner_lease_id: "lease-old", admitted_owner_epoch: 1,
    agent_incarnation_id: "agent-inc-old", observed_health: "READY",
  };
  function seedAdmitted(store: InstanceType<typeof SqliteStore>) {
    store.createV06ProductRecord({
      effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-one",
      state: "READY", payload: admittedReady, create_request_key: "control-key-original",
      created_at: "2026-10-14T00:00:00Z", updated_at: "2026-10-14T00:00:00Z",
    });
  }
  it("re-admits onto the replacement owner when the admitted Lease is verifiably ended", async () => {
    const x = rig();
    seedAdmitted(x.store);
    vi.mocked(x.store.findLiveAllocation).mockImplementation(((_kind: string, consumerId: string) =>
      consumerId === "env-old" ? undefined : allocation) as never);
    try {
      expect(await x.call()).toMatchObject({ phase: "ADMITTED", resource_ref: "svc-one" });
      expect(x.queueExecute).toHaveBeenCalledTimes(1);
      const record = x.store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-one",
      });
      expect(record?.state).toBe("QUEUED");
      expect(record?.payload).toMatchObject({ environment_id: "env-one", execution_id: null });
    } finally { x.store.close(); }
  });
  it("refuses a hijack while the admitted Lease is live, before any claim or queue effect", async () => {
    const x = rig();
    seedAdmitted(x.store);
    vi.mocked(x.store.findLiveAllocation).mockImplementation(((_kind: string, consumerId: string) =>
      consumerId === "env-old"
        ? { owner_id: "owner-old", state: "live", resource_kind: "lease",
            lease_id: "lease-old", lease_epoch: 1 }
        : allocation) as never);
    try {
      expect((await x.call()).phase).toBe("FAILED");
      expect(x.claimOperation).not.toHaveBeenCalled();
      expect(x.queueExecute).not.toHaveBeenCalled();
      expect(x.store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-one",
      })?.state).toBe("READY");
    } finally { x.store.close(); }
  });
});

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
  const queueExecute = vi.fn(() => "execute-intent-one");
  const approvedProfile = vi.fn(async () => command);
  const handler = createV06ServiceStartCommand({
    store,
    environments: { get, claimOperation } as never,
    registry: { queueExecute } as never,
    approvedProfile, now: () => "2026-10-15T00:00:00Z",
  });
  const call = (overrides: Record<string, unknown> = {}) => handler({
    input, expected_revision: "4", context: ctx, input_fingerprint: "verified-fingerprint",
    ...overrides,
  } as never);
  return { store, get, claimOperation, queueExecute, approvedProfile, call };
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

import { describe, expect, it, vi } from "vitest";
import { startV06ExistingEnvironmentService, admitV06ServiceSaveOrRelease } from "../src/v06-service-start.ts";
import type { EnvironmentService, EnvironmentExecutionAdmissionInput } from "../src/environments.ts";
import type { EnvironmentFence } from "../src/store/sqlite.ts";
import type { TrustedRuntimePrincipal } from "../src/runtime-revisions.ts";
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
  fence, execution_spec: {} as ExecutionSpec,
  expected_lease_id: "lease-01", expected_epoch: 3,
  control_key: "ctl-start-01", now: () => "2026-10-12T08:00:00Z",
};
function rig() {
  const store = new SqliteStore(":memory:");
  const admitExecution = vi.fn((_principal: TrustedRuntimePrincipal, _fence: EnvironmentFence, _input: EnvironmentExecutionAdmissionInput) => ({ execution_id: "exec-long-01", status: "STARTED" }));
  const observeReadyOwner = vi.fn(async () => owner);
  const dispatchExistingExecute = vi.fn(async (): Promise<"STARTED" | "AMBIGUOUS" | "UNAVAILABLE"> => "STARTED");
  const deps = {
    environments: { admitExecution } as unknown as Pick<EnvironmentService, "admitExecution">,
    store, ports: { observeReadyOwner, dispatchExistingExecute },
  };
  return { deps, store, admitExecution, observeReadyOwner, dispatchExistingExecute };
}
describe("E01 READY Environment -> one STARTED Service EXECUTE", () => {
  it("uses ENV002 single execution identity and records STARTED, never terminal", async () => {
    const x = rig();
    try {
      expect(await startV06ExistingEnvironmentService(expected, x.deps))
        .toEqual({ state: "STARTED", execution_id: "exec-long-01" });
      expect(x.admitExecution).toHaveBeenCalledOnce();
      expect(x.admitExecution.mock.calls[0]?.[0]).toEqual(expected.principal);
      expect(x.admitExecution.mock.calls[0]?.[1]).toEqual(fence);
      expect(x.dispatchExistingExecute).toHaveBeenCalledOnce();
      expect(x.store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt",
        record_id: "service-start:svc-01",
      })?.state).toBe("STARTED");
    } finally { x.store.close(); }
  });
  it("never issues duplicate EXECUTE on a retry after a durable effect claim", async () => {
    const x = rig();
    try {
      await startV06ExistingEnvironmentService(expected, x.deps);
      expect((await startV06ExistingEnvironmentService(expected, x.deps)).state).toBe("AMBIGUOUS");
      expect(x.admitExecution).toHaveBeenCalledTimes(1);
      expect(x.dispatchExistingExecute).toHaveBeenCalledTimes(1);
    } finally { x.store.close(); }
  });
  it("rejects READY/owner/Lease/incarnation drift before any write or Agent effect", async () => {
    for (const drift of [
      { ready: false }, { existing_active_execution: true },
      { stop_in_progress: true },
      { owner_id: "foreign-owner" }, { generation: 5 },
      { lease_id: "stale-lease" }, { epoch: 4 }, { agent_incarnation_id: "" },
    ]) {
      const x = rig();
      try {
        x.observeReadyOwner.mockResolvedValue({ ...owner, ...drift });
        expect((await startV06ExistingEnvironmentService(expected, x.deps)).state).toBe("BLOCKED");
        expect(x.admitExecution).not.toHaveBeenCalled();
        expect(x.dispatchExistingExecute).not.toHaveBeenCalled();
      } finally { x.store.close(); }
    }
  });
  it("returns typed BLOCKED for a new control key attempting the same Service owner", async () => {
    const x = rig();
    try {
      expect((await startV06ExistingEnvironmentService(expected, x.deps)).state).toBe("STARTED");
      const conflict = await startV06ExistingEnvironmentService({
        ...expected, control_key: "control-key-different",
      }, x.deps);
      expect(conflict.state).toBe("BLOCKED");
      expect(x.dispatchExistingExecute).toHaveBeenCalledTimes(1);
    } finally { x.store.close(); }
  });
  it("does not treat STARTED, AMBIGUOUS, or not-verified-idle as Save/Release eligibility", () => {
    const stopped: V06Service = {
      ...service, desired_state: "STOPPED", observed_health: "STOPPED",
    };
    const proof = {
      service: stopped, execution_status: "TERMINAL" as const,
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
  it("uncertain Agent dispatch cannot become healthy or be automatically retried", async () => {
    const x = rig();
    try {
      x.dispatchExistingExecute.mockResolvedValue("UNAVAILABLE");
      expect((await startV06ExistingEnvironmentService(expected, x.deps)).state).toBe("AMBIGUOUS");
      expect((await startV06ExistingEnvironmentService(expected, x.deps)).state).toBe("AMBIGUOUS");
      expect(x.dispatchExistingExecute).toHaveBeenCalledTimes(1);
    } finally { x.store.close(); }
  });
});

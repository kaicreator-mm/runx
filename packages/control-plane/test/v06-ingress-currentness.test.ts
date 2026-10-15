import { describe, expect, it, vi } from "vitest";
import type {
  Environment,
  RuntimeOwner,
  EnvironmentExecution,
} from "../../contracts/src/environment.ts";
import type { V06ExposureRoutePlan, V06Service } from "../../contracts/src/v06-service.ts";
import type { V06ProductRecord, AllocationRecord } from "../src/store/sqlite.ts";
import {
  createV06IngressCurrentnessReader,
  type V06IngressCurrentnessStore,
} from "../src/v06-ingress-currentness.ts";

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
const service: V06Service = {
  service_id: "svc-01", desired_state: "RUNNING",
  environment_id: "env-01", oci_runtime_revision_ref: "oci-01",
  execution_id: "exec-01", owner_id: "owner-01", generation: 2,
  admitted_owner_lease_id: "lease-01", admitted_owner_epoch: 3,
  agent_incarnation_id: "inc-01", observed_health: "READY",
};
const env: Environment = {
  env_id: "env-01", tenant: "tenant-a", revision_id: "revision-01",
  workspace_contract: { root: "/workspace", contract_version: "1" },
  compute: {
    cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, gpu: 0,
    arch: "x86_64", interruptible: true, max_seconds: 3600,
    isolation: "vm_or_trusted_pool", regions: [], provider: "",
    capabilities: [], billing: ["spot", "on_demand"],
  },
  network: {
    egress_class: "registries", max_mbps: null,
    max_external_bytes: null, max_external_cost: null,
    allowlist: [], budget_action: "deny",
  },
  state: "READY", generation: 2, state_version: 4,
  current_owner_id: "owner-01", current_checkpoint_id: null,
  next_checkpoint_revision: 1, active_operation_id: "op-execute-01",
  deleted_at: null,
};
const owner: RuntimeOwner = {
  owner_id: "owner-01", env_id: "env-01", generation: 2,
  allocation: { kind: "lease", lease_id: "lease-01", epoch: 3 },
  node_id: "agent-01", agent_incarnation_id: "inc-01",
  materialization_id: "mat-01", actual_digest: "sha256:abc",
  workspace_instance: "workspace-01", capability_id: "cap-01",
  enforcer_id: "nft-01", ended_at: null,
};
const execution: EnvironmentExecution = {
  execution_id: "exec-01", env_id: "env-01", owner_id: "owner-01",
  generation: 2, agent_incarnation_id: "inc-01", op_id: "op-execute-01",
  spec: {
    command: ["service"], timeout_seconds: 3600,
    side_effects: "none", env: {}, workdir: null,
  },
  status: "STARTED", gate_id: "gate-01",
  stdout_ref: null, stderr_ref: null, result: null,
};

function rec(
  kind: V06ProductRecord["record_kind"],
  id: string,
  state: string,
  payload: unknown,
): V06ProductRecord {
  return {
    effective_tenant: "tenant-a", record_kind: kind, record_id: id,
    revision: 1, state, payload,
    create_request_key: `${kind}:${id}`, create_input_hash: "hash",
    created_at: "2026-10-12T10:00:00Z", updated_at: "2026-10-12T10:00:00Z",
  };
}

function rig() {
  let currentRoute = route;
  let currentService = service;
  let currentEnv = env;
  let currentOwner = owner;
  let currentExecution = execution;
  let currentAllocation: AllocationRecord | undefined = {
    allocation_id: "alloc-01", state: "live",
    resource_kind: "lease", lease_id: "lease-01",
    lease_epoch: 3, owner_id: "owner-01",
  } as AllocationRecord;
  const findLiveAllocation = vi.fn(() => currentAllocation);
  const getV06ProductRecord = vi.fn((input: Parameters<V06IngressCurrentnessStore["getV06ProductRecord"]>[0]) => {
    if (input.record_kind === "exposure" && input.record_id === "exp-01")
      return rec("exposure", "exp-01", "HEALTHY", currentRoute);
    if (input.record_kind === "service" && input.record_id === "svc-01")
      return rec("service", "svc-01", "READY", currentService);
    return undefined;
  });
  const store: V06IngressCurrentnessStore = {
    getV06ProductRecord,
    getEnvironment: () => currentEnv,
    getEnvironmentOwner: () => currentOwner,
    findLiveAllocation,
    listEnvironmentHistory: () => ({ executions: [currentExecution], operations: [] }),
  };
  let live = true;
  const registry = {
    listLiveEnvironmentAgents: () => live ? [{
      agent_id: "agent-01", agent_incarnation_id: "inc-01",
    }] : [],
  };
  return {
    store, registry, getV06ProductRecord, findLiveAllocation,
    setAllocation: (x: AllocationRecord | undefined) => { currentAllocation = x; },
    setRoute: (x: V06ExposureRoutePlan) => { currentRoute = x; },
    setService: (x: V06Service) => { currentService = x; },
    setEnv: (x: Environment) => { currentEnv = x; },
    setOwner: (x: RuntimeOwner) => { currentOwner = x; },
    setExecution: (x: EnvironmentExecution) => { currentExecution = x; },
    setLive: (x: boolean) => { live = x; },
  };
}

describe("G01 CP ingress currentness reader", () => {
  it("returns the current route only when Service/Environment/Lease/execution/Agent all match", async () => {
    const x = rig();
    const reader = createV06IngressCurrentnessReader({
      domain: { tenant: "tenant-a", deployment_id: "dep-a" },
      store: x.store, registry: x.registry,
    });
    const result = await reader.readCurrent(route);
    expect(result).toMatchObject({
      available: true,
      current: {
        exposure_id: "exp-01", route_generation: 7,
        lease_id: "lease-01", epoch: 3, execution_id: "exec-01",
      },
    });
  });

  it("checks immutable deployment tenant before any Store read", async () => {
    const x = rig();
    const reader = createV06IngressCurrentnessReader({
      domain: { tenant: "tenant-a", deployment_id: "dep-a" },
      store: x.store, registry: x.registry,
    });
    await expect(reader.readCurrent({ ...route, effective_tenant: "tenant-b" }))
      .resolves.toEqual({ available: false, reason: "EXPOSURE_STALE" });
    expect(x.getV06ProductRecord).not.toHaveBeenCalled();
  });

  it("returns stale for owner/Lease/epoch/execution/incarnation drift", async () => {
    const cases: Array<(x: ReturnType<typeof rig>) => void> = [
      x => x.setOwner({ ...owner, allocation: { kind: "lease", lease_id: "lease-01", epoch: 4 } }),
      x => x.setEnv({ ...env, current_owner_id: "other-owner" }),
      x => x.setExecution({ ...execution, status: "TERMINAL" }),
      x => x.setService({ ...service, agent_incarnation_id: "inc-old" }),
      x => x.setLive(false),
    ];
    for (const mutate of cases) {
      const x = rig(); mutate(x);
      const reader = createV06IngressCurrentnessReader({
        domain: { tenant: "tenant-a", deployment_id: "dep-a" },
        store: x.store, registry: x.registry,
      });
      await expect(reader.readCurrent(route))
        .resolves.toEqual({ available: false, reason: "EXPOSURE_STALE" });
    }
  });

  it("fences lease disappearance/reallocation before a new request even with old owner row", async () => {
    const cases: Array<(x: ReturnType<typeof rig>) => void> = [
      x => x.setAllocation(undefined),
      x => x.setAllocation({ allocation_id: "alloc-01", resource_kind: "lease",
        state: "releasing", lease_id: "lease-01", lease_epoch: 3,
        owner_id: "owner-01" } as AllocationRecord),
      x => x.setAllocation({ allocation_id: "alloc-01", resource_kind: "lease",
        state: "live", lease_id: "lease-01", lease_epoch: 4,
        owner_id: "owner-01" } as AllocationRecord),
      x => x.setAllocation({ allocation_id: "alloc-01", resource_kind: "lease",
        state: "live", lease_id: "lease-foreign", lease_epoch: 3,
        owner_id: "owner-01" } as AllocationRecord),
      x => x.setAllocation({ allocation_id: "alloc-01", resource_kind: "lease",
        state: "live", lease_id: "lease-01", lease_epoch: 3,
        owner_id: "owner-foreign" } as AllocationRecord),
    ];
    for (const mutate of cases) {
      const x = rig();
      mutate(x);
      const reader = createV06IngressCurrentnessReader({
        domain: { tenant: "tenant-a", deployment_id: "dep-a" },
        store: x.store, registry: x.registry,
      });
      expect(await reader.readCurrent(route)).toEqual({
        available: false, reason: "EXPOSURE_STALE",
      });
      expect(x.findLiveAllocation).toHaveBeenCalledWith("environment", "env-01", 2);
    }
  });
  it("reobserves the exact active lease for every request and cuts stale streams", async () => {
    const x = rig();
    const reader = createV06IngressCurrentnessReader({
      domain: { tenant: "tenant-a", deployment_id: "dep-a" },
      store: x.store, registry: x.registry,
    });
    expect((await reader.readCurrent(route)).available).toBe(true);
    x.setAllocation(undefined);
    expect(await reader.readCurrent(route)).toEqual({
      available: false, reason: "EXPOSURE_STALE",
    });
    expect(x.findLiveAllocation).toHaveBeenCalledTimes(2);
  });
  it("fails closed on allocation Store read outage, not cached HEALTHY", async () => {
    const x = rig();
    x.store.findLiveAllocation = () => { throw new Error("store unavailable"); };
    const reader = createV06IngressCurrentnessReader({
      domain: { tenant: "tenant-a", deployment_id: "dep-a" },
      store: x.store, registry: x.registry,
    });
    expect(await reader.readCurrent(route)).toEqual({
      available: false, reason: "INGRESS_UNAVAILABLE",
    });
  });

  it("surfaces CP/Store failure as INGRESS_UNAVAILABLE and never stale-allows", async () => {
    const x = rig();
    x.store.getV06ProductRecord = () => { throw new Error("sqlite unavailable"); };
    const reader = createV06IngressCurrentnessReader({
      domain: { tenant: "tenant-a", deployment_id: "dep-a" },
      store: x.store, registry: x.registry,
    });
    await expect(reader.readCurrent(route))
      .resolves.toEqual({ available: false, reason: "INGRESS_UNAVAILABLE" });
  });

  it("returns new policy/route generation as current so an old guard plan is denied", async () => {
    const x = rig();
    x.setRoute({ ...route, policy_revision: "policy-02", route_generation: 8 });
    const reader = createV06IngressCurrentnessReader({
      domain: { tenant: "tenant-a", deployment_id: "dep-a" },
      store: x.store, registry: x.registry,
    });
    await expect(reader.readCurrent(route)).resolves.toMatchObject({
      available: true,
      current: { policy_revision: "policy-02", route_generation: 8 },
    });
  });
});

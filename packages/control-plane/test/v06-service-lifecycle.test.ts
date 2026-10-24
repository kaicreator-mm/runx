import { describe, expect, it, vi } from "vitest";
import {
  acceptV06AuthenticatedServiceRunning, stopAndPersistV06Service,
  releaseV06StoppedService,
} from "../src/v06-service-lifecycle.ts";
import type { V06Service } from "../../contracts/src/v06-service.ts";
import type { EnvironmentExecution } from "../../contracts/src/environment.ts";
import { SqliteStore } from "../src/store/sqlite.ts";

const now = () => "2026-10-12T09:00:00Z";
const queued: V06Service = {
  service_id: "svc-01", desired_state: "RUNNING",
  environment_id: "env-01", oci_runtime_revision_ref: "oci-01",
  execution_id: null, owner_id: null, generation: null,
  admitted_owner_lease_id: null, admitted_owner_epoch: null,
  agent_incarnation_id: null, observed_health: "UNKNOWN",
};
const env = {
  env_id: "env-01", tenant: "tenant-a", revision_id: "revision-01",
  workspace_contract: { root: "/workspace", contract_version: "1" },
  compute: {
    cpu: 1, memory_gib: 1, disk_gib: 5, scratch_gib: 0, gpu: 0,
    arch: "x86_64" as const, interruptible: true, max_seconds: 3600,
    isolation: "vm_or_trusted_pool" as const, regions: [], provider: "",
    capabilities: [], billing: ["spot" as const, "on_demand" as const],
  },
  network: {
    egress_class: "registries" as const, max_mbps: null,
    max_external_bytes: null, max_external_cost: null, allowlist: [],
    budget_action: "deny" as const,
  },
  state: "READY" as const, current_owner_id: "owner-01",
  generation: 2, state_version: 4, next_checkpoint_revision: 1,
};
const owner = {
  owner_id: "owner-01", env_id: "env-01", generation: 2,
  node_id: "agent-01", ended_at: null, agent_incarnation_id: "inc-01",
  materialization_id: "materialization-01", actual_digest: "sha256:test-digest",
  workspace_instance: "workspace-01", capability_id: "cap-01",
  enforcer_id: "nft-01",
  allocation: { kind: "lease" as const, lease_id: "lease-01", epoch: 3 },
};
const running = {
  service_id: "svc-01", env_id: "env-01", execution_id: "execute-01",
  owner_id: "owner-01", generation: 2, lease_id: "lease-01", epoch: 3,
  agent_incarnation_id: "inc-01", workload_container_id: "container-01",
  enforcer_id: "nft-01", checked_at: now(),
  live_container_and_gate_verified: true as const,
};
const control = {
  service_id: "svc-01", env_id: "env-01", execution_id: "execute-01",
  owner_id: "owner-01", generation: 2, lease_id: "lease-01", epoch: 3,
  agent_incarnation_id: "inc-01", operation: "DRAIN_AND_STOP" as const,
  control_key: "stop-01", desired_revision: "desired-01",
  drain_deadline: "2026-10-12T09:10:00Z",
};

/** The durable START receipt exactly as Service START persists it after
 * queueExecute: an arbitrary STARTED ENV003 execution with the same owner is
 * NOT enough to mark READY (#536 intent binding). */
const startReceipt = {
  service_id: "svc-01", environment_id: "env-01",
  owner_id: "owner-01", generation: 2, lease_id: "lease-01",
  epoch: 3, agent_incarnation_id: "inc-01",
  control_key: "start-01", oci_runtime_revision_ref: "oci-01",
  intent_id: "execute:op-execute-01",
};

function rig(withReceipt = true) {
  const db = new SqliteStore(":memory:");
  db.createV06ProductRecord({
    effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-01",
    state: "QUEUED", payload: queued, create_request_key: "start-01",
    created_at: now(), updated_at: now(),
  });
  if (withReceipt) {
    db.createV06ProductRecord({
      effective_tenant: "tenant-a", record_kind: "effect_receipt",
      record_id: "service-start:svc-01", state: "QUEUED", payload: startReceipt,
      create_request_key: "start-01", created_at: now(), updated_at: now(),
    });
  }
  let execution: EnvironmentExecution = {
    execution_id: "execute-01", status: "ACCEPTED",
    env_id: "env-01", owner_id: "owner-01", generation: 2,
    agent_incarnation_id: "inc-01", op_id: "op-execute-01",
    spec: {
      command: ["service"], timeout_seconds: 3600,
      side_effects: "none", env: {}, workdir: null,
    },
    result: null,
  };
  const store = {
    getV06ProductRecord: db.getV06ProductRecord.bind(db),
    compareAndSwapV06ProductRecord: db.compareAndSwapV06ProductRecord.bind(db),
    createV06ProductRecord: db.createV06ProductRecord.bind(db),
    getEnvironment: () => env,
    getEnvironmentOwner: () => owner,
    listEnvironmentHistory: () => ({ executions: [execution], operations: [] }),
  };
  const registry = {
    listLiveEnvironmentAgents: () => [{
      agent_id: "agent-01", agent_incarnation_id: "inc-01",
      capability_id: "cap-01", last_seen_at: now(),
    }],
  };
  const token = { agent_id: "agent-01", lease_id: "lease-01", epoch: 3 };
  return { db, store, registry, token, setExecution: (next: typeof execution) => { execution = next; } };
}

describe("E01 real Service running report + STOPPED + RES001 release entry", () => {
  it("persists ready only for an authenticated current agent with exact live ENV003 execution", () => {
    const x = rig();
    try {
      const deps = { store: x.store, registry: x.registry };
      const result = acceptV06AuthenticatedServiceRunning({
        proof: running, token: x.token, tenant: "tenant-a", now,
      }, deps);
      expect(result).toEqual({ state: "READY", revision: 2 });
      const saved = x.db.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-01",
      });
      expect(saved?.state).toBe("READY");
      expect(saved?.payload).toMatchObject({
        execution_id: "execute-01", observed_health: "READY",
        admitted_owner_lease_id: "lease-01", admitted_owner_epoch: 3,
      });
    } finally { x.db.close(); }
  });
  it("rejects another STARTED execution on the same Environment, owner and Lease (#536)", () => {
    const x = rig();
    try {
      // The attacker references a real, authenticated and STARTED ENV003
      // execution, but it belongs to a different EXECUTE operation.
      x.setExecution({
        ...x.store.listEnvironmentHistory().executions[0]!,
        execution_id: "execute-unrelated", op_id: "op-unrelated", status: "STARTED",
      });
      const result = acceptV06AuthenticatedServiceRunning({
        proof: { ...running, execution_id: "execute-unrelated" },
        token: x.token, tenant: "tenant-a", now,
      }, { store: x.store, registry: x.registry });
      expect(result).toEqual({
        state: "DENIED", reason: "ENV003 EXECUTE is not bound to this Service START intent",
      });
      expect(x.db.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-01",
      })).toMatchObject({ state: "QUEUED", revision: 1 });
    } finally { x.db.close(); }
  });
  it("rejects a receipt with the right intent but the wrong owner identity epoch (#536)", () => {
    const x = rig();
    try {
      const selector = {
        effective_tenant: "tenant-a", record_kind: "effect_receipt" as const,
        record_id: "service-start:svc-01",
      };
      x.db.compareAndSwapV06ProductRecord({
        ...selector, expected_revision: 1, next_state: "QUEUED",
        next_payload: { ...startReceipt, epoch: 99 }, updated_at: now(),
      });
      expect(acceptV06AuthenticatedServiceRunning({
        proof: running, token: x.token, tenant: "tenant-a", now,
      }, { store: x.store, registry: x.registry }).state).toBe("DENIED");
      expect(x.db.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-01",
      })?.state).toBe("QUEUED");
    } finally { x.db.close(); }
  });
  it("rejects RUNNING without the durable START receipt that binds the intent (#536)", () => {
    const x = rig(false);
    try {
      expect(acceptV06AuthenticatedServiceRunning({
        proof: running, token: x.token, tenant: "tenant-a", now,
      }, { store: x.store, registry: x.registry })).toEqual({
        state: "DENIED", reason: "ENV003 EXECUTE is not bound to this Service START intent",
      });
      expect(x.db.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-01",
      })).toMatchObject({ state: "QUEUED", revision: 1 });
    } finally { x.db.close(); }
  });
  it("accepts a replacement-Lease receipt tied to the exact EXECUTE op (#536)", () => {
    const x = rig();
    try {
      // The initial receipt is historical and does NOT match this execution.
      // Only the replacement-Lease receipt can authorize the transition.
      x.db.compareAndSwapV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt",
        record_id: "service-start:svc-01", expected_revision: 1,
        next_state: "QUEUED", next_payload: {
          ...startReceipt, owner_id: "owner-old", generation: 1,
          lease_id: "lease-old", epoch: 1, agent_incarnation_id: "inc-old",
          intent_id: "execute:op-old",
        }, updated_at: now(),
      });
      x.db.createV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt",
        record_id: "service-start:svc-01:lease-01", state: "QUEUED",
        payload: {
          ...startReceipt,
          replaces: { owner_id: "owner-old", generation: 1, lease_id: "lease-old", epoch: 1, execution_id: "exec-old" },
        },
        create_request_key: "replacement-01", created_at: now(), updated_at: now(),
      });
      expect(acceptV06AuthenticatedServiceRunning({
        proof: running, token: x.token, tenant: "tenant-a", now,
      }, { store: x.store, registry: x.registry }).state).toBe("READY");
    } finally { x.db.close(); }
  });
  it("rejects stale Agent, Lease, time, foreign tenant and already terminal execution without store effects", () => {
    for (const variant of [
      { token: { agent_id: "foreign", lease_id: "lease-01", epoch: 3 } },
      { token: { agent_id: "agent-01", lease_id: "stale", epoch: 3 } },
      { proof: { ...running, checked_at: "2026-10-12T08:00:00Z" } },
      { proof: { ...running, execution_id: "unrelated" } },
      { tenant: "tenant-foreign" },
    ]) {
      const x = rig();
      try {
        const verdict = acceptV06AuthenticatedServiceRunning({
          proof: running, token: x.token, tenant: "tenant-a", now, ...variant,
        }, { store: x.store, registry: x.registry });
        expect(verdict.state).toBe("DENIED");
        expect(x.db.getV06ProductRecord({
          effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-01",
        })?.revision).toBe(1);
      } finally { x.db.close(); }
    }
  });
  it("STOP effects and RES001 Save/Release require durable STOPPED and true idle; one release only", async () => {
    const x = rig();
    try {
      expect(acceptV06AuthenticatedServiceRunning({
        proof: running, token: x.token, tenant: "tenant-a", now,
      }, { store: x.store, registry: x.registry }).state).toBe("READY");
      const saved = x.db.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "service", record_id: "svc-01",
      })?.payload as V06Service;
      const stopPorts = {
        getCurrentOwner: vi.fn(async () => ({
          execution_id: "execute-01", lease_id: "lease-01", epoch: 3,
          generation: 2, owner_id: "owner-01", agent_incarnation_id: "inc-01",
        })),
        revokeIngress: vi.fn(async () => true),
        drainAndStop: vi.fn(async () => "TERMINATED" as const),
        verifyTerminated: vi.fn(async () => true),
      };
      const stopped = await stopAndPersistV06Service({
        service: saved, control, tenant: "tenant-a", now,
      }, { store: x.store, ports: stopPorts });
      expect(stopped.state).toBe("STOPPED");
      expect(stopPorts.revokeIngress).toHaveBeenCalledOnce();
      const release = vi.fn(async () => ({ kind: "observe_existing" as const, operation: {} as never }));
      const request = {
        principal: { tenant: "tenant-a", isAdmin: false }, tenant: "tenant-a",
        env_id: "env-01", request_key: "release-01", input: {},
        expected_generation: 2, expected_state_version: 4,
      };
      const noIdle = await releaseV06StoppedService({
        service_id: "svc-01", tenant: "tenant-a", request,
        stop_control_key: "stop-01",
      }, { store: x.store, release: { release } });
      expect(noIdle.state).toBe("BLOCKED");
      expect(release).not.toHaveBeenCalled();
      x.setExecution({
        ...x.store.listEnvironmentHistory().executions[0]!,
        status: "TERMINAL",
        result: { idle: {
          owned_descendants_reaped: true, owned_container_reaped: true, gate_torn_down: true,
        } },
      });
      const outcome = await releaseV06StoppedService({
        service_id: "svc-01", tenant: "tenant-a", request,
        stop_control_key: "stop-01",
      }, { store: x.store, release: { release } });
      expect(outcome.state).toBe("RELEASE_ATTEMPTED");
      expect(release).toHaveBeenCalledOnce();
    } finally { x.db.close(); }
  });
});

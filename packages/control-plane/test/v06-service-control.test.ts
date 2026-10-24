import { describe, expect, it, vi } from "vitest";
import { stopV06Service, stopV06ServiceOnce } from "../src/v06-service-control.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { V06Service, V06ServiceExecutionControl } from "../../contracts/src/v06-service.ts";
import type { V06ServiceControlPorts } from "../src/v06-service-control.ts";

const service: V06Service = {
  service_id: "svc-01", desired_state: "STOPPED",
  environment_id: "env-01", oci_runtime_revision_ref: "rev-oci-1",
  execution_id: "exe-01", owner_id: "own-01", generation: 2,
  admitted_owner_lease_id: "lease-01", admitted_owner_epoch: 3,
  agent_incarnation_id: "inc-01", observed_health: "READY",
};
const control: V06ServiceExecutionControl = {
  service_id: service.service_id, env_id: service.environment_id,
  execution_id: "exe-01", owner_id: "own-01",
  generation: 2, lease_id: "lease-01", epoch: 3,
  agent_incarnation_id: "inc-01", operation: "DRAIN_AND_STOP",
  control_key: "ctl-01", desired_revision: "revision-1",
  drain_deadline: "2026-10-12T09:00:00Z",
};
const observed = {
  execution_id: control.execution_id, lease_id: control.lease_id,
  epoch: control.epoch, generation: control.generation,
  owner_id: control.owner_id, agent_incarnation_id: control.agent_incarnation_id,
};

function rig() {
  const events: string[] = [];
  const getCurrentOwner = vi.fn(async () => observed);
  const revokeIngress = vi.fn(async () => { events.push("revoke"); return true; });
  const drainAndStop = vi.fn(async (): Promise<"TERMINATED" | "DRAINING" | "AMBIGUOUS"> => { events.push("drain"); return "TERMINATED"; });
  const verifyTerminated = vi.fn(async () => { events.push("verify"); return true; });
  const ports: V06ServiceControlPorts = { getCurrentOwner, revokeIngress, drainAndStop, verifyTerminated };
  return { ports, events, getCurrentOwner, revokeIngress, drainAndStop, verifyTerminated };
}

describe("E01 exact Environment-owner Service stop admission", () => {
  it("revokes route first, drains exact execution, then verifies teardown before STOPPED", async () => {
    const x = rig();
    expect(await stopV06Service({ service, control }, x.ports)).toEqual({
      state: "STOPPED", control_key: "ctl-01",
    });
    expect(x.events).toEqual(["revoke", "drain", "verify"]);
    expect(x.drainAndStop).toHaveBeenCalledWith(control);
  });

  it("stale owner, Lease, generation, incarnation or execution yields zero stop effects", async () => {
    for (const drift of [
      { owner_id: "old" }, { execution_id: "old" }, { lease_id: "old" },
      { epoch: 4 }, { generation: 5 }, { agent_incarnation_id: "old" },
    ]) {
      const x = rig();
      x.getCurrentOwner.mockResolvedValue({ ...observed, ...drift });
      const r = await stopV06Service({ service, control }, x.ports);
      expect(r.state).toBe("BLOCKED");
      expect(x.revokeIngress).not.toHaveBeenCalled();
      expect(x.drainAndStop).not.toHaveBeenCalled();
    }
  });

  it("failed ingress route revocation prevents execution stop", async () => {
    const x = rig();
    x.revokeIngress.mockResolvedValue(false);
    expect((await stopV06Service({ service, control }, x.ports)).state).toBe("BLOCKED");
    expect(x.drainAndStop).not.toHaveBeenCalled();
  });

  it("does not mark ambiguous, draining or unverified stop as terminal", async () => {
    for (const disposition of ["AMBIGUOUS", "DRAINING", "TERMINATED"] as const) {
      const x = rig();
      x.drainAndStop.mockResolvedValue(disposition);
      if (disposition === "TERMINATED") x.verifyTerminated.mockResolvedValue(false);
      const r = await stopV06Service({ service, control }, x.ports);
      expect(r.state).not.toBe("STOPPED");
    }
  });

  it("old execution STOPPED replay does not claim success for another owner", async () => {
    const x = rig();
    const r = await stopV06Service({
      service: { ...service, observed_health: "STOPPED", execution_id: "different-execution" },
      control,
    }, x.ports);
    expect(r.state).toBe("BLOCKED");
    expect(x.revokeIngress).not.toHaveBeenCalled();
  });

  it("detects owner replacement between drain and verification", async () => {
    const x = rig();
    x.getCurrentOwner.mockResolvedValueOnce(observed).mockResolvedValueOnce({ ...observed, epoch: 4 });
    expect((await stopV06Service({ service, control }, x.ports)).state).toBe("AMBIGUOUS");
    expect(x.verifyTerminated).not.toHaveBeenCalled();
  });
});

describe("E01 durable Service stop journal / no effect replay", () => {
  it("executes once and returns STOPPED idempotently for the exact same control key", async () => {
    const store = new SqliteStore(":memory:");
    try {
      const x = rig();
      const input = {
        service, control, effective_tenant: "tenant-a",
        now: () => "2026-10-12T08:00:00Z",
      };
      const a = await stopV06ServiceOnce(input, x.ports, store);
      const b = await stopV06ServiceOnce(input, x.ports, store);
      expect(a.state).toBe("STOPPED");
      expect(b).toEqual(a);
      expect(x.drainAndStop).toHaveBeenCalledTimes(1);
      expect(x.revokeIngress).toHaveBeenCalledTimes(1);
      expect(store.getV06ProductRecord({
        effective_tenant: "tenant-a",
        record_kind: "effect_receipt",
        record_id: "service-stop:ctl-01",
      })?.revision).toBe(3);
    } finally { store.close(); }
  });

  it("DRAINING same-key retry verifies termination read-only and converges to STOPPED (#537)", async () => {
    const store = new SqliteStore(":memory:");
    try {
      const x = rig();
      x.drainAndStop.mockResolvedValueOnce("DRAINING");
      x.verifyTerminated.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const input = { service, control, effective_tenant: "tenant-a", now: () => "2026-10-12T08:00:00Z" };
      expect((await stopV06ServiceOnce(input, x.ports, store)).state).toBe("DRAINING");
      expect((await stopV06ServiceOnce(input, x.ports, store)).state).toBe("DRAINING");
      expect((await stopV06ServiceOnce(input, x.ports, store)).state).toBe("STOPPED");
      expect((await stopV06ServiceOnce(input, x.ports, store)).state).toBe("STOPPED");
      expect(x.drainAndStop).toHaveBeenCalledTimes(1);
      expect(x.revokeIngress).toHaveBeenCalledTimes(1);
      expect(store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt", record_id: "service-stop:ctl-01",
      })).toMatchObject({ state: "STOPPED", revision: 4 });
    } finally { store.close(); }
  });

  it("DRAINING reconciliation refuses on exact-owner drift without a teardown claim (#537)", async () => {
    const store = new SqliteStore(":memory:");
    try {
      const x = rig();
      x.drainAndStop.mockResolvedValueOnce("DRAINING");
      const input = { service, control, effective_tenant: "tenant-a", now: () => "2026-10-12T08:00:00Z" };
      expect((await stopV06ServiceOnce(input, x.ports, store)).state).toBe("DRAINING");
      x.getCurrentOwner.mockResolvedValue({ ...observed, epoch: 4 });
      expect((await stopV06ServiceOnce(input, x.ports, store)).state).toBe("AMBIGUOUS");
      expect(x.verifyTerminated).not.toHaveBeenCalled();
      expect(x.drainAndStop).toHaveBeenCalledTimes(1);
      expect(store.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt", record_id: "service-stop:ctl-01",
      })).toMatchObject({ state: "DRAINING", revision: 3 });
    } finally { store.close(); }
  });

  it("pre-effect BLOCKED permits recheck with same key but ambiguous stop never does (#537)", async () => {
    const store = new SqliteStore(":memory:");
    try {
      const x = rig();
      x.revokeIngress.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const input = { service, control, effective_tenant: "tenant-a", now: () => "2026-10-12T08:00:00Z" };
      expect((await stopV06ServiceOnce(input, x.ports, store)).state).toBe("BLOCKED");
      expect(x.drainAndStop).not.toHaveBeenCalled();
      expect((await stopV06ServiceOnce(input, x.ports, store)).state).toBe("STOPPED");
      expect(x.drainAndStop).toHaveBeenCalledTimes(1);
    } finally { store.close(); }

    const ambiguous = new SqliteStore(":memory:");
    try {
      const x = rig();
      x.drainAndStop.mockResolvedValueOnce("AMBIGUOUS");
      const input = { service, control, effective_tenant: "tenant-a", now: () => "2026-10-12T08:00:00Z" };
      expect((await stopV06ServiceOnce(input, x.ports, ambiguous)).state).toBe("AMBIGUOUS");
      expect((await stopV06ServiceOnce(input, x.ports, ambiguous)).state).toBe("AMBIGUOUS");
      expect(x.drainAndStop).toHaveBeenCalledTimes(1);
      expect(ambiguous.getV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt", record_id: "service-stop:ctl-01",
      })).toMatchObject({ state: "AMBIGUOUS" });
    } finally { ambiguous.close(); }
  });

  it("does not replay a pending claimed stop after a crashed handler", async () => {
    const store = new SqliteStore(":memory:");
    try {
      store.createV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt",
        record_id: "service-stop:ctl-01",
        create_request_key: "service-stop:ctl-01",
        state: "ADMITTED",
        payload: {
          service_id: service.service_id, env_id: control.env_id,
          execution_id: control.execution_id, owner_id: control.owner_id,
          generation: control.generation, lease_id: control.lease_id, epoch: control.epoch,
          agent_incarnation_id: control.agent_incarnation_id,
          operation: control.operation, desired_revision: control.desired_revision,
        },
        created_at: "2026-10-12T08:00:00Z", updated_at: "2026-10-12T08:00:00Z",
      });
      store.compareAndSwapV06ProductRecord({
        effective_tenant: "tenant-a", record_kind: "effect_receipt",
        record_id: "service-stop:ctl-01", expected_revision: 1,
        next_state: "CLAIMED",
        next_payload: {
          service_id: service.service_id, env_id: control.env_id,
          execution_id: control.execution_id, owner_id: control.owner_id,
          generation: control.generation, lease_id: control.lease_id, epoch: control.epoch,
          agent_incarnation_id: control.agent_incarnation_id,
          operation: control.operation, desired_revision: control.desired_revision,
        },
        updated_at: "2026-10-12T08:01:00Z",
      });
      const x = rig();
      const result = await stopV06ServiceOnce({
        service, control, effective_tenant: "tenant-a",
        now: () => "2026-10-12T08:02:00Z",
      }, x.ports, store);
      expect(result.state).toBe("AMBIGUOUS");
      expect(x.drainAndStop).not.toHaveBeenCalled();
    } finally { store.close(); }
  });

  it("rejects reuse of exact control key for different execution/epoch without effect", async () => {
    const store = new SqliteStore(":memory:");
    try {
      const x = rig();
      const now = () => "2026-10-12T08:00:00Z";
      await stopV06ServiceOnce({ service, control, effective_tenant: "tenant-a", now }, x.ports, store);
      await expect(stopV06ServiceOnce({
        service, control: { ...control, epoch: 4 },
        effective_tenant: "tenant-a", now,
      }, x.ports, store)).rejects.toThrow();
      expect(x.drainAndStop).toHaveBeenCalledTimes(1);
    } finally { store.close(); }
  });
});

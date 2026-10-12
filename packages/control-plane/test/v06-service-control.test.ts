import { describe, expect, it, vi } from "vitest";
import { stopV06Service } from "../src/v06-service-control.ts";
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

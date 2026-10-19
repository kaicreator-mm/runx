import { describe, expect, it, vi } from "vitest";
import { stopV06AgentService } from "../src/v06-service-stop.ts";
import type { V06AgentStopPorts } from "../src/v06-service-stop.ts";

const control = {
  service_id: "svc-01", env_id: "env-01", execution_id: "exec-01",
  owner_id: "owner-01", generation: 2, lease_id: "lease-01", epoch: 3,
  agent_incarnation_id: "agent-inc-01", operation: "DRAIN_AND_STOP",
  control_key: "stop-01", desired_revision: "desired-01",
  drain_deadline: "2026-10-12T09:00:00Z",
};
const owner = {
  env_id: "env-01", execution_id: "exec-01", owner_id: "owner-01",
  generation: 2, lease_id: "lease-01", epoch: 3,
  agent_incarnation_id: "agent-inc-01", container_id: "container-exact-01",
  route_revoked: true,
};
function rig() {
  const observe = vi.fn(async () => owner);
  const stopExactContainer = vi.fn(async (): Promise<"EXITED" | "DRAINING" | "UNKNOWN"> => "EXITED");
  const verifyGone = vi.fn(async () => true);
  const verifyGateRemoved = vi.fn(async () => true);
  const ports: V06AgentStopPorts = { observe, stopExactContainer, verifyGone, verifyGateRemoved };
  return { ports, observe, stopExactContainer, verifyGone, verifyGateRemoved };
}
describe("E01 node-agent exact service stop", () => {
  it("only stops the current exact container and confirms removal of both runner and gate", async () => {
    const x = rig();
    expect(await stopV06AgentService(control, x.ports)).toBe("TERMINATED");
    expect(x.stopExactContainer).toHaveBeenCalledWith("container-exact-01", control.drain_deadline);
    expect(x.verifyGateRemoved).toHaveBeenCalledWith("container-exact-01");
  });
  it("never stops after stale owner, incarnation, Lease epoch or route still valid", async () => {
    for (const diff of [
      { execution_id: "prior" }, { owner_id: "prior" },
      { epoch: 2 }, { generation: 1 }, { agent_incarnation_id: "prior" },
      { route_revoked: false },
    ]) {
      const x = rig();
      x.observe.mockResolvedValue({ ...owner, ...diff });
      expect(await stopV06AgentService(control, x.ports)).toBe("STALE_OWNER");
      expect(x.stopExactContainer).not.toHaveBeenCalled();
    }
  });
  it("draining, unknown and leaked gate never become terminal", async () => {
    for (const state of ["DRAINING", "UNKNOWN"] as const) {
      const x = rig();
      x.stopExactContainer.mockResolvedValue(state);
      expect(await stopV06AgentService(control, x.ports)).toBe(state === "DRAINING" ? "DRAINING" : "AMBIGUOUS");
    }
    const x = rig();
    x.verifyGateRemoved.mockResolvedValue(false);
    expect(await stopV06AgentService(control, x.ports)).toBe("AMBIGUOUS");
  });
  it("ABA replacement during verification is AMBIGUOUS, not prior owner success", async () => {
    const x = rig();
    x.observe.mockResolvedValueOnce(owner).mockResolvedValueOnce({ ...owner, container_id: "new-owner-container" });
    expect(await stopV06AgentService(control, x.ports)).toBe("AMBIGUOUS");
    expect(x.verifyGone).not.toHaveBeenCalled();
  });
});

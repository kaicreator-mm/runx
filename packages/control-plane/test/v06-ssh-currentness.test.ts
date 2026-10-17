import { describe, expect, it, vi } from "vitest";
import { createV06SshCurrentnessReader } from "../src/v06-ssh-currentness.ts";

const fp = "SHA256:" + "c".repeat(43);
const target = {
  instance_id: "instance-a", owner_id: "owner-a",
  generation: 2, lease_id: "lease-a", epoch: 4,
  agent_incarnation_id: "inc-a", target_private_ip: "10.20.0.15",
  target_ssh_port: 22, target_host_key_fingerprint: fp, public_ip: false,
};
function rig() {
  const store = {
    getEnvironment: vi.fn(() => ({
      env_id: "env-a", tenant: "tenant-a", state: "READY",
      current_owner_id: "owner-a", generation: 2, deleted_at: null as string | null,
    })),
    getEnvironmentOwner: vi.fn(() => ({
      owner_id: "owner-a", env_id: "env-a", ended_at: null as string | null,
      node_id: "agent-a", generation: 2, agent_incarnation_id: "inc-a",
      allocation: { kind: "lease", lease_id: "lease-a", epoch: 4 },
    })),
    findLiveAllocation: vi.fn(() => ({
      state: "live", owner_id: "owner-a", resource_kind: "lease",
      lease_id: "lease-a", lease_epoch: 4,
    })),
  };
  const registry = {
    listLiveEnvironmentAgents: vi.fn(() => [
      { agent_id: "agent-a", agent_incarnation_id: "inc-a" },
    ]),
  };
  const resolver = {
    resolveTarget: vi.fn(async () => ({
      environment_id: "env-a", target,
    })),
  };
  const reader = createV06SshCurrentnessReader({
    domain: { effective_tenant: "tenant-a", deployment_id: "deployment-a" },
    store: store as never, registry, resolver,
  });
  const read = () => reader.readTarget("instance-a", {
    effective_tenant: "tenant-a", deployment_id: "deployment-a",
  });
  return { store, registry, resolver, reader, read };
}
describe("SSH S1 current trusted CP target reader", () => {
  it("reads exactly one current private target only when owner, allocation and agent match", async () => {
    const x = rig();
    expect(await x.read()).toEqual({ available: true, target });
    expect(x.resolver.resolveTarget).toHaveBeenCalledWith("instance-a");
    expect(x.store.findLiveAllocation).toHaveBeenCalledWith("environment", "env-a", 2);
  });
  it("refuses foreign domain BEFORE target/provider lookup", async () => {
    const x = rig();
    for (const d of [
      { effective_tenant: "foreign", deployment_id: "deployment-a" },
      { effective_tenant: "tenant-a", deployment_id: "foreign" },
    ]) {
      expect(await x.reader.readTarget("instance-a", d)).toEqual({
        available: false, reason: "TARGET_STALE",
      });
    }
    expect(x.resolver.resolveTarget).not.toHaveBeenCalled();
  });
  it("denies changed owner, generation, lease, epoch and stopped or foreign environment", async () => {
    for (const change of [
      { current_owner_id: "owner-b" }, { generation: 3 },
      { state: "STOPPED" }, { tenant: "foreign" },
      { deleted_at: "2026-10-17T00:00:00Z" },
    ]) {
      const x = rig();
      x.store.getEnvironment.mockReturnValueOnce({
        ...x.store.getEnvironment(), ...change,
      });
      expect(await x.read()).toEqual({ available: false, reason: "TARGET_STALE" });
    }
    for (const change of [
      { owner_id: "owner-b" }, { generation: 3 },
      { agent_incarnation_id: "inc-b" },
      { ended_at: "2026-10-17T00:00:00Z" },
      { allocation: { kind: "lease", lease_id: "other", epoch: 4 } },
      { allocation: { kind: "lease", lease_id: "lease-a", epoch: 5 } },
    ]) {
      const x = rig();
      x.store.getEnvironmentOwner.mockReturnValueOnce({
        ...x.store.getEnvironmentOwner(), ...change,
      });
      expect(await x.read()).toEqual({ available: false, reason: "TARGET_STALE" });
    }
  });
  it("rejects live allocation and actual agent incarnation drift", async () => {
    for (const change of [
      { state: "released" }, { owner_id: "owner-b" },
      { lease_epoch: 5 }, { lease_id: "lease-b" },
      { resource_kind: "other" },
    ]) {
      const x = rig();
      x.store.findLiveAllocation.mockReturnValueOnce({
        ...x.store.findLiveAllocation(), ...change,
      });
      expect(await x.read()).toEqual({ available: false, reason: "TARGET_STALE" });
    }
    const x = rig();
    x.registry.listLiveEnvironmentAgents.mockReturnValueOnce([
      { agent_id: "agent-a", agent_incarnation_id: "inc-b" },
    ]);
    expect(await x.read()).toEqual({ available: false, reason: "TARGET_STALE" });
  });
  it("refuses non-private target/public-IP/invalid fingerprint and resolver outage", async () => {
    for (const change of [
      { instance_id: "instance-b" }, { public_ip: true },
      { target_private_ip: "8.8.8.8" },
      { target_ssh_port: 80 }, { target_host_key_fingerprint: "unknown" },
    ]) {
      const x = rig();
      x.resolver.resolveTarget.mockResolvedValueOnce({
        environment_id: "env-a", target: { ...target, ...change },
      });
      expect(await x.read()).toEqual({ available: false, reason: "TARGET_STALE" });
    }
    const x = rig();
    x.resolver.resolveTarget.mockRejectedValueOnce(new Error("provider offline"));
    expect(await x.read()).toEqual({ available: false, reason: "CP_UNAVAILABLE" });
  });
});

import { describe, expect, it, vi } from "vitest";
import type { OciGatedPrepared } from "../src/oci-gated-runtime.ts";
import { observeV06AgentServiceRunning } from "../src/v06-service-running-evidence.ts";

const labels = {
  "ecf.net001.managed": "true", "ecf.net001.role": "workload",
  "ecf.net001.owner-kind": "environment", "ecf.net001.env-id": "env-01",
  "ecf.net001.owner-id": "owner-01", "ecf.net001.generation": "2",
};
const proofContainer = {
  Id: "container-exact-01", State: { Running: true }, Config: { Labels: labels },
  HostConfig: { NetworkMode: "container:holder-exact" },
};
function rig() {
  const monitorTick = vi.fn(async () => ({
    kind: "ok" as const, externalBytes: 0, counters: {},
  }));
  const heartbeat = vi.fn(async () => true);
  const exec = vi.fn(async (argv: readonly string[]) => {
    if (argv[0] === "readlink")
      return { code: 0, stdout: "net:[4026532199]", stderr: "" };
    if (argv[0] === "docker")
      return { code: 0, stdout: JSON.stringify(proofContainer), stderr: "" };
    return { code: 1, stdout: "", stderr: "unapproved command" };
  });
  const prepared = {
    owner: { kind: "environment", envId: "env-01", ownerId: "owner-01", generation: 2 },
    target: {
      holderContainerId: "holder-exact", namespacePid: 31551,
      namespaceInode: 4026532199,
      owner: { kind: "environment", envId: "env-01", ownerId: "owner-01", generation: 2 },
    },
    workloadContainerId: "container-exact-01",
    gate: { binding: { status: "ready", enforcerId: "enforcer-01" }, monitorTick, heartbeat },
  } as unknown as OciGatedPrepared;
  const input = {
    service_id: "svc-01", execution_id: "exec-01", lease_id: "lease-01", epoch: 3,
    agent_incarnation_id: "incarnation-01", prepared, executor: { exec },
    now: () => "2026-10-12T09:00:00Z",
  };
  return { monitorTick, heartbeat, exec, prepared, input };
}

describe("E01 real Agent post-launch OCI running evidence", () => {
  it("uses live exact Docker process + namespace inode + nft gate heartbeat", async () => {
    const x = rig();
    expect(await observeV06AgentServiceRunning(x.input)).toMatchObject({
      service_id: "svc-01", env_id: "env-01", execution_id: "exec-01",
      workload_container_id: "container-exact-01",
      agent_incarnation_id: "incarnation-01",
      live_container_and_gate_verified: true,
    });
    expect(x.monitorTick).toHaveBeenCalledOnce();
    expect(x.heartbeat).toHaveBeenCalledOnce();
    expect(x.exec).toHaveBeenCalledWith(
      ["docker", "inspect", "--format", "{{json .}}", "container-exact-01"],
      { timeoutMs: 10000 },
    );
  });
  it("forbids stale namespace or fake/stopped container without producing running proof", async () => {
    for (const drift of [
      { Id: "other-container" },
      { HostConfig: { NetworkMode: "bridge" } },
      { State: { Running: false } },
      { Config: { Labels: { ...labels, "ecf.net001.owner-id": "foreign" } } },
    ]) {
      const x = rig();
      x.exec.mockImplementation(async argv => argv[0] === "readlink"
        ? { code: 0, stdout: "net:[4026532199]", stderr: "" }
        : { code: 0, stdout: JSON.stringify({ ...proofContainer, ...drift }), stderr: "" });
      expect(await observeV06AgentServiceRunning(x.input)).toBeNull();
    }
    const x = rig();
    x.exec.mockResolvedValue({ code: 0, stdout: "net:[123]", stderr: "" });
    expect(await observeV06AgentServiceRunning(x.input)).toBeNull();
  });
  it("rejects nft heartbeat/readback failure and never claims service READY", async () => {
    const a = rig();
    a.monitorTick.mockResolvedValue({ kind: "failed-closed", externalBytes: 0, counters: {} } as never);
    expect(await observeV06AgentServiceRunning(a.input)).toBeNull();
    const b = rig();
    b.heartbeat.mockResolvedValue(false);
    expect(await observeV06AgentServiceRunning(b.input)).toBeNull();
  });
});

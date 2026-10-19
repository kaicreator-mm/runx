import { describe, expect, it, vi } from "vitest";
import { executeV06GatedOci } from "../src/v06-execution-gate.ts";

const plan = {
  plan_id: "plan-01", source_id: "source-01",
  build_input_fingerprint: "a".repeat(64), effective_tenant: "tenant-a",
  idempotency_key: "idem-01", desired_backend: "docker",
  network_profile_revision: "net-01", arch: "x86_64",
  selected_backend: "docker", oci_runtime_revision: "rev-oci-01",
  verified_oci_manifest_digest: `sha256:${"f".repeat(64)}`,
  docker_gate_capability_proof_ref: "gate-01",
};
const current = {
  tenant: "tenant-a", plan_id: "plan-01", oci_runtime_revision: "rev-oci-01",
  manifest_digest: `sha256:${"f".repeat(64)}`, gate_enforcing: true,
  lease_current: true, network_profile_revision: "net-01",
};
describe("R01 Agent immutable Docker runner admission", () => {
  it("calls existing OCI runner once only on exact plan/currentness", async () => {
    const executeExistingOci = vi.fn(async () => "ran");
    expect(await executeV06GatedOci(plan, {
      observeCurrent: async () => current, executeExistingOci,
    })).toEqual({ state: "DISPATCHED", result: "ran" });
    expect(executeExistingOci).toHaveBeenCalledTimes(1);
  });
  it("rejects stale lease, gate, manifest, tenant and network with zero worker effects", async () => {
    for (const diff of [
      { lease_current: false }, { gate_enforcing: false },
      { manifest_digest: "sha256:stale" }, { tenant: "foreign" },
      { network_profile_revision: "network-drift" }, { plan_id: "other" },
    ]) {
      const executeExistingOci = vi.fn(async () => "ran");
      const result = await executeV06GatedOci(plan, {
        observeCurrent: async () => ({ ...current, ...diff }), executeExistingOci,
      });
      expect(result.state).toBe("BLOCKED");
      expect(executeExistingOci).not.toHaveBeenCalled();
    }
  });
  it("never uses another runner for Native/containerd or malformed plans", async () => {
    const executeExistingOci = vi.fn(async () => "ran");
    const deps = { observeCurrent: async () => current, executeExistingOci };
    expect((await executeV06GatedOci({ ...plan, selected_backend: "native" }, deps)).state)
      .not.toBe("DISPATCHED");
    expect((await executeV06GatedOci({ ...plan, selected_backend: "containerd" }, deps)).state)
      .not.toBe("DISPATCHED");
    expect(executeExistingOci).not.toHaveBeenCalled();
  });
});

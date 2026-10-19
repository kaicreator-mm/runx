import { describe, expect, it, vi } from "vitest";
import { admitV06DockerExecution, admitAndPinV06DockerExecution, assertV06ExecutionStillCurrent } from "../src/v06-execution-admission.ts";
import { SqliteStore } from "../src/store/sqlite.ts";
import type { V06BuildIntent } from "../../contracts/src/v06-execution.ts";

const intent: V06BuildIntent = {
  plan_id: "plan-r01-01", source_id: "source-r01-01",
  build_input_fingerprint: "a".repeat(64),
  effective_tenant: "tenant-deploy",
  idempotency_key: "r01-key-1", desired_backend: "auto",
  network_profile_revision: "network-profile-1", arch: "x86_64",
};
const facts = {
  runtime_revision: "rev-oci-1",
  manifest_digest: `sha256:${"c".repeat(64)}`,
  gate_capability_proof_ref: "gate-proof-1",
  digest_verified: true, gate_enforcing: true, lease_current: true,
  deployment_tenant: "tenant-deploy",
  network_profile_revision: "network-profile-1",
};
const now = () => "2026-10-12T08:00:00Z";

describe("R01 v0.6 exact OCI execution admission", () => {
  it("admits the existing Docker OCI/gate path without changing backend after admission", async () => {
    const lookupDocker = vi.fn(async () => facts);
    const r = await admitV06DockerExecution(intent, { lookupDocker, now });
    expect(r.admission).toBe("ADMITTED");
    if (r.admission !== "ADMITTED") return;
    expect(r.selected.selected_backend).toBe("docker");
    expect(lookupDocker).toHaveBeenCalledOnce();
    expect(assertV06ExecutionStillCurrent({
      admitted: r.selected, active_plan_id: intent.plan_id,
      active_tenant: intent.effective_tenant, active_runtime_revision: "rev-oci-1",
      execution_started: true, persisted_backend: "docker", attempted_backend: "docker",
    })).toBe(true);
    expect(assertV06ExecutionStillCurrent({
      admitted: r.selected, active_plan_id: intent.plan_id,
      active_tenant: intent.effective_tenant, active_runtime_revision: "rev-oci-1",
      execution_started: true, persisted_backend: "docker", attempted_backend: "native",
    })).toBe(false);
  });

  it("does not call lookup/worker when Native/containerd is unqualified", async () => {
    for (const backend of ["native", "containerd"] as const) {
      const lookupDocker = vi.fn(async () => facts);
      const r = await admitV06DockerExecution({ ...intent, desired_backend: backend }, { lookupDocker, now });
      expect(r.admission).toBe("UNSUPPORTED");
      expect(lookupDocker).not.toHaveBeenCalled();
    }
  });

  it("fails closed for missing/stale/foreign OCI proof with no second backend choice", async () => {
    for (const update of [
      null, { digest_verified: false }, { gate_enforcing: false },
      { lease_current: false }, { deployment_tenant: "foreign-tenant" },
      { network_profile_revision: "drifted-profile" },
    ]) {
      const lookupDocker = vi.fn(async () => update == null ? null : { ...facts, ...update });
      const r = await admitV06DockerExecution(intent, { lookupDocker, now });
      expect(r.admission).toBe("BLOCKED");
      expect(lookupDocker).toHaveBeenCalledOnce();
    }
  });

  it("returns BLOCKED for malformed trusted manifest and never admits a typed invalid plan", async () => {
    const r = await admitV06DockerExecution(intent, {
      lookupDocker: async () => ({ ...facts, manifest_digest: "sha256:invalid" }),
      now,
    });
    expect(r.admission).toBe("BLOCKED");
  });
  it("requires persisted selected backend before permitting an already-started effect", async () => {
    const r = await admitV06DockerExecution(intent, { lookupDocker: async () => facts, now });
    if (r.admission !== "ADMITTED") throw new Error("expected admission");
    for (const persisted_backend of [null, "native" as const, "containerd" as const]) {
      expect(assertV06ExecutionStillCurrent({
        admitted: r.selected, active_plan_id: intent.plan_id,
        active_tenant: intent.effective_tenant, active_runtime_revision: facts.runtime_revision,
        execution_started: true, persisted_backend, attempted_backend: "docker",
      })).toBe(false);
    }
  });
  it("pins a Docker plan once in SQLite and blocks a differing digest/replay", async () => {
    const store = new SqliteStore(":memory:");
    try {
      const deps = { lookupDocker: async () => facts, now };
      const first = await admitAndPinV06DockerExecution(intent, deps, store);
      expect(first.admission).toBe("ADMITTED");
      const again = await admitAndPinV06DockerExecution(intent, deps, store);
      expect(again.admission).toBe("ADMITTED");
      const mismatch = await admitAndPinV06DockerExecution(intent, {
        lookupDocker: async () => ({ ...facts, manifest_digest: `sha256:${"b".repeat(64)}` }), now,
      }, store);
      expect(mismatch.admission).not.toBe("ADMITTED");
      const record = store.getV06ProductRecord({
        effective_tenant: "tenant-deploy", record_kind: "effect_receipt",
        record_id: "execution-plan:plan-r01-01",
      });
      expect(record?.revision).toBe(1);
    } finally { store.close(); }
  });
  it("requires immutable plan, tenant and runtime revision when executing", async () => {
    const r = await admitV06DockerExecution(intent, { lookupDocker: async () => facts, now });
    if (r.admission !== "ADMITTED") throw new Error("expected admission");
    for (const update of [
      { active_plan_id: "wrong" },
      { active_tenant: "foreign" },
      { active_runtime_revision: "stale" },
    ]) {
      expect(assertV06ExecutionStillCurrent({
        admitted: r.selected, active_plan_id: intent.plan_id,
        active_tenant: intent.effective_tenant, active_runtime_revision: "rev-oci-1",
        execution_started: true, persisted_backend: "docker", attempted_backend: "docker", ...update,
      })).toBe(false);
    }
  });
});

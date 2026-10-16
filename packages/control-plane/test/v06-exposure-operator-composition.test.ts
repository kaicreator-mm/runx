import { describe, expect, it, vi } from "vitest";
import { makeHarness, TEST_DEPLOYMENT } from "./fakes.ts";
import { SqliteStore } from "../src/store/sqlite.ts";

const deployment = { tenant: "default", deployment_id: TEST_DEPLOYMENT };
const approval = {
  exposure_id: "exposure-operator-one",
  service_id: "service-operator-one",
  deployment_id: TEST_DEPLOYMENT,
  effective_tenant: "default",
  visibility: "authenticated" as const,
  protocol: "https" as const,
  public_visibility_approved: false,
  policy_revision: "operator-policy-one",
  approved_cell_ingress_identity: "guard-one",
  private_target_ref: "cell-private:approved-service",
  route_generation: 1,
  expires_at: "2030-10-15T12:00:00Z",
  receipt_nonce: "nonce-one",
};
function operatorBinding(override: Partial<typeof approval> = {}) {
  return {
    approval: { ...approval, ...override },
    ensureVerifiedOperatorIngress: vi.fn(async () => null),
  };
}
describe("CJ7 trusted CP Exposure publication composition", () => {
  it("remains disabled with no operator binding even on a qualified ENV003 deployment", async () => {
    const h = makeHarness({ effectiveTenant: "default" }, {
      v06DeploymentDomain: deployment,
      v06CellIngressIdentity: "guard-one",
    });
    try {
      expect(h.cp.v06OperatorExposure).toBeNull();
    } finally { await h.cp.close(); }
  });

  it("accepts an exact trusted operator binding but never publishes on startup", async () => {
    const binding = operatorBinding();
    const h = makeHarness({ effectiveTenant: "default" }, {
      v06DeploymentDomain: deployment,
      v06CellIngressIdentity: "guard-one",
      v06OperatorExposure: binding,
    });
    try {
      const publisher = h.cp.v06OperatorExposure;
      if (publisher == null) throw new Error("operator publication unexpectedly unavailable");
      expect(binding.ensureVerifiedOperatorIngress).not.toHaveBeenCalled();
      expect((h.cp.store as SqliteStore).getV06ProductRecord({
        effective_tenant: "default",
        record_kind: "exposure",
        record_id: approval.exposure_id,
      })).toBeUndefined();
      // No ready physical Service/Lease => zero operator side effect.
      expect((await publisher.publish()).state).toBe("BLOCKED");
      expect(binding.ensureVerifiedOperatorIngress).not.toHaveBeenCalled();
    } finally { await h.cp.close(); }
  });

  it("rejects foreign tenant or guard approval before exposing the operator port", () => {
    for (const mismatch of [
      { effective_tenant: "foreign" },
      { deployment_id: "foreign-deployment" },
      { approved_cell_ingress_identity: "guard-foreign" },
    ]) {
      const binding = operatorBinding(mismatch);
      expect(() => makeHarness({ effectiveTenant: "default" }, {
        v06DeploymentDomain: deployment,
        v06CellIngressIdentity: "guard-one",
        v06OperatorExposure: binding,
      })).toThrow("operator Exposure approval is not bound");
      expect(binding.ensureVerifiedOperatorIngress).not.toHaveBeenCalled();
    }
  });

  it("rejects operator publication without the trusted v0.6 deployment domain", () => {
    const binding = operatorBinding();
    expect(() => makeHarness({ effectiveTenant: "default" }, {
      v06CellIngressIdentity: "guard-one",
      v06OperatorExposure: binding,
    })).toThrow("operator Exposure approval is not bound");
    expect(binding.ensureVerifiedOperatorIngress).not.toHaveBeenCalled();
  });
});

/** C02: fake-only, zero-cloud Cell SG reconciliation boundary. */
import { describe, expect, it } from "vitest";
import { CellSecurityGroupPlanSchema } from "@ecf/contracts";
import { planCellScopedIngressReconcile } from "../src/ops.ts";

const base = {
  regionId: "ap-southeast-1",
  securityGroupId: "sg-cell",
  cellId: "cell-one",
  ownershipConfirmed: true,
  completeIngressReadback: true,
};
function plan(rules: Array<{ protocol: "tcp" | "udp" | "icmp"; portRange?: string; source: string }>) {
  return CellSecurityGroupPlanSchema.parse({
    securityGroupId: "sg-cell",
    ingressRules: rules,
    egressRules: [],
  });
}
const proxy = { protocol: "tcp" as const, portRange: "8123", source: "172.30.1.0/24" };
const own = {
  ipProtocol: "tcp", portRange: "8123/8123",
  sourceCidrIp: "172.30.1.0/24", description: "ecf-cell-proxy:cell-one",
};
const foreign = {
  ipProtocol: "tcp", portRange: "9090/9090",
  sourceCidrIp: "172.30.1.0/24", description: "another-app",
};
describe("C02 Cell SG private ingress reconciliation (no provider mutations)", () => {
  it("adds an exact private Cell port, is idempotent, and retains unrelated rules", () => {
    const expected = plan([proxy]);
    const first = planCellScopedIngressReconcile({
      ...base, plan: expected, existing: [foreign],
    });
    expect(first.marker).toBe("ecf-cell-proxy:cell-one");
    expect(first.authorize).toEqual([{
      regionId: base.regionId, securityGroupId: base.securityGroupId,
      ipProtocol: "tcp", portRange: "8123/8123",
      sourceCidrIp: "172.30.1.0/24", description: first.marker,
    }]);
    expect(first.revoke).toEqual([]);
    const stable = planCellScopedIngressReconcile({
      ...base, plan: expected, existing: [foreign, own],
    });
    expect(stable.authorize).toEqual([]);
    expect(stable.revoke).toEqual([]);
  });

  it("reconciles only this Cell's old rule and never deletes foreign/other-Cell rules", () => {
    const next = planCellScopedIngressReconcile({
      ...base, plan: plan([]),
      existing: [foreign, own, { ...own, description: "ecf-cell-proxy:other-cell" }],
    });
    expect(next.authorize).toEqual([]);
    expect(next.revoke).toHaveLength(1);
    expect(next.revoke[0]?.description).toBe("ecf-cell-proxy:cell-one");
  });

  it("refuses unknown ownership, incomplete provider readback and wrong SG identity", () => {
    for (const denied of [
      { ownershipConfirmed: false },
      { completeIngressReadback: false },
      { securityGroupId: "sg-foreign" },
      { cellId: "" },
    ]) {
      expect(() => planCellScopedIngressReconcile({
        ...base, plan: plan([proxy]), existing: [], ...denied,
      })).toThrow();
    }
    expect(() => planCellScopedIngressReconcile({
      ...base, plan: plan([]),
      existing: [{ ipProtocol: "tcp", sourceCidrIp: "10.0.0.0/24" }],
    })).toThrow(/incomplete/);
  });

  it("rejects mixed-direction and duplicate owned readback rather than issuing an unsafe revoke", () => {
    expect(() => planCellScopedIngressReconcile({
      ...base, plan: plan([]),
      existing: [{ ...own, direction: "egress" }],
    })).toThrow(/non-ingress/);
    expect(() => planCellScopedIngressReconcile({
      ...base, plan: plan([]),
      existing: [own, own],
    })).toThrow(/duplicate Cell-owned/);
  });

  it("never opens public CIDRs or internet-wide/metadata ingress, even with a valid SG owner", () => {
    for (const source of [
      "0.0.0.0/0", "0.0.0.0/1", "10.0.0.0/7",
      "172.16.0.0/11", "192.0.0.0/8", "169.254.169.254/32",
      "::/0", "not-a-cidr",
    ]) {
      expect(() => planCellScopedIngressReconcile({
        ...base, plan: plan([{ ...proxy, source }]), existing: [],
      })).toThrow(/private IPv4 CIDR/);
    }
  });

  it("refuses conflicting foreign rules, duplicate entries and invalid ports/protocols", () => {
    expect(() => planCellScopedIngressReconcile({
      ...base, plan: plan([proxy]), existing: [{ ...own, description: "foreign" }],
    })).toThrow(/foreign-owned/);
    expect(() => planCellScopedIngressReconcile({
      ...base, plan: plan([proxy, proxy]), existing: [],
    })).toThrow(/duplicate/);
    for (const portRange of ["0", "65536", "8123-90000", "9000-8123", "all"]) {
      expect(() => planCellScopedIngressReconcile({
        ...base, plan: plan([{ ...proxy, portRange }]), existing: [],
      })).toThrow(/port/);
    }
    expect(() => planCellScopedIngressReconcile({
      ...base, plan: plan([{ protocol: "icmp", source: "10.0.0.0/8" }]), existing: [],
    })).toThrow(/TCP or UDP/);
  });
});

/** C02: fake-only, zero-cloud Cell SG reconciliation boundary. */
import { describe, expect, it, vi } from "vitest";
import { CellSecurityGroupPlanSchema } from "@ecf/contracts";
import { planCellScopedIngressReconcile, reconcileCellSecurityGroupIngress } from "../src/ops.ts";
import type { AliyunClients } from "../src/client.ts";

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


describe("C02 Cell SG scoped provider execution, fake API only", () => {
  function fakeProvider(options?: {
    groups?: Array<{ securityGroupId: string }>;
    permissions?: Array<typeof own>;
    denyRead?: boolean;
    denyAuthorize?: boolean;
  }) {
    const authorize = vi.fn(async () => {
      if (options?.denyAuthorize) throw new Error("fake authorize denied");
    });
    const revoke = vi.fn(async () => {});
    const describeGroups = vi.fn(async () => ({
      securityGroups: options?.groups ?? [{ securityGroupId: "sg-cell" }],
    }));
    const describeIngress = vi.fn(async () => {
      if (options?.denyRead) throw new Error("fake read failed");
      return { permissions: options?.permissions ?? [own] };
    });
    const clients = { ecs: {
      describeSecurityGroups: describeGroups,
      describeSecurityGroupAttribute: describeIngress,
      authorizeSecurityGroup: authorize,
      revokeSecurityGroup: revoke,
    } } as unknown as AliyunClients;
    return { clients, authorize, revoke, describeGroups, describeIngress };
  }
  const input = {
    regionId: base.regionId, vpcId: "vpc-cell", deployment: "test-deploy",
    securityGroupId: base.securityGroupId, cellId: base.cellId,
  };

  it("requires deployment-owned exact SG from provider tag-filtered inventory", async () => {
    const f = fakeProvider({ groups: [{ securityGroupId: "sg-foreign" }] });
    await expect(reconcileCellSecurityGroupIngress(f.clients, {
      ...input, plan: plan([proxy]),
    })).rejects.toThrow(/not owned/);
    expect(f.describeGroups).toHaveBeenCalledWith({
      regionId: input.regionId, vpcId: input.vpcId,
      tagFilters: [
        { key: "ecf:managed", value: "true" },
        { key: "ecf:deployment", value: input.deployment },
      ],
    });
    expect(f.describeIngress).not.toHaveBeenCalled();
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.revoke).not.toHaveBeenCalled();
  });

  it("applies the private replacement and only revokes its own prior rule", async () => {
    const f = fakeProvider({ permissions: [
      own,
      { ...own, description: "unrelated", portRange: "8000/8000" },
    ] });
    const result = await reconcileCellSecurityGroupIngress(f.clients, {
      ...input, plan: plan([{ ...proxy, portRange: "8443" }]),
    });
    expect(result.authorize).toHaveLength(1);
    expect(result.revoke).toHaveLength(1);
    expect(f.authorize).toHaveBeenCalledTimes(1);
    expect(f.revoke).toHaveBeenCalledTimes(1);
    expect(result.revoke[0]?.description).toBe("ecf-cell-proxy:cell-one");
    expect(result.revoke[0]?.portRange).toBe("8123/8123");
    expect(f.describeIngress).toHaveBeenCalledWith({
      regionId: input.regionId, securityGroupId: "sg-cell", direction: "ingress",
    });
  });

  it("makes zero cloud changes on missing ingress readback or public source", async () => {
    const f = fakeProvider({ denyRead: true });
    await expect(reconcileCellSecurityGroupIngress(f.clients, {
      ...input, plan: plan([proxy]),
    })).rejects.toThrow(/fake read failed/);
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.revoke).not.toHaveBeenCalled();
    const g = fakeProvider();
    await expect(reconcileCellSecurityGroupIngress(g.clients, {
      ...input, plan: plan([{ ...proxy, source: "0.0.0.0/0" }]),
    })).rejects.toThrow(/private IPv4/);
    expect(g.authorize).not.toHaveBeenCalled();
    expect(g.revoke).not.toHaveBeenCalled();
  });

  it("never revokes the old port when replacement authorization fails", async () => {
    const f = fakeProvider({ denyAuthorize: true });
    await expect(reconcileCellSecurityGroupIngress(f.clients, {
      ...input, plan: plan([{ ...proxy, portRange: "8443" }]),
    })).rejects.toThrow(/fake authorize denied/);
    expect(f.authorize).toHaveBeenCalledTimes(1);
    expect(f.revoke).not.toHaveBeenCalled();
  });

  it("rejects an SG identity mismatch before any provider call", async () => {
    const f = fakeProvider();
    await expect(reconcileCellSecurityGroupIngress(f.clients, {
      ...input, securityGroupId: "sg-other", plan: plan([proxy]),
    })).rejects.toThrow(/pin the same SG/);
    expect(f.describeGroups).not.toHaveBeenCalled();
  });
});

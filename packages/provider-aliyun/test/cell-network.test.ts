/** C02: fake-only, zero-cloud Cell SG reconciliation boundary. */
import { describe, expect, it, vi } from "vitest";
import { CellProfileSchema, CellSecurityGroupPlanSchema, buildWorkerLaunchPlan, isCellNetworkProvider, specHash } from "@ecf/contracts";
import { NetworkTopologySchema } from "../../control-plane/src/config.ts";
import { compileCellProxyLaunchPlan, compileCellProxyLaunchPlanFromWorkerPlan, selectCellLaunchNetwork, selectCellLaunchNetworkFromWorkerPlan } from "../../control-plane/src/cell-network.ts";
import { ensureSecurityGroup, planCellScopedIngressReconcile, readCompleteIngressSecurityGroupPermissions, reconcileCellSecurityGroupIngress } from "../src/ops.ts";
import { AliyunLifecycle } from "../src/lifecycle.ts";
import { FakeEcs } from "./fakes.ts";
import { createAliyunProvider } from "../src/index.ts";
import { wrapEcsClient } from "../src/client.ts";
import type { AliyunClients, VpcClientLike } from "../src/client.ts";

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
  direction: "ingress",
};
const foreign = {
  ipProtocol: "tcp", portRange: "9090/9090",
  sourceCidrIp: "172.30.1.0/24", description: "another-app",
  direction: "ingress",
};

describe("C02 DescribeSecurityGroupAttribute SDK adapter", () => {
  class DescribeSecurityGroupAttributeRequest {
    constructor(values: Record<string, unknown>) { Object.assign(this, values); }
  }

  it("forwards the opaque page cursor and MaxResults and preserves identity/terminal metadata", async () => {
    const invoke = vi.fn(async (_request: unknown) => ({
      body: {
        regionId: "ap-southeast-1",
        securityGroupId: "sg-cell",
        nextToken: "cursor-next",
        permissions: { permission: [{
          ipProtocol: "tcp",
          portRange: "8123/8123",
          sourceCidrIp: "172.30.1.0/24",
          description: "ecf-cell-proxy:cell-one",
          direction: "ingress",
        }] },
      },
    }));
    const ecs = wrapEcsClient(
      { describeSecurityGroupAttribute: invoke } as never,
      { DescribeSecurityGroupAttributeRequest } as never,
    );
    const result = await ecs.describeSecurityGroupAttribute({
      regionId: "ap-southeast-1",
      securityGroupId: "sg-cell",
      direction: "ingress",
      nextToken: "cursor-current",
      maxResults: 500,
    });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]?.[0]).toMatchObject({
      regionId: "ap-southeast-1",
      securityGroupId: "sg-cell",
      direction: "ingress",
      nextToken: "cursor-current",
      maxResults: 500,
    });
    expect(result).toEqual({
      regionId: "ap-southeast-1",
      securityGroupId: "sg-cell",
      nextToken: "cursor-next",
      permissions: [{
        ipProtocol: "tcp",
        portRange: "8123/8123",
        sourceCidrIp: "172.30.1.0/24",
        description: "ecf-cell-proxy:cell-one",
        direction: "ingress",
      }],
    });
  });

  it("rejects paged adapter responses that omit the explicit terminal marker", async () => {
    const invoke = vi.fn(async (_request: unknown) => ({
      body: {
        regionId: "ap-southeast-1",
        securityGroupId: "sg-cell",
        permissions: { permission: [] },
      },
    }));
    const ecs = wrapEcsClient(
      { describeSecurityGroupAttribute: invoke } as never,
      { DescribeSecurityGroupAttributeRequest } as never,
    );
    await expect(ecs.describeSecurityGroupAttribute({
      regionId: "ap-southeast-1",
      securityGroupId: "sg-cell",
      direction: "ingress",
      maxResults: 500,
    })).rejects.toThrow(/NextToken marker/);
  });
});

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
    pages?: Array<Record<string, unknown>>;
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
    let pageIndex = 0;
    const describeIngress = vi.fn(async () => {
      if (options?.denyRead) throw new Error("fake read failed");
      if (options?.pages) return options.pages[pageIndex++];
      return {
        regionId: base.regionId,
        securityGroupId: base.securityGroupId,
        nextToken: "",
        permissions: options?.permissions ?? [own],
      };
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
      maxResults: 500,
    });
  });

  it("reads every ingress page before computing the mutation diff", async () => {
    const staleOwned = { ...own, portRange: "8000/8000" };
    const f = fakeProvider({ pages: [
      {
        regionId: input.regionId, securityGroupId: input.securityGroupId,
        permissions: [own], nextToken: "cursor-page-2",
      },
      {
        regionId: input.regionId, securityGroupId: input.securityGroupId,
        permissions: [staleOwned, foreign], nextToken: "",
      },
    ] });
    const result = await reconcileCellSecurityGroupIngress(f.clients, {
      ...input, plan: plan([proxy]),
    });
    expect(f.describeIngress).toHaveBeenNthCalledWith(1, {
      regionId: input.regionId, securityGroupId: input.securityGroupId,
      direction: "ingress", maxResults: 500,
    });
    expect(f.describeIngress).toHaveBeenNthCalledWith(2, {
      regionId: input.regionId, securityGroupId: input.securityGroupId,
      direction: "ingress", maxResults: 500, nextToken: "cursor-page-2",
    });
    expect(result.authorize).toEqual([]);
    expect(result.revoke).toHaveLength(1);
    expect(result.revoke[0]?.portRange).toBe("8000/8000");
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.revoke).toHaveBeenCalledTimes(1);
  });

  it("fails closed on missing/malformed page metadata, identity drift and non-ingress rules", async () => {
    const invalidPages: Array<Array<Record<string, unknown>>> = [
      [{ regionId: input.regionId, securityGroupId: input.securityGroupId, permissions: [] }],
      [{ regionId: input.regionId, securityGroupId: input.securityGroupId, permissions: [], nextToken: 42 }],
      [{ regionId: "cn-wrong", securityGroupId: input.securityGroupId, permissions: [], nextToken: "" }],
      [{ regionId: input.regionId, securityGroupId: "sg-other", permissions: [], nextToken: "" }],
      [{ regionId: input.regionId, securityGroupId: input.securityGroupId, permissions: [{ ...own, direction: "egress" }], nextToken: "" }],
      [{ regionId: input.regionId, securityGroupId: input.securityGroupId, permissions: [{ direction: "ingress" }], nextToken: "" }],
      [{ regionId: input.regionId, securityGroupId: input.securityGroupId, nextToken: "" }],
      [
        { regionId: input.regionId, securityGroupId: input.securityGroupId, permissions: [], nextToken: "cursor-repeat" },
        { regionId: input.regionId, securityGroupId: input.securityGroupId, permissions: [], nextToken: "cursor-repeat" },
      ],
      [{ regionId: input.regionId, securityGroupId: input.securityGroupId, permissions: [], nextToken: "   " }],
      [{ regionId: input.regionId, securityGroupId: input.securityGroupId, permissions: [], nextToken: "x".repeat(4097) }],
    ];
    for (const pages of invalidPages) {
      const f = fakeProvider({ pages });
      await expect(reconcileCellSecurityGroupIngress(f.clients, {
        ...input, plan: plan([proxy]),
      })).rejects.toThrow();
      expect(f.authorize).not.toHaveBeenCalled();
      expect(f.revoke).not.toHaveBeenCalled();
    }
  });


  it("rejects a multi-token pagination cycle before any mutation", async () => {
    const f = fakeProvider({ pages: [
      { regionId: input.regionId, securityGroupId: input.securityGroupId, permissions: [], nextToken: "cursor-a" },
      { regionId: input.regionId, securityGroupId: input.securityGroupId, permissions: [], nextToken: "cursor-b" },
      { regionId: input.regionId, securityGroupId: input.securityGroupId, permissions: [], nextToken: "cursor-a" },
    ] });
    await expect(reconcileCellSecurityGroupIngress(f.clients, {
      ...input, plan: plan([proxy]),
    })).rejects.toThrow(/repeated pagination token/);
    expect(f.describeIngress).toHaveBeenCalledTimes(3);
    expect(f.authorize).not.toHaveBeenCalled();
    expect(f.revoke).not.toHaveBeenCalled();
  });

  it("fails closed when the page or rule budget is exhausted", async () => {
    const overBudget = fakeProvider({ pages: [{
      regionId: input.regionId, securityGroupId: input.securityGroupId,
      permissions: Array.from({ length: 10_001 }, () => own), nextToken: "",
    }] });
    await expect(reconcileCellSecurityGroupIngress(overBudget.clients, {
      ...input, plan: plan([proxy]),
    })).rejects.toThrow(/rule budget/);
    expect(overBudget.authorize).not.toHaveBeenCalled();
    expect(overBudget.revoke).not.toHaveBeenCalled();

    const pages = Array.from({ length: 20 }, (_, i) => ({
      regionId: input.regionId, securityGroupId: input.securityGroupId,
      permissions: [], nextToken: `cursor-${i + 1}`,
    }));
    const pageBudget = fakeProvider({ pages });
    await expect(reconcileCellSecurityGroupIngress(pageBudget.clients, {
      ...input, plan: plan([proxy]),
    })).rejects.toThrow(/page budget/);
    expect(pageBudget.describeIngress).toHaveBeenCalledTimes(20);
    expect(pageBudget.authorize).not.toHaveBeenCalled();
    expect(pageBudget.revoke).not.toHaveBeenCalled();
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

 
describe("C02 canonical Cell VM network identity (fake only)", () => {
  const image = `registry.internal/agent@sha256:${"a".repeat(64)}`;
  function cell(overrides: {
    provider?: "aliyun" | "tencent";
    region?: string;
    zone?: string;
    vpcId?: string | null;
    egressClass?: "none" | "internal" | "registries" | "internet";
    publicIp?: boolean;
  } = {}) {
    return CellProfileSchema.parse({
      cellId: "cell-1", provider: overrides.provider ?? "aliyun",
      topology: {
        region: overrides.region ?? "cn-beijing",
        zone: overrides.zone ?? "cn-beijing-a",
        vpcId: overrides.vpcId === undefined ? "vpc-c" : overrides.vpcId,
        vSwitchId: "vsw-c", securityGroupId: "sg-c",
        egressClass: overrides.egressClass ?? "registries",
        publicIp: overrides.publicIp ?? false,
      },
      workers: { imageRef: image },
      runtime: {
        grpcEndpoint: "cp.cell.internal:8787",
        agentImageRef: image,
        agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
      },
    });
  }
  function request(override: Partial<Parameters<typeof selectCellLaunchNetwork>[0]> = {}) {
    return {
      cell: cell(), provider: "aliyun", region: "cn-beijing", zone: "cn-beijing-a",
      requestedEgressClass: "registries" as const,
      legacyNetwork: NetworkTopologySchema.parse({}),
      ...override,
    };
  }

  it("pins region, vSwitch, VPC, SG, egress and per-Cell revision, without mutating the input", () => {
    const base = request();
    const output = selectCellLaunchNetwork(base);
    expect(output.cellId).toBe("cell-1");
    expect(output.configRevision).toMatch(/^[0-9a-f]{64}$/);
    expect(output.network).toEqual({
      public_ip: false, vpc_id: "vpc-c", subnet_id: "vsw-c",
      security_group_id: "sg-c", egress_class: "registries", egress_gateway: null,
    });
    expect(Object.isFrozen(output.network)).toBe(true);
    expect(selectCellLaunchNetwork(base)).toEqual(output);
  });

  it("rejects placement drift and missing explicit Cell network identity", () => {
    for (const bad of [
      { provider: "tencent" }, { region: "cn-shanghai" }, { zone: "cn-beijing-b" },
    ]) {
      expect(() => selectCellLaunchNetwork(request(bad))).toThrow();
    }
    expect(() => selectCellLaunchNetwork(request({
      cell: cell({ vpcId: null }),
    }))).toThrow(/explicit VPC/);
    expect(() => selectCellLaunchNetwork(request({
      cell: cell({ zone: "" }),
    }))).toThrow();
  });

  it("refuses legacy network drift or egress widening", () => {
    const mismatches = [
      { vpcId: "vpc-foreign" },
      { subnetByZone: { "cn-beijing-a": "vsw-foreign" } },
      { securityGroupByRegion: { "cn-beijing": "sg-foreign" } },
      { egressGateway: "http://old-gateway:3128" },
      { publicIp: true },
    ];
    for (const old of mismatches) {
      expect(() => selectCellLaunchNetwork(request({
        legacyNetwork: NetworkTopologySchema.parse(old),
      }))).toThrow(/conflicts/);
    }
    expect(() => selectCellLaunchNetwork(request({
      requestedEgressClass: "internet",
    }))).toThrow(/egress class/);
    expect(() => CellProfileSchema.parse({
      ...cell(), topology: { ...cell().topology, publicIp: true, egressClass: "none" },
    })).toThrow();
  });
});

describe("C02 canonical private proxy consumer (fake-only, zero cloud API)", () => {
  const image = `registry.internal/agent@sha256:${"a".repeat(64)}`;
  const profile = (proxies?: unknown, egressClass = "registries") => CellProfileSchema.parse({
    cellId: "cell-proxy-one", provider: "aliyun",
    topology: {
      region: "cn-beijing", zone: "cn-beijing-a", vpcId: "vpc-c",
      vSwitchId: "vsw-c", securityGroupId: "sg-c",
      egressClass, publicIp: false,
    },
    workers: { imageRef: image },
    runtime: {
      grpcEndpoint: "cp.cell.internal:8787", agentImageRef: image,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
    ...(proxies === undefined ? {} : { proxies }),
  });
  const endpoint = (port: number, purpose: "http" | "https" = "http") => ({
    id: `proxy-${port}`, purpose,
    listenHost: "10.12.1.7", listenPort: port,
    workerProxyUrl: `http://10.12.1.7:${port}/`,
    allowedCidrs: ["10.12.0.0/16"], readiness: { path: "/health", intervalSeconds: 3 },
  });
  const select = (cell: ReturnType<typeof profile>) => selectCellLaunchNetwork({
    cell, provider: "aliyun", region: "cn-beijing", zone: "cn-beijing-a",
    requestedEgressClass: "registries", legacyNetwork: NetworkTopologySchema.parse({}),
  });

  it("keeps old no-proxy Cell selection without proxyPlan", () => {
    const base = select(profile());
    expect(base.proxyPlan).toBeUndefined();
    expect(compileCellProxyLaunchPlan(profile())).toBeNull();
  });

  it("derives listeners, worker env, bounded SG ingress/egress and readiness from a new configured port", () => {
    const first = select(profile([endpoint(3128)]));
    expect(first.proxyPlan?.listeners[0]).toEqual({
      id: "proxy-3128", purpose: "http", host: "10.12.1.7", port: 3128,
      allowedCidrs: ["10.12.0.0/16"], readiness: { path: "/health", intervalSeconds: 3 },
    });
    expect(first.proxyPlan?.workerEnv).toEqual({ HTTP_PROXY: "http://10.12.1.7:3128/" });
    expect(first.proxyPlan?.sgPlan.securityGroupId).toBe("sg-c");
    expect(first.proxyPlan?.sgPlan.ingressRules).toEqual([{
      protocol: "tcp", portRange: "3128", source: "10.12.0.0/16",
      description: "ecf-cell-proxy:cell-proxy-one",
    }]);
    expect(first.proxyPlan?.sgPlan.egressRules).toEqual([{
      protocol: "tcp", portRange: "3128", source: "10.12.1.7/32",
      description: "ecf-cell-proxy:cell-proxy-one",
    }]);
    expect(Object.isFrozen(first.proxyPlan)).toBe(true);
    expect(Object.isFrozen(first.proxyPlan?.listeners[0])).toBe(true);
    expect(Object.isFrozen(first.proxyPlan?.sgPlan.ingressRules)).toBe(true);
    const second = select(profile([endpoint(4999), endpoint(5999, "https")]));
    expect(second.configRevision).not.toBe(first.configRevision);
    expect(second.proxyPlan?.listeners.map((p) => p.port)).toEqual([4999, 5999]);
    expect(second.proxyPlan?.workerEnv).toEqual({
      HTTP_PROXY: "http://10.12.1.7:4999/",
      HTTPS_PROXY: "http://10.12.1.7:5999/",
    });
    expect(second.proxyPlan?.sgPlan.ingressRules).toHaveLength(2);
  });

  it("denies public/wildcard CIDRs, ineligible egress and missing SG before any cloud effect", () => {
    for (const invalid of [
      { ...endpoint(3128), allowedCidrs: ["0.0.0.0/0"] },
      { ...endpoint(3128), allowedCidrs: ["8.8.8.8/32"] },
      { ...endpoint(3128), listenHost: "0.0.0.0", workerProxyUrl: "http://0.0.0.0:3128/" },
    ]) {
      expect(() => profile([invalid])).toThrow();
    }
    for (const klass of ["none", "internal"]) {
      expect(() => profile([endpoint(3128)], klass)).toThrow();
    }
    const missingSg = profile();
    expect(() => compileCellProxyLaunchPlan({
      ...missingSg,
      proxies: [endpoint(3128)],
      topology: { ...missingSg.topology, securityGroupId: null },
    } as typeof missingSg)).toThrow();
  });
});


describe("C02 immutable WorkerLaunchPlan consumer", () => {
  const image = `registry.internal/agent@sha256:${"a".repeat(64)}`;
  const endpoint = {
    id: "proxy-3128", purpose: "http" as const,
    listenHost: "10.12.1.7", listenPort: 3128,
    workerProxyUrl: "http://10.12.1.7:3128/",
    allowedCidrs: ["10.12.0.0/16"],
    readiness: { path: "/health", intervalSeconds: 3 },
  };
  const profile = () => CellProfileSchema.parse({
    cellId: "cell-plan-one", provider: "aliyun",
    topology: {
      region: "cn-beijing", zone: "cn-beijing-a", vpcId: "vpc-c",
      vSwitchId: "vsw-c", securityGroupId: "sg-c",
      egressClass: "registries", publicIp: false,
    },
    workers: { imageRef: image },
    runtime: {
      grpcEndpoint: "cp.cell.internal:8787", agentImageRef: image,
      agentSecretRef: { kind: "env", ref: "ECF_AGENT_SECRET" },
    },
    proxies: [endpoint],
  });

  it("compiles listener, worker env and SG intent from the exact lease-bound snapshot", () => {
    const plan = buildWorkerLaunchPlan({ profile: profile(), leaseId: "lease-plan-1" });
    const compiled = compileCellProxyLaunchPlanFromWorkerPlan(plan, "lease-plan-1");
    expect(compiled?.listeners[0]).toMatchObject({ id: "proxy-3128", host: "10.12.1.7", port: 3128 });
    expect(compiled?.workerEnv).toEqual({ HTTP_PROXY: "http://10.12.1.7:3128/" });
    expect(compiled?.sgPlan).toMatchObject({
      securityGroupId: "sg-c",
      ingressRules: [{ protocol: "tcp", portRange: "3128", source: "10.12.0.0/16" }],
      egressRules: [{ protocol: "tcp", portRange: "3128", source: "10.12.1.7/32" }],
    });
    const selected = selectCellLaunchNetworkFromWorkerPlan({
      plan, leaseId: "lease-plan-1", provider: "aliyun", region: "cn-beijing",
      zone: "cn-beijing-a", requestedEgressClass: "registries",
      legacyNetwork: NetworkTopologySchema.parse({}),
    });
    expect(selected.network.security_group_id).toBe("sg-c");
    expect(selected.configRevision).toBe(plan.configRevision);
    expect(selected.proxyPlan?.workerEnv).toEqual(compiled?.workerEnv);
  });

  it("rejects a plan with an invalid digest, wrong lease or proxy env mismatch", () => {
    const plan = buildWorkerLaunchPlan({ profile: profile(), leaseId: "lease-plan-1" });
    expect(() => compileCellProxyLaunchPlanFromWorkerPlan({ ...plan, planRevision: "0".repeat(64) }, "lease-plan-1")).toThrow(/digest/);
    expect(() => compileCellProxyLaunchPlanFromWorkerPlan(plan, "lease-other")).toThrow(/lease identity/);
    const { planRevision: _revision, ...content } = plan;
    const tamperedContent = { ...content, env: { ...content.env, HTTP_PROXY: "http://attacker.invalid:3128/" } };
    const tampered = { ...tamperedContent, planRevision: specHash(tamperedContent) };
    expect(() => compileCellProxyLaunchPlanFromWorkerPlan(tampered, "lease-plan-1")).toThrow(/environment/);
  });
});

describe("C02 Aliyun optional CellNetworkProvider capability (fake API only)", () => {
  const input = {
    regionId: "cn-beijing", vpcId: "vpc-c", deployment: "test-deploy",
    securityGroupId: "sg-c", cellId: "cell-one",
    plan: CellSecurityGroupPlanSchema.parse({ securityGroupId: "sg-c", ingressRules: [], egressRules: [] }),
  };

  it("exposes the typed capability and delegates to the complete-readback reconciler", async () => {
    const authorize = vi.fn(async () => {});
    const revoke = vi.fn(async () => {});
    const clients = { ecs: {
      describeSecurityGroups: vi.fn(async () => ({ securityGroups: [{ securityGroupId: "sg-c" }] })),
      describeSecurityGroupAttribute: vi.fn(async () => ({
        regionId: "cn-beijing", securityGroupId: "sg-c", nextToken: "", permissions: [],
      })),
      authorizeSecurityGroup: authorize,
      revokeSecurityGroup: revoke,
    } } as unknown as AliyunClients;
    const clientFactory = vi.fn(async () => clients);
    const provider = createAliyunProvider({ deployment: "test-deploy", clientFactory: clientFactory as never });
    expect(isCellNetworkProvider(provider)).toBe(true);
    const diff = await provider.reconcileCellSecurityGroupIngress(input);
    expect(clientFactory).toHaveBeenCalledWith("cn-beijing");
    expect(diff).toMatchObject({ marker: "ecf-cell-proxy:cell-one", authorize: [], revoke: [] });
    expect(authorize).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("fails closed on repeated page tokens with zero SG mutations", async () => {
    const authorize = vi.fn(async () => {});
    const revoke = vi.fn(async () => {});
    let page = 0;
    const clients = { ecs: {
      describeSecurityGroups: vi.fn(async () => ({ securityGroups: [{ securityGroupId: "sg-c" }] })),
      describeSecurityGroupAttribute: vi.fn(async () => {
        page += 1;
        return {
          regionId: "cn-beijing", securityGroupId: "sg-c",
          nextToken: "repeated-token", permissions: [],
        };
      }),
      authorizeSecurityGroup: authorize,
      revokeSecurityGroup: revoke,
    } } as unknown as AliyunClients;
    const provider = createAliyunProvider({ deployment: "test-deploy", clientFactory: (async () => clients) as never });
    await expect(provider.reconcileCellSecurityGroupIngress(input)).rejects.toThrow(/repeated pagination token/);
    expect(page).toBe(2);
    expect(authorize).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("rejects a deployment mismatch before calling the provider client", async () => {
    const clientFactory = vi.fn(async () => { throw new Error("must not be called"); });
    const provider = createAliyunProvider({ deployment: "other-deploy", clientFactory: clientFactory as never });
    await expect(provider.reconcileCellSecurityGroupIngress(input)).rejects.toThrow(/deployment does not match/);
    expect(clientFactory).not.toHaveBeenCalled();
  });
});


describe("C02R2 shared complete ingress readback", () => {
  const regionId = "cn-test";
  const securityGroupId = "sg-readback";
  const operationId = "bg-0123456789abcdef01234567-g1";
  const staleSshRule = {
    ipProtocol: "tcp",
    portRange: "22/22",
    sourceCidrIp: "5.6.7.8/32",
    description: "ecf break-glass",
    direction: "ingress",
  };
  const requestedSshRule = {
    ipProtocol: "tcp",
    portRange: "35217/35217",
    sourceCidrIp: "1.2.3.4/32",
    description: "ecf break-glass",
    direction: "ingress",
  };
  const page = (nextToken: string, permissions: unknown[] = []) => ({
    regionId,
    securityGroupId,
    nextToken,
    permissions,
  });

  function incompleteReadEcs() {
    let call = 0;
    return new FakeEcs()
      .on("describeSecurityGroupAttribute", () => {
        call += 1;
        if (call === 1) return page("cursor-2", [staleSshRule]);
        // An own undefined marker deliberately models a provider response
        // which omitted the required explicit terminal-page proof.
        return { regionId, securityGroupId, nextToken: undefined, permissions: [requestedSshRule] };
      })
      .on("describeSecurityGroups", () => ({
        securityGroups: [{ securityGroupId, securityGroupName: "ecf-worker" }],
      }))
      .on("describeInstances", () => ({
        instances: [{
          instanceId: "i-readback",
          status: "Running",
          publicIpAddress: null,
          securityGroupIds: [securityGroupId],
          lockReasons: [],
          tags: {},
        }],
      }))
      .on("authorizeSecurityGroup", () => undefined)
      .on("revokeSecurityGroup", () => undefined);
  }

  function fakeVpc() {
    return {
      createVSwitch: vi.fn(async () => ({ vSwitchId: "vsw-readback" })),
      allocateEipAddress: vi.fn(async () => ({ allocationId: "eip-readback", eipAddress: "203.0.113.20" })),
      describeEipAddresses: vi.fn(async () => ({ eips: [] })),
      associateEipAddress: vi.fn(async () => undefined),
      unassociateEipAddress: vi.fn(async () => undefined),
      releaseEipAddress: vi.fn(async () => undefined),
    } as unknown as VpcClientLike & {
      allocateEipAddress: ReturnType<typeof vi.fn>;
      describeEipAddresses: ReturnType<typeof vi.fn>;
      associateEipAddress: ReturnType<typeof vi.fn>;
      unassociateEipAddress: ReturnType<typeof vi.fn>;
      releaseEipAddress: ReturnType<typeof vi.fn>;
    };
  }

  it("reads every page with a bounded cursor and requires the explicit empty terminal marker", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const ecs = new FakeEcs().on("describeSecurityGroupAttribute", (params) => {
      calls.push(params);
      if (params.nextToken === undefined) return page("cursor-2", [staleSshRule]);
      return page("", [requestedSshRule]);
    });
    const permissions = await readCompleteIngressSecurityGroupPermissions(
      { ecs, vpc: {} as VpcClientLike },
      { regionId, securityGroupId },
    );
    expect(permissions).toHaveLength(2);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ regionId, securityGroupId, direction: "ingress", maxResults: 500 });
    expect(calls[1]).toMatchObject({ regionId, securityGroupId, direction: "ingress", maxResults: 500, nextToken: "cursor-2" });
  });

  it("fails closed on missing terminal metadata, wrong identity and malformed rules", async () => {
    const missingMarker = new FakeEcs().on("describeSecurityGroupAttribute", () => ({
      regionId, securityGroupId, nextToken: undefined, permissions: [],
    }));
    await expect(readCompleteIngressSecurityGroupPermissions(
      { ecs: missingMarker, vpc: {} as VpcClientLike }, { regionId, securityGroupId },
    )).rejects.toThrow(/terminal metadata/);

    const wrongIdentity = new FakeEcs().on("describeSecurityGroupAttribute", () => ({
      ...page("", []), securityGroupId: "sg-other",
    }));
    await expect(readCompleteIngressSecurityGroupPermissions(
      { ecs: wrongIdentity, vpc: {} as VpcClientLike }, { regionId, securityGroupId },
    )).rejects.toThrow(/identity/);

    const malformedRule = new FakeEcs().on("describeSecurityGroupAttribute", () => page("", [{
      ipProtocol: "tcp", portRange: "22/22", direction: "egress",
    }]));
    await expect(readCompleteIngressSecurityGroupPermissions(
      { ecs: malformedRule, vpc: {} as VpcClientLike }, { regionId, securityGroupId },
    )).rejects.toThrow(/malformed or non-ingress/);
  });

  it("fails closed on cyclic cursors, provider errors and page/rule budget exhaustion", async () => {
    let cycleCall = 0;
    const cyclic = new FakeEcs().on("describeSecurityGroupAttribute", () => {
      cycleCall += 1;
      return page("same-cursor", []);
    });
    await expect(readCompleteIngressSecurityGroupPermissions(
      { ecs: cyclic, vpc: {} as VpcClientLike }, { regionId, securityGroupId },
    )).rejects.toThrow(/repeated pagination token/);
    expect(cycleCall).toBe(2);

    const providerFailure = new FakeEcs().on("describeSecurityGroupAttribute", () => {
      throw new Error("provider unavailable");
    });
    await expect(readCompleteIngressSecurityGroupPermissions(
      { ecs: providerFailure, vpc: {} as VpcClientLike }, { regionId, securityGroupId },
    )).rejects.toThrow(/provider unavailable/);

    let pageIndex = 0;
    const overPageBudget = new FakeEcs().on("describeSecurityGroupAttribute", () => {
      pageIndex += 1;
      return page(`cursor-${pageIndex}`, []);
    });
    await expect(readCompleteIngressSecurityGroupPermissions(
      { ecs: overPageBudget, vpc: {} as VpcClientLike }, { regionId, securityGroupId },
    )).rejects.toThrow(/page budget/);
    expect(pageIndex).toBe(20);

    const overRuleBudget = new FakeEcs().on("describeSecurityGroupAttribute", () =>
      page("", Array.from({ length: 10_001 }, () => staleSshRule)));
    await expect(readCompleteIngressSecurityGroupPermissions(
      { ecs: overRuleBudget, vpc: {} as VpcClientLike }, { regionId, securityGroupId },
    )).rejects.toThrow(/rule budget/);
  });

  it("ensureSecurityGroup performs no authorize/revoke until all ingress pages are proven complete", async () => {
    const ecs = incompleteReadEcs();
    await expect(ensureSecurityGroup(
      { ecs, vpc: {} as VpcClientLike }, regionId, "vpc-readback",
      { deployment: "test-deploy", breakGlassIp: "1.2.3.4" },
    )).rejects.toThrow(/terminal metadata/);
    expect(ecs.countCalls("describeSecurityGroupAttribute")).toBe(2);
    expect(ecs.countCalls("authorizeSecurityGroup")).toBe(0);
    expect(ecs.countCalls("revokeSecurityGroup")).toBe(0);
  });

  it("openSsh performs no SG or EIP mutation when ingress pagination is incomplete", async () => {
    const ecs = incompleteReadEcs();
    const vpc = fakeVpc();
    const lifecycle = new AliyunLifecycle({
      clientFactory: async () => ({ ecs, vpc }),
      deployment: "test-deploy",
      defaultRegion: regionId,
    });
    await expect(lifecycle.openSsh({
      region: regionId, instanceId: "i-readback", port: 35217,
      sourceCidr: "1.2.3.4/32", operationId,
    })).rejects.toThrow(/terminal metadata/);
    expect(ecs.countCalls("authorizeSecurityGroup")).toBe(0);
    expect(ecs.countCalls("revokeSecurityGroup")).toBe(0);
    expect(vpc.allocateEipAddress).not.toHaveBeenCalled();
    expect(vpc.associateEipAddress).not.toHaveBeenCalled();
  });

  it("openSsh does not resume a recorded EIP before complete ingress readback", async () => {
    const ecs = incompleteReadEcs();
    const vpc = fakeVpc();
    vpc.describeEipAddresses.mockResolvedValue({ eips: [{
      allocationId: "eip-readback", ipAddress: "203.0.113.20",
      name: `ecf-ssh-${operationId}`, status: "Available", instanceId: null,
      tags: { "ecf:managed": "true", "ecf:breakglass-op": operationId },
    }] });
    const lifecycle = new AliyunLifecycle({
      clientFactory: async () => ({ ecs, vpc }), deployment: "test-deploy", defaultRegion: regionId,
    });
    await expect(lifecycle.openSsh({
      region: regionId, instanceId: "i-readback", port: 35217,
      sourceCidr: "1.2.3.4/32", operationId, allocationId: "eip-readback",
    })).rejects.toThrow(/terminal metadata/);
    expect(ecs.countCalls("describeSecurityGroupAttribute")).toBe(2);
    expect(ecs.countCalls("authorizeSecurityGroup")).toBe(0);
    expect(ecs.countCalls("revokeSecurityGroup")).toBe(0);
    expect(vpc.describeEipAddresses).not.toHaveBeenCalled();
    expect(vpc.allocateEipAddress).not.toHaveBeenCalled();
    expect(vpc.associateEipAddress).not.toHaveBeenCalled();
  });

  it("closeSsh performs no SG or EIP mutation when ingress pagination is incomplete", async () => {
    const ecs = incompleteReadEcs();
    const vpc = fakeVpc();
    const lifecycle = new AliyunLifecycle({
      clientFactory: async () => ({ ecs, vpc }),
      deployment: "test-deploy",
      defaultRegion: regionId,
    });
    await expect(lifecycle.closeSsh({
      region: regionId, instanceId: "i-readback", port: 35217, operationId,
      allocationId: "eip-readback", providerIdentity: `ecf-ssh-${operationId}`,
    })).rejects.toThrow(/terminal metadata/);
    expect(ecs.countCalls("revokeSecurityGroup")).toBe(0);
    expect(vpc.describeEipAddresses).not.toHaveBeenCalled();
    expect(vpc.unassociateEipAddress).not.toHaveBeenCalled();
    expect(vpc.releaseEipAddress).not.toHaveBeenCalled();
  });

  it("closeSsh fails closed when the instance security group cannot be observed", async () => {
    const ecs = new FakeEcs().on("describeInstances", () => ({ instances: [] }));
    const vpc = fakeVpc();
    const lifecycle = new AliyunLifecycle({
      clientFactory: async () => ({ ecs, vpc }), deployment: "test-deploy", defaultRegion: regionId,
    });
    await expect(lifecycle.closeSsh({
      region: regionId, instanceId: "i-readback", port: 35217, operationId, allocationId: "eip-readback",
    })).rejects.toThrow(/安全组不可观察/);
    expect(ecs.countCalls("revokeSecurityGroup")).toBe(0);
    expect(vpc.describeEipAddresses).not.toHaveBeenCalled();
    expect(vpc.unassociateEipAddress).not.toHaveBeenCalled();
    expect(vpc.releaseEipAddress).not.toHaveBeenCalled();
  });

  it("FakeEcs normalizes only legacy single-page fixtures and preserves explicit malformed markers", async () => {
    const legacy = new FakeEcs().on("describeSecurityGroupAttribute", () => ({
      permissions: [{ ipProtocol: "tcp", portRange: "22/22" }],
    }));
    await expect(legacy.describeSecurityGroupAttribute({
      regionId, securityGroupId, direction: "ingress", maxResults: 500,
    })).resolves.toMatchObject({
      regionId, securityGroupId, nextToken: "",
      permissions: [{ direction: "ingress" }],
    });

    const malformed = new FakeEcs().on("describeSecurityGroupAttribute", () => ({
      regionId, securityGroupId, nextToken: undefined, permissions: [],
    }));
    await expect(malformed.describeSecurityGroupAttribute({
      regionId, securityGroupId, direction: "ingress", maxResults: 500,
    })).resolves.toMatchObject({ nextToken: undefined });

    for (const metadata of [{ regionId: null }, { securityGroupId: null }, { permissions: [{ direction: "egress" }] }]) {
      const response = { permissions: [], ...metadata };
      const invalid = new FakeEcs().on("describeSecurityGroupAttribute", () => response);
      expect(await invalid.describeSecurityGroupAttribute({
        regionId, securityGroupId, direction: "ingress", maxResults: 500,
      })).toBe(response);
    }
  });
});

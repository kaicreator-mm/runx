/**
 * Break-glass SSH (§10.1) on the aliyun lifecycle: SG rule for the derived
 * high port from one source CIDR + temporary EIP when the instance has no
 * public address; closeSsh revokes the rule and releases the EIP (D001: with
 * deterministic identity + positive ownership proof).
 */
import { describe, expect, it } from "vitest";
import { AliyunLifecycle } from "../src/lifecycle.ts";
import { FakeEcs } from "./fakes.ts";
import type { AliyunClients, EipAddressItem, VpcClientLike } from "../src/client.ts";

const OPERATION_ID = "bg-0123456789abcdef01234567-g1";

const INSTANCE = {
  instanceId: "i-1",
  status: "Running",
  publicIpAddress: null,
  securityGroupIds: ["sg-1"],
  lockReasons: [],
  tags: {},
};

/** VPC fake with a small in-memory EIP registry (D001 semantics). */
function eipVpc(eips: EipAddressItem[] = []): VpcClientLike & { calls: { method: string; params: any }[]; store: EipAddressItem[] } {
  const calls: { method: string; params: any }[] = [];
  const store = eips;
  const vpc: VpcClientLike = {
    createVSwitch: async () => ({ vSwitchId: "vsw-1" }),
    allocateEipAddress: async (p) => {
      calls.push({ method: "allocateEipAddress", params: p });
      const item: EipAddressItem = {
        allocationId: `eip-alloc-${store.length + 1}`,
        ipAddress: `203.0.113.${store.length + 7}`,
        name: p.name ?? null,
        status: "Available",
        instanceId: null,
        // The cloud keeps the tags supplied at allocation (P1-05 ownership proof).
        tags: Object.fromEntries((p.tags ?? []).map((t) => [t.key, t.value])),
      };
      store.push(item);
      return { allocationId: item.allocationId, eipAddress: item.ipAddress as string };
    },
    describeEipAddresses: async (p) => {
      calls.push({ method: "describeEipAddresses", params: p });
      let found = store;
      if (p.allocationId) found = found.filter((e) => e.allocationId === p.allocationId);
      if (p.eipName) found = found.filter((e) => e.name === p.eipName);
      if (p.associatedInstanceId) found = found.filter((e) => e.instanceId === p.associatedInstanceId);
      return { eips: found };
    },
    associateEipAddress: async (p) => {
      calls.push({ method: "associateEipAddress", params: p });
      const item = store.find((e) => e.allocationId === p.allocationId);
      if (item) item.instanceId = p.instanceId;
    },
    unassociateEipAddress: async (p) => {
      calls.push({ method: "unassociateEipAddress", params: p });
      const item = store.find((e) => e.allocationId === p.allocationId);
      if (item && item.instanceId === p.instanceId) item.instanceId = null;
    },
    releaseEipAddress: async (p) => {
      calls.push({ method: "releaseEipAddress", params: p });
      const i = store.findIndex((e) => e.allocationId === p.allocationId);
      if (i >= 0) store.splice(i, 1);
    },
  };
  return Object.assign(vpc, { calls, store });
}

function makeLifecycle(ecs: FakeEcs, vpc: VpcClientLike): AliyunLifecycle {
  const clients: AliyunClients = { ecs, vpc };
  return new AliyunLifecycle({
    clientFactory: async () => clients,
    deployment: "test-deploy",
    defaultRegion: "cn-test",
  });
}

describe("aliyun break-glass SSH", () => {
  it("openSsh authorizes the derived port and attaches a temporary EIP", async () => {
    const ecs = new FakeEcs()
      .on("describeInstances", () => ({ instances: [INSTANCE] }))
      .on("describeSecurityGroupAttribute", () => ({ permissions: [] }))
      .on("authorizeSecurityGroup", () => undefined);
    const vpc = eipVpc();
    const lc = makeLifecycle(ecs, vpc);

    const r = await lc.openSsh({ region: "cn-test", instanceId: "i-1", port: 35217, sourceCidr: "1.2.3.4/32", operationId: OPERATION_ID });
    expect(r).toMatchObject({ publicIp: "203.0.113.7", eipAttached: true });
    expect(r.allocationId).toBe("eip-alloc-1");
    expect(r.providerIdentity).toBe(`ecf-ssh-${OPERATION_ID}`);

    const rule = ecs.callsTo("authorizeSecurityGroup")[0];
    expect(rule).toMatchObject({ ipProtocol: "tcp", portRange: "35217/35217", sourceCidrIp: "1.2.3.4/32", securityGroupId: "sg-1" });
    expect(vpc.calls.find((c) => c.method === "associateEipAddress")?.params).toMatchObject({ instanceId: "i-1", allocationId: "eip-alloc-1" });
  });

  it("openSsh is idempotent (existing rule → no duplicate authorize) and reuses the instance public IP", async () => {
    const ecs = new FakeEcs()
      .on("describeInstances", () => ({ instances: [{ ...INSTANCE, publicIpAddress: "198.51.100.2" }] }))
      .on("describeSecurityGroupAttribute", () => ({
        permissions: [{ portRange: "35217/35217", ipProtocol: "tcp", sourceCidrIp: "1.2.3.4/32", description: "ecf break-glass" }],
      }));
    const vpc = eipVpc();
    const lc = makeLifecycle(ecs, vpc);

    const r = await lc.openSsh({ region: "cn-test", instanceId: "i-1", port: 35217, sourceCidr: "1.2.3.4/32", operationId: OPERATION_ID });
    expect(r).toMatchObject({ publicIp: "198.51.100.2", eipAttached: false, allocationId: null });
    expect(ecs.countCalls("authorizeSecurityGroup")).toBe(0);
    expect(vpc.calls).toHaveLength(0);
  });

  it("closeSsh revokes only OUR rule on that port and releases the attached EIP", async () => {
    const ecs = new FakeEcs()
      .on("describeInstances", () => ({ instances: [INSTANCE] }))
      .on("describeSecurityGroupAttribute", () => ({
        permissions: [
          { portRange: "35217/35217", ipProtocol: "tcp", sourceCidrIp: "1.2.3.4/32", description: "ecf break-glass" },
          { portRange: "35217/35217", ipProtocol: "tcp", sourceCidrIp: "5.6.7.8/32", description: "someone else" },
          { portRange: "22/22", ipProtocol: "tcp", sourceCidrIp: "0.0.0.0/0", description: "ecf break-glass" },
        ],
      }))
      .on("revokeSecurityGroup", () => undefined);
    const vpc = eipVpc();
    const lc = makeLifecycle(ecs, vpc);
    const opened = await lc.openSsh({ region: "cn-test", instanceId: "i-1", port: 35217, sourceCidr: "1.2.3.4/32", operationId: OPERATION_ID });

    const closed = await lc.closeSsh({
      region: "cn-test",
      instanceId: "i-1",
      port: 35217,
      operationId: OPERATION_ID,
      allocationId: opened.allocationId,
      providerIdentity: opened.providerIdentity,
    });
    expect(closed.outcome).toBe("released");
    const revokes = ecs.callsTo("revokeSecurityGroup");
    expect(revokes).toHaveLength(1);
    expect(revokes[0]).toMatchObject({ portRange: "35217/35217", sourceCidrIp: "1.2.3.4/32" });
    expect(vpc.calls.find((c) => c.method === "unassociateEipAddress")?.params).toMatchObject({ allocationId: "eip-alloc-1" });
    expect(vpc.calls.find((c) => c.method === "releaseEipAddress")?.params).toMatchObject({ allocationId: "eip-alloc-1" });
  });
});

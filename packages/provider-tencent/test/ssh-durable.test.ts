/**
 * D001 (#34) durable break-glass EIP semantics on the tencent lifecycle:
 * deterministic ClientToken/AddressName identity, rediscovery after restart
 * and ambiguous allocate responses, positive-ownership destructive cleanup,
 * already-gone convergence, retryable release failures, identity-conflict
 * fail-closed. All against a fake CvmClientLike — no real API calls, no
 * credentials (CONVENTIONS 7).
 */
import { describe, expect, it } from "vitest";
import { breakGlassAddressIdentity, TencentLifecycle } from "../src/lifecycle.ts";
import type { CvmAddress, CvmClientLike } from "../src/client.ts";

const OP = "bg-0123456789abcdef01234567-g1";
const OPEN = { region: "ap-test", instanceId: "ins-1", port: 35217, sourceCidr: "1.2.3.4/32", operationId: OP } as const;

interface Policy {
  Protocol: string;
  Port: string;
  CidrBlock: string;
  Action: string;
  PolicyDescription?: string;
}

/**
 * Fake CVM client with in-memory SG + EIP state. Behavior knobs mirror the
 * aliyun fakes: failAllocateOnce (ambiguous allocate), failReleaseOnce,
 * failAssociateOnce (crash between allocate and associate).
 */
function makeClient(opts: { failAllocateOnce?: boolean; failReleaseOnce?: boolean; failAssociateOnce?: boolean } = {}) {
  const calls: { method: string; params: any }[] = [];
  const ingress: Policy[] = [];
  const addresses: CvmAddress[] = [];
  let allocateAttempts = 0;
  let releaseAttempts = 0;
  let associateAttempts = 0;
  const client: CvmClientLike = {
    DescribeInstanceTypeConfigs: async () => ({ InstanceTypeConfigSet: [] }),
    DescribeZones: async () => ({ ZoneSet: [] }),
    DescribeZoneInstanceConfigInfos: async () => ({ InstanceTypeQuotaSet: [] }),
    RunInstances: async () => ({ InstanceIdSet: [] }),
    DescribeInstances: async () => ({
      TotalCount: 1,
      InstanceSet: [
        {
          InstanceId: "ins-1",
          InstanceState: "RUNNING",
          PrivateIpAddresses: ["10.0.0.1"],
          PublicIpAddresses: [],
          SecurityGroupIds: ["sg-1"],
          Tags: [],
        },
      ],
    }),
    TerminateInstances: async () => ({}),
    ImportInstancesActionTimer: async () => ({ ActionTimerIds: [] }),
    DescribeInstancesActionTimer: async () => ({ ActionTimers: [] }),
    DeleteInstancesActionTimer: async () => ({}),
    DescribeSecurityGroupPolicies: async (p) => {
      calls.push({ method: "DescribeSecurityGroupPolicies", params: p });
      return { SecurityGroupPolicySet: { Ingress: ingress } };
    },
    CreateSecurityGroupPolicies: async (p) => {
      calls.push({ method: "CreateSecurityGroupPolicies", params: p });
      for (const rule of p.Policies.Ingress ?? []) {
        ingress.push({ Protocol: rule.Protocol ?? "TCP", Port: rule.Port ?? "", CidrBlock: rule.CidrBlock ?? "", Action: rule.Action ?? "ACCEPT", PolicyDescription: rule.PolicyDescription });
      }
      return {};
    },
    DeleteSecurityGroupPolicies: async (p) => {
      calls.push({ method: "DeleteSecurityGroupPolicies", params: p });
      for (const del of p.Policies.Ingress ?? []) {
        const i = ingress.findIndex((r) => r.Port === del.Port && r.CidrBlock === del.CidrBlock && r.Protocol === del.Protocol);
        if (i >= 0) ingress.splice(i, 1);
      }
      return {};
    },
    AllocateAddresses: async (p) => {
      calls.push({ method: "AllocateAddresses", params: p });
      allocateAttempts += 1;
      const n = addresses.length + 1;
      const address: CvmAddress = {
        AddressId: `eip-addr-${n}`,
        AddressName: p.AddressName,
        AddressIp: `203.0.113.${n + 6}`,
        AddressStatus: "UNBIND",
      };
      addresses.push(address); // the cloud resource exists from here on
      if (opts.failAllocateOnce && allocateAttempts === 1) {
        throw new Error("AllocateAddresses timeout (ambiguous)");
      }
      return { AddressSet: [{ AddressId: address.AddressId, AddressIp: address.AddressIp }] };
    },
    DescribeAddresses: async (p) => {
      calls.push({ method: "DescribeAddresses", params: p });
      let found = addresses;
      if (p.AddressIds) found = found.filter((a) => p.AddressIds?.includes(a.AddressId ?? ""));
      for (const f of p.Filters ?? []) {
        if (f.Name === "address-name") found = found.filter((a) => f.Values.includes(a.AddressName ?? ""));
      }
      return { AddressSet: found };
    },
    AssociateAddresses: async (p) => {
      calls.push({ method: "AssociateAddresses", params: p });
      associateAttempts += 1;
      if (opts.failAssociateOnce && associateAttempts === 1) {
        throw new Error("process died between allocate and associate");
      }
      const a = addresses.find((x) => x.AddressId === p.AddressId);
      if (a) a.InstanceId = p.InstanceId;
      return {};
    },
    DisassociateAddresses: async (p) => {
      calls.push({ method: "DisassociateAddresses", params: p });
      const a = addresses.find((x) => x.AddressId === p.AddressId);
      if (a) a.InstanceId = undefined;
      return {};
    },
    ReleaseAddresses: async (p) => {
      calls.push({ method: "ReleaseAddresses", params: p });
      releaseAttempts += 1;
      if (opts.failReleaseOnce && releaseAttempts === 1) {
        throw new Error("ReleaseAddresses throttled");
      }
      for (const id of p.AddressIds) {
        const i = addresses.findIndex((a) => a.AddressId === id);
        if (i >= 0) addresses.splice(i, 1);
      }
      return {};
    },
  };
  return { client, calls, ingress, addresses };
}

function makeLifecycle(client: CvmClientLike): TencentLifecycle {
  return new TencentLifecycle(async () => client, { deployment: "test-deploy", defaultRegion: "ap-test" });
}

describe("tencent durable break-glass EIP (D001)", () => {
  it("D001-T12: allocation carries the deterministic ClientToken + AddressName/tags", async () => {
    const env = makeClient();
    const lc = makeLifecycle(env.client);
    const identity = breakGlassAddressIdentity(OP);

    const r = await lc.openSsh({ ...OPEN });
    const alloc = env.calls.find((c) => c.method === "AllocateAddresses")?.params;
    expect(alloc).toMatchObject({ ClientToken: identity.clientToken, AddressName: identity.addressName, AddressCount: 1 });
    expect(alloc.Tags).toEqual(expect.arrayContaining([{ Key: "ecf:managed", Value: "true" }]));
    expect(r.providerIdentity).toBe(identity.addressName);
    expect(env.addresses[0]?.AddressName).toBe(identity.addressName);
    expect(identity.addressName.length).toBeLessThanOrEqual(20); // Tencent name limit
  });

  it("D001-T02: a NEW lifecycle instance releases the EIP created by the old one", async () => {
    const env = makeClient();
    const first = makeLifecycle(env.client);
    const opened = await first.openSsh({ ...OPEN });
    expect(opened.allocationId).toBe("eip-addr-1");

    // Restart: a brand-new lifecycle object — no process-local state at all.
    const second = makeLifecycle(env.client);
    const closed = await second.closeSsh({
      region: OPEN.region,
      instanceId: OPEN.instanceId,
      port: OPEN.port,
      operationId: OP,
      allocationId: opened.allocationId,
      providerIdentity: opened.providerIdentity,
    });
    expect(closed).toEqual({ outcome: "released", allocationId: "eip-addr-1" });
    expect(env.addresses).toHaveLength(0);
  });

  it("D001-T03: crash after allocate (before associate/persist) is rediscovered, never duplicated", async () => {
    const env = makeClient({ failAssociateOnce: true });
    const crashed = makeLifecycle(env.client);
    await expect(crashed.openSsh({ ...OPEN })).rejects.toThrowError(/associate/i);
    expect(env.addresses).toHaveLength(1);
    expect(env.addresses[0]?.InstanceId).toBeUndefined(); // allocated, never associated

    const restarted = makeLifecycle(env.client);
    const r = await restarted.openSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, sourceCidr: OPEN.sourceCidr, operationId: OP, allocationId: null });
    expect(r.allocationId).toBe("eip-addr-1");
    expect(env.calls.filter((c) => c.method === "AllocateAddresses")).toHaveLength(1); // no second allocation
    expect(env.addresses[0]?.InstanceId).toBe("ins-1"); // resumed association
  });

  it("D001-T04: ambiguous allocate response reuses the same EIP via the deterministic identity", async () => {
    const env = makeClient({ failAllocateOnce: true });
    const lc = makeLifecycle(env.client);

    const r = await lc.openSsh({ ...OPEN });
    expect(r.allocationId).toBe("eip-addr-1"); // recovered, not a second EIP
    expect(env.calls.filter((c) => c.method === "AllocateAddresses")).toHaveLength(1);
    expect(env.addresses).toHaveLength(1);
  });

  it("D001-T05: repeated close after restart is idempotent", async () => {
    const env = makeClient();
    const lc = makeLifecycle(env.client);
    await lc.openSsh({ ...OPEN });

    const second = makeLifecycle(env.client);
    const first = await second.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP, allocationId: null });
    expect(first.outcome).toBe("released");
    const again = await second.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP, allocationId: "eip-addr-1" });
    expect(again.outcome).toBe("already_gone");
    expect(env.calls.filter((c) => c.method === "ReleaseAddresses")).toHaveLength(1);
  });

  it("D001-T06: a foreign EIP is never released (SG rule still revoked)", async () => {
    const env = makeClient();
    env.ingress.push({ Protocol: "TCP", Port: "35217", CidrBlock: "1.2.3.4/32", Action: "ACCEPT", PolicyDescription: "ecf break-glass" });
    env.addresses.push({
      AddressId: "eip-foreign-1",
      AddressName: "not-ours",
      AddressIp: "203.0.113.99",
      AddressStatus: "BIND",
      InstanceId: "ins-1",
    });
    const lc = makeLifecycle(env.client);

    await expect(
      lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP, allocationId: "eip-foreign-1" }),
    ).rejects.toThrowError(/foreign|unproven/i);
    expect(env.ingress).toHaveLength(0); // ECF's own SG rule was revoked…
    expect(env.addresses).toHaveLength(1); // …but the foreign EIP is untouched
    expect(env.calls.filter((c) => c.method === "ReleaseAddresses")).toHaveLength(0);
  });

  it("D001-T07: durable record pointing at an already-gone EIP converges", async () => {
    const env = makeClient();
    const lc = makeLifecycle(env.client);
    const r = await lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP, allocationId: "eip-gone" });
    expect(r).toEqual({ outcome: "already_gone", allocationId: "eip-gone" });
    expect(env.calls.filter((c) => c.method === "ReleaseAddresses")).toHaveLength(0);
  });

  it("D001-T08: failed release stays retryable and the retry succeeds", async () => {
    const env = makeClient({ failReleaseOnce: true });
    const lc = makeLifecycle(env.client);
    await lc.openSsh({ ...OPEN });

    await expect(lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP })).rejects.toThrowError(
      /释放失败/,
    );
    expect(env.addresses).toHaveLength(1); // still there, still owned

    const retried = await lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP });
    expect(retried.outcome).toBe("released");
    expect(env.addresses).toHaveLength(0);
  });

  it("D001-T10: local/provider identity conflict fails closed before destruction", async () => {
    const env = makeClient();
    const identity = breakGlassAddressIdentity(OP);
    // The deterministic identity points at a DIFFERENT address than recorded.
    env.addresses.push({ AddressId: "eip-other-1", AddressName: identity.addressName, AddressIp: "203.0.113.50", AddressStatus: "UNBIND" });
    const lc = makeLifecycle(env.client);

    await expect(
      lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP, allocationId: "eip-recorded-1" }),
    ).rejects.toThrowError(/身份冲突/);
    expect(env.calls.filter((c) => c.method === "ReleaseAddresses")).toHaveLength(0);
    expect(env.addresses).toHaveLength(1);
  });

  it("D001-T10b: an EIP bound to another instance is never unassociated/released", async () => {
    const env = makeClient();
    const identity = breakGlassAddressIdentity(OP);
    env.addresses.push({
      AddressId: "eip-bound-elsewhere",
      AddressName: identity.addressName,
      AddressIp: "203.0.113.51",
      AddressStatus: "BIND",
      InstanceId: "ins-other",
    });
    const lc = makeLifecycle(env.client);

    await expect(lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP })).rejects.toThrowError(
      /其它实例/,
    );
    expect(env.calls.filter((c) => c.method === "DisassociateAddresses")).toHaveLength(0);
    expect(env.calls.filter((c) => c.method === "ReleaseAddresses")).toHaveLength(0);
  });

  it("D001-T09: repeated open with the same operation identity reuses the one EIP", async () => {
    const env = makeClient();
    const lc = makeLifecycle(env.client);

    const a = await lc.openSsh({ ...OPEN });
    const b = await lc.openSsh({ ...OPEN });
    expect(b.allocationId).toBe(a.allocationId);
    expect(env.calls.filter((c) => c.method === "AllocateAddresses")).toHaveLength(1);
    expect(env.addresses).toHaveLength(1);
  });
});

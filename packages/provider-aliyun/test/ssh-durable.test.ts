/**
 * D001 (#34) durable break-glass EIP semantics on the aliyun lifecycle:
 * deterministic ClientToken/name identity, rediscovery after restart and
 * ambiguous allocate responses, positive-ownership destructive cleanup,
 * already-gone convergence, retryable release failures, identity-conflict
 * fail-closed. All against fakes with an in-memory EIP registry — no real
 * API calls, no credentials (CONVENTIONS 7).
 */
import { describe, expect, it } from "vitest";
import { AliyunLifecycle, breakGlassEipIdentity } from "../src/lifecycle.ts";
import { FakeEcs } from "./fakes.ts";
import type { AliyunClients, EipAddressItem, VpcClientLike } from "../src/client.ts";

const OP = "bg-0123456789abcdef01234567-g1";
const OPEN = { region: "cn-test", instanceId: "i-1", port: 35217, sourceCidr: "1.2.3.4/32", operationId: OP } as const;

/**
 * VPC fake with an in-memory EIP registry. Behavior knobs:
 *   failAllocateOnce — the first allocateEipAddress call throws AFTER the EIP
 *     is registered (ambiguous allocate response: provider state exists, the
 *     client saw an error);
 *   failReleaseOnce — the first releaseEipAddress call throws;
 *   failAssociateOnce — the first associateEipAddress call throws (crash
 *     between allocate and association: the EIP exists unattached).
 * Adversarial knobs (D001 review P1-02):
 *   staleDescribeOnce — the first describeEipAddresses observes nothing;
 *   releaseLingers — release accepted but the EIP stays observable.
 */
interface VpcEnv {
  vpc: VpcClientLike;
  calls: { method: string; params: any }[];
  store: EipAddressItem[];
}

function makeVpc(
  opts: { failAllocateOnce?: boolean; failReleaseOnce?: boolean; failAssociateOnce?: boolean; staleDescribeOnce?: boolean; releaseLingers?: boolean } = {},
): VpcEnv {
  const calls: { method: string; params: any }[] = [];
  const store: EipAddressItem[] = [];
  let allocateAttempts = 0;
  let releaseAttempts = 0;
  let associateAttempts = 0;
  let describeCalls = 0;
  const vpc: VpcClientLike = {
    createVSwitch: async () => ({ vSwitchId: "vsw-1" }),
    allocateEipAddress: async (p) => {
      calls.push({ method: "allocateEipAddress", params: p });
      allocateAttempts += 1;
      const item: EipAddressItem = {
        allocationId: `eip-alloc-${store.length + 1}`,
        ipAddress: `203.0.113.${store.length + 7}`,
        name: p.name ?? null,
        status: "Available",
        instanceId: null,
        // The cloud keeps the tags supplied at allocation (P1-05 ownership proof).
        tags: Object.fromEntries((p.tags ?? []).map((t) => [t.key, t.value])),
      };
      store.push(item); // the cloud resource exists from here on
      if (opts.failAllocateOnce && allocateAttempts === 1) {
        throw new Error("AllocateEipAddress timeout (ambiguous)");
      }
      return { allocationId: item.allocationId, eipAddress: item.ipAddress as string };
    },
    describeEipAddresses: async (p) => {
      calls.push({ method: "describeEipAddresses", params: p });
      describeCalls += 1;
      // Transiently stale read (P1-02): the first describe observes nothing
      // even though the recorded allocation exists.
      if (opts.staleDescribeOnce && describeCalls === 1) return { eips: [] };
      let found = store;
      if (p.allocationId) found = found.filter((e) => e.allocationId === p.allocationId);
      if (p.eipName) found = found.filter((e) => e.name === p.eipName);
      if (p.associatedInstanceId) found = found.filter((e) => e.instanceId === p.associatedInstanceId);
      return { eips: found };
    },
    associateEipAddress: async (p) => {
      calls.push({ method: "associateEipAddress", params: p });
      associateAttempts += 1;
      if (opts.failAssociateOnce && associateAttempts === 1) {
        throw new Error("process died between allocate and associate");
      }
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
      releaseAttempts += 1;
      if (opts.failReleaseOnce && releaseAttempts === 1) {
        throw new Error("ReleaseEipAddress throttled");
      }
      if (opts.releaseLingers) {
        // Accepted but never converges (P1-02): the EIP stays observable.
        return;
      }
      const i = store.findIndex((e) => e.allocationId === p.allocationId);
      if (i >= 0) store.splice(i, 1);
    },
  };
  return { vpc, calls, store };
}

interface EcsEnv {
  ecs: FakeEcs;
  /** Ingress rules the fake SG holds (authorizations append here). */
  rules: { portRange: string; ipProtocol: string; sourceCidrIp: string; description: string | null }[];
}

function makeEcs(): EcsEnv {
  const rules: EcsEnv["rules"] = [];
  const ecs = new FakeEcs()
    .on("describeInstances", () => ({
      instances: [{ instanceId: "i-1", status: "Running", publicIpAddress: null, securityGroupIds: ["sg-1"], lockReasons: [], tags: {} }],
    }))
    .on("describeSecurityGroupAttribute", () => ({ permissions: rules }))
    .on("authorizeSecurityGroup", (p) => {
      rules.push({ portRange: p.portRange, ipProtocol: p.ipProtocol, sourceCidrIp: p.sourceCidrIp, description: p.description ?? null });
    })
    .on("revokeSecurityGroup", (p) => {
      const i = rules.findIndex((r) => r.portRange === p.portRange && r.sourceCidrIp === p.sourceCidrIp && r.ipProtocol === p.ipProtocol);
      if (i >= 0) rules.splice(i, 1);
    });
  return { ecs, rules };
}

function makeLifecycle(ecs: FakeEcs, vpc: VpcClientLike): AliyunLifecycle {
  const clients: AliyunClients = { ecs, vpc };
  return new AliyunLifecycle({
    clientFactory: async () => clients,
    deployment: "test-deploy",
    defaultRegion: "cn-test",
    // zero-delay bounded re-observation (P1-02) keeps the suite fast
    sleeper: async () => {},
    eipDescribeRetryDelayMs: 0,
  });
}

describe("aliyun durable break-glass EIP (D001)", () => {
  it("D001-T11: allocation carries the deterministic ClientToken + ECF identity", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const lc = makeLifecycle(ecs.ecs, env.vpc);
    const identity = breakGlassEipIdentity(OP);

    await lc.openSsh({ ...OPEN });
    const alloc = env.calls.find((c) => c.method === "allocateEipAddress")?.params;
    expect(alloc).toMatchObject({ name: identity.name, clientToken: identity.clientToken, regionId: "cn-test" });
    expect(alloc.tags).toEqual(expect.arrayContaining([{ key: "ecf:managed", value: "true" }]));
    expect(env.store[0]?.name).toBe(identity.name);
  });

  it("D001-T02: a NEW lifecycle instance releases the EIP created by the old one", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const first = makeLifecycle(ecs.ecs, env.vpc);
    const opened = await first.openSsh({ ...OPEN });
    expect(opened.allocationId).toBe("eip-alloc-1");

    // Restart: a brand-new lifecycle object — no process-local state at all.
    const second = makeLifecycle(ecs.ecs, env.vpc);
    const closed = await second.closeSsh({
      region: OPEN.region,
      instanceId: OPEN.instanceId,
      port: OPEN.port,
      operationId: OP,
      allocationId: opened.allocationId,
      providerIdentity: opened.providerIdentity,
    });
    expect(closed).toEqual({ outcome: "released", allocationId: "eip-alloc-1" });
    expect(env.store).toHaveLength(0);
  });

  it("D001-T03: crash after allocate (before associate/persist) is rediscovered, never duplicated", async () => {
    const ecs = makeEcs();
    const env = makeVpc({ failAssociateOnce: true });
    // First open dies mid-way: the EIP exists unattached, and the orchestrator
    // never saw the allocation id (its durable record has none).
    const crashed = makeLifecycle(ecs.ecs, env.vpc);
    await expect(crashed.openSsh({ ...OPEN })).rejects.toThrowError(/associate/i);
    expect(env.store).toHaveLength(1);
    expect(env.store[0]?.instanceId).toBeNull(); // allocated but never associated

    // A restarted orchestrator only knows the operation identity — no
    // allocationId. It must rediscover the same EIP instead of allocating anew.
    const restarted = makeLifecycle(ecs.ecs, env.vpc);
    const r = await restarted.openSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, sourceCidr: OPEN.sourceCidr, operationId: OP, allocationId: null });
    expect(r.allocationId).toBe("eip-alloc-1");
    const allocates = env.calls.filter((c) => c.method === "allocateEipAddress");
    expect(allocates).toHaveLength(1); // no second allocation
    expect(env.store.map((e) => e.instanceId)).toEqual(["i-1"]); // resumed association
  });

  it("D001-T04: ambiguous allocate response reuses the same EIP via the deterministic identity", async () => {
    const ecs = makeEcs();
    const env = makeVpc({ failAllocateOnce: true });
    const lc = makeLifecycle(ecs.ecs, env.vpc);

    const r = await lc.openSsh({ ...OPEN });
    expect(r.allocationId).toBe("eip-alloc-1"); // recovered, not a second EIP
    expect(env.calls.filter((c) => c.method === "allocateEipAddress")).toHaveLength(1);
    expect(env.store).toHaveLength(1);
    expect(env.calls.some((c) => c.method === "describeEipAddresses" && c.params.eipName)).toBe(true);
  });

  it("D001-T05: repeated close after restart is idempotent", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const lc = makeLifecycle(ecs.ecs, env.vpc);
    await lc.openSsh({ ...OPEN });

    const second = makeLifecycle(ecs.ecs, env.vpc);
    const first = await second.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP, allocationId: null });
    expect(first.outcome).toBe("released");
    const again = await second.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP, allocationId: "eip-alloc-1" });
    expect(again.outcome).toBe("already_gone");
    expect(env.calls.filter((c) => c.method === "releaseEipAddress")).toHaveLength(1);
  });

  it("D001-T06: a foreign EIP is never released (SG rule still revoked)", async () => {
    const ecs = makeEcs();
    ecs.rules.push({ portRange: "35217/35217", ipProtocol: "tcp", sourceCidrIp: "1.2.3.4/32", description: "ecf break-glass" });
    const env = makeVpc();
    // A pre-existing foreign EIP somebody else allocated.
    env.store.push({
      allocationId: "eip-foreign-1",
      ipAddress: "203.0.113.99",
      name: "not-ours",
      status: "InUse",
      instanceId: "i-1",
      tags: {},
    });
    const lc = makeLifecycle(ecs.ecs, env.vpc);

    await expect(
      lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP, allocationId: "eip-foreign-1" }),
    ).rejects.toThrowError(/foreign|unproven/i);
    // ECF's own SG rule was still revoked…
    expect(ecs.rules).toHaveLength(0);
    // …but the foreign EIP is untouched.
    expect(env.store.map((e) => e.allocationId)).toEqual(["eip-foreign-1"]);
    expect(env.calls.filter((c) => c.method === "releaseEipAddress")).toHaveLength(0);
  });

  it("D001-T07: durable record pointing at an already-gone EIP converges", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const lc = makeLifecycle(ecs.ecs, env.vpc);
    const r = await lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP, allocationId: "eip-gone" });
    expect(r).toEqual({ outcome: "already_gone", allocationId: "eip-gone" });
    expect(env.calls.filter((c) => c.method === "releaseEipAddress")).toHaveLength(0);
  });

  it("D001-T08: failed release stays retryable and the retry succeeds", async () => {
    const ecs = makeEcs();
    const env = makeVpc({ failReleaseOnce: true });
    const lc = makeLifecycle(ecs.ecs, env.vpc);
    await lc.openSsh({ ...OPEN });

    await expect(lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP })).rejects.toThrowError(
      /释放失败/,
    );
    expect(env.store).toHaveLength(1); // still there, still owned

    const retried = await lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP });
    expect(retried.outcome).toBe("released");
    expect(env.store).toHaveLength(0);
  });

  it("D001-T10: local/provider identity conflict fails closed before destruction", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const identity = breakGlassEipIdentity(OP);
    // The deterministic identity points at a DIFFERENT allocation than recorded.
    env.store.push({
      allocationId: "eip-other-1",
      ipAddress: "203.0.113.50",
      name: identity.name,
      status: "Available",
      instanceId: null,
      tags: {},
    });
    const lc = makeLifecycle(ecs.ecs, env.vpc);

    await expect(
      lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP, allocationId: "eip-recorded-1" }),
    ).rejects.toThrowError(/身份冲突/);
    expect(env.calls.filter((c) => c.method === "releaseEipAddress")).toHaveLength(0);
    expect(env.store).toHaveLength(1);
  });

  it("D001-T10b: an EIP bound to another instance is never unassociated/released", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const identity = breakGlassEipIdentity(OP);
    env.store.push({
      allocationId: "eip-bound-elsewhere",
      ipAddress: "203.0.113.51",
      name: identity.name,
      status: "InUse",
      instanceId: "i-other",
      // correct ownership tags, deliberately bound to ANOTHER instance
      tags: { "ecf:managed": "true", "ecf:breakglass-op": OP },
    });
    const lc = makeLifecycle(ecs.ecs, env.vpc);

    await expect(lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP })).rejects.toThrowError(
      /其它实例/,
    );
    expect(env.calls.filter((c) => c.method === "unassociateEipAddress")).toHaveLength(0);
    expect(env.calls.filter((c) => c.method === "releaseEipAddress")).toHaveLength(0);
  });

  it("D001-T09: repeated open with the same operation identity reuses the one EIP", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const lc = makeLifecycle(ecs.ecs, env.vpc);

    const a = await lc.openSsh({ ...OPEN });
    const b = await lc.openSsh({ ...OPEN });
    expect(b.allocationId).toBe(a.allocationId);
    expect(env.calls.filter((c) => c.method === "allocateEipAddress")).toHaveLength(1);
    expect(env.store).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // D001 review P1-02 / P1-04 / P1-05 adversarial cases (fail-closed cleanup,
  // tag proven ownership, bounded re-observation, identity drift, reconcile-
  // first resume)
  // -------------------------------------------------------------------------

  it("P1-02: a missing describeEipAddresses capability fails closed — never already_gone, never released", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const lc = makeLifecycle(ecs.ecs, env.vpc);
    await lc.openSsh({ ...OPEN });

    // The observation capability vanishes AFTER the allocation was recorded
    // (SDK version drift): unsupported ≠ resource absent.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (env.vpc as any).describeEipAddresses;
    await expect(
      lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP, allocationId: "eip-alloc-1" }),
    ).rejects.toThrowError(/DescribeEipAddresses|不可观察/);
    expect(env.store).toHaveLength(1); // still there, record stays retryable
  });

  it("P1-02: a missing releaseEipAddress capability on a proven-owned EIP fails closed", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const lc = makeLifecycle(ecs.ecs, env.vpc);
    await lc.openSsh({ ...OPEN });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (env.vpc as any).releaseEipAddress;
    await expect(
      lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP }),
    ).rejects.toThrowError(/不支持 EIP 释放/);
    expect(env.store).toHaveLength(1);
  });

  it("P1-02: a transiently stale describe on a recorded allocation is re-observed, then released (no false already_gone)", async () => {
    const ecs = makeEcs();
    const env = makeVpc({ staleDescribeOnce: true });
    const lc = makeLifecycle(ecs.ecs, env.vpc);
    await lc.openSsh({ ...OPEN });

    const r = await lc.closeSsh({
      region: OPEN.region,
      instanceId: OPEN.instanceId,
      port: OPEN.port,
      operationId: OP,
      allocationId: "eip-alloc-1",
    });
    expect(r).toEqual({ outcome: "released", allocationId: "eip-alloc-1" });
    expect(env.store).toHaveLength(0); // the EIP really was released
  });

  it("P1-02: a release that never converges is NOT terminal success", async () => {
    const ecs = makeEcs();
    const env = makeVpc({ releaseLingers: true });
    const lc = makeLifecycle(ecs.ecs, env.vpc);
    await lc.openSsh({ ...OPEN });

    await expect(
      lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP }),
    ).rejects.toThrowError(/仍可观察到|释放后/);
    expect(env.store).toHaveLength(1); // observable → record must stay retryable
  });

  it("P1-05: an exact-name EIP WITHOUT ownership tags is never released", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const identity = breakGlassEipIdentity(OP);
    env.store.push({
      allocationId: "eip-exact-name-no-tags",
      ipAddress: "203.0.113.60",
      name: identity.name,
      status: "Available",
      instanceId: null,
      tags: {},
    });
    const lc = makeLifecycle(ecs.ecs, env.vpc);

    await expect(
      lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP }),
    ).rejects.toThrowError(/所有权标签/);
    expect(env.calls.filter((c) => c.method === "releaseEipAddress")).toHaveLength(0);
    expect(env.store).toHaveLength(1);
  });

  it("P1-05: an exact-name EIP tagged for a DIFFERENT operation is never released", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const identity = breakGlassEipIdentity(OP);
    env.store.push({
      allocationId: "eip-wrong-op-tag",
      ipAddress: "203.0.113.61",
      name: identity.name,
      status: "Available",
      instanceId: null,
      tags: { "ecf:managed": "true", "ecf:breakglass-op": "bg-999999999999999999999999-g7" },
    });
    const lc = makeLifecycle(ecs.ecs, env.vpc);

    await expect(
      lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP }),
    ).rejects.toThrowError(/所有权标签|breakglass-op/);
    expect(env.calls.filter((c) => c.method === "releaseEipAddress")).toHaveLength(0);
  });

  it("P1-05: ambiguous multiple exact-name matches are never released (manual review)", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const identity = breakGlassEipIdentity(OP);
    for (const id of ["eip-dup-a", "eip-dup-b"]) {
      env.store.push({
        allocationId: id,
        ipAddress: "203.0.113.62",
        name: identity.name,
        status: "Available",
        instanceId: null,
        tags: { "ecf:managed": "true", "ecf:breakglass-op": OP },
      });
    }
    const lc = makeLifecycle(ecs.ecs, env.vpc);

    await expect(
      lc.closeSsh({ region: OPEN.region, instanceId: OPEN.instanceId, port: OPEN.port, operationId: OP }),
    ).rejects.toThrowError(/多个 EIP|不明确/);
    expect(env.calls.filter((c) => c.method === "releaseEipAddress")).toHaveLength(0);
    expect(env.store).toHaveLength(2);
  });

  it("P1-05: a drifted persisted providerIdentity is rejected before any provider call", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const lc = makeLifecycle(ecs.ecs, env.vpc);
    await lc.openSsh({ ...OPEN });

    await expect(
      lc.closeSsh({
        region: OPEN.region,
        instanceId: OPEN.instanceId,
        port: OPEN.port,
        operationId: OP,
        providerIdentity: "ecf-ssh-someone-else",
      }),
    ).rejects.toThrowError(/确定性身份.*不一致|provider identity/);
    expect(env.store).toHaveLength(1);
  });

  it("P1-04: resume with a recorded allocation reconciles the OWNED EIP even when the instance now shows a public IP", async () => {
    const ecs = makeEcs();
    const env = makeVpc();
    const first = makeLifecycle(ecs.ecs, env.vpc);
    const opened = await first.openSsh({ ...OPEN });
    expect(opened.allocationId).toBe("eip-alloc-1");

    // After our association the instance reports that EIP as its public IP —
    // a resumed open must still return the OWNED allocation, not nulls.
    const publicEcs = new FakeEcs().on("describeInstances", () => ({
      instances: [
        { instanceId: "i-1", status: "Running", publicIpAddress: opened.publicIp, securityGroupIds: ["sg-1"], lockReasons: [], tags: {} },
      ],
    }))
      .on("describeSecurityGroupAttribute", () => ({ permissions: ecs.rules }))
      .on("authorizeSecurityGroup", () => undefined);
    const resumed = makeLifecycle(publicEcs, env.vpc);
    const r = await resumed.openSsh({ ...OPEN, allocationId: opened.allocationId });
    expect(r).toMatchObject({ allocationId: "eip-alloc-1", eipAttached: true });
    expect(env.calls.filter((c) => c.method === "allocateEipAddress")).toHaveLength(1); // no second EIP
  });
});

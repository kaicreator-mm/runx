/**
 * Provisioning helpers (ops.ts) — ECF-tagged, private-by-default (§10.1/§11),
 * reuse-by-name, break-glass SSH with stale-rule revocation (D4/D6 patterns).
 */
import { describe, expect, it } from "vitest";
import { AliyunApiError } from "../src/client.ts";
import type { AliyunClients } from "../src/client.ts";
import { BREAK_GLASS_RULE_DESCRIPTION, ensureKeyPair, ensureSecurityGroup, ensureVSwitch, findFreeSubnet24 } from "../src/ops.ts";
import { DEPLOYMENT, FakeEcs, FakeVpc } from "./fakes.ts";

const REGION = "cn-hongkong";
const ZONE = "cn-hongkong-d";
const VPC = "vpc-default";

function clients(ecs: FakeEcs, vpc: FakeVpc = new FakeVpc()): AliyunClients {
  return { ecs, vpc };
}

describe("findFreeSubnet24", () => {
  it("picks the first free 172.30.x.0/24 avoiding overlaps", () => {
    expect(findFreeSubnet24("172.30.0.0/16", [])).toBe("172.30.0.0/24");
    expect(findFreeSubnet24("172.30.0.0/16", ["172.30.0.0/24"])).toBe("172.30.1.0/24");
    expect(findFreeSubnet24("172.30.0.0/16", ["172.30.0.0/24", "172.30.1.0/24"])).toBe("172.30.2.0/24");
  });

  it("treats partial overlaps as taken", () => {
    expect(findFreeSubnet24("172.30.0.0/16", ["172.30.1.128/25"])).toBe("172.30.0.0/24");
    // 172.30.1.0/24 overlaps the taken /25 → next free is 172.30.2.0/24
    expect(findFreeSubnet24("172.30.0.0/16", ["172.30.0.0/24", "172.30.1.128/25"])).toBe("172.30.2.0/24");
  });

  it("finds the 172.30 window inside a wider default-VPC CIDR", () => {
    // Default VPCs are often 172.16.0.0/12 → the 172.30.x range lives inside it.
    expect(findFreeSubnet24("172.16.0.0/12", ["172.30.0.0/24"])).toBe("172.30.1.0/24");
  });

  it("returns null when the VPC CIDR contains no 172.30 range", () => {
    expect(findFreeSubnet24("192.168.0.0/16", [])).toBeNull();
    expect(findFreeSubnet24("10.0.0.0/8", [])).toBeNull();
  });

  it("returns null for unparsable or absurd CIDRs", () => {
    expect(findFreeSubnet24("not-a-cidr", [])).toBeNull();
    expect(findFreeSubnet24("172.30.0.0/25", [])).toBeNull(); // smaller than a /24
    expect(findFreeSubnet24("0.0.0.0/0", [])).toBeNull(); // refuse to enumerate 2^24 subnets
  });
});

describe("ensureVSwitch", () => {
  function programVpcs(fake: FakeEcs): void {
    fake.on("describeVpcs", () => ({ vpcs: [{ vpcId: VPC, cidrBlock: "172.30.0.0/16", isDefault: true }] }));
  }

  it("reuses an existing ecf-named vSwitch in the zone", async () => {
    const fake = new FakeEcs();
    const vpc = new FakeVpc();
    programVpcs(fake);
    fake.on("describeVSwitches", () => ({
      vSwitches: [
        { vSwitchId: "vsw-old", vSwitchName: "some-other-name", zoneId: ZONE, cidrBlock: "172.30.9.0/24", status: "Available" },
        { vSwitchId: "vsw-ecf", vSwitchName: `ecf-${ZONE}`, zoneId: ZONE, cidrBlock: "172.30.0.0/24", status: "Available" },
      ],
    }));
    const result = await ensureVSwitch(clients(fake, vpc), REGION, ZONE, { deployment: DEPLOYMENT });
    expect(result).toEqual({ vpcId: VPC, vSwitchId: "vsw-ecf", created: false });
    expect(vpc.calls).toHaveLength(0);
  });

  it("creates a tagged vSwitch on a free /24 and waits for Available", async () => {
    const fake = new FakeEcs();
    const vpc = new FakeVpc();
    vpc.responder = () => ({ vSwitchId: "vsw-new" });
    programVpcs(fake);
    let polls = 0;
    fake.on("describeVSwitches", (params) => {
      if (params.vSwitchId === "vsw-new") {
        polls += 1;
        return { vSwitches: [{ vSwitchId: "vsw-new", status: polls >= 2 ? "Available" : "Pending" }] };
      }
      return {
        vSwitches: [{ vSwitchId: "vsw-old", vSwitchName: "legacy", zoneId: ZONE, cidrBlock: "172.30.0.0/24", status: "Available" }],
      };
    });
    const sleeps: number[] = [];
    const result = await ensureVSwitch(clients(fake, vpc), REGION, ZONE, {
      deployment: DEPLOYMENT,
      sleeper: async (ms) => { sleeps.push(ms); },
      waitIntervalMs: 2000,
    });
    expect(result).toEqual({ vpcId: VPC, vSwitchId: "vsw-new", cidrBlock: "172.30.1.0/24", created: true });
    expect(sleeps).toEqual([2000]);

    const params = vpc.calls[0]?.params;
    expect(params).toMatchObject({
      regionId: REGION,
      zoneId: ZONE,
      vpcId: VPC,
      cidrBlock: "172.30.1.0/24",
      vSwitchName: `ecf-${ZONE}`,
    });
    expect(params.tags).toContainEqual({ key: "ecf:managed", value: "true" });
    expect(params.tags).toContainEqual({ key: "ecf:deployment", value: DEPLOYMENT });
    expect(typeof params.clientToken).toBe("string");
  });

  it("fails clearly when the region has no default VPC", async () => {
    const fake = new FakeEcs();
    fake.on("describeVpcs", () => ({ vpcs: [] }));
    await expect(ensureVSwitch(clients(fake), REGION, ZONE, { deployment: DEPLOYMENT })).rejects.toMatchObject({
      code: "provider_error",
    });
  });

  it("fails when no free 172.30 /24 exists", async () => {
    const fake = new FakeEcs();
    fake.on("describeVpcs", () => ({ vpcs: [{ vpcId: VPC, cidrBlock: "192.168.0.0/16", isDefault: true }] }));
    fake.on("describeVSwitches", () => ({ vSwitches: [] }));
    await expect(ensureVSwitch(clients(fake), REGION, ZONE, { deployment: DEPLOYMENT })).rejects.toMatchObject({
      code: "provider_error",
    });
  });
});

describe("ensureSecurityGroup", () => {
  it("creates an ECF-tagged group with NO inbound rules by default (§10.1/§11)", async () => {
    const fake = new FakeEcs();
    fake.on("describeSecurityGroups", (params) => {
      // Only ECF-tagged groups are reuse candidates (server-side tag filter, D4).
      expect(params.tagFilters).toEqual([
        { key: "ecf:managed", value: "true" },
        { key: "ecf:deployment", value: DEPLOYMENT },
      ]);
      return { securityGroups: [] };
    });
    fake.on("createSecurityGroup", () => ({ securityGroupId: "sg-new" }));

    const result = await ensureSecurityGroup(clients(fake), REGION, VPC, { deployment: DEPLOYMENT });
    expect(result).toEqual({ securityGroupId: "sg-new", created: true, revokedStaleRules: [], warnings: [] });

    const create = fake.callsTo("createSecurityGroup")[0];
    expect(create).toMatchObject({ regionId: REGION, vpcId: VPC, securityGroupName: "ecf-worker" });
    expect(create.tags).toContainEqual({ key: "ecf:managed", value: "true" });
    expect(create.tags).toContainEqual({ key: "ecf:deployment", value: DEPLOYMENT });
    // Workers are outbound-only: no rule is ever authorized without break-glass.
    expect(fake.countCalls("authorizeSecurityGroup")).toBe(0);
  });

  it("reuses an existing ECF group by name", async () => {
    const fake = new FakeEcs();
    fake.on("describeSecurityGroups", () => ({
      securityGroups: [{ securityGroupId: "sg-exist", securityGroupName: "ecf-worker" }],
    }));
    const result = await ensureSecurityGroup(clients(fake), REGION, VPC, { deployment: DEPLOYMENT });
    expect(result).toMatchObject({ securityGroupId: "sg-exist", created: false });
    expect(fake.countCalls("createSecurityGroup")).toBe(0);
  });

  it("adds exactly one break-glass SSH CIDR and revokes stale ECF rules", async () => {
    const fake = new FakeEcs();
    fake.on("describeSecurityGroups", () => ({
      securityGroups: [{ securityGroupId: "sg-exist", securityGroupName: "ecf-worker" }],
    }));
    fake.on("describeSecurityGroupAttribute", () => ({
      permissions: [
        // Our stale break-glass rule from an earlier caller IP → revoke.
        { ipProtocol: "tcp", portRange: "22/22", sourceCidrIp: "1.2.3.4/32", description: BREAK_GLASS_RULE_DESCRIPTION },
        // Somebody else's rule → never touch (D4).
        { ipProtocol: "tcp", portRange: "22/22", sourceCidrIp: "9.9.9.9/32", description: "legacy infra" },
      ],
    }));
    fake.on("authorizeSecurityGroup", () => ({}));
    fake.on("revokeSecurityGroup", () => ({}));

    const result = await ensureSecurityGroup(clients(fake), REGION, VPC, {
      deployment: DEPLOYMENT,
      breakGlassIp: "5.6.7.8",
    });
    expect(result.revokedStaleRules).toEqual(["1.2.3.4/32"]);

    const auth = fake.callsTo("authorizeSecurityGroup")[0];
    expect(auth).toMatchObject({
      securityGroupId: "sg-exist",
      ipProtocol: "tcp",
      portRange: "22/22",
      sourceCidrIp: "5.6.7.8/32",
      description: BREAK_GLASS_RULE_DESCRIPTION,
    });
    const revoked = fake.callsTo("revokeSecurityGroup");
    expect(revoked).toHaveLength(1);
    expect(revoked[0]).toMatchObject({ sourceCidrIp: "1.2.3.4/32" });
  });

  it("does not re-authorize an existing break-glass CIDR", async () => {
    const fake = new FakeEcs();
    fake.on("describeSecurityGroups", () => ({
      securityGroups: [{ securityGroupId: "sg-exist", securityGroupName: "ecf-worker" }],
    }));
    fake.on("describeSecurityGroupAttribute", () => ({
      permissions: [
        { ipProtocol: "tcp", portRange: "22/22", sourceCidrIp: "5.6.7.8/32", description: BREAK_GLASS_RULE_DESCRIPTION },
      ],
    }));
    const result = await ensureSecurityGroup(clients(fake), REGION, VPC, {
      deployment: DEPLOYMENT,
      breakGlassIp: "5.6.7.8",
    });
    expect(fake.countCalls("authorizeSecurityGroup")).toBe(0);
    expect(result.revokedStaleRules).toEqual([]);
  });

  it("collects a warning instead of failing when a stale rule cannot be revoked", async () => {
    const fake = new FakeEcs();
    fake.on("describeSecurityGroups", () => ({
      securityGroups: [{ securityGroupId: "sg-exist", securityGroupName: "ecf-worker" }],
    }));
    fake.on("describeSecurityGroupAttribute", () => ({
      permissions: [
        { ipProtocol: "tcp", portRange: "22/22", sourceCidrIp: "1.2.3.4/32", description: BREAK_GLASS_RULE_DESCRIPTION },
      ],
    }));
    fake.on("authorizeSecurityGroup", () => ({}));
    fake.on("revokeSecurityGroup", () => {
      throw new AliyunApiError("Forbidden.RAM", "grant ecs:RevokeSecurityGroup");
    });
    const result = await ensureSecurityGroup(clients(fake), REGION, VPC, {
      deployment: DEPLOYMENT,
      breakGlassIp: "5.6.7.8",
    });
    expect(result.warnings.some((w) => w.includes("1.2.3.4/32") && w.includes("Forbidden.RAM"))).toBe(true);
    expect(result.securityGroupId).toBe("sg-exist");
  });
});

describe("ensureKeyPair", () => {
  it("imports the public key under the ECF name when absent", async () => {
    const fake = new FakeEcs();
    fake.on("describeKeyPairs", () => ({ keyPairs: [] }));
    fake.on("importKeyPair", () => ({}));
    const name = await ensureKeyPair(clients(fake), REGION, "ssh-ed25519 AAAA... ecf@control", {
      deployment: DEPLOYMENT,
    });
    expect(name).toBe("ecf-worker");
    const params = fake.callsTo("importKeyPair")[0];
    expect(params).toMatchObject({ regionId: REGION, keyPairName: "ecf-worker", publicKeyBody: "ssh-ed25519 AAAA... ecf@control" });
    expect(params.tags).toContainEqual({ key: "ecf:managed", value: "true" });
  });

  it("reuses an existing key pair without importing", async () => {
    const fake = new FakeEcs();
    fake.on("describeKeyPairs", () => ({ keyPairs: [{ keyPairName: "ecf-worker" }] }));
    const name = await ensureKeyPair(clients(fake), REGION, "ssh-ed25519 AAAA", { deployment: DEPLOYMENT });
    expect(name).toBe("ecf-worker");
    expect(fake.countCalls("importKeyPair")).toBe(0);
  });
});

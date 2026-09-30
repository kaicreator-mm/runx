/**
 * D001 review P1-01: the DEFAULT Tencent factory must bind the production VPC
 * SDK, not only CVM. Verified at two levels:
 *   1. SDK-level mocked constructors (loader injection): routing of every
 *      CVM-only and VPC-only action, per-region construction, the singular
 *      AssociateAddress/DisassociateAddress rename, and the missing-namespace
 *      negative cases (fail-closed, no silent capability gap).
 *   2. Real SDK surface (no network, no credentials at call time beyond env
 *      stubs): the installed tencentcloud-sdk-nodejs-vpc actually exposes the
 *      required v20170312.Client actions, and the production factory returns
 *      a composite carrying all break-glass capabilities.
 */
import { describe, expect, it } from "vitest";
import { bindCompositeTencentClient, createSdkClientFactory, tencentCredentialsFromEnv } from "../src/client.ts";
import type { TencentSdkModules } from "../src/client.ts";

const ENV = {
  TENCENT_CLOUD_ACCESS_KEY_ID: "AKIDfakekey0000000000",
  TENCENT_CLOUD_ACCESS_KEY_SECRET: "fakeSecretValue000000000000000000000",
};

function mockNamespace(methodNames: string[]): { v20170312: { Client: new (config: unknown) => unknown } } {
  const constructions: unknown[] = [];
  class MockClient {
    constructor(config: unknown) {
      constructions.push(config);
    }
  }
  for (const name of methodNames) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (MockClient.prototype as any)[name] = async (params: unknown) => ({ __mock: name, params });
  }
  // expose constructions for assertions
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (MockClient as any).constructions = constructions;
  return { v20170312: { Client: MockClient as unknown as new (config: unknown) => unknown } };
}

const CVM_ACTIONS = [
  "DescribeInstanceTypeConfigs",
  "DescribeZones",
  "DescribeZoneInstanceConfigInfos",
  "RunInstances",
  "DescribeInstances",
  "TerminateInstances",
  "ImportInstancesActionTimer",
  "DescribeInstancesActionTimer",
  "DeleteInstancesActionTimer",
  "CreateImage",
  "DescribeImages",
  "ImportKeyPair",
  "DescribeKeyPairs",
];
const VPC_SDK_ACTIONS = [
  "AllocateAddresses",
  "DescribeAddresses",
  "AssociateAddress", // singular in the real VPC SDK
  "DisassociateAddress", // singular in the real VPC SDK
  "ReleaseAddresses",
  "CreateSecurityGroupPolicies",
  "DeleteSecurityGroupPolicies",
  "DescribeSecurityGroupPolicies",
];

describe("tencent production composite factory (D001 review P1-01)", () => {
  it("routes every VPC-only action to the VPC client and CVM actions to the CVM client (per region, same credential)", async () => {
    const prev = { ...process.env };
    Object.assign(process.env, ENV);
    try {
      const cvmNs = mockNamespace(CVM_ACTIONS);
      const vpcNs = mockNamespace(VPC_SDK_ACTIONS);
      const loader = async (): Promise<TencentSdkModules> => ({ cvm: cvmNs, vpc: vpcNs });
      const client = await createSdkClientFactory(loader)("ap-guangzhou");

      // Both SDK clients were constructed for the SAME region + credential.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cvmCtor = cvmNs.v20170312.Client as any;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const vpcCtor = vpcNs.v20170312.Client as any;
      expect(cvmCtor.constructions).toHaveLength(1);
      expect(vpcCtor.constructions).toHaveLength(1);
      expect(cvmCtor.constructions[0]).toMatchObject({ region: "ap-guangzhou" });
      expect(vpcCtor.constructions[0]).toMatchObject({ region: "ap-guangzhou" });
      expect(cvmCtor.constructions[0].credential).toEqual(vpcCtor.constructions[0].credential);
      expect(tencentCredentialsFromEnv(process.env).secretId).toBe(ENV.TENCENT_CLOUD_ACCESS_KEY_ID);

      // VPC-only actions route to the VPC client…
      for (const action of ["AllocateAddresses", "DescribeAddresses", "AssociateAddresses", "DisassociateAddresses", "ReleaseAddresses", "CreateSecurityGroupPolicies", "DeleteSecurityGroupPolicies", "DescribeSecurityGroupPolicies"]) {
        const fn = (client as unknown as Record<string, (p: unknown) => Promise<{ __mock: string }>>)[action];
        if (typeof fn !== "function") throw new Error(`composite is missing VPC action ${action}`);
        const r = await fn({ probe: action });
        // the singular rename maps back onto the SDK method name
        const expected = action === "AssociateAddresses" ? "AssociateAddress" : action === "DisassociateAddresses" ? "DisassociateAddress" : action;
        expect(r.__mock).toBe(expected);
      }
      // …and CVM actions still route to the CVM client (unperturbed).
      for (const action of ["RunInstances", "DescribeInstances", "TerminateInstances", "ImportKeyPair"]) {
        const fn = (client as unknown as Record<string, (p: unknown) => Promise<{ __mock: string }>>)[action];
        if (typeof fn !== "function") throw new Error(`composite is missing CVM action ${action}`);
        const r = await fn({ probe: action });
        expect(r.__mock).toBe(action);
      }
    } finally {
      process.env = prev;
    }
  });

  it("negative: a loader without the VPC namespace yields a composite WITHOUT break-glass capabilities (fail-closed at use)", async () => {
    const prev = { ...process.env };
    Object.assign(process.env, ENV);
    try {
      const cvmNs = mockNamespace(CVM_ACTIONS);
      const client = await createSdkClientFactory(async () => ({ cvm: cvmNs }))("ap-shanghai");
      expect(typeof (client as unknown as Record<string, unknown>).AllocateAddresses).toBe("undefined");
      expect(typeof (client as unknown as Record<string, unknown>).DescribeAddresses).toBe("undefined");
      expect(typeof (client as unknown as Record<string, unknown>).ReleaseAddresses).toBe("undefined");
      // CVM operations remain available.
      expect(typeof (client as unknown as Record<string, unknown>).DescribeInstances).toBe("function");
    } finally {
      process.env = prev;
    }
  });

  it("negative: a loader without the CVM namespace rejects with a provider error", async () => {
    const prev = { ...process.env };
    Object.assign(process.env, ENV);
    try {
      const vpcNs = mockNamespace(VPC_SDK_ACTIONS);
      const factory = createSdkClientFactory(async () => ({ vpc: vpcNs }));
      await expect(factory("ap-beijing")).rejects.toThrowError(/tencentcloud-sdk-nodejs-cvm/);
    } finally {
      process.env = prev;
    }
  });

  it("bindCompositeTencentClient binds VPC methods only when the vpc client is present", () => {
    const cvm = mockNamespace(CVM_ACTIONS).v20170312;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cvmClient = new (cvm.Client as any)({ region: "r" });
    const bare = bindCompositeTencentClient(cvmClient);
    expect(typeof (bare as unknown as Record<string, unknown>).AllocateAddresses).toBe("undefined");
    const vpcClient = new (mockNamespace(VPC_SDK_ACTIONS).v20170312.Client as unknown as new (c: unknown) => object)({ region: "r" });
    const composite = bindCompositeTencentClient(cvmClient, vpcClient);
    expect(typeof (composite as unknown as Record<string, unknown>).AllocateAddresses).toBe("function");
    expect(typeof (composite as unknown as Record<string, unknown>).AssociateAddresses).toBe("function");
  });

  it("REAL SDK surface: the installed tencentcloud-sdk-nodejs-vpc exposes every required v20170312 action", async () => {
    const mod = (await import("tencentcloud-sdk-nodejs-vpc")) as unknown as {
      vpc?: { v20170312: { Client: { prototype: Record<string, unknown> } } };
      default?: { vpc?: { v20170312: { Client: { prototype: Record<string, unknown> } } } };
    };
    const ns = mod.vpc ?? mod.default?.vpc;
    if (!ns) throw new Error("tencentcloud-sdk-nodejs-vpc did not expose its vpc namespace");
    for (const action of VPC_SDK_ACTIONS) {
      expect(typeof ns.v20170312.Client.prototype[action], `VPC SDK must expose ${action}`).toBe("function");
    }
  });

  it("REAL production factory: default loader returns a composite carrying all break-glass capabilities", async () => {
    const prev = { ...process.env };
    Object.assign(process.env, ENV);
    try {
      const client = await createSdkClientFactory()("ap-guangzhou");
      const surface = client as unknown as Record<string, unknown>;
      for (const action of ["AllocateAddresses", "DescribeAddresses", "AssociateAddresses", "DisassociateAddresses", "ReleaseAddresses", "CreateSecurityGroupPolicies", "DeleteSecurityGroupPolicies", "DescribeSecurityGroupPolicies", "DescribeInstances", "RunInstances"]) {
        expect(typeof surface[action], `production composite must bind ${action}`).toBe("function");
      }
    } finally {
      process.env = prev;
    }
  });
});

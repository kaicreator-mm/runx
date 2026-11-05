/**
 * Test doubles for the structural client interfaces — zero real API calls,
 * zero credentials (CONVENTIONS rule 7). FakeEcs/FakeVpc record every call
 * and replay programmed responders.
 */
import { ComputeLeaseSchema, LaunchSpecSchema } from "@ecf/contracts";
import type { ComputeLease, LaunchSpec } from "@ecf/contracts";
import type {
  AliyunClients,
  CreateSecurityGroupParams,
  CreateVSwitchParams,
  DeleteInstanceParams,
  DescribeAvailableResourceParams,
  DescribeInstanceHistoryEventsParams,
  DescribeInstanceHistoryEventsResult,
  DescribeInstancesParams,
  DescribeInstancesResult,
  DescribeInstanceTypesParams,
  DescribeInstanceTypesResult,
  DescribeKeyPairsParams,
  DescribeSecurityGroupAttributeParams,
  DescribeSecurityGroupsParams,
  DescribeSpotAdviceParams,
  DescribeSpotAdviceResult,
  DescribeSpotPriceHistoryParams,
  DescribeSpotPriceHistoryResult,
  DescribeVSwitchesParams,
  DescribeVpcsParams,
  EcsClientLike,
  ImportKeyPairParams,
  InstanceItem,
  ModifyInstanceAutoReleaseTimeParams,
  RunInstancesParams,
  RunInstancesResult,
  SecurityGroupRuleParams,
  VpcClientLike,
} from "../src/client.ts";
import { AliyunProvider } from "../src/index.ts";
import type { AliyunProviderConfig } from "../src/index.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double plumbing is intentionally loose
export type AnyParams = any;

export interface RecordedCall {
  method: string;
  params: AnyParams;
}

type Responder = (params: AnyParams) => unknown;

export class FakeEcs implements EcsClientLike {
  readonly calls: RecordedCall[] = [];
  private readonly responders = new Map<string, Responder>();

  /** Program the response (or a function that throws) for a method. */
  on(method: keyof EcsClientLike, fn: Responder): this {
    this.responders.set(method as string, fn);
    return this;
  }

  callsTo(method: string): AnyParams[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  countCalls(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  private invoke(method: string, params: AnyParams): Promise<AnyParams> {
    this.calls.push({ method, params });
    const fn = this.responders.get(method);
    if (!fn) return Promise.reject(new Error(`FakeEcs: no responder programmed for ${method}`));
    try {
      return Promise.resolve(fn(params));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  describeInstanceTypes(params: DescribeInstanceTypesParams): Promise<DescribeInstanceTypesResult> {
    return this.invoke("describeInstanceTypes", params);
  }
  describeSpotAdvice(params: DescribeSpotAdviceParams): Promise<DescribeSpotAdviceResult> {
    return this.invoke("describeSpotAdvice", params);
  }
  describeSpotPriceHistory(params: DescribeSpotPriceHistoryParams): Promise<DescribeSpotPriceHistoryResult> {
    return this.invoke("describeSpotPriceHistory", params);
  }
  describeAvailableResource(params: DescribeAvailableResourceParams) {
    return this.invoke("describeAvailableResource", params);
  }
  runInstances(params: RunInstancesParams): Promise<RunInstancesResult> {
    return this.invoke("runInstances", params);
  }
  describeInstances(params: DescribeInstancesParams): Promise<DescribeInstancesResult> {
    return this.invoke("describeInstances", params);
  }
  modifyInstanceAutoReleaseTime(params: ModifyInstanceAutoReleaseTimeParams): Promise<void> {
    return this.invoke("modifyInstanceAutoReleaseTime", params);
  }
  deleteInstance(params: DeleteInstanceParams): Promise<void> {
    return this.invoke("deleteInstance", params);
  }
  describeInstanceHistoryEvents(
    params: DescribeInstanceHistoryEventsParams,
  ): Promise<DescribeInstanceHistoryEventsResult> {
    return this.invoke("describeInstanceHistoryEvents", params);
  }
  describeVpcs(params: DescribeVpcsParams) {
    return this.invoke("describeVpcs", params);
  }
  describeVSwitches(params: DescribeVSwitchesParams) {
    return this.invoke("describeVSwitches", params);
  }
  describeSecurityGroups(params: DescribeSecurityGroupsParams) {
    return this.invoke("describeSecurityGroups", params);
  }
  createSecurityGroup(params: CreateSecurityGroupParams): Promise<{ securityGroupId: string }> {
    return this.invoke("createSecurityGroup", params);
  }
  describeSecurityGroupAttribute(params: DescribeSecurityGroupAttributeParams) {
    return this.invoke("describeSecurityGroupAttribute", params).then((response) => {
      // Legacy tests model a single unpaged page. When production code asks
      // for bounded pagination, preserve those fixtures as one explicit
      // terminal page. An own nextToken property (including undefined/null)
      // means the test is intentionally modeling provider metadata and must
      // remain untouched so malformed/missing-marker cases still fail closed.
      if (
        params.maxResults === undefined ||
        response == null ||
        typeof response !== "object" ||
        Array.isArray(response) ||
        Object.prototype.hasOwnProperty.call(response, "nextToken")
      ) {
        return response;
      }
      const raw = response as Record<string, unknown>;
      if (
        (Object.prototype.hasOwnProperty.call(raw, "regionId") && raw.regionId !== params.regionId) ||
        (Object.prototype.hasOwnProperty.call(raw, "securityGroupId") && raw.securityGroupId !== params.securityGroupId) ||
        (Array.isArray(raw.permissions) && raw.permissions.some((permission) =>
          permission != null && typeof permission === "object" &&
          Object.prototype.hasOwnProperty.call(permission, "direction") &&
          permission.direction !== (params.direction ?? "ingress")))
      ) {
        return response;
      }
      const permissions = Array.isArray(raw.permissions)
        ? raw.permissions.map((permission) => {
            if (
              permission == null ||
              typeof permission !== "object" ||
              Array.isArray(permission) ||
              Object.prototype.hasOwnProperty.call(permission, "direction")
            ) {
              return permission;
            }
            return { ...permission, direction: params.direction ?? "ingress" };
          })
        : raw.permissions;
      return {
        ...raw,
        regionId: Object.prototype.hasOwnProperty.call(raw, "regionId") ? raw.regionId : params.regionId,
        securityGroupId: Object.prototype.hasOwnProperty.call(raw, "securityGroupId") ? raw.securityGroupId : params.securityGroupId,
        nextToken: "",
        permissions,
      };
    });
  }
  authorizeSecurityGroup(params: SecurityGroupRuleParams): Promise<void> {
    return this.invoke("authorizeSecurityGroup", params);
  }
  revokeSecurityGroup(params: SecurityGroupRuleParams): Promise<void> {
    return this.invoke("revokeSecurityGroup", params);
  }
  describeKeyPairs(params: DescribeKeyPairsParams) {
    return this.invoke("describeKeyPairs", params);
  }
  importKeyPair(params: ImportKeyPairParams): Promise<void> {
    return this.invoke("importKeyPair", params);
  }
}

export class FakeVpc implements VpcClientLike {
  readonly calls: RecordedCall[] = [];
  responder: ((params: CreateVSwitchParams) => { vSwitchId: string }) | null = null;

  async createVSwitch(params: CreateVSwitchParams): Promise<{ vSwitchId: string }> {
    this.calls.push({ method: "createVSwitch", params });
    if (!this.responder) throw new Error("FakeVpc: no responder programmed for createVSwitch");
    return this.responder(params);
  }
}

// ---------------------------------------------------------------------------
// Fixed clock / environment
// ---------------------------------------------------------------------------

export const NOW_ISO = "2026-09-20T00:00:00Z";
export const NOW = new Date(NOW_ISO);
export const DEPLOYMENT = "test-deployment";

export interface TestEnv {
  readonly provider: AliyunProvider;
  readonly vpc: FakeVpc;
  /** Sleeps requested by retry/poll loops; the fake sleeper also advances the clock. */
  readonly sleeps: number[];
  readonly fakes: Map<string, FakeEcs>;
  readonly deployment: string;
  now(): Date;
  advance(ms: number): void;
  /** Get (or lazily create + program via onFake) the fake ECS client for a region. */
  fakeFor(region: string): FakeEcs;
}

export interface TestEnvOptions {
  deployment?: string;
  /** The client factory throws synchronously for these regions (endpoint down). */
  badRegions?: readonly string[];
  /** Extra/overriding provider config. */
  provider?: Partial<AliyunProviderConfig>;
  /** Hook to program each fake the first time it is created. */
  onFake?: (region: string, fake: FakeEcs) => void;
}

export function createTestEnv(opts: TestEnvOptions = {}): TestEnv {
  const fakes = new Map<string, FakeEcs>();
  const vpc = new FakeVpc();
  const sleeps: number[] = [];
  let clockMs = NOW.getTime();
  const badRegions = new Set(opts.badRegions ?? []);
  const deployment = opts.deployment ?? DEPLOYMENT;

  const fakeFor = (region: string): FakeEcs => {
    let fake = fakes.get(region);
    if (!fake) {
      fake = new FakeEcs();
      fakes.set(region, fake);
      opts.onFake?.(region, fake);
    }
    return fake;
  };
  const clientFactory = (region: string): AliyunClients => {
    if (badRegions.has(region)) throw new Error(`endpoint down for ${region}`);
    return { ecs: fakeFor(region), vpc };
  };

  const provider = new AliyunProvider({
    deployment,
    clientFactory,
    now: () => new Date(clockMs),
    sleeper: async (ms: number) => {
      sleeps.push(ms);
      clockMs += ms;
    },
    ...opts.provider,
  });

  return {
    provider,
    vpc,
    sleeps,
    fakes,
    deployment,
    now: () => new Date(clockMs),
    advance: (ms: number) => {
      clockMs += ms;
    },
    fakeFor,
  };
}

// ---------------------------------------------------------------------------
// Contract object builders
// ---------------------------------------------------------------------------

export function makeLease(overrides: Partial<ComputeLease> = {}): ComputeLease {
  return ComputeLeaseSchema.parse({
    lease_id: "lease-0001",
    tenant: "team-a",
    epoch: 1,
    provider: "aliyun",
    account: "",
    resource_class: "elastic",
    resource_id: "i-test0001",
    region: "cn-hongkong",
    billing: "spot",
    expires_at: "2026-09-20T02:00:00Z",
    interruptible: true,
    idempotency_key: "idem-0001",
    state: "Acquiring",
    created_at: NOW_ISO,
    updated_at: NOW_ISO,
    ...overrides,
  });
}

export function makeSpec(overrides: Partial<LaunchSpec> = {}): LaunchSpec {
  return LaunchSpecSchema.parse({
    region: "cn-hongkong",
    zone: "cn-hongkong-d",
    instance_type: "ecs.e-c1m2.xlarge",
    billing: "spot",
    arch: "x86_64",
    system_disk_gib: 5,
    network: { public_ip: false, subnet_id: "vsw-ecf001", security_group_id: "sg-ecf001" },
    node_image: { revision_id: "ni-rev-1", provider_image_id: "m-ecfnode5g" },
    ttl_minutes: 60,
    labels: { team: "core" },
    purpose: "job",
    ...overrides,
  });
}

/** A managed, running instance as DescribeInstances would report it. */
export function makeInstance(overrides: Partial<InstanceItem> = {}): InstanceItem {
  return {
    instanceId: "i-test0001",
    status: "Running",
    regionId: "cn-hongkong",
    zoneId: "cn-hongkong-d",
    instanceType: "ecs.e-c1m2.xlarge",
    privateIpAddress: "172.30.0.10",
    publicIpAddress: null,
    vpcId: "vpc-default",
    lockReasons: [],
    tags: {
      "ecf:managed": "true",
      "ecf:deployment": DEPLOYMENT,
      "ecf:lease": "lease-0001",
      "ecf:expires_at": "2026-09-20T01:00:00Z",
    },
    autoReleaseTime: "2026-09-20T01:00:00Z",
    creationTime: "2026-09-20T00:05:00Z",
    instanceChargeType: "PostPaid",
    spotStrategy: "SpotAsPriceGo",
    ...overrides,
  };
}

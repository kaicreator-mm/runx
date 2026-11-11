/**
 * Shared test doubles: a mock CvmClientLike (vi.fn per action) and builders
 * for contracts objects. Zero real API calls, zero credentials (CONVENTIONS 7).
 */
import { vi } from "vitest";
import { ComputeLeaseSchema, LaunchSpecSchema } from "@ecf/contracts";
import type { ComputeLease, ComputeOffer, LaunchSpec } from "@ecf/contracts";
import type {
  CvmClientLike,
  CvmInstance,
  CvmInstanceTypeConfig,
  CvmInstanceTypeQuotaItem,
  CvmZoneInfo,
} from "../src/client.ts";

export const FIXED_NOW = "2026-09-20T10:00:00Z";

/** Mimics TencentCloudSDKHttpException: `.code` carries the API error code. */
export function sdkError(code: string, message = `${code} occurred`): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

export const CATALOG: CvmInstanceTypeConfig[] = [
  { InstanceType: "S5.MEDIUM4", InstanceFamily: "S5", CPU: 2, Memory: 4 },
  { InstanceType: "S5.LARGE8", InstanceFamily: "S5", CPU: 4, Memory: 8 },
  { InstanceType: "SR1.MEDIUM4", InstanceFamily: "SR1", CPU: 2, Memory: 4 }, // ARM (Ampere)
  { InstanceType: "GN7.LARGE20", InstanceFamily: "GN7", CPU: 4, Memory: 20, GPU: 1, GpuType: "nvidia-t4" },
];

export const ZONES: CvmZoneInfo[] = [
  { Zone: "ap-guangzhou-3", ZoneState: "AVAILABLE" },
  { Zone: "ap-guangzhou-9", ZoneState: "UNAVAILABLE" }, // must never appear in offers
];

export const QUOTA: CvmInstanceTypeQuotaItem[] = [
  {
    Zone: "ap-guangzhou-3",
    InstanceType: "S5.MEDIUM4",
    InstanceChargeType: "POSTPAID_BY_HOUR",
    Status: "RUNNING",
    StatusCategory: "WithStock",
    Cpu: 2,
    Memory: 4,
    CpuType: "Intel",
    Price: { UnitPrice: 0.25, ChargeUnit: "HOUR" },
  },
  {
    // Real spot price from the API → source PRICE_SOURCE_API
    Zone: "ap-guangzhou-3",
    InstanceType: "S5.MEDIUM4",
    InstanceChargeType: "SPOTPAID",
    Status: "RUNNING",
    StatusCategory: "WithStock",
    Cpu: 2,
    Memory: 4,
    Price: { UnitPrice: 0.05, ChargeUnit: "HOUR" },
  },
  {
    // Live shape: PREPAID sibling of the same type — no UnitPrice, must be ignored
    Zone: "ap-guangzhou-3",
    InstanceType: "S5.MEDIUM4",
    InstanceChargeType: "PREPAID",
    Status: "RUNNING",
    StatusCategory: "WithStock",
    Price: { OriginalPrice: 180, DiscountPrice: 150, ChargeUnit: "MONTH" },
  },
  {
    // No SPOTPAID sibling → spot price must be estimated (on-demand × discount)
    Zone: "ap-guangzhou-3",
    InstanceType: "S5.LARGE8",
    InstanceChargeType: "POSTPAID_BY_HOUR",
    Status: "RUNNING",
    StatusCategory: "WithStock",
    Price: { UnitPrice: 0.5, ChargeUnit: "HOUR" },
  },
  {
    Zone: "ap-guangzhou-3",
    InstanceType: "SR1.MEDIUM4",
    InstanceChargeType: "POSTPAID_BY_HOUR",
    Status: "RUNNING",
    StatusCategory: "WithStock",
    CpuType: "Ampere",
    Price: { UnitPrice: 0.3, ChargeUnit: "HOUR" },
  },
];

export const MANAGED_TAGS = [
  { Key: "ecf:managed", Value: "true" },
  { Key: "ecf:deployment", Value: "dep-1" },
  { Key: "ecf:lease", Value: "lease-1" },
  { Key: "ecf:expires_at", Value: "2026-09-20T12:00:00Z" },
];

export const RUNNING_INSTANCE: CvmInstance = {
  InstanceId: "ins-1",
  InstanceState: "RUNNING",
  InstanceName: "ecf-job-lease-1",
  InstanceChargeType: "SPOTPAID",
  PrivateIpAddresses: ["10.0.0.7"],
  Tags: MANAGED_TAGS,
  CreatedTime: "2026-09-20T09:50:00Z",
  Placement: { Zone: "ap-guangzhou-3" },
};

export function makeMockClient() {
  return {
    DescribeInstanceTypeConfigs: vi.fn<CvmClientLike["DescribeInstanceTypeConfigs"]>(async () => ({
      InstanceTypeConfigSet: CATALOG,
    })),
    DescribeZones: vi.fn<CvmClientLike["DescribeZones"]>(async () => ({
      ZoneSet: ZONES,
      TotalCount: ZONES.length,
    })),
    DescribeZoneInstanceConfigInfos: vi.fn<CvmClientLike["DescribeZoneInstanceConfigInfos"]>(async () => ({
      InstanceTypeQuotaSet: QUOTA,
    })),
    RunInstances: vi.fn<CvmClientLike["RunInstances"]>(async () => ({ InstanceIdSet: ["ins-new-1"] })),
    DescribeInstances: vi.fn<CvmClientLike["DescribeInstances"]>(async () => ({
      TotalCount: 1,
      InstanceSet: [RUNNING_INSTANCE],
    })),
    DescribeImages: vi.fn<NonNullable<CvmClientLike["DescribeImages"]>>(async () => ({
      TotalCount: 0,
      ImageSet: [],
    })),
    TerminateInstances: vi.fn<CvmClientLike["TerminateInstances"]>(async () => ({})),
    ImportInstancesActionTimer: vi.fn<CvmClientLike["ImportInstancesActionTimer"]>(async () => ({
      ActionTimerIds: ["timer-1"],
    })),
    DescribeInstancesActionTimer: vi.fn<CvmClientLike["DescribeInstancesActionTimer"]>(async () => ({
      ActionTimers: [],
    })),
    DeleteInstancesActionTimer: vi.fn<CvmClientLike["DeleteInstancesActionTimer"]>(async () => ({})),
  };
}

export type MockCvmClient = ReturnType<typeof makeMockClient>;

export function makeLease(overrides: Partial<ComputeLease> = {}): ComputeLease {
  return ComputeLeaseSchema.parse({
    lease_id: "lease-1",
    epoch: 3,
    provider: "tencent",
    resource_class: "elastic",
    resource_id: "ins-1",
    region: "ap-guangzhou",
    zone: "ap-guangzhou-3",
    billing: "spot",
    expires_at: "2026-09-20T12:00:00Z",
    idempotency_key: "idem-1",
    tenant: "t1",
    created_at: "2026-09-20T09:00:00Z",
    updated_at: "2026-09-20T09:00:00Z",
    state: "Acquiring",
    ...overrides,
  });
}

/** An offer carrying an on-demand price so spot acquire can compute MaxPrice. */
export function makeOffer(overrides: Partial<ComputeOffer> = {}): ComputeOffer {
  return {
    offer_id: "tc-test",
    provider: "tencent",
    account: "",
    region: "ap-guangzhou",
    zone: "ap-guangzhou-3",
    resource_class: "elastic",
    instance_type: "S5.MEDIUM4",
    vcpu: 2,
    memory_gib: 4,
    disk_gib: 0,
    gpu: 0,
    gpu_model: "",
    arch: "x86_64",
    billing: "spot",
    price_per_hour: 0.05,
    currency: "CNY",
    on_demand_price_per_hour: 0.25,
    isolation: "vm",
    protection_seconds: 0,
    notice_seconds: 300,
    min_billable_seconds: 3600,
    min_lifetime_seconds: 0,
    provider_ttl_min_lead: 0,
    capabilities: [],
    interruption_rate: null,
    interruption_band: "",
    startup_observation: null,
    availability_observation: null,
    node_image_revision: null,
    source: "test",
    fetched_at: FIXED_NOW,
    ...overrides,
  };
}

export function makeSpec(overrides: Partial<LaunchSpec> = {}): LaunchSpec {
  return LaunchSpecSchema.parse({
    region: "ap-guangzhou",
    zone: "ap-guangzhou-3",
    instance_type: "S5.MEDIUM4",
    billing: "spot",
    node_image: { revision_id: "rev-1", provider_image_id: "img-ecf-1" },
    system_disk_gib: 5, // below CVM minimum → must be clamped to 50
    network: {
      public_ip: false, // §10.1 default private worker
      vpc_id: "vpc-1",
      subnet_id: "subnet-1",
      security_group_id: "sg-1",
    },
    key_pair_name: "skey-1",
    labels: { team: "core" },
    purpose: "job",
    ttl_minutes: 120,
    ...overrides,
  });
}

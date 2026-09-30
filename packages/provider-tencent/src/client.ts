/**
 * Minimal structural CVM client interface (§8.2 provider adapter boundary).
 *
 * The real SDK (tencentcloud-sdk-nodejs-cvm v4, `cvm.v20170312.Client`) is
 * isolated behind `CvmClientLike` so unit tests never touch SDK classes and
 * never require credentials or network (CONVENTIONS rule 7). Only the CVM
 * actions ECF actually calls are modeled, with plain-object params/results
 * mirroring the SDK's model field names (verified against the SDK .d.ts of
 * tencentcloud-sdk-nodejs-cvm@4.1.314).
 *
 * NOTE: this SDK version has NO DestroyInstances action — resource release is
 * `TerminateInstances` (退还实例, works for POSTPAID_BY_HOUR and SPOTPAID).
 * It also has no spot-interruption query action (no DescribeSpotInstanceState),
 * so interruption data is a documented estimate (see facts.ts / offers.ts).
 */
import { EcfError } from "@ecf/contracts";

// ---------------------------------------------------------------------------
// Structural mirrors of the SDK models we consume
// ---------------------------------------------------------------------------

export interface CvmFilter {
  Name: string;
  Values: string[];
}

export interface CvmTag {
  Key: string;
  Value: string;
}

export interface CvmInstanceTypeConfig {
  InstanceType?: string;
  InstanceFamily?: string;
  CPU?: number;
  Memory?: number;
  /** GPU count (legacy field on InstanceTypeConfig). */
  GPU?: number;
  GpuCount?: number;
  GpuType?: string;
  Zone?: string;
}

export interface CvmZoneInfo {
  Zone?: string;
  ZoneName?: string;
  ZoneState?: string;
}

/** Per-instance-type price block (DescribeZoneInstanceConfigInfos). */
export interface CvmItemPrice {
  UnitPrice?: number;
  ChargeUnit?: string;
  OriginalPrice?: number;
  DiscountPrice?: number;
}

export interface CvmInstanceTypeQuotaItem {
  Zone?: string;
  InstanceType?: string;
  /** "POSTPAID_BY_HOUR" | "SPOTPAID" | "PREPAID" */
  InstanceChargeType?: string;
  /** "RUNNING" (buyable) | "SOLD_OUT" */
  Status?: string;
  /** "WithStock" | "ClosedWithStock" | "WithoutStock" */
  StatusCategory?: string;
  SoldOutReason?: string;
  Cpu?: number;
  Memory?: number;
  CpuType?: string;
  Gpu?: number;
  Price?: CvmItemPrice;
}

export interface CvmInstance {
  InstanceId?: string;
  /** PENDING | LAUNCHING | RUNNING | STOPPED | STOPPING | REBOOTING | SHUTDOWN | TERMINATED */
  InstanceState?: string;
  InstanceName?: string;
  InstanceChargeType?: string;
  PrivateIpAddresses?: string[];
  PublicIpAddresses?: string[];
  SecurityGroupIds?: string[];
  Tags?: CvmTag[];
  CreatedTime?: string;
  ExpiredTime?: string;
  Placement?: { Zone?: string };
}

export interface CvmTagSpecification {
  ResourceType: string;
  Tags: CvmTag[];
}

/**
 * EIP as DescribeAddresses reports it (break-glass SSH, §10.1 / D001).
 * AddressStatus: CREATING | BINDING | BIND | UNBINDING | UNBIND | RELEASED...
 */
export interface CvmAddress {
  AddressId?: string;
  AddressName?: string;
  AddressIp?: string;
  AddressStatus?: string;
  /** Associated CVM instance id; empty/undefined when the EIP is unattached. */
  InstanceId?: string;
  Tags?: CvmTag[];
}

export interface CvmSpotOptions {
  /** Max bid in CNY/hour, as a decimal string (required by the API). */
  MaxPrice: string;
  /** "one-time" (no restore after interruption) | "continuous" */
  SpotInstanceType?: string;
}

export interface CvmRunInstancesParams {
  ClientToken?: string;
  /** "SPOTPAID" | "POSTPAID_BY_HOUR" */
  InstanceChargeType?: string;
  Placement?: { Zone: string };
  InstanceType?: string;
  ImageId?: string;
  SystemDisk?: { DiskType?: string; DiskSize?: number };
  VirtualPrivateCloud?: { VpcId?: string; SubnetId?: string };
  InternetAccessible?: {
    InternetChargeType?: string;
    InternetMaxBandwidthOut?: number;
    PublicIpAssigned?: boolean;
  };
  InstanceCount?: number;
  InstanceName?: string;
  LoginSettings?: { KeyIds?: string[]; Password?: string };
  SecurityGroupIds?: string[];
  TagSpecification?: CvmTagSpecification[];
  InstanceMarketOptions?: { MarketType?: string; SpotOptions?: CvmSpotOptions };
  UserData?: string;
}

export interface CvmDescribeInstancesParams {
  InstanceIds?: string[];
  Filters?: CvmFilter[];
  Offset?: number;
  Limit?: number;
}

/**
 * CVM action timer ("定时销毁" deadman switch, §17.4). Live-verified model
 * shapes (cvm_models.d.ts): ActionTime is ISO8601 UTC "YYYY-MM-DDThh:mm:ssZ"
 * and MUST be > now + 5 minutes; only UNDO timers can be deleted.
 */
export interface CvmActionTimer {
  /** Only supported value: "TerminateInstances". */
  TimerAction?: string;
  ActionTime?: string;
  /** Output-only. */
  ActionTimerId?: string;
  /** Output-only: UNDO | DOING | DONE. */
  Status?: string;
  /** Output-only. */
  InstanceId?: string;
}

/** The CVM actions ECF calls. The SDK client satisfies this structurally. */
export interface CvmClientLike {
  DescribeInstanceTypeConfigs(params: {
    Filters?: CvmFilter[];
  }): Promise<{ InstanceTypeConfigSet?: CvmInstanceTypeConfig[]; RequestId?: string }>;
  DescribeZones(): Promise<{ TotalCount?: number; ZoneSet?: CvmZoneInfo[]; RequestId?: string }>;
  DescribeZoneInstanceConfigInfos(params: {
    Filters?: CvmFilter[];
  }): Promise<{ InstanceTypeQuotaSet?: CvmInstanceTypeQuotaItem[]; RequestId?: string }>;
  RunInstances(params: CvmRunInstancesParams): Promise<{ InstanceIdSet?: string[]; RequestId?: string }>;
  DescribeInstances(
    params: CvmDescribeInstancesParams,
  ): Promise<{ TotalCount?: number; InstanceSet?: CvmInstance[]; RequestId?: string }>;
  TerminateInstances(params: { InstanceIds: string[] }): Promise<{ RequestId?: string }>;
  ImportInstancesActionTimer(params: {
    InstanceIds: string[];
    ActionTimer: { TimerAction?: string; ActionTime?: string };
  }): Promise<{ ActionTimerIds?: string[]; RequestId?: string }>;
  DescribeInstancesActionTimer(params: {
    InstanceIds?: string[];
    ActionTimerIds?: string[];
    TimerAction?: string;
    StatusList?: string[];
  }): Promise<{ ActionTimers?: CvmActionTimer[]; RequestId?: string }>;
  DeleteInstancesActionTimer(params: { ActionTimerIds: string[] }): Promise<{ RequestId?: string }>;
  /** Optional: admin-initiated node-image baking (CreateImage from an instance). */
  CreateImage?(params: { InstanceId: string; ImageName: string; ImageDescription?: string }): Promise<{ ImageId?: string; RequestId?: string }>;
  /** Optional: poll a custom image's state (ImageState: CREATING/NORMAL/CREATEFAILED). */
  DescribeImages?(params: { Filters?: CvmFilter[] }): Promise<{ TotalCount?: number; ImageSet?: { ImageId?: string; ImageState?: string }[]; RequestId?: string }>;
  /** Optional: break-glass SSH keypair import (§10.1). */
  ImportKeyPair?(params: { KeyName: string; ProjectId: number; PublicKey: string }): Promise<{ KeyId?: string; RequestId?: string }>;
  DescribeKeyPairs?(params: { Filters?: CvmFilter[] }): Promise<{ TotalCount?: number; KeyPairSet?: { KeyId?: string; KeyName?: string }[]; RequestId?: string }>;
  /** Optional: SG policy management for break-glass SSH. */
  CreateSecurityGroupPolicies?(params: {
    SecurityGroupId: string;
    Policies: { Ingress?: { Protocol?: string; Port?: string; CidrBlock?: string; Action?: string; PolicyDescription?: string }[] };
  }): Promise<{ RequestId?: string }>;
  DeleteSecurityGroupPolicies?(params: {
    SecurityGroupId: string;
    Policies: { Ingress?: { Protocol?: string; Port?: string; CidrBlock?: string; Action?: string }[] };
  }): Promise<{ RequestId?: string }>;
  DescribeSecurityGroupPolicies?(params: { SecurityGroupId: string }): Promise<{
    RequestId?: string;
    SecurityGroupPolicySet?: { Ingress?: { Protocol?: string; Port?: string; CidrBlock?: string; Action?: string; PolicyDescription?: string }[] };
  }>;
  /**
   * Optional: temporary EIP for break-glass SSH (§10.1, D001). ClientToken +
   * deterministic AddressName/tags make the allocation idempotent and
   * rediscoverable after a crash between allocate and local persistence.
   */
  AllocateAddresses?(params: {
    AddressCount: number;
    AddressChargeType?: string;
    InternetAccessible?: { InternetChargeType?: string; InternetMaxBandwidthOut?: number };
    ClientToken?: string;
    AddressName?: string;
    Tags?: CvmTag[];
  }): Promise<{ AddressSet?: { AddressId?: string; AddressIp?: string }[]; RequestId?: string }>;
  /** Optional: EIP rediscovery/ownership observation (D001). */
  DescribeAddresses?(params: { AddressIds?: string[]; Filters?: CvmFilter[] }): Promise<{ AddressSet?: CvmAddress[]; RequestId?: string }>;
  AssociateAddresses?(params: { InstanceId?: string; AddressId?: string }): Promise<{ RequestId?: string }>;
  DisassociateAddresses?(params: { AddressId?: string }): Promise<{ RequestId?: string }>;
  ReleaseAddresses?(params: { AddressIds: string[] }): Promise<{ RequestId?: string }>;
}

/** Injected per-region client factory (tests pass mocks; prod passes the SDK factory). */
export type CvmClientFactory = (region: string) => CvmClientLike | Promise<CvmClientLike>;

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export interface TencentCredential {
  secretId: string;
  secretKey: string;
}

/**
 * Credentials from env (§16.2): TENCENT_CLOUD_ACCESS_KEY_ID /
 * TENCENT_CLOUD_ACCESS_KEY_SECRET, with TENCENT_CLOUD_SECRET_ID /
 * TENCENT_CLOUD_SECRET_KEY as aliases. Missing → clear EcfError.
 */
export function tencentCredentialsFromEnv(env: Record<string, string | undefined> = process.env): TencentCredential {
  const secretId = env.TENCENT_CLOUD_ACCESS_KEY_ID ?? env.TENCENT_CLOUD_SECRET_ID;
  const secretKey = env.TENCENT_CLOUD_ACCESS_KEY_SECRET ?? env.TENCENT_CLOUD_SECRET_KEY;
  if (!secretId || !secretKey) {
    throw new EcfError(
      "unauthorized",
      "missing Tencent Cloud credentials: set TENCENT_CLOUD_ACCESS_KEY_ID + TENCENT_CLOUD_ACCESS_KEY_SECRET (aliases TENCENT_CLOUD_SECRET_ID/KEY)",
    );
  }
  return { secretId, secretKey };
}

/**
 * Default SDK-backed factory: dynamically imports tencentcloud-sdk-nodejs-cvm
 * (v4) and constructs one client per region:
 * `new cvm.v20170312.Client({ credential: { secretId, secretKey }, region })`.
 *
 * Import shape (live-verified): the package ships CJS as its Node entry and
 * re-exports via tslib __exportStar, so Node's ESM named-export detection can
 * miss `cvm` — read it from the default export with a named-export fallback.
 * The SDK client is cast to the structural interface; tests replace the whole
 * factory, so SDK classes are never loaded there.
 */
export function createSdkClientFactory(): CvmClientFactory {
  return async (region: string): Promise<CvmClientLike> => {
    type CvmNamespace = { v20170312: { Client: new (config: unknown) => unknown } };
    const mod = (await import("tencentcloud-sdk-nodejs-cvm")) as unknown as {
      cvm?: CvmNamespace;
      default?: { cvm?: CvmNamespace };
    };
    const cvm = mod.cvm ?? mod.default?.cvm;
    if (!cvm) {
      throw new EcfError("provider_error", "could not load tencentcloud-sdk-nodejs-cvm (cvm namespace missing)");
    }
    const credential = tencentCredentialsFromEnv();
    const client = new cvm.v20170312.Client({ region, credential });
    return client as CvmClientLike;
  };
}

// ---------------------------------------------------------------------------
// Error inspection helpers (SDK rejects with TencentCloudSDKHttpException,
// which carries the API error code in `.code`)
// ---------------------------------------------------------------------------

export function sdkErrorCode(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return "";
}

export function sdkErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string") return msg;
  }
  return String(err);
}

/** True when the API error code matches any prefix (case-sensitive Tencent codes). */
export function errorCodeMatches(err: unknown, ...prefixes: string[]): boolean {
  const code = sdkErrorCode(err);
  return prefixes.some((p) => code.startsWith(p));
}

/** Injectable sleep so retry tests never wait in real time. */
export type Sleeper = (ms: number) => Promise<void>;

export const realSleeper: Sleeper = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

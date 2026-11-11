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
import { EcfError, sanitizeErrorText } from "@ecf/contracts";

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
  DescribeImages?(params: { Filters?: CvmFilter[] }): Promise<{ TotalCount?: number; ImageSet?: { ImageId?: string; ImageState?: string; Architecture?: string; OsType?: string; OsName?: string; Platform?: string; ImageSize?: number }[]; RequestId?: string }>;
  /** Optional: break-glass SSH keypair import (§10.1). */
  ImportKeyPair?(params: { KeyName: string; ProjectId: number; PublicKey: string }): Promise<{ KeyId?: string; RequestId?: string }>;
  DescribeKeyPairs?(params: { Filters?: CvmFilter[] }): Promise<{ TotalCount?: number; KeyPairSet?: { KeyId?: string; KeyName?: string }[]; RequestId?: string }>;
  /**
   * Optional: SG policy management for break-glass SSH. VPC SDK actions in
   * production (bound by the composite factory, D001 review P1-01).
   */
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
   * VPC SDK actions in production (bound by the composite factory); the
   * associate/disassociate actions map to the VPC SDK's SINGULAR
   * AssociateAddress/DisassociateAddress spellings.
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
 * Default SDK-backed factory (D001 review P1-01): constructs BOTH the CVM
 * client (instance lifecycle) and the VPC client (EIP + security-group
 * policy operations — AllocateAddresses/DescribeAddresses/AssociateAddress/
 * DisassociateAddress/ReleaseAddresses and the *SecurityGroupPolicies family
 * are VPC API actions, not CVM ones) and returns a composite adapter that
 * satisfies CvmClientLike by explicit routing:
 *
 *   CVM SDK client  ← Describe-instance actions, RunInstances,
 *                     TerminateInstances, ActionTimer family, CreateImage,
 *                     DescribeImages, ImportKeyPair, DescribeKeyPairs
 *   VPC SDK client  ← AllocateAddresses, DescribeAddresses,
 *                     AssociateAddresses (→ AssociateAddress),
 *                     DisassociateAddresses (→ DisassociateAddress),
 *                     ReleaseAddresses, SecurityGroupPolicies family
 *
 * The real VPC SDK spells the bind/unbind actions SINGULAR
 * (`AssociateAddress`/`DisassociateAddress`); the structural interface keeps
 * the plural names, and the composite performs the rename — verified against
 * tencentcloud-sdk-nodejs-vpc@4.1.317 vpc_client.js (live 2026-09).
 *
 * When the VPC package cannot be loaded the composite is returned WITHOUT the
 * VPC-only methods: break-glass open/close then fails closed on the missing
 * capability (see lifecycle.ts) instead of silently skipping the release.
 */
export interface TencentSdkModules {
  cvm?: { v20170312: { Client: new (config: unknown) => unknown } };
  vpc?: { v20170312: { Client: new (config: unknown) => unknown } };
}

/** Injectable module source so factory-surface tests never load the real SDK. */
export type TencentSdkModuleLoader = () => Promise<TencentSdkModules>;

async function defaultSdkModuleLoader(): Promise<TencentSdkModules> {
  const cvmMod = (await import("tencentcloud-sdk-nodejs-cvm")) as unknown as {
    cvm?: TencentSdkModules["cvm"];
    default?: { cvm?: TencentSdkModules["cvm"] };
  };
  const vpcMod = (await import("tencentcloud-sdk-nodejs-vpc")) as unknown as {
    vpc?: TencentSdkModules["vpc"];
    default?: { vpc?: TencentSdkModules["vpc"] };
  };
  return {
    cvm: cvmMod.cvm ?? cvmMod.default?.cvm,
    vpc: vpcMod.vpc ?? vpcMod.default?.vpc,
  };
}

/** VPC-only actions routed onto a composite CvmClientLike (see createSdkClientFactory). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type VpcBackedClient = Record<string, (...args: any[]) => Promise<any>>;

const VPC_ONLY_ACTIONS: readonly { structural: string; sdk: string }[] = [
  { structural: "AllocateAddresses", sdk: "AllocateAddresses" },
  { structural: "DescribeAddresses", sdk: "DescribeAddresses" },
  { structural: "AssociateAddresses", sdk: "AssociateAddress" },
  { structural: "DisassociateAddresses", sdk: "DisassociateAddress" },
  { structural: "ReleaseAddresses", sdk: "ReleaseAddresses" },
  { structural: "CreateSecurityGroupPolicies", sdk: "CreateSecurityGroupPolicies" },
  { structural: "DeleteSecurityGroupPolicies", sdk: "DeleteSecurityGroupPolicies" },
  { structural: "DescribeSecurityGroupPolicies", sdk: "DescribeSecurityGroupPolicies" },
];

export function bindCompositeTencentClient(cvmClient: object, vpcClient?: object): CvmClientLike {
  const composite = Object.create(cvmClient) as CvmClientLike;
  if (vpcClient) {
    const vpc = vpcClient as VpcBackedClient;
    for (const { structural, sdk } of VPC_ONLY_ACTIONS) {
      const fn = vpc[sdk];
      if (typeof fn === "function") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (composite as any)[structural] = (...args: any[]) => fn.apply(vpcClient, args);
      }
    }
  }
  return composite;
}

export function createSdkClientFactory(loader: TencentSdkModuleLoader = defaultSdkModuleLoader): CvmClientFactory {
  return async (region: string): Promise<CvmClientLike> => {
    const mod = await loader();
    if (!mod.cvm) {
      throw new EcfError("provider_error", "could not load tencentcloud-sdk-nodejs-cvm (cvm namespace missing)");
    }
    const credential = tencentCredentialsFromEnv();
    const cvmClient = new mod.cvm.v20170312.Client({ region, credential }) as object;
    const vpcClient = mod.vpc ? (new mod.vpc.v20170312.Client({ region, credential }) as object) : undefined;
    return bindCompositeTencentClient(cvmClient, vpcClient);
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

/**
 * Secret-safe bounded error summary for surfaced provider errors and durable
 * `last_error` text (D001 review P2-02): provider error code first (it is a
 * short stable identifier), then a redacted, length-bounded message. Raw SDK
 * exception messages can embed request dumps and must never be persisted.
 */
export function sdkErrorSummary(err: unknown): string {
  const code = sdkErrorCode(err);
  const safe = sanitizeErrorText(sdkErrorMessage(err));
  return code ? `${code}: ${safe}` : safe;
}

/** True when the API error code matches any prefix (case-sensitive Tencent codes). */
export function errorCodeMatches(err: unknown, ...prefixes: string[]): boolean {
  const code = sdkErrorCode(err);
  return prefixes.some((p) => code.startsWith(p));
}

/** Injectable sleep so retry tests never wait in real time. */
export type Sleeper = (ms: number) => Promise<void>;

export const realSleeper: Sleeper = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

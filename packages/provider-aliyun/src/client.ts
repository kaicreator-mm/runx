import * as https from "node:https";
/**
 * SDK isolation boundary (§8.2 provider adapter).
 *
 * The real Alibaba Cloud SDKs (@alicloud/ecs20140526 v7.11.5 and
 * @alicloud/vpc20160428 v7.3.2 — CJS packages on top of @darabonba/typescript)
 * are isolated behind the minimal structural interfaces below so unit tests
 * never touch SDK classes and never need credentials or network (CONVENTIONS
 * rule 7). Only the actions ECF actually calls are modeled, with plain-object
 * params/results mirroring the SDK model field names (verified against the
 * SDKs' .d.ts).
 *
 * API knowledge is ported from the validated Python predecessor:
 * spotpick-ref/src/spotpick/providers/aliyun.py, aliyun_ops.py and
 * docs/05-aliyun.md (field-level gotchas from live runs).
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { EcfError, sanitizeErrorText } from "@ecf/contracts";
import { firstLine } from "./util.ts";

// ---------------------------------------------------------------------------
// Normalized API errors
// ---------------------------------------------------------------------------

/**
 * Every error crossing the client boundary is normalized to this shape so
 * provider logic can branch on the Aliyun error code without knowing anything
 * about tea/darabonba error internals.
 */
export class AliyunApiError extends Error {
  readonly code: string;
  readonly statusCode?: number;

  constructor(code: string, message: string, statusCode?: number) {
    super(message);
    this.name = "AliyunApiError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** Best-effort extraction of the Aliyun error code from any thrown value. */
export function sdkErrorCode(err: unknown): string {
  if (err instanceof AliyunApiError) return err.code;
  const e = err as { code?: unknown; Code?: unknown; data?: { Code?: unknown; code?: unknown } } | null;
  for (const candidate of [e?.code, e?.Code, e?.data?.Code, e?.data?.code]) {
    if (typeof candidate === "string" && candidate !== "") return candidate;
  }
  return "";
}

/** Normalize any thrown value (SDK/tea error, plain Error, string) to AliyunApiError. */
export function normalizeSdkError(err: unknown): AliyunApiError {
  if (err instanceof AliyunApiError) return err;
  const e = err as
    | { message?: unknown; statusCode?: unknown; data?: { Message?: unknown; statusCode?: unknown } }
    | null;
  const rawMessage =
    typeof e?.message === "string" && e.message !== ""
      ? e.message
      : typeof e?.data?.Message === "string" && e.data.Message !== ""
        ? e.data.Message
        : String(err);
  const statusCode =
    typeof e?.statusCode === "number"
      ? e.statusCode
      : typeof e?.data?.statusCode === "number"
        ? e.data.statusCode
        : undefined;
  return new AliyunApiError(sdkErrorCode(err) || "UnknownError", firstLine(rawMessage), statusCode);
}

/** Human-readable one-liner for result messages: "Code: message". */
export function apiErrorMessage(err: unknown): string {
  const code = sdkErrorCode(err);
  const message = err instanceof Error ? firstLine(err.message) : firstLine(String(err));
  return code !== "" ? `${code}: ${message}` : message;
}

/**
 * Secret-safe bounded error summary for surfaced provider errors and durable
 * `last_error` text (D001 review P2-02): provider error code first, then a
 * redacted, length-bounded first line. Raw SDK exception messages can embed
 * request dumps and must never be persisted.
 */
export function apiErrorSummary(err: unknown): string {
  const code = sdkErrorCode(err);
  const message = sanitizeErrorText(err instanceof Error ? err.message : String(err));
  return code !== "" ? `${code}: ${message}` : message;
}

// ---------------------------------------------------------------------------
// Plain-object mirrors of the SDK models ECF uses
// ---------------------------------------------------------------------------

export interface TagItem {
  key: string;
  value: string;
}

/** Convert a label record (§17.2) to Aliyun Tag entries. */
export function toTagItems(labels: Record<string, string>): TagItem[] {
  return Object.entries(labels).map(([key, value]) => ({ key, value }));
}

// -- market data -------------------------------------------------------------

export interface EcsInstanceTypeItem {
  instanceTypeId: string;
  cpuCoreCount?: number | null;
  /** GiB */
  memorySize?: number | null;
  gpuAmount?: number | null;
  gpuSpec?: string | null;
  /** "X86" | "ARM" */
  cpuArchitecture?: string | null;
}

export interface DescribeInstanceTypesParams {
  minimumCpuCoreCount?: number;
  maximumCpuCoreCount?: number;
  minimumMemorySize?: number;
  maximumMemorySize?: number;
  cpuArchitecture?: string;
  minimumGpuAmount?: number;
  maxResults?: number;
  nextToken?: string;
}

export interface DescribeInstanceTypesResult {
  instanceTypes: EcsInstanceTypeItem[];
  nextToken?: string | null;
}

export interface SpotAdviceResourceItem {
  instanceType?: string | null;
  /** Percentage number as seen live (e.g. 14.29 = 14.29%), NOT a fraction. */
  interruptionRate?: number | null;
  /** Band text: "0-3%", "3-5%", "5-10%", ">=10%". */
  interruptRateDesc?: string | null;
  /** Spot price as a percentage of the on-demand price (e.g. 17 ≈ 17%). */
  averageSpotDiscount?: number | null;
}

export interface SpotAdviceZoneItem {
  zoneId?: string | null;
  resources: SpotAdviceResourceItem[];
}

export interface DescribeSpotAdviceParams {
  regionId: string;
  minCores?: number;
  minMemory?: number;
  zoneId?: string;
}

export interface DescribeSpotAdviceResult {
  zones: SpotAdviceZoneItem[];
}

export interface SpotPricePointItem {
  zoneId?: string | null;
  instanceType?: string | null;
  spotPrice?: number | null;
  /** On-demand (pay-as-you-go) price — the API returns both in one record. */
  originPrice?: number | null;
  timestamp?: string | null;
}

export interface DescribeSpotPriceHistoryParams {
  regionId: string;
  instanceType: string;
  networkType?: string;
  osType?: string;
  startTime?: string;
  zoneId?: string;
}

export interface DescribeSpotPriceHistoryResult {
  currency?: string | null;
  prices: SpotPricePointItem[];
}

export interface SupportedResourceItem {
  value?: string | null;
  status?: string | null;
  statusCategory?: string | null;
}

export interface AvailableZoneItem {
  zoneId?: string | null;
  status?: string | null;
  supportedResources: SupportedResourceItem[];
}

export interface DescribeAvailableResourceParams {
  regionId: string;
  zoneId?: string;
  instanceType: string;
  instanceChargeType: string;
  spotStrategy: string;
  destinationResource?: string;
}

export interface DescribeAvailableResourceResult {
  zones: AvailableZoneItem[];
}

// -- instance lifecycle -------------------------------------------------------

export interface RunInstancesSystemDisk {
  category: string;
  size: number;
  /** ESSD performance level ("PL0" for small disks — docs/design.md D8). */
  performanceLevel?: string;
}

export interface RunInstancesParams {
  regionId: string;
  zoneId?: string;
  instanceType: string;
  imageId: string;
  instanceChargeType: string;
  /** "SpotAsPriceGo" for spot; omit for on-demand. */
  spotStrategy?: string;
  /** Protection period in hours (1 → PROTECTION_SECONDS). */
  spotDuration?: number;
  systemDisk: RunInstancesSystemDisk;
  /** Omit / 0 for private workers (§10.1 default); "PayByTraffic" only with a public IP. */
  internetChargeType?: string;
  internetMaxBandwidthOut?: number;
  securityGroupId: string;
  vSwitchId: string;
  keyPairName?: string;
  instanceName: string;
  autoReleaseTime: string;
  amount: number;
  clientToken: string;
  dryRun: boolean;
  tags: TagItem[];
  /** Must be Base64-encoded by the caller (Aliyun API requirement). */
  userData?: string;
}

export interface RunInstancesResult {
  instanceIds: string[];
  requestId?: string | null;
}

export interface InstanceItem {
  instanceId: string;
  status?: string | null;
  regionId?: string | null;
  zoneId?: string | null;
  instanceType?: string | null;
  privateIpAddress?: string | null;
  publicIpAddress?: string | null;
  vpcId?: string | null;
  /** Security groups the instance belongs to (break-glass SSH targets the first). */
  securityGroupIds?: string[];
  /** OperationLocks LockReason values, e.g. "Recycling" for spot reclamation. */
  lockReasons: string[];
  tags: Record<string, string>;
  autoReleaseTime?: string | null;
  creationTime?: string | null;
  instanceChargeType?: string | null;
  spotStrategy?: string | null;
}

export interface DescribeInstancesParams {
  regionId: string;
  instanceIds?: string[];
  tagFilters?: TagItem[];
  maxResults?: number;
  nextToken?: string;
}

export interface DescribeInstancesResult {
  instances: InstanceItem[];
  nextToken?: string | null;
}

export interface ModifyInstanceAutoReleaseTimeParams {
  regionId?: string;
  instanceId: string;
  autoReleaseTime: string;
}

export interface DeleteInstanceParams {
  instanceId: string;
  force?: boolean;
}

/**
 * Spot/system events for an instance. NOTE: the task spec named
 * "DescribeInstancesOperationRecords"; that action does not exist in
 * ecs20140526@7.11.5 — spot reclamation surfaces as a system event
 * (InstanceFailure.Reclaim) through DescribeInstanceHistoryEvents, which is
 * what this mirrors. Used best-effort only (observe() ignores failures).
 */
export interface InstanceSystemEventItem {
  instanceId?: string | null;
  eventId?: string | null;
  eventType?: string | null;
  eventCycleStatus?: string | null;
  eventPublishTime?: string | null;
  /** Scheduled time of the reclamation/maintenance, if announced. */
  notBefore?: string | null;
  reason?: string | null;
}

export interface DescribeInstanceHistoryEventsParams {
  regionId: string;
  instanceId?: string;
  instanceEventCycleStatus?: string[];
  maxResults?: number;
  nextToken?: string;
}

export interface DescribeInstanceHistoryEventsResult {
  events: InstanceSystemEventItem[];
  nextToken?: string | null;
}

// -- network / provisioning ----------------------------------------------------

export interface VpcItem {
  vpcId: string;
  cidrBlock?: string | null;
  isDefault?: boolean | null;
  status?: string | null;
}

export interface DescribeVpcsParams {
  regionId: string;
  isDefault?: boolean;
}

export interface VSwitchItem {
  vSwitchId: string;
  vSwitchName?: string | null;
  zoneId?: string | null;
  cidrBlock?: string | null;
  status?: string | null;
}

export interface DescribeVSwitchesParams {
  regionId: string;
  vpcId?: string;
  vSwitchId?: string;
}

export interface SecurityGroupItem {
  securityGroupId: string;
  securityGroupName?: string | null;
}

export interface DescribeSecurityGroupsParams {
  regionId: string;
  vpcId?: string;
  securityGroupName?: string;
  tagFilters?: TagItem[];
}

export interface CreateSecurityGroupParams {
  regionId: string;
  vpcId: string;
  securityGroupName: string;
  description?: string;
  tags: TagItem[];
  clientToken?: string;
}

export interface SecurityGroupPermissionItem {
  ipProtocol?: string | null;
  portRange?: string | null;
  sourceCidrIp?: string | null;
  description?: string | null;
  direction?: string | null;
}

export interface DescribeSecurityGroupAttributeParams {
  regionId: string;
  securityGroupId: string;
  direction?: string;
  /** Opaque Aliyun NextToken returned by the previous page. */
  nextToken?: string;
  /** Bounded page size; ECS documents 10..1000. */
  maxResults?: number;
}

export interface DescribeSecurityGroupAttributeResult {
  regionId?: string | null;
  securityGroupId?: string | null;
  permissions: SecurityGroupPermissionItem[];
  /** Empty string is the explicit terminal-page marker when paging is enabled. */
  nextToken?: string;
}

export interface SecurityGroupRuleParams {
  regionId: string;
  securityGroupId: string;
  ipProtocol: string;
  portRange: string;
  sourceCidrIp: string;
  description?: string;
}

export interface KeyPairItem {
  keyPairName: string;
}

export interface DescribeKeyPairsParams {
  regionId: string;
  keyPairName?: string;
}

export interface ImportKeyPairParams {
  regionId: string;
  keyPairName: string;
  publicKeyBody: string;
  tags: TagItem[];
}

export interface CreateVSwitchParams {
  regionId: string;
  zoneId: string;
  vpcId: string;
  cidrBlock: string;
  vSwitchName: string;
  description?: string;
  tags: TagItem[];
  clientToken?: string;
}

// ---------------------------------------------------------------------------
// Structural client interfaces (the ONLY surface the rest of the package sees)
// ---------------------------------------------------------------------------

/** EIP as DescribeEipAddresses reports it (break-glass SSH, §10.1 / D001). */
export interface EipAddressItem {
  allocationId: string;
  ipAddress: string | null;
  name: string | null;
  status: string | null;
  /** Associated ECS instance id; null/empty when the EIP is unattached. */
  instanceId: string | null;
  tags: Record<string, string>;
}

export interface DescribeEipAddressesParams {
  regionId: string;
  /** Exact allocation id lookup. */
  allocationId?: string;
  /** Exact EIP name lookup (deterministic ECF identity rediscovery, D001). */
  eipName?: string;
  /** Filter by the associated ECS instance. */
  associatedInstanceId?: string;
}

export interface DescribeEipAddressesResult {
  eips: EipAddressItem[];
}

export interface EcsClientLike {
  describeInstanceTypes(params: DescribeInstanceTypesParams): Promise<DescribeInstanceTypesResult>;
  describeSpotAdvice(params: DescribeSpotAdviceParams): Promise<DescribeSpotAdviceResult>;
  describeSpotPriceHistory(params: DescribeSpotPriceHistoryParams): Promise<DescribeSpotPriceHistoryResult>;
  describeAvailableResource(params: DescribeAvailableResourceParams): Promise<DescribeAvailableResourceResult>;
  runInstances(params: RunInstancesParams): Promise<RunInstancesResult>;
  describeInstances(params: DescribeInstancesParams): Promise<DescribeInstancesResult>;
  modifyInstanceAutoReleaseTime(params: ModifyInstanceAutoReleaseTimeParams): Promise<void>;
  deleteInstance(params: DeleteInstanceParams): Promise<void>;
  /** Best-effort interruption/system events; optional — observe() degrades gracefully. */
  describeInstanceHistoryEvents?(params: DescribeInstanceHistoryEventsParams): Promise<DescribeInstanceHistoryEventsResult>;
  describeVpcs(params: DescribeVpcsParams): Promise<{ vpcs: VpcItem[] }>;
  describeVSwitches(params: DescribeVSwitchesParams): Promise<{ vSwitches: VSwitchItem[] }>;
  describeSecurityGroups(params: DescribeSecurityGroupsParams): Promise<{ securityGroups: SecurityGroupItem[] }>;
  createSecurityGroup(params: CreateSecurityGroupParams): Promise<{ securityGroupId: string }>;
  describeSecurityGroupAttribute(params: DescribeSecurityGroupAttributeParams): Promise<DescribeSecurityGroupAttributeResult>;
  authorizeSecurityGroup(params: SecurityGroupRuleParams): Promise<void>;
  revokeSecurityGroup(params: SecurityGroupRuleParams): Promise<void>;
  describeKeyPairs(params: DescribeKeyPairsParams): Promise<{ keyPairs: KeyPairItem[] }>;
  importKeyPair(params: ImportKeyPairParams): Promise<void>;
  /** Optional: admin-initiated node-image baking (CreateImage from an instance). */
  createImage?(params: {
    regionId: string;
    instanceId: string;
    imageName: string;
    description?: string;
    tags?: { key: string; value: string }[];
  }): Promise<{ imageId: string }>;
  /** Optional: poll a custom image's status (Creating → Available / Error…). */
  describeImages?(params: { regionId: string; imageId: string }): Promise<{ images: { imageId: string; status: string; architecture?: string; osType?: string; platform?: string; sizeGib?: number | null }[] }>;
}

export interface VpcClientLike {
  createVSwitch(params: CreateVSwitchParams): Promise<{ vSwitchId: string }>;
  /**
   * Optional EIP lifecycle for break-glass SSH (§10.1, D001): clientToken +
   * deterministic name/tags make the allocation idempotent and rediscoverable
   * after a crash between allocate and local persistence.
   */
  allocateEipAddress?(params: {
    regionId: string;
    bandwidthMbps: number;
    name?: string;
    clientToken?: string;
    tags?: TagItem[];
  }): Promise<{ allocationId: string; eipAddress: string }>;
  /** Rediscovery/ownership observation by allocation id or deterministic name (D001). */
  describeEipAddresses?(params: DescribeEipAddressesParams): Promise<DescribeEipAddressesResult>;
  associateEipAddress?(params: { regionId: string; allocationId: string; instanceId: string }): Promise<void>;
  unassociateEipAddress?(params: { regionId: string; allocationId: string; instanceId: string }): Promise<void>;
  releaseEipAddress?(params: { regionId: string; allocationId: string }): Promise<void>;
}

export interface AliyunClients {
  ecs: EcsClientLike;
  vpc: VpcClientLike;
}

/** Region → clients. Tests inject fakes; production uses createSdkClientFactory(). */
export type AliyunClientFactory = (region: string) => AliyunClients | Promise<AliyunClients>;

// ---------------------------------------------------------------------------
// Credentials + default SDK-backed factory
// ---------------------------------------------------------------------------

export interface AliyunCredentials {
  accessKeyId: string;
  accessKeySecret: string;
}

/**
 * Credentials come from ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET
 * (same as the Python predecessor; use a RAM user scoped to the needed actions, §16.2).
 */
export function aliyunCredentialsFromEnv(env: Record<string, string | undefined> = process.env): AliyunCredentials {
  const accessKeyId = env.ALIBABA_CLOUD_ACCESS_KEY_ID;
  const accessKeySecret = env.ALIBABA_CLOUD_ACCESS_KEY_SECRET;
  if (!accessKeyId || !accessKeySecret) {
    throw new EcfError(
      "provider_error",
      "missing Aliyun credentials: set ALIBABA_CLOUD_ACCESS_KEY_ID and ALIBABA_CLOUD_ACCESS_KEY_SECRET",
    );
  }
  return { accessKeyId, accessKeySecret };
}

// The SDK packages are loaded lazily via createRequire and handled as untyped:
// they are CJS (module.exports.default = client class, model classes are named
// exports), and everything crosses this boundary as plain objects anyway.
type SdkClientCtor = new (config: Record<string, unknown>) => SdkClient;
type SdkClient = Record<string, (...args: any[]) => Promise<{ body?: any }>>;
type SdkModels = Record<string, new (map?: Record<string, any>) => Record<string, any>>;

/** Connection-level transients observed against the live API (flaky resets mid-TLS,
 * slow catalog pages). Safe to retry: all mutating calls carry ClientToken or are
 * idempotent by nature (Delete/AutoReleaseTime). */
const TRANSIENT_NET = /ECONNRESET|EPIPE|ETIMEDOUT|EAI_AGAIN|ReadTimeout|ConnectTimeout|aborted|socket hang up/i;

async function callSdk<T>(fn: () => Promise<{ body?: T }>): Promise<T | undefined> {
  let lastErr: unknown;
  for (const delayMs of [0, 250, 750]) {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    try {
      const resp = await fn();
      return resp?.body;
    } catch (err) {
      lastErr = err;
      const msg = String((err as { message?: string })?.message ?? err);
      const code = String((err as { code?: string })?.code ?? "");
      if (!TRANSIENT_NET.test(msg) && !TRANSIENT_NET.test(code)) break;
    }
  }
  throw normalizeSdkError(lastErr);
}

/** Checked access into the untyped SDK client (noUncheckedIndexedAccess + version-drift guard). */
function sdkMethod(sdk: SdkClient, name: string): (...args: any[]) => Promise<{ body?: any }> {
  const fn = sdk[name];
  if (typeof fn !== "function") {
    throw new EcfError("provider_error", `aliyun SDK client has no method ${name} (SDK version drift?)`);
  }
  // SDK methods are class prototypes that call this.<method>WithOptions
  // internally — an unbound reference loses `this` and explodes at call time.
  return fn.bind(sdk);
}

/** Checked access into the untyped SDK model constructors. */
function sdkModelCtor(models: SdkModels, name: string): new (map?: Record<string, any>) => Record<string, any> {
  const ctor = models[name];
  if (typeof ctor !== "function") {
    throw new EcfError("provider_error", `aliyun SDK has no request model ${name} (SDK version drift?)`);
  }
  return ctor;
}

export interface SdkClientFactoryOptions {
  /** Defaults to aliyunCredentialsFromEnv() on every call. */
  credentials?: AliyunCredentials;
  /** Optional endpoint override per region (defaults to SDK endpoint resolution). */
  endpointFor?: (region: string) => string | undefined;
}

/**
 * Default factory: builds real SDK-backed clients for a region. The SDKs are
 * required lazily so importing this package never loads them (tests, CLI
 * startup without Aliyun enabled).
 */
/**
 * V02 E3 (#664, defect #11): raw signed RunInstances bypassing the Aliyun SDK.
 * The SDK's Tea/darabonba serialization mangles AutoReleaseTime (live-verified:
 * raw HTTP with the same ISO-8601 UTC string succeeds; SDK → InvalidAutoReleaseTime.Malformed).
 */
async function runInstancesViaHttp(
  creds: { accessKeyId: string; accessKeySecret: string },
  endpointFor: ((region: string) => string | undefined) | undefined,
  p: RunInstancesParams,
): Promise<{ instanceIds: string[]; requestId: string | null }> {
  const { createHmac, randomUUID } = await import("node:crypto");
  const enc = (v: string): string =>
    encodeURIComponent(v).replace(/\+/g, "%20").replace(/\*/g, "%2A").replace(/%7E/g, "~")
      .replace(/!/g, "%21").replace(/'/g, "%27").replace(/\(/g, "%28").replace(/\)/g, "%29");
  const params: Record<string, string> = {
    Format: "JSON", Version: "2014-05-26", Action: "RunInstances",
    AccessKeyId: creds.accessKeyId, SignatureMethod: "HMAC-SHA1", SignatureVersion: "1.0",
    SignatureNonce: randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    RegionId: p.regionId, ZoneId: p.zoneId ?? "", InstanceType: p.instanceType, ImageId: p.imageId,
    InstanceChargeType: p.instanceChargeType ?? "PostPaid",
    SecurityGroupId: p.securityGroupId, VSwitchId: p.vSwitchId,
    InstanceName: p.instanceName, AutoReleaseTime: (() => {
      const raw = new Date(p.autoReleaseTime ?? "");
      // Buffer +10min: the lifecycle clamps to exactly now+30min, but the
      // subprocess execution delay makes it <30min from the API's perspective.
      const base = Number.isNaN(raw.getTime()) ? Date.now() : raw.getTime();
      return new Date(Math.max(base, Date.now() + 40 * 60_000)).toISOString().replace(/\.\d{3}Z$/, "Z");
    })(),
    Amount: String(p.amount), ClientToken: p.clientToken ?? "",
    "SystemDisk.Category": p.systemDisk.category,
    "SystemDisk.Size": String(p.systemDisk.size),
    "SystemDisk.PerformanceLevel": p.systemDisk.performanceLevel ?? "PL0",
    InternetMaxBandwidthOut: String(p.internetMaxBandwidthOut),
  };
  if (p.spotStrategy != null) params.SpotStrategy = p.spotStrategy;
  if (p.keyPairName != null) params.KeyPairName = p.keyPairName;
  if (p.dryRun === true) params.DryRun = "true";
  if (p.internetChargeType != null) params.InternetChargeType = p.internetChargeType;
  if (p.userData != null) params.UserData = Buffer.from(p.userData, "utf8").toString("base64");
  for (const [i, t] of p.tags.entries()) {
    params[`Tag.${i + 1}.Key`] = t.key;
    params[`Tag.${i + 1}.Value`] = t.value;
  }
  const sorted = Object.keys(params).sort().map(k => `${enc(k)}=${enc(params[k] as string)}`).join("&");
  const sig = createHmac("sha1", `${creds.accessKeySecret}&`).update(`POST&%2F&${enc(sorted)}`).digest("base64");
  const endpoint = endpointFor?.(p.regionId) ?? `ecs.${p.regionId}.aliyuncs.com`;
  // V02 E3 defect #12: BOTH fetch() AND node:https.request() hang inside the
  // MCP server's async tool handler context (live-verified on the Cell CP —
  // the identical code works perfectly in a standalone process). The only
  // reliable bypass is a child process (curl), which runs outside the
  // MCP framework's event loop entirely. Write body to a temp file to avoid
  // shell quoting issues with URL-encoded content (--data-binary @file).
  const { promisify } = await import("node:util");
  const execAsync = promisify((await import("node:child_process")).exec);
  // V02 E3: node subprocess with fetch (proven working in standalone processes;
  // curl shell quoting and SDK async context both corrupt the request)
  const requestUrl = `https://${endpoint}/`;
  const requestBody = `${sorted}&${enc("Signature")}=${enc(sig)}`;
  const scriptFile = `/tmp/runx-ri-${Date.now()}.mjs`;
  const { writeFileSync: wf, unlinkSync: uf } = await import("node:fs");
  wf(scriptFile, `
    const body = ${JSON.stringify(requestBody)};
    fetch(${JSON.stringify(requestUrl)}, {
      method: "POST",
      headers: {"content-type": "application/x-www-form-urlencoded"},
      body: body
    }).then(r => r.json()).then(j => {
      console.log(JSON.stringify(j));
      process.exit(0);
    }).catch(e => {
      console.error(e.message);
      process.exit(1);
    });
  `, "utf8");
  let body: Record<string, any>;
  try {
    const { stdout } = await execAsync(`node ${scriptFile}`, { timeout: 30_000, maxBuffer: 1024 * 1024 });
    body = JSON.parse(stdout.trim()) as Record<string, any>;
  } catch (e: any) {
    throw new EcfError("provider_error", `RunInstances node-subprocess error: ${e.message ?? String(e)}`);
  } finally {
    try { uf(scriptFile); } catch { /* best effort */ }
  }
  if (body.Code) {
    throw new EcfError("provider_error", `RunInstances failed: ${String(body.Code)} ${String(body.Message ?? "")}`.trim());
  }
  return {
    instanceIds: (body?.InstanceIdSets?.InstanceIdSet ?? []) as string[],
    requestId: (body?.RequestId as string) ?? null,
  };
}

export function createSdkClientFactory(options: SdkClientFactoryOptions = {}): AliyunClientFactory {
  let loaded: { ecsCtor: SdkClientCtor; vpcCtor: SdkClientCtor; ecsModels: SdkModels; vpcModels: SdkModels } | null =
    null;
  const loadSdk = () => {
    const req = createRequire(import.meta.url);
    const ecsPkg = req("@alicloud/ecs20140526") as Record<string, any>;
    const vpcPkg = req("@alicloud/vpc20160428") as Record<string, any>;
    return {
      ecsCtor: (ecsPkg.default ?? ecsPkg) as SdkClientCtor,
      vpcCtor: (vpcPkg.default ?? vpcPkg) as SdkClientCtor,
      ecsModels: ecsPkg as SdkModels,
      vpcModels: vpcPkg as SdkModels,
    };
  };
  return (region: string): AliyunClients => {
    // V02 E3 (#664, defect #13): eager SDK load at first factory invocation.
    // The lazy `loaded ??= loadSdk()` pattern let a silent CJS-require failure
    // inside the CP async context bubble up as a retryable error, keeping the
    // lease in Acquiring forever with RunInstances never reached. Loading
    // eagerly surfaces any module-resolution failure immediately.
    if (loaded == null) {
      try {
        loaded = loadSdk();
      } catch (err) {
        throw new EcfError(
          "provider_error",
          `aliyun SDK module load failed (eager): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const factoryCreds = options.credentials ?? aliyunCredentialsFromEnv();
    const factoryEndpointFor = options.endpointFor;
    const credentials = factoryCreds;
    // The openapi-core Client constructor only reads config properties
    // (verified against @alicloud/openapi-core@1.0.8), so a plain object is
    // enough — no need to import the SDK Config class itself.
    const config: Record<string, unknown> = {
      accessKeyId: credentials.accessKeyId,
      accessKeySecret: credentials.accessKeySecret,
      regionId: region,
      // Live catalog pages (MaxResults=1600) routinely exceed the SDK's 3s
      // default read timeout — observed ReadTimeout(3000) against cn-hangzhou.
      readTimeout: 20_000,
      connectTimeout: 10_000,
    };
    const endpoint = options.endpointFor?.(region) ?? `ecs.${region}.aliyuncs.com`;
    if (endpoint) config.endpoint = endpoint;
    // The VPC product has its own endpoints — sending vpc API calls (e.g.
    // CreateVSwitch, 2016-04-28) to an ecs.<region> endpoint fails with
    // `InvalidVersion: Specified parameter Version is not valid` (observed
    // live in ap-southeast-1 when provisionNetwork auto-created a vSwitch).
    const vpcConfig: Record<string, unknown> = { ...config, endpoint: `vpc.${region}.aliyuncs.com` };
    return {
      ecs: wrapEcsClient(new loaded.ecsCtor(config), loaded.ecsModels),
      vpc: wrapVpcClient(new loaded.vpcCtor(vpcConfig), loaded.vpcModels),
    };
  };
}

// ---------------------------------------------------------------------------
// SDK → structural adapters (plain objects in, plain objects out)
// ---------------------------------------------------------------------------

export function wrapEcsClient(sdk: SdkClient, models: SdkModels): EcsClientLike {
  return {
    async describeInstanceTypes(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeInstanceTypes")(
          new (sdkModelCtor(models, "DescribeInstanceTypesRequest"))({
            minimumCpuCoreCount: p.minimumCpuCoreCount,
            maximumCpuCoreCount: p.maximumCpuCoreCount,
            minimumMemorySize: p.minimumMemorySize,
            maximumMemorySize: p.maximumMemorySize,
            cpuArchitecture: p.cpuArchitecture,
            minimumGPUAmount: p.minimumGpuAmount,
            maxResults: p.maxResults ?? 1600,
            nextToken: p.nextToken,
          }),
        ),
      );
      const items: any[] = body?.instanceTypes?.instanceType ?? [];
      return {
        instanceTypes: items.map((t) => ({
          instanceTypeId: String(t?.instanceTypeId ?? ""),
          cpuCoreCount: t?.cpuCoreCount ?? null,
          memorySize: t?.memorySize ?? null,
          gpuAmount: t?.GPUAmount ?? t?.gpuAmount ?? null,
          gpuSpec: t?.GPUSpec ?? t?.gpuSpec ?? null,
          cpuArchitecture: t?.cpuArchitecture ?? null,
        })),
        nextToken: body?.nextToken ?? null,
      };
    },

    async describeSpotAdvice(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeSpotAdvice")(
          new (sdkModelCtor(models, "DescribeSpotAdviceRequest"))({
            regionId: p.regionId,
            minCores: p.minCores,
            minMemory: p.minMemory,
            zoneId: p.zoneId,
          }),
        ),
      );
      const zones: any[] = body?.availableSpotZones?.availableSpotZone ?? [];
      return {
        zones: zones.map((z) => ({
          zoneId: z?.zoneId ?? null,
          resources: (z?.availableSpotResources?.availableSpotResource ?? []).map((r: any) => ({
            instanceType: r?.instanceType ?? null,
            interruptionRate: r?.interruptionRate ?? null,
            interruptRateDesc: r?.interruptRateDesc ?? null,
            averageSpotDiscount: r?.averageSpotDiscount ?? null,
          })),
        })),
      };
    },

    async describeSpotPriceHistory(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeSpotPriceHistory")(
          new (sdkModelCtor(models, "DescribeSpotPriceHistoryRequest"))({
            regionId: p.regionId,
            instanceType: p.instanceType,
            networkType: p.networkType,
            OSType: p.osType,
            startTime: p.startTime,
            zoneId: p.zoneId,
          }),
        ),
      );
      const points: any[] = body?.spotPrices?.spotPriceType ?? [];
      return {
        currency: body?.currency ?? null,
        prices: points.map((pt) => ({
          zoneId: pt?.zoneId ?? null,
          instanceType: pt?.instanceType ?? null,
          spotPrice: pt?.spotPrice ?? null,
          originPrice: pt?.originPrice ?? null,
          timestamp: pt?.timestamp ?? null,
        })),
      };
    },

    async describeAvailableResource(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeAvailableResource")(
          new (sdkModelCtor(models, "DescribeAvailableResourceRequest"))({
            regionId: p.regionId,
            zoneId: p.zoneId,
            destinationResource: p.destinationResource ?? "InstanceType",
            instanceChargeType: p.instanceChargeType,
            instanceType: p.instanceType,
            spotStrategy: p.spotStrategy,
          }),
        ),
      );
      const zones: any[] = body?.availableZones?.availableZone ?? [];
      return {
        zones: zones.map((z) => ({
          zoneId: z?.zoneId ?? null,
          status: z?.status ?? null,
          supportedResources: (z?.availableResources?.availableResource ?? []).flatMap(
            (r: any) =>
              (r?.supportedResources?.supportedResource ?? []).map((sr: any) => ({
                value: sr?.value ?? null,
                status: sr?.status ?? null,
                statusCategory: sr?.statusCategory ?? null,
              })),
          ),
        })),
      };
    },

    async runInstances(p) {
      return runInstancesViaHttp(aliyunCredentialsFromEnv(), undefined, p);
    },

    async describeInstances(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeInstances")(
          new (sdkModelCtor(models, "DescribeInstancesRequest"))({
            regionId: p.regionId,
            // DescribeInstances InstanceIds is a JSON array string (docs/05-aliyun.md).
            instanceIds: p.instanceIds ? JSON.stringify(p.instanceIds) : undefined,
            tag: p.tagFilters?.map((t) => ({ key: t.key, value: t.value })),
            maxResults: p.maxResults,
            nextToken: p.nextToken,
          }),
        ),
      );
      const items: any[] = body?.instances?.instance ?? [];
      return {
        instances: items.map((i) => ({
          instanceId: String(i?.instanceId ?? ""),
          status: i?.status ?? null,
          regionId: i?.regionId ?? null,
          zoneId: i?.zoneId ?? null,
          instanceType: i?.instanceType ?? null,
          privateIpAddress: i?.vpcAttributes?.privateIpAddress?.ipAddress?.[0] ?? null,
          // Private instances carry an EMPTY publicIpAddress array and often an
          // empty-string EipAddress.IpAddress — normalize both to null so the
          // `public_ip != null` private-launch guards (MCP image builder /
          // quarantine) read "no public IP" instead of "" (R9 physical E3
          // finding #5: observe returned public_ip:"" and the builder's
          // private-guard broke every poll before the ACK check).
          publicIpAddress: i?.publicIpAddress?.ipAddress?.[0] || i?.eipAddress?.ipAddress || null,
          vpcId: i?.vpcAttributes?.vpcId ?? null,
          securityGroupIds: (i?.securityGroupIds?.securityGroupId ?? []).map((s: any) => String(s ?? "")).filter((s: string) => s !== ""),
          lockReasons: (i?.operationLocks?.lockReason ?? [])
            .map((l: any) => String(l?.lockReason ?? ""))
            .filter((r: string) => r !== ""),
          tags: Object.fromEntries(
            (i?.tags?.tag ?? []).map((t: any) => [String(t?.tagKey ?? ""), String(t?.tagValue ?? "")]),
          ),
          autoReleaseTime: i?.autoReleaseTime ?? null,
          creationTime: i?.creationTime ?? null,
          instanceChargeType: i?.instanceChargeType ?? null,
          spotStrategy: i?.spotStrategy ?? null,
        })),
        nextToken: body?.nextToken ?? null,
      };
    },

    async modifyInstanceAutoReleaseTime(p) {
      await callSdk(() =>
        sdkMethod(sdk, "modifyInstanceAutoReleaseTime")(
          new (sdkModelCtor(models, "ModifyInstanceAutoReleaseTimeRequest"))({
            regionId: p.regionId,
            instanceId: p.instanceId,
            autoReleaseTime: p.autoReleaseTime,
          }),
        ),
      );
    },

    async deleteInstance(p) {
      await callSdk(() =>
        sdkMethod(sdk, "deleteInstance")(new (sdkModelCtor(models, "DeleteInstanceRequest"))({ instanceId: p.instanceId, force: p.force ?? true })),
      );
    },

    async describeInstanceHistoryEvents(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeInstanceHistoryEvents")(
          new (sdkModelCtor(models, "DescribeInstanceHistoryEventsRequest"))({
            regionId: p.regionId,
            instanceId: p.instanceId,
            instanceEventCycleStatus: p.instanceEventCycleStatus,
            maxResults: p.maxResults,
            nextToken: p.nextToken,
          }),
        ),
      );
      const items: any[] = body?.instanceSystemEventSet?.instanceSystemEventType ?? [];
      return {
        events: items.map((e) => ({
          instanceId: e?.instanceId ?? null,
          eventId: e?.eventId ?? null,
          eventType: e?.eventType?.code ?? e?.eventType?.name ?? null,
          eventCycleStatus: e?.eventCycleStatus?.code ?? e?.eventCycleStatus?.name ?? null,
          eventPublishTime: e?.eventPublishTime ?? null,
          notBefore: e?.notBefore ?? null,
          reason: e?.reason ?? null,
        })),
        nextToken: body?.nextToken ?? null,
      };
    },

    async describeVpcs(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeVpcs")(new (sdkModelCtor(models, "DescribeVpcsRequest"))({ regionId: p.regionId, isDefault: p.isDefault })),
      );
      const items: any[] = body?.vpcs?.vpc ?? [];
      return {
        vpcs: items.map((v) => ({
          vpcId: String(v?.vpcId ?? ""),
          cidrBlock: v?.cidrBlock ?? null,
          isDefault: v?.isDefault ?? null,
          status: v?.status ?? null,
        })),
      };
    },

    async describeVSwitches(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeVSwitches")(
          new (sdkModelCtor(models, "DescribeVSwitchesRequest"))({ regionId: p.regionId, vpcId: p.vpcId, vSwitchId: p.vSwitchId }),
        ),
      );
      const items: any[] = body?.vSwitches?.vSwitch ?? [];
      return {
        vSwitches: items.map((s) => ({
          vSwitchId: String(s?.vSwitchId ?? ""),
          vSwitchName: s?.vSwitchName ?? null,
          zoneId: s?.zoneId ?? null,
          cidrBlock: s?.cidrBlock ?? null,
          status: s?.status ?? null,
        })),
      };
    },

    async describeSecurityGroups(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeSecurityGroups")(
          new (sdkModelCtor(models, "DescribeSecurityGroupsRequest"))({
            regionId: p.regionId,
            vpcId: p.vpcId,
            securityGroupName: p.securityGroupName,
            tag: p.tagFilters?.map((t) => ({ key: t.key, value: t.value })),
          }),
        ),
      );
      const items: any[] = body?.securityGroups?.securityGroup ?? [];
      return {
        securityGroups: items.map((g) => ({
          securityGroupId: String(g?.securityGroupId ?? ""),
          securityGroupName: g?.securityGroupName ?? null,
        })),
      };
    },

    async createSecurityGroup(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "createSecurityGroup")(
          new (sdkModelCtor(models, "CreateSecurityGroupRequest"))({
            regionId: p.regionId,
            vpcId: p.vpcId,
            securityGroupName: p.securityGroupName,
            description: p.description,
            clientToken: p.clientToken,
            tag: p.tags.map((t) => ({ key: t.key, value: t.value })),
          }),
        ),
      );
      return { securityGroupId: String(body?.securityGroupId ?? "") };
    },

    async describeSecurityGroupAttribute(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeSecurityGroupAttribute")(
          new (sdkModelCtor(models, "DescribeSecurityGroupAttributeRequest"))({
            regionId: p.regionId,
            securityGroupId: p.securityGroupId,
            direction: p.direction,
            nextToken: p.nextToken,
            maxResults: p.maxResults,
          }),
        ),
      );
      const rawPermissions = body?.permissions?.permission;
      if (!Array.isArray(rawPermissions)) {
        throw new EcfError("validation", "Aliyun security-group readback permissions were missing or malformed");
      }
      const rawNextToken: unknown = body?.nextToken;
      if (p.maxResults !== undefined && typeof rawNextToken !== "string") {
        throw new EcfError("validation", "Aliyun paged security-group readback omitted its NextToken marker");
      }
      const regionId = typeof body?.regionId === "string" ? body.regionId : null;
      const securityGroupId = typeof body?.securityGroupId === "string" ? body.securityGroupId : null;
      if (p.maxResults !== undefined &&
          (regionId !== p.regionId || securityGroupId !== p.securityGroupId)) {
        throw new EcfError("validation", "Aliyun paged security-group readback identity did not match the request");
      }
      return {
        regionId,
        securityGroupId,
        ...(typeof rawNextToken === "string" ? { nextToken: rawNextToken } : {}),
        permissions: rawPermissions.map((r: any) => ({
          ipProtocol: r?.ipProtocol ?? null,
          portRange: r?.portRange ?? null,
          sourceCidrIp: r?.sourceCidrIp ?? null,
          description: r?.description ?? null,
          direction: r?.direction ?? null,
        })),
      };
    },

    async authorizeSecurityGroup(p) {
      await callSdk(() =>
        sdkMethod(sdk, "authorizeSecurityGroup")(
          new (sdkModelCtor(models, "AuthorizeSecurityGroupRequest"))({
            regionId: p.regionId,
            securityGroupId: p.securityGroupId,
            ipProtocol: p.ipProtocol,
            portRange: p.portRange,
            sourceCidrIp: p.sourceCidrIp,
            description: p.description,
          }),
        ),
      );
    },

    async revokeSecurityGroup(p) {
      await callSdk(() =>
        sdkMethod(sdk, "revokeSecurityGroup")(
          new (sdkModelCtor(models, "RevokeSecurityGroupRequest"))({
            regionId: p.regionId,
            securityGroupId: p.securityGroupId,
            ipProtocol: p.ipProtocol,
            portRange: p.portRange,
            sourceCidrIp: p.sourceCidrIp,
          }),
        ),
      );
    },

    async describeKeyPairs(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeKeyPairs")(new (sdkModelCtor(models, "DescribeKeyPairsRequest"))({ regionId: p.regionId, keyPairName: p.keyPairName })),
      );
      const items: any[] = body?.keyPairs?.keyPair ?? [];
      return { keyPairs: items.map((k) => ({ keyPairName: String(k?.keyPairName ?? "") })) };
    },

    async importKeyPair(p) {
      await callSdk(() =>
        sdkMethod(sdk, "importKeyPair")(
          new (sdkModelCtor(models, "ImportKeyPairRequest"))({
            regionId: p.regionId,
            keyPairName: p.keyPairName,
            publicKeyBody: p.publicKeyBody,
            tag: p.tags.map((t) => ({ key: t.key, value: t.value })),
          }),
        ),
      );
    },

    async createImage(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "createImage")(
          new (sdkModelCtor(models, "CreateImageRequest"))({
            regionId: p.regionId,
            instanceId: p.instanceId,
            imageName: p.imageName,
            description: p.description,
            tag: p.tags?.map((t) => ({ key: t.key, value: t.value })),
          }),
        ),
      );
      if (!body?.imageId) throw new EcfError("provider_error", `aliyun CreateImage returned no ImageId for instance ${p.instanceId}`);
      return { imageId: String(body.imageId) };
    },

    async describeImages(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeImages")(
          new (sdkModelCtor(models, "DescribeImagesRequest"))({
            regionId: p.regionId,
            imageId: [p.imageId],
          }),
        ),
      );
      const items: any[] = body?.images?.image ?? [];
      return {
        images: items.map((i) => ({
          imageId: String(i?.imageId ?? ""),
          status: String(i?.status ?? ""),
          architecture: typeof i?.architecture === "string" ? i.architecture : undefined,
          osType: typeof i?.osType === "string" ? i.osType : undefined,
          platform: typeof i?.platform === "string" ? i.platform : undefined,
          sizeGib: typeof i?.size === "number" ? i.size : Number.isFinite(Number(i?.size)) ? Number(i.size) : null,
        })),
      };
    },
  };
}

export function wrapVpcClient(sdk: SdkClient, models: SdkModels): VpcClientLike {
  return {
    async createVSwitch(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "createVSwitch")(
          new (sdkModelCtor(models, "CreateVSwitchRequest"))({
            regionId: p.regionId,
            zoneId: p.zoneId,
            vpcId: p.vpcId,
            cidrBlock: p.cidrBlock,
            vSwitchName: p.vSwitchName,
            description: p.description,
            clientToken: p.clientToken,
            tag: p.tags.map((t) => ({ key: t.key, value: t.value })),
          }),
        ),
      );
      return { vSwitchId: String(body?.vSwitchId ?? "") };
    },

    async allocateEipAddress(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "allocateEipAddress")(
          new (sdkModelCtor(models, "AllocateEipAddressRequest"))({
            regionId: p.regionId,
            bandwidth: p.bandwidthMbps,
            internetChargeType: "PayByTraffic",
            eipName: p.name,
            // D001: deterministic idempotency — a retried allocation with the
            // same token can never create a second break-glass EIP.
            clientToken: p.clientToken,
            tag: p.tags?.map((t) => ({ key: t.key, value: t.value })),
          }),
        ),
      );
      if (!body?.allocationId || !body?.eipAddress) {
        throw new EcfError("provider_error", "aliyun AllocateEipAddress returned no AllocationId/EipAddress");
      }
      return { allocationId: String(body.allocationId), eipAddress: String(body.eipAddress) };
    },

    async describeEipAddresses(p) {
      const body = await callSdk(() =>
        sdkMethod(sdk, "describeEipAddresses")(
          new (sdkModelCtor(models, "DescribeEipAddressesRequest"))({
            regionId: p.regionId,
            allocationId: p.allocationId,
            eipName: p.eipName,
            associatedInstanceId: p.associatedInstanceId,
            pageSize: 50,
          }),
        ),
      );
      const items: any[] = body?.eipAddresses?.eipAddress ?? [];
      return {
        eips: items.map((e) => ({
          allocationId: String(e?.allocationId ?? ""),
          ipAddress: e?.ipAddress ?? null,
          name: e?.name ?? null,
          status: e?.status ?? null,
          instanceId: e?.instanceId ?? null,
          tags: Object.fromEntries(
            (e?.tags?.tag ?? []).map((t: any) => [String(t?.key ?? ""), String(t?.value ?? "")]),
          ),
        })),
      };
    },

    async associateEipAddress(p) {
      await callSdk(() =>
        sdkMethod(sdk, "associateEipAddress")(
          new (sdkModelCtor(models, "AssociateEipAddressRequest"))({
            regionId: p.regionId,
            allocationId: p.allocationId,
            instanceId: p.instanceId,
          }),
        ),
      );
    },

    async unassociateEipAddress(p) {
      await callSdk(() =>
        sdkMethod(sdk, "unassociateEipAddress")(
          new (sdkModelCtor(models, "UnassociateEipAddressRequest"))({
            regionId: p.regionId,
            allocationId: p.allocationId,
            instanceId: p.instanceId,
          }),
        ),
      );
    },

    async releaseEipAddress(p) {
      await callSdk(() =>
        sdkMethod(sdk, "releaseEipAddress")(
          new (sdkModelCtor(models, "ReleaseEipAddressRequest"))({
            regionId: p.regionId,
            allocationId: p.allocationId,
          }),
        ),
      );
    },
  };
}

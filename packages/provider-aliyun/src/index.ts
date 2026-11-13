/**
 * @ecf/provider-aliyun — Aliyun ECS provider (§8.2 Elastic Compute / Spotpick).
 *
 * Implements the contracts `Provider` (market data + lifecycle) and `GcSupport`
 * (§17.5). Workers are private by default (§10.1, AC3); acquires are
 * idempotent via the lease's deterministic client token (§17.1, AC8); every
 * instance carries a provider-side deadman switch (AutoReleaseTime, §17.4);
 * releases verify ownership labels before deleting (§17.6).
 *
 * The cloud SDK is isolated behind structural client interfaces (client.ts) —
 * tests inject fakes, production uses createSdkClientFactory() with
 * ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET.
 */
import { EcfError } from "@ecf/contracts";
import type {
  AcquireResult,
  CellNetworkProvider,
  CellNetworkReconcileInput,
  CellNetworkReconcileDiff,
  ComputeLease,
  ComputeOffer,
  ComputeRequirement,
  GcSupport,
  ImageBakingProvider,
  LaunchSpec,
  ManagedResource,
  ObserveResult,
  Provider,
  ProviderFacts,
  ProviderImageDetails,
  ReleaseResult,
  RenewResult,
  SshCloseSshInput,
  SshCloseSshResult,
  SshKeyState,
  SshOpenSshInput,
  SshOpenSshResult,
} from "@ecf/contracts";
import { createSdkClientFactory } from "./client.ts";
import type { AliyunClientFactory } from "./client.ts";
import {
  DEFAULT_MAX_TYPES_PER_REGION,
  DEFAULT_REGIONS,
  DEFAULT_WORKERS,
  PROVIDER_NAME,
  providerFacts as buildProviderFacts,
} from "./facts.ts";
import { listManagedResources } from "./gc.ts";
import { reconcileCellSecurityGroupIngress as reconcileCellSecurityGroupIngressWithClients } from "./ops.ts";
import { AliyunLifecycle } from "./lifecycle.ts";
import { listOffersFor } from "./offers.ts";
import { checkOfferStock } from "./stock.ts";
import { systemClock } from "./util.ts";
import type { Clock, Sleeper } from "./util.ts";

export interface AliyunProviderConfig {
  /** Deployment id for resource labels (§17.2) and GC/release ownership (§17.5/§17.6). Required. */
  deployment: string;
  /** Account label carried on offers (informational). */
  account?: string;
  /** Inject fake clients in tests; defaults to the real SDK-backed factory. */
  clientFactory?: AliyunClientFactory;
  /** Primary region (P10: MVP is single main region); fallback for leases without one. */
  defaultRegion?: string;
  /** Override the default region list used when a requirement names no regions. */
  regions?: readonly string[];
  /** Catalog bound: max candidate types priced per region (Python: 30). */
  maxTypesPerRegion?: number;
  /** Concurrency cap for per-region market-data queries (Python: 6). */
  workers?: number;
  /** DryRun RunInstances before the real call (D5). Default true. */
  dryRun?: boolean;
  /** Auto-provision vSwitch/security group in acquire when missing (requires spec.zone). Default false. */
  provisionNetwork?: boolean;
  /** OpenSSH public key; when set, instances bind the `ecf-worker` keypair (break-glass SSH, §10.1). */
  sshPublicKey?: string;
  /** Admin-managed keys (lazy, overrides sshPublicKey). */
  sshKeyState?: SshKeyState;
  /** Public bandwidth (Mbps) when spec.network.public_ip === true (§10.1). Default 10. */
  publicBandwidthMbps?: number;
  /** Injectable clock (tests). */
  now?: Clock;
  /** Injectable sleeper for retry/poll loops (tests). */
  sleeper?: Sleeper;
  /** DeleteInstance retry window on IncorrectInstanceStatus.Initializing. */
  deleteRetryIntervalMs?: number;
  deleteTimeoutMs?: number;
}

export class AliyunProvider implements Provider, GcSupport, CellNetworkProvider, ImageBakingProvider {
  readonly name: string = PROVIDER_NAME;
  readonly account: string;
  readonly deployment: string;
  /**
   * Non-fatal per-region problems (a region whose API calls failed must not
   * hide the others). listOffers() clears this at the start of each call;
   * listManaged() appends so a sweeper sees everything it collected.
   */
  readonly warnings: string[] = [];

  private readonly clientFactory: AliyunClientFactory;
  private readonly regions: readonly string[];
  private readonly defaultRegion: string | undefined;
  private readonly maxTypesPerRegion: number;
  private readonly workers: number;
  private readonly now: Clock;
  private readonly lifecycle: AliyunLifecycle;

  constructor(config: AliyunProviderConfig) {
    if (!config.deployment) {
      throw new EcfError("validation", "aliyun provider requires a deployment id (resource labels, §17.2)");
    }
    this.account = config.account ?? "";
    this.deployment = config.deployment;
    this.clientFactory = config.clientFactory ?? createSdkClientFactory();
    this.regions = config.regions ?? DEFAULT_REGIONS;
    this.defaultRegion = config.defaultRegion;
    this.maxTypesPerRegion = config.maxTypesPerRegion ?? DEFAULT_MAX_TYPES_PER_REGION;
    this.workers = config.workers ?? DEFAULT_WORKERS;
    this.now = config.now ?? systemClock;
    this.lifecycle = new AliyunLifecycle({
      clientFactory: this.clientFactory,
      deployment: config.deployment,
      defaultRegion: config.defaultRegion,
      sshPublicKey: config.sshPublicKey,
      sshKeyState: config.sshKeyState,
      now: this.now,
      sleeper: config.sleeper,
      dryRun: config.dryRun,
      provisionNetwork: config.provisionNetwork,
      publicBandwidthMbps: config.publicBandwidthMbps,
      deleteRetryIntervalMs: config.deleteRetryIntervalMs,
      deleteTimeoutMs: config.deleteTimeoutMs,
    });
  }

  // -- MarketDataProvider -----------------------------------------------------

  defaultRegions(): readonly string[] {
    return this.regions;
  }

  providerFacts(): ProviderFacts {
    return buildProviderFacts(this.regions);
  }

  async listOffers(req: ComputeRequirement): Promise<ComputeOffer[]> {
    this.warnings.length = 0;
    return listOffersFor(this.clientFactory, req, {
      account: this.account,
      maxTypesPerRegion: this.maxTypesPerRegion,
      workers: this.workers,
      defaultRegions: this.regions,
      now: this.now,
      warnings: this.warnings,
    });
  }

  async checkStock(offer: ComputeOffer): Promise<boolean> {
    if (offer.provider !== PROVIDER_NAME) {
      throw new EcfError("validation", `offer ${offer.offer_id} is not an aliyun offer`);
    }
    const { ecs } = await this.clientFactory(offer.region);
    return checkOfferStock(ecs, offer);
  }

  // -- ProviderLifecycle (§17) --------------------------------------------------

  async createImageFromInstance(input: { region: string; instanceId: string; name: string }): Promise<{ imageId: string }> {
    return this.lifecycle.createImageFromInstance(input);
  }

  async imageStatus(input: { region: string; imageId: string }): Promise<"creating" | "available" | "failed" | "unknown"> {
    return this.lifecycle.imageStatus(input);
  }

  async imageDetails(input: { region: string; imageId: string }): Promise<ProviderImageDetails | null> {
    return this.lifecycle.imageDetails(input);
  }

  async openSsh(input: SshOpenSshInput): Promise<SshOpenSshResult> {
    return this.lifecycle.openSsh(input);
  }

  async closeSsh(input: SshCloseSshInput): Promise<SshCloseSshResult> {
    return this.lifecycle.closeSsh(input);
  }

  async reconcileCellSecurityGroupIngress(input: CellNetworkReconcileInput): Promise<CellNetworkReconcileDiff> {
    if (input.deployment !== this.deployment) {
      throw new EcfError("validation", "Cell SG reconcile deployment does not match this Aliyun provider");
    }
    const clients = await this.clientFactory(input.regionId);
    return reconcileCellSecurityGroupIngressWithClients(clients, input);
  }

  acquire(lease: ComputeLease, spec: LaunchSpec): Promise<AcquireResult> {
    return this.lifecycle.acquire(lease, spec);
  }

  observe(lease: ComputeLease): Promise<ObserveResult> {
    return this.lifecycle.observe(lease);
  }

  renew(lease: ComputeLease, expiresAt: string): Promise<RenewResult> {
    return this.lifecycle.renew(lease, expiresAt);
  }

  release(lease: ComputeLease): Promise<ReleaseResult> {
    return this.lifecycle.release(lease);
  }

  // -- GcSupport (§17.5) ---------------------------------------------------------

  listManaged(deployment: string, region?: string): Promise<ManagedResource[]> {
    return listManagedResources(
      {
        clientFactory: this.clientFactory,
        defaultRegion: this.defaultRegion,
        regions: this.regions,
        workers: this.workers,
        warnings: this.warnings,
      },
      deployment,
      region,
    );
  }
}

export function createAliyunProvider(config: AliyunProviderConfig): AliyunProvider {
  return new AliyunProvider(config);
}

// ---------------------------------------------------------------------------
// Public API surface
// ---------------------------------------------------------------------------

export {
  AliyunApiError,
  aliyunCredentialsFromEnv,
  apiErrorMessage,
  createSdkClientFactory,
  normalizeSdkError,
  sdkErrorCode,
  toTagItems,
  wrapEcsClient,
  wrapVpcClient,
} from "./client.ts";
export type {
  AliyunClientFactory,
  AliyunClients,
  AliyunCredentials,
  CreateVSwitchParams,
  DeleteInstanceParams,
  DescribeInstancesParams,
  DescribeInstancesResult,
  EcsClientLike,
  EcsInstanceTypeItem,
  InstanceItem,
  InstanceSystemEventItem,
  ModifyInstanceAutoReleaseTimeParams,
  RunInstancesParams,
  RunInstancesResult,
  SpotAdviceResourceItem,
  SpotPricePointItem,
  TagItem,
  VpcClientLike,
} from "./client.ts";

export {
  ALIYUN_TO_ARCH,
  ARCH_TO_ALIYUN,
  adviceKey,
  fetchSpotAdvice,
  latestPerZone,
  listInstanceTypes,
  listOffersFor,
  offerIdFor,
  parseRate,
  regionOffers,
  PRICE_LOOKBACK_HOURS,
} from "./offers.ts";
export type { InstanceTypeCandidate, ListOffersOptions, SpotAdviceEntry, SpotAdviceIndex } from "./offers.ts";

export { checkOfferStock } from "./stock.ts";

export { AliyunLifecycle } from "./lifecycle.ts";
export type { LifecycleConfig } from "./lifecycle.ts";

export {
  BREAK_GLASS_RULE_DESCRIPTION,
  ECF_KEY_PAIR_NAME,
  ECF_SECURITY_GROUP_NAME,
  cidrsOverlap,
  ecfVSwitchName,
  ensureKeyPair,
  ensureSecurityGroup,
  ensureVSwitch,
  findFreeSubnet24,
  intToIpv4,
  ipv4ToInt,
  parseIpv4Cidr,
} from "./ops.ts";
export type {
  EnsureKeyPairOptions,
  EnsureSecurityGroupOptions,
  EnsureSecurityGroupResult,
  EnsureVSwitchOptions,
  EnsureVSwitchResult,
} from "./ops.ts";

export { listManagedResources } from "./gc.ts";
export type { ListManagedOptions } from "./gc.ts";

export {
  BILLING_INCREMENT_SECONDS,
  CATALOG_REGION,
  DEFAULT_MAX_TYPES_PER_REGION,
  DEFAULT_PUBLIC_BANDWIDTH_MBPS,
  DEFAULT_REGIONS,
  DEFAULT_WORKERS,
  MIN_BILLABLE_SECONDS,
  MIN_LIFETIME_SECONDS,
  NOTICE_SECONDS,
  PROTECTION_SECONDS,
  PROVIDER_NAME,
  TTL_MIN_LEAD_SECONDS,
  providerFacts,
} from "./facts.ts";

export { defaultSleeper, mapLimit, systemClock, toAliyunUtc } from "./util.ts";
export type { Clock, Sleeper } from "./util.ts";

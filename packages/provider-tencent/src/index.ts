/**
 * @ecf/provider-tencent — Tencent Cloud CVM elastic provider (§8.2, §27
 * 腾讯云 Burst). Implements contracts `Provider` + `GcSupport`.
 *
 * The CVM SDK is isolated behind CvmClientLike (see client.ts); every code
 * path takes an injected client factory, so tests run with mocks only — no
 * credentials, no network (CONVENTIONS rule 7).
 */
import { nowIso } from "@ecf/contracts";
import type {
  AcquireResult,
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
  Timestamp,
} from "@ecf/contracts";
import { createSdkClientFactory, realSleeper } from "./client.ts";
import type { CvmClientFactory, Sleeper } from "./client.ts";
import { TENCENT_DEFAULT_REGIONS, tencentProviderFacts } from "./facts.ts";
import { listManagedAcrossRegions } from "./gc.ts";
import { TencentLifecycle } from "./lifecycle.ts";
import { checkOfferStock, collectOffers, DEFAULT_SPOT_DISCOUNT_FALLBACK } from "./offers.ts";

export interface TencentProviderConfig {
  /** Value of the ecf:deployment tag; ownership boundary for acquire/GC/release (§17.2, §17.6). */
  deployment: string;
  /** Region used when a lease/spec carries none. Defaults to the first default region. */
  defaultRegion?: string;
  /** Account label surfaced on offers (opaque string, e.g. sub-account id). */
  account?: string;
  /** Injectable client factory; defaults to the SDK-backed factory (env credentials). */
  clientFactory?: CvmClientFactory;
  /** Spot estimate multiplier when the pricing API has no SPOTPAID price (default 0.2). */
  spotDiscountFallback?: number;
  /** OpenSSH public key; when set, instances bind the `ecf_worker` keypair (break-glass SSH, §10.1). */
  sshPublicKey?: string;
  /** Admin-managed keys (lazy, overrides sshPublicKey). */
  sshKeyState?: SshKeyState;
  /** Injectable sleep for release retries (tests use fakes). */
  sleeper?: Sleeper;
  /** Injectable clock (tests use fixed timestamps). */
  now?: () => Timestamp;
  /** Receives per-region non-fatal failures (offers/GC region isolation). */
  onWarn?: (warning: string) => void;
  maxReleaseRetries?: number;
  releaseRetryDelayMs?: number;
  /**
   * Provider-side deadman via CVM action timers (§17.4, default true):
   * acquire schedules 定时销毁 at lease expiry, renew resets it, release
   * cleans it up. Disable to fall back to sweeper + local reaper only
   * (renew then reports "unsupported").
   */
  actionTimerDeadman?: boolean;
}

export class TencentProvider implements Provider, GcSupport, ImageBakingProvider {
  readonly name = "tencent";
  readonly account: string;
  readonly deployment: string;
  readonly defaultRegion: string;
  readonly actionTimerDeadman: boolean;

  private readonly factory: CvmClientFactory;
  private readonly spotDiscountFallback: number;
  private readonly now: () => Timestamp;
  private readonly onWarn?: (warning: string) => void;
  private readonly lifecycle: TencentLifecycle;

  constructor(config: TencentProviderConfig) {
    this.deployment = config.deployment;
    this.account = config.account ?? "";
    this.defaultRegion = config.defaultRegion ?? TENCENT_DEFAULT_REGIONS[0] ?? "ap-guangzhou";
    this.factory = config.clientFactory ?? createSdkClientFactory();
    this.spotDiscountFallback = config.spotDiscountFallback ?? DEFAULT_SPOT_DISCOUNT_FALLBACK;
    this.now = config.now ?? nowIso;
    this.onWarn = config.onWarn;
    this.actionTimerDeadman = config.actionTimerDeadman ?? true;
    this.lifecycle = new TencentLifecycle(this.factory, {
      deployment: this.deployment,
      defaultRegion: this.defaultRegion,
      sshPublicKey: config.sshPublicKey,
      sshKeyState: config.sshKeyState,
      sleeper: config.sleeper ?? realSleeper,
      now: this.now,
      maxReleaseRetries: config.maxReleaseRetries,
      releaseRetryDelayMs: config.releaseRetryDelayMs,
      actionTimerDeadman: this.actionTimerDeadman,
      onWarn: this.onWarn,
    });
  }

  defaultRegions(): readonly string[] {
    return TENCENT_DEFAULT_REGIONS;
  }

  providerFacts(): ProviderFacts {
    return tencentProviderFacts({ actionTimerDeadman: this.actionTimerDeadman });
  }

  /** Every offer that may satisfy `req` (§7.2). Region failures → warnings, never a throw. */
  async listOffers(req: ComputeRequirement): Promise<ComputeOffer[]> {
    const { offers, warnings } = await collectOffers(this.factory, req.regions, req, {
      account: this.account,
      spotDiscountFallback: this.spotDiscountFallback,
      now: this.now,
    });
    for (const w of warnings) this.onWarn?.(w);
    return offers;
  }

  /** Right before launch: can this exact offer be bought now? (P6) */
  async checkStock(offer: ComputeOffer): Promise<boolean> {
    return checkOfferStock(this.factory, offer);
  }

  acquire(lease: ComputeLease, spec: LaunchSpec): Promise<AcquireResult> {
    return this.lifecycle.acquire(lease, spec);
  }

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

  observe(lease: ComputeLease): Promise<ObserveResult> {
    return this.lifecycle.observe(lease);
  }

  /**
   * Reset the provider-side deadman (CVM action timer) to `expiresAt` (§17.4);
   * "unsupported" when actionTimerDeadman is disabled.
   */
  renew(lease: ComputeLease, expiresAt: string): Promise<RenewResult> {
    return this.lifecycle.renew(lease, expiresAt);
  }

  release(lease: ComputeLease): Promise<ReleaseResult> {
    return this.lifecycle.release(lease);
  }

  /** GcSupport (§17.5): provider-side resources tagged for this deployment. */
  async listManaged(deployment: string, region?: string): Promise<ManagedResource[]> {
    const { resources, warnings } = await listManagedAcrossRegions(
      this.factory,
      deployment,
      region ? [region] : undefined,
    );
    for (const w of warnings) this.onWarn?.(w);
    return resources;
  }
}

export function createTencentProvider(config: TencentProviderConfig): TencentProvider {
  return new TencentProvider(config);
}

export * from "./client.ts";
export * from "./facts.ts";
export * from "./offers.ts";
export * from "./lifecycle.ts";
export * from "./gc.ts";

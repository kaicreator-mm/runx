/**
 * Provider contract (§8.2): market data + lifecycle. Spotpick owns Elastic
 * providers only; the fixed pool lives in the control plane (§8.1).
 *
 * P6: the Control Plane catalog is for fast decisions — the final truth of an
 * acquire is the real provider API result.
 */
import { z } from "zod";
import { ArchSchema, BillingSchema, ComputeOfferSchema, ComputeRequirementSchema, IsolationSchema } from "./compute.ts";
import type { Arch, ComputeOffer, ComputeRequirement } from "./compute.ts";
import type { AcquireResult, ComputeLease, ObserveResult, ReleaseResult, RenewResult } from "./lease.ts";
import { NodeImageRevisionRefSchema } from "./runtime.ts";
import type { NodeImageRevisionRef } from "./runtime.ts";
import { EgressClassSchema } from "./network.ts";
import type { CellSecurityGroupPlan } from "./cell-profile.ts";

// ---------------------------------------------------------------------------
// Launch spec: what the control plane asks a provider to acquire.
// ---------------------------------------------------------------------------

export const LaunchNetworkSchema = z.object({
  /** Workers default to NO public IPv4 (§10.1, AC3). */
  public_ip: z.boolean().default(false),
  vpc_id: z.string().nullish(),
  subnet_id: z.string().nullish(),
  security_group_id: z.string().nullish(),
  egress_class: EgressClassSchema.default("registries"),
  /** Egress gateway / proxy endpoint the worker should use, if any. */
  egress_gateway: z.string().nullish(),
});
export type LaunchNetwork = z.infer<typeof LaunchNetworkSchema>;

export const LaunchSpecSchema = z.object({
  region: z.string(),
  zone: z.string().nullish(),
  instance_type: z.string(),
  billing: BillingSchema,
  arch: ArchSchema.default("x86_64"),
  isolation: IsolationSchema.default("vm"),
  node_image: NodeImageRevisionRefSchema.nullish(),
  system_disk_gib: z.number().int().positive().default(5),
  network: LaunchNetworkSchema.prefault({}),
  key_pair_name: z.string().nullish(),
  /** Break-glass SSH key NAME chosen by the job (resolved by the provider). */
  ssh_key: z.string().nullish(),
  user_data: z.string().nullish(),
  /** Provider-side deadman switch (§17.4): auto-release at this time. */
  ttl_minutes: z.number().int().positive().default(60),
  labels: z.record(z.string(), z.string()).prefault({}),
  purpose: z.string().default("job"),
});
export type LaunchSpec = z.infer<typeof LaunchSpecSchema>;

// ---------------------------------------------------------------------------
// Provider facts (§7.2 billing/interruption/TTL fields at the provider level)
// ---------------------------------------------------------------------------

export const ProviderFactsSchema = z.object({
  provider: z.string(),
  regions: z.array(z.string()).default([]),
  supports: z
    .object({
      spot: z.boolean().default(true),
      on_demand: z.boolean().default(true),
      dry_run: z.boolean().default(false),
      auto_release_time: z.boolean().default(false),
      private_ip_only: z.boolean().default(true),
      spot_interruption_notice: z.boolean().default(false),
    })
    .prefault({}),
  billing_rules: z
    .object({
      min_billable_seconds: z.number().nonnegative().default(0),
      billing_increment_seconds: z.number().positive().default(3600),
      currency: z.string().default("CNY"),
    })
    .prefault({}),
  interruption: z
    .object({
      protection_seconds_default: z.number().nonnegative().default(0),
      notice_seconds: z.number().nonnegative().default(0),
    })
    .prefault({}),
  ttl: z
    .object({
      /** Minimum lead time before expiry the provider needs to accept a renew. */
      min_lead_seconds: z.number().nonnegative().default(60),
      max_seconds: z.number().positive().nullish(),
    })
    .prefault({}),
});
export type ProviderFacts = z.infer<typeof ProviderFactsSchema>;

// ---------------------------------------------------------------------------
// Interfaces implemented by provider packages (aliyun, tencent, fake).
// ---------------------------------------------------------------------------

export interface ProviderLifecycle {
  /**
   * Acquire the resource described by `spec` for `lease`. MUST be idempotent:
   * use a deterministic client token derived from (lease_id, epoch) so retries
   * never create duplicates (§17.1, AC8).
   */
  acquire(lease: ComputeLease, spec: LaunchSpec): Promise<AcquireResult>;
  /** Observe the real provider-side state of the lease's resource. */
  observe(lease: ComputeLease): Promise<ObserveResult>;
  /** Extend the provider-side deadman switch (e.g. AutoReleaseTime). */
  renew(lease: ComputeLease, expiresAt: string): Promise<RenewResult>;
  /**
   * Release the resource. NotFound MUST be reported as "not_found" (which the
   * engine treats as success). Verify ownership labels before deleting (§17.6).
   */
  release(lease: ComputeLease): Promise<ReleaseResult>;
}

export interface MarketDataProvider {
  readonly name: string;
  readonly account: string;
  defaultRegions(): readonly string[];
  providerFacts(): ProviderFacts;
  /** Every offer that may satisfy `req`, with current prices. */
  listOffers(req: ComputeRequirement): Promise<ComputeOffer[]>;
  /** Right before launch: can this exact offer be bought now? */
  checkStock(offer: ComputeOffer): Promise<boolean>;
}

export interface Provider extends MarketDataProvider, ProviderLifecycle {}

/**
 * Optional cloud capability for reconciling a Cell-owned private ingress plan.
 * It is deliberately separate from ProviderLifecycle: unsupported providers
 * must be detected explicitly and proxy-enabled Cells must fail closed.
 */
export interface CellNetworkReconcileInput {
  regionId: string;
  vpcId: string;
  deployment: string;
  securityGroupId: string;
  cellId: string;
  plan: CellSecurityGroupPlan;
}

export interface CellNetworkReconcileRule {
  regionId: string;
  securityGroupId: string;
  ipProtocol: string;
  portRange: string;
  sourceCidrIp: string;
  description?: string;
}

export interface CellNetworkReconcileDiff {
  readonly marker: string;
  readonly authorize: readonly CellNetworkReconcileRule[];
  readonly revoke: readonly CellNetworkReconcileRule[];
}

export interface CellNetworkProvider {
  reconcileCellSecurityGroupIngress(input: CellNetworkReconcileInput): Promise<CellNetworkReconcileDiff>;
}

export function isCellNetworkProvider(value: unknown): value is CellNetworkProvider {
  return value !== null && typeof value === "object" &&
    typeof (value as { reconcileCellSecurityGroupIngress?: unknown }).reconcileCellSecurityGroupIngress === "function";
}

/**
 * Optional provider capability (implemented by aliyun/tencent, discovered via
 * `"createImageFromInstance" in provider`): bake a custom machine image from a
 * RUNNING instance's system disk — admin-initiated node-image builds (AC5).
 * Both clouds make this async: create returns an image id, then poll
 * imageStatus until "available" / "failed" / undefined (unknown/gone).
 */
export interface ProviderImageDetails {
  image_id: string;
  /** Normalized guest OS family; null means the provider did not prove it. */
  platform: "linux" | "windows" | null;
  /** Provider-reported guest architecture; null means unknown/unmapped. */
  arch: Arch | null;
  /** Provider-reported system image size in GiB; null means unavailable. */
  system_disk_gib: number | null;
}

export interface ImageBakingProvider {
  createImageFromInstance(input: { region: string; instanceId: string; name: string }): Promise<{ imageId: string }>;
  imageStatus(input: { region: string; imageId: string }): Promise<"creating" | "available" | "failed" | "unknown">;
  /** Authoritative provider metadata readback; callers must fail closed on null facts. */
  imageDetails(input: { region: string; imageId: string }): Promise<ProviderImageDetails | null>;
}

/**
 * Optional provider capability: temporary break-glass SSH access to a running
 * instance (§10.1) — authorize exactly one high port (see sshPortFor) from one
 * source CIDR, attaching a temporary public IP when the instance has none.
 *
 * D001 durability: the caller (CLI orchestration, which owns the Control
 * Plane store) passes a deterministic `operationId`; the provider derives its
 * own idempotent, rediscoverable allocation identity from it (Aliyun
 * ClientToken + EIP name, Tencent ClientToken + AddressName/tags). Providers
 * return the observed allocation identity so the caller can persist it before
 * any further mutation; `allocationId` on input lets a restarted caller resume
 * the same provider resource instead of allocating a second one. Destructive
 * release requires positive ECF ownership evidence — a public IP alone is
 * never ownership.
 */
export interface SshOpenSshInput {
  region: string;
  instanceId: string;
  port: number;
  sourceCidr: string;
  /** Deterministic break-glass operation identity (see breakGlassOperationId). */
  operationId: string;
  /** Previously observed provider allocation id for this operation (resume/reconcile). */
  allocationId?: string | null;
}

export interface SshOpenSshResult {
  publicIp: string | null;
  eipAttached: boolean;
  /** Provider allocation id once observed (null when no temporary EIP was needed). */
  allocationId?: string | null;
  /** Deterministic provider-side ownership identity (e.g. the EIP name) used for rediscovery. */
  providerIdentity?: string | null;
}

export interface SshCloseSshInput {
  region: string;
  instanceId: string;
  port: number;
  /** Deterministic break-glass operation identity the EIP was allocated under. */
  operationId: string;
  /** Durable-recorded allocation id, when the caller has one. */
  allocationId?: string | null;
  /** Durable-recorded provider identity (rediscovery fallback when no id survived). */
  providerIdentity?: string | null;
}

export interface SshCloseSshResult {
  /** released = ECF-owned resource destroyed; already_gone = nothing left to release. */
  outcome: "released" | "already_gone";
  /** The allocation id actually observed/cleaned up, if any. */
  allocationId?: string | null;
}

export interface SshAccessProvider {
  openSsh(input: SshOpenSshInput): Promise<SshOpenSshResult>;
  closeSsh(input: SshCloseSshInput): Promise<SshCloseSshResult>;
}

/**
 * Lazy admin-managed SSH key state (§10.1): providers call these AT ACQUIRE
 * time so keys added/switched in the admin UI apply to instances created
 * afterwards without a restart. source() = current default key; resolve(name)
 * = that key's public key (undefined when unknown).
 */
export interface SshKeyState {
  source(): { name: string; publicKey: string } | undefined;
  resolve(name: string): string | undefined;
}

// Re-export for convenience so provider packages only import from one place.
export { ComputeOfferSchema, ComputeRequirementSchema };
export type { ComputeLease, AcquireResult, ObserveResult, RenewResult, ReleaseResult };
export type { NodeImageRevisionRef };

/**
 * Instance lifecycle (§17): acquire / observe / renew / release against the
 * structural ECS client.
 *
 * Ported behaviors from the validated Python predecessor
 * (spotpick-ref/src/spotpick/aliyun_ops.py, docs/05-aliyun.md, docs/design.md):
 * - RunInstances DryRun first (catches balance, quota, permission and
 *   disk-size errors for free — D5), then the real call.
 * - PostPaid + SpotStrategy=SpotAsPriceGo + SpotDuration=1 for spot (§8.4).
 * - AutoReleaseTime as the provider-side deadman switch (§17.4); the API
 *   requires it to be ≥ now+30min, so shorter TTLs are clamped up.
 * - ClientToken = leaseAcquireToken(lease) makes acquire idempotent (§17.1, AC8).
 * - DeleteInstance Force=true, retrying IncorrectInstanceStatus.Initializing
 *   (ECS refuses deletion for ~60s after launch) with an injectable sleeper.
 * - Private workers by default: InternetMaxBandwidthOut=0, no public IPv4 (§10.1, AC3).
 */
import {
  AcquireResultSchema,
  EcfError,
  EcfLabel,
  isManagedBy,
  leaseAcquireToken,
  managedLabels,
  ObserveResultSchema,
  ReleaseResultSchema,
  RenewResultSchema,
  sha256Hex,
} from "@ecf/contracts";
import type {
  AcquireResult,
  ComputeLease,
  LaunchSpec,
  ObserveResult,
  ReleaseResult,
  RenewResult,
  SshCloseSshInput,
  SshCloseSshResult,
  SshKeyState,
  SshOpenSshInput,
  SshOpenSshResult,
  ProviderImageDetails,
} from "@ecf/contracts";
import { apiErrorMessage, apiErrorSummary, sdkErrorCode, toTagItems } from "./client.ts";
import type {
  AliyunClientFactory,
  AliyunClients,
  EcsClientLike,
  EipAddressItem,
  InstanceItem,
  RunInstancesParams,
  VpcClientLike,
} from "./client.ts";
import { DEFAULT_PUBLIC_BANDWIDTH_MBPS, TTL_MIN_LEAD_SECONDS } from "./facts.ts";
import { ensureKeyPair, ensureSecurityGroup, ensureVSwitch, readCompleteIngressSecurityGroupPermissions, BREAK_GLASS_RULE_DESCRIPTION, ECF_KEY_PAIR_NAME } from "./ops.ts";
import { defaultSleeper, systemClock, toAliyunUtc } from "./util.ts";
import type { Clock, Sleeper } from "./util.ts";

export interface LifecycleConfig {
  clientFactory: AliyunClientFactory;
  /** Deployment id used for ownership labels (§17.2) and release verification (§17.6). */
  deployment: string;
  /** Fallback when a lease carries no region. */
  defaultRegion?: string;
  /** OpenSSH public key; when set, acquire binds the `ecf-worker` keypair (break-glass SSH, §10.1). */
  sshPublicKey?: string;
  /** Admin-managed keys (lazy): overrides sshPublicKey at acquire time. */
  sshKeyState?: SshKeyState;
  now?: Clock;
  sleeper?: Sleeper;
  /** DryRun RunInstances before spending money (D5). Default true. */
  dryRun?: boolean;
  /**
   * Auto-provision vSwitch/security group in acquire when spec.network lacks
   * them (requires spec.zone). Default false → acquire fails with a validation
   * error telling the caller to provision first.
   */
  provisionNetwork?: boolean;
  /** Public bandwidth (Mbps) only when spec.network.public_ip === true (§10.1). */
  publicBandwidthMbps?: number;
  /** DeleteInstance retry on IncorrectInstanceStatus.Initializing: interval (default 5s)... */
  deleteRetryIntervalMs?: number;
  /** ...and overall timeout (default 300s, Python: limit=300). */
  deleteTimeoutMs?: number;
  /** Delay between bounded break-glass EIP re-observations (P1-02). */
  eipDescribeRetryDelayMs?: number;
}

/** ECS instance status → contract observe status. */
const STATUS_MAP: Record<string, ObserveResult["status"]> = {
  Pending: "starting",
  Starting: "starting",
  Running: "running",
  Stopping: "stopped",
  Stopped: "stopped",
};

/**
 * Aliyun VPC instances briefly pass through "Stopped" while booting
 * (live-observed 2026-09-27, ap-southeast-1: Pending → Stopped → Starting →
 * Running within ~8s of RunInstances). A Stopped verdict inside this window
 * is that transient phase, not a dead instance — report "starting" so the
 * observe loop does not mark a freshly acquired lease Lost.
 */
const BOOT_STOPPED_GRACE_MS = 10 * 60_000;

function instanceNameFor(spec: LaunchSpec): string {
  const clean = spec.purpose.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 60);
  return `ecf-${clean === "" ? "job" : clean}`;
}

/** Normalize provider-returned AutoReleaseTime to the contracts' second-precision UTC form. */
function existingAutoReleaseTime(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? toAliyunUtc(new Date(parsed)) : null;
}

/**
 * Deterministic provider-side identity for one break-glass operation (D001):
 * the EIP name doubles as the rediscovery key after a crash between allocation
 * and local persistence; the ClientToken makes (re)allocation idempotent.
 */
/**
 * Bounded re-observation budget for break-glass EIP describes (D001 review
 * P1-02): a transiently empty/stale DescribeEipAddresses on a recorded
 * allocation — or a release whose effect has not converged yet — is retried
 * this many times before a fail-closed nonterminal outcome.
 */
export const BREAK_GLASS_DESCRIBE_ATTEMPTS = 3;

/** Delay between bounded break-glass EIP re-observations (tests inject a zero sleeper). */
export const DEFAULT_EIP_DESCRIBE_RETRY_DELAY_MS = 500;

/**
 * F-C04 (aliyun lane, mirroring the Tencent semantics): API codes that
 * PROVABLY rejected the launch BEFORE any instance could be created —
 * validation/parameter/quota/pre-flight/auth refusals — are definitive
 * `failed`. Every other outcome is effect-ambiguous: an empty code
 * (transport/SDK layer or response loss), InternalError, ServiceUnavailable,
 * timeout families and anything unrecognized → `retry_later` indeterminate,
 * so the SAME deterministic ClientToken resumes and Aliyun's idempotency
 * dedupes; a definitive failure here would allow a second provider effect.
 */
export const DEFINITIVE_NO_EFFECT_ACQUIRE_CODE =
  /^(Invalid|MissingParameter|QuotaExceed|OperationDenied|RiskControl|Signature|InsufficientBalance|Arrearage|Unsupported)/i;

export function breakGlassEipIdentity(operationId: string): { name: string; clientToken: string } {
  const clean = operationId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 100);
  const hex = sha256Hex(`ecf-ssh-eip-v1:${operationId}`).slice(0, 32);
  const clientToken = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  return { name: `ecf-ssh-${clean}`, clientToken };
}

export class AliyunLifecycle {
  private readonly clientFactory: AliyunClientFactory;
  private readonly deployment: string;
  private readonly defaultRegion: string | undefined;
  private readonly sshPublicKey: string | undefined;
  private readonly sshKeyState: SshKeyState | undefined;
  private readonly now: Clock;
  private readonly sleeper: Sleeper;
  private readonly dryRun: boolean;
  private readonly provisionNetwork: boolean;
  private readonly publicBandwidthMbps: number;
  private readonly deleteRetryIntervalMs: number;
  private readonly deleteTimeoutMs: number;
  private readonly eipDescribeRetryDelayMs: number;

  constructor(config: LifecycleConfig) {
    this.clientFactory = config.clientFactory;
    this.deployment = config.deployment;
    this.defaultRegion = config.defaultRegion;
    this.sshPublicKey = config.sshPublicKey || undefined;
    this.sshKeyState = config.sshKeyState;
    this.now = config.now ?? systemClock;
    this.sleeper = config.sleeper ?? defaultSleeper;
    this.dryRun = config.dryRun ?? true;
    this.provisionNetwork = config.provisionNetwork ?? false;
    this.publicBandwidthMbps = config.publicBandwidthMbps ?? DEFAULT_PUBLIC_BANDWIDTH_MBPS;
    this.deleteRetryIntervalMs = config.deleteRetryIntervalMs ?? 5000;
    this.deleteTimeoutMs = config.deleteTimeoutMs ?? 300_000;
    this.eipDescribeRetryDelayMs = config.eipDescribeRetryDelayMs ?? DEFAULT_EIP_DESCRIBE_RETRY_DELAY_MS;
  }

  private async clientsFor(region: string): Promise<AliyunClients> {
    try {
      return await this.clientFactory(region);
    } catch (err) {
      if (err instanceof EcfError) throw err;
      throw new EcfError("provider_error", `aliyun client for ${region}: ${apiErrorMessage(err)}`);
    }
  }

  private resolveRegion(leaseRegion: string | null | undefined, op: string): string {
    const region = leaseRegion ?? this.defaultRegion;
    if (!region) {
      throw new EcfError("validation", `${op}: lease has no region and the provider has no defaultRegion`);
    }
    return region;
  }

  // -------------------------------------------------------------------------
  // acquire (§17.1 write-ahead lease already happened in the engine; this is
  // the provider call with the lease's deterministic client token — AC8)
  // -------------------------------------------------------------------------

  async acquire(lease: ComputeLease, spec: LaunchSpec): Promise<AcquireResult> {
    if (spec.billing === "fixed") {
      throw new EcfError("validation", "billing=fixed is served by the fixed pool, not the aliyun provider (§8.1)");
    }
    // AC5: production workers use a fixed NodeImageRevision — never pick a
    // "latest public image" at run time.
    const imageId = spec.node_image?.provider_image_id;
    if (!imageId) {
      throw new EcfError(
        "validation",
        "spec.node_image.provider_image_id is required (AC5: fixed NodeImageRevision resolved by the control plane)",
      );
    }
    const region = spec.region;
    const clients = await this.clientsFor(region);

    let vSwitchId = spec.network.subnet_id ?? undefined;
    let securityGroupId = spec.network.security_group_id ?? undefined;
    if (!vSwitchId || !securityGroupId) {
      if (!this.provisionNetwork) {
        throw new EcfError(
          "validation",
          "spec.network.subnet_id (vSwitch) and spec.network.security_group_id are required " +
            "(network provisioning disabled; run ensureVSwitch/ensureSecurityGroup first or enable provisionNetwork)",
        );
      }
      if (!spec.zone) {
        throw new EcfError("validation", "auto-provisioning the network requires spec.zone");
      }
      if (!vSwitchId) {
        const vsw = await ensureVSwitch(clients, region, spec.zone, {
          deployment: this.deployment,
          sleeper: this.sleeper,
        });
        vSwitchId = vsw.vSwitchId;
        if (!securityGroupId) {
          const sg = await ensureSecurityGroup(clients, region, vsw.vpcId, { deployment: this.deployment });
          securityGroupId = sg.securityGroupId;
        }
      } else if (!securityGroupId) {
        throw new EcfError("validation", "spec.network.subnet_id given but security_group_id missing; cannot infer the VPC");
      }
    }

    // §17.4 deadman switch: AutoReleaseTime. Derived from the write-ahead
    // lease's expires_at (NOT now+ttl) so a retried acquire with the same
    // ClientToken sends byte-identical parameters — Aliyun rejects idempotent
    // replays whose params drifted (IdempotentParameterMismatch), which broke
    // AC8 in live verification. The API rejects times closer than now+30min,
    // so shorter deadlines are clamped up (the sweeper owns the logical expiry).
    const now = this.now();
    const minReleaseAt = new Date(now.getTime() + TTL_MIN_LEAD_SECONDS * 1000);
    let releaseAt = lease.expires_at ? new Date(lease.expires_at) : new Date(now.getTime() + spec.ttl_minutes * 60_000);
    if (Number.isNaN(releaseAt.getTime())) releaseAt = new Date(now.getTime() + spec.ttl_minutes * 60_000);
    if (releaseAt < minReleaseAt) releaseAt = minReleaseAt;
    const autoReleaseTime = toAliyunUtc(releaseAt);

    // §17.2 resource labels; managed identity labels win over user labels so
    // GC/release ownership checks can never be masked.
    const labels: Record<string, string> = {
      ...spec.labels,
      ...managedLabels({
        deployment: this.deployment,
        leaseId: lease.lease_id,
        tenant: lease.tenant,
        purpose: spec.purpose,
        expiresAt: autoReleaseTime,
      }),
    };

    // §10.1/AC3: private worker by default — no public IPv4, no inbound.
    const wantsPublicIp = spec.network.public_ip === true;
    const networkParams: Pick<RunInstancesParams, "internetChargeType" | "internetMaxBandwidthOut"> = wantsPublicIp
      ? { internetChargeType: "PayByTraffic", internetMaxBandwidthOut: this.publicBandwidthMbps }
      : { internetMaxBandwidthOut: 0 }; // 0 Mbps → Aliyun allocates no public IP

    // §8.4: spot follows the market price with a 1-hour protection period.
    const spotParams: Pick<RunInstancesParams, "spotStrategy" | "spotDuration"> =
      spec.billing === "spot" ? { spotStrategy: "SpotAsPriceGo", spotDuration: 1 } : {};

    const clientToken = leaseAcquireToken(lease); // deterministic per (lease_id, epoch) — AC8
    const base: RunInstancesParams = {
      regionId: region,
      zoneId: spec.zone ?? undefined,
      instanceType: spec.instance_type,
      imageId,
      instanceChargeType: "PostPaid",
      ...spotParams,
      systemDisk: { category: "cloud_essd", size: spec.system_disk_gib, performanceLevel: "PL0" },
      ...networkParams,
      securityGroupId: securityGroupId as string,
      vSwitchId: vSwitchId as string,
      // Break-glass SSH (§10.1): job-pinned key (spec.ssh_key) wins, then the
      // admin-managed default (lazy — may change between launches), then the
      // static config key. Keypairs are isolated per key name.
      keyPairName:
        spec.key_pair_name ??
        (await this.resolveKeyPair(clients, region, spec.ssh_key ?? null)) ??
        undefined,
      instanceName: instanceNameFor(spec),
      autoReleaseTime,
      amount: 1,
      clientToken,
      dryRun: false,
      tags: toTagItems(labels),
      // Plain-text user_data; the client Base64-encodes for the Aliyun API.
      userData: spec.user_data ?? undefined,
    };

    // D5: DryRun first — balance/quota/permission/disk-size errors surface for free.
    if (this.dryRun) {
      try {
        await clients.ecs.runInstances({
          ...base,
          dryRun: true,
          // The dry run must not consume the lease's idempotency token (the
          // Python predecessor learned that dry-run tokens get recorded).
          clientToken: `${clientToken}-dryrun`,
        });
        // A dry run that returns normally also counts as passed.
      } catch (err) {
        const text = `${sdkErrorCode(err)} ${err instanceof Error ? err.message : String(err)}`;
        // A replayed dry-run token (retry of a previous acquire attempt) can come
        // back as IdempotentParameterMismatch — the dry run already happened, so
        // proceed to the real run where lease-level idempotency is resolved.
        if (!text.includes("DryRunOperation") && !text.includes("DRYRUN.SUCCESS") && !text.includes("IdempotentParameterMismatch")) {
          const code = sdkErrorCode(err);
          if (code.includes("NoStock") || code.includes("ResourceInsufficient")) {
            // Capacity can disappear after the first launch. A dry-run stock
            // refusal is not proof that the lease has no existing effect:
            // reconcile the exact ownership tags before declaring failure so
            // an idempotent replay never mints a second instance.
            const existing = await this.findExistingByLease(clients.ecs, region, lease);
            if (existing) {
              return AcquireResultSchema.parse({
                status: "already_exists",
                resource_id: existing.instanceId,
                private_ip: existing.privateIpAddress ?? null,
                expires_at: existingAutoReleaseTime(existing.autoReleaseTime),
                message: `launch dry run capacity refusal (${code}): found existing instance for this lease`,
              });
            }
          }
          return AcquireResultSchema.parse({
            status: "failed",
            message: `launch dry run failed: ${apiErrorMessage(err)}`,
          });
        }
      }
    }

    try {
      const result = await clients.ecs.runInstances(base);
      const resourceId = result.instanceIds[0];
      if (!resourceId) {
        // F-C04: a 2xx response without an instance id is effect-ambiguous —
        // the launch may still have landed. Reconcile by the lease's exact
        // ownership tags (ecf:lease + ecf:deployment, server-side filtered);
        // ID-less success is never a definitive failure.
        const existing = await this.findExistingByLease(clients.ecs, region, lease);
        if (existing) {
          return AcquireResultSchema.parse({
            status: "already_exists",
            resource_id: existing.instanceId,
            private_ip: existing.privateIpAddress ?? null,
            expires_at: existingAutoReleaseTime(existing.autoReleaseTime),
            message: "RunInstances returned no instance id; found existing instance for this lease",
          });
        }
        return AcquireResultSchema.parse({
          status: "retry_later",
          message: "RunInstances returned no instance id; outcome indeterminate (launch may still have landed)",
        });
      }
      return AcquireResultSchema.parse({
        status: "acquired",
        resource_id: resourceId,
        expires_at: autoReleaseTime,
      });
    } catch (err) {
      const code = sdkErrorCode(err);
      // Same ClientToken repeated (still processing, or params drifted because
      // the clamp moved AutoReleaseTime on a late retry) → find the instance
      // created for this lease and report already_exists (AC8).
      if (
        code.includes("IdempotentProcessing") ||
        code.includes("LastTokenProcessing") ||
        code.includes("IdempotentParameterMismatch")
      ) {
        const existing = await this.findExistingByLease(clients.ecs, region, lease);
        if (existing) {
          return AcquireResultSchema.parse({
            status: "already_exists",
            resource_id: existing.instanceId,
            private_ip: existing.privateIpAddress ?? null,
            expires_at: existingAutoReleaseTime(existing.autoReleaseTime),
            message: `RunInstances idempotent repeat (${code}): found existing instance`,
          });
        }
        return AcquireResultSchema.parse({
          status: "retry_later",
          message: `RunInstances idempotent processing (${code}); instance not visible yet`,
        });
      }
      if (code.includes("Throttling")) {
        return AcquireResultSchema.parse({ status: "retry_later", message: `RunInstances throttled: ${apiErrorMessage(err)}` });
      }
      // F-C04: an effect-ambiguous outcome — empty code (transport/SDK layer
      // or response loss), InternalError, ServiceUnavailable, timeout families
      // and any code not PROVABLY no-effect — may still have created the
      // instance. Reconcile via the exact lease-tag lookup (existing
      // findExistingByLease — no second idempotency mechanism) before
      // reporting; otherwise the lease stays recoverable (retry_later).
      // Definitive failure is reserved for codes that provably rejected the
      // launch before any instance could exist (validation/parameter/quota/
      // pre-flight refusals).
      const existing = await this.findExistingByLease(clients.ecs, region, lease);
      if (existing) {
        return AcquireResultSchema.parse({
          status: "already_exists",
          resource_id: existing.instanceId,
          private_ip: existing.privateIpAddress ?? null,
          expires_at: existingAutoReleaseTime(existing.autoReleaseTime),
          message: `RunInstances effect-ambiguous (${code || "transport"}): found existing instance for this lease`,
        });
      }
      if (!code || !DEFINITIVE_NO_EFFECT_ACQUIRE_CODE.test(code)) {
        return AcquireResultSchema.parse({
          status: "retry_later",
          message: `RunInstances outcome indeterminate (${code || "transport"}): ${apiErrorMessage(err)}`,
        });
      }
      return AcquireResultSchema.parse({ status: "failed", message: `RunInstances failed: ${apiErrorMessage(err)}` });
    }
  }

  private async findExistingByLease(
    ecs: EcsClientLike,
    region: string,
    lease: ComputeLease,
  ): Promise<InstanceItem | undefined> {
    try {
      const { instances } = await ecs.describeInstances({
        regionId: region,
        tagFilters: [
          { key: EcfLabel.lease, value: lease.lease_id },
          { key: EcfLabel.deployment, value: this.deployment },
        ],
      });
      return instances[0];
    } catch {
      return undefined; // best-effort; caller falls back to retry_later
    }
  }

  // -------------------------------------------------------------------------
  // observe
  // -------------------------------------------------------------------------

  async observe(lease: ComputeLease): Promise<ObserveResult> {
    // Second-precision ISO from the injected clock (tests fix time).
    const observedAt = this.now().toISOString().replace(/\.\d{3}Z$/, "Z");
    if (!lease.resource_id) {
      return ObserveResultSchema.parse({ status: "not_found", observed_at: observedAt, message: "lease has no resource_id" });
    }
    const region = this.resolveRegion(lease.region, "observe");
    const clients = await this.clientsFor(region);

    let instance: InstanceItem | undefined;
    try {
      const result = await clients.ecs.describeInstances({ regionId: region, instanceIds: [lease.resource_id] });
      instance = result.instances[0];
    } catch (err) {
      if (sdkErrorCode(err).includes("InvalidInstanceId.NotFound")) {
        return ObserveResultSchema.parse({ status: "not_found", observed_at: observedAt });
      }
      throw new EcfError("provider_error", `observe ${lease.resource_id}: ${apiErrorMessage(err)}`);
    }
    if (!instance) {
      return ObserveResultSchema.parse({ status: "not_found", observed_at: observedAt });
    }

    // An OperationLocks entry with reason "Recycling" marks a spot instance
    // scheduled for reclamation (§8.4) — stronger than the plain status.
    const recycling = instance.lockReasons.some((reason) => reason.includes("Recycling"));
    let status: ObserveResult["status"] = recycling
      ? "interrupt_scheduled"
      : (STATUS_MAP[instance.status ?? ""] ?? "unknown");
    let interruptAt: string | null = null;
    let message: string | null = recycling ? "OperationLocks: Recycling" : null;

    if (!recycling && status === "stopped") {
      const createdAtMs = Date.parse(lease.created_at);
      if (Number.isFinite(createdAtMs) && Date.parse(observedAt) - createdAtMs < BOOT_STOPPED_GRACE_MS) {
        status = "starting";
        message = "transient Stopped inside the boot window (Aliyun boot lifecycle)";
      }
    }

    // Best-effort: system events announce the reclamation time (~5 min notice,
    // docs/05-aliyun.md). Never fail observe because the event query failed.
    if (clients.ecs.describeInstanceHistoryEvents) {
      try {
        const { events } = await clients.ecs.describeInstanceHistoryEvents({
          regionId: region,
          instanceId: lease.resource_id,
          instanceEventCycleStatus: ["Scheduled", "Inquiring", "Executing", "Avoiding"],
        });
        const reclaim = events.find(
          (e) => (e.eventType ?? "").includes("Reclaim") || (e.eventType ?? "").includes("InstanceFailure"),
        );
        if (reclaim) {
          status = "interrupt_scheduled";
          // Only accept clean ISO-8601 UTC values for the contract timestamp.
          const notBefore = reclaim.notBefore ?? null;
          interruptAt = notBefore !== null && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(notBefore) ? notBefore : null;
          message = `system event ${reclaim.eventType ?? "reclaim"} (${reclaim.eventCycleStatus ?? ""})`;
        }
      } catch {
        // ignore — the status/lock mapping above is sufficient
      }
    }

    return ObserveResultSchema.parse({
      status,
      observed_at: observedAt,
      private_ip: instance.privateIpAddress ?? null,
      public_ip: instance.publicIpAddress ?? null,
      interrupt_at: interruptAt,
      message,
    });
  }

  // -------------------------------------------------------------------------
  // renew (§17.4: the control plane extends the provider-side deadman switch)
  // -------------------------------------------------------------------------

  async renew(lease: ComputeLease, expiresAt: string): Promise<RenewResult> {
    if (!lease.resource_id) {
      return RenewResultSchema.parse({ status: "failed", message: "lease has no resource_id" });
    }
    const region = this.resolveRegion(lease.region, "renew");
    const target = new Date(expiresAt);
    if (Number.isNaN(target.getTime())) {
      return RenewResultSchema.parse({ status: "failed", message: `invalid expiresAt: ${expiresAt}` });
    }
    // Aliyun requires AutoReleaseTime ≥ now+30min; report the violation
    // instead of throwing so the engine can pick another strategy.
    const leadSeconds = Math.floor((target.getTime() - this.now().getTime()) / 1000);
    if (leadSeconds < TTL_MIN_LEAD_SECONDS) {
      return RenewResultSchema.parse({
        status: "failed",
        message:
          `AutoReleaseTime must be at least ${TTL_MIN_LEAD_SECONDS}s in the future ` +
          `(requested lead: ${leadSeconds}s)`,
      });
    }
    const autoReleaseTime = toAliyunUtc(target);
    const clients = await this.clientsFor(region);
    try {
      await clients.ecs.modifyInstanceAutoReleaseTime({
        regionId: region,
        instanceId: lease.resource_id,
        autoReleaseTime,
      });
      return RenewResultSchema.parse({ status: "renewed", expires_at: autoReleaseTime });
    } catch (err) {
      const code = sdkErrorCode(err);
      if (code.includes("InvalidInstanceId.NotFound")) {
        return RenewResultSchema.parse({ status: "not_found", message: `${lease.resource_id} no longer exists` });
      }
      return RenewResultSchema.parse({
        status: "failed",
        message: `ModifyInstanceAutoReleaseTime failed: ${apiErrorMessage(err)}`,
      });
    }
  }

  // -------------------------------------------------------------------------
  // release (§17.6: verify ownership tags BEFORE deleting; NotFound = success)
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Image baking (ImageBakingProvider, optional capability): CreateImage from
  // a running instance's system disk + status polling via DescribeImages.
  // -------------------------------------------------------------------------

  async createImageFromInstance(input: { region: string; instanceId: string; name: string }): Promise<{ imageId: string }> {
    const clients = await this.clientsFor(input.region);
    if (!clients.ecs.createImage) {
      throw new EcfError("provider_error", "aliyun SDK client does not expose createImage (version drift)");
    }
    try {
      return await clients.ecs.createImage({
        regionId: input.region,
        instanceId: input.instanceId,
        imageName: input.name,
        description: `ECF node image baked from instance ${input.instanceId}`,
        tags: Object.entries(managedLabels({ deployment: this.deployment })).map(([key, value]) => ({ key, value })),
      });
    } catch (err) {
      throw new EcfError("provider_error", `createImage ${input.instanceId}: ${apiErrorMessage(err)}`);
    }
  }

  async imageStatus(input: { region: string; imageId: string }): Promise<"creating" | "available" | "failed" | "unknown"> {
    const clients = await this.clientsFor(input.region);
    if (!clients.ecs.describeImages) return "unknown";
    try {
      const { images } = await clients.ecs.describeImages({ regionId: input.region, imageId: input.imageId });
      const image = images.find((item) => item.imageId === input.imageId);
      const status = image?.status?.toLowerCase() ?? "";
      if (status === "available") return "available";
      if (["creating", "waiting", "converting", "copying", "importing"].includes(status)) return "creating";
      if (["error", "failed", "invalid", "unavailable", "deprecated"].includes(status)) return "failed";
      return "unknown";
    } catch {
      return "unknown";
    }
  }

  async imageDetails(input: { region: string; imageId: string }): Promise<ProviderImageDetails | null> {
    const clients = await this.clientsFor(input.region);
    if (!clients.ecs.describeImages) return null;
    try {
      const { images } = await clients.ecs.describeImages({ regionId: input.region, imageId: input.imageId });
      const image = images.find((item) => item.imageId === input.imageId);
      if (!image) return null;
      // Real DescribeImages bodies carry the OS family in `platform`
      // ("Others Linux", "Ubuntu", "Windows Server", ...); the osType field is
      // absent for this SDK version and for imported images. Classify by
      // substring, keep strict linux/windows normalization, fail closed (null)
      // on anything unrecognizable.
      const rawPlatform = (image.osType ?? image.platform ?? "").toLowerCase();
      const platform = rawPlatform === "linux" || rawPlatform === "windows" ? rawPlatform
        : /linux/.test(rawPlatform) ? "linux"
        : /windows/.test(rawPlatform) ? "windows"
        : null;
      const rawArch = image.architecture;
      const arch = rawArch === "x86_64" || rawArch === "arm64" ? rawArch : null;
      const size = image.sizeGib;
      return {
        image_id: image.imageId,
        platform,
        arch,
        system_disk_gib: typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? size : null,
      };
    } catch {
      return null;
    }
  }

  /** Import the key under its isolated cloud keypair name; returns the name. */
  private async resolveKeyPair(clients: AliyunClients, region: string, keyName: string | null): Promise<string | null> {
    let pub: string | undefined;
    let logicalName = keyName;
    if (keyName) {
      pub = this.sshKeyState?.resolve(keyName);
      if (!pub && keyName === "default") pub = this.sshPublicKey;
      if (!pub) throw new EcfError("validation", `未知 SSH 密钥 ${keyName}（在管理端 设置 → SSH 公钥 里添加）`);
    } else {
      const cur = this.sshKeyState?.source() ?? (this.sshPublicKey ? { name: "default", publicKey: this.sshPublicKey } : undefined);
      if (!cur) return null;
      pub = cur.publicKey;
      logicalName = cur.name;
    }
    const safe = (logicalName ?? "default").replace(/[^a-zA-Z0-9_.-]/g, "_");
    const cloudName = safe === "default" ? ECF_KEY_PAIR_NAME : `${ECF_KEY_PAIR_NAME}-${safe}`;
    return ensureKeyPair(clients, region, pub, { name: cloudName, deployment: this.deployment });
  }

  // -------------------------------------------------------------------------
  // Break-glass SSH (§10.1, D001): authorize one derived high port from one
  // source CIDR on the instance's security group; attach a temporary EIP when
  // the instance has no public address. EIP ownership is deterministic in the
  // operation id (name + ClientToken), rediscoverable after restart, and every
  // destructive step requires a positive ECF-identity proof — never the
  // process-local map, never a bare public-IP match.
  // -------------------------------------------------------------------------

  async openSsh(input: SshOpenSshInput): Promise<SshOpenSshResult> {
    const clients = await this.clientsFor(input.region);
    const identity = breakGlassEipIdentity(input.operationId);
    const { instances } = await clients.ecs.describeInstances({ regionId: input.region, instanceIds: [input.instanceId] });
    const instance = instances[0];
    if (!instance) throw new EcfError("not_found", `实例 ${input.instanceId} 不存在`);
    const sgId = instance.securityGroupIds?.[0];
    if (!sgId) throw new EcfError("provider_error", `实例 ${input.instanceId} 没有安全组，无法放行`);
    const portRange = `${input.port}/${input.port}`;
    const permissions = await readCompleteIngressSecurityGroupPermissions(clients, {
      regionId: input.region,
      securityGroupId: sgId,
    });
    // A recorded EIP still wins over the instance's reported public IP on
    // resume, but only after the complete SG snapshot has been verified.
    if (input.allocationId != null) {
      const associateResume = clients.vpc.associateEipAddress;
      if (!clients.vpc.describeEipAddresses || !clients.vpc.allocateEipAddress || !associateResume) {
        throw new EcfError("provider_error", "实例存在已记录的 EIP 但 SDK 客户端不支持 EIP 查询/绑定——拒绝在不可观察状态下继续（D001 fail-closed）");
      }
      const owned = await this.findOwnedBreakGlassEip(clients.vpc, input.region, identity.name, input.allocationId, {
        operationId: input.operationId,
        instanceId: input.instanceId,
      });
      if (owned) {
        if (owned.instanceId !== input.instanceId) {
          await associateResume({ regionId: input.region, allocationId: owned.allocationId, instanceId: input.instanceId });
        }
        return { publicIp: owned.ipAddress, eipAttached: true, allocationId: owned.allocationId, providerIdentity: identity.name };
      }
    }
    const exists = permissions.some((p) => p.portRange === portRange && p.sourceCidrIp === input.sourceCidr && p.ipProtocol === "tcp");
    if (!exists) {
      await clients.ecs.authorizeSecurityGroup({
        regionId: input.region,
        securityGroupId: sgId,
        ipProtocol: "tcp",
        portRange,
        sourceCidrIp: input.sourceCidr,
        description: BREAK_GLASS_RULE_DESCRIPTION,
      });
    }
    const publicIp = instance.publicIpAddress ?? null;
    if (publicIp) {
      // No allocation is observed on this path — return nulls and let the
      // caller's monotonic store simply not touch an already-bound identity.
      return { publicIp, eipAttached: false, allocationId: null, providerIdentity: null };
    }
    const allocate = clients.vpc.allocateEipAddress;
    const associate = clients.vpc.associateEipAddress;
    if (!allocate || !associate || !clients.vpc.describeEipAddresses) {
      throw new EcfError("provider_error", "实例无公网 IP 且 SDK 客户端不支持 EIP 分配/查询——请在云控制台绑定 EIP 后重试");
    }
    // Resume first: the deterministic name may already hold the provider
    // resource (crash between allocate and persist).
    let eip = await this.findOwnedBreakGlassEip(clients.vpc, input.region, identity.name, null, {
      operationId: input.operationId,
      instanceId: input.instanceId,
    });
    if (!eip) {
      try {
        const alloc = await allocate({
          regionId: input.region,
          bandwidthMbps: 5,
          name: identity.name,
          clientToken: identity.clientToken,
          tags: [
            { key: EcfLabel.managed, value: "true" },
            { key: "ecf:breakglass-op", value: input.operationId },
          ],
        });
        eip = {
          allocationId: alloc.allocationId,
          ipAddress: alloc.eipAddress,
          name: identity.name,
          status: null,
          instanceId: null,
          tags: { [EcfLabel.managed]: "true", "ecf:breakglass-op": input.operationId },
        };
      } catch (err) {
        // Ambiguous allocate response: the EIP may exist even though the call
        // reported failure. Rediscover by deterministic identity — a retry
        // must never blindly allocate a second EIP.
        const recovered = await this.findOwnedBreakGlassEip(clients.vpc, input.region, identity.name, null, {
          operationId: input.operationId,
          instanceId: input.instanceId,
        }).catch(() => undefined);
        if (!recovered) {
          throw err instanceof EcfError ? err : new EcfError("provider_error", `EIP 分配失败：${apiErrorSummary(err)}`);
        }
        eip = recovered;
      }
    }
    if (eip.instanceId !== input.instanceId) {
      await associate({ regionId: input.region, allocationId: eip.allocationId, instanceId: input.instanceId });
    }
    return { publicIp: eip.ipAddress, eipAttached: true, allocationId: eip.allocationId, providerIdentity: identity.name };
  }

  async closeSsh(input: SshCloseSshInput): Promise<SshCloseSshResult> {
    const clients = await this.clientsFor(input.region);
    const { instances } = await clients.ecs.describeInstances({ regionId: input.region, instanceIds: [input.instanceId] });
    const sgId = instances[0]?.securityGroupIds?.[0];
    if (!sgId) {
      throw new EcfError("provider_error", `实例 ${input.instanceId} 的安全组不可观察，无法完成安全组读回`);
    }
    if (sgId) {
      const portRange = `${input.port}/${input.port}`;
      const permissions = await readCompleteIngressSecurityGroupPermissions(clients, {
        regionId: input.region,
        securityGroupId: sgId,
      });
      for (const rule of permissions) {
        if (rule.portRange !== portRange || rule.ipProtocol !== "tcp") continue;
        if (rule.description !== BREAK_GLASS_RULE_DESCRIPTION) continue; // never touch foreign rules
        await clients.ecs.revokeSecurityGroup({
          regionId: input.region,
          securityGroupId: sgId,
          ipProtocol: "tcp",
          portRange,
          sourceCidrIp: rule.sourceCidrIp ?? "",
        });
      }
    }
    // D001: release only a positively ECF-owned EIP. The persisted
    // providerIdentity must equal the identity derived from the immutable
    // operationId — a drifted/foreign identity never authorizes destruction.
    const identity = breakGlassEipIdentity(input.operationId);
    if (input.providerIdentity != null && input.providerIdentity !== identity.name) {
      throw new EcfError(
        "conflict",
        `持久化 provider identity ${input.providerIdentity} 与操作 ${input.operationId} 的确定性身份 ${identity.name} 不一致，拒绝销毁，需人工核查（D001）`,
      );
    }
    const eip = await this.findOwnedBreakGlassEip(clients.vpc, input.region, identity.name, input.allocationId ?? null, {
      operationId: input.operationId,
      instanceId: input.instanceId,
    });
    if (!eip) return { outcome: "already_gone", allocationId: input.allocationId ?? null };
    // Required mutation capabilities — absent release/observe support must be
    // a retryable nonterminal failure, never a skipped release (P1-02).
    const unassociate = clients.vpc.unassociateEipAddress;
    const release = clients.vpc.releaseEipAddress;
    if (eip.instanceId && !unassociate) {
      throw new EcfError("provider_error", `SDK 客户端不支持 EIP 解绑，无法释放 ${eip.allocationId}（D001 fail-closed）`);
    }
    if (!release) {
      throw new EcfError("provider_error", `SDK 客户端不支持 EIP 释放，无法释放 ${eip.allocationId}（D001 fail-closed）`);
    }
    try {
      if (eip.instanceId && unassociate) {
        await unassociate({ regionId: input.region, allocationId: eip.allocationId, instanceId: eip.instanceId });
      }
      await release({ regionId: input.region, allocationId: eip.allocationId });
    } catch (err) {
      throw new EcfError("provider_error", `SSH 规则已撤销，但 EIP ${eip.allocationId} 释放失败，请重试或在控制台手动释放：${apiErrorSummary(err)}`);
    }
    // Verified absence before terminal success (P1-02): a successful-looking
    // release response is not proof — re-observe until the EIP is really gone
    // (bounded), otherwise stay retryable.
    const stillThere = await this.observeEipUntilGone(clients.vpc, input.region, eip.allocationId);
    if (stillThere) {
      throw new EcfError(
        "provider_error",
        `EIP ${eip.allocationId} 释放后仍可观察到（接口最终一致性或释放未生效），请重试或在控制台手动释放（D001 fail-closed）`,
      );
    }
    return { outcome: "released", allocationId: eip.allocationId };
  }

  /**
   * Rediscover the break-glass EIP for one operation, proving ownership:
   *   1. by recorded allocationId (if the EIP exists there, its name and
   *      ownership tags must match the deterministic identity — otherwise it
   *      is foreign → fail closed);
   *   2. by deterministic name (covers crash-after-allocate-before-persist);
   * a discovered id that disagrees with the recorded one fails closed too.
   * An absent observation capability is a nonterminal provider error, never
   * "resource absent" (P1-02); an empty describe on a recorded allocation is
   * re-observed a bounded number of times before concluding already-gone.
   */
  private async findOwnedBreakGlassEip(
    vpc: VpcClientLike,
    region: string,
    identityName: string,
    allocationId: string | null,
    expected: { operationId: string; instanceId: string },
  ): Promise<EipAddressItem | undefined> {
    const describe = vpc.describeEipAddresses;
    if (!describe) {
      throw new EcfError("provider_error", "SDK 客户端不支持 DescribeEipAddresses——无法证明 EIP 所有权/存在性，拒绝在不可观察状态下继续（D001 fail-closed）");
    }
    const lookup = async (): Promise<EipAddressItem | undefined> => {
      if (allocationId) {
        const byId = await describe({ regionId: region, allocationId });
        const found = byId.eips.find((e) => e.allocationId === allocationId);
        if (found) return found;
        // Recorded id no longer describes anything — fall through to the
        // deterministic-name lookup before concluding anything.
      }
      const byName = await describe({ regionId: region, eipName: identityName });
      const matches = byName.eips.filter((e) => e.name === identityName);
      if (matches.length > 1) {
        throw new EcfError(
          "conflict",
          `确定性身份 ${identityName} 匹配到多个 EIP（${matches.map((e) => e.allocationId).join(", ")}），所有权不明确，拒绝销毁，需人工核查（D001）`,
        );
      }
      const found = matches[0];
      if (found && allocationId && found.allocationId !== allocationId) {
        throw new EcfError(
          "conflict",
          `EIP 身份冲突：记录为 ${allocationId}，但确定性身份 ${identityName} 对应 ${found.allocationId}；已拒绝销毁，需人工核查（D001）`,
        );
      }
      return found;
    };
    let found = await lookup();
    if (!found) {
      // Bounded re-observation: a stale/empty describe must not confirm
      // absence for a recorded allocation (P1-02).
      for (let attempt = 1; attempt < BREAK_GLASS_DESCRIBE_ATTEMPTS; attempt++) {
        await this.sleeper(this.eipDescribeRetryDelayMs);
        found = await lookup();
        if (found) break;
      }
    }
    if (!found) return undefined;
    this.assertBreakGlassOwnership(found, identityName, expected);
    return found;
  }

  /**
   * Bounded post-release observation (P1-02): after a successful-looking
   * release, re-observe until the EIP is really gone. Returns true when the
   * EIP is STILL observable after the bounded attempts.
   */
  private async observeEipUntilGone(vpc: VpcClientLike, region: string, allocationId: string): Promise<boolean> {
    const describe = vpc.describeEipAddresses;
    if (!describe) {
      throw new EcfError("provider_error", "SDK 客户端不支持 DescribeEipAddresses——无法验证释放结果（D001 fail-closed）");
    }
    for (let attempt = 0; attempt < BREAK_GLASS_DESCRIBE_ATTEMPTS; attempt++) {
      if (attempt > 0) await this.sleeper(this.eipDescribeRetryDelayMs);
      const resp = await describe({ regionId: region, allocationId });
      const still = resp.eips.some((e) => e.allocationId === allocationId);
      if (!still) return false;
    }
    return true;
  }

  /** Positive-ownership gate before any destructive action (D001). */
  private assertBreakGlassOwnership(
    eip: EipAddressItem,
    identityName: string,
    expected: { operationId: string; instanceId: string },
  ): void {
    if (eip.name !== identityName) {
      throw new EcfError(
        "conflict",
        `EIP ${eip.allocationId} 不携带 ECF 确定性身份 ${identityName}（foreign/unproven），拒绝释放（D001）`,
      );
    }
    // Provider-side ownership tags are part of the proof (P1-05): an editable
    // name alone never authorizes destruction. Untagged/legacy-tagged
    // resources fail closed for manual handling — they are never released.
    if (eip.tags[EcfLabel.managed] !== "true" || eip.tags["ecf:breakglass-op"] !== expected.operationId) {
      throw new EcfError(
        "conflict",
        `EIP ${eip.allocationId} 缺少 ECF 所有权标签（${EcfLabel.managed}=true / ecf:breakglass-op=${expected.operationId}），foreign/unproven，拒绝释放（D001）`,
      );
    }
    if (eip.instanceId && eip.instanceId !== expected.instanceId) {
      throw new EcfError(
        "conflict",
        `EIP ${eip.allocationId} 当前绑定到其它实例 ${eip.instanceId}（期望 ${expected.instanceId}），已拒绝销毁，需人工核查（D001）`,
      );
    }
  }

  async release(lease: ComputeLease): Promise<ReleaseResult> {
    if (!lease.resource_id) {
      return ReleaseResultSchema.parse({ status: "not_found", message: "lease has no resource_id; nothing to release" });
    }
    const region = this.resolveRegion(lease.region, "release");
    const clients = await this.clientsFor(region);

    let instance: InstanceItem | undefined;
    try {
      const result = await clients.ecs.describeInstances({ regionId: region, instanceIds: [lease.resource_id] });
      instance = result.instances[0];
    } catch (err) {
      if (sdkErrorCode(err).includes("InvalidInstanceId.NotFound")) {
        return ReleaseResultSchema.parse({ status: "not_found", message: `${lease.resource_id} already gone` });
      }
      throw new EcfError("provider_error", `release ${lease.resource_id}: ${apiErrorMessage(err)}`);
    }
    if (!instance) {
      // Release is idempotent: NotFound counts as success (§17.6, AC8).
      return ReleaseResultSchema.parse({ status: "not_found", message: `${lease.resource_id} not present` });
    }

    // §17.6 / D4: only delete resources labeled as managed by THIS deployment.
    if (!isManagedBy(instance.tags, this.deployment)) {
      return ReleaseResultSchema.parse({
        status: "failed",
        message:
          `refusing to delete unmanaged resource ${lease.resource_id}: missing ` +
          `${EcfLabel.managed}=true / ${EcfLabel.deployment}=${this.deployment} tags (§17.6)`,
      });
    }

    // ECS refuses deletion with IncorrectInstanceStatus.Initializing for about
    // a minute after launch even though status reads Running — retry only on
    // that (Python: 5s sleeps up to 300s).
    const deadline = this.now().getTime() + this.deleteTimeoutMs;
    for (;;) {
      try {
        await clients.ecs.deleteInstance({ instanceId: lease.resource_id, force: true });
        return ReleaseResultSchema.parse({ status: "released" });
      } catch (err) {
        const code = sdkErrorCode(err);
        if (code.includes("InvalidInstanceId.NotFound")) {
          return ReleaseResultSchema.parse({ status: "not_found", message: `${lease.resource_id} vanished during release` });
        }
        if (code.includes("IncorrectInstanceStatus.Initializing") && this.now().getTime() <= deadline) {
          await this.sleeper(this.deleteRetryIntervalMs);
          continue;
        }
        return ReleaseResultSchema.parse({ status: "failed", message: `DeleteInstance failed: ${apiErrorMessage(err)}` });
      }
    }
  }
}

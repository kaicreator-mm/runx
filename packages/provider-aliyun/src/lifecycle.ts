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
  nowIso,
  ObserveResultSchema,
  ReleaseResultSchema,
  RenewResultSchema,
} from "@ecf/contracts";
import type {
  AcquireResult,
  ComputeLease,
  LaunchSpec,
  ObserveResult,
  ReleaseResult,
  RenewResult,
} from "@ecf/contracts";
import { apiErrorMessage, sdkErrorCode, toTagItems } from "./client.ts";
import type { AliyunClientFactory, AliyunClients, EcsClientLike, InstanceItem, RunInstancesParams } from "./client.ts";
import { DEFAULT_PUBLIC_BANDWIDTH_MBPS, TTL_MIN_LEAD_SECONDS } from "./facts.ts";
import { ensureSecurityGroup, ensureVSwitch } from "./ops.ts";
import { defaultSleeper, systemClock, toAliyunUtc } from "./util.ts";
import type { Clock, Sleeper } from "./util.ts";

export interface LifecycleConfig {
  clientFactory: AliyunClientFactory;
  /** Deployment id used for ownership labels (§17.2) and release verification (§17.6). */
  deployment: string;
  /** Fallback when a lease carries no region. */
  defaultRegion?: string;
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
}

/** ECS instance status → contract observe status. */
const STATUS_MAP: Record<string, ObserveResult["status"]> = {
  Pending: "starting",
  Starting: "starting",
  Running: "running",
  Stopping: "stopped",
  Stopped: "stopped",
};

function instanceNameFor(spec: LaunchSpec): string {
  const clean = spec.purpose.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 60);
  return `ecf-${clean === "" ? "job" : clean}`;
}

export class AliyunLifecycle {
  private readonly clientFactory: AliyunClientFactory;
  private readonly deployment: string;
  private readonly defaultRegion: string | undefined;
  private readonly now: Clock;
  private readonly sleeper: Sleeper;
  private readonly dryRun: boolean;
  private readonly provisionNetwork: boolean;
  private readonly publicBandwidthMbps: number;
  private readonly deleteRetryIntervalMs: number;
  private readonly deleteTimeoutMs: number;

  constructor(config: LifecycleConfig) {
    this.clientFactory = config.clientFactory;
    this.deployment = config.deployment;
    this.defaultRegion = config.defaultRegion;
    this.now = config.now ?? systemClock;
    this.sleeper = config.sleeper ?? defaultSleeper;
    this.dryRun = config.dryRun ?? true;
    this.provisionNetwork = config.provisionNetwork ?? false;
    this.publicBandwidthMbps = config.publicBandwidthMbps ?? DEFAULT_PUBLIC_BANDWIDTH_MBPS;
    this.deleteRetryIntervalMs = config.deleteRetryIntervalMs ?? 5000;
    this.deleteTimeoutMs = config.deleteTimeoutMs ?? 300_000;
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
      keyPairName: spec.key_pair_name ?? undefined,
      instanceName: instanceNameFor(spec),
      autoReleaseTime,
      amount: 1,
      clientToken,
      dryRun: false,
      tags: toTagItems(labels),
      // Callers must pass Base64-encoded user data (Aliyun API requirement).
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
        return AcquireResultSchema.parse({ status: "failed", message: "RunInstances returned no instance id" });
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
            expires_at: existing.autoReleaseTime ?? null,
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
    const observedAt = nowIso();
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

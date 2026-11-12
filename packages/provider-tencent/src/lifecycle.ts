/**
 * Lease lifecycle against Tencent CVM (§8.2, §17).
 *
 * - acquire: RunInstances with a deterministic ClientToken = leaseAcquireToken
 *   (§17.1, AC8) so retries can never create duplicates. Spot → SPOTPAID with
 *   InstanceMarketOptions (MaxPrice required by the API — taken from the
 *   lease's offer, bid capped at on-demand). On-demand → POSTPAID_BY_HOUR.
 *   Private worker default (§10.1): InternetMaxBandwidthOut 0, no public IP.
 * - observe: DescribeInstances state mapping; TERMINATED / empty → not_found
 *   (a spot instance reclaimed by Tencent simply disappears — the control
 *   plane escalates not_found-while-Bound to Lost; the CVM SDK exposes no
 *   spot-interruption action to observe).
 * - renew: CVM has a provider-side deadman switch via the action-timer API
 *   family (ImportInstancesActionTimer / DescribeInstancesActionTimer /
 *   DeleteInstancesActionTimer, "定时销毁" — TimerAction only supports
 *   "TerminateInstances", ActionTime ISO8601 UTC and must be > now + 5 min).
 *   With `actionTimerDeadman` enabled (default) renew RESETS the timer and
 *   returns "renewed" (§17.4 provider TTL, G4/AC7); with the flag disabled it
 *   returns "unsupported" and enforcement falls back to the control-plane
 *   sweeper + node-agent reaper. Timer failures never fail an acquire — the
 *   sweeper remains the backstop (warning via onWarn).
 * - release: verify ecf:managed + ecf:deployment tags before terminating
 *   (§17.6 — never delete across deployments); NotFound counts as success;
 *   ResourceInUse retried with an injectable sleeper; pending action timers
 *   are deleted best-effort after termination (don't leak timers).
 */
import {
  EcfError,
  EcfLabel,
  isManagedBy,
  leaseAcquireToken,
  managedLabels,
  nowIso,
  sha256Hex,
} from "@ecf/contracts";
import type {
  AcquireResult,
  ComputeLease,
  LaunchSpec,
  ObserveResult,
  ProviderLifecycle,
  ReleaseResult,
  RenewResult,
  SshCloseSshInput,
  SshCloseSshResult,
  SshKeyState,
  SshOpenSshInput,
  SshOpenSshResult,
  Timestamp,
  ProviderImageDetails,
} from "@ecf/contracts";
import {
  errorCodeMatches,
  realSleeper,
  sdkErrorCode,
  sdkErrorMessage,
  sdkErrorSummary,
} from "./client.ts";
import type {
  CvmAddress,
  CvmClientFactory,
  CvmClientLike,
  CvmFilter,
  CvmInstance,
  CvmRunInstancesParams,
  CvmTag,
  Sleeper,
} from "./client.ts";

/**
 * CVM minimum system disk for CLOUD_PREMIUM/CLOUD_SSD cloud disks is 50 GiB;
 * the contracts default (5 GiB image target) is clamped up. (Documented.)
 */
export const MIN_SYSTEM_DISK_GIB = 50;
export const DEFAULT_SYSTEM_DISK_TYPE = "CLOUD_PREMIUM";

/** Public bandwidth (Mbps) when a public IP is explicitly requested; 0 otherwise (§10.1). */
export const PUBLIC_IP_BANDWIDTH_MBPS = 1;

/**
 * Action-timer API constraint (documented in cvm_models.d.ts): ActionTime must
 * be more than 5 minutes in the future → provider TTL min lead (§7.2 ttl).
 */
export const ACTION_TIMER_MIN_LEAD_SECONDS = 300;

/** The only TimerAction value CVM supports. */
export const TIMER_ACTION_TERMINATE = "TerminateInstances";

/**
 * F-C04: API error codes whose acquire outcome is effect-ambiguous (the
 * instance may exist despite the error) — recoverable/indeterminate, never a
 * definitive failure. Empty code (transport/SDK layer) is handled separately.
 */
export const INDETERMINATE_ACQUIRE_CODE =
  /timeout|network|throttl|requestlimit|limitexceeded|internalerror|unavailable|slowdown/i;

/**
 * Bounded re-observation budget for duplicate-token ownership recovery
 * (F-C03): a missing ownership tag can be cloud tag-lag, so the describe is
 * retried this many times before reporting an indeterminate outcome.
 */
export const DUPLICATE_RECOVERY_DESCRIBE_ATTEMPTS = 3;

/** One DescribeInstances observation, classified for duplicate recovery. */
type DuplicateObservation =
  | { kind: "owned"; instance: CvmInstance }
  | { kind: "conflict"; instanceId: string; reason: string }
  | { kind: "unconfirmable"; instanceId: string }
  | { kind: "absent" };

/**
 * Bounded re-observation budget for break-glass EIP describes (D001 review
 * P1-02): a transiently empty/stale DescribeAddresses on a recorded
 * allocation — or a release whose effect has not converged yet — is retried
 * this many times before a fail-closed nonterminal outcome.
 */
export const BREAK_GLASS_DESCRIBE_ATTEMPTS = 3;

/** Delay between bounded break-glass EIP re-observations (tests inject a zero sleeper). */
export const DEFAULT_DESCRIBE_RETRY_DELAY_MS = 500;

export interface LifecycleOptions {
  deployment: string;
  defaultRegion: string;
  /** OpenSSH public key; when set, acquire binds the `ecf_worker` keypair (break-glass SSH, §10.1). */
  sshPublicKey?: string;
  /** Admin-managed keys (lazy, overrides sshPublicKey). */
  sshKeyState?: SshKeyState;
  sleeper?: Sleeper;
  now?: () => Timestamp;
  /** TerminateInstances retries while the instance is ResourceInUse. */
  maxReleaseRetries?: number;
  releaseRetryDelayMs?: number;
  /** Delay between bounded break-glass EIP re-observations (P1-02). */
  describeRetryDelayMs?: number;
  /** Provider-side deadman via CVM action timers (default true, §17.4). */
  actionTimerDeadman?: boolean;
  /** Non-fatal degradations (e.g. timer scheduling failed) surface here. */
  onWarn?: (warning: string) => void;
}

function instanceLabels(instance: CvmInstance): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const tag of instance.Tags ?? []) labels[tag.Key] = tag.Value;
  return labels;
}

function instanceName(lease: ComputeLease, spec: LaunchSpec): string {
  const raw = `ecf-${spec.purpose}-${lease.lease_id}`.replace(/[^A-Za-z0-9_-]/g, "-");
  return raw.slice(0, 60);
}

/**
 * Deterministic provider-side identity for one break-glass operation (D001):
 * AddressName is the rediscovery key after a crash between allocation and
 * local persistence (kept within Tencent's 20-char name limit); ClientToken
 * makes (re)allocation idempotent.
 */
export function breakGlassAddressIdentity(operationId: string): { addressName: string; clientToken: string } {
  const hex = sha256Hex(`ecf-ssh-eip-v1:${operationId}`);
  const tokenHex = hex.slice(0, 32);
  return {
    addressName: `ecf-ssh-${hex.slice(32, 44)}`,
    clientToken: `${tokenHex.slice(0, 8)}-${tokenHex.slice(8, 12)}-${tokenHex.slice(12, 16)}-${tokenHex.slice(16, 20)}-${tokenHex.slice(20, 32)}`,
  };
}

function mapState(state: string | undefined): ObserveResult["status"] {
  switch (state) {
    case "PENDING":
    case "LAUNCHING":
      return "starting";
    case "RUNNING":
      return "running";
    case "STOPPED":
    case "STOPPING":
    case "SHUTDOWN":
      return "stopped";
    case "TERMINATED":
      return "not_found";
    default:
      return "unknown";
  }
}

export class TencentLifecycle implements ProviderLifecycle {
  private readonly factory: CvmClientFactory;
  private readonly deployment: string;
  private readonly defaultRegion: string;
  private readonly sshPublicKey: string | undefined;
  private readonly sshKeyState: SshKeyState | undefined;
  private readonly sleeper: Sleeper;
  private readonly now: () => Timestamp;
  private readonly maxReleaseRetries: number;
  private readonly releaseRetryDelayMs: number;
  private readonly describeRetryDelayMs: number;
  private readonly actionTimerDeadman: boolean;
  private readonly onWarn?: (warning: string) => void;

  constructor(factory: CvmClientFactory, opts: LifecycleOptions) {
    this.factory = factory;
    this.deployment = opts.deployment;
    this.defaultRegion = opts.defaultRegion;
    this.sshPublicKey = opts.sshPublicKey || undefined;
    this.sshKeyState = opts.sshKeyState;
    this.sleeper = opts.sleeper ?? realSleeper;
    this.now = opts.now ?? nowIso;
    this.maxReleaseRetries = opts.maxReleaseRetries ?? 3;
    this.releaseRetryDelayMs = opts.releaseRetryDelayMs ?? 2_000;
    this.describeRetryDelayMs = opts.describeRetryDelayMs ?? DEFAULT_DESCRIBE_RETRY_DELAY_MS;
    this.actionTimerDeadman = opts.actionTimerDeadman ?? true;
    this.onWarn = opts.onWarn;
  }

  private async clientFor(lease: ComputeLease) {
    return this.factory(lease.region ?? this.defaultRegion);
  }

  private warn(message: string): void {
    this.onWarn?.(message);
  }

  /** ActionTime must be > now + 5 min (documented API constraint). */
  private hasMinLead(expiresAt: string): boolean {
    return Date.parse(expiresAt) - Date.parse(this.now()) > ACTION_TIMER_MIN_LEAD_SECONDS * 1000;
  }

  /**
   * Schedule the provider-side deadman (§17.4): ImportInstancesActionTimer at
   * `expiresAt`. Best-effort — any failure degrades to a warning; the
   * control-plane sweeper + node-agent reaper remain the backstop. Whether the
   * API accepts not-yet-RUNNING (PENDING) instances is unverified — which is
   * exactly why failures here are non-fatal.
   */
  private async scheduleDeadman(
    client: CvmClientLike,
    instanceId: string,
    expiresAt: string,
  ): Promise<void> {
    if (!this.actionTimerDeadman) return;
    if (!this.hasMinLead(expiresAt)) {
      this.warn(
        `deadman timer for ${instanceId} skipped: expires_at ${expiresAt} is within the ${ACTION_TIMER_MIN_LEAD_SECONDS}s API minimum lead (sweeper backstops)`,
      );
      return;
    }
    try {
      await client.ImportInstancesActionTimer({
        InstanceIds: [instanceId],
        ActionTimer: { TimerAction: TIMER_ACTION_TERMINATE, ActionTime: expiresAt },
      });
    } catch (err) {
      this.warn(
        `deadman timer for ${instanceId} failed (${sdkErrorCode(err) || sdkErrorMessage(err)}); sweeper backstops (§17.4)`,
      );
    }
  }

  /** Delete pending (UNDO) timers for an instance; best-effort, never throws. */
  private async clearDeadman(client: CvmClientLike, instanceId: string): Promise<void> {
    if (!this.actionTimerDeadman) return;
    try {
      const resp = await client.DescribeInstancesActionTimer({
        InstanceIds: [instanceId],
        StatusList: ["UNDO"],
      });
      const ids = (resp.ActionTimers ?? [])
        .map((t) => t.ActionTimerId)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      if (ids.length > 0) {
        await client.DeleteInstancesActionTimer({ ActionTimerIds: ids });
      }
    } catch (err) {
      this.warn(
        `action-timer cleanup for ${instanceId} failed (${sdkErrorCode(err) || sdkErrorMessage(err)}); timers for destroyed instances are harmless`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // acquire (§17.1: write-ahead lease already exists; we only talk to CVM)
  // -------------------------------------------------------------------------

  async acquire(lease: ComputeLease, spec: LaunchSpec): Promise<AcquireResult> {
    const imageId = spec.node_image?.provider_image_id;
    if (!imageId) {
      throw new EcfError(
        "validation",
        "tencent acquire requires spec.node_image.provider_image_id (a published node image for provider 'tencent', §12.2)",
      );
    }
    if (spec.billing === "fixed") {
      throw new EcfError("validation", "tencent is an elastic provider; billing 'fixed' belongs to the pool (§8.1)");
    }
    const spot = spec.billing === "spot";

    const params: CvmRunInstancesParams = {
      // §17.1 / AC8: deterministic token — same lease+epoch ⇒ same token.
      ClientToken: leaseAcquireToken(lease),
      InstanceChargeType: spot ? "SPOTPAID" : "POSTPAID_BY_HOUR",
      InstanceType: spec.instance_type,
      ImageId: imageId,
      InstanceCount: 1,
      InstanceName: instanceName(lease, spec),
      // §10.1 default private worker: zero public bandwidth, no public IP.
      InternetAccessible: {
        InternetChargeType: "TRAFFIC_POSTPAID_BY_HOUR",
        InternetMaxBandwidthOut: spec.network.public_ip ? PUBLIC_IP_BANDWIDTH_MBPS : 0,
        PublicIpAssigned: spec.network.public_ip,
      },
      SystemDisk: {
        DiskType: DEFAULT_SYSTEM_DISK_TYPE,
        DiskSize: Math.max(MIN_SYSTEM_DISK_GIB, spec.system_disk_gib),
      },
      // §17.2: every resource self-describes via tags.
      TagSpecification: [
        {
          ResourceType: "instance",
          Tags: buildTags(this.deployment, lease, spec),
        },
      ],
    };
    if (spec.zone) params.Placement = { Zone: spec.zone };
    if (spec.network.subnet_id) {
      // Live API (2026-09): VirtualPrivateCloud requires BOTH VpcId and
      // SubnetId (an empty or missing VpcId → VpcIdMalformed / invalid struct).
      if (!spec.network.vpc_id) {
        throw new EcfError("validation", "spec.network.vpc_id is required together with subnet_id (Tencent RunInstances requires the full VirtualPrivateCloud struct)");
      }
      params.VirtualPrivateCloud = { VpcId: spec.network.vpc_id, SubnetId: spec.network.subnet_id };
    }
    if (spec.network.security_group_id) params.SecurityGroupIds = [spec.network.security_group_id];
    // Break-glass SSH (§10.1): job-pinned key (spec.ssh_key) wins, then the
    // admin default (lazy), then the static config key. Keypairs isolated per name.
    if (!spec.key_pair_name) {
      const keyId = await this.resolveKeyPairId(lease.region ?? this.defaultRegion, spec.ssh_key ?? null);
      if (keyId) params.LoginSettings = { KeyIds: [keyId] };
    }
    if (spec.key_pair_name) params.LoginSettings = { KeyIds: [spec.key_pair_name] };
    if (spec.user_data) params.UserData = spec.user_data;
    if (spot) {
      // SPOTPAID requires a max bid; bid at on-demand (Tencent's recommended
      // low-interruption strategy). Needs the offer's price on the lease.
      const maxPrice = lease.offer?.on_demand_price_per_hour ?? lease.offer?.price_per_hour;
      if (maxPrice == null) {
        throw new EcfError(
          "validation",
          "tencent spot acquire needs a bid price: attach the chosen offer (with on-demand price) to the lease",
        );
      }
      params.InstanceMarketOptions = {
        MarketType: "spot", // SDK d.ts: 市场选项类型，当前只支持取值：spot (live-verified 2026-09)
        SpotOptions: { MaxPrice: maxPrice.toFixed(2), SpotInstanceType: "one-time" },
      };
    }

    const client = await this.clientFor(lease);
    try {
      const resp = await client.RunInstances(params);
      const id = resp.InstanceIdSet?.[0];
      if (!id) {
        // No instance id in the response: the effect is unproven — the launch
        // may still have landed (F-C04: ID-less success is unrepresentable).
        return { status: "retry_later", message: "RunInstances returned no instance id; outcome indeterminate" };
      }
      // §17.4 provider-side deadman at lease expiry (best-effort, G4/AC7).
      await this.scheduleDeadman(client, id, lease.expires_at);
      return { status: "acquired", resource_id: id };
    } catch (err) {
      const code = sdkErrorCode(err);
      const message = sdkErrorMessage(err);
      if (code.includes("ResourceInsufficient") || code.startsWith("OperationDenied")) {
        // Capacity/operation pressure → engine retries later (§17.1).
        // These codes prove no instance was created.
        return { status: "retry_later", message: `${code}: ${message}` };
      }
      if (code.toLowerCase().includes("clienttoken")) {
        // Duplicate idempotency token: the instance (probably) already exists.
        // Recover its id via DescribeInstances (AC8: no duplicates, no losses).
        return this.recoverDuplicate(client, lease, params, `${code}: ${message}`);
      }
      // F-C04: transport faults and effect-ambiguous API errors (empty code =
      // network/SDK layer; timeouts/throttling/internal/unavailable) are
      // INDETERMINATE — the instance may exist. The lease stays recoverable
      // and the same ClientToken dedupes on resume; classifying these as a
      // definitive failure would re-mint a second instance.
      if (!code || INDETERMINATE_ACQUIRE_CODE.test(code)) {
        return { status: "retry_later", message: `indeterminate acquire outcome (${code || "transport"}): ${message}` };
      }
      return { status: "failed", message: `${code}: ${message}` };
    }
  }

  /**
   * Three-way ownership classification of one recovered instance:
   * conflicting tag values are definitive evidence against us (failed);
   * missing/unconfirmable tags are indeterminate (tag-lag → reconcile);
   * exact ownership binds after deadman repair.
   */
  private classifyDuplicateObservation(found: CvmInstance | undefined, lease: ComputeLease): DuplicateObservation {
    if (!found?.InstanceId) return { kind: "absent" };
    const labels = instanceLabels(found);
    const managed = labels[EcfLabel.managed];
    const deployment = labels[EcfLabel.deployment];
    const leaseTag = labels[EcfLabel.lease];
    if (managed !== undefined && managed !== "true") {
      return { kind: "conflict", instanceId: found.InstanceId, reason: `${EcfLabel.managed}=${managed}` };
    }
    if (deployment !== undefined && deployment !== this.deployment) {
      return { kind: "conflict", instanceId: found.InstanceId, reason: `${EcfLabel.deployment}=${deployment} (expected ${this.deployment})` };
    }
    if (leaseTag !== undefined && leaseTag !== lease.lease_id) {
      return { kind: "conflict", instanceId: found.InstanceId, reason: `${EcfLabel.lease}=${leaseTag} (expected ${lease.lease_id})` };
    }
    if (managed !== "true" || deployment !== this.deployment || leaseTag !== lease.lease_id) {
      // Tags MISSING (cloud tag-lag) — ownership unproven either way.
      return { kind: "unconfirmable", instanceId: found.InstanceId };
    }
    return { kind: "owned", instance: found };
  }

  /**
   * F-C03 duplicate-token recovery with a THREE-WAY ownership classification:
   *
   * - EXACT ownership (managed=true + deployment=this + ecf:lease=THIS lease):
   *   repair the provider deadman, then `already_exists` with the resource id.
   * - CONFLICTING ownership (a tag is PRESENT with the WRONG value — another
   *   lease, another deployment, or managed=false): definitive `failed`
   *   refusal — never bound, never deleted.
   * - MISSING tags / otherwise unconfirmable (e.g. cloud tag-lag right after
   *   creation): `retry_later` INDETERMINATE — the instance may still be ours,
   *   so a definitive failure here would settle the lease and allow a second
   *   provider effect (the exact duplicate risk F-C01 forbids). A bounded
   *   re-observation window absorbs transient tag lag; DescribeInstances
   *   errors are indeterminate too.
   *
   * A resource-ID-less `already_exists` is never returned (the CP would bind a
   * null id). The lease stays recoverable (Acquiring) until ownership is
   * positively confirmed; the same ClientToken dedupes on every resume.
   */
  private async recoverDuplicate(
    client: Awaited<ReturnType<CvmClientFactory>>,
    lease: ComputeLease,
    params: CvmRunInstancesParams,
    message: string,
  ): Promise<AcquireResult> {
    const token = params.ClientToken ?? leaseAcquireToken(lease);
    // Best-effort recovery: the CVM DescribeInstances filter set is not fully
    // documented for client tokens — try token first, then instance name.
    const filterAttempts: CvmFilter[][] = [
      [{ Name: "client-token", Values: [token] }],
      ...(params.InstanceName ? [[{ Name: "instance-name", Values: [params.InstanceName] }]] : []),
    ];
    const observe = async (filters: CvmFilter[]): Promise<CvmInstance | undefined> => {
      const resp = await client.DescribeInstances({ Filters: filters, Limit: 10 });
      return (resp.InstanceSet ?? []).find(
        (i) => i.InstanceState !== "TERMINATED" && i.InstanceId,
      );
    };

    let owned: CvmInstance | undefined;
    let conflict: { instanceId: string; reason: string } | undefined;
    let unconfirmableId: string | undefined;
    for (const filters of filterAttempts) {
      try {
        let cls = this.classifyDuplicateObservation(await observe(filters), lease);
        if (cls.kind === "unconfirmable") {
          // Bounded re-observation for tag-lag (same pattern as the D001
          // P1-02 break-glass describe retry): tags converge in seconds.
          unconfirmableId = cls.instanceId;
          for (let attempt = 1; attempt < DUPLICATE_RECOVERY_DESCRIBE_ATTEMPTS && cls.kind === "unconfirmable"; attempt++) {
            await this.sleeper(this.describeRetryDelayMs);
            cls = this.classifyDuplicateObservation(await observe(filters), lease);
          }
        }
        if (cls.kind === "owned") {
          owned = cls.instance;
          break;
        }
        if (cls.kind === "conflict") {
          conflict = cls;
          break;
        }
        if (cls.kind === "unconfirmable") {
          unconfirmableId = cls.instanceId;
          break;
        }
        // absent: try the next filter strategy
      } catch {
        // filter unsupported or API error — Describe loss is INDETERMINATE,
        // never a bind; fall through to the next strategy (if any).
      }
    }
    if (owned) {
      const id = owned.InstanceId;
      if (!id) {
        // Unreachable (observe() filters truthy InstanceId) — stay honest.
        return { status: "retry_later", message: `duplicate ClientToken recovery observed an instance without an id (${message}); indeterminate` };
      }
      // Install/repair the provider-side deadman before success (F-C03).
      await this.scheduleDeadman(client, id, lease.expires_at);
      return {
        status: "already_exists",
        resource_id: id,
        private_ip: owned.PrivateIpAddresses?.[0],
        message: `duplicate ClientToken; recovered owned instance via DescribeInstances (${message})`,
      };
    }
    if (conflict) {
      return {
        status: "failed",
        message: `duplicate ClientToken matched instance ${conflict.instanceId} with CONFLICTING ownership (${conflict.reason}) — refusing to bind a foreign resource (§17.6)`,
      };
    }
    return {
      status: "retry_later",
      message: unconfirmableId
        ? `duplicate ClientToken matched instance ${unconfirmableId} whose ECF ownership tags are missing or not yet visible (possible tag lag) — indeterminate; lease stays recoverable until DescribeInstances confirms exact ownership (${message})`
        : `duplicate ClientToken but the exact owned instance is not confirmable yet (${message}); lease stays recoverable — DescribeInstances must confirm ownership before bind (F-C03)`,
    };
  }

  // -------------------------------------------------------------------------
  // observe
  // -------------------------------------------------------------------------

  async observe(lease: ComputeLease): Promise<ObserveResult> {
    if (!lease.resource_id) {
      throw new EcfError("validation", `observe requires resource_id on lease ${lease.lease_id}`);
    }
    const client = await this.clientFor(lease);
    const resp = await client.DescribeInstances({ InstanceIds: [lease.resource_id] });
    const instance = (resp.InstanceSet ?? [])[0];
    const observed_at = this.now();
    if (!instance || instance.InstanceState === "TERMINATED") {
      // Spot reclamation shows up as the instance disappearing; the control
      // plane escalates not_found-while-active to Lost (§17.3/§7.3).
      return {
        status: "not_found",
        observed_at,
        message: "instance not found (possibly reclaimed by Tencent; no spot-interruption API exists in CVM SDK)",
      };
    }
    return {
      status: mapState(instance.InstanceState),
      observed_at,
      private_ip: instance.PrivateIpAddresses?.[0],
      public_ip: instance.PublicIpAddresses?.[0],
      message: instance.InstanceState,
    };
  }

  // -------------------------------------------------------------------------
  // renew (§17.4 provider-side deadman via CVM action timers)
  // -------------------------------------------------------------------------

  async renew(lease: ComputeLease, expiresAt: string): Promise<RenewResult> {
    if (!this.actionTimerDeadman) {
      // Switchable fallback: no provider TTL — control-plane sweeper +
      // node-agent local reaper enforce the deadline instead (§17.4).
      return {
        status: "unsupported",
        message:
          "action-timer deadman disabled; TTL enforced by control-plane sweeper + local reaper (§17.4)",
      };
    }
    if (!lease.resource_id) {
      throw new EcfError("validation", `renew requires resource_id on lease ${lease.lease_id}`);
    }
    if (!this.hasMinLead(expiresAt)) {
      // Documented API constraint: ActionTime must be > now + 5 minutes.
      return {
        status: "failed",
        message: `expires_at ${expiresAt} is within the ${ACTION_TIMER_MIN_LEAD_SECONDS}s action-timer minimum lead`,
      };
    }
    const client = await this.clientFor(lease);
    // Replace the pending timer: only UNDO timers can be deleted; delete/import
    // failures on the old timer are warnings — the import below is what counts.
    await this.clearDeadman(client, lease.resource_id);
    try {
      await client.ImportInstancesActionTimer({
        InstanceIds: [lease.resource_id],
        ActionTimer: { TimerAction: TIMER_ACTION_TERMINATE, ActionTime: expiresAt },
      });
      return { status: "renewed", expires_at: expiresAt };
    } catch (err) {
      const code = sdkErrorCode(err);
      // Instance types that don't support action timers (live: SA4 "special
      // instances", UnsupportedOperation.ActionTimerForSpecialInstance) — the
      // deadline falls back to the sweeper + local reaper (§17.4), which is a
      // supported configuration, not a failure.
      if (code.includes("ActionTimerForSpecialInstance") || code.includes("UnsupportedOperation.ActionTimer")) {
        return {
          status: "unsupported",
          message: `${code}: instance does not support action timers; TTL enforced by control-plane sweeper + local reaper (§17.4)`,
        };
      }
      return {
        status: "failed",
        message: `${code || "unknown error"}: ${sdkErrorMessage(err)}`,
      };
    }
  }

  // -------------------------------------------------------------------------
  // Image baking (ImageBakingProvider capability): CreateImage from a running
  // instance's system disk; status via DescribeImages ImageState.
  // -------------------------------------------------------------------------

  async createImageFromInstance(input: { region: string; instanceId: string; name: string }): Promise<{ imageId: string }> {
    const client = await this.factory(input.region);
    if (!client.CreateImage) {
      throw new EcfError("provider_error", "tencent client does not expose CreateImage (SDK version drift)");
    }
    try {
      const resp = await client.CreateImage({
        InstanceId: input.instanceId,
        ImageName: input.name,
        ImageDescription: `ECF node image baked from instance ${input.instanceId}`,
      });
      if (!resp.ImageId) throw new Error("no ImageId in CreateImage response");
      return { imageId: resp.ImageId };
    } catch (err) {
      throw new EcfError("provider_error", `CreateImage ${input.instanceId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async imageStatus(input: { region: string; imageId: string }): Promise<"creating" | "available" | "failed" | "unknown"> {
    const client = await this.factory(input.region);
    if (!client.DescribeImages) return "unknown";
    try {
      const resp = await client.DescribeImages({ Filters: [{ Name: "image-id", Values: [input.imageId] }] });
      const image = resp.ImageSet?.find((item) => item.ImageId === input.imageId);
      const state = image?.ImageState ?? "";
      if (state === "NORMAL") return "available";
      if (state === "CREATING") return "creating";
      if (state === "CREATEFAILED") return "failed";
      return "unknown";
    } catch {
      return "unknown";
    }
  }

  async imageDetails(input: { region: string; imageId: string }): Promise<ProviderImageDetails | null> {
    const client = await this.factory(input.region);
    if (!client.DescribeImages) return null;
    try {
      const resp = await client.DescribeImages({ Filters: [{ Name: "image-id", Values: [input.imageId] }] });
      const image = resp.ImageSet?.find((item) => item.ImageId === input.imageId);
      if (!image) return null;
      const osType = image.OsType?.toLowerCase() ?? "";
      const osLabel = (image.Platform ?? image.OsName ?? "").toLowerCase();
      const platform = osType === "linux" || osType === "windows"
        ? osType
        : /windows/.test(osLabel)
          ? "windows"
          : /(linux|centos|ubuntu|debian|tencent|red hat|rhel|rocky|alma|anolis|openeuler|suse|fedora|kylin|uos)/.test(osLabel)
            ? "linux"
            : null;
      const rawArch = image.Architecture?.toLowerCase();
      const arch = rawArch === "x86_64" || rawArch === "arm64" ? rawArch : null;
      const size = image.ImageSize;
      return {
        image_id: image.ImageId ?? "",
        platform,
        arch,
        system_disk_gib: typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? size : null,
      };
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Break-glass SSH (§10.1, D001): imported keypair + one derived high port on
  // the instance's security group; temporary EIP when the instance has none.
  // EIP ownership is deterministic in the operation id (AddressName +
  // ClientToken), rediscoverable after restart, and every destructive step
  // requires a positive ECF-identity proof — never process-local state, never
  // a bare public-IP match.
  // -------------------------------------------------------------------------

  private static readonly SSH_KEY_NAME = "ecf_worker"; // letters/digits/underscore only (API limit 25)

  /** Resolve logical key → cloud skey id (imports under an isolated name). */
  private async resolveKeyPairId(region: string, keyName: string | null): Promise<string | null> {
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
    const safe = (logicalName ?? "default").replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 14);
    const cloudName = safe === "default" ? TencentLifecycle.SSH_KEY_NAME : `${TencentLifecycle.SSH_KEY_NAME}_${safe}`;
    return this.ensureSshKey(region, cloudName, pub);
  }

  /** Import `publicKey` under `cloudName` once; returns the skey- id. */
  private async ensureSshKey(region: string, cloudName: string, publicKey: string): Promise<string | null> {
    const client = await this.factory(region);
    if (!client.ImportKeyPair || !client.DescribeKeyPairs) return null;
    const existing = await client.DescribeKeyPairs({
      Filters: [{ Name: "key-name", Values: [cloudName] }],
    });
    const found = existing.KeyPairSet?.find((k) => k.KeyName === cloudName)?.KeyId;
    if (found) return found;
    const created = await client.ImportKeyPair({
      KeyName: cloudName,
      ProjectId: 0,
      PublicKey: publicKey,
    });
    if (!created.KeyId) throw new EcfError("provider_error", "tencent ImportKeyPair returned no KeyId");
    return created.KeyId;
  }

  async openSsh(input: SshOpenSshInput): Promise<SshOpenSshResult> {
    const client = await this.factory(input.region);
    const identity = breakGlassAddressIdentity(input.operationId);
    // Reconcile-first on resume (D001 review P1-04): when the caller holds a
    // recorded allocation for this operation, the owned EIP wins over any
    // public IP the instance currently shows — otherwise an associated ECF EIP
    // would make DescribeInstances report a public address and the null
    // allocation in that result could silently erase the proven binding.
    if (input.allocationId != null) {
      const associate = client.AssociateAddresses;
      if (!client.DescribeAddresses || !client.AllocateAddresses || !associate) {
        throw new EcfError("provider_error", "实例存在已记录的 EIP 但 SDK 客户端不支持 EIP 查询/绑定——拒绝在不可观察状态下继续（D001 fail-closed）");
      }
      const owned = await this.findOwnedBreakGlassAddress(client, identity, input.allocationId, { operationId: input.operationId, instanceId: input.instanceId });
      if (owned?.AddressId) {
        if (owned.InstanceId !== input.instanceId) {
          await associate({ InstanceId: input.instanceId, AddressId: owned.AddressId });
        }
        return {
          publicIp: owned.AddressIp ?? null,
          eipAttached: true,
          allocationId: owned.AddressId,
          providerIdentity: identity.addressName,
        };
      }
    }
    const resp = await client.DescribeInstances({ InstanceIds: [input.instanceId] });
    const instance = (resp.InstanceSet ?? [])[0];
    if (!instance) throw new EcfError("not_found", `实例 ${input.instanceId} 不存在`);
    const sgId = instance.SecurityGroupIds?.[0];
    if (!sgId) throw new EcfError("provider_error", `实例 ${input.instanceId} 没有安全组，无法放行`);
    if (!client.CreateSecurityGroupPolicies) throw new EcfError("provider_error", "SDK 客户端不支持安全组策略(版本过旧)");
    const port = String(input.port);
    // Idempotent: skip when an identical rule already exists.
    if (client.DescribeSecurityGroupPolicies) {
      const policies = await client.DescribeSecurityGroupPolicies({ SecurityGroupId: sgId });
      const dup = (policies.SecurityGroupPolicySet?.Ingress ?? []).some(
        (p) => p.Port === port && p.CidrBlock === input.sourceCidr && p.Protocol === "TCP",
      );
      if (!dup) {
        await client.CreateSecurityGroupPolicies({
          SecurityGroupId: sgId,
          Policies: { Ingress: [{ Protocol: "TCP", Port: port, CidrBlock: input.sourceCidr, Action: "ACCEPT", PolicyDescription: "ecf break-glass" }] },
        });
      }
    } else {
      await client.CreateSecurityGroupPolicies({
        SecurityGroupId: sgId,
        Policies: { Ingress: [{ Protocol: "TCP", Port: port, CidrBlock: input.sourceCidr, Action: "ACCEPT", PolicyDescription: "ecf break-glass" }] },
      });
    }
    const publicIp = instance.PublicIpAddresses?.[0] ?? null;
    if (publicIp) {
      // No allocation is observed on this path — return nulls and let the
      // caller's monotonic store simply not touch an already-bound identity.
      return { publicIp, eipAttached: false, allocationId: null, providerIdentity: null };
    }
    const allocate = client.AllocateAddresses;
    const associate = client.AssociateAddresses;
    if (!allocate || !associate || !client.DescribeAddresses) {
      throw new EcfError("provider_error", "实例无公网 IP 且 SDK 客户端不支持 EIP 分配/查询——请在云控制台绑定 EIP 后重试");
    }
    // Resume first: the deterministic AddressName may already hold the provider
    // resource (crash between allocate/persist).
    let address = await this.findOwnedBreakGlassAddress(client, identity, null, { operationId: input.operationId, instanceId: input.instanceId });
    if (!address) {
      try {
        const alloc = await allocate({
          AddressCount: 1,
          AddressChargeType: "TRAFFIC_POSTPAID_BY_HOUR",
          InternetAccessible: { InternetChargeType: "TRAFFIC_POSTPAID_BY_HOUR", InternetMaxBandwidthOut: 5 },
          ClientToken: identity.clientToken,
          AddressName: identity.addressName,
          Tags: [
            { Key: EcfLabel.managed, Value: "true" },
            { Key: "ecf:breakglass-op", Value: input.operationId },
          ],
        });
        const created = alloc.AddressSet?.[0];
        if (!created?.AddressId || !created.AddressIp) throw new EcfError("provider_error", "AllocateAddresses returned no address");
        address = {
          AddressId: created.AddressId,
          AddressName: identity.addressName,
          AddressIp: created.AddressIp,
          AddressStatus: "UNBIND",
          InstanceId: undefined,
          Tags: [{ Key: EcfLabel.managed, Value: "true" }, { Key: "ecf:breakglass-op", Value: input.operationId }],
        };
      } catch (err) {
        // Ambiguous allocate response: the EIP may exist even though the call
        // reported failure. Rediscover by deterministic identity — a retry
        // must never blindly allocate a second EIP.
        const recovered = await this.findOwnedBreakGlassAddress(client, identity, null, { operationId: input.operationId, instanceId: input.instanceId }).catch(
          () => undefined,
        );
        if (!recovered) {
          throw err instanceof EcfError ? err : new EcfError("provider_error", `EIP 分配失败：${sdkErrorSummary(err)}`);
        }
        address = recovered;
      }
    }
    if (address.InstanceId !== input.instanceId) {
      await associate({ InstanceId: input.instanceId, AddressId: address.AddressId as string });
    }
    return {
      publicIp: address.AddressIp ?? null,
      eipAttached: true,
      allocationId: address.AddressId ?? null,
      providerIdentity: identity.addressName,
    };
  }

  async closeSsh(input: SshCloseSshInput): Promise<SshCloseSshResult> {
    const client = await this.factory(input.region);
    const resp = await client.DescribeInstances({ InstanceIds: [input.instanceId] });
    const sgId = (resp.InstanceSet ?? [])[0]?.SecurityGroupIds?.[0];
    const port = String(input.port);
    if (sgId && (!client.DescribeSecurityGroupPolicies || !client.DeleteSecurityGroupPolicies)) {
      // Revoking our SG rule is part of a complete close: an unobservable SG
      // must not silently degrade into "closed" with the port still open.
      throw new EcfError("provider_error", "SDK 客户端不支持安全组策略查询/删除，无法安全完成关闭（D001 fail-closed）");
    }
    if (sgId) {
      const describeSgPolicies = client.DescribeSecurityGroupPolicies;
      const deleteSgPolicies = client.DeleteSecurityGroupPolicies;
      if (!describeSgPolicies || !deleteSgPolicies) {
        throw new EcfError("provider_error", "SDK 客户端不支持安全组策略查询/删除，无法安全完成关闭（D001 fail-closed）");
      }
      const policies = await describeSgPolicies({ SecurityGroupId: sgId });
      for (const p of policies.SecurityGroupPolicySet?.Ingress ?? []) {
        if (p.Port !== port || p.Protocol !== "TCP") continue;
        if (p.PolicyDescription !== "ecf break-glass") continue; // never touch foreign rules
        await deleteSgPolicies({
          SecurityGroupId: sgId,
          Policies: { Ingress: [{ Protocol: "TCP", Port: port, CidrBlock: p.CidrBlock, Action: "ACCEPT" }] },
        });
      }
    }
    // D001: release only a positively ECF-owned EIP. The persisted
    // providerIdentity must equal the identity derived from the immutable
    // operationId — a drifted/foreign identity never authorizes destruction.
    const identity = breakGlassAddressIdentity(input.operationId);
    if (input.providerIdentity != null && input.providerIdentity !== identity.addressName) {
      throw new EcfError(
        "conflict",
        `持久化 provider identity ${input.providerIdentity} 与操作 ${input.operationId} 的确定性身份 ${identity.addressName} 不一致，拒绝销毁，需人工核查（D001）`,
      );
    }
    const address = await this.findOwnedBreakGlassAddress(client, identity, input.allocationId ?? null, { operationId: input.operationId, instanceId: input.instanceId });
    if (!address?.AddressId) return { outcome: "already_gone", allocationId: input.allocationId ?? null };
    // Required mutation capabilities — absent release support must be a
    // retryable nonterminal failure, never a skipped release (P1-02).
    const disassociate = client.DisassociateAddresses;
    const release = client.ReleaseAddresses;
    if (address.InstanceId && !disassociate) {
      throw new EcfError("provider_error", `SDK 客户端不支持 EIP 解绑，无法释放 ${address.AddressId}（D001 fail-closed）`);
    }
    if (!release) {
      throw new EcfError("provider_error", `SDK 客户端不支持 EIP 释放，无法释放 ${address.AddressId}（D001 fail-closed）`);
    }
    try {
      if (address.InstanceId && disassociate) {
        await disassociate({ AddressId: address.AddressId });
      }
      await release({ AddressIds: [address.AddressId] });
    } catch (err) {
      throw new EcfError(
        "provider_error",
        `SSH 规则已撤销，但 EIP ${address.AddressId} 释放失败，请重试或在控制台手动释放：${sdkErrorSummary(err)}`,
      );
    }
    // Verified absence before terminal success (P1-02): a successful-looking
    // ReleaseAddresses response is not proof — re-observe until the address
    // is really gone (bounded), otherwise stay retryable.
    const stillThere = await this.observeAddressUntilGone(client, identity, address.AddressId);
    if (stillThere) {
      throw new EcfError(
        "provider_error",
        `EIP ${address.AddressId} 释放后仍可观察到（接口最终一致性或释放未生效），请重试或在控制台手动释放（D001 fail-closed）`,
      );
    }
    return { outcome: "released", allocationId: address.AddressId };
  }

  /**
   * Rediscover the break-glass EIP for one operation, proving ownership:
   *   1. by recorded AddressId (if the EIP exists there, its AddressName and
   *      ownership tags must match the deterministic identity — otherwise it
   *      is foreign → fail closed);
   *   2. by deterministic AddressName (covers crash-after-allocate-before-persist);
   * a discovered id that disagrees with the recorded one fails closed too.
   * An absent observation capability is a nonterminal provider error, never
   * "resource absent" (P1-02); an empty describe on a recorded allocation is
   * re-observed a bounded number of times before concluding already-gone.
   */
  private async findOwnedBreakGlassAddress(
    client: CvmClientLike,
    identity: { addressName: string; clientToken: string },
    allocationId: string | null,
    expected: { operationId: string; instanceId: string },
  ): Promise<CvmAddress | undefined> {
    const describe = client.DescribeAddresses;
    if (!describe) {
      throw new EcfError("provider_error", "SDK 客户端不支持 DescribeAddresses——无法证明 EIP 所有权/存在性，拒绝在不可观察状态下继续（D001 fail-closed）");
    }
    const lookup = async (): Promise<CvmAddress | undefined> => {
      if (allocationId) {
        const byId = await describe({ AddressIds: [allocationId] });
        const found = (byId.AddressSet ?? []).find((a) => a.AddressId === allocationId);
        if (found) return found;
        // Recorded id no longer describes anything — fall through to the
        // deterministic-name lookup before concluding anything.
      }
      const filters: CvmFilter[] = [{ Name: "address-name", Values: [identity.addressName] }];
      const byName = await describe({ Filters: filters });
      const matches = (byName.AddressSet ?? []).filter((a) => (a.AddressName ?? "") === identity.addressName);
      if (matches.length > 1) {
        throw new EcfError(
          "conflict",
          `确定性身份 ${identity.addressName} 匹配到多个 EIP（${matches.map((a) => a.AddressId).join(", ")}），所有权不明确，拒绝销毁，需人工核查（D001）`,
        );
      }
      const found = matches[0];
      if (found && allocationId && found.AddressId !== allocationId) {
        throw new EcfError(
          "conflict",
          `EIP 身份冲突：记录为 ${allocationId}，但确定性身份 ${identity.addressName} 对应 ${found.AddressId}；已拒绝销毁，需人工核查（D001）`,
        );
      }
      return found;
    };
    let found = await lookup();
    if (!found) {
      // Bounded re-observation: a stale/empty describe must not confirm
      // absence for a recorded allocation (P1-02).
      for (let attempt = 1; attempt < BREAK_GLASS_DESCRIBE_ATTEMPTS; attempt++) {
        await this.sleeper(this.describeRetryDelayMs);
        found = await lookup();
        if (found) break;
      }
    }
    if (!found) return undefined;
    this.assertBreakGlassOwnership(found, identity, expected);
    return found;
  }

  /**
   * Bounded post-release observation (P1-02): after a successful-looking
   * ReleaseAddresses, re-observe until the address is really gone. Returns
   * true when the address is STILL observable after the bounded attempts.
   */
  private async observeAddressUntilGone(
    client: CvmClientLike,
    identity: { addressName: string; clientToken: string },
    addressId: string,
  ): Promise<boolean> {
    const describe = client.DescribeAddresses;
    if (!describe) {
      throw new EcfError("provider_error", "SDK 客户端不支持 DescribeAddresses——无法验证释放结果（D001 fail-closed）");
    }
    for (let attempt = 0; attempt < BREAK_GLASS_DESCRIBE_ATTEMPTS; attempt++) {
      if (attempt > 0) await this.sleeper(this.describeRetryDelayMs);
      const resp = await describe({ AddressIds: [addressId] });
      const still = (resp.AddressSet ?? []).some((a) => a.AddressId === addressId);
      if (!still) return false;
    }
    return true;
  }

  /** Positive-ownership gate before any destructive action (D001). */
  private assertBreakGlassOwnership(
    address: CvmAddress,
    identity: { addressName: string; clientToken: string },
    expected: { operationId: string; instanceId: string },
  ): void {
    if ((address.AddressName ?? "") !== identity.addressName) {
      throw new EcfError(
        "conflict",
        `EIP ${address.AddressId} 不携带 ECF 确定性身份 ${identity.addressName}（foreign/unproven），拒绝释放（D001）`,
      );
    }
    // Provider-side ownership tags are part of the proof (P1-05): an editable
    // name alone never authorizes destruction. Untagged/legacy-tagged
    // resources fail closed for manual handling — they are never released.
    const tags: Record<string, string> = {};
    for (const tag of address.Tags ?? []) tags[tag.Key] = tag.Value;
    if (tags[EcfLabel.managed] !== "true" || tags["ecf:breakglass-op"] !== expected.operationId) {
      throw new EcfError(
        "conflict",
        `EIP ${address.AddressId} 缺少 ECF 所有权标签（${EcfLabel.managed}=true / ecf:breakglass-op=${expected.operationId}），foreign/unproven，拒绝释放（D001）`,
      );
    }
    if (address.InstanceId && address.InstanceId !== expected.instanceId) {
      throw new EcfError(
        "conflict",
        `EIP ${address.AddressId} 当前绑定到其它实例 ${address.InstanceId}（期望 ${expected.instanceId}），已拒绝销毁，需人工核查（D001）`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // release (§17.6: verify ownership tags, NotFound = success, idempotent)
  // -------------------------------------------------------------------------

  async release(lease: ComputeLease): Promise<ReleaseResult> {
    if (!lease.resource_id) {
      throw new EcfError("validation", `release requires resource_id on lease ${lease.lease_id}`);
    }
    const client = await this.clientFor(lease);
    const resp = await client.DescribeInstances({ InstanceIds: [lease.resource_id] });
    const instance = (resp.InstanceSet ?? [])[0];
    if (!instance || instance.InstanceState === "TERMINATED") {
      return { status: "not_found", message: "instance already gone" };
    }
    // §17.6 / §17.5: refuse to delete anything not labeled as ours.
    if (!isManagedBy(instanceLabels(instance), this.deployment)) {
      return {
        status: "failed",
        message: `refusing to release ${lease.resource_id}: missing ${EcfLabel.managed}=true / ${EcfLabel.deployment}=${this.deployment} tags (§17.6)`,
      };
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await client.TerminateInstances({ InstanceIds: [lease.resource_id] });
        // Don't leak deadman timers for destroyed instances (best-effort).
        await this.clearDeadman(client, lease.resource_id);
        return { status: "released" };
      } catch (err) {
        if (
          errorCodeMatches(err, "InvalidInstanceId.NotFound", "ResourceNotFound", "InvalidInstanceId.Malformed")
        ) {
          return { status: "not_found", message: sdkErrorMessage(err) };
        }
        if (errorCodeMatches(err, "ResourceInUse", "IncorrectInstanceStatus") && attempt < this.maxReleaseRetries) {
          await this.sleeper(this.releaseRetryDelayMs);
          continue;
        }
        return { status: "failed", message: `${sdkErrorCode(err) || "unknown error"}: ${sdkErrorMessage(err)}` };
      }
    }
  }
}

/** §17.2 managed labels merged with launch-spec labels (managed labels win). */
export function buildTags(deployment: string, lease: ComputeLease, spec: LaunchSpec): CvmTag[] {
  const labels: Record<string, string> = {
    ...spec.labels,
    ...managedLabels({
      deployment,
      leaseId: lease.lease_id,
      tenant: lease.tenant,
      purpose: spec.purpose,
      expiresAt: lease.expires_at,
    }),
  };
  return Object.entries(labels).map(([Key, Value]) => ({ Key, Value }));
}

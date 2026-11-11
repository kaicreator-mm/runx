/**
 * Lifecycle tests (§17): acquire params + idempotency (AC8), provider-side
 * deadman via action timers (§17.4), observe state mapping, renew timer reset,
 * release ownership checks + idempotency (§17.6).
 */
import { describe, expect, it } from "vitest";
import { EcfError, leaseAcquireToken } from "@ecf/contracts";
import { ACTION_TIMER_MIN_LEAD_SECONDS, DUPLICATE_RECOVERY_DESCRIBE_ATTEMPTS, TencentLifecycle, TIMER_ACTION_TERMINATE } from "../src/lifecycle.ts";
import type { LifecycleOptions } from "../src/lifecycle.ts";
import type { CvmRunInstancesParams, CvmTag } from "../src/client.ts";
import { FIXED_NOW, MANAGED_TAGS, makeLease, makeMockClient, makeOffer, makeSpec, sdkError } from "./helpers.ts";

function tagMap(tags: CvmTag[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of tags ?? []) out[t.Key] = t.Value;
  return out;
}

function makeLifecycle(client: ReturnType<typeof makeMockClient>, sleeps: number[] = [], overrides: Partial<LifecycleOptions> = {}) {
  const warnings: string[] = [];
  const lc = new TencentLifecycle(async () => client, {
    deployment: "dep-1",
    defaultRegion: "ap-guangzhou",
    now: () => FIXED_NOW,
    sleeper: async (ms: number) => {
      sleeps.push(ms);
    },
    onWarn: (w) => warnings.push(w),
    ...overrides,
  });
  return { lc, warnings };
}

describe("image metadata readback", () => {
  it("normalizes Tencent OS, architecture and system image size from the exact image id", async () => {
    const client = makeMockClient();
    client.DescribeImages.mockResolvedValueOnce({
      TotalCount: 1,
      ImageSet: [{
        ImageId: "img-details-1",
        ImageState: "NORMAL",
        OsType: "LINUX",
        OsName: "Ubuntu 22.04",
        Platform: "Ubuntu",
        Architecture: "x86_64",
        ImageSize: 50,
      }],
    });
    const { lc } = makeLifecycle(client);
    await expect(lc.imageDetails({ region: "ap-guangzhou", imageId: "img-details-1" })).resolves.toEqual({
      image_id: "img-details-1",
      platform: "linux",
      arch: "x86_64",
      system_disk_gib: 50,
    });
    expect(client.DescribeImages).toHaveBeenCalledWith({
      Filters: [{ Name: "image-id", Values: ["img-details-1"] }],
    });
  });

  it("does not invent OS/architecture/disk facts when provider metadata is incomplete", async () => {
    const client = makeMockClient();
    client.DescribeImages.mockResolvedValueOnce({
      TotalCount: 1,
      ImageSet: [{ ImageId: "img-incomplete", ImageState: "NORMAL", OsName: "unknown" }],
    });
    const { lc } = makeLifecycle(client);
    await expect(lc.imageDetails({ region: "ap-guangzhou", imageId: "img-incomplete" })).resolves.toEqual({
      image_id: "img-incomplete",
      platform: null,
      arch: null,
      system_disk_gib: null,
    });
  });
});

describe("acquire", () => {
  it("sends deterministic ClientToken = leaseAcquireToken and full private-worker params", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    const lease = makeLease({ offer: makeOffer() });
    const spec = makeSpec();

    const result = await lc.acquire(lease, spec);
    expect(result).toEqual({ status: "acquired", resource_id: "ins-new-1" });

    const params: CvmRunInstancesParams = client.RunInstances.mock.calls[0]?.[0] as CvmRunInstancesParams;
    // §17.1 / AC8: deterministic idempotency token from (lease_id, epoch)
    expect(params.ClientToken).toBe(leaseAcquireToken(lease));
    expect(params.ClientToken).toBe(leaseAcquireToken(makeLease({ offer: makeOffer() }))); // same lease+epoch → same token

    // Spot charge + market options
    expect(params.InstanceChargeType).toBe("SPOTPAID");
    expect(params.InstanceMarketOptions?.MarketType).toBe("spot"); // live API: only "spot" accepted
    expect(params.InstanceMarketOptions?.SpotOptions?.MaxPrice).toBe("0.25"); // bid capped at on-demand

    // §10.1: private worker — no public bandwidth, no public IP
    expect(params.InternetAccessible?.InternetMaxBandwidthOut).toBe(0);
    expect(params.InternetAccessible?.PublicIpAssigned).toBe(false);

    // Image from node_image.provider_image_id; disk clamped to CVM minimum
    expect(params.ImageId).toBe("img-ecf-1");
    expect(params.SystemDisk).toEqual({ DiskType: "CLOUD_PREMIUM", DiskSize: 50 });

    // Network wiring from spec
    expect(params.Placement).toEqual({ Zone: "ap-guangzhou-3" });
    expect(params.VirtualPrivateCloud).toEqual({ VpcId: "vpc-1", SubnetId: "subnet-1" });
    expect(params.SecurityGroupIds).toEqual(["sg-1"]);
    expect(params.LoginSettings?.KeyIds).toEqual(["skey-1"]);
    expect(params.InstanceCount).toBe(1);
    expect(params.InstanceType).toBe("S5.MEDIUM4");

    // §17.2: managed tags + spec labels
    const tagSpec = params.TagSpecification?.[0];
    expect(tagSpec?.ResourceType).toBe("instance");
    const tags = tagMap(tagSpec?.Tags);
    expect(tags["ecf:managed"]).toBe("true");
    expect(tags["ecf:deployment"]).toBe("dep-1");
    expect(tags["ecf:lease"]).toBe("lease-1");
    expect(tags["ecf:tenant"]).toBe("t1");
    expect(tags["ecf:purpose"]).toBe("job");
    expect(tags["ecf:expires_at"]).toBe("2026-09-20T12:00:00Z");
    expect(tags["team"]).toBe("core");
  });

  it("uses POSTPAID_BY_HOUR and no market options for on-demand", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    const result = await lc.acquire(makeLease({ billing: "on_demand" }), makeSpec({ billing: "on_demand" }));
    expect(result.status).toBe("acquired");
    const params = client.RunInstances.mock.calls[0]?.[0] as CvmRunInstancesParams;
    expect(params.InstanceChargeType).toBe("POSTPAID_BY_HOUR");
    expect(params.InstanceMarketOptions).toBeUndefined();
  });

  it("assigns public bandwidth only when public_ip is explicitly requested", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    await lc.acquire(
      makeLease({ billing: "on_demand" }),
      makeSpec({
        billing: "on_demand",
        network: { public_ip: true, subnet_id: "subnet-1", vpc_id: "vpc-1", egress_class: "registries" },
      }),
    );
    const params = client.RunInstances.mock.calls[0]?.[0] as CvmRunInstancesParams;
    expect(params.InternetAccessible?.InternetMaxBandwidthOut).toBeGreaterThan(0);
    expect(params.InternetAccessible?.PublicIpAssigned).toBe(true);
  });

  it("throws EcfError(validation) when node image provider_image_id is missing", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    await expect(
      lc.acquire(makeLease(), makeSpec({ node_image: { revision_id: "rev-1", provider_image_id: undefined } })),
    ).rejects.toMatchObject({ name: "EcfError", code: "validation" });
    expect(client.RunInstances).not.toHaveBeenCalled();
  });

  it("throws EcfError(validation) for spot acquire without a bid price on the lease", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    await expect(lc.acquire(makeLease({ offer: null }), makeSpec())).rejects.toBeInstanceOf(EcfError);
  });

  it("maps ResourceInsufficient / OperationDenied to retry_later", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.RunInstances.mockRejectedValueOnce(sdkError("ResourceInsufficient.SpecifiedInstanceType", "sold out"));
    const r1 = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r1.status).toBe("retry_later");
    expect(r1.message).toContain("ResourceInsufficient.SpecifiedInstanceType");

    client.RunInstances.mockRejectedValueOnce(sdkError("OperationDenied.InstanceQuotaLimit", "quota"));
    const r2 = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r2.status).toBe("retry_later");
  });

  it("maps other API errors to failed with the code in the message", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.RunInstances.mockRejectedValueOnce(sdkError("InvalidParameter.InstanceTypeMalformed", "bad type"));
    const r = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r.status).toBe("failed");
    expect(r.message).toContain("InvalidParameter.InstanceTypeMalformed");
  });

  it("recovers the instance id on duplicate ClientToken → already_exists (AC8), verifying ownership + repairing the deadman first", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.RunInstances.mockRejectedValueOnce(sdkError("InvalidClientToken.Duplicate", "token already used"));
    client.DescribeInstances.mockResolvedValueOnce({
      TotalCount: 1,
      InstanceSet: [{
        InstanceId: "ins-dup",
        InstanceState: "PENDING",
        PrivateIpAddresses: ["10.0.0.9"],
        InstanceName: "ecf-job-lease-1",
        Tags: MANAGED_TAGS,
      }],
    });
    const r = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r.status).toBe("already_exists");
    expect(r.resource_id).toBe("ins-dup");
    // Recovery queried by client-token filter
    const call = client.DescribeInstances.mock.calls[0]?.[0] as { Filters?: { Name: string; Values: string[] }[] };
    expect(call.Filters?.some((f) => f.Name === "client-token")).toBe(true);
    // F-C03: deadman installed/repaired BEFORE success is reported
    expect(client.ImportInstancesActionTimer).toHaveBeenCalledWith({
      InstanceIds: ["ins-dup"],
      ActionTimer: { TimerAction: TIMER_ACTION_TERMINATE, ActionTime: "2026-09-20T12:00:00Z" },
    });
  });

  // F-C03 (controller remediation): MISSING ownership tags can be cloud
  // tag-lag — the instance may still be ours, so this is INDETERMINATE
  // (retry_later), never a definitive failure (which would settle the lease
  // and allow a second provider effect under a new token).
  it("missing ownership tags (possible tag lag) → retry_later, never failed and never bound", async () => {
    const client = makeMockClient();
    const sleeps: number[] = [];
    const { lc, warnings } = makeLifecycle(client, sleeps);
    client.RunInstances.mockRejectedValueOnce(sdkError("InvalidClientToken.Duplicate", "dup"));
    client.DescribeInstances.mockResolvedValue({
      TotalCount: 1,
      InstanceSet: [{ InstanceId: "ins-untagged", InstanceState: "PENDING", InstanceName: "ecf-job-lease-1" }],
    });
    const r = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r.status).toBe("retry_later");
    expect(r.resource_id).toBeUndefined();
    expect(r.message).toContain("tag lag");
    // bounded re-observation ran (attempts-1 sleeps), then gave up honestly
    expect(sleeps).toHaveLength(DUPLICATE_RECOVERY_DESCRIBE_ATTEMPTS - 1);
    // never bound, never deleted, no deadman on an unproven resource
    expect(client.TerminateInstances).not.toHaveBeenCalled();
    expect(client.ImportInstancesActionTimer).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it("tag-lag converging inside the bounded re-observation → already_exists with the deadman repaired", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.RunInstances.mockRejectedValueOnce(sdkError("InvalidClientToken.Duplicate", "dup"));
    const untagged = {
      TotalCount: 1,
      InstanceSet: [{ InstanceId: "ins-lag", InstanceState: "PENDING" }],
    };
    const tagged = {
      TotalCount: 1,
      InstanceSet: [{ InstanceId: "ins-lag", InstanceState: "PENDING", Tags: MANAGED_TAGS }],
    };
    client.DescribeInstances.mockResolvedValueOnce(untagged).mockResolvedValueOnce(tagged);
    const r = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r.status).toBe("already_exists");
    expect(r.resource_id).toBe("ins-lag");
    expect(client.ImportInstancesActionTimer).toHaveBeenCalledWith({
      InstanceIds: ["ins-lag"],
      ActionTimer: { TimerAction: TIMER_ACTION_TERMINATE, ActionTime: "2026-09-20T12:00:00Z" },
    });
    expect(client.TerminateInstances).not.toHaveBeenCalled();
  });

  // CONFLICTING ownership is positive evidence against us → definitive refusal.
  it("refuses to bind an instance whose ecf:lease tag names a DIFFERENT lease", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.RunInstances.mockRejectedValueOnce(sdkError("InvalidClientToken.Duplicate", "dup"));
    client.DescribeInstances.mockResolvedValueOnce({
      TotalCount: 1,
      InstanceSet: [{
        InstanceId: "ins-other-lease",
        InstanceState: "RUNNING",
        Tags: MANAGED_TAGS.map((t) => (t.Key === "ecf:lease" ? { Key: "ecf:lease", Value: "lease-OTHER" } : t)),
      }],
    });
    const r = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r.status).toBe("failed");
    expect(r.message).toContain("CONFLICTING");
    expect(r.message).toContain("lease-OTHER");
    expect(client.TerminateInstances).not.toHaveBeenCalled();
    expect(client.ImportInstancesActionTimer).not.toHaveBeenCalled();
  });

  it("refuses to bind an instance tagged for a DIFFERENT deployment or explicitly unmanaged", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.RunInstances.mockRejectedValueOnce(sdkError("InvalidClientToken.Duplicate", "dup"));
    client.DescribeInstances.mockResolvedValueOnce({
      TotalCount: 1,
      InstanceSet: [{
        InstanceId: "ins-other-deploy",
        InstanceState: "RUNNING",
        Tags: MANAGED_TAGS.map((t) => (t.Key === "ecf:deployment" ? { Key: "ecf:deployment", Value: "other-deployment" } : t)),
      }],
    });
    const r1 = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r1.status).toBe("failed");
    expect(r1.message).toContain("other-deployment");

    client.RunInstances.mockRejectedValueOnce(sdkError("InvalidClientToken.Duplicate", "dup"));
    client.DescribeInstances.mockResolvedValueOnce({
      TotalCount: 1,
      InstanceSet: [{
        InstanceId: "ins-unmanaged",
        InstanceState: "RUNNING",
        Tags: MANAGED_TAGS.map((t) => (t.Key === "ecf:managed" ? { Key: "ecf:managed", Value: "false" } : t)),
      }],
    });
    const r2 = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r2.status).toBe("failed");
    expect(client.TerminateInstances).not.toHaveBeenCalled();
  });

  // F-C03: until DescribeInstances confirms the exact owned instance, the
  // outcome is recoverable/indeterminate — NEVER a resource-ID-less success.
  it("duplicate token with no confirmable instance is retry_later (indeterminate), never ID-less already_exists", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.RunInstances.mockRejectedValueOnce(sdkError("InvalidClientToken.Duplicate", "dup"));
    client.DescribeInstances.mockResolvedValue({ TotalCount: 0, InstanceSet: [] });
    const r = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r.status).toBe("retry_later");
    expect(r.resource_id).toBeUndefined();
    expect(r.message).toContain("Duplicate");
  });

  it("duplicate token whose DescribeInstances errors is retry_later (indeterminate), never a bind", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.RunInstances.mockRejectedValueOnce(sdkError("InvalidClientToken.Duplicate", "dup"));
    client.DescribeInstances.mockRejectedValue(sdkError("InternalError", "describe failed"));
    const r = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r.status).toBe("retry_later");
    expect(r.resource_id).toBeUndefined();
  });

  // F-C04: response loss / transport faults are indeterminate, not definitive.
  it("maps transport-level faults (no API error code) to retry_later — response loss is not failure", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.RunInstances.mockRejectedValueOnce(new Error("socket hang up"));
    const r1 = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r1.status).toBe("retry_later");

    client.RunInstances.mockRejectedValueOnce(sdkError("ClientNetworkError", "connection reset"));
    const r2 = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r2.status).toBe("retry_later");

    client.RunInstances.mockRejectedValueOnce(sdkError("RequestTimeout", "timed out"));
    const r3 = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r3.status).toBe("retry_later");
  });
});

describe("acquire deadman timer (§17.4 provider-side TTL)", () => {
  it("schedules TerminateInstances action timer at lease expires_at after RunInstances", async () => {
    const client = makeMockClient();
    const { lc, warnings } = makeLifecycle(client);
    const lease = makeLease({ offer: makeOffer(), expires_at: "2026-09-20T12:00:00Z" });
    const r = await lc.acquire(lease, makeSpec());
    expect(r.status).toBe("acquired");
    expect(client.ImportInstancesActionTimer).toHaveBeenCalledWith({
      InstanceIds: ["ins-new-1"],
      ActionTimer: { TimerAction: TIMER_ACTION_TERMINATE, ActionTime: "2026-09-20T12:00:00Z" },
    });
    expect(warnings).toEqual([]);
  });

  it("degrades to a warning (not failure) when the timer API rejects the pending instance", async () => {
    const client = makeMockClient();
    const { lc, warnings } = makeLifecycle(client);
    client.ImportInstancesActionTimer.mockRejectedValueOnce(
      sdkError("UnsupportedOperation.InstanceState", "instance not RUNNING yet"),
    );
    const r = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    // Acquire itself must still succeed — sweeper remains the backstop.
    expect(r).toEqual({ status: "acquired", resource_id: "ins-new-1" });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("deadman timer");
    expect(warnings[0]).toContain("UnsupportedOperation.InstanceState");
  });

  it("skips the timer (with warning) when expires_at is inside the 5-minute API minimum lead", async () => {
    const client = makeMockClient();
    const { lc, warnings } = makeLifecycle(client);
    const lease = makeLease({ offer: makeOffer(), expires_at: "2026-09-20T10:02:00Z" }); // now = 10:00
    const r = await lc.acquire(lease, makeSpec());
    expect(r.status).toBe("acquired");
    expect(client.ImportInstancesActionTimer).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`${ACTION_TIMER_MIN_LEAD_SECONDS}s`);
  });

  it("does not schedule any timer when actionTimerDeadman is disabled", async () => {
    const client = makeMockClient();
    const { lc, warnings } = makeLifecycle(client, [], { actionTimerDeadman: false });
    const r = await lc.acquire(makeLease({ offer: makeOffer() }), makeSpec());
    expect(r.status).toBe("acquired");
    expect(client.ImportInstancesActionTimer).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });
});

describe("observe", () => {
  const cases: [string, string][] = [
    ["PENDING", "starting"],
    ["LAUNCHING", "starting"],
    ["RUNNING", "running"],
    ["STOPPED", "stopped"],
    ["STOPPING", "stopped"],
    ["REBOOTING", "unknown"],
    ["TERMINATED", "not_found"],
  ];

  it.each(cases)("maps CVM state %s to %s", async (cvmState, expected) => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.DescribeInstances.mockResolvedValue({
      TotalCount: 1,
      InstanceSet: [{ InstanceId: "ins-1", InstanceState: cvmState, PrivateIpAddresses: ["10.0.0.7"] }],
    });
    const r = await lc.observe(makeLease());
    expect(r.status).toBe(expected);
    expect(r.observed_at).toBe(FIXED_NOW);
  });

  it("extracts private/public ip and reports not_found for empty results", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    const running = await lc.observe(makeLease());
    expect(running.status).toBe("running");
    expect(running.private_ip).toBe("10.0.0.7");

    client.DescribeInstances.mockResolvedValueOnce({ TotalCount: 0, InstanceSet: [] });
    const gone = await lc.observe(makeLease());
    expect(gone.status).toBe("not_found");
    expect(gone.message).toContain("reclaimed");
  });

  it("throws EcfError(validation) without a resource_id", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    await expect(lc.observe(makeLease({ resource_id: null }))).rejects.toBeInstanceOf(EcfError);
  });
});

describe("renew", () => {
  it("resets the action timer → renewed (provider-side deadman, §17.4)", async () => {
    const client = makeMockClient();
    const { lc, warnings } = makeLifecycle(client);
    client.DescribeInstancesActionTimer.mockResolvedValue({
      ActionTimers: [
        { ActionTimerId: "timer-old", Status: "UNDO", InstanceId: "ins-1", TimerAction: TIMER_ACTION_TERMINATE, ActionTime: "2026-09-20T12:00:00Z" },
      ],
    });
    const r = await lc.renew(makeLease(), "2026-09-20T14:00:00Z");
    expect(r).toEqual({ status: "renewed", expires_at: "2026-09-20T14:00:00Z" });
    // Old UNDO timer queried + deleted (only UNDO timers can be deleted)
    expect(client.DescribeInstancesActionTimer).toHaveBeenCalledWith({
      InstanceIds: ["ins-1"],
      StatusList: ["UNDO"],
    });
    expect(client.DeleteInstancesActionTimer).toHaveBeenCalledWith({ ActionTimerIds: ["timer-old"] });
    // New timer imported at the extended deadline
    expect(client.ImportInstancesActionTimer).toHaveBeenCalledWith({
      InstanceIds: ["ins-1"],
      ActionTimer: { TimerAction: TIMER_ACTION_TERMINATE, ActionTime: "2026-09-20T14:00:00Z" },
    });
    expect(warnings).toEqual([]);
  });

  it("maps ActionTimerForSpecialInstance to unsupported (sweeper fallback, §17.4)", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.ImportInstancesActionTimer.mockRejectedValueOnce(
      sdkError("UnsupportedOperation.ActionTimerForSpecialInstance", "The request does not support the instance `ins-1`"),
    );
    const r = await lc.renew(makeLease(), "2026-09-20T14:00:00Z");
    expect(r.status).toBe("unsupported");
    expect(r.message).toContain("sweeper");
  });

  it("imports a fresh timer even when none exists yet", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    const r = await lc.renew(makeLease(), "2026-09-20T14:00:00Z");
    expect(r.status).toBe("renewed");
    expect(client.DeleteInstancesActionTimer).not.toHaveBeenCalled();
    expect(client.ImportInstancesActionTimer).toHaveBeenCalledTimes(1);
  });

  it("fails when the new expires_at is inside the 5-minute minimum lead", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    const r = await lc.renew(makeLease(), "2026-09-20T10:04:00Z"); // now = 10:00
    expect(r.status).toBe("failed");
    expect(r.message).toContain(`${ACTION_TIMER_MIN_LEAD_SECONDS}s`);
    expect(client.ImportInstancesActionTimer).not.toHaveBeenCalled();
  });

  it("reports failed when the timer import itself errors", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.ImportInstancesActionTimer.mockRejectedValueOnce(sdkError("InvalidParameter.ActionTime", "bad time"));
    const r = await lc.renew(makeLease(), "2026-09-20T14:00:00Z");
    expect(r.status).toBe("failed");
    expect(r.message).toContain("InvalidParameter.ActionTime");
  });

  it("is unsupported when actionTimerDeadman is disabled (§17.4 sweeper+reaper fallback)", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client, [], { actionTimerDeadman: false });
    const r = await lc.renew(makeLease(), "2026-09-20T14:00:00Z");
    expect(r.status).toBe("unsupported");
    expect(r.message).toContain("§17.4");
    expect(client.ImportInstancesActionTimer).not.toHaveBeenCalled();
    expect(client.DescribeInstancesActionTimer).not.toHaveBeenCalled();
  });

  it("throws EcfError(validation) without a resource_id", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    await expect(lc.renew(makeLease({ resource_id: null }), "2026-09-20T14:00:00Z")).rejects.toBeInstanceOf(EcfError);
  });
});

describe("release", () => {
  it("refuses unmanaged instances and never calls TerminateInstances (§17.6)", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.DescribeInstances.mockResolvedValue({
      TotalCount: 1,
      InstanceSet: [{ InstanceId: "ins-1", InstanceState: "RUNNING", Tags: [{ Key: "ecf:managed", Value: "true" }, { Key: "ecf:deployment", Value: "OTHER-deployment" }] }],
    });
    const r = await lc.release(makeLease());
    expect(r.status).toBe("failed");
    expect(r.message).toContain("refusing");
    expect(client.TerminateInstances).not.toHaveBeenCalled();
  });

  it("releases managed instances", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    const r = await lc.release(makeLease());
    expect(r).toEqual({ status: "released" });
    expect(client.TerminateInstances).toHaveBeenCalledWith({ InstanceIds: ["ins-1"] });
  });

  it("deletes pending action timers best-effort after termination (no timer leaks)", async () => {
    const client = makeMockClient();
    const { lc, warnings } = makeLifecycle(client);
    client.DescribeInstancesActionTimer.mockResolvedValue({
      ActionTimers: [{ ActionTimerId: "timer-x", Status: "UNDO", InstanceId: "ins-1" }],
    });
    const r = await lc.release(makeLease());
    expect(r.status).toBe("released");
    expect(client.DeleteInstancesActionTimer).toHaveBeenCalledWith({ ActionTimerIds: ["timer-x"] });
    expect(warnings).toEqual([]);
  });

  it("still reports released when timer cleanup fails (warned only)", async () => {
    const client = makeMockClient();
    const { lc, warnings } = makeLifecycle(client);
    client.DescribeInstancesActionTimer.mockRejectedValue(sdkError("RequestLimitExceeded", "throttled"));
    const r = await lc.release(makeLease());
    expect(r.status).toBe("released");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("action-timer cleanup");
  });

  it("does not touch timers when actionTimerDeadman is disabled", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client, [], { actionTimerDeadman: false });
    const r = await lc.release(makeLease());
    expect(r.status).toBe("released");
    expect(client.DescribeInstancesActionTimer).not.toHaveBeenCalled();
    expect(client.DeleteInstancesActionTimer).not.toHaveBeenCalled();
  });

  it("treats a vanished instance as not_found (idempotent release, §17.6)", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.DescribeInstances.mockResolvedValue({ TotalCount: 0, InstanceSet: [] });
    const r = await lc.release(makeLease());
    expect(r.status).toBe("not_found");
    expect(client.TerminateInstances).not.toHaveBeenCalled();
  });

  it("maps TerminateInstances NotFound errors to not_found", async () => {
    const client = makeMockClient();
    const { lc } = makeLifecycle(client);
    client.TerminateInstances.mockRejectedValueOnce(sdkError("InvalidInstanceId.NotFound", "gone"));
    const r = await lc.release(makeLease());
    expect(r.status).toBe("not_found");
  });

  it("retries ResourceInUse with the injected sleeper, then succeeds", async () => {
    const client = makeMockClient();
    const sleeps: number[] = [];
    const { lc } = makeLifecycle(client, sleeps);
    client.TerminateInstances
      .mockRejectedValueOnce(sdkError("ResourceInUse", "busy"))
      .mockRejectedValueOnce(sdkError("ResourceInUse", "busy"));
    const r = await lc.release(makeLease());
    expect(r.status).toBe("released");
    expect(client.TerminateInstances).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([2000, 2000]);
  });

  it("fails after exhausting ResourceInUse retries", async () => {
    const client = makeMockClient();
    const sleeps: number[] = [];
    const { lc } = makeLifecycle(client, sleeps);
    client.TerminateInstances.mockRejectedValue(sdkError("ResourceInUse", "busy"));
    const r = await lc.release(makeLease());
    expect(r.status).toBe("failed");
    expect(client.TerminateInstances).toHaveBeenCalledTimes(4); // 1 + 3 retries
    expect(sleeps).toHaveLength(3);
  });
});

/**
 * acquire() — DryRun-first sequence, deterministic ClientToken (§17.1/AC8),
 * private-by-default networking (§10.1/AC3), AutoReleaseTime clamping (§17.4),
 * ECF tags (§17.2), failure and idempotency paths.
 */
import { describe, expect, it } from "vitest";
import { leaseAcquireToken } from "@ecf/contracts";
import { AliyunApiError } from "../src/client.ts";
import type { RunInstancesParams } from "../src/client.ts";
import { createTestEnv, DEPLOYMENT, makeInstance, makeLease, makeSpec, FakeEcs } from "./fakes.ts";
import type { TestEnv } from "./fakes.ts";

/** DryRunOperation on the dry run, success on the real run; records tokens. */
function programHappyRun(fake: FakeEcs, instanceId = "i-new0001"): void {
  fake.on("runInstances", (params: RunInstancesParams) => {
    if (params.dryRun) throw new AliyunApiError("DryRunOperation", "Dry-run operation, request is valid");
    return { instanceIds: [instanceId], requestId: "req-1" };
  });
}

function happyEnv(): TestEnv {
  const env = createTestEnv({ onFake: (_region, fake) => programHappyRun(fake) });
  return env;
}

function realRunParams(env: TestEnv, region = "cn-hongkong"): RunInstancesParams {
  const calls = env.fakeFor(region).callsTo("runInstances") as RunInstancesParams[];
  const real = calls.filter((c) => !c.dryRun);
  expect(real.length).toBe(1);
  return real[0] as RunInstancesParams;
}

describe("acquire", () => {
  it("runs DryRun first, then the real RunInstances, and returns the instance id", async () => {
    const env = happyEnv();
    const lease = makeLease();
    const result = await env.provider.acquire(lease, makeSpec());

    expect(result.status).toBe("acquired");
    expect(result.resource_id).toBe("i-new0001");
    expect(result.expires_at).toBe("2026-09-20T02:00:00Z"); // lease.expires_at (deterministic for token replay, AC8)

    const fake = env.fakeFor("cn-hongkong");
    expect(fake.calls.map((c) => c.method)).toEqual(["runInstances", "runInstances"]);
    const [dry, real] = fake.callsTo("runInstances") as RunInstancesParams[];
    expect(dry?.dryRun).toBe(true);
    expect(real?.dryRun).toBe(false);
  });

  it("uses the lease's deterministic ClientToken for the real run (stable across retries)", async () => {
    const env = happyEnv();
    const lease = makeLease();
    const expected = leaseAcquireToken(lease);

    await env.provider.acquire(lease, makeSpec());
    // A retry after e.g. an engine timeout must produce the SAME token (AC8).
    const env2 = happyEnv();
    await env2.provider.acquire(makeLease(), makeSpec());

    expect(realRunParams(env).clientToken).toBe(expected);
    expect(realRunParams(env2).clientToken).toBe(expected);
    // The dry run must not consume the lease token (Python: dry-run tokens get recorded).
    const dry = (env.fakeFor("cn-hongkong").callsTo("runInstances") as RunInstancesParams[])[0];
    expect(dry?.clientToken).not.toBe(expected);
    expect(dry?.clientToken).toBe(`${expected}-dryrun`);
  });

  it("bumps the token with the lease epoch (fencing, §17.3)", async () => {
    const env = happyEnv();
    await env.provider.acquire(makeLease({ epoch: 2 }), makeSpec());
    expect(realRunParams(env).clientToken).toBe(leaseAcquireToken(makeLease({ epoch: 2 })));
    expect(realRunParams(env).clientToken).not.toBe(leaseAcquireToken(makeLease({ epoch: 1 })));
  });

  it("launches a private worker by default: 0 Mbps out, no public IP fields (§10.1, AC3)", async () => {
    const env = happyEnv();
    await env.provider.acquire(makeLease(), makeSpec());
    const params = realRunParams(env);
    expect(params.internetMaxBandwidthOut).toBe(0);
    expect(params.internetChargeType).toBeUndefined();
  });

  it("allocates a public IP with PayByTraffic only when explicitly requested", async () => {
    const env = happyEnv();
    const spec = makeSpec({
      network: { public_ip: true, subnet_id: "vsw-ecf001", security_group_id: "sg-ecf001", egress_class: "internet" },
    });
    await env.provider.acquire(makeLease(), spec);
    const params = realRunParams(env);
    expect(params.internetChargeType).toBe("PayByTraffic");
    expect(params.internetMaxBandwidthOut).toBe(10);
  });

  it("builds spot params: PostPaid + SpotAsPriceGo + SpotDuration=1 (§8.4)", async () => {
    const env = happyEnv();
    await env.provider.acquire(makeLease(), makeSpec());
    const params = realRunParams(env);
    expect(params).toMatchObject({
      regionId: "cn-hongkong",
      zoneId: "cn-hongkong-d",
      instanceType: "ecs.e-c1m2.xlarge",
      imageId: "m-ecfnode5g",
      instanceChargeType: "PostPaid",
      spotStrategy: "SpotAsPriceGo",
      spotDuration: 1,
      securityGroupId: "sg-ecf001",
      vSwitchId: "vsw-ecf001",
      instanceName: "ecf-job",
      amount: 1,
      autoReleaseTime: "2026-09-20T02:00:00Z",
    });
    expect(params.systemDisk).toEqual({ category: "cloud_essd", size: 5, performanceLevel: "PL0" });
  });

  it("omits spot params for on-demand launches", async () => {
    const env = happyEnv();
    await env.provider.acquire(makeLease(), makeSpec({ billing: "on_demand" }));
    const params = realRunParams(env);
    expect(params.spotStrategy).toBeUndefined();
    expect(params.spotDuration).toBeUndefined();
    expect(params.instanceChargeType).toBe("PostPaid");
  });

  it("clamps AutoReleaseTime to the API minimum of now+30min (§17.4)", async () => {
    const env = happyEnv();
    const result = await env.provider.acquire(makeLease({ expires_at: "2026-09-20T00:10:00Z" }), makeSpec({ ttl_minutes: 10 }));
    expect(realRunParams(env).autoReleaseTime).toBe("2026-09-20T00:30:00Z");
    expect(result.expires_at).toBe("2026-09-20T00:30:00Z");
  });

  it("replays byte-identical params: AutoReleaseTime derives from lease.expires_at, not now (AC8)", async () => {
    const env = happyEnv();
    const lease = makeLease({ expires_at: "2026-09-20T05:00:00Z" });
    // spec ttl deliberately differs from the lease expiry — the lease wins,
    // so a retry after clock drift still sends identical parameters.
    await env.provider.acquire(lease, makeSpec({ ttl_minutes: 35 }));
    await env.provider.acquire(lease, makeSpec({ ttl_minutes: 35 }));
    const reals = (env.fakeFor("cn-hongkong").callsTo("runInstances") as RunInstancesParams[]).filter((p) => !p.dryRun);
    expect(reals.length).toBe(2);
    expect(reals[0]?.autoReleaseTime).toBe("2026-09-20T05:00:00Z");
    expect(reals[1]?.autoReleaseTime).toBe(reals[0]?.autoReleaseTime);
    expect(reals[1]?.clientToken).toBe(reals[0]?.clientToken);
  });

  it("maps IdempotentParameterMismatch to already_exists via the lease-tag lookup (AC8)", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) => {
          if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
          throw new AliyunApiError("IdempotentParameterMismatch", "Arguments inconsistent with previous request");
        });
        fake.on("describeInstances", () => ({ instances: [makeInstance({ instanceId: "i-prev0001" })], nextToken: null }));
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("already_exists");
    expect(result.resource_id).toBe("i-prev0001");
  });

  it("normalizes minute-precision AutoReleaseTime when replaying an existing instance", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) => {
          if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
          throw new AliyunApiError("IdempotentParameterMismatch", "Arguments inconsistent with previous request");
        });
        fake.on("describeInstances", () => ({
          instances: [makeInstance({ instanceId: "i-prev0001", autoReleaseTime: "2026-10-25T10:46Z" })], nextToken: null,
        }));
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result).toMatchObject({
      status: "already_exists", resource_id: "i-prev0001", expires_at: "2026-10-25T10:46:00Z",
    });
  });

  it("returns a null expiry instead of an invalid provider timestamp on replay", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) => {
          if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
          throw new AliyunApiError("IdempotentParameterMismatch", "Arguments inconsistent with previous request");
        });
        fake.on("describeInstances", () => ({
          instances: [makeInstance({ autoReleaseTime: "not-a-timestamp" })], nextToken: null,
        }));
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result).toMatchObject({ status: "already_exists", expires_at: null });
  });

  it("treats a dry-run token replay mismatch as an already-passed dry run and proceeds", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) => {
          if (params.dryRun) throw new AliyunApiError("IdempotentParameterMismatch", "dry-run token replayed");
          return { instanceIds: ["i-replay1"], requestId: "req-r" };
        });
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("acquired");
    expect(result.resource_id).toBe("i-replay1");
  });

  it("tags the instance with the ECF managed labels plus user labels (§17.2)", async () => {
    const env = happyEnv();
    await env.provider.acquire(makeLease(), makeSpec());
    const tags = Object.fromEntries(realRunParams(env).tags.map((t) => [t.key, t.value]));
    expect(tags).toMatchObject({
      "ecf:managed": "true",
      "ecf:deployment": DEPLOYMENT,
      "ecf:lease": "lease-0001",
      "ecf:tenant": "team-a",
      "ecf:purpose": "job",
      "ecf:expires_at": "2026-09-20T02:00:00Z",
      team: "core",
    });
  });

  it("lets managed identity labels win over colliding user labels", async () => {
    const env = happyEnv();
    await env.provider.acquire(makeLease(), makeSpec({ labels: { "ecf:managed": "false", "ecf:deployment": "evil" } }));
    const tags = Object.fromEntries(realRunParams(env).tags.map((t) => [t.key, t.value]));
    expect(tags["ecf:managed"]).toBe("true");
    expect(tags["ecf:deployment"]).toBe(DEPLOYMENT);
  });

  it("reuses the existing owned instance when a dry-run replay hits spot stock exhaustion", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", () => {
          throw new AliyunApiError("OperationDenied.NoStock", "spot capacity exhausted");
        });
        fake.on("describeInstances", (params) => {
          expect(params.tagFilters).toContainEqual({ key: "ecf:lease", value: "lease-0001" });
          expect(params.tagFilters).toContainEqual({ key: "ecf:deployment", value: DEPLOYMENT });
          return { instances: [makeInstance({ instanceId: "i-existing-spot" })], nextToken: null };
        });
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result).toMatchObject({ status: "already_exists", resource_id: "i-existing-spot" });
    // No second real launch is allowed after the capacity-refused dry run.
    expect(env.fakeFor("cn-hongkong").countCalls("runInstances")).toBe(1);
    expect(env.fakeFor("cn-hongkong").countCalls("describeInstances")).toBe(1);
  });

  it("keeps a stock-refused dry run failed when no existing owned instance can be proven", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", () => {
          throw new AliyunApiError("OperationDenied.NoStock", "spot capacity exhausted");
        });
        fake.on("describeInstances", () => ({ instances: [], nextToken: null }));
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("failed");
    expect(env.fakeFor("cn-hongkong").countCalls("runInstances")).toBe(1);
  });

  it("reports failed with the API message when the DryRun fails (e.g. quota)", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", () => {
          throw new AliyunApiError("OperationDenied.QuotaExceed", "Instance quota exceeded");
        });
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("failed");
    expect(result.message).toContain("dry run failed");
    expect(result.message).toContain("OperationDenied.QuotaExceed");
    // The real run must never happen after a failed dry run.
    expect(env.fakeFor("cn-hongkong").countCalls("runInstances")).toBe(1);
  });

  it("reports failed on insufficient balance during DryRun (docs/05-aliyun.md)", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", () => {
          throw new AliyunApiError("InvalidAccountStatus.NotEnoughBalance", "balance too low");
        });
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("failed");
    expect(result.message).toContain("NotEnoughBalance");
  });

  it("treats a normally-returning DryRun as passed", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) =>
          params.dryRun ? { instanceIds: [] } : { instanceIds: ["i-ok"] },
        );
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("acquired");
    expect(result.resource_id).toBe("i-ok");
  });

  it("returns already_exists when the token repeat hits an existing instance (AC8)", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) => {
          if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
          throw new AliyunApiError("IdempotentProcessing", "A previous request with the same ClientToken is processing");
        });
        fake.on("describeInstances", (params) => {
          expect(params.tagFilters).toContainEqual({ key: "ecf:lease", value: "lease-0001" });
          expect(params.tagFilters).toContainEqual({ key: "ecf:deployment", value: DEPLOYMENT });
          return { instances: [makeInstance({ instanceId: "i-exist01" })], nextToken: null };
        });
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("already_exists");
    expect(result.resource_id).toBe("i-exist01");
  });

  it("returns retry_later when an idempotent repeat cannot find the instance yet", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) => {
          if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
          throw new AliyunApiError("IdempotentProcessing", "processing");
        });
        fake.on("describeInstances", () => ({ instances: [], nextToken: null }));
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("retry_later");
  });

  it("maps throttling on the real run to retry_later", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) => {
          if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
          throw new AliyunApiError("Throttling.User", "Request was denied due to user flow control");
        });
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("retry_later");
  });

  // ---------------------------------------------------------------------------
  // F-C04 (H1 remediation, mirroring the Tencent lane): response loss and
  // effect-ambiguous outcomes are INDETERMINATE — never a definitive failed
  // that would settle the lease and allow a second provider effect.
  // ---------------------------------------------------------------------------

  it("maps response loss (no API code) on the real run to retry_later, never failed", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) => {
          if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
          throw new Error("socket hang up"); // transport layer — no code at all
        });
        fake.on("describeInstances", () => ({ instances: [], nextToken: null }));
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("retry_later");
    expect(result.message).toContain("indeterminate");
    // the ambiguity was reconciled through the exact lease-tag lookup
    const describes = env.fakeFor("cn-hongkong").callsTo("describeInstances") as { tagFilters?: unknown }[];
    expect(describes).toHaveLength(1);
    expect(describes[0]?.tagFilters).toContainEqual({ key: "ecf:lease", value: "lease-0001" });
  });

  it("maps effect-ambiguous API codes (InternalError/ServiceUnavailable/timeouts) to retry_later", async () => {
    for (const code of ["InternalError", "ServiceUnavailable", "RequestTimeout", "ConnectionTimeout"]) {
      const env = createTestEnv({
        onFake: (_region, fake) => {
          fake.on("runInstances", (params: RunInstancesParams) => {
            if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
            throw new AliyunApiError(code, `${code} while launching`);
          });
          fake.on("describeInstances", () => ({ instances: [], nextToken: null }));
        },
      });
      const result = await env.provider.acquire(makeLease(), makeSpec());
      expect(result.status, code).toBe("retry_later");
    }
  });

  it("a 2xx RunInstances response without an instance id is retry_later (ID-less outcome indeterminate)", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) => {
          if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
          return { instanceIds: [], requestId: "req-1" }; // ID-less 2xx
        });
        fake.on("describeInstances", () => ({ instances: [], nextToken: null }));
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("retry_later");
    expect(result.message).toContain("no instance id");
  });

  it("an ID-less 2xx whose lease-tag lookup finds the exact owned instance → already_exists", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) => {
          if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
          return { instanceIds: [], requestId: "req-1" };
        });
        fake.on("describeInstances", () => ({ instances: [makeInstance({ instanceId: "i-landed1" })], nextToken: null }));
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("already_exists");
    expect(result.resource_id).toBe("i-landed1");
  });

  it("an effect-ambiguous error whose lease-tag lookup finds the exact owned instance → already_exists (existing findExistingByLease, AC8)", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("runInstances", (params: RunInstancesParams) => {
          if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
          throw new AliyunApiError("ServiceUnavailable", "service temporarily unavailable");
        });
        fake.on("describeInstances", () => ({ instances: [makeInstance({ instanceId: "i-exist02" })], nextToken: null }));
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("already_exists");
    expect(result.resource_id).toBe("i-exist02");
  });

  it("definitive validation/parameter/quota rejections on the real run remain failed (provably no effect)", async () => {
    for (const code of ["InvalidParameter.VSwitch", "MissingParameter", "QuotaExceed.Instances", "OperationDenied"]) {
      const env = createTestEnv({
        onFake: (_region, fake) => {
          fake.on("runInstances", (params: RunInstancesParams) => {
            if (params.dryRun) throw new AliyunApiError("DryRunOperation", "valid");
            throw new AliyunApiError(code, `${code}: request rejected before launch`);
          });
          fake.on("describeInstances", () => ({ instances: [], nextToken: null }));
        },
      });
      const result = await env.provider.acquire(makeLease(), makeSpec());
      expect(result.status, code).toBe("failed");
    }
  });

  it("skips the DryRun when disabled", async () => {
    const env = createTestEnv({
      provider: { dryRun: false },
      onFake: (_region, fake) => {
        fake.on("runInstances", () => ({ instanceIds: ["i-nodry"] }));
      },
    });
    const result = await env.provider.acquire(makeLease(), makeSpec());
    expect(result.status).toBe("acquired");
    const calls = env.fakeFor("cn-hongkong").callsTo("runInstances") as RunInstancesParams[];
    expect(calls).toHaveLength(1);
    expect(calls[0]?.dryRun).toBe(false);
    expect(calls[0]?.clientToken).toBe(leaseAcquireToken(makeLease()));
  });

  it("rejects a missing vSwitch/security group when provisioning is disabled", async () => {
    const env = happyEnv();
    const spec = makeSpec({ network: { public_ip: false, egress_class: "registries" } });
    await expect(env.provider.acquire(makeLease(), spec)).rejects.toMatchObject({ code: "validation" });
    expect(env.fakeFor("cn-hongkong").countCalls("runInstances")).toBe(0);
  });

  it("rejects a missing node image (AC5: no latest-public-image at run time)", async () => {
    const env = happyEnv();
    await expect(env.provider.acquire(makeLease(), makeSpec({ node_image: null }))).rejects.toMatchObject({
      code: "validation",
    });
  });

  it("rejects billing=fixed (served by the fixed pool, §8.1)", async () => {
    const env = happyEnv();
    await expect(env.provider.acquire(makeLease(), makeSpec({ billing: "fixed" }))).rejects.toMatchObject({
      code: "validation",
    });
  });

  it("auto-provisions vSwitch + security group when enabled and the spec lacks them", async () => {
    const env = createTestEnv({
      provider: { provisionNetwork: true },
      onFake: (_region, fake) => {
        programHappyRun(fake);
        fake.on("describeVpcs", () => ({
          vpcs: [{ vpcId: "vpc-default", cidrBlock: "172.30.0.0/16", isDefault: true }],
        }));
        fake.on("describeVSwitches", (params) =>
          params.vSwitchId
            ? { vSwitches: [{ vSwitchId: params.vSwitchId, status: "Available" }] }
            : { vSwitches: [] },
        );
        fake.on("describeSecurityGroups", () => ({ securityGroups: [] }));
        fake.on("createSecurityGroup", () => ({ securityGroupId: "sg-prov01" }));
      },
    });
    env.vpc.responder = () => ({ vSwitchId: "vsw-prov01" });
    const result = await env.provider.acquire(makeLease(), makeSpec({ network: { public_ip: false, egress_class: "registries" } }));
    expect(result.status).toBe("acquired");
    const params = realRunParams(env);
    expect(params.vSwitchId).toBe("vsw-prov01");
    expect(params.securityGroupId).toBe("sg-prov01");
    expect(env.vpc.calls[0]?.params.cidrBlock).toBe("172.30.0.0/24");
  });
});

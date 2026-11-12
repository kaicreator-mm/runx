/**
 * Provider surface tests: createTencentProvider wiring, facts (§7.2/§8.2),
 * GcSupport detection, env credential handling (§16.2).
 */
import { describe, expect, it } from "vitest";
import { ComputeRequirementSchema, ProviderFactsSchema, supportsGc } from "@ecf/contracts";
import type { ImageBakingProvider, Provider } from "@ecf/contracts";
import { createTencentProvider, TencentProvider } from "../src/index.ts";
import { tencentCredentialsFromEnv } from "../src/client.ts";
import { TENCENT_DEFAULT_REGIONS, tencentProviderFacts } from "../src/facts.ts";
import { collectOffers } from "../src/offers.ts";
import { FIXED_NOW, makeLease, makeMockClient, makeOffer, makeSpec, sdkError } from "./helpers.ts";

function makeProvider(client = makeMockClient(), warnings: string[] = []) {
  const provider = createTencentProvider({
    deployment: "dep-1",
    account: "sub-account-42",
    defaultRegion: "ap-guangzhou",
    clientFactory: async () => client,
    now: () => FIXED_NOW,
    onWarn: (w) => warnings.push(w),
  });
  return { provider, client, warnings };
}

describe("createTencentProvider", () => {
  it("exposes name/account/regions and satisfies Provider + GcSupport", () => {
    const { provider } = makeProvider();
    expect(provider).toBeInstanceOf(TencentProvider);
    expect(provider.name).toBe("tencent");
    expect(provider.account).toBe("sub-account-42");
    expect(provider.defaultRegions()).toEqual(TENCENT_DEFAULT_REGIONS);
    expect(supportsGc(provider as Provider)).toBe(true);
  });

  it("reports documented provider facts (action-timer deadman on by default)", () => {
    const facts = tencentProviderFacts();
    expect(() => ProviderFactsSchema.parse(facts)).not.toThrow();
    expect(facts.provider).toBe("tencent");
    expect(facts.supports).toEqual({
      spot: true,
      on_demand: true,
      dry_run: false,
      auto_release_time: true, // CVM action timer (定时销毁) = provider deadman (§17.4)
      private_ip_only: true, // §10.1
      spot_interruption_notice: true, // ~5 min via instance metadata
    });
    expect(facts.billing_rules).toEqual({
      min_billable_seconds: 3600,
      billing_increment_seconds: 3600,
      currency: "CNY",
    });
    expect(facts.interruption).toEqual({ protection_seconds_default: 0, notice_seconds: 300 });
    // ActionTime must be > now + 5 min (documented API constraint)
    expect(facts.ttl.min_lead_seconds).toBe(300);
    expect(makeProvider().provider.providerFacts()).toEqual(facts);
  });

  it("reports auto_release_time false / zero lead when the deadman is disabled", () => {
    const facts = tencentProviderFacts({ actionTimerDeadman: false });
    expect(facts.supports.auto_release_time).toBe(false);
    expect(facts.ttl.min_lead_seconds).toBe(0);
    const provider = createTencentProvider({
      deployment: "dep-1",
      clientFactory: async () => makeMockClient(),
      actionTimerDeadman: false,
    });
    expect(provider.providerFacts()).toEqual(facts);
  });

  it("listOffers returns offers and routes region failures to onWarn", async () => {
    const warnings: string[] = [];
    const provider = createTencentProvider({
      deployment: "dep-1",
      clientFactory: async (region) => {
        if (region === "ap-guangzhou") throw sdkError("RequestLimitExceeded", "slow down");
        return makeMockClient();
      },
      now: () => FIXED_NOW,
      onWarn: (w) => warnings.push(w),
    });
    const req = ComputeRequirementSchema.parse({
      cpu: 2,
      memory_gib: 4,
      max_seconds: 3600,
      regions: ["ap-guangzhou", "ap-shanghai"],
    });
    const offers = await provider.listOffers(req);
    expect(offers.length).toBeGreaterThan(0);
    expect(offers.every((o) => o.account === "" && o.region === "ap-shanghai")).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ap-guangzhou");
  });

  it("propagates account label onto offers", async () => {
    const { provider } = makeProvider();
    const req = ComputeRequirementSchema.parse({
      cpu: 2,
      memory_gib: 4,
      max_seconds: 3600,
      regions: ["ap-guangzhou"],
    });
    const offers = await provider.listOffers(req);
    expect(offers.every((o) => o.account === "sub-account-42")).toBe(true);
  });

  it("delegates lifecycle operations (acquire/checkStock/renew/release)", async () => {
    const { provider, client } = makeProvider();
    const lease = makeLease({ offer: makeOffer() });

    const acquired = await provider.acquire(lease, makeSpec());
    expect(acquired.status).toBe("acquired");
    expect(client.RunInstances).toHaveBeenCalledTimes(1);

    expect(await provider.checkStock(makeOffer())).toBe(true);

    // Default: action-timer deadman enabled → renew resets the timer (§17.4)
    const renewed = await provider.renew(lease, "2026-09-20T14:00:00Z");
    expect(renewed).toEqual({ status: "renewed", expires_at: "2026-09-20T14:00:00Z" });
    expect(client.ImportInstancesActionTimer).toHaveBeenCalledTimes(2); // acquire + renew

    const observed = await provider.observe(lease);
    expect(observed.status).toBe("running");

    const released = await provider.release({ ...lease, resource_id: "ins-1" });
    expect(released.status).toBe("released");
    expect(client.TerminateInstances).toHaveBeenCalledTimes(1);

    const managed = await provider.listManaged("dep-1", "ap-guangzhou");
    expect(managed).toHaveLength(1);
    expect(managed[0]?.resource_id).toBe("ins-1");
  });

  it("collectOffers defaults to all default regions when req.regions is empty", async () => {
    const seen: string[] = [];
    const client = makeMockClient();
    await collectOffers(
      async (region) => {
        seen.push(region);
        return client;
      },
      [],
      ComputeRequirementSchema.parse({ cpu: 2, memory_gib: 4, max_seconds: 3600 }),
      { now: () => FIXED_NOW },
    );
    expect(seen).toEqual([...TENCENT_DEFAULT_REGIONS]);
  });
});

describe("tencentCredentialsFromEnv", () => {
  it("throws EcfError(unauthorized) with a clear message when credentials are missing", () => {
    try {
      tencentCredentialsFromEnv({});
      expect.unreachable();
    } catch (err) {
      expect(err).toMatchObject({ name: "EcfError", code: "unauthorized" });
      expect((err as Error).message).toContain("TENCENT_CLOUD_ACCESS_KEY_ID");
    }
  });

  it("reads the canonical env vars", () => {
    expect(
      tencentCredentialsFromEnv({
        TENCENT_CLOUD_ACCESS_KEY_ID: "AKIDx",
        TENCENT_CLOUD_ACCESS_KEY_SECRET: "secret",
      }),
    ).toEqual({ secretId: "AKIDx", secretKey: "secret" });
  });

  it("supports the SECRET_ID/SECRET_KEY aliases", () => {
    expect(
      tencentCredentialsFromEnv({ TENCENT_CLOUD_SECRET_ID: "AKIDy", TENCENT_CLOUD_SECRET_KEY: "s2" }),
    ).toEqual({ secretId: "AKIDy", secretKey: "s2" });
  });
});

describe("ImageBakingProvider surface", () => {
  it("exposes every method the MCP image-build runner's fail-closed probe requires", () => {
    // composeMcpImageBuildRunner rejects a provider unless createImageFromInstance,
    // imageStatus AND imageDetails are all present — the composed class must
    // therefore delegate the COMPLETE baking surface, not a subset (#858 R9 E3).
    const { provider } = makeProvider();
    const baking = provider as unknown as Partial<ImageBakingProvider>;
    expect(typeof baking.createImageFromInstance).toBe("function");
    expect(typeof baking.imageStatus).toBe("function");
    expect(typeof baking.imageDetails).toBe("function");
  });
});

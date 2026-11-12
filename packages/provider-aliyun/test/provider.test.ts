/** Provider facts (§7.2/§18), factory wiring, and contract conformance. */
import { describe, expect, it } from "vitest";
import { supportsGc } from "@ecf/contracts";
import type { ImageBakingProvider, Provider } from "@ecf/contracts";
import { EcfError } from "@ecf/contracts";
import {
  DEFAULT_REGIONS,
  MIN_BILLABLE_SECONDS,
  NOTICE_SECONDS,
  PROTECTION_SECONDS,
  PROVIDER_NAME,
  TTL_MIN_LEAD_SECONDS,
  aliyunCredentialsFromEnv,
  createAliyunProvider,
  providerFacts,
} from "../src/index.ts";
import { createTestEnv } from "./fakes.ts";

describe("providerFacts", () => {
  it("declares the Aliyun capabilities ECF relies on", () => {
    const facts = providerFacts();
    expect(facts).toMatchObject({
      provider: "aliyun",
      regions: [...DEFAULT_REGIONS],
      supports: {
        spot: true,
        on_demand: true,
        dry_run: true,
        auto_release_time: true,
        private_ip_only: true,
        spot_interruption_notice: true,
      },
      billing_rules: {
        min_billable_seconds: MIN_BILLABLE_SECONDS, // 0 — per-second billing
        billing_increment_seconds: 1,
        currency: "CNY",
      },
      interruption: {
        protection_seconds_default: PROTECTION_SECONDS, // SpotDuration=1
        notice_seconds: NOTICE_SECONDS, // ~5 min, approximate
      },
      ttl: {
        min_lead_seconds: TTL_MIN_LEAD_SECONDS, // AutoReleaseTime >= now+30min
      },
    });
    expect(facts.regions).toContain("cn-hongkong");
  });

  it("accepts a region override", () => {
    expect(providerFacts(["cn-wulanchabu"]).regions).toEqual(["cn-wulanchabu"]);
  });
});

describe("createAliyunProvider", () => {
  it("requires a deployment id (§17.2)", () => {
    expect(() => createAliyunProvider({ deployment: "" })).toThrow(EcfError);
    try {
      createAliyunProvider({ deployment: "" });
    } catch (err) {
      expect((err as EcfError).code).toBe("validation");
    }
  });

  it("satisfies Provider + GcSupport", () => {
    const env = createTestEnv();
    const provider: Provider = env.provider;
    expect(provider.name).toBe(PROVIDER_NAME);
    expect(provider.account).toBe("");
    expect(typeof provider.acquire).toBe("function");
    expect(typeof provider.observe).toBe("function");
    expect(typeof provider.renew).toBe("function");
    expect(typeof provider.release).toBe("function");
    expect(typeof provider.listOffers).toBe("function");
    expect(typeof provider.checkStock).toBe("function");
    expect(supportsGc(provider)).toBe(true);
  });

  it("exposes the default region list and honors overrides", () => {
    const env = createTestEnv();
    expect(env.provider.defaultRegions()).toEqual(DEFAULT_REGIONS);
    expect(env.provider.providerFacts().regions).toEqual([...DEFAULT_REGIONS]);

    const custom = createAliyunProvider({ deployment: "d", regions: ["cn-wulanchabu"], clientFactory: () => { throw new Error("unused"); } });
    expect(custom.defaultRegions()).toEqual(["cn-wulanchabu"]);
    expect(custom.providerFacts().regions).toEqual(["cn-wulanchabu"]);
  });

  it("carries the account label when configured", () => {
    const provider = createAliyunProvider({
      deployment: "d",
      account: "1234567890",
      clientFactory: () => {
        throw new Error("unused");
      },
    });
    expect(provider.account).toBe("1234567890");
  });
});

describe("aliyunCredentialsFromEnv", () => {
  it("reads the standard env vars", () => {
    const creds = aliyunCredentialsFromEnv({
      ALIBABA_CLOUD_ACCESS_KEY_ID: "ak",
      ALIBABA_CLOUD_ACCESS_KEY_SECRET: "sk",
    });
    expect(creds).toEqual({ accessKeyId: "ak", accessKeySecret: "sk" });
  });

  it("throws a provider_error with a clear message when missing", () => {
    try {
      aliyunCredentialsFromEnv({});
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(EcfError);
      expect((err as EcfError).code).toBe("provider_error");
      expect((err as EcfError).message).toContain("ALIBABA_CLOUD_ACCESS_KEY_ID");
    }
  });
});

describe("ImageBakingProvider surface", () => {
  it("exposes every method the MCP image-build runner's fail-closed probe requires", () => {
    // composeMcpImageBuildRunner rejects a provider unless createImageFromInstance,
    // imageStatus AND imageDetails are all present — the composed class must
    // therefore delegate the COMPLETE baking surface, not a subset (#858 R9 E3).
    const provider = createAliyunProvider({
      deployment: "test-deploy",
      clientFactory: (async () => ({})) as never,
    });
    const baking = provider as unknown as Partial<ImageBakingProvider>;
    expect(typeof baking.createImageFromInstance).toBe("function");
    expect(typeof baking.imageStatus).toBe("function");
    expect(typeof baking.imageDetails).toBe("function");
  });

  it("classifies image platform from the real SDK platform field when osType is absent", async () => {
    // Real DescribeImages bodies (this SDK version, imported images included)
    // carry "Others Linux"/"Ubuntu"/... in `platform` and no osType field.
    const clients = {
      ecs: { describeImages: async () => ({ images: [
        { imageId: "m-others-linux", status: "Available", architecture: "x86_64", platform: "Others Linux", sizeGib: 5 },
      ] }) },
      vpc: {} as never,
    };
    const provider = createAliyunProvider({ deployment: "test-deploy", clientFactory: (async () => clients) as never });
    await expect(provider.imageDetails({ region: "ap-southeast-1", imageId: "m-others-linux" }))
      .resolves.toEqual({ image_id: "m-others-linux", platform: "linux", arch: "x86_64", system_disk_gib: 5 });
  });

  it("fails closed to platform null for an unclassifiable OS family", async () => {
    const clients = {
      ecs: { describeImages: async () => ({ images: [
        { imageId: "m-weird", status: "Available", architecture: "x86_64", platform: "FreeBSD", sizeGib: 5 },
      ] }) },
      vpc: {} as never,
    };
    const provider = createAliyunProvider({ deployment: "test-deploy", clientFactory: (async () => clients) as never });
    const details = await provider.imageDetails({ region: "ap-southeast-1", imageId: "m-weird" });
    expect(details?.platform).toBeNull();
    expect(details?.arch).toBe("x86_64");
  });
});

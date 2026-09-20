/** Stock check (DescribeAvailableResource) — available/sold-out mapping. */
import { describe, expect, it } from "vitest";
import { ComputeOfferSchema } from "@ecf/contracts";
import type { ComputeOffer } from "@ecf/contracts";
import { createTestEnv, NOW_ISO } from "./fakes.ts";
import type { TestEnv } from "./fakes.ts";

function makeOffer(billing: "spot" | "on_demand"): ComputeOffer {
  return ComputeOfferSchema.parse({
    offer_id: `aliyun:test-${billing}`,
    provider: "aliyun",
    region: "cn-hongkong",
    zone: "cn-hongkong-d",
    resource_class: "elastic",
    instance_type: "ecs.e-c1m2.xlarge",
    vcpu: 4,
    memory_gib: 8,
    arch: "x86_64",
    billing,
    price_per_hour: billing === "spot" ? 0.116 : 0.823,
    currency: "CNY",
    fetched_at: NOW_ISO,
  });
}

function stockEnv(status: string): TestEnv {
  const env = createTestEnv({
    onFake: (_region, fake) => {
      fake.on("describeAvailableResource", (params) => ({
        zones: [
          {
            zoneId: params.zoneId,
            status: "Available",
            supportedResources: [
              { value: "ecs.other.type", status: "Available" },
              { value: params.instanceType, status },
            ],
          },
        ],
      }));
    },
  });
  return env;
}

describe("checkStock", () => {
  it("maps status Available to true and asks for PostPaid + SpotAsPriceGo for spot", async () => {
    const env = stockEnv("Available");
    await expect(env.provider.checkStock(makeOffer("spot"))).resolves.toBe(true);
    const params = env.fakeFor("cn-hongkong").callsTo("describeAvailableResource")[0];
    expect(params).toMatchObject({
      regionId: "cn-hongkong",
      zoneId: "cn-hongkong-d",
      destinationResource: "InstanceType",
      instanceChargeType: "PostPaid",
      spotStrategy: "SpotAsPriceGo",
      instanceType: "ecs.e-c1m2.xlarge",
    });
  });

  it("maps SoldOut to false", async () => {
    const env = stockEnv("SoldOut");
    await expect(env.provider.checkStock(makeOffer("spot"))).resolves.toBe(false);
  });

  it("uses NoSpot for on-demand offers", async () => {
    const env = stockEnv("Available");
    await expect(env.provider.checkStock(makeOffer("on_demand"))).resolves.toBe(true);
    expect(env.fakeFor("cn-hongkong").callsTo("describeAvailableResource")[0].spotStrategy).toBe("NoSpot");
  });

  it("ignores Available entries for other instance types", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("describeAvailableResource", () => ({
          zones: [{ zoneId: "cn-hongkong-d", supportedResources: [{ value: "ecs.other.type", status: "Available" }] }],
        }));
      },
    });
    await expect(env.provider.checkStock(makeOffer("spot"))).resolves.toBe(false);
  });

  it("rejects offers from other providers", async () => {
    const env = createTestEnv();
    const foreign = ComputeOfferSchema.parse({ ...makeOffer("spot"), provider: "tencent" });
    await expect(env.provider.checkStock(foreign)).rejects.toMatchObject({ code: "validation" });
  });
});

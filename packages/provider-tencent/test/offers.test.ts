/**
 * Offer assembly tests (§7.2, §8.2, §18): catalog + zones + prices, spot price
 * from API vs. discount fallback, interruption fields, region isolation.
 */
import { describe, expect, it } from "vitest";
import { ComputeOfferSchema, ComputeRequirementSchema, offerSatisfies } from "@ecf/contracts";
import type { ComputeRequirement } from "@ecf/contracts";
import {
  checkOfferStock,
  collectOffers,
  DEFAULT_SPOT_DISCOUNT_FALLBACK,
  listRegionOffers,
  PRICE_SOURCE_API,
  PRICE_SOURCE_ESTIMATED,
  tencentOfferId,
} from "../src/offers.ts";
import { TENCENT_SPOT_NOTICE_SECONDS } from "../src/facts.ts";
import { FIXED_NOW, makeMockClient, makeOffer, QUOTA, sdkError } from "./helpers.ts";

function makeReq(overrides: Partial<ComputeRequirement> = {}): ComputeRequirement {
  return ComputeRequirementSchema.parse({
    cpu: 2,
    memory_gib: 4,
    max_seconds: 7200,
    regions: ["ap-guangzhou"],
    billing: ["spot", "on_demand"],
    ...overrides,
  });
}

describe("listRegionOffers", () => {
  it("assembles catalog + zone + price into valid ComputeOffers", async () => {
    const client = makeMockClient();
    const offers = await listRegionOffers(client, "ap-guangzhou", makeReq(), { now: () => FIXED_NOW });

    expect(offers.length).toBeGreaterThan(0);
    for (const offer of offers) {
      // Every offer must satisfy the full contracts schema (§7.2).
      expect(() => ComputeOfferSchema.parse(offer)).not.toThrow();
      expect(offer.provider).toBe("tencent");
      expect(offer.region).toBe("ap-guangzhou");
      expect(offer.zone).toBe("ap-guangzhou-3"); // UNAVAILABLE zone never appears
      expect(offer.currency).toBe("CNY");
      expect(offer.isolation).toBe("vm");
      expect(offer.resource_class).toBe("elastic");
      expect(offer.provider_ttl_min_lead).toBe(0);
      expect(offer.min_lifetime_seconds).toBe(0);
      expect(offer.fetched_at).toBe(FIXED_NOW);
      expect(offerSatisfies(offer, makeReq())).toBe(true);
    }
    const od = offers.find((o) => o.instance_type === "S5.MEDIUM4" && o.billing === "on_demand");
    expect(od?.price_per_hour).toBe(0.25);
    expect(od?.on_demand_price_per_hour).toBe(0.25);
    expect(od?.source).toBe(PRICE_SOURCE_API);
    expect(od?.vcpu).toBe(2);
    expect(od?.memory_gib).toBe(4);
    expect(od?.availability_observation?.in_stock).toBe(true);
  });

  it("uses the API spot price when SPOTPAID items exist", async () => {
    const client = makeMockClient();
    const offers = await listRegionOffers(client, "ap-guangzhou", makeReq(), { now: () => FIXED_NOW });
    const spot = offers.find((o) => o.instance_type === "S5.MEDIUM4" && o.billing === "spot");
    expect(spot?.price_per_hour).toBe(0.05);
    expect(spot?.source).toBe(PRICE_SOURCE_API);
    expect(spot?.on_demand_price_per_hour).toBe(0.25);
  });

  it("falls back to on-demand × discount (source marked) when no spot price exists", async () => {
    const client = makeMockClient();
    const offers = await listRegionOffers(client, "ap-guangzhou", makeReq(), { now: () => FIXED_NOW });
    const spot = offers.find((o) => o.instance_type === "S5.LARGE8" && o.billing === "spot");
    expect(spot).toBeDefined();
    expect(spot?.price_per_hour).toBeCloseTo(0.5 * DEFAULT_SPOT_DISCOUNT_FALLBACK, 10);
    expect(spot?.source).toBe(PRICE_SOURCE_ESTIMATED);
  });

  it("honors a custom spotDiscountFallback", async () => {
    const client = makeMockClient();
    const offers = await listRegionOffers(client, "ap-guangzhou", makeReq(), {
      spotDiscountFallback: 0.5,
      now: () => FIXED_NOW,
    });
    const spot = offers.find((o) => o.instance_type === "S5.LARGE8" && o.billing === "spot");
    expect(spot?.price_per_hour).toBeCloseTo(0.25, 10);
  });

  it("fills interruption fields: no protection, 300s notice, rate unknown", async () => {
    const client = makeMockClient();
    const offers = await listRegionOffers(client, "ap-guangzhou", makeReq(), { now: () => FIXED_NOW });
    for (const spot of offers.filter((o) => o.billing === "spot")) {
      expect(spot.protection_seconds).toBe(0);
      expect(spot.notice_seconds).toBe(TENCENT_SPOT_NOTICE_SECONDS);
      expect(spot.interruption_rate).toBeNull();
    }
  });

  it("never produces spot offers for non-interruptible requirements (§8.4)", async () => {
    const client = makeMockClient();
    const offers = await listRegionOffers(client, "ap-guangzhou", makeReq({ interruptible: false }), {
      now: () => FIXED_NOW,
    });
    expect(offers.every((o) => o.billing === "on_demand")).toBe(true);
  });

  it("filters by arch: arm64 requirements only see ARM families", async () => {
    const client = makeMockClient();
    const offers = await listRegionOffers(client, "ap-guangzhou", makeReq({ arch: "arm64" }), {
      now: () => FIXED_NOW,
    });
    expect(offers.length).toBeGreaterThan(0);
    expect(offers.every((o) => o.arch === "arm64" && o.instance_type.startsWith("SR1"))).toBe(true);
  });

  it("prices via zone + instance-family filters (live-verified shape) and disambiguates charge modes locally", async () => {
    const client = makeMockClient();
    await listRegionOffers(client, "ap-guangzhou", makeReq(), { now: () => FIXED_NOW });
    const filters = client.DescribeZoneInstanceConfigInfos.mock.calls[0]?.[0].Filters ?? [];
    // Zone filter must carry real zone ids from DescribeZones, never the region name
    expect(filters.find((f) => f.Name === "zone")?.Values).toEqual(["ap-guangzhou-3"]);
    expect(filters.find((f) => f.Name === "instance-family")?.Values).toContain("S5");
    // The catalog API must not be asked for a Limit param (server rejects UnknownParameter)
    expect(client.DescribeInstanceTypeConfigs.mock.calls[0]?.[0]).toEqual({});
    // PREPAID items (no UnitPrice) must not shadow POSTPAID prices:
    // the S5.MEDIUM4 on-demand offer carries 0.25 (POSTPAID), not undefined/180.
  });

  it("produces deterministic, distinct offer ids (stable content hash)", async () => {
    const client = makeMockClient();
    const a = await listRegionOffers(client, "ap-guangzhou", makeReq(), { now: () => FIXED_NOW });
    const b = await listRegionOffers(client, "ap-guangzhou", makeReq(), { now: () => FIXED_NOW });
    expect(a.map((o) => o.offer_id)).toEqual(b.map((o) => o.offer_id));
    expect(new Set(a.map((o) => o.offer_id)).size).toBe(a.length);
    expect(tencentOfferId("ap-guangzhou", "ap-guangzhou-3", "S5.MEDIUM4", "spot")).toMatch(/^tc-[0-9a-f]{24}$/);
  });
});

describe("collectOffers region isolation", () => {
  it("isolates failing regions into warnings and keeps healthy regions", async () => {
    const factory = async (region: string) => {
      if (region === "ap-shanghai") throw sdkError("RequestLimitExceeded", "rate limited");
      return makeMockClient();
    };
    const { offers, warnings } = await collectOffers(
      factory,
      ["ap-guangzhou", "ap-shanghai"],
      makeReq(),
      { now: () => FIXED_NOW },
    );
    expect(offers.length).toBeGreaterThan(0);
    expect(offers.every((o) => o.region === "ap-guangzhou")).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("ap-shanghai");
    expect(warnings[0]).toContain("rate limited");
  });
});

describe("checkOfferStock", () => {
  it("returns true for WithStock and false for sold-out / unknown items", async () => {
    const client = makeMockClient();
    const factory = async () => client;
    const offer = makeOffer({ billing: "spot" });
    expect(await checkOfferStock(factory, offer)).toBe(true);

    client.DescribeZoneInstanceConfigInfos.mockResolvedValueOnce({
      InstanceTypeQuotaSet: QUOTA.map((q) => ({ ...q, Status: "SOLD_OUT", StatusCategory: "WithoutStock" })),
    });
    expect(await checkOfferStock(factory, offer)).toBe(false);

    client.DescribeZoneInstanceConfigInfos.mockResolvedValueOnce({ InstanceTypeQuotaSet: [] });
    expect(await checkOfferStock(factory, offer)).toBe(false);
  });
});

/**
 * Market data tests — fixture-driven, ported from the Python predecessor's
 * test_aliyun.py + test_aliyun_fixture.py. Mocked clients only; no network,
 * no credentials (CONVENTIONS rule 7).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ComputeRequirementSchema } from "@ecf/contracts";
import type { ComputeOffer, ComputeRequirement } from "@ecf/contracts";
import { AliyunApiError } from "../src/client.ts";
import type { DescribeSpotPriceHistoryParams, EcsInstanceTypeItem } from "../src/client.ts";
import { DEFAULT_REGIONS, NOTICE_SECONDS, PROTECTION_SECONDS, TTL_MIN_LEAD_SECONDS } from "../src/facts.ts";
import { listInstanceTypes, parseRate } from "../src/offers.ts";
import { createTestEnv, FakeEcs } from "./fakes.ts";
import type { TestEnv } from "./fakes.ts";

// ---------------------------------------------------------------------------
// Stub market data (same shape as the Python StubClient)
// ---------------------------------------------------------------------------

const TYPES: EcsInstanceTypeItem[] = [
  { instanceTypeId: "ecs.c7.xlarge", cpuCoreCount: 4, memorySize: 8.0, gpuAmount: 0, gpuSpec: "", cpuArchitecture: "X86" },
  { instanceTypeId: "ecs.g7.xlarge", cpuCoreCount: 4, memorySize: 16.0, gpuAmount: 0, gpuSpec: "", cpuArchitecture: "X86" },
  { instanceTypeId: "ecs.gn7i.xlarge", cpuCoreCount: 4, memorySize: 16.0, gpuAmount: 1, gpuSpec: "A10", cpuArchitecture: "X86" },
  { instanceTypeId: "ecs.c7.large", cpuCoreCount: 2, memorySize: 4.0, gpuAmount: 0, gpuSpec: "", cpuArchitecture: "X86" },
];

const PRICES: Record<string, [number, number]> = {
  // [spot, origin] — two points per zone; the older point is priced 2× so the
  // latest-per-zone selection is observable.
  "ecs.c7.xlarge": [0.1, 0.6],
  "ecs.g7.xlarge": [0.2, 0.8],
};

function programMarketFake(fake: FakeEcs, region: string): void {
  const zone = `${region}-a`;
  fake.on("describeInstanceTypes", () => ({ instanceTypes: TYPES, nextToken: null }));
  fake.on("describeSpotAdvice", () => ({
    zones: [
      {
        zoneId: zone,
        resources: [
          { instanceType: "ecs.c7.xlarge", interruptionRate: 1, interruptRateDesc: "0-3%", averageSpotDiscount: 17 },
        ],
      },
    ],
  }));
  fake.on("describeSpotPriceHistory", (params: DescribeSpotPriceHistoryParams) => {
    const entry = PRICES[params.instanceType];
    if (!entry) throw new AliyunApiError("InvalidInstanceType.NotFound", `no prices for ${params.instanceType}`);
    const [spot, origin] = entry;
    return {
      currency: "CNY",
      prices: [
        { zoneId: zone, instanceType: params.instanceType, spotPrice: spot * 2, originPrice: origin, timestamp: "2026-09-19T01:00:00Z" },
        { zoneId: zone, instanceType: params.instanceType, spotPrice: spot, originPrice: origin, timestamp: "2026-09-19T02:00:00Z" },
      ],
    };
  });
}

function marketEnv(opts: { regions?: string[]; badRegions?: string[]; provider?: Record<string, unknown> } = {}): TestEnv {
  return createTestEnv({
    badRegions: opts.badRegions,
    provider: opts.provider,
    onFake: (region, fake) => programMarketFake(fake, region),
  });
}

function makeReq(overrides: Partial<ComputeRequirement> = {}): ComputeRequirement {
  return ComputeRequirementSchema.parse({
    cpu: 4,
    memory_gib: 8,
    max_seconds: 3600,
    billing: ["spot", "on_demand"],
    regions: ["cn-hongkong"],
    ...overrides,
  });
}

function spotOffers(offers: ComputeOffer[]): ComputeOffer[] {
  return offers.filter((o) => o.billing === "spot");
}
function onDemandOffers(offers: ComputeOffer[]): ComputeOffer[] {
  return offers.filter((o) => o.billing === "on_demand");
}

// ---------------------------------------------------------------------------
// parse_rate (rate normalization, ported 1:1)
// ---------------------------------------------------------------------------

describe("parseRate", () => {
  it("treats numeric values as percentages, as seen live (2026-09, cn-hongkong)", () => {
    expect(parseRate(1, "0-3%")).toBe(0.01);
    expect(parseRate(14.29, ">=10%")).toBeCloseTo(0.1429, 10);
    expect(parseRate(100.0, ">=10%")).toBe(1.0);
    expect(parseRate(150, ">=10%")).toBe(1.0); // clamped
  });

  it("falls back to the band's upper number", () => {
    expect(parseRate(null, "3-5%")).toBeCloseTo(0.05, 10);
    expect(parseRate(null, ">=10%")).toBeCloseTo(0.1, 10);
    expect(parseRate(undefined, "0-3%")).toBeCloseTo(0.03, 10);
    expect(parseRate(null, null)).toBeNull();
    expect(parseRate(undefined, undefined)).toBeNull();
  });

  it("parses a numeric string value", () => {
    expect(parseRate("14.29")).toBeCloseTo(0.1429, 10);
  });
});

// ---------------------------------------------------------------------------
// Catalog bounds (DescribeInstanceTypes)
// ---------------------------------------------------------------------------

describe("listInstanceTypes", () => {
  it("applies cpu/memory bound windows, arch filter, skips unasked GPUs, cheapest-fit-first", async () => {
    const env = marketEnv();
    const fake = env.fakeFor("cn-hangzhou");
    const types = await listInstanceTypes(fake, makeReq(), 30);
    expect(types.map((t) => t.id)).toEqual(["ecs.c7.xlarge", "ecs.g7.xlarge"]);

    const params = fake.callsTo("describeInstanceTypes")[0];
    expect(params).toMatchObject({
      minimumCpuCoreCount: 4,
      maximumCpuCoreCount: 16, // max(4×4, 4+8)
      minimumMemorySize: 8,
      maximumMemorySize: 64, // max(8×8, 64)
      cpuArchitecture: "X86",
    });
    expect(params.minimumGpuAmount).toBeUndefined();
  });

  it("passes minimumGpuAmount when GPUs are requested and keeps GPU types", async () => {
    const env = marketEnv();
    const fake = env.fakeFor("cn-hangzhou");
    const types = await listInstanceTypes(fake, makeReq({ gpu: 1 }), 30);
    expect(types.map((t) => t.id)).toEqual(["ecs.gn7i.xlarge"]);
    expect(fake.callsTo("describeInstanceTypes")[0].minimumGpuAmount).toBe(1);
  });

  it("follows NextToken pagination", async () => {
    const fake = new FakeEcs();
    let page = 0;
    fake.on("describeInstanceTypes", (params) => {
      page += 1;
      if (page === 1) {
        expect(params.nextToken).toBeUndefined();
        return { instanceTypes: TYPES.slice(0, 2), nextToken: "page2" };
      }
      expect(params.nextToken).toBe("page2");
      return { instanceTypes: TYPES.slice(2), nextToken: null };
    });
    const types = await listInstanceTypes(fake, makeReq(), 30);
    expect(types.map((t) => t.id)).toEqual(["ecs.c7.xlarge", "ecs.g7.xlarge"]);
    expect(fake.countCalls("describeInstanceTypes")).toBe(2);
  });

  it("caps the catalog at maxTypes", async () => {
    const env = marketEnv();
    const fake = env.fakeFor("cn-hangzhou");
    const types = await listInstanceTypes(fake, makeReq(), 1);
    expect(types.map((t) => t.id)).toEqual(["ecs.c7.xlarge"]);
  });

  it("maps ARM architecture", async () => {
    const fake = new FakeEcs();
    fake.on("describeInstanceTypes", () => ({
      instanceTypes: [
        { instanceTypeId: "ecs.g8y.large", cpuCoreCount: 4, memorySize: 16, gpuAmount: 0, gpuSpec: "", cpuArchitecture: "ARM" },
      ],
      nextToken: null,
    }));
    const types = await listInstanceTypes(fake, makeReq({ arch: "arm64" }), 30);
    expect(types[0]?.arch).toBe("arm64");
    expect(fake.callsTo("describeInstanceTypes")[0].cpuArchitecture).toBe("ARM");
  });
});

// ---------------------------------------------------------------------------
// listOffers
// ---------------------------------------------------------------------------

describe("listOffers", () => {
  it("builds spot offers from advice + latest price, and on-demand offers from the origin price", async () => {
    const env = marketEnv();
    const offers = await env.provider.listOffers(makeReq());

    const spot = spotOffers(offers);
    // g7.xlarge has no spot advice in this zone → no spot offer for it.
    expect(spot.map((o) => [o.instance_type, o.price_per_hour, o.interruption_rate, o.interruption_band])).toEqual([
      ["ecs.c7.xlarge", 0.1, 0.01, "0-3%"],
    ]);

    const onDemand = Object.fromEntries(onDemandOffers(offers).map((o) => [o.instance_type, o.price_per_hour]));
    expect(onDemand).toEqual({ "ecs.c7.xlarge": 0.6, "ecs.g7.xlarge": 0.8 });

    for (const o of spot) {
      expect(o.on_demand_price_per_hour).toBe(0.6);
      expect(o.currency).toBe("CNY");
      expect(o.region).toBe("cn-hongkong");
      expect(o.zone).toBe("cn-hongkong-a");
      expect(o.source).toBe("DescribeSpotPriceHistory");
      expect(o.fetched_at).toBe("2026-09-19T02:00:00Z"); // latest point's timestamp
    }
  });

  it("fills the §7.2 provider fields on every offer", async () => {
    const env = marketEnv();
    const offers = await env.provider.listOffers(makeReq());
    expect(offers.length).toBeGreaterThan(0);
    for (const o of offers) {
      expect(o.provider).toBe("aliyun");
      expect(o.resource_class).toBe("elastic");
      expect(o.isolation).toBe("vm");
      expect(o.provider_ttl_min_lead).toBe(TTL_MIN_LEAD_SECONDS); // AutoReleaseTime >= now+30min
      expect(o.min_lifetime_seconds).toBe(60); // IncorrectInstanceStatus.Initializing window
      expect(o.min_billable_seconds).toBe(0); // per-second billing
      expect(o.node_image_revision).toBeNull();
      expect(o.offer_id).toMatch(/^aliyun:[0-9a-f]{32}$/);
      if (o.billing === "spot") {
        expect(o.protection_seconds).toBe(PROTECTION_SECONDS); // SpotDuration=1 (§8.4)
        expect(o.notice_seconds).toBe(NOTICE_SECONDS); // ~5 min, approximate
      } else {
        expect(o.protection_seconds).toBe(0);
        expect(o.notice_seconds).toBe(0);
        expect(o.interruption_rate).toBeNull();
      }
    }
  });

  it("produces stable offer_ids across refreshes", async () => {
    const env = marketEnv();
    const first = await env.provider.listOffers(makeReq());
    const second = await env.provider.listOffers(makeReq());
    const ids = (offers: ComputeOffer[]) => offers.map((o) => o.offer_id).sort();
    expect(ids(first)).toEqual(ids(second));
    // identity differs by billing/zone/type
    const uniq = new Set(first.map((o) => o.offer_id));
    expect(uniq.size).toBe(first.length);
  });

  it("skips price calls for types without spot advice on spot-only requests", async () => {
    const env = marketEnv();
    await env.provider.listOffers(makeReq({ billing: ["spot"] }));
    const priced = env.fakeFor("cn-hongkong").callsTo("describeSpotPriceHistory").map((p) => p.instanceType);
    expect(priced).toEqual(["ecs.c7.xlarge"]);
  });

  it("caps priced types per region at maxTypesPerRegion", async () => {
    const env = marketEnv({ provider: { maxTypesPerRegion: 1 } });
    await env.provider.listOffers(makeReq());
    expect(env.fakeFor("cn-hongkong").countCalls("describeSpotPriceHistory")).toBe(1);
  });

  it("turns a failing region into a warning and keeps the other regions", async () => {
    const env = marketEnv({ badRegions: ["bad-region"] });
    const offers = await env.provider.listOffers(makeReq({ regions: ["cn-hongkong", "bad-region"] }));
    expect(offers.length).toBeGreaterThan(0);
    expect(offers.every((o) => o.region === "cn-hongkong")).toBe(true);
    expect(env.provider.warnings.some((w) => w.includes("bad-region"))).toBe(true);
  });

  it("isolates per-type price failures into warnings", async () => {
    const env = createTestEnv({
      onFake: (region, fake) => {
        programMarketFake(fake, region);
        fake.on("describeSpotPriceHistory", (params: DescribeSpotPriceHistoryParams) => {
          if (params.instanceType === "ecs.g7.xlarge") {
            throw new AliyunApiError("Throttling", "too many requests");
          }
          const [spot, origin] = PRICES["ecs.c7.xlarge"] as [number, number];
          return {
            currency: "CNY",
            prices: [
              { zoneId: `${region}-a`, instanceType: params.instanceType, spotPrice: spot, originPrice: origin, timestamp: "2026-09-19T02:00:00Z" },
            ],
          };
        });
      },
    });
    const offers = await env.provider.listOffers(makeReq());
    expect(offers.length).toBeGreaterThan(0);
    expect(offers.every((o) => o.instance_type === "ecs.c7.xlarge")).toBe(true);
    expect(env.provider.warnings.some((w) => w.includes("ecs.g7.xlarge") && w.includes("Throttling"))).toBe(true);
  });

  it("queries the default region list in parallel when the requirement names none", async () => {
    const env = marketEnv();
    const offers = await env.provider.listOffers(makeReq({ regions: [] }));
    const regions = new Set(offers.map((o) => o.region));
    expect(regions.size).toBe(DEFAULT_REGIONS.length);
    for (const region of DEFAULT_REGIONS) expect(regions.has(region)).toBe(true);
  });

  it("returns [] when the catalog has no fitting type", async () => {
    const env = createTestEnv({
      onFake: (_region, fake) => {
        fake.on("describeInstanceTypes", () => ({ instanceTypes: [], nextToken: null }));
      },
    });
    await expect(env.provider.listOffers(makeReq())).resolves.toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Live-shape fixture (sanitized sample captured 2026-09-19 in cn-hongkong)
// ---------------------------------------------------------------------------

interface FixtureAdviceResource {
  instance_type: string;
  interruption_rate: number;
  interrupt_rate_desc: string;
  average_spot_discount: number;
}
interface FixtureAdviceZone {
  zone_id: string;
  resources: FixtureAdviceResource[];
}
interface FixturePricePoint {
  zone_id: string;
  spot_price: number;
  origin_price: number;
  timestamp: string;
}
interface FixtureShape {
  captured_at: string;
  region: string;
  spot_advice: FixtureAdviceZone[];
  spot_price_history: Record<string, { currency: string; points: FixturePricePoint[] }>;
}

const FIXTURE: FixtureShape = JSON.parse(
  readFileSync(fileURLToPath(new URL("./fixtures/aliyun_cn-hongkong.json", import.meta.url)), "utf8"),
) as FixtureShape;

const FIXTURE_TYPES: Record<string, number> = { "ecs.e-c1m2.xlarge": 8.0, "ecs.c5.xlarge": 8.0 };
const BAND_UPPER: Record<string, number> = { "0-3%": 0.03, "3-5%": 0.05, "5-10%": 0.1, ">=10%": 1.0 };

function fixtureEnv(): TestEnv {
  return createTestEnv({
    onFake: (_region, fake) => {
      fake.on("describeInstanceTypes", () => ({
        instanceTypes: Object.entries(FIXTURE_TYPES).map(([id, mem]) => ({
          instanceTypeId: id,
          cpuCoreCount: 4,
          memorySize: mem,
          gpuAmount: 0,
          gpuSpec: "",
          cpuArchitecture: "X86",
        })),
        nextToken: null,
      }));
      fake.on("describeSpotAdvice", () => ({
        zones: FIXTURE.spot_advice.map((z) => ({
          zoneId: z.zone_id,
          resources: z.resources.map((r) => ({
            instanceType: r.instance_type,
            interruptionRate: r.interruption_rate,
            interruptRateDesc: r.interrupt_rate_desc,
            averageSpotDiscount: r.average_spot_discount,
          })),
        })),
      }));
      fake.on("describeSpotPriceHistory", (params: DescribeSpotPriceHistoryParams) => {
        const sample = FIXTURE.spot_price_history[params.instanceType];
        if (!sample) throw new Error(`fixture has no prices for ${params.instanceType}`);
        return {
          currency: sample.currency,
          prices: sample.points.map((p) => ({
            zoneId: p.zone_id,
            instanceType: params.instanceType,
            spotPrice: p.spot_price,
            originPrice: p.origin_price,
            timestamp: p.timestamp,
          })),
        };
      });
    },
  });
}

describe("live-shape fixture (cn-hongkong, 2026-09-19)", () => {
  it("normalizes every rate to a fraction inside its band and picks the latest point per zone", async () => {
    const env = fixtureEnv();
    const offers = await env.provider.listOffers(makeReq({ billing: ["spot"], regions: ["cn-hongkong"] }));
    // 2 types × 3 zones
    expect(offers).toHaveLength(6);

    for (const o of offers) {
      expect(o.currency).toBe("CNY");
      expect(o.billing).toBe("spot");
      // rate normalization: percentage → fraction, inside the band's ceiling
      expect(o.interruption_rate).not.toBeNull();
      expect(o.interruption_rate as number).toBeLessThanOrEqual(BAND_UPPER[o.interruption_band] as number);

      // latest price per zone from the raw fixture points
      const sample = FIXTURE.spot_price_history[o.instance_type];
      expect(sample).toBeDefined();
      const zonePoints = (sample as { points: FixturePricePoint[] }).points.filter((p) => p.zone_id === o.zone);
      const latest = zonePoints.reduce((a, b) => (b.timestamp > a.timestamp ? b : a));
      expect(o.price_per_hour).toBe(latest.spot_price);
      expect(o.on_demand_price_per_hour).toBe(latest.origin_price);
      expect(o.fetched_at).toBe(latest.timestamp);
      // sanity: spot is cheaper than on demand
      expect(o.price_per_hour).toBeLessThan(o.on_demand_price_per_hour as number);
    }
  });

  it("normalizes the fixture's 15.17% band '>=10%' rate to 0.1517", async () => {
    const env = fixtureEnv();
    const offers = await env.provider.listOffers(makeReq({ billing: ["spot"], regions: ["cn-hongkong"] }));
    const hot = offers.find((o) => o.instance_type === "ecs.c5.xlarge" && o.zone === "cn-hongkong-d");
    expect(hot?.interruption_rate).toBeCloseTo(0.1517, 10);
    expect(hot?.interruption_band).toBe(">=10%");
  });
});

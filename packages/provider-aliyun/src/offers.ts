/**
 * Market data (§8.2, §18): bounded instance catalog, spot interruption advice,
 * latest-per-zone prices → ComputeOffers.
 *
 * Faithful port of spotpick-ref/src/spotpick/providers/aliyun.py, including the
 * hard-won behaviors documented in spotpick-ref/docs/05-aliyun.md:
 * - DescribeInstanceTypes with upper bounds (the unbounded "≥4 vCPU/8 GiB"
 *   catalog is 1600+ types over several 8-second pages; machines far larger
 *   than requested are never the cheapest fit).
 * - DescribeSpotAdvice interruption_rate is a PERCENTAGE number (14.29 =
 *   14.29%) with a band text fallback ("0-3%", "3-5%", "5-10%", ">=10%").
 * - DescribeSpotPriceHistory returns spot + on-demand (origin) price in one
 *   record, hourly; take the latest point per zone.
 * - A failing region degrades to a warning; it must not hide the others.
 */
import { ComputeOfferSchema, EcfError, sha256Hex, stableStringify } from "@ecf/contracts";
import type { Arch, Billing, ComputeOffer, ComputeRequirement } from "@ecf/contracts";
import { apiErrorMessage } from "./client.ts";
import type {
  AliyunClientFactory,
  DescribeSpotPriceHistoryResult,
  EcsClientLike,
  SpotPricePointItem,
} from "./client.ts";
import {
  CATALOG_REGION,
  DEFAULT_MAX_TYPES_PER_REGION,
  DEFAULT_REGIONS,
  DEFAULT_WORKERS,
  MIN_BILLABLE_SECONDS,
  MIN_LIFETIME_SECONDS,
  NOTICE_SECONDS,
  PROTECTION_SECONDS,
  PROVIDER_NAME,
  TTL_MIN_LEAD_SECONDS,
} from "./facts.ts";
import { mapLimit, systemClock, toAliyunUtc } from "./util.ts";
import type { Clock } from "./util.ts";

/** DescribeSpotPriceHistory is queried over a short recent window (Python: 3h). */
export const PRICE_LOOKBACK_HOURS = 3;

export const ARCH_TO_ALIYUN: Record<Arch, string> = { x86_64: "X86", arm64: "ARM" };
export const ALIYUN_TO_ARCH: Record<string, Arch> = { X86: "x86_64", ARM: "arm64" };

/** A catalog entry that passed the requirement bounds (cheapest-fit-first order). */
export interface InstanceTypeCandidate {
  id: string;
  vcpu: number;
  memoryGib: number;
  gpu: number;
  gpuModel: string;
  arch: Arch;
}

/**
 * Normalize DescribeSpotAdvice's release rate to a fraction (port of Python
 * parse_rate). Live responses (2026-09) carry `interruption_rate` as a
 * percentage number (1, 14.29, 100.0) plus a band in `interrupt_rate_desc`
 * ("0-3%", "3-5%", "5-10%", ">=10%"); the console calls it the 30-day average
 * release rate. Fall back to the band's upper number when the numeric value is
 * missing.
 */
export function parseRate(value: number | string | null | undefined, desc?: string | null): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.min(value, 100) / 100;
  }
  for (const text of [typeof value === "string" ? value : null, desc ?? null]) {
    if (text !== null) {
      const nums = [...text.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
      if (nums.length > 0) return Math.max(...nums) / 100;
    }
  }
  return null;
}

/**
 * Smallest types that fit, cheapest-looking first, bounded so price lookups
 * stay affordable. Server-side bounds mirror the Python port:
 * cpu ≤ max(4×req, req+8), memory ≤ max(8×req, 64 GiB); GPU types are skipped
 * unless GPUs were asked for ("never pay for a GPU nobody asked for").
 */
export async function listInstanceTypes(
  ecs: EcsClientLike,
  req: ComputeRequirement,
  maxTypes: number = DEFAULT_MAX_TYPES_PER_REGION,
): Promise<InstanceTypeCandidate[]> {
  const found: InstanceTypeCandidate[] = [];
  let nextToken: string | undefined;
  do {
    const result = await ecs.describeInstanceTypes({
      minimumCpuCoreCount: req.cpu,
      maximumCpuCoreCount: Math.max(req.cpu * 4, req.cpu + 8),
      minimumMemorySize: req.memory_gib,
      maximumMemorySize: Math.max(req.memory_gib * 8, 64),
      cpuArchitecture: ARCH_TO_ALIYUN[req.arch],
      ...(req.gpu > 0 ? { minimumGpuAmount: req.gpu } : {}),
      maxResults: 1600,
      nextToken,
    });
    for (const t of result.instanceTypes) {
      const gpu = t.gpuAmount ?? 0;
      if (req.gpu === 0 && gpu > 0) continue; // never pay for a GPU nobody asked for
      const vcpu = Math.trunc(t.cpuCoreCount ?? 0);
      const memoryGib = t.memorySize ?? 0;
      // Re-check bounds client-side (the API filter is advisory for some fields).
      if (vcpu < req.cpu || memoryGib < req.memory_gib || gpu < req.gpu) continue;
      found.push({
        id: t.instanceTypeId,
        vcpu,
        memoryGib,
        gpu,
        gpuModel: t.gpuSpec ?? "",
        arch: ALIYUN_TO_ARCH[t.cpuArchitecture ?? ""] ?? req.arch,
      });
    }
    nextToken = result.nextToken ?? undefined;
  } while (nextToken);
  // Cheapest-fit-first proxy: smallest GPU count, then vCPU, then memory, then id.
  found.sort(
    (a, b) => a.gpu - b.gpu || a.vcpu - b.vcpu || a.memoryGib - b.memoryGib || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return found.slice(0, maxTypes);
}

export interface SpotAdviceEntry {
  /** Release rate as a fraction (0..1), or null when unknown. */
  rate: number | null;
  /** Provider band text, e.g. "0-3%". */
  band: string;
}

export interface SpotAdviceIndex {
  byZoneType: Map<string, SpotAdviceEntry>;
  types: Set<string>;
}

export function adviceKey(zone: string, instanceType: string): string {
  return `${zone}|${instanceType}`;
}

/** (zone, type) → (release-rate fraction, band text) for one region. */
export async function fetchSpotAdvice(
  ecs: EcsClientLike,
  region: string,
  req: ComputeRequirement,
): Promise<SpotAdviceIndex> {
  const result = await ecs.describeSpotAdvice({ regionId: region, minCores: req.cpu, minMemory: req.memory_gib });
  const byZoneType = new Map<string, SpotAdviceEntry>();
  const types = new Set<string>();
  for (const zone of result.zones) {
    if (!zone.zoneId) continue;
    for (const res of zone.resources) {
      if (!res.instanceType) continue;
      byZoneType.set(adviceKey(zone.zoneId, res.instanceType), {
        rate: parseRate(res.interruptionRate, res.interruptRateDesc),
        band: res.interruptRateDesc ?? "",
      });
      types.add(res.instanceType);
    }
  }
  return { byZoneType, types };
}

/** Latest price point per zone. ISO-8601 UTC timestamps compare correctly as strings. */
export function latestPerZone(prices: readonly SpotPricePointItem[]): Map<string, SpotPricePointItem> {
  const latest = new Map<string, SpotPricePointItem>();
  for (const p of prices) {
    const zone = p.zoneId;
    if (!zone) continue;
    const current = latest.get(zone);
    if (!current || (p.timestamp ?? "") > (current.timestamp ?? "")) latest.set(zone, p);
  }
  return latest;
}

/**
 * Stable offer id: content hash over the identity fields only (price and
 * fetch time are excluded so evidence references survive refreshes, §7.2/§19).
 */
export function offerIdFor(region: string, zone: string, instanceType: string, billing: Billing): string {
  const hash = sha256Hex(stableStringify({ provider: PROVIDER_NAME, region, zone, instance_type: instanceType, billing }));
  return `aliyun:${hash.slice(0, 32)}`;
}

interface MakeOfferInput {
  account: string;
  region: string;
  zone: string;
  type: InstanceTypeCandidate;
  billing: Billing;
  price: number;
  currency: string;
  originPrice?: number | null;
  rate?: number | null;
  band?: string;
  fetchedAt: string;
}

function makeOffer(input: MakeOfferInput): ComputeOffer {
  const spot = input.billing === "spot";
  return ComputeOfferSchema.parse({
    offer_id: offerIdFor(input.region, input.zone, input.type.id, input.billing),
    provider: PROVIDER_NAME,
    account: input.account,
    region: input.region,
    zone: input.zone,
    resource_class: "elastic", // §8.2: providers serve elastic capacity only
    instance_type: input.type.id,
    vcpu: input.type.vcpu,
    memory_gib: input.type.memoryGib,
    disk_gib: 0, // system disk is provisioned (and billed) separately via spec.system_disk_gib
    gpu: input.type.gpu,
    gpu_model: input.type.gpuModel,
    arch: input.type.arch,
    billing: input.billing,
    price_per_hour: input.price,
    currency: input.currency,
    on_demand_price_per_hour: input.originPrice ?? null,
    isolation: "vm", // per-job VM (§7.1)
    // SpotDuration=1 → no reclamation within the first hour (§8.4).
    protection_seconds: spot ? PROTECTION_SECONDS : 0,
    // ~5 min reclamation notice via metadata + system events; approximate (docs/05-aliyun.md).
    notice_seconds: spot ? NOTICE_SECONDS : 0,
    // Per-second billing from creation, protection hour included → no minimum.
    min_billable_seconds: MIN_BILLABLE_SECONDS,
    // ECS refuses deletion for ~60s after launch (IncorrectInstanceStatus.Initializing).
    min_lifetime_seconds: MIN_LIFETIME_SECONDS,
    // AutoReleaseTime must be ≥ now+30min (§17.4).
    provider_ttl_min_lead: TTL_MIN_LEAD_SECONDS,
    capabilities: [],
    interruption_rate: spot ? (input.rate ?? null) : null,
    interruption_band: spot ? (input.band ?? "") : "",
    // Node image is resolved by the control plane at launch (AC5: fixed revision).
    node_image_revision: null,
    source: "DescribeSpotPriceHistory",
    fetched_at: input.fetchedAt,
  });
}

export interface RegionOffersContext {
  clientFactory: AliyunClientFactory;
  account: string;
  now: Clock;
  /** Non-fatal problems are appended here (per-region failure isolation). */
  warnings: string[];
}

/**
 * Offers for one region. Any failure (client construction, advice, price of a
 * single type) is collected as a warning and yields no/partial offers — one
 * bad region must not hide the others.
 */
export async function regionOffers(
  ctx: RegionOffersContext,
  region: string,
  req: ComputeRequirement,
  types: readonly InstanceTypeCandidate[],
): Promise<ComputeOffer[]> {
  const wantSpot = req.billing.includes("spot");
  const wantOnDemand = req.billing.includes("on_demand");
  let ecs: EcsClientLike;
  let advice: SpotAdviceIndex = { byZoneType: new Map(), types: new Set() };
  try {
    ({ ecs } = await ctx.clientFactory(region));
    if (wantSpot) advice = await fetchSpotAdvice(ecs, region, req);
  } catch (err) {
    ctx.warnings.push(`${region}: ${apiErrorMessage(err)}`);
    return [];
  }
  const start = toAliyunUtc(new Date(ctx.now().getTime() - PRICE_LOOKBACK_HOURS * 3_600_000));
  const offers: ComputeOffer[] = [];
  for (const t of types) {
    // Spot-only request and no zone sells this type as spot → skip price calls.
    if (wantSpot && !wantOnDemand && !advice.types.has(t.id)) continue;
    let history: DescribeSpotPriceHistoryResult;
    try {
      history = await ecs.describeSpotPriceHistory({
        regionId: region,
        instanceType: t.id,
        networkType: "vpc",
        osType: "linux",
        startTime: start,
      });
    } catch (err) {
      ctx.warnings.push(`${region}/${t.id}: ${apiErrorMessage(err)}`);
      continue;
    }
    const currency = history.currency || "CNY";
    for (const [zone, point] of latestPerZone(history.prices)) {
      const fetchedAt = point.timestamp || start;
      const originPrice = point.originPrice ?? null;
      const spotPrice = point.spotPrice ?? 0;
      try {
        if (wantOnDemand && originPrice !== null && originPrice !== 0) {
          offers.push(
            makeOffer({
              account: ctx.account,
              region,
              zone,
              type: t,
              billing: "on_demand",
              price: originPrice,
              currency,
              originPrice,
              fetchedAt,
            }),
          );
        }
        const adv = wantSpot && spotPrice > 0 ? advice.byZoneType.get(adviceKey(zone, t.id)) : undefined;
        if (adv) {
          offers.push(
            makeOffer({
              account: ctx.account,
              region,
              zone,
              type: t,
              billing: "spot",
              price: spotPrice,
              currency,
              originPrice,
              rate: adv.rate,
              band: adv.band,
              fetchedAt,
            }),
          );
        }
      } catch (err) {
        ctx.warnings.push(`${region}/${t.id}/${zone}: offer: ${apiErrorMessage(err)}`);
      }
    }
  }
  return offers;
}

export interface ListOffersOptions {
  account?: string;
  maxTypesPerRegion?: number;
  /** Concurrency cap for per-region queries (Python: workers=6). */
  workers?: number;
  defaultRegions?: readonly string[];
  catalogRegion?: string;
  now?: Clock;
  warnings?: string[];
}

/**
 * Full market-data query: bounded catalog (global API — any regional endpoint
 * serves it; falls back across regions when one endpoint flakes, as observed
 * live with cn-hangzhou ECONNRESET), then all requested (or default) regions
 * in parallel with a concurrency cap.
 */
export const CATALOG_FALLBACK_REGIONS: readonly string[] = [
  "cn-hangzhou",
  "cn-beijing",
  "cn-shanghai",
  "cn-wulanchabu",
  "cn-shenzhen",
];

export async function listOffersFor(
  factory: AliyunClientFactory,
  req: ComputeRequirement,
  opts: ListOffersOptions = {},
): Promise<ComputeOffer[]> {
  const warnings = opts.warnings ?? [];
  const catalogRegion = opts.catalogRegion ?? CATALOG_REGION;
  const candidates = [catalogRegion, ...CATALOG_FALLBACK_REGIONS.filter((r) => r !== catalogRegion)];
  let types: InstanceTypeCandidate[] | undefined;
  let lastErr: unknown;
  for (const region of candidates) {
    try {
      const { ecs } = await factory(region);
      types = await listInstanceTypes(ecs, req, opts.maxTypesPerRegion ?? DEFAULT_MAX_TYPES_PER_REGION);
      if (region !== catalogRegion) warnings.push(`catalog endpoint fell back to ${region} (${catalogRegion} failed)`);
      break;
    } catch (err) {
      if (err instanceof EcfError && err.code === "validation") throw err;
      lastErr = err;
      warnings.push(`catalog (${region}): ${apiErrorMessage(err)}`);
    }
  }
  if (types === undefined) {
    if (lastErr instanceof EcfError) throw lastErr;
    throw new EcfError("provider_error", `aliyun catalog: all endpoints failed: ${apiErrorMessage(lastErr)}`);
  }
  if (types.length === 0) return [];
  const regions = req.regions.length > 0 ? [...req.regions] : [...(opts.defaultRegions ?? DEFAULT_REGIONS)];
  const ctx: RegionOffersContext = {
    clientFactory: factory,
    account: opts.account ?? "",
    now: opts.now ?? systemClock,
    warnings,
  };
  const perRegion = await mapLimit(regions, opts.workers ?? DEFAULT_WORKERS, (region) =>
    regionOffers(ctx, region, req, types),
  );
  return perRegion.flat();
}

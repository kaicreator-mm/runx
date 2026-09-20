/**
 * Market data for Tencent CVM (§8.2, §18): instance-type catalog + zone
 * availability + per-zone prices assembled into contracts ComputeOffers (§7.2).
 *
 * Data sources (all region-scoped CVM actions; field shapes live-verified
 * against ap-guangzhou):
 * - DescribeInstanceTypeConfigs → CPU/Memory/GPU catalog (no arch field —
 *   arch is inferred, see inferArch). Takes NO Limit parameter and its Price
 *   objects come back empty — never used for pricing.
 * - DescribeZones → zone availability from `ZoneSet` (ZoneState === "AVAILABLE").
 *   Zone filter values downstream must be real zone ids (e.g. "ap-guangzhou-6"),
 *   never the region name (InvalidZone.MismatchRegion).
 * - DescribeZoneInstanceConfigInfos → `InstanceTypeQuotaSet`: per zone+type+
 *   charge-mode quota items. Queried with Filters zone + instance-family; the
 *   SAME instance type appears once per charge mode, disambiguated locally via
 *   the item's InstanceChargeType field. POSTPAID_BY_HOUR items carry
 *   Price.UnitPrice (CNY/hour); PREPAID items carry only OriginalPrice/
 *   DiscountPrice (ignored). Spot pricing: no SPOTPAID price was observable
 *   live and the SDK model has no spot price field — see fallback below.
 *
 * Spot pricing assumption: DescribeZoneInstanceConfigInfos MAY return SPOTPAID
 * items with a real spot UnitPrice. When it does, the offer's price source is
 * "api:DescribeZoneInstanceConfigInfos". When no SPOTPAID item/price exists
 * (the live-observed case), spot price is ESTIMATED as on-demand UnitPrice ×
 * spotDiscountFallback (default 0.2, i.e. spot ≈ 20% of on-demand — a
 * documented planning estimate, not a quote) and the offer's source is marked
 * "estimated-discount".
 *
 * Interruption fields (§8.4): Tencent spot has no protection period and the
 * CVM API in this SDK exposes no interruption-rate/interruption-event action,
 * so interruption_rate stays null (unknown), protection_seconds 0 and
 * notice_seconds 300 (documented ~5 min metadata notice).
 *
 * Filter constraint assumption: Tencent API `Filters[].Values` accept at most
 * 5 entries per filter — candidate zones/types are chunked accordingly.
 */
import { nowIso, specHash } from "@ecf/contracts";
import type { Arch, Billing, ComputeOffer, ComputeRequirement, Timestamp } from "@ecf/contracts";
import type {
  CvmClientFactory,
  CvmClientLike,
  CvmFilter,
  CvmInstanceTypeConfig,
  CvmInstanceTypeQuotaItem,
} from "./client.ts";
import { TENCENT_DEFAULT_REGIONS, TENCENT_SPOT_NOTICE_SECONDS } from "./facts.ts";

/** Offer price source when taken straight from the CVM pricing API. */
export const PRICE_SOURCE_API = "api:DescribeZoneInstanceConfigInfos";
/** Offer price source when spot price was derived from the on-demand discount. */
export const PRICE_SOURCE_ESTIMATED = "estimated-discount";

/** Default spot estimate multiplier: spot ≈ 20% of on-demand (documented assumption). */
export const DEFAULT_SPOT_DISCOUNT_FALLBACK = 0.2;

/** Documented assumption: max entries per Tencent API filter Values array. */
export const FILTER_VALUES_LIMIT = 5;

/** Cap on candidate instance types priced per region (keeps API call count bounded). */
export const MAX_CANDIDATE_TYPES_PER_REGION = 50;

/**
 * ARM detection is best-effort: InstanceTypeConfig has no arch field. Known
 * Tencent ARM families (Ampere) are matched by prefix, plus CpuType hints on
 * quota items. Everything else is assumed x86_64. (Documented guess.)
 */
const ARM_FAMILY_PREFIXES = ["SR1", "YIT", "ARM"];

export function inferArch(instanceType: string, family?: string, cpuType?: string): Arch {
  if (cpuType && /arm|ampere|aarch/i.test(cpuType)) return "arm64";
  const fam = (family ?? instanceType.split(".")[0] ?? "").toUpperCase();
  return ARM_FAMILY_PREFIXES.some((p) => fam.startsWith(p)) ? "arm64" : "x86_64";
}

export interface OffersOptions {
  account?: string;
  /** Spot price = on-demand × this factor when the API has no spot price. */
  spotDiscountFallback?: number;
  now?: () => Timestamp;
}

export interface CollectOffersResult {
  offers: ComputeOffer[];
  /** Per-region failures are isolated here; other regions still produce offers. */
  warnings: string[];
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Stable content-hash offer id (§7.2): identity fields only, never volatile price/time. */
export function tencentOfferId(region: string, zone: string, instanceType: string, billing: Billing): string {
  return `tc-${specHash({ p: "tencent", r: region, z: zone, t: instanceType, b: billing }).slice(0, 24)}`;
}

function catalogMatches(config: CvmInstanceTypeConfig, req: ComputeRequirement): boolean {
  const cpu = config.CPU ?? 0;
  const mem = config.Memory ?? 0;
  const gpu = config.GPU ?? config.GpuCount ?? 0;
  if (cpu < req.cpu || mem < req.memory_gib || gpu < req.gpu) return false;
  if (!config.InstanceType) return false;
  // Upper bounds (mirrors the Aliyun adapter): machines far larger than asked
  // for are never the cheapest fit, and they crowd out real candidates when
  // the per-region list is capped (bare-metal BM* types alphabetically precede
  // the standard S/SA families — observed live 2026-09).
  const maxCpu = Math.max(req.cpu * 4, req.cpu + 8);
  const maxMem = Math.max(req.memory_gib * 8, 64);
  if (cpu > maxCpu || mem > maxMem) return false;
  return inferArch(config.InstanceType, config.InstanceFamily) === req.arch;
}

function quotaInStock(item: CvmInstanceTypeQuotaItem | undefined): boolean {
  if (!item) return false;
  if (item.Status === "SOLD_OUT") return false;
  // Live API (2026-09) reports StatusCategory as NormalStock / UnderStock /
  // EnoughStock / WithStock / SoldOut — treat anything not explicitly sold out
  // as purchasable (the enum keeps growing; an allowlist silently hid stock).
  if (item.StatusCategory) {
    return !/soldout|nostock/i.test(item.StatusCategory);
  }
  return item.Status === "SELL" || item.Status === "RUNNING";
}

async function fetchQuotaItems(
  client: CvmClientLike,
  zones: readonly string[],
  families: readonly string[],
): Promise<CvmInstanceTypeQuotaItem[]> {
  const items: CvmInstanceTypeQuotaItem[] = [];
  for (const zoneChunk of chunk(zones, FILTER_VALUES_LIMIT)) {
    for (const familyChunk of chunk(families, FILTER_VALUES_LIMIT)) {
      const filters: CvmFilter[] = [
        { Name: "zone", Values: [...zoneChunk] },
        { Name: "instance-family", Values: [...familyChunk] },
      ];
      const resp = await client.DescribeZoneInstanceConfigInfos({ Filters: filters });
      items.push(...(resp.InstanceTypeQuotaSet ?? []));
    }
  }
  return items;
}

/** CVM instance families are the type prefix before the dot ("S5.MEDIUM4" → "S5"). */
export function instanceFamilyOf(instanceType: string, family?: string): string {
  return family ?? instanceType.split(".")[0] ?? instanceType;
}

/** The catalog can list the same InstanceType more than once; keep the first. */
function dedupeByInstanceType<T extends { InstanceType?: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = item.InstanceType ?? "";
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/** All offers that may satisfy `req` in one region. Throws on API failure. */
export async function listRegionOffers(
  client: CvmClientLike,
  region: string,
  req: ComputeRequirement,
  opts: OffersOptions = {},
): Promise<ComputeOffer[]> {
  const now = opts.now ?? nowIso;
  const discount = opts.spotDiscountFallback ?? DEFAULT_SPOT_DISCOUNT_FALLBACK;
  const account = opts.account ?? "";

  const [catalogResp, zonesResp] = await Promise.all([
    client.DescribeInstanceTypeConfigs({}),
    client.DescribeZones(),
  ]);
  const candidates = dedupeByInstanceType(
    (catalogResp.InstanceTypeConfigSet ?? [])
      .filter((c) => catalogMatches(c, req))
      // Smallest fitting machines first so the per-region cap keeps real
      // candidates instead of an alphabetical slice (BF*/BM* before S*).
      .sort(
        (a, b) =>
          (a.CPU ?? 0) - (b.CPU ?? 0) ||
          (a.Memory ?? 0) - (b.Memory ?? 0) ||
          (a.InstanceType ?? "").localeCompare(b.InstanceType ?? ""),
      ),
  ).slice(0, MAX_CANDIDATE_TYPES_PER_REGION);
  const zones = (zonesResp.ZoneSet ?? [])
    .filter((z) => z.ZoneState === "AVAILABLE" && z.Zone)
    .map((z) => z.Zone as string)
    .sort();
  if (candidates.length === 0 || zones.length === 0) return [];

  const wantedBillings = req.billing.filter((b): b is Billing => b === "spot" || b === "on_demand");
  if (wantedBillings.length === 0) return [];

  const families = [...new Set(candidates.map((c) => instanceFamilyOf(c.InstanceType as string, c.InstanceFamily)))];
  const candidateTypes = new Set(candidates.map((c) => c.InstanceType as string));
  const quota = await fetchQuotaItems(client, zones, families);
  const byKey = new Map<string, CvmInstanceTypeQuotaItem>();
  for (const item of quota) {
    if (!item.Zone || !item.InstanceType || !item.InstanceChargeType) continue;
    if (!candidateTypes.has(item.InstanceType)) continue;
    // Live shape: the same type appears once per charge mode; PREPAID items
    // carry no UnitPrice and are never addressed by the keys below.
    byKey.set(`${item.Zone}|${item.InstanceType}|${item.InstanceChargeType}`, item);
  }

  const offers: ComputeOffer[] = [];
  for (const zone of zones) {
    for (const config of candidates) {
      const instanceType = config.InstanceType as string;
      const odItem = byKey.get(`${zone}|${instanceType}|POSTPAID_BY_HOUR`);
      const spotItem = byKey.get(`${zone}|${instanceType}|SPOTPAID`);
      const odPrice = odItem?.Price?.UnitPrice;
      const arch = inferArch(instanceType, config.InstanceFamily, spotItem?.CpuType ?? odItem?.CpuType);
      if (arch !== req.arch) continue;

      const base = {
        provider: "tencent",
        account,
        region,
        zone,
        resource_class: "elastic" as const,
        instance_type: instanceType,
        vcpu: config.CPU ?? 1,
        memory_gib: config.Memory ?? 0,
        disk_gib: 0, // elastic workers use network disks; local disk is not part of the offer
        gpu: config.GPU ?? config.GpuCount ?? 0,
        gpu_model: config.GpuType ?? "",
        arch,
        currency: "CNY",
        isolation: "vm" as const,
        min_billable_seconds: 3600, // documented assumption, see facts.ts
        min_lifetime_seconds: 0,
        provider_ttl_min_lead: 0, // no provider-side TTL at all
        capabilities: [] as string[],
        interruption_rate: null, // Tencent CVM exposes no interruption-rate API
        interruption_band: "",
        startup_observation: null,
        node_image_revision: null,
        fetched_at: now(),
      };

      for (const billing of wantedBillings) {
        if (billing === "on_demand") {
          if (odPrice == null) continue;
          offers.push({
            ...base,
            offer_id: tencentOfferId(region, zone, instanceType, "on_demand"),
            billing: "on_demand",
            price_per_hour: odPrice,
            on_demand_price_per_hour: odPrice,
            protection_seconds: 0,
            notice_seconds: 0,
            availability_observation: { in_stock: quotaInStock(odItem), checked_at: now() },
            source: PRICE_SOURCE_API,
          });
        } else {
          // §8.4: non-interruptible work must never land on spot capacity.
          if (!req.interruptible) continue;
          const apiSpotPrice = spotItem?.Price?.UnitPrice;
          // Live API (2026-09) reports the SPOTPAID UnitPrice equal to the
          // on-demand base price — that is not a real market spot signal, so
          // fall back to the configured discount. A distinct API price is honored.
          const spotFromApi = apiSpotPrice != null && apiSpotPrice !== odPrice;
          const price = spotFromApi ? (apiSpotPrice as number) : odPrice != null ? odPrice * discount : null;
          if (price == null) continue;
          offers.push({
            ...base,
            offer_id: tencentOfferId(region, zone, instanceType, "spot"),
            billing: "spot",
            price_per_hour: price,
            on_demand_price_per_hour: odPrice ?? null,
            protection_seconds: 0, // Tencent spot: no protection period
            notice_seconds: TENCENT_SPOT_NOTICE_SECONDS, // ~5 min via instance metadata
            availability_observation: {
              in_stock: quotaInStock(spotFromApi ? spotItem : odItem),
              checked_at: now(),
            },
            source: spotFromApi ? PRICE_SOURCE_API : PRICE_SOURCE_ESTIMATED,
          });
        }
      }
    }
  }
  return offers;
}

/**
 * Offers across all requested regions. A failing region is isolated into
 * `warnings` — remaining regions still yield offers (P6: the provider API is
 * the final truth, but partial market data beats none).
 */
export async function collectOffers(
  factory: CvmClientFactory,
  regions: readonly string[],
  req: ComputeRequirement,
  opts: OffersOptions = {},
): Promise<CollectOffersResult> {
  const offers: ComputeOffer[] = [];
  const warnings: string[] = [];
  const effectiveRegions = regions.length > 0 ? regions : TENCENT_DEFAULT_REGIONS;
  for (const region of effectiveRegions) {
    try {
      const client = await factory(region);
      offers.push(...(await listRegionOffers(client, region, req, opts)));
    } catch (err) {
      warnings.push(`tencent region ${region}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { offers, warnings };
}

/** Right-before-launch stock check for one exact offer (P6). */
export async function checkOfferStock(
  factory: CvmClientFactory,
  offer: ComputeOffer,
): Promise<boolean> {
  const client = await factory(offer.region);
  const chargeType = offer.billing === "spot" ? "SPOTPAID" : "POSTPAID_BY_HOUR";
  const items = await fetchQuotaItems(client, [offer.zone], [instanceFamilyOf(offer.instance_type)]);
  const match = items.find(
    (i) =>
      i.Zone === offer.zone &&
      i.InstanceType === offer.instance_type &&
      i.InstanceChargeType === chargeType,
  );
  // No SPOTPAID item is not "out of stock": fall back to the on-demand item's
  // stock signal (the spot estimate is derived from it anyway).
  const effective =
    match ??
    (offer.billing === "spot"
      ? items.find(
          (i) =>
            i.Zone === offer.zone &&
            i.InstanceType === offer.instance_type &&
            i.InstanceChargeType === "POSTPAID_BY_HOUR",
        )
      : undefined);
  if (!effective) return false;
  return quotaInStock(effective);
}

/**
 * SpotpickOfferEngine (§8.2 market data / offer; §20 ranking).
 *
 * collectOffers fans out to every registered provider concurrently; a
 * per-provider failure degrades to a warning and never throws the whole
 * collection (P6: one provider's API being down must not blind placement).
 * Offers are cached per requirement-hash with a configurable TTL (default
 * 5 min, injectable clock) so a burst of scheduling decisions does not
 * re-query every provider. rank() reuses the contracts rankOffers +
 * offerSatisfies (cheapest expected total first). checkStock delegates to the
 * owning provider — the provider API is the final truth (P6).
 */
import {
  CostSettingsSchema,
  EcfError,
  offerSatisfies,
  rankOffers,
  sha256Hex,
  stableStringify,
} from "@ecf/contracts";
import type {
  ComputeOffer,
  ComputeRequirement,
  CostEstimate,
  CostSettings,
  OfferEngine,
  ProviderRegistry,
} from "@ecf/contracts";
import { errMessage, systemClock, type Clock } from "./internal.ts";
import type { ObservationRecorder } from "./observations.ts";

export interface OfferWarning {
  provider: string;
  message: string;
}

export interface CollectResult {
  offers: ComputeOffer[];
  warnings: OfferWarning[];
  /** True when every offer came from the cache (no provider was queried). */
  fromCache: boolean;
}

export interface SpotpickOfferEngineOptions {
  clock?: Clock;
  /** Offer cache time-to-live in ms. Default 5 minutes. */
  cacheTtlMs?: number;
  cost?: Partial<CostSettings>;
  /** Optional recorder used to enrich offers with startup/availability. */
  observations?: ObservationRecorder;
}

interface CacheEntry {
  offers: ComputeOffer[];
  at: number;
}

export class SpotpickOfferEngine implements OfferEngine {
  private readonly registry: ProviderRegistry;
  private readonly clock: Clock;
  private readonly cacheTtlMs: number;
  private readonly cost: CostSettings;
  private readonly observations: ObservationRecorder | undefined;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(registry: ProviderRegistry, options: SpotpickOfferEngineOptions = {}) {
    this.registry = registry;
    this.clock = options.clock ?? systemClock;
    this.cacheTtlMs = options.cacheTtlMs ?? 5 * 60_000;
    this.cost = CostSettingsSchema.parse(options.cost ?? {});
    this.observations = options.observations;
  }

  /** Cache key: content hash of the requirement (§18 per-requirement cache). */
  cacheKey(req: ComputeRequirement): string {
    return sha256Hex(stableStringify(req));
  }

  /** Drop cached offers (e.g. after a provider's catalog is known to change). */
  invalidate(req?: ComputeRequirement): void {
    if (req) this.cache.delete(this.cacheKey(req));
    else this.cache.clear();
  }

  /**
   * Collect offers across all providers, with warnings for degraded providers.
   * Public richer variant of collectOffers(); the OfferEngine method returns
   * just the offers.
   */
  async collect(req: ComputeRequirement): Promise<CollectResult> {
    const key = this.cacheKey(req);
    const now = this.clock();
    const cached = this.cache.get(key);
    if (cached && now - cached.at < this.cacheTtlMs) {
      return { offers: cached.offers, warnings: [], fromCache: true };
    }
    const providers = this.registry.list();
    const settled = await Promise.allSettled(providers.map((p) => p.listOffers(req)));
    const offers: ComputeOffer[] = [];
    const warnings: OfferWarning[] = [];
    settled.forEach((res, i) => {
      const provider = providers[i];
      if (res.status === "fulfilled") {
        offers.push(...res.value);
      } else {
        warnings.push({ provider: provider?.name ?? `#${i}`, message: errMessage(res.reason) });
      }
    });
    this.cache.set(key, { offers, at: now });
    return { offers, warnings, fromCache: false };
  }

  async collectOffers(req: ComputeRequirement): Promise<ComputeOffer[]> {
    const { offers } = await this.collect(req);
    return offers;
  }

  async rank(req: ComputeRequirement): Promise<CostEstimate[]> {
    const offers = await this.collectOffers(req);
    const enriched = this.enrich(offers);
    return rankOffers(enriched, req, this.cost, offerSatisfies);
  }

  async checkStock(offer: ComputeOffer): Promise<boolean> {
    const provider = this.registry.get(offer.provider);
    if (!provider) {
      throw new EcfError("not_found", `no provider registered for offer: ${offer.provider}`);
    }
    const inStock = await provider.checkStock(offer);
    this.observations?.recordStock(offer.provider, offer.region, offer.instance_type, inStock);
    return inStock;
  }

  /** Attach startup/availability observations to offers when a recorder exists. */
  private enrich(offers: ComputeOffer[]): ComputeOffer[] {
    const rec = this.observations;
    if (!rec) return offers;
    return offers.map((o) => {
      const startup = rec.startup(o.provider, o.region, o.instance_type);
      const availability = rec.availability(o.provider, o.region, o.instance_type);
      if (!startup && !availability) return o;
      return {
        ...o,
        startup_observation: startup ?? o.startup_observation,
        availability_observation: availability ?? o.availability_observation,
      };
    });
  }
}

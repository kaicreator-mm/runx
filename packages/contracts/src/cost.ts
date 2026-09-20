/**
 * Cost model contracts (§20). MVP: rules, not ML. Costs are split into
 * compute / disk / storage / network / runtime materialization / retry.
 * The fixed pool is NOT "always zero cost" — it uses a capacity/congestion
 * policy. Network is metered independently.
 */
import { z } from "zod";
import type { ComputeOffer, ComputeRequirement } from "./compute.ts";
import { requirementHours } from "./compute.ts";

export const DEFAULT_FX: Readonly<Record<string, number>> = { CNY: 1.0, USD: 7.1 };

export const CostSettingsSchema = z.object({
  base_currency: z.string().default("CNY"),
  fx: z.record(z.string(), z.number().positive()).default({ ...DEFAULT_FX }),
  /** Per-hour extras spot discounts don't cover (system disk, public IP). */
  extras_per_hour: z.number().nonnegative().default(0),
});
export type CostSettings = z.infer<typeof CostSettingsSchema>;

export const CostCategorySchema = z.enum([
  "compute",
  "disk",
  "storage",
  "network",
  "runtime_materialization",
  "retry",
]);
export type CostCategory = z.infer<typeof CostCategorySchema>;

export const CostBreakdownSchema = z.object({
  compute: z.number().nonnegative().default(0),
  disk: z.number().nonnegative().default(0),
  storage: z.number().nonnegative().default(0),
  network: z.number().nonnegative().default(0),
  runtime_materialization: z.number().nonnegative().default(0),
  retry: z.number().nonnegative().default(0),
  total: z.number().nonnegative().default(0),
});
export type CostBreakdown = z.infer<typeof CostBreakdownSchema>;

export function sumBreakdown(parts: Omit<CostBreakdown, "total">): CostBreakdown {
  const total =
    parts.compute + parts.disk + parts.storage + parts.network + parts.runtime_materialization + parts.retry;
  return { ...parts, total };
}

export function toBase(amount: number, currency: string, settings: CostSettings): number {
  const rate = settings.fx[currency];
  const baseRate = settings.fx[settings.base_currency];
  if (rate === undefined || baseRate === undefined) {
    throw new Error(`no FX rate for ${currency} or ${settings.base_currency}; add it to the config`);
  }
  return (amount * rate) / baseRate;
}

/**
 * Expected fraction of work redone because of interruption (ported from the
 * validated spotpick model). Time inside the protection period is never
 * reclaimed; after it, P(>=1 interruption) = 1-(1-rate)^exposed_hours and an
 * interruption costs on average half of the exposed work.
 */
export function rerunFactor(offer: ComputeOffer, hours: number): number {
  if (offer.billing !== "spot" || !offer.interruption_rate) return 0;
  const protectionHours = offer.protection_seconds / 3600;
  const exposed = Math.max(0, hours - protectionHours);
  if (exposed <= 0 || hours <= 0) return 0;
  const pInterrupted = 1 - Math.pow(1 - Math.min(offer.interruption_rate, 1), exposed);
  return (pInterrupted * (exposed / 2)) / hours;
}

export const EstimateSchema = z.object({
  offer: z.unknown(),
  hourly: z.number(),
  rerun_factor: z.number(),
  total: z.number(),
});
export type Estimate = z.infer<typeof EstimateSchema>;

export interface CostEstimate {
  offer: ComputeOffer;
  /** compute + extras, base currency. */
  hourly: number;
  rerun_factor: number;
  /** Expected total for the requirement's hours, base currency. */
  total: number;
}

export function estimateCost(offer: ComputeOffer, req: ComputeRequirement, settings: CostSettings): CostEstimate {
  const hours = requirementHours(req);
  const hourly = toBase(offer.price_per_hour, offer.currency, settings) + settings.extras_per_hour;
  const factor = rerunFactor(offer, hours);
  return { offer, hourly, rerun_factor: factor, total: hourly * hours * (1 + factor) };
}

/** Satisfying offers, cheapest expected total first; ties go to smaller machines. */
export function rankOffers(offers: ComputeOffer[], req: ComputeRequirement, settings: CostSettings, satisfies: (o: ComputeOffer, r: ComputeRequirement) => boolean): CostEstimate[] {
  const fitting = offers.filter((o) => satisfies(o, req)).map((o) => estimateCost(o, req, settings));
  return fitting.sort(
    (a, b) =>
      a.total - b.total ||
      a.offer.vcpu - b.offer.vcpu ||
      a.offer.memory_gib - b.offer.memory_gib ||
      a.offer.instance_type.localeCompare(b.offer.instance_type),
  );
}

/**
 * Fixed pool pricing (§20): capacity/congestion policy instead of "free".
 * congestion_cost_per_cpu_hour reflects the opportunity cost of occupying a
 * scarce pool slot; utilization raises the effective price.
 */
export const FixedPoolCostPolicySchema = z.object({
  congestion_cost_per_cpu_hour: z.number().nonnegative().default(0.02),
  /** Above this utilization the pool is considered congested for pricing. */
  congestion_utilization_threshold: z.number().min(0).max(1).default(0.8),
  congestion_multiplier: z.number().positive().default(2),
});
export type FixedPoolCostPolicy = z.infer<typeof FixedPoolCostPolicySchema>;

export function fixedPoolHourlyCost(vcpu: number, utilization: number, policy: FixedPoolCostPolicy): number {
  const base = vcpu * policy.congestion_cost_per_cpu_hour;
  return utilization >= policy.congestion_utilization_threshold ? base * policy.congestion_multiplier : base;
}

/** Network cost model (§10/§20): external traffic metered independently. */
export const NetworkCostModelSchema = z.object({
  external_price_per_gib: z.number().nonnegative().default(0.8),
  internal_price_per_gib: z.number().nonnegative().default(0),
});
export type NetworkCostModel = z.infer<typeof NetworkCostModelSchema>;

export function estimateNetworkCost(externalBytes: number, internalBytes: number, model: NetworkCostModel): number {
  const gib = 1024 ** 3;
  return (externalBytes / gib) * model.external_price_per_gib + (internalBytes / gib) * model.internal_price_per_gib;
}

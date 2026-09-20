/**
 * Catalog / market data (§18). The control plane periodically syncs provider
 * facts so a job submission does not query every provider API. Availability
 * is an observation, never the final fact (P6).
 */
import { z } from "zod";
import { TimestampSchema } from "./common.ts";
import { ArchSchema, BillingSchema } from "./compute.ts";

export const InstanceTypeFactSchema = z.object({
  provider: z.string(),
  instance_type: z.string(),
  vcpu: z.number().int().positive(),
  memory_gib: z.number().positive(),
  gpu: z.number().int().nonnegative().default(0),
  gpu_model: z.string().default(""),
  arch: ArchSchema,
  capabilities: z.array(z.string()).default([]),
});
export type InstanceTypeFact = z.infer<typeof InstanceTypeFactSchema>;

export const PriceFactSchema = z.object({
  provider: z.string(),
  region: z.string(),
  zone: z.string().default(""),
  instance_type: z.string(),
  billing: BillingSchema,
  price_per_hour: z.number().nonnegative(),
  currency: z.string().default("CNY"),
  observed_at: TimestampSchema,
  source: z.string().default(""),
});
export type PriceFact = z.infer<typeof PriceFactSchema>;

export const InterruptionAdviceSchema = z.object({
  provider: z.string(),
  region: z.string(),
  zone: z.string(),
  instance_type: z.string(),
  /** Fraction (0..1), e.g. 30-day average release rate. */
  interruption_rate: z.number().min(0).max(1).nullish(),
  band: z.string().default(""),
});
export type InterruptionAdvice = z.infer<typeof InterruptionAdviceSchema>;

export const CatalogSnapshotSchema = z.object({
  snapshot_id: z.string(),
  fetched_at: TimestampSchema,
  deployment: z.string().default(""),
  providers: z.array(z.string()).default([]),
  instance_types: z.array(InstanceTypeFactSchema).default([]),
  prices: z.array(PriceFactSchema).default([]),
  advice: z.array(InterruptionAdviceSchema).default([]),
});
export type CatalogSnapshot = z.infer<typeof CatalogSnapshotSchema>;

/** Refresh cadence per data type (§18). */
export const CatalogRefreshPolicySchema = z.object({
  /** Instance catalog: low frequency. */
  instance_catalog_seconds: z.number().int().positive().default(86_400),
  /** Spot prices: at the provider's price granularity. */
  spot_price_seconds: z.number().int().positive().default(300),
  /** Interruption advice: low frequency. */
  advice_seconds: z.number().int().positive().default(86_400),
});
export type CatalogRefreshPolicy = z.infer<typeof CatalogRefreshPolicySchema>;

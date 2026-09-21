/**
 * Compute domain contracts (§7.2 ComputeOffer, §8 Compute Domain).
 */
import { z } from "zod";
import { ByteSizeSchema, TimestampSchema } from "./common.ts";

export const ArchSchema = z.enum(["x86_64", "arm64"]);
export type Arch = z.infer<typeof ArchSchema>;

export const BillingSchema = z.enum(["spot", "on_demand", "fixed"]);
export type Billing = z.infer<typeof BillingSchema>;

export const ResourceClassSchema = z.enum(["fixed_pool", "elastic"]);
export type ResourceClass = z.infer<typeof ResourceClassSchema>;

/**
 * Worker isolation levels. A JobSpec asks for one of:
 * - "container": any isolation acceptable (single trust domain only, §16.5);
 * - "trusted_pool": fixed trusted pool or better;
 * - "vm": per-job VM only;
 * - "vm_or_trusted_pool": VM or trusted fixed pool (PRD §7.1 default).
 */
export const IsolationSchema = z.enum(["container", "trusted_pool", "vm", "vm_or_trusted_pool"]);
export type Isolation = z.infer<typeof IsolationSchema>;

const ISOLATION_STRENGTH: Record<Isolation, number> = {
  container: 0,
  trusted_pool: 1,
  vm_or_trusted_pool: 1,
  vm: 2,
};

export function isolationSatisfies(required: Isolation, provided: Isolation): boolean {
  if (required === "container") return true;
  if (required === "vm_or_trusted_pool") return provided === "vm" || provided === "trusted_pool";
  return ISOLATION_STRENGTH[provided] >= ISOLATION_STRENGTH[required];
}

// ---------------------------------------------------------------------------
// Requirement (§7.1 compute block, generalized)
// ---------------------------------------------------------------------------

export const StartupObservationSchema = z.object({
  p50_seconds: z.number().nonnegative().optional(),
  p95_seconds: z.number().nonnegative().optional(),
  samples: z.number().int().nonnegative().optional(),
});
export type StartupObservation = z.infer<typeof StartupObservationSchema>;

export const AvailabilityObservationSchema = z.object({
  in_stock: z.boolean().optional(),
  checked_at: TimestampSchema.optional(),
  sold_out_rate: z.number().min(0).max(1).optional(),
});
export type AvailabilityObservation = z.infer<typeof AvailabilityObservationSchema>;

export const ComputeRequirementSchema = z.object({
  cpu: z.number().int().min(1),
  memory_gib: z.number().positive(),
  disk_gib: z.number().nonnegative().default(5),
  scratch_gib: z.number().nonnegative().default(0),
  gpu: z.number().int().nonnegative().default(0),
  arch: ArchSchema.default("x86_64"),
  interruptible: z.boolean().default(true),
  max_seconds: z.number().int().positive(),
  isolation: IsolationSchema.default("vm_or_trusted_pool"),
  /** Empty = provider defaults. */
  regions: z.array(z.string()).default([]),
  /** Pin ELASTIC placement to one provider (e.g. "aliyun"); empty = any. The fixed pool is a local trusted resource and is never affected by this pin. */
  provider: z.string().default(""),
  /** Required node capabilities, e.g. ["kvm", "nvme"]. */
  capabilities: z.array(z.string()).default([]),
  billing: z.array(BillingSchema).min(1).default(["spot", "on_demand"]),
  /** Expected run time in hours; drives the cost model. Defaults to max_seconds. */
  expected_hours: z.number().positive().optional(),
  max_interruption_rate: z.number().min(0).max(1).nullish(),
});
export type ComputeRequirement = z.infer<typeof ComputeRequirementSchema>;

export function requirementHours(req: ComputeRequirement): number {
  return req.expected_hours ?? req.max_seconds / 3600;
}

// ---------------------------------------------------------------------------
// Offer (§7.2)
// ---------------------------------------------------------------------------

export const ComputeOfferSchema = z.object({
  /** Stable id for evidence references; providers should compute a content hash. */
  offer_id: z.string(),
  provider: z.string(),
  account: z.string().default(""),
  region: z.string(),
  zone: z.string().default(""),
  resource_class: ResourceClassSchema,
  instance_type: z.string(),
  vcpu: z.number().int().positive(),
  memory_gib: z.number().positive(),
  disk_gib: z.number().nonnegative().default(0),
  gpu: z.number().int().nonnegative().default(0),
  gpu_model: z.string().default(""),
  arch: ArchSchema,
  billing: BillingSchema,
  /** Compute-only price in `currency` per hour. Fixed pool: congestion price (§20). */
  price_per_hour: z.number().nonnegative(),
  currency: z.string().default("CNY"),
  on_demand_price_per_hour: z.number().nonnegative().nullish(),
  isolation: IsolationSchema.default("vm"),
  /** Spot: seconds during which the provider will not reclaim. */
  protection_seconds: z.number().nonnegative().default(0),
  /** Spot: advance notice seconds before reclamation, if the provider gives any. */
  notice_seconds: z.number().nonnegative().default(0),
  min_billable_seconds: z.number().nonnegative().default(0),
  min_lifetime_seconds: z.number().nonnegative().default(0),
  /** Minimum lead time the provider needs for TTL/auto-release changes. */
  provider_ttl_min_lead: z.number().nonnegative().default(0),
  capabilities: z.array(z.string()).default([]),
  interruption_rate: z.number().min(0).max(1).nullish(),
  interruption_band: z.string().default(""),
  startup_observation: StartupObservationSchema.nullish(),
  availability_observation: AvailabilityObservationSchema.nullish(),
  node_image_revision: z.string().nullish(),
  source: z.string().default(""),
  fetched_at: TimestampSchema,
});
export type ComputeOffer = z.infer<typeof ComputeOfferSchema>;

export function offerSatisfies(offer: ComputeOffer, req: ComputeRequirement): boolean {
  if (offer.vcpu < req.cpu) return false;
  if (offer.memory_gib < req.memory_gib) return false;
  if (offer.gpu < req.gpu) return false;
  if (offer.arch !== req.arch) return false;
  // "fixed" is pool capacity (P4: fixed first, elastic overflow); the
  // requirement's billing preference only constrains elastic offers.
  if (offer.billing !== "fixed" && !req.billing.includes(offer.billing)) return false;
  // Provider pin (compute.provider): elastic offers from other clouds don't
  // fit; pool capacity ("fixed") is a local trusted resource, never affected.
  if (req.provider && offer.billing !== "fixed" && offer.provider !== req.provider) return false;
  if (req.regions.length > 0 && !req.regions.includes(offer.region)) return false;
  if (!isolationSatisfies(req.isolation, offer.isolation)) return false;
  for (const cap of req.capabilities) {
    if (!offer.capabilities.includes(cap)) return false;
  }
  if (
    req.max_interruption_rate != null &&
    offer.billing === "spot" &&
    offer.interruption_rate != null &&
    offer.interruption_rate > req.max_interruption_rate
  ) {
    return false;
  }
  // A spot job must fit inside the provider's interruption/protection policy (§8.4):
  // non-interruptible jobs may not use spot capacity at all.
  if (!req.interruptible && offer.billing === "spot") return false;
  return true;
}

/** Byte-size convenience re-export used by launch specs. */
export const DiskSizeSchema = ByteSizeSchema;

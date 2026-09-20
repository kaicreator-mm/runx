/**
 * Placement decisions & evidence (§8.3 rule order, §19 evidence requirements).
 * Every placement must be explainable: why not the fixed pool, why this
 * region/instance, why fallback, runtime cache hit, public bytes, cost.
 */
import { z } from "zod";
import { TimestampSchema, specHash } from "./common.ts";
import { ComputeOfferSchema } from "./compute.ts";
import { CostBreakdownSchema } from "./cost.ts";
import { AcquireResultSchema } from "./lease.ts";
import { NetworkUsageSchema } from "./network.ts";

/** Rule-based placement stages, in frozen MVP order (§8.3). */
export const PlacementStageSchema = z.enum([
  "capability_filter",
  "isolation_filter",
  "home_region_filter",
  "fixed_pool_capacity",
  "elastic_spot",
  "elastic_on_demand",
]);
export type PlacementStage = z.infer<typeof PlacementStageSchema>;

export const PLACEMENT_ORDER: readonly PlacementStage[] = [
  "capability_filter",
  "isolation_filter",
  "home_region_filter",
  "fixed_pool_capacity",
  "elastic_spot",
  "elastic_on_demand",
];

export const CandidateSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("fixed_pool"),
    node_id: z.string(),
    vcpu: z.number(),
    memory_gib: z.number(),
    region: z.string().nullish(),
  }),
  z.object({
    kind: z.literal("elastic"),
    offer_id: z.string(),
    offer: ComputeOfferSchema,
  }),
]);
export type Candidate = z.infer<typeof CandidateSchema>;

export function candidateRef(c: Candidate): string {
  return c.kind === "fixed_pool" ? `pool:${c.node_id}` : `elastic:${c.offer_id}`;
}

export const RejectionSchema = z.object({
  candidate: z.string(),
  stage: PlacementStageSchema,
  reason: z.string(),
});
export type Rejection = z.infer<typeof RejectionSchema>;

export const FixedPoolStateSchema = z.object({
  online_nodes: z.number().int().nonnegative(),
  total_cpu: z.number().nonnegative(),
  free_cpu: z.number().nonnegative(),
  total_memory_gib: z.number().nonnegative(),
  free_memory_gib: z.number().nonnegative(),
  at: TimestampSchema,
});
export type FixedPoolState = z.infer<typeof FixedPoolStateSchema>;

export const StorageLocalitySchema = z.object({
  storage_region: z.string().nullish(),
  compute_region: z.string().nullish(),
  same_region: z.boolean(),
  internal_endpoints_available: z.boolean().default(false),
});
export type StorageLocality = z.infer<typeof StorageLocalitySchema>;

export const PlacementDecisionSchema = z.object({
  decision_id: z.string(),
  job_id: z.string(),
  job_attempt: z.number().int().min(1),
  at: TimestampSchema,
  catalog_fetched_at: TimestampSchema.nullish(),
  spec_hash: z.string(),
  candidates_considered: z.number().int().nonnegative().default(0),
  rejections: z.array(RejectionSchema).default([]),
  selected: CandidateSchema.nullish(),
  /** Stages tried, in order, e.g. ["fixed_pool_capacity","elastic_spot"]. */
  fallback_chain: z.array(PlacementStageSchema).default([]),
  fixed_pool_state: FixedPoolStateSchema.nullish(),
  storage_locality: StorageLocalitySchema.nullish(),
  network: z
    .object({
      egress_class: z.string(),
      max_external_bytes: z.number().int().nullish(),
      max_external_cost: z.number().nullish(),
      estimated_external_bytes: z.number().int().nullish(),
    })
    .nullish(),
  estimated_cost: CostBreakdownSchema.nullish(),
  node_image_revision: z.string().nullish(),
  runtime: z
    .object({
      digest: z.string(),
      image: z.string(),
      cache_hit_expected: z.boolean().nullish(),
    })
    .nullish(),
});
export type PlacementDecision = z.infer<typeof PlacementDecisionSchema>;

/** Decision + what actually happened afterwards (§19 / AC10). */
export const PlacementEvidenceSchema = z.object({
  decision: PlacementDecisionSchema,
  acquire_result: AcquireResultSchema.nullish(),
  lease_id: z.string().nullish(),
  runtime_cache_hit: z.boolean().nullish(),
  actual_network_usage: NetworkUsageSchema.nullish(),
  actual_cost: CostBreakdownSchema.nullish(),
  outcome_state: z.string().nullish(),
  updated_at: TimestampSchema.nullish(),
});
export type PlacementEvidence = z.infer<typeof PlacementEvidenceSchema>;

export function hashJobSpec(spec: unknown): string {
  return specHash(spec);
}

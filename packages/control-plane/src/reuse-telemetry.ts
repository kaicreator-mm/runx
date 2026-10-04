/**
 * T-008 (#176) Resource-efficiency telemetry aggregation (Frozen L2 §9.6/§12).
 *
 * Pure computation over producer event streams made of T-001
 * `ReuseTelemetryEventEnvelope` records (consumed verbatim through
 * `validateReuseTelemetryEventEnvelope` — the event schema stays T-001-owned):
 *
 * - `aggregateReuseEvents` folds a stream into a strict-schema
 *   `ReuseJourneyAggregate`: per-journey/per-scope byte totals, bounded reason
 *   tallies, a measurement-quality matrix (weakest-contributor rule), bounded
 *   provenance refs, an explicit reconciliation result and eviction/refetch
 *   accounting.
 * - Redaction helpers (`tenantPseudonym`, `sanitizeSourceAuthorityId`,
 *   `redactReuseJourneyAggregate`, `assertAggregateRedactionSafety`) operate on
 *   the output for tenant-safe exposure.
 *
 * No-fabrication rules (§12.2/§12.3): unavailable measurements stay null with
 * `not_measured` quality and are never coerced to zero; partial measurement
 * windows expose a labeled measured-contribution subtotal plus a null total;
 * malformed/unknown events are counted as `rejected_events` with the bounded
 * T-001 rejection vocabulary, never silently dropped and never thrown across
 * the API; reconciliation mismatches are explicit output, not silent clamps.
 *
 * Tenant isolation: events bound to a tenant (`tenant_id` set or
 * `sharing_scope: "tenant_private"`) are never merged into cross-tenant
 * totals, scope buckets, reason tallies or attributions — they aggregate only
 * under their own `tenant_scopes` entry and their own journey records.
 *
 * This module has no I/O: no DB, no network, no clock, no environment.
 * Persistence/wiring belongs to T-010.
 */
import { z } from "zod";
import {
  MeasurementQualitySchema,
  ReuseEcosystemSchema,
  ReuseObjectKindSchema,
  ReuseSharingScopeSchema,
  sha256Hex,
  validateReuseTelemetryEventEnvelope,
  type MeasurementQuality,
  type ReuseTelemetryEventEnvelope,
} from "@ecf/contracts";

export const REUSE_TELEMETRY_AGGREGATE_VERSION = "0.5.0-reuse-telemetry-agg-r1" as const;

const zCount = z.number().int().nonnegative();
const zBytes = z.number().int().nullable();

// ---------------------------------------------------------------------------
// Measurement quality: weakest-contributor rule (documented, deterministic)
// ---------------------------------------------------------------------------

/** Weakest-contributor order: exact < observed < estimated < not_measured. */
const QUALITY_WEAKNESS: Record<MeasurementQuality, number> = {
  exact: 0,
  observed: 1,
  estimated: 2,
  not_measured: 3,
};

export function weakestMeasurementQuality(a: MeasurementQuality, b: MeasurementQuality): MeasurementQuality {
  return QUALITY_WEAKNESS[a] >= QUALITY_WEAKNESS[b] ? a : b;
}

function weakestQualityOver(
  qualities: readonly MeasurementQuality[],
  fallback: MeasurementQuality,
): MeasurementQuality {
  let weakest = fallback;
  for (const quality of qualities) weakest = weakestMeasurementQuality(weakest, quality);
  return weakest;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export const AggregateReuseEventsOptionsSchema = z
  .object({
    /** Upper bound on provenance event refs kept at aggregate and per journey. */
    maxProvenanceEventRefs: z.number().int().min(0).max(10000).default(200),
    /** Upper bound on attribution breakdown entries (sorted, deterministic cut). */
    maxAttributionEntries: z.number().int().min(1).max(5000).default(500),
    /** Upper bound on reconciliation findings (deterministic cut). */
    maxReconciliationFindings: z.number().int().min(0).max(5000).default(200),
  })
  .strict();
export type AggregateReuseEventsOptions = z.input<typeof AggregateReuseEventsOptionsSchema>;

// ---------------------------------------------------------------------------
// Output schemas (strict, bounded fields only — no Record escape hatch)
// ---------------------------------------------------------------------------

export const ReuseMetricCellSchema = z
  .object({
    /** Weakest contributor across the relevant events (or the empty-window rule). */
    measurement_quality: MeasurementQualitySchema,
    /** Aggregated total; null unless every relevant event carried a measurement. */
    total_bytes: zBytes,
    /** Subtotal across measured events only (labeled, never presented as total). */
    measured_contribution_bytes: z.number().int(),
    contributing_event_count: zCount,
    measured_event_count: zCount,
  })
  .strict();
export type ReuseMetricCell = z.infer<typeof ReuseMetricCellSchema>;

export const ReuseMetricMatrixSchema = z
  .object({
    origin_metadata_control_bytes: ReuseMetricCellSchema,
    origin_artifact_body_bytes: ReuseMetricCellSchema,
    shared_served_bytes: ReuseMetricCellSchema,
    native_observed_bytes: ReuseMetricCellSchema,
    physical_retained_delta_bytes: ReuseMetricCellSchema,
    current_measured_physical_bytes: ReuseMetricCellSchema,
  })
  .strict();
export type ReuseMetricMatrix = z.infer<typeof ReuseMetricMatrixSchema>;
export type ReuseMetricKey = keyof ReuseMetricMatrix;

const ReuseVerdictTallyShape = {
  native_hit: zCount,
  shared_lookup_hit: zCount,
  shared_lookup_miss: zCount,
  origin_only: zCount,
  bypass: zCount,
  reject: zCount,
  failure: zCount,
} as const;
export const ReuseVerdictTallySchema = z.object(ReuseVerdictTallyShape).strict();
export type ReuseVerdictTally = z.infer<typeof ReuseVerdictTallySchema>;

const ReuseReasonTallyShape = {
  native_hit: zCount,
  shared_object_available: zCount,
  shared_object_missing: zCount,
  shared_object_unavailable: zCount,
  reuse_policy_not_eligible: zCount,
  reuse_disabled: zCount,
  no_safe_shared_source: zCount,
  budget_not_permitted: zCount,
  mutable_reference_requires_resolution: zCount,
  integrity_mismatch: zCount,
  scope_not_authorized: zCount,
  unsafe_source: zCount,
  origin_denied: zCount,
  origin_unavailable: zCount,
  auth_failure: zCount,
  resolution_failed: zCount,
} as const;
export const ReuseReasonTallySchema = z.object(ReuseReasonTallyShape).strict();
export type ReuseReasonTally = z.infer<typeof ReuseReasonTallySchema>;

const ReuseEvictionReasonTallyShape = {
  storage_quota: zCount,
  storage_pressure: zCount,
  ttl_expired: zCount,
  manual_policy: zCount,
  tenant_policy: zCount,
} as const;
export const ReuseEvictionReasonTallySchema = z.object(ReuseEvictionReasonTallyShape).strict();
export type ReuseEvictionReasonTally = z.infer<typeof ReuseEvictionReasonTallySchema>;

export const ReuseReasonTalliesSchema = z
  .object({
    verdict: ReuseVerdictTallySchema,
    reason_code: ReuseReasonTallySchema,
    eviction_reason: ReuseEvictionReasonTallySchema,
  })
  .strict();
export type ReuseReasonTallies = z.infer<typeof ReuseReasonTalliesSchema>;

export const ReuseJourneyReconciliationSchema = z
  .object({
    status: z.enum(["reconciled", "mismatch", "not_computable"]),
    expected_served_bytes: zBytes,
    observed_served_bytes: zBytes,
    delta_bytes: zBytes,
    measurement_quality: MeasurementQualitySchema,
  })
  .strict();
export type ReuseJourneyReconciliation = z.infer<typeof ReuseJourneyReconciliationSchema>;

export const ReuseReconciliationFindingSchema = z
  .object({
    /** Null for aggregate-level findings (e.g. negative eviction savings). */
    operation_id: z.string().max(128).nullable(),
    finding: z.enum(["byte_identity_mismatch", "journey_identity_conflict", "negative_savings"]),
    expected_bytes: zBytes,
    observed_bytes: zBytes,
    delta_bytes: zBytes,
  })
  .strict();
export type ReuseReconciliationFinding = z.infer<typeof ReuseReconciliationFindingSchema>;

export const ReuseReconciliationSchema = z
  .object({
    status: z.enum(["reconciled", "mismatch", "not_computable", "no_events"]),
    expected_served_bytes: zBytes,
    observed_served_bytes: zBytes,
    delta_bytes: zBytes,
    measurement_quality: MeasurementQualitySchema,
    mismatched_journey_count: zCount,
    not_computable_journey_count: zCount,
    findings: z.array(ReuseReconciliationFindingSchema).max(5000),
    findings_truncated: z.boolean(),
  })
  .strict();
export type ReuseReconciliation = z.infer<typeof ReuseReconciliationSchema>;

export const ReuseJourneyAggregateEntrySchema = z
  .object({
    operation_id: z.string().min(1).max(128),
    tenant_id: z.string().max(128).nullable(),
    sharing_scope: ReuseSharingScopeSchema.nullable(),
    ecosystem: ReuseEcosystemSchema.nullable(),
    object_kind: ReuseObjectKindSchema.nullable(),
    identity_fingerprint: z.string().length(64).nullable(),
    source_authority_id: z.string().max(128).nullable(),
    locality: z
      .object({
        node_id: z.string().max(128).nullable(),
        agent_incarnation_id: z.string().max(128).nullable(),
      })
      .strict(),
    event_count: zCount,
    first_event_timestamp: z.string().min(1),
    last_event_timestamp: z.string().min(1),
    path_event_counts: z
      .object({ native: zCount, shared: zCount, origin: zCount, bypass: zCount, failure: zCount })
      .strict(),
    verdict_tallies: ReuseVerdictTallySchema,
    reason_tallies: ReuseReasonTalliesSchema,
    metrics: ReuseMetricMatrixSchema,
    reconciliation: ReuseJourneyReconciliationSchema,
    event_refs: z.array(z.string().max(256)).max(10000),
    event_refs_truncated: z.boolean(),
  })
  .strict();
export type ReuseJourneyAggregateEntry = z.infer<typeof ReuseJourneyAggregateEntrySchema>;

export const ReuseAggregateProvenanceSchema = z
  .object({
    first_event_timestamp: z.string().min(1).nullable(),
    last_event_timestamp: z.string().min(1).nullable(),
    operation_count: zCount,
    /** Bounded `"<timestamp>/<operation_id>"` refs in stream order. */
    event_refs: z.array(z.string().max(256)).max(10000),
    event_refs_truncated: z.boolean(),
  })
  .strict();
export type ReuseAggregateProvenance = z.infer<typeof ReuseAggregateProvenanceSchema>;

export const ReuseRejectedEventsSchema = z
  .object({
    count: zCount,
    /** Exactly the bounded T-001 envelope rejection codes. */
    reasons: z
      .object({ invalid_schema: zCount, invalid_measurement: zCount })
      .strict(),
  })
  .strict();
export type ReuseRejectedEvents = z.infer<typeof ReuseRejectedEventsSchema>;

const ScopeBucketSchema = z.enum(["shared_public", "local_ephemeral", "unscoped"]);
export type ReuseScopeBucket = z.infer<typeof ScopeBucketSchema>;

export const ReuseScopeTotalsEntrySchema = z
  .object({
    sharing_scope: ScopeBucketSchema,
    event_count: zCount,
    metrics: ReuseMetricMatrixSchema,
  })
  .strict();
export type ReuseScopeTotalsEntry = z.infer<typeof ReuseScopeTotalsEntrySchema>;

export const ReuseTenantScopeEntrySchema = z
  .object({
    tenant_id: z.string().max(128).nullable(),
    event_count: zCount,
    metrics: ReuseMetricMatrixSchema,
    reason_tallies: ReuseReasonTalliesSchema,
  })
  .strict();
export type ReuseTenantScopeEntry = z.infer<typeof ReuseTenantScopeEntrySchema>;

export const ReuseAttributionEntrySchema = z
  .object({
    source_authority_id: z.string().max(128).nullable(),
    sharing_scope: ReuseSharingScopeSchema.nullable(),
    ecosystem: ReuseEcosystemSchema.nullable(),
    locality_node_id: z.string().max(128).nullable(),
    event_count: zCount,
    origin_artifact_body_bytes: ReuseMetricCellSchema,
    shared_served_bytes: ReuseMetricCellSchema,
    native_observed_bytes: ReuseMetricCellSchema,
  })
  .strict();
export type ReuseAttributionEntry = z.infer<typeof ReuseAttributionEntrySchema>;

export const ReuseAttributionsSchema = z
  .object({
    entries: z.array(ReuseAttributionEntrySchema).max(5000),
    entries_truncated: z.boolean(),
  })
  .strict();
export type ReuseAttributions = z.infer<typeof ReuseAttributionsSchema>;

export const ReuseEvictionAccountingSchema = z
  .object({
    /** Bytes reclaimed by eviction (|delta| of measured evict events). */
    evicted_bytes_total: zBytes,
    evicted_measurement_quality: MeasurementQualitySchema,
    evicted_contributing_event_count: zCount,
    evicted_measured_event_count: zCount,
    /** Origin body bytes fetched again after eviction (measured refetch events). */
    refetched_origin_bytes_total: zBytes,
    refetched_measurement_quality: MeasurementQualitySchema,
    refetched_contributing_event_count: zCount,
    refetched_measured_event_count: zCount,
    /** evicted − refetched: reuse savings never overstated; negative surfaces. */
    net_eviction_savings_bytes: zBytes,
  })
  .strict();
export type ReuseEvictionAccounting = z.infer<typeof ReuseEvictionAccountingSchema>;

/** Schema bound on tenant_scopes entries; construction truncates to match (deterministic cut, flagged). */
const MAX_TENANT_SCOPE_ENTRIES = 10000;

export const ReuseJourneyAggregateSchema = z
  .object({
    contract_version: z.literal(REUSE_TELEMETRY_AGGREGATE_VERSION),
    accepted_event_count: zCount,
    rejected_events: ReuseRejectedEventsSchema,
    provenance: ReuseAggregateProvenanceSchema,
    /** Cross-tenant totals: never includes tenant-scoped (private) events. */
    totals: ReuseMetricMatrixSchema,
    /** Cross-tenant reason tallies: never includes tenant-scoped events. */
    reason_tallies: ReuseReasonTalliesSchema,
    /** Non-private scope buckets (tenant_private never appears here). */
    scope_totals: z.array(ReuseScopeTotalsEntrySchema).max(8),
    /**
     * Tenant-scoped events aggregate only here, keyed per tenant. Bounded:
     * when the stream carries more distinct tenants than the bound, the
     * deterministic cut keeps the null-tenant entry (if any) and the lowest
     * tenant ids and raises the truncation flag below (journey records stay
     * unbounded, so no tenant journey is silently dropped).
     */
    tenant_scopes: z.array(ReuseTenantScopeEntrySchema).max(MAX_TENANT_SCOPE_ENTRIES),
    /** True when tenant_scopes was cut at the schema bound. */
    tenant_scopes_truncated: z.boolean(),
    journeys: z.array(ReuseJourneyAggregateEntrySchema),
    attributions: ReuseAttributionsSchema,
    reconciliation: ReuseReconciliationSchema,
    eviction_accounting: ReuseEvictionAccountingSchema,
  })
  .strict();
export type ReuseJourneyAggregate = z.infer<typeof ReuseJourneyAggregateSchema>;

// ---------------------------------------------------------------------------
// Timestamp ordering
// ---------------------------------------------------------------------------

/**
 * Instant-based timestamp comparison. Plain string comparison mis-orders
 * mixed fractional-second precision within one second ("…T00:00:00.500Z"
 * sorts before "…T00:00:00Z" because "." < "Z"), so parsed instants decide;
 * string order breaks equal-instant (or, defensively, unparseable) ties to
 * keep the result deterministic.
 */
function compareTimestamps(a: string, b: string): number {
  const instantA = Date.parse(a);
  const instantB = Date.parse(b);
  if (!Number.isNaN(instantA) && !Number.isNaN(instantB) && instantA !== instantB) {
    return instantA - instantB;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Metric semantics (documented relevance + extraction rules)
// ---------------------------------------------------------------------------

interface MetricRule {
  relevant(envelope: ReuseTelemetryEventEnvelope): boolean;
  /** Measured value, or null when this event does not carry the measurement. */
  measuredValue(envelope: ReuseTelemetryEventEnvelope): number | null;
  /** Non-nullable envelope metrics observe an exact zero on an empty window. */
  zeroOnEmpty: boolean;
  /** Point-in-time metric: total comes from the latest relevant event. */
  latestSnapshot: boolean;
}

const METRIC_RULES: Record<ReuseMetricKey, MetricRule> = {
  // Non-nullable envelope field: every accepted event measures it exactly.
  // Origin-lane metric: only origin-path events attribute control bytes here
  // (native/shared/bypass/failure control overhead is not origin traffic);
  // an origin-free window measures the origin lane as an exact zero.
  origin_metadata_control_bytes: {
    relevant: (e) => e.path === "origin",
    measuredValue: (e) => e.metadata_control_bytes,
    zeroOnEmpty: true,
    latestSnapshot: false,
  },
  origin_artifact_body_bytes: {
    relevant: (e) => e.path === "origin",
    measuredValue: (e) => e.artifact_body_bytes,
    zeroOnEmpty: false,
    latestSnapshot: false,
  },
  shared_served_bytes: {
    relevant: (e) => e.path === "shared",
    measuredValue: (e) => e.shared_bytes_served,
    zeroOnEmpty: true,
    latestSnapshot: false,
  },
  native_observed_bytes: {
    relevant: (e) => e.path === "native",
    measuredValue: (e) => e.native_local_bytes_observed,
    zeroOnEmpty: false,
    latestSnapshot: false,
  },
  physical_retained_delta_bytes: {
    relevant: (e) => e.event === "reuse.admission" || e.event === "reuse.evict",
    measuredValue: (e) => e.physical_retained_delta_bytes,
    zeroOnEmpty: false,
    latestSnapshot: false,
  },
  current_measured_physical_bytes: {
    relevant: (e) => e.event === "reuse.storage_snapshot",
    measuredValue: (e) => e.current_measured_physical_bytes,
    zeroOnEmpty: false,
    latestSnapshot: true,
  },
};

function computeCell(events: readonly ReuseTelemetryEventEnvelope[], rule: MetricRule): ReuseMetricCell {
  const relevant = events.filter((event) => rule.relevant(event));
  const measured: number[] = [];
  for (const event of relevant) {
    const value = rule.measuredValue(event);
    if (value != null) measured.push(value);
  }
  const quality =
    relevant.length === 0
      ? rule.zeroOnEmpty
        ? "exact"
        : "not_measured"
      : weakestQualityOver(
          relevant.map((event) => event.measurement_quality),
          "exact",
        );

  if (rule.latestSnapshot) {
    // "Current" physical bytes are the latest snapshot's measurement, not a
    // sum. "Latest" is by instant (not array position), so mixed fractional
    // precision cannot mis-pick the snapshot.
    let latest: ReuseTelemetryEventEnvelope | undefined;
    for (const event of relevant) {
      if (latest == null || compareTimestamps(event.timestamp, latest.timestamp) > 0) latest = event;
    }
    const total = latest != null ? rule.measuredValue(latest) : null;
    return {
      measurement_quality: quality,
      total_bytes: total,
      measured_contribution_bytes: total ?? 0,
      contributing_event_count: relevant.length,
      measured_event_count: measured.length,
    };
  }
  if (relevant.length === 0) {
    return {
      measurement_quality: quality,
      total_bytes: rule.zeroOnEmpty ? 0 : null,
      measured_contribution_bytes: 0,
      contributing_event_count: 0,
      measured_event_count: 0,
    };
  }
  const contribution = measured.reduce((sum, value) => sum + value, 0);
  const complete = measured.length === relevant.length;
  return {
    measurement_quality: quality,
    // A partially measured window never fabricates a total.
    total_bytes: complete ? contribution : null,
    measured_contribution_bytes: contribution,
    contributing_event_count: relevant.length,
    measured_event_count: measured.length,
  };
}

function computeMatrix(events: readonly ReuseTelemetryEventEnvelope[]): ReuseMetricMatrix {
  return {
    origin_metadata_control_bytes: computeCell(events, METRIC_RULES.origin_metadata_control_bytes),
    origin_artifact_body_bytes: computeCell(events, METRIC_RULES.origin_artifact_body_bytes),
    shared_served_bytes: computeCell(events, METRIC_RULES.shared_served_bytes),
    native_observed_bytes: computeCell(events, METRIC_RULES.native_observed_bytes),
    physical_retained_delta_bytes: computeCell(events, METRIC_RULES.physical_retained_delta_bytes),
    current_measured_physical_bytes: computeCell(events, METRIC_RULES.current_measured_physical_bytes),
  };
}

// ---------------------------------------------------------------------------
// Tallies and per-path counts
// ---------------------------------------------------------------------------

function zeroVerdictTally(): ReuseVerdictTally {
  return {
    native_hit: 0,
    shared_lookup_hit: 0,
    shared_lookup_miss: 0,
    origin_only: 0,
    bypass: 0,
    reject: 0,
    failure: 0,
  };
}

function zeroReasonTally(): ReuseReasonTally {
  return {
    native_hit: 0,
    shared_object_available: 0,
    shared_object_missing: 0,
    shared_object_unavailable: 0,
    reuse_policy_not_eligible: 0,
    reuse_disabled: 0,
    no_safe_shared_source: 0,
    budget_not_permitted: 0,
    mutable_reference_requires_resolution: 0,
    integrity_mismatch: 0,
    scope_not_authorized: 0,
    unsafe_source: 0,
    origin_denied: 0,
    origin_unavailable: 0,
    auth_failure: 0,
    resolution_failed: 0,
  };
}

function zeroEvictionReasonTally(): ReuseEvictionReasonTally {
  return { storage_quota: 0, storage_pressure: 0, ttl_expired: 0, manual_policy: 0, tenant_policy: 0 };
}

function zeroTallies(): ReuseReasonTallies {
  return { verdict: zeroVerdictTally(), reason_code: zeroReasonTally(), eviction_reason: zeroEvictionReasonTally() };
}

function tallyInto(tallies: ReuseReasonTallies, envelope: ReuseTelemetryEventEnvelope): void {
  tallies.verdict[envelope.verdict] += 1;
  if (envelope.reason_code != null) tallies.reason_code[envelope.reason_code] += 1;
  if (envelope.eviction_reason != null) tallies.eviction_reason[envelope.eviction_reason] += 1;
}

function emptyPathCounts(): ReuseJourneyAggregateEntry["path_event_counts"] {
  return { native: 0, shared: 0, origin: 0, bypass: 0, failure: 0 };
}

// ---------------------------------------------------------------------------
// Reconciliation (§9.6 accounting identity, explicit — never clamped)
// ---------------------------------------------------------------------------

interface CompleteSum {
  value: number;
  complete: boolean;
}

function sumMeasured(
  events: readonly ReuseTelemetryEventEnvelope[],
  predicate: (envelope: ReuseTelemetryEventEnvelope) => boolean,
  extract: (envelope: ReuseTelemetryEventEnvelope) => number | null,
): CompleteSum {
  let value = 0;
  let complete = true;
  for (const event of events) {
    if (!predicate(event)) continue;
    const measured = extract(event);
    if (measured == null) complete = false;
    else value += measured;
  }
  return { value, complete };
}

/**
 * Events that actually deliver artifact bytes to a consumer. The delivery
 * reconciliation identity below is defined ONLY over this set. Non-delivery
 * events — admission, evict, storage_snapshot, bypass, lookup/decision events
 * and reject/failure events — carry accounting that belongs to the metric
 * matrix, eviction accounting and reason tallies instead, never to the
 * served-byte identity.
 */
const DELIVERY_EVENT_TYPES: ReadonlySet<ReuseTelemetryEventEnvelope["event"]> = new Set([
  "reuse.origin_fetch",
  "reuse.shared_serve",
  "reuse.native_observed",
  "reuse.refetch_after_eviction",
] as const);

function isDeliveryEvent(envelope: ReuseTelemetryEventEnvelope): boolean {
  return DELIVERY_EVENT_TYPES.has(envelope.event);
}

/**
 * Accounting identity per journey (L2 §12.3 tuple), computed only over
 * DELIVERY events:
 *
 *   expected served bytes = Σ origin-lane delivery artifact_body_bytes
 *                         + Σ shared-lane delivery shared_bytes_served
 *                         + Σ native-lane delivery native_local_bytes_observed
 *   observed served bytes = Σ delivered body bytes per delivery event
 *                         (artifact_body_bytes; native_local_bytes_observed
 *                          on the native lane)
 *
 * Non-delivery events are deliberately outside the identity: an evict event's
 * body size is the object's size on disk, not a delivery; a bypass fetch is
 * accounted on the bypass lane, not in the reuse served-byte identity; a
 * failure delivers nothing by definition; admission/snapshot events carry
 * physical-lane numbers, not served bytes. Summing their body bytes (or
 * letting their null bodies poison the sum) would fabricate spurious
 * byte_identity_mismatch findings or push whole journeys into
 * not_computable. An unmeasured delivery component makes the identity
 * explicitly not_computable; a computable mismatch surfaces as a finding,
 * never a silent clamp.
 */
function reconcileJourney(events: readonly ReuseTelemetryEventEnvelope[]): ReuseJourneyReconciliation {
  const deliveries = events.filter(isDeliveryEvent);
  const origin = sumMeasured(deliveries, (e) => e.path === "origin", (e) => e.artifact_body_bytes);
  const shared = sumMeasured(deliveries, (e) => e.path === "shared", (e) => e.shared_bytes_served);
  const native = sumMeasured(deliveries, (e) => e.path === "native", (e) => e.native_local_bytes_observed);
  const expected = origin.complete && shared.complete && native.complete
    ? origin.value + shared.value + native.value
    : null;

  let observedSum = 0;
  let observedComplete = true;
  for (const event of deliveries) {
    const delivered = event.path === "native" ? event.native_local_bytes_observed : event.artifact_body_bytes;
    if (delivered == null) observedComplete = false;
    else observedSum += delivered;
  }
  const observed = observedComplete ? observedSum : null;

  const quality = weakestQualityOver(
    deliveries.map((event) => event.measurement_quality),
    "exact",
  );

  if (expected == null || observed == null) {
    return {
      status: "not_computable",
      expected_served_bytes: null,
      observed_served_bytes: null,
      delta_bytes: null,
      measurement_quality: quality,
    };
  }
  const delta = expected - observed;
  return {
    status: delta === 0 ? "reconciled" : "mismatch",
    expected_served_bytes: expected,
    observed_served_bytes: observed,
    delta_bytes: delta,
    measurement_quality: quality,
  };
}

// ---------------------------------------------------------------------------
// Redaction helpers
// ---------------------------------------------------------------------------

/**
 * Deterministic opaque tenant pseudonym. The raw tenant id never survives
 * redaction; equal tenants map to equal pseudonyms, distinct tenants differ.
 *
 * Reversibility note (T-008 review finding 4, documented deliberately rather
 * than changed): this is an UNSALTED SHA-256 truncated to 64 bits — an
 * evidence-plane display id, not a cryptographic commitment. Low-entropy
 * tenant ids (sequential, dictionary-derived or publicly enumerable values)
 * are recoverable by offline dictionary attack against the truncated digest.
 * A keyed HMAC with a deployment-configured pepper would remove offline
 * reversibility; wiring such a pepper through is deferred to T-010 (which
 * owns persistence/wiring and deployment configuration). Until then,
 * consumers must treat pseudonyms as linkability/grouping ids only, never as
 * secrets or access-control material.
 */
export function tenantPseudonym(tenantId: string): string {
  return `tenant-${sha256Hex(`reuse-telemetry:tenant:${tenantId}`).slice(0, 16)}`;
}

/**
 * Bounded configured-identifier check (same shape as the T-001 authority id).
 * Fails closed: credential/query/whitespace-carrying values return null and
 * are never stripped into a "clean" looking id.
 */
export function sanitizeSourceAuthorityId(authorityId: string): string | null {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(authorityId) ? authorityId : null;
}

export interface ReuseAggregateRedactionMappers {
  mapTenantId?: (tenantId: string) => string | null;
  mapSourceAuthorityId?: (authorityId: string) => string | null;
}

/** Returns a redacted copy: opaque tenant ids and sanitized authority ids. */
export function redactReuseJourneyAggregate(
  aggregate: ReuseJourneyAggregate,
  mappers: ReuseAggregateRedactionMappers = {},
): ReuseJourneyAggregate {
  const mapTenantId = mappers.mapTenantId ?? ((tenantId: string) => tenantPseudonym(tenantId));
  const mapSourceAuthorityId = mappers.mapSourceAuthorityId ?? ((id: string) => sanitizeSourceAuthorityId(id));
  const redacted = structuredClone(aggregate);
  for (const journey of redacted.journeys) {
    if (journey.tenant_id != null) journey.tenant_id = mapTenantId(journey.tenant_id);
    if (journey.source_authority_id != null) {
      journey.source_authority_id = mapSourceAuthorityId(journey.source_authority_id);
    }
  }
  for (const scope of redacted.tenant_scopes) {
    if (scope.tenant_id != null) scope.tenant_id = mapTenantId(scope.tenant_id);
  }
  for (const entry of redacted.attributions.entries) {
    if (entry.source_authority_id != null) {
      entry.source_authority_id = mapSourceAuthorityId(entry.source_authority_id);
    }
  }
  return ReuseJourneyAggregateSchema.parse(redacted);
}

const CREDENTIAL_MARKERS = ["authorization", "bearer ", "password", "secret", "token="] as const;

/**
 * Defense-in-depth scan of an aggregate (or any JSON-ish value): asserts no
 * URL/userinfo/query-secret material and no credential markers survive in any
 * string field. Throws listing the offending path.
 */
export function assertAggregateRedactionSafety(value: unknown): void {
  assertStringsSafe(value, "$", new Set<object>());
}

function assertStringsSafe(node: unknown, path: string, seen: Set<object>): void {
  if (typeof node === "string") {
    if (node.includes("://") || node.includes("?") || node.includes("@") || /\s/.test(node)) {
      throw new Error(`redaction-unsafe string at ${path}: URL, userinfo or query material present`);
    }
    const lowered = node.toLowerCase();
    for (const marker of CREDENTIAL_MARKERS) {
      if (lowered.includes(marker)) {
        throw new Error(`redaction-unsafe string at ${path}: credential marker "${marker.trim()}" present`);
      }
    }
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => assertStringsSafe(item, `${path}[${index}]`, seen));
    return;
  }
  if (node !== null && typeof node === "object") {
    if (seen.has(node)) return;
    seen.add(node);
    for (const [key, child] of Object.entries(node)) assertStringsSafe(child, `${path}.${key}`, seen);
  }
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

function isTenantScoped(envelope: ReuseTelemetryEventEnvelope): boolean {
  return envelope.tenant_id != null || envelope.sharing_scope === "tenant_private";
}

function scopeBucket(envelope: ReuseTelemetryEventEnvelope): ReuseScopeBucket {
  if (envelope.sharing_scope === "shared_public") return "shared_public";
  if (envelope.sharing_scope === "local_ephemeral") return "local_ephemeral";
  // tenant_private never reaches here (isTenantScoped filter upstream).
  return "unscoped";
}

interface JourneyIdentity {
  tenant_id: string | null;
  sharing_scope: ReuseJourneyAggregateEntry["sharing_scope"];
  source_authority_id: string | null;
}

interface JourneyAccumulator {
  operationId: string;
  events: ReuseTelemetryEventEnvelope[];
  identity: JourneyIdentity;
  ecosystem: ReuseJourneyAggregateEntry["ecosystem"];
  objectKind: ReuseJourneyAggregateEntry["object_kind"];
  identityFingerprint: string | null;
  localityNodeId: string | null;
  localityAgentIncarnationId: string | null;
  identityConflicted: boolean;
}

function identityOf(envelope: ReuseTelemetryEventEnvelope): JourneyIdentity {
  return {
    tenant_id: envelope.tenant_id,
    sharing_scope: envelope.sharing_scope,
    source_authority_id:
      envelope.source_authority_id == null
        ? null
        : sanitizeSourceAuthorityId(envelope.source_authority_id),
  };
}

function identityDiffers(identity: JourneyIdentity, envelope: ReuseTelemetryEventEnvelope): boolean {
  const other = identityOf(envelope);
  return (
    identity.tenant_id !== other.tenant_id ||
    identity.sharing_scope !== other.sharing_scope ||
    identity.source_authority_id !== other.source_authority_id
  );
}

function boundedEventRefs(
  events: readonly ReuseTelemetryEventEnvelope[],
  maxRefs: number,
): { refs: string[]; truncated: boolean } {
  const total = events.length;
  const refs = events.slice(0, maxRefs).map((event) => `${event.timestamp}/${event.operation_id}`);
  return { refs, truncated: total > refs.length };
}

function buildJourney(acc: JourneyAccumulator, maxRefs: number): ReuseJourneyAggregateEntry {
  const events = acc.events;
  const first = events[0];
  const last = events[events.length - 1];
  if (first == null || last == null) throw new Error("journey accumulator must hold at least one event");
  const pathEventCounts = emptyPathCounts();
  const tallies = zeroTallies();
  for (const event of events) {
    pathEventCounts[event.path] += 1;
    tallyInto(tallies, event);
  }
  const refs = boundedEventRefs(events, maxRefs);
  return {
    operation_id: acc.operationId,
    tenant_id: acc.identity.tenant_id,
    sharing_scope: acc.identity.sharing_scope,
    ecosystem: acc.ecosystem,
    object_kind: acc.objectKind,
    identity_fingerprint: acc.identityFingerprint,
    source_authority_id: acc.identity.source_authority_id,
    locality: {
      node_id: acc.localityNodeId,
      agent_incarnation_id: acc.localityAgentIncarnationId,
    },
    event_count: events.length,
    first_event_timestamp: first.timestamp,
    last_event_timestamp: last.timestamp,
    path_event_counts: pathEventCounts,
    verdict_tallies: tallies.verdict,
    reason_tallies: tallies,
    metrics: computeMatrix(events),
    reconciliation: reconcileJourney(events),
    event_refs: refs.refs,
    event_refs_truncated: refs.truncated,
  };
}

/**
 * Aggregate a producer event stream into a strict-schema journey aggregate.
 * Malformed entries (anything failing the T-001 envelope validation) are
 * counted in `rejected_events` with the bounded T-001 rejection code and are
 * never thrown nor silently dropped. Pure: no I/O of any kind.
 */
export function aggregateReuseEvents(
  events: readonly ReuseTelemetryEventEnvelope[],
  options?: AggregateReuseEventsOptions,
): ReuseJourneyAggregate {
  const opts = AggregateReuseEventsOptionsSchema.parse(options ?? {});

  const rejected: ReuseRejectedEvents = {
    count: 0,
    reasons: { invalid_schema: 0, invalid_measurement: 0 },
  };
  const accepted: ReuseTelemetryEventEnvelope[] = [];
  for (const entry of events) {
    const outcome = validateReuseTelemetryEventEnvelope(entry);
    if (outcome.ok) accepted.push(outcome.envelope);
    else {
      rejected.count += 1;
      rejected.reasons[outcome.code] += 1;
    }
  }

  // Deterministic order: timestamp ascending by instant (mixed fractional
  // precision must not mis-order within a second), input order as tie-break.
  const ordered = accepted
    .map((envelope, index) => ({ envelope, index }))
    .sort((a, b) => {
      const byInstant = compareTimestamps(a.envelope.timestamp, b.envelope.timestamp);
      if (byInstant !== 0) return byInstant;
      return a.index - b.index;
    })
    .map((entry) => entry.envelope);

  const publicEvents = ordered.filter((event) => !isTenantScoped(event));
  const privateEvents = ordered.filter((event) => isTenantScoped(event));

  // --- journeys (all events, private included; tenant isolation per record) ---
  const journeyMap = new Map<string, JourneyAccumulator>();
  for (const event of ordered) {
    let acc = journeyMap.get(event.operation_id);
    if (acc == null) {
      acc = {
        operationId: event.operation_id,
        events: [],
        identity: identityOf(event),
        ecosystem: event.ecosystem,
        objectKind: event.object_kind,
        identityFingerprint: event.identity_fingerprint,
        localityNodeId: event.locality?.node_id ?? null,
        localityAgentIncarnationId: event.locality?.agent_incarnation_id ?? null,
        identityConflicted: false,
      };
      journeyMap.set(event.operation_id, acc);
    } else if (identityDiffers(acc.identity, event)) {
      acc.identityConflicted = true;
    }
    acc.events.push(event);
  }
  const journeys = [...journeyMap.values()]
    .map((acc) => buildJourney(acc, opts.maxProvenanceEventRefs))
    .sort((a, b) => {
      const byInstant = compareTimestamps(a.first_event_timestamp, b.first_event_timestamp);
      if (byInstant !== 0) return byInstant;
      return a.operation_id < b.operation_id ? -1 : 1;
    });

  // --- cross-tenant totals / tallies / scope buckets (public events only) ---
  const totals = computeMatrix(publicEvents);
  const crossTenantTallies = zeroTallies();
  for (const event of publicEvents) tallyInto(crossTenantTallies, event);

  const scopeTotals: ReuseScopeTotalsEntry[] = [];
  for (const bucket of ["shared_public", "local_ephemeral", "unscoped"] as const) {
    const bucketEvents = publicEvents.filter((event) => scopeBucket(event) === bucket);
    if (bucketEvents.length === 0) continue;
    scopeTotals.push({ sharing_scope: bucket, event_count: bucketEvents.length, metrics: computeMatrix(bucketEvents) });
  }

  // --- tenant scopes (private events only, keyed per tenant) ---
  const tenantGroups = new Map<string | null, ReuseTelemetryEventEnvelope[]>();
  for (const event of privateEvents) {
    const group = tenantGroups.get(event.tenant_id);
    if (group != null) group.push(event);
    else tenantGroups.set(event.tenant_id, [event]);
  }
  const tenantScopes: ReuseTenantScopeEntry[] = [...tenantGroups.entries()].map(([tenantId, groupEvents]) => {
    const tallies = zeroTallies();
    for (const event of groupEvents) tallyInto(tallies, event);
    return { tenant_id: tenantId, event_count: groupEvents.length, metrics: computeMatrix(groupEvents), reason_tallies: tallies };
  });
  tenantScopes.sort((a, b) => {
    if (a.tenant_id === b.tenant_id) return 0;
    if (a.tenant_id == null) return -1;
    if (b.tenant_id == null) return 1;
    return a.tenant_id < b.tenant_id ? -1 : 1;
  });
  // Schema-bound truncation with an explicit flag (mirrors attributions): a
  // >10k-tenant stream must not throw at self-parse, and the cut must say so.
  const tenantScopesTruncated = tenantScopes.length > MAX_TENANT_SCOPE_ENTRIES;
  const tenantScopesBounded = tenantScopes.slice(0, MAX_TENANT_SCOPE_ENTRIES);

  // --- attributions (public events only; sanitized authority ids) ---
  const attributionGroups = new Map<string, ReuseTelemetryEventEnvelope[]>();
  for (const event of publicEvents) {
    const authorityId = event.source_authority_id == null ? null : sanitizeSourceAuthorityId(event.source_authority_id);
    const key = [
      authorityId ?? "",
      event.sharing_scope ?? "",
      event.ecosystem ?? "",
      event.locality?.node_id ?? "",
    ].join("\u0000");
    const group = attributionGroups.get(key);
    if (group != null) group.push(event);
    else attributionGroups.set(key, [event]);
  }
  const attributionEntries: ReuseAttributionEntry[] = [...attributionGroups.values()].map((groupEvents) => {
    const first = groupEvents[0];
    if (first == null) throw new Error("attribution group must hold at least one event");
    const authorityId = first.source_authority_id == null ? null : sanitizeSourceAuthorityId(first.source_authority_id);
    return {
      source_authority_id: authorityId,
      sharing_scope: first.sharing_scope,
      ecosystem: first.ecosystem,
      locality_node_id: first.locality?.node_id ?? null,
      event_count: groupEvents.length,
      origin_artifact_body_bytes: computeCell(groupEvents, METRIC_RULES.origin_artifact_body_bytes),
      shared_served_bytes: computeCell(groupEvents, METRIC_RULES.shared_served_bytes),
      native_observed_bytes: computeCell(groupEvents, METRIC_RULES.native_observed_bytes),
    };
  });
  attributionEntries.sort((a, b) =>
    [
      a.source_authority_id ?? "",
      a.sharing_scope ?? "",
      a.ecosystem ?? "",
      a.locality_node_id ?? "",
    ].join("\u0000") <
    [
      b.source_authority_id ?? "",
      b.sharing_scope ?? "",
      b.ecosystem ?? "",
      b.locality_node_id ?? "",
    ].join("\u0000")
      ? -1
      : 1,
  );
  const attributionsTruncated = attributionEntries.length > opts.maxAttributionEntries;
  const attributionEntriesBounded = attributionEntries.slice(0, opts.maxAttributionEntries);

  // --- reconciliation across journeys (explicit, never clamped) ---
  function journeyIsPrivate(journey: ReuseJourneyAggregateEntry): boolean {
    return journey.tenant_id != null || journey.sharing_scope === "tenant_private";
  }
  const computablePublic = journeys.filter(
    (journey) => !journeyIsPrivate(journey) && journey.reconciliation.status !== "not_computable",
  );
  const expectedTotal = computablePublic.reduce((sum, journey) => sum + (journey.reconciliation.expected_served_bytes ?? 0), 0);
  const observedTotal = computablePublic.reduce((sum, journey) => sum + (journey.reconciliation.observed_served_bytes ?? 0), 0);
  const mismatchedCount = journeys.filter((journey) => journey.reconciliation.status === "mismatch").length;
  const notComputableCount = journeys.filter((journey) => journey.reconciliation.status === "not_computable").length;

  const candidateFindings: ReuseReconciliationFinding[] = [];
  for (const journey of journeys) {
    if (journey.reconciliation.status === "mismatch") {
      candidateFindings.push({
        operation_id: journey.operation_id,
        finding: "byte_identity_mismatch",
        expected_bytes: journey.reconciliation.expected_served_bytes,
        observed_bytes: journey.reconciliation.observed_served_bytes,
        delta_bytes: journey.reconciliation.delta_bytes,
      });
    }
    const acc = journeyMap.get(journey.operation_id);
    if (acc?.identityConflicted === true) {
      candidateFindings.push({
        operation_id: journey.operation_id,
        finding: "journey_identity_conflict",
        expected_bytes: null,
        observed_bytes: null,
        delta_bytes: null,
      });
    }
  }

  // --- eviction / refetch accounting (physical storage lane, all events) ---
  const evictEvents = ordered.filter((event) => event.event === "reuse.evict");
  const evictedCell = computeCell(evictEvents, {
    relevant: () => true,
    measuredValue: (event) =>
      event.physical_retained_delta_bytes == null ? null : -event.physical_retained_delta_bytes,
    zeroOnEmpty: false,
    latestSnapshot: false,
  });
  const refetchEvents = ordered.filter((event) => event.event === "reuse.refetch_after_eviction");
  const refetchedCell = computeCell(refetchEvents, {
    relevant: () => true,
    measuredValue: (event) => event.artifact_body_bytes,
    zeroOnEmpty: false,
    latestSnapshot: false,
  });
  const netEvictionSavings =
    evictedCell.total_bytes != null && refetchedCell.total_bytes != null
      ? evictedCell.total_bytes - refetchedCell.total_bytes
      : null;
  if (netEvictionSavings != null && netEvictionSavings < 0) {
    candidateFindings.push({
      operation_id: null,
      finding: "negative_savings",
      expected_bytes: evictedCell.total_bytes,
      observed_bytes: refetchedCell.total_bytes,
      delta_bytes: netEvictionSavings,
    });
  }

  const findingsTruncated = candidateFindings.length > opts.maxReconciliationFindings;
  const findings = candidateFindings.slice(0, opts.maxReconciliationFindings);

  // Aggregate reconciliation describes the public plane. A stream with no
  // computable public journey (e.g. a tenants-only stream) reports
  // not_computable with null totals — never a vacuous reconciled 0/0. And
  // whenever at least one computable public journey exists, its totals are
  // kept alongside the explicit not_computable_journey_count, so a single
  // unmeasurable journey cannot null the aggregate's computable-subset totals.
  const status: ReuseReconciliation["status"] =
    computablePublic.length === 0
      ? journeys.length === 0
        ? "no_events"
        : "not_computable"
      : mismatchedCount > 0
        ? "mismatch"
        : notComputableCount > 0
          ? "not_computable"
          : "reconciled";
  const hasComputableTotals = computablePublic.length > 0;

  const provenanceRefs = boundedEventRefs(ordered, opts.maxProvenanceEventRefs);

  const aggregate: ReuseJourneyAggregate = {
    contract_version: REUSE_TELEMETRY_AGGREGATE_VERSION,
    accepted_event_count: ordered.length,
    rejected_events: rejected,
    provenance: {
      first_event_timestamp: ordered.length > 0 ? (ordered[0]?.timestamp ?? null) : null,
      last_event_timestamp: ordered.length > 0 ? (ordered[ordered.length - 1]?.timestamp ?? null) : null,
      operation_count: journeyMap.size,
      event_refs: provenanceRefs.refs,
      event_refs_truncated: provenanceRefs.truncated,
    },
    totals,
    reason_tallies: crossTenantTallies,
    scope_totals: scopeTotals,
    tenant_scopes: tenantScopesBounded,
    tenant_scopes_truncated: tenantScopesTruncated,
    journeys,
    attributions: {
      entries: attributionEntriesBounded,
      entries_truncated: attributionsTruncated,
    },
    reconciliation: {
      status,
      expected_served_bytes: hasComputableTotals ? expectedTotal : null,
      observed_served_bytes: hasComputableTotals ? observedTotal : null,
      delta_bytes: hasComputableTotals ? expectedTotal - observedTotal : null,
      measurement_quality: weakestQualityOver(
        computablePublic.map((journey) => journey.reconciliation.measurement_quality),
        "not_measured",
      ),
      mismatched_journey_count: mismatchedCount,
      not_computable_journey_count: notComputableCount,
      findings,
      findings_truncated: findingsTruncated,
    },
    eviction_accounting: {
      evicted_bytes_total: evictedCell.total_bytes,
      evicted_measurement_quality: evictedCell.measurement_quality,
      evicted_contributing_event_count: evictedCell.contributing_event_count,
      evicted_measured_event_count: evictedCell.measured_event_count,
      refetched_origin_bytes_total: refetchedCell.total_bytes,
      refetched_measurement_quality: refetchedCell.measurement_quality,
      refetched_contributing_event_count: refetchedCell.contributing_event_count,
      refetched_measured_event_count: refetchedCell.measured_event_count,
      net_eviction_savings_bytes: netEvictionSavings,
    },
  };

  // Self-check: the produced aggregate must satisfy its own strict schema.
  return ReuseJourneyAggregateSchema.parse(aggregate);
}

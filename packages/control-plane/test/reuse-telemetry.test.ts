/**
 * T-008 (#176) resource-efficiency telemetry aggregation tests.
 * Oracle ids T008-* map 1:1 to the Execution Pack §1 minimum deterministic set
 * (plus T008-REJECT-01 for the §4 malformed-event rule).
 *
 * Fixtures are built strictly through the T-001 envelope validator
 * (validateReuseTelemetryEventEnvelope) — the event schema stays T-001-owned;
 * this suite only consumes it verbatim.
 */
import { describe, expect, it } from "vitest";
import {
  RESOURCE_REUSE_CONTRACT_VERSION,
  validateReuseTelemetryEventEnvelope,
  type ReuseTelemetryEventEnvelope,
} from "@ecf/contracts";
import {
  aggregateReuseEvents,
  assertAggregateRedactionSafety,
  redactReuseJourneyAggregate,
  ReuseJourneyAggregateSchema,
  sanitizeSourceAuthorityId,
  tenantPseudonym,
} from "../src/reuse-telemetry.ts";

const FINGERPRINT = "ef".repeat(32);

function must<T>(value: T | null | undefined, what: string): T {
  if (value == null) throw new Error(`expected a value for ${what}`);
  return value;
}

// ---------------------------------------------------------------------------
// Fixtures — T-001 envelope constructor only
// ---------------------------------------------------------------------------

function ev(overrides: Partial<ReuseTelemetryEventEnvelope> = {}): ReuseTelemetryEventEnvelope {
  const candidate: ReuseTelemetryEventEnvelope = {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    event: "reuse.origin_fetch",
    timestamp: "2026-10-04T00:00:10Z",
    operation_id: "op-1",
    workload_id: "wl-1",
    tenant_id: null,
    ecosystem: "oci",
    object_kind: "oci_blob",
    identity_fingerprint: FINGERPRINT,
    source_authority_id: "registry-1",
    sharing_scope: "shared_public",
    locality: { node_id: "node-a", agent_incarnation_id: "agent-1" },
    path: "origin",
    verdict: "origin_only",
    reason_code: "no_safe_shared_source",
    eviction_reason: null,
    metadata_control_bytes: 512,
    artifact_body_bytes: 1000,
    shared_bytes_served: 0,
    native_local_bytes_observed: null,
    physical_retained_delta_bytes: null,
    current_measured_physical_bytes: null,
    network_destination_category: "public_origin",
    budget_verdict: "not_evaluated",
    measurement_quality: "exact",
    ...overrides,
  };
  const outcome = validateReuseTelemetryEventEnvelope(candidate);
  if (!outcome.ok) throw new Error(`fixture envelope invalid: ${outcome.reason}`);
  return outcome.envelope;
}

function originFetch(overrides: Partial<ReuseTelemetryEventEnvelope> = {}): ReuseTelemetryEventEnvelope {
  return ev({ event: "reuse.origin_fetch", path: "origin", ...overrides });
}

function sharedServe(overrides: Partial<ReuseTelemetryEventEnvelope> = {}): ReuseTelemetryEventEnvelope {
  return ev({
    event: "reuse.shared_serve",
    path: "shared",
    verdict: "shared_lookup_hit",
    reason_code: "shared_object_available",
    shared_bytes_served: 3000,
    artifact_body_bytes: 3000,
    ...overrides,
  });
}

function nativeObserved(overrides: Partial<ReuseTelemetryEventEnvelope> = {}): ReuseTelemetryEventEnvelope {
  return ev({
    event: "reuse.native_observed",
    path: "native",
    verdict: "native_hit",
    reason_code: "native_hit",
    artifact_body_bytes: 800,
    native_local_bytes_observed: 800,
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Oracle set
// ---------------------------------------------------------------------------

describe("T-008 reuse telemetry aggregation", () => {
  it("T008-AGG-01: origin metadata/control bytes and origin artifact-body bytes remain distinct totals", () => {
    const aggregate = aggregateReuseEvents([
      originFetch({ operation_id: "op-crit", metadata_control_bytes: 512, artifact_body_bytes: 1000 }),
      originFetch({ operation_id: "op-crit", timestamp: "2026-10-04T00:00:20Z", metadata_control_bytes: 256, artifact_body_bytes: 1500 }),
    ]);
    expect(aggregate.accepted_event_count).toBe(2);
    expect(aggregate.totals.origin_metadata_control_bytes.total_bytes).toBe(768);
    expect(aggregate.totals.origin_artifact_body_bytes.total_bytes).toBe(2500);
    expect(aggregate.totals.origin_metadata_control_bytes.total_bytes)
      .not.toBe(aggregate.totals.origin_artifact_body_bytes.total_bytes);
    const journey = must(aggregate.journeys.find((j) => j.operation_id === "op-crit"), "op-crit journey");
    expect(journey.metrics.origin_metadata_control_bytes.total_bytes).toBe(768);
    expect(journey.metrics.origin_artifact_body_bytes.total_bytes).toBe(2500);
  });

  it("T008-AGG-02: shared served bytes and native/local reused bytes aggregate separately, nullable when unobserved", () => {
    const aggregate = aggregateReuseEvents([
      sharedServe({ operation_id: "op-s", shared_bytes_served: 3000, artifact_body_bytes: 3000 }),
      nativeObserved({ operation_id: "op-t", timestamp: "2026-10-04T00:00:20Z" }),
    ]);
    const journeyS = must(aggregate.journeys.find((j) => j.operation_id === "op-s"), "op-s journey");
    const journeyT = must(aggregate.journeys.find((j) => j.operation_id === "op-t"), "op-t journey");
    // Shared journey observed no native bytes: null with not_measured, never zero.
    expect(journeyS.metrics.shared_served_bytes.total_bytes).toBe(3000);
    expect(journeyS.metrics.native_observed_bytes.total_bytes).toBeNull();
    expect(journeyS.metrics.native_observed_bytes.measurement_quality).toBe("not_measured");
    expect(journeyT.metrics.native_observed_bytes.total_bytes).toBe(800);
    // Journey-level separation holds; top-level totals aggregate both.
    expect(aggregate.totals.shared_served_bytes.total_bytes).toBe(3000);
    expect(aggregate.totals.native_observed_bytes.total_bytes).toBe(800);
  });

  it("T008-AGG-03: physical metrics aggregate only across measured layers; unmeasured layers contribute nothing", () => {
    const aggregate = aggregateReuseEvents([
      ev({
        operation_id: "op-1",
        event: "reuse.admission",
        path: "shared",
        verdict: "shared_lookup_hit",
        reason_code: "shared_object_available",
        physical_retained_delta_bytes: 2000,
      }),
      ev({
        operation_id: "op-2",
        timestamp: "2026-10-04T00:00:20Z",
        event: "reuse.admission",
        path: "shared",
        verdict: "shared_lookup_hit",
        reason_code: "shared_object_available",
        physical_retained_delta_bytes: null,
        measurement_quality: "not_measured",
      }),
      ev({
        operation_id: "op-snap",
        timestamp: "2026-10-04T00:00:30Z",
        event: "reuse.storage_snapshot",
        path: "shared",
        verdict: "shared_lookup_hit",
        reason_code: "shared_object_available",
        current_measured_physical_bytes: 5000,
      }),
    ]);
    const deltaCell = aggregate.totals.physical_retained_delta_bytes;
    expect(deltaCell.contributing_event_count).toBe(2);
    expect(deltaCell.measured_event_count).toBe(1);
    expect(deltaCell.measured_contribution_bytes).toBe(2000);
    expect(deltaCell.total_bytes).toBeNull(); // partial measurement: no fabricated total
    expect(deltaCell.measurement_quality).toBe("not_measured");
    expect(aggregate.totals.current_measured_physical_bytes.total_bytes).toBe(5000);
    const journey1 = must(aggregate.journeys.find((j) => j.operation_id === "op-1"), "op-1 journey");
    expect(journey1.metrics.physical_retained_delta_bytes.total_bytes).toBe(2000);
    const journey2 = must(aggregate.journeys.find((j) => j.operation_id === "op-2"), "op-2 journey");
    expect(journey2.metrics.physical_retained_delta_bytes.total_bytes).toBeNull();
    expect(journey2.metrics.physical_retained_delta_bytes.measured_contribution_bytes).toBe(0);
    expect(journey2.metrics.physical_retained_delta_bytes.measurement_quality).toBe("not_measured");
  });

  it("T008-AGG-04: evicted bytes and refetched origin bytes aggregate; refetch subtracts in the savings identity", () => {
    const netPositive = aggregateReuseEvents([
      ev({
        operation_id: "op-e",
        event: "reuse.evict",
        path: "shared",
        verdict: "shared_lookup_hit",
        reason_code: "shared_object_available",
        eviction_reason: "storage_pressure",
        physical_retained_delta_bytes: -4000,
      }),
      originFetch({
        operation_id: "op-f",
        timestamp: "2026-10-04T00:00:20Z",
        event: "reuse.refetch_after_eviction",
        verdict: "origin_only",
        artifact_body_bytes: 1500,
      }),
    ]);
    expect(netPositive.eviction_accounting.evicted_bytes_total).toBe(4000);
    expect(netPositive.eviction_accounting.refetched_origin_bytes_total).toBe(1500);
    expect(netPositive.eviction_accounting.net_eviction_savings_bytes).toBe(2500);
    expect(netPositive.eviction_accounting.net_eviction_savings_bytes)
      .toBe(must(netPositive.eviction_accounting.evicted_bytes_total, "evicted")
        - must(netPositive.eviction_accounting.refetched_origin_bytes_total, "refetched"));

    // Refetch exceeding reclaim must surface as negative net savings (never clamped).
    const overstated = aggregateReuseEvents([
      ev({
        operation_id: "op-e",
        event: "reuse.evict",
        path: "shared",
        verdict: "shared_lookup_hit",
        reason_code: "shared_object_available",
        eviction_reason: "ttl_expired",
        physical_retained_delta_bytes: -2000,
      }),
      originFetch({
        operation_id: "op-f",
        timestamp: "2026-10-04T00:00:20Z",
        event: "reuse.refetch_after_eviction",
        verdict: "origin_only",
        artifact_body_bytes: 5000,
      }),
    ]);
    expect(overstated.eviction_accounting.net_eviction_savings_bytes).toBe(-3000);
    const savingsFinding = overstated.reconciliation.findings.find((f) => f.finding === "negative_savings");
    expect(savingsFinding).toBeDefined();
  });

  it("T008-AGG-05: bypass/evict/refetch/security/integrity/policy reasons tallied on the bounded T-001 vocabulary", () => {
    const aggregate = aggregateReuseEvents([
      ev({
        operation_id: "op-b",
        event: "reuse.bypass",
        path: "bypass",
        verdict: "bypass",
        reason_code: "reuse_disabled",
      }),
      ev({
        operation_id: "op-e",
        timestamp: "2026-10-04T00:00:20Z",
        event: "reuse.evict",
        path: "shared",
        verdict: "shared_lookup_hit",
        reason_code: "shared_object_available",
        eviction_reason: "ttl_expired",
      }),
      originFetch({
        operation_id: "op-f",
        timestamp: "2026-10-04T00:00:30Z",
        event: "reuse.refetch_after_eviction",
        verdict: "origin_only",
      }),
      ev({
        operation_id: "op-i",
        timestamp: "2026-10-04T00:00:40Z",
        event: "reuse.integrity_reject",
        path: "failure",
        verdict: "reject",
        reason_code: "integrity_mismatch",
        artifact_body_bytes: 0,
      }),
      ev({
        operation_id: "op-a",
        timestamp: "2026-10-04T00:00:50Z",
        event: "reuse.auth_reject",
        path: "failure",
        verdict: "failure",
        reason_code: "auth_failure",
      }),
      ev({
        operation_id: "op-p",
        timestamp: "2026-10-04T00:01:00Z",
        event: "reuse.policy_reject",
        path: "failure",
        verdict: "reject",
        reason_code: "scope_not_authorized",
      }),
    ]);
    const reasons = aggregate.reason_tallies.reason_code;
    expect(reasons.reuse_disabled).toBe(1);
    expect(reasons.integrity_mismatch).toBe(1);
    expect(reasons.auth_failure).toBe(1);
    expect(reasons.scope_not_authorized).toBe(1);
    expect(aggregate.reason_tallies.eviction_reason.ttl_expired).toBe(1);
    expect(aggregate.reason_tallies.verdict.bypass).toBe(1);
    expect(aggregate.reason_tallies.verdict.reject).toBe(2);
    expect(aggregate.reason_tallies.verdict.failure).toBe(1);
  });

  it("T008-RECON-01: accounting reconciliation surfaces mismatches explicitly instead of clamping", () => {
    const aggregate = aggregateReuseEvents([
      // Journey A reconciles: origin 1000 + shared 600 + native 400 = delivered 2000.
      originFetch({ operation_id: "op-a", artifact_body_bytes: 1000 }),
      sharedServe({ operation_id: "op-a", timestamp: "2026-10-04T00:00:20Z", shared_bytes_served: 600, artifact_body_bytes: 600 }),
      nativeObserved({ operation_id: "op-a", timestamp: "2026-10-04T00:00:30Z", native_local_bytes_observed: 400, artifact_body_bytes: 400 }),
      // Journey B mismatches: shared serve delivered body 1000 but shared_bytes_served only 300.
      originFetch({ operation_id: "op-b", timestamp: "2026-10-04T00:00:40Z", artifact_body_bytes: 1000 }),
      sharedServe({ operation_id: "op-b", timestamp: "2026-10-04T00:00:50Z", shared_bytes_served: 300, artifact_body_bytes: 1000 }),
    ]);
    const journeyA = must(aggregate.journeys.find((j) => j.operation_id === "op-a"), "op-a journey");
    const journeyB = must(aggregate.journeys.find((j) => j.operation_id === "op-b"), "op-b journey");
    expect(journeyA.reconciliation.status).toBe("reconciled");
    expect(journeyA.reconciliation.delta_bytes).toBe(0);
    expect(journeyB.reconciliation.status).toBe("mismatch");
    expect(journeyB.reconciliation.expected_served_bytes).toBe(1300);
    expect(journeyB.reconciliation.observed_served_bytes).toBe(2000);
    expect(journeyB.reconciliation.delta_bytes).toBe(-700);
    expect(aggregate.reconciliation.status).toBe("mismatch");
    expect(aggregate.reconciliation.mismatched_journey_count).toBe(1);
    expect(aggregate.reconciliation.expected_served_bytes).toBe(3300);
    expect(aggregate.reconciliation.observed_served_bytes).toBe(4000);
    expect(aggregate.reconciliation.delta_bytes).toBe(-700);
    const finding = aggregate.reconciliation.findings.find(
      (f) => f.finding === "byte_identity_mismatch" && f.operation_id === "op-b",
    );
    expect(finding).toBeDefined();
    expect(must(finding, "op-b finding").delta_bytes).toBe(-700);
  });

  it("T008-NOTMEAS-01: a journey with no native measurement reports native bytes as not_measured, never zero", () => {
    const aggregate = aggregateReuseEvents([
      sharedServe({ operation_id: "op-n", shared_bytes_served: 1200, artifact_body_bytes: 1200 }),
    ]);
    const journey = must(aggregate.journeys[0], "sole journey");
    expect(journey.metrics.native_observed_bytes.total_bytes).toBeNull();
    expect(journey.metrics.native_observed_bytes.measurement_quality).toBe("not_measured");
    expect(journey.metrics.native_observed_bytes.total_bytes).not.toBe(0);
    expect(aggregate.totals.native_observed_bytes.total_bytes).toBeNull();
    expect(aggregate.totals.native_observed_bytes.measurement_quality).toBe("not_measured");
  });

  it("T008-QUALITY-02: measurement quality propagates into cells with the weakest-contributor rule", () => {
    const aggregate = aggregateReuseEvents([
      nativeObserved({ operation_id: "op-q", measurement_quality: "exact", native_local_bytes_observed: 1000, artifact_body_bytes: 1000 }),
      nativeObserved({
        operation_id: "op-q",
        timestamp: "2026-10-04T00:00:20Z",
        measurement_quality: "estimated",
        native_local_bytes_observed: 800,
        artifact_body_bytes: 800,
      }),
      originFetch({ operation_id: "op-q", timestamp: "2026-10-04T00:00:30Z", measurement_quality: "observed", artifact_body_bytes: 500 }),
      originFetch({ operation_id: "op-q", timestamp: "2026-10-04T00:00:40Z", measurement_quality: "exact", artifact_body_bytes: 100 }),
      ev({
        operation_id: "op-q",
        timestamp: "2026-10-04T00:00:50Z",
        event: "reuse.admission",
        path: "shared",
        verdict: "shared_lookup_hit",
        reason_code: "shared_object_available",
        physical_retained_delta_bytes: null,
        measurement_quality: "not_measured",
      }),
    ]);
    const journey = must(aggregate.journeys.find((j) => j.operation_id === "op-q"), "op-q journey");
    // exact + estimated -> estimated (weakest), both measured values still summed.
    expect(journey.metrics.native_observed_bytes.measurement_quality).toBe("estimated");
    expect(journey.metrics.native_observed_bytes.total_bytes).toBe(1800);
    // exact + observed -> observed (weakest).
    expect(journey.metrics.origin_artifact_body_bytes.measurement_quality).toBe("observed");
    expect(journey.metrics.origin_artifact_body_bytes.total_bytes).toBe(600);
    // not_measured contributor -> cell quality not_measured, total stays null.
    expect(journey.metrics.physical_retained_delta_bytes.measurement_quality).toBe("not_measured");
    expect(journey.metrics.physical_retained_delta_bytes.total_bytes).toBeNull();
  });

  it("T008-REDACT-01: tenant aggregates stay isolated; private summaries never merge into cross-tenant totals", () => {
    const aggregate = aggregateReuseEvents([
      originFetch({ operation_id: "op-pa", tenant_id: "t-alpha", sharing_scope: "tenant_private", artifact_body_bytes: 1000 }),
      originFetch({
        operation_id: "op-pb",
        timestamp: "2026-10-04T00:00:20Z",
        tenant_id: "t-beta",
        sharing_scope: "tenant_private",
        artifact_body_bytes: 1000,
      }),
      originFetch({ operation_id: "op-pub", timestamp: "2026-10-04T00:00:30Z", artifact_body_bytes: 5000 }),
    ]);
    // Per-tenant buckets, isolated from each other.
    const alpha = must(aggregate.tenant_scopes.find((t) => t.tenant_id === "t-alpha"), "t-alpha scope");
    const beta = must(aggregate.tenant_scopes.find((t) => t.tenant_id === "t-beta"), "t-beta scope");
    expect(alpha.metrics.origin_artifact_body_bytes.total_bytes).toBe(1000);
    expect(beta.metrics.origin_artifact_body_bytes.total_bytes).toBe(1000);
    expect(aggregate.tenant_scopes).toHaveLength(2);
    // Cross-tenant totals carry only the public event.
    expect(aggregate.totals.origin_artifact_body_bytes.total_bytes).toBe(5000);
    expect(aggregate.scope_totals.map((s) => s.sharing_scope)).toEqual(["shared_public"]);
    expect(aggregate.scope_totals[0]?.metrics.origin_artifact_body_bytes.total_bytes).toBe(5000);

    // Redaction: tenant ids become deterministic opaque scoped ids.
    const redacted = redactReuseJourneyAggregate(aggregate);
    expect(redacted.journeys.map((j) => j.tenant_id)).toEqual([
      tenantPseudonym("t-alpha"),
      tenantPseudonym("t-beta"),
      null,
    ]);
    expect(tenantPseudonym("t-alpha")).not.toBe("t-alpha");
    expect(tenantPseudonym("t-alpha")).toBe(tenantPseudonym("t-alpha"));
    expect(tenantPseudonym("t-alpha")).not.toBe(tenantPseudonym("t-beta"));
    const redactedAlpha = must(redacted.tenant_scopes.find((t) => t.tenant_id === tenantPseudonym("t-alpha")), "redacted alpha");
    expect(redactedAlpha.metrics.origin_artifact_body_bytes.total_bytes).toBe(1000);
    expect(() => ReuseJourneyAggregateSchema.parse(redacted)).not.toThrow();
    expect(() => assertAggregateRedactionSafety(redacted)).not.toThrow();
  });

  it("T008-REDACT-02: no credential/query-secret material escapes; source authority ids stay sanitized", () => {
    expect(sanitizeSourceAuthorityId("registry-1")).toBe("registry-1");
    expect(sanitizeSourceAuthorityId("registry@corp.example")).toBeNull();
    expect(sanitizeSourceAuthorityId("registry-1?t=secret")).toBeNull();

    const aggregate = aggregateReuseEvents([
      originFetch({ operation_id: "op-u", source_authority_id: "user:pass@registry.example.com" }),
      originFetch({
        operation_id: "op-c",
        timestamp: "2026-10-04T00:00:20Z",
        source_authority_id: "registry-clean",
      }),
    ]);
    // Unsafe authority ids never reach the output; they degrade to unattributed (null).
    for (const journey of aggregate.journeys) {
      expect(journey.source_authority_id === null || journey.source_authority_id === "registry-clean").toBe(true);
    }
    for (const entry of aggregate.attributions.entries) {
      expect(entry.source_authority_id === null || entry.source_authority_id === "registry-clean").toBe(true);
    }
    expect(() => assertAggregateRedactionSafety(aggregate)).not.toThrow();

    // The sanitizer itself catches poisoned output fields.
    const poisoned = structuredClone(aggregate);
    const target = must(poisoned.journeys[0], "first journey");
    target.source_authority_id = "https://user:pass@registry.example.com?t=secret";
    expect(() => assertAggregateRedactionSafety(poisoned)).toThrow();
  });

  it("T008-PROV-01: aggregates carry event ids/count/range provenance, traceable and bounded", () => {
    const events = [
      originFetch({ operation_id: "op-p1", timestamp: "2026-10-04T00:00:10Z" }),
      sharedServe({ operation_id: "op-p1", timestamp: "2026-10-04T00:00:20Z", shared_bytes_served: 600, artifact_body_bytes: 600 }),
      nativeObserved({ operation_id: "op-p2", timestamp: "2026-10-04T00:00:30Z" }),
    ];
    const aggregate = aggregateReuseEvents(events);
    expect(aggregate.provenance.first_event_timestamp).toBe("2026-10-04T00:00:10Z");
    expect(aggregate.provenance.last_event_timestamp).toBe("2026-10-04T00:00:30Z");
    expect(aggregate.provenance.operation_count).toBe(2);
    expect(aggregate.accepted_event_count).toBe(3);
    expect(aggregate.provenance.event_refs).toEqual([
      "2026-10-04T00:00:10Z/op-p1",
      "2026-10-04T00:00:20Z/op-p1",
      "2026-10-04T00:00:30Z/op-p2",
    ]);
    expect(aggregate.provenance.event_refs_truncated).toBe(false);
    const journey = must(aggregate.journeys.find((j) => j.operation_id === "op-p1"), "op-p1 journey");
    expect(journey.event_refs).toHaveLength(2);

    const bounded = aggregateReuseEvents(events, { maxProvenanceEventRefs: 2 });
    expect(bounded.provenance.event_refs).toHaveLength(2);
    expect(bounded.provenance.event_refs_truncated).toBe(true);
  });

  it("T008-ATTRIB-01: aggregates attributable by sanitized authority, scope, ecosystem and worker locality", () => {
    const aggregate = aggregateReuseEvents([
      sharedServe({ operation_id: "op-1", source_authority_id: "registry-1", ecosystem: "oci", locality: { node_id: "node-a" } }),
      originFetch({
        operation_id: "op-2",
        timestamp: "2026-10-04T00:00:20Z",
        source_authority_id: "registry-2",
        ecosystem: "npm",
        object_kind: "npm_tarball",
        locality: { node_id: "node-b" },
        artifact_body_bytes: 700,
      }),
    ]);
    expect(aggregate.attributions.entries_truncated).toBe(false);
    expect(aggregate.attributions.entries).toHaveLength(2);
    const first = must(aggregate.attributions.entries[0], "attribution[0]");
    const second = must(aggregate.attributions.entries[1], "attribution[1]");
    expect(first.source_authority_id).toBe("registry-1");
    expect(first.sharing_scope).toBe("shared_public");
    expect(first.ecosystem).toBe("oci");
    expect(first.locality_node_id).toBe("node-a");
    expect(first.event_count).toBe(1);
    expect(first.shared_served_bytes.total_bytes).toBe(3000);
    expect(second.source_authority_id).toBe("registry-2");
    expect(second.ecosystem).toBe("npm");
    expect(second.locality_node_id).toBe("node-b");
    expect(second.origin_artifact_body_bytes.total_bytes).toBe(700);

    const capped = aggregateReuseEvents(
      [
        sharedServe({ operation_id: "op-1", source_authority_id: "registry-1", locality: { node_id: "node-a" } }),
        originFetch({ operation_id: "op-2", timestamp: "2026-10-04T00:00:20Z", source_authority_id: "registry-2", locality: { node_id: "node-b" } }),
      ],
      { maxAttributionEntries: 1 },
    );
    expect(capped.attributions.entries).toHaveLength(1);
    expect(capped.attributions.entries_truncated).toBe(true);
  });

  it("T008-EMPTY-01: empty and partial streams aggregate to explicit zeros-with-quality or not_measured, never throw", () => {
    const empty = aggregateReuseEvents([]);
    expect(empty.accepted_event_count).toBe(0);
    expect(empty.rejected_events.count).toBe(0);
    expect(empty.journeys).toEqual([]);
    expect(empty.provenance.first_event_timestamp).toBeNull();
    expect(empty.provenance.last_event_timestamp).toBeNull();
    expect(empty.totals.origin_metadata_control_bytes.total_bytes).toBe(0);
    expect(empty.totals.origin_metadata_control_bytes.measurement_quality).toBe("exact");
    expect(empty.totals.shared_served_bytes.total_bytes).toBe(0);
    expect(empty.totals.origin_artifact_body_bytes.total_bytes).toBeNull();
    expect(empty.totals.native_observed_bytes.total_bytes).toBeNull();
    expect(empty.totals.native_observed_bytes.measurement_quality).toBe("not_measured");
    expect(empty.reconciliation.status).toBe("no_events");

    // Partial stream: origin bytes simply unobserved — null, never coerced to zero.
    const partial = aggregateReuseEvents([
      sharedServe({ operation_id: "op-n", shared_bytes_served: 1200, artifact_body_bytes: 1200 }),
    ]);
    expect(partial.totals.origin_artifact_body_bytes.total_bytes).toBeNull();
    expect(partial.totals.origin_artifact_body_bytes.total_bytes).not.toBe(0);
  });

  it("T008-REJECT-01: malformed events become rejected_events with bounded reasons, never thrown or dropped silently", () => {
    const aggregate = aggregateReuseEvents([
      sharedServe({ operation_id: "op-ok", shared_bytes_served: 100, artifact_body_bytes: 100 }),
      "not-an-object" as unknown as ReuseTelemetryEventEnvelope,
      { ...ev({ operation_id: "op-bad" }), artifact_body_bytes: -5 },
    ] as unknown as ReuseTelemetryEventEnvelope[]);
    expect(aggregate.accepted_event_count).toBe(1);
    expect(aggregate.rejected_events.count).toBe(2);
    expect(aggregate.rejected_events.reasons.invalid_schema).toBe(1);
    expect(aggregate.rejected_events.reasons.invalid_measurement).toBe(1);
  });

  it("T008-SCHEMA-01: the output aggregate is a strict schema with bounded fields only", () => {
    const aggregate = aggregateReuseEvents([]);
    expect(() => ReuseJourneyAggregateSchema.parse(aggregate)).not.toThrow();
    const poisoned: Record<string, unknown> = { ...aggregate, rogue_field: 1 };
    expect(() => ReuseJourneyAggregateSchema.parse(poisoned)).toThrow();
  });
});

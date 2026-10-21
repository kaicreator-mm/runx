/** CQ06B reuse: mechanically moved pure domain projector (no owner I/O). */
import type { ConsoleObservation } from "./types.ts";
import { observation, provenanceOf } from "./core.ts";

// ---------------------------------------------------------------------------
// 环境→依赖与缓存 — optional OCI/npm/PyPI reuse
// (modeled on the @ecf/contracts resource-reuse telemetry envelope subset)
// ---------------------------------------------------------------------------

export type ReuseEcosystemName = "oci" | "npm" | "pypi";
export type ReuseMeasurementQuality = "exact" | "observed" | "estimated" | "not_measured";

/**
 * F284-04 (Controller-approved bounded transfer): the leaf reuse projector's
 * tenant-match + `owner_api` authority gate is a WEAK, CALLER-ASSERTED
 * criterion. The `telemetry_tenant` / `telemetry_authority` literals arrive
 * from the caller; the strings alone do NOT prove that the numbers came from
 * an authenticated, tenant-scoped owner port. Binding those labels to a
 * trusted provenance source is an explicit W01 INTEGRATION GATE: W01 must
 * validate the telemetry envelope's authenticity (authenticated, scoped
 * owner API) before these metrics are treated as owner-proven anywhere
 * outside this leaf projection boundary. This module intentionally does not
 * claim that proof and W01 code is not edited from this issue (#265).
 */
export const REUSE_OWNER_PROVENANCE_W01_GATE =
  "W01_INTEGRATION_GATE: telemetry_tenant/telemetry_authority are caller-asserted leaf-level weak criteria, not owner-authenticity proof; W01 must bind them to a trusted authenticated tenant-scoped owner source before KNOWN reuse metrics are treated as owner-proven";

export interface ReuseTelemetryFixture {
  hits: number;
  saved_bytes: number;
  measurement_quality: ReuseMeasurementQuality;
  observedAt?: string;
}

export interface ReuseSourceProjectionInput {
  ecosystem: ReuseEcosystemName;
  configured: boolean;
  supported: boolean;
  /** Authenticated caller tenant scope; a non-null value is REQUIRED for KNOWN. */
  tenant?: string | null;
  /**
   * Tenant stamp carried by the telemetry envelope provenance (F273-03).
   * F284-04: caller-asserted leaf-level weak criterion, NOT owner-authenticity proof.
   */
  telemetry_tenant?: string | null;
  /**
   * Authority assertion of the telemetry envelope; only "owner_api" passes
   * the leaf-level weak criterion (F273-03). F284-04: caller-asserted —
   * authenticity is a W01 integration gate (REUSE_OWNER_PROVENANCE_W01_GATE).
   */
  telemetry_authority?: "owner_api" | "untrusted" | null;
  telemetry: ReuseTelemetryFixture | null;
}

export interface ReuseMetricsValue {
  hits: number;
  saved_bytes: number;
  measurement_quality: ReuseMeasurementQuality;
}

/**
 * Reuse projection: unmounted = NOT_CONFIGURED, unsupported = NOT_SUPPORTED,
 * configured-but-unmeasured = UNKNOWN. Metrics exist only from live scoped
 * owner telemetry — hits/GB savings are never invented, and `not_measured`
 * telemetry is never coerced to zeros. F273-03: KNOWN additionally requires
 * proved scoped-owner provenance — a non-null effective caller tenant, a
 * matching non-null telemetry tenant stamp, and `owner_api` telemetry
 * authority; null/foreign/unproven scopes fail closed (UNKNOWN/DENIED) with
 * zero metric disclosure (no cross-tenant hits/savings leak).
 *
 * F284-04: that gate is a leaf-level WEAK criterion — the telemetry labels
 * are caller-asserted and are not, by themselves, proof of owner
 * authenticity; treating them as proved owner provenance is gated on W01
 * integration (REUSE_OWNER_PROVENANCE_W01_GATE). No over-claim is made here.
 */
export function projectReuseSource(input: ReuseSourceProjectionInput): ConsoleObservation<ReuseMetricsValue | null> {
  const ownerDomain = "reuse";
  const source = `reuse:${input.ecosystem} scoped telemetry`;
  const tenant = input.tenant ?? null;
  if (!input.supported) {
    return observation(
      `reuse/${input.ecosystem}`,
      ownerDomain,
      "unknown",
      null,
      `NOT_SUPPORTED: ${input.ecosystem} reuse telemetry is not a supported source`,
      provenanceOf(source, tenant, null, "configured_only"),
    );
  }
  if (!input.configured) {
    return observation(
      `reuse/${input.ecosystem}`,
      ownerDomain,
      "unknown",
      null,
      `NOT_CONFIGURED: ${input.ecosystem} reuse source is not mounted`,
      provenanceOf(source, tenant, null, "configured_only"),
    );
  }
  // F273-03 + F284-04: scoped-owner provenance gate — no metrics may be
  // disclosed before the consumer scope is authenticated, aligned and
  // authoritative. WEAK leaf criterion only: the labels checked below are
  // caller-asserted (see REUSE_OWNER_PROVENANCE_W01_GATE); authenticating
  // the asserted owner source is a W01 integration responsibility, which
  // this leaf deliberately does not claim to perform.
  if (tenant == null) {
    return observation(
      `reuse/${input.ecosystem}`,
      ownerDomain,
      "unknown",
      null,
      "UNSCOPED_CALLER: no authenticated tenant scope; reuse metrics cannot be attributed and stay UNKNOWN",
      provenanceOf(source, null, null, "configured_only"),
    );
  }
  const telemetryTenant = input.telemetry_tenant ?? null;
  if (telemetryTenant == null) {
    return observation(
      `reuse/${input.ecosystem}`,
      ownerDomain,
      "unknown",
      null,
      "TELEMETRY_TENANT_UNPROVEN: telemetry envelope carries no tenant stamp; metrics stay UNKNOWN",
      provenanceOf(source, tenant, null, "configured_only"),
    );
  }
  if (telemetryTenant !== tenant) {
    return observation(
      `reuse/${input.ecosystem}`,
      ownerDomain,
      "denied",
      null,
      "TENANT_SCOPE_MISMATCH: telemetry tenant stamp does not match the authenticated caller scope; no cross-tenant metrics are disclosed",
      provenanceOf(source, tenant, null, "configured_only"),
    );
  }
  if (input.telemetry_authority !== "owner_api") {
    return observation(
      `reuse/${input.ecosystem}`,
      ownerDomain,
      "unknown",
      null,
      "TELEMETRY_AUTHORITY_UNPROVEN: telemetry is not proven owner-scoped evidence; metrics stay UNKNOWN",
      provenanceOf(source, tenant, null, "configured_only"),
    );
  }
  if (input.telemetry == null) {
    return observation(
      `reuse/${input.ecosystem}`,
      ownerDomain,
      "unknown",
      null,
      "no scoped owner telemetry available; hit/save metrics are UNKNOWN, not zero",
      provenanceOf(source, tenant, null, "configured_only"),
    );
  }
  if (input.telemetry.measurement_quality === "not_measured") {
    return observation(
      `reuse/${input.ecosystem}`,
      ownerDomain,
      "unknown",
      null,
      "telemetry present but not_measured; no measurement may be displayed",
      provenanceOf(source, tenant, input.telemetry.observedAt, "configured_only"),
    );
  }
  const value: ReuseMetricsValue = {
    hits: input.telemetry.hits,
    saved_bytes: input.telemetry.saved_bytes,
    measurement_quality: input.telemetry.measurement_quality,
  };
  return observation(
    `reuse/${input.ecosystem}`,
    ownerDomain,
    "known",
    value,
    null,
    provenanceOf(source, tenant, input.telemetry.observedAt, "owner_api"),
  );
}


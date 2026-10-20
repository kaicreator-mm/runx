/** CQ06A single pure observation output authority. */
import type { ObservationState, SourceReliability, ObservationProvenance, ConsoleObservation, ObservationFreshness, ReadOutcome } from "./types.ts";
import { redactCredentialMaterial, redactSecretMaterial, transportErrorCode } from "./redaction.ts";

// ---------------------------------------------------------------------------
// Generic outcome → observation projection
// ---------------------------------------------------------------------------

/**
 * F284-02 + F289-01: three-way trust verdict for a claimed observation
 * timestamp. `untrusted` covers malformed/unparseable stamps, non-finite
 * comparison values, invalid windows (negative or non-finite
 * `maxAgeSeconds`) and FUTURE stamps — none of these may back a KNOWN or
 * STALE freshness claim (they fail closed to UNKNOWN). Absent stamps are
 * decided at the call sites (e.g. the F273-02 probe rule). The frozen spec
 * declares no clock-skew allowance, so anything after the applicable
 * reference `now` — even 1ms — is untrusted.
 *
 * F289-01: the reference is the declared `freshness.now` when a window is
 * given; with NO declared window the only remaining fail-closed oracle is
 * the real wall clock — a PRESENT stamp that parses into the future of the
 * real clock is untrusted even without a max-age window (review oracle:
 * now 2026-10-11, observed 2026-10-12, no window, must not be KNOWN).
 * Current-or-older no-window stamps keep the authorized fresh semantics,
 * and the real-clock read can only ever make the verdict MORE fail-closed
 * (it introduces no trust). A malformed stamp is untrusted on every path,
 * window or not.
 */
type TimestampTrust = "fresh" | "stale" | "untrusted";

export function timestampTrust(
  observedAt: string | null | undefined,
  freshness: ObservationFreshness | undefined,
): TimestampTrust {
  // Absence is decided at the call sites (probe/provider require a stamp;
  // the generic read treats it as optional metadata).
  if (observedAt == null) return "fresh";
  // F284-02 + F289-01: a PRESENT stamp is judged on its own parseability
  // first — malformed/unparseable stamps are untrusted even when no
  // freshness window was declared (the former `freshness == null → fresh`
  // short-circuit let them through).
  const at = Date.parse(observedAt);
  if (!Number.isFinite(at)) return "untrusted";
  if (freshness == null) {
    // F289-01: no declared reference — the real wall clock is the remaining
    // fail-closed oracle for future stamps. Nothing after `now` is evidence.
    if (at > Date.now()) return "untrusted";
    return "fresh";
  }
  const now = typeof freshness.now === "string" ? Date.parse(freshness.now) : freshness.now.getTime();
  // F284-02: malformed/unparseable reference and non-finite comparisons
  // never vouch for currentness.
  if (!Number.isFinite(now)) return "untrusted";
  // F284-02: an invalid freshness window cannot confer trust either.
  if (!Number.isFinite(freshness.maxAgeSeconds) || freshness.maxAgeSeconds < 0) return "untrusted";
  const ageMs = now - at;
  // F284-02: a future stamp is not fresh evidence (no clock-skew allowance).
  if (ageMs < 0) return "untrusted";
  return ageMs > freshness.maxAgeSeconds * 1000 ? "stale" : "fresh";
}

/**
 * F284-02: a timestamp that ITSELF backs a live/verification claim (network
 * probe observation, provider live verification) must at least parse,
 * regardless of whether a freshness window was declared.
 */
export function isParseableTimestamp(at: string | null | undefined): boolean {
  return at != null && Number.isFinite(Date.parse(at));
}

/**
 * F296-P2-2: resolve the caller-declared freshness window. The window is
 * DECLARED only when BOTH inputs are present; BOTH absent keeps the
 * authorized no-window semantics (F289-01). Exactly ONE present — e.g. a
 * caller `maxAgeSeconds` without a trusted `now` — is an INCOMPLETE window:
 * staleness can neither be confirmed nor refuted, and the caller-requested
 * expiry is never silently discarded. Success paths that could otherwise
 * claim KNOWN/STALE fail closed to UNKNOWN (`incomplete: true`); failed
 * reads keep their preserved UNAVAILABLE/DENIED negatives.
 */
export function resolveFreshness(
  now: Date | string | null | undefined,
  maxAgeSeconds: number | null | undefined,
): { freshness: ObservationFreshness | undefined; incomplete: boolean } {
  if (now != null && maxAgeSeconds != null) return { freshness: { now, maxAgeSeconds }, incomplete: false };
  if (now == null && maxAgeSeconds == null) return { freshness: undefined, incomplete: false };
  return { freshness: undefined, incomplete: true };
}

/**
 * F296-P2-2: fixed bounded detail for the fail-closed incomplete-window
 * verdict. Fixed text — caller-controlled window values are never echoed.
 */
const FRESHNESS_WINDOW_INCOMPLETE_DETAIL =
  "FRESHNESS_WINDOW_INCOMPLETE: a max-age expiry was declared without its paired trusted reference time (or vice versa); the declared window is not silently discarded and currentness cannot be asserted";

export function incompleteWindowObservation<V>(
  objectId: string,
  ownerDomain: string,
  source: string,
  tenant: string | null,
  observedAt: string | null | undefined,
  reliability: SourceReliability,
): ConsoleObservation<V | null> {
  return observation<V | null>(
    objectId,
    ownerDomain,
    "unknown",
    null,
    FRESHNESS_WINDOW_INCOMPLETE_DETAIL,
    provenanceOf(source, tenant, observedAt, reliability),
  );
}

export function provenanceOf(
  source: string,
  tenant: string | null,
  observedAt: string | null | undefined,
  reliability: SourceReliability,
): ObservationProvenance {
  // F273-01: a source label can carry credentials in a query string; the
  // provenance never echoes them.
  return { source: redactCredentialMaterial(source), tenant, observed_at: observedAt ?? null, source_reliability: reliability };
}

export function observation<V>(
  objectId: string,
  ownerDomain: string,
  state: ObservationState,
  value: V | null,
  detail: string | null,
  provenance: ObservationProvenance,
  opts?: { keepValue?: boolean },
): ConsoleObservation<V | null> {
  // F284-01: THE single output boundary. Every user-controllable string
  // field of the finished projection passes credential scrubbing exactly
  // here: object_id, owner_domain, detail, provenance source/tenant/
  // observed_at, and every string leaf inside value. `keepValue` is only for
  // the UNKNOWN-with-observed-configuration-facts case (provider status),
  // which must pass the same scrubbing.
  const emitValue: V | null =
    opts?.keepValue === true || (state !== "unavailable" && state !== "denied" && state !== "unknown")
      ? value
      : null;
  return {
    object_id: redactCredentialMaterial(objectId),
    owner_domain: redactCredentialMaterial(ownerDomain),
    state,
    value: emitValue == null ? null : redactSecretMaterial(emitValue),
    // F273-01: every human-readable detail line passes the credential
    // scrubber, so no transport/HTTP failure text can leak secret material.
    detail: detail == null ? null : redactCredentialMaterial(detail),
    provenance: {
      source: redactCredentialMaterial(provenance.source),
      tenant: provenance.tenant == null ? null : redactCredentialMaterial(provenance.tenant),
      observed_at: provenance.observed_at == null ? null : redactCredentialMaterial(provenance.observed_at),
      source_reliability: provenance.source_reliability,
    },
  };
}

export function httpDetail(source: string, status: number): string {
  return `HTTP ${status} from ${source}`;
}

export interface ReadOutcomeProjectionInput<V> {
  objectId: string;
  ownerDomain: string;
  source: string;
  tenant: string | null;
  outcome: ReadOutcome<V>;
  freshness?: ObservationFreshness;
  /** Defaults to "owner_api"; pass "live_probe"/"local_fs_walk" for probe/walk sources. */
  reliability?: SourceReliability;
}

/**
 * Project one read outcome into the six-state UI vocabulary. Read failures
 * keep only a bounded sanitized taxonomy code (F273-01: never the raw
 * transport message) and NEVER flatten to `[]`/`0`.
 */
export function projectReadOutcome<V>(input: ReadOutcomeProjectionInput<V>): ConsoleObservation<V | null> {
  const { objectId, ownerDomain, source, tenant, outcome, freshness } = input;
  const reliability = input.reliability ?? "owner_api";
  if (outcome.kind === "http_error") {
    const denied = outcome.status === 401 || outcome.status === 403;
    return observation(
      objectId,
      ownerDomain,
      denied ? "denied" : "unavailable",
      null,
      httpDetail(source, outcome.status),
      provenanceOf(source, tenant, outcome.observedAt, reliability),
    );
  }
  if (outcome.kind === "transport_error") {
    return observation(
      objectId,
      ownerDomain,
      "unavailable",
      null,
      `transport failure reading ${source}: ${transportErrorCode(outcome.message)}`,
      provenanceOf(source, tenant, outcome.observedAt, reliability),
    );
  }
  // ok: absence of a value is UNKNOWN (never an implicit zero); a complete
  // authorized empty array is EMPTY; anything else is KNOWN (or STALE).
  // F284-02 + F289-01: an untrustworthy timestamp (malformed/non-finite/
  // future — declared window or not) fails closed to UNKNOWN — never
  // KNOWN/STALE/EMPTY.
  const value = outcome.value;
  const trust = timestampTrust(outcome.observedAt, freshness);
  if (value == null) {
    return observation(
      objectId,
      ownerDomain,
      "unknown",
      null,
      "source returned no value; absence is not zero",
      provenanceOf(source, tenant, outcome.observedAt, reliability),
    );
  }
  if (trust === "untrusted") {
    return observation(
      objectId,
      ownerDomain,
      "unknown",
      null,
      "observation timestamp is malformed, non-finite or in the future; untrusted timestamps are not fresh evidence",
      provenanceOf(source, tenant, outcome.observedAt, reliability),
    );
  }
  if (Array.isArray(value) && value.length === 0) {
    if (trust === "stale") {
      return observation(
        objectId,
        ownerDomain,
        "stale",
        value as V,
        `observation is older than ${freshness?.maxAgeSeconds}s`,
        provenanceOf(source, tenant, outcome.observedAt, reliability),
      );
    }
    return observation(
      objectId,
      ownerDomain,
      "empty",
      value as V,
      null,
      provenanceOf(source, tenant, outcome.observedAt, reliability),
    );
  }
  if (trust === "stale") {
    return observation(
      objectId,
      ownerDomain,
      "stale",
      value,
      `observation is older than ${freshness?.maxAgeSeconds}s`,
      provenanceOf(source, tenant, outcome.observedAt, reliability),
    );
  }
  return observation(
    objectId,
    ownerDomain,
    "known",
    value,
    null,
    provenanceOf(source, tenant, outcome.observedAt, reliability),
  );
}

// ---------------------------------------------------------------------------
// Sensitive joins — tenant-scope provenance required
// ---------------------------------------------------------------------------

/**
 * Join two observations only when both carry equal, non-null tenant
 * provenance. Anything else fails closed as DENIED with zero joined
 * disclosure (no partial value leakage).
 */
export function sensitiveJoinByTenant<A, B>(
  left: ConsoleObservation<A>,
  right: ConsoleObservation<B>,
): ConsoleObservation<{ left: A | null; right: B | null } | null> {
  const source = `join(${left.provenance.source},${right.provenance.source})`;
  const leftTenant = left.provenance.tenant;
  const rightTenant = right.provenance.tenant;
  if (leftTenant == null || rightTenant == null || leftTenant !== rightTenant) {
    return observation<{ left: A | null; right: B | null } | null>(
      `join/${left.object_id}+${right.object_id}`,
      left.owner_domain,
      "denied",
      null,
      "TENANT_SCOPE_UNVERIFIED: sensitive join requires equal non-null tenant provenance on both sides",
      provenanceOf(source, null, null, "derived"),
    );
  }
  const bothKnown = left.state === "known" && right.state === "known";
  return observation(
    `join/${left.object_id}+${right.object_id}`,
    left.owner_domain,
    bothKnown ? "known" : "unknown",
    bothKnown ? { left: left.value, right: right.value } : null,
    bothKnown ? null : "joined observations are not both KNOWN; no aggregate is derived",
    provenanceOf(source, leftTenant, null, "derived"),
  );
}

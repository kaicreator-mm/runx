/**
 * U02 — Truthful Resource/Overview/Reuse read projections (v0.5.1 W0, #265).
 *
 * Pure, read-scoped DISPLAY projection over already-fetched service results.
 * UI status vocabulary only (L2 R1 §10 compatibility): KNOWN (real owner
 * data), EMPTY (successful complete authorized empty response), UNKNOWN (no
 * supported evidence), UNAVAILABLE (transport/deployment off), DENIED
 * (authentication/authorization), STALE (known but no longer current).
 *
 * This module is deliberately:
 * - NOT a persistent schema and NOT an API DTO — nothing here is written to
 *   a store or put on the wire as a new contract;
 * - NOT an alternate Storage/Network/Cache/Reuse runtime owner — every
 *   projection names the authoritative source it observed, and W01 keeps
 *   owning the actual routes/owner services;
 * - compatibility facade: imports local pure observation modules; the
 *   extracted modules remain zero I/O. Their only environment read is the
 *   F289-01 real-wall-clock future-stamp oracle, which fires ONLY when no
 *   caller-declared freshness reference exists and can only make a verdict
 *   MORE fail-closed (it never confers trust); every staleness judgment
 *   uses caller-declared references, so fixtures stay deterministic.
 *
 * Truth invariants encoded (frozen Product Resource-truth; L2 R1 §§4/10/12
 * #250 advisory disposition):
 * - absence and read failure are never coerced to zero: a failed CP call is
 *   UNAVAILABLE/DENIED, never `[]`/`0` (server.ts `/api/v1/summary` and
 *   `.catch(()=>[])` hazards);
 * - local FS `/storage` bytes stay explicitly local-path scope, never a
 *   global OSS/object-storage total; a partial walk or a missing backend is
 *   UNKNOWN, never a partial or zero total;
 * - a failed/never-observed gateway probe can never render healthy; elapsed
 *   time alone is not evidence (F273-02: a live KNOWN probe additionally
 *   requires a non-null observation timestamp within the declared max-age —
 *   old proof is STALE, untimestamped proof is UNKNOWN; probe 401/403 is
 *   DENIED);
 * - freshness evidence must be trustworthy (F284-02, F289-01): a malformed,
 *   non-finite or future timestamp — or an invalid freshness window — can
 *   never back a KNOWN/STALE claim and fails closed to UNKNOWN on the
 *   network-probe, provider-verification and generic read paths alike. A
 *   FUTURE stamp is untrusted even when NO freshness window is declared
 *   (the real wall clock is then the remaining fail-closed reference);
 *   missing timestamps keep their call-site semantics, so an authorized
 *   no-window current observation may still be KNOWN. The frozen spec
 *   declares no clock-skew allowance, so anything after the applicable
 *   `now` is future. A HALF-declared window (F296-P2-2: exactly one of
 *   `now`/`maxAgeSeconds` present, e.g. a caller `maxAgeSeconds` without a
 *   trusted `now`) is an INCOMPLETE window: it can neither confirm nor
 *   refute currentness, the caller-requested expiry is never silently
 *   discarded, and every success path fails closed to UNKNOWN instead of a
 *   half-judged KNOWN/STALE; failed reads keep their preserved
 *   UNAVAILABLE/DENIED negatives;
 * - projected map KEYS never echo secret material (F289-02): job `by_state`
 *   keys are the bounded frozen CP state taxonomy (non-enum/missing states
 *   fold into a fixed `other` bucket, counts preserved) and every projected
 *   map key passes key sanitization at the single output boundary — a bare
 *   standard field name ("api_key") survives with its value redacted, while
 *   a key embedding a value shape ("token=…") drops to "[REDACTED_KEY]";
 * - transport failure text is only ever surfaced as a strictly finite,
 *   fixed allow-list taxonomy code (F273-01; F284-01: no wildcard arm —
 *   unrecognized error names, including unknown `ERR_*` shapes, collapse to
 *   the generic `transport_error` code), and ONE output boundary scrubs
 *   every user-controllable string field: detail lines, object_id,
 *   owner_domain, provenance source/tenant/observed_at and every string
 *   leaf inside projected values;
 * - optional OCI/npm/PyPI reuse without live scoped owner telemetry is
 *   UNKNOWN — hits/bytes savings are never invented (absent `not_measured`
 *   telemetry is never coerced to zeros; F273-03: KNOWN additionally requires
 *   a non-null authenticated caller tenant, a matching non-null telemetry
 *   tenant stamp and `owner_api` telemetry authority — null/foreign/unproven
 *   scopes fail closed with zero metric disclosure; F284-04: those
 *   caller-asserted labels are a LEAF-LEVEL WEAK criterion, not
 *   owner-authenticity proof — binding them to a trusted authenticated
 *   source is an explicit W01 integration gate, see
 *   REUSE_OWNER_PROVENANCE_W01_GATE);
 * - a verified zero-job list is EMPTY with a legitimate zero count, not
 *   KNOWN (F273-04);
 * - a provider `live_verified` flag without a current non-null verification
 *   timestamp is not KNOWN (UNKNOWN without the timestamp, STALE past the
 *   freshness window — F273-05);
 * - offered price and real spent cost are separate fields; configured
 *   provider and live-verified provider are separate facts;
 * - NodeImage (node_image owner) and RuntimeRevision (runtime_revision
 *   owner) are distinct owner domains; revisions are addressable by known
 *   ID only, there is no public revision inventory;
 * - sensitive joins require equal, non-null tenant provenance on both sides,
 *   otherwise they fail closed as DENIED;
 * - secret-like material is redacted from projected values (no credential
 *   echo, #250 F01).
 */

// CQ06B: compatibility-only facade. Domain projections live in one-way leaf modules.
export {
  OWNER_DOMAIN_JOB_SUMMARY, OWNER_DOMAIN_NODE_IMAGE, OWNER_DOMAIN_RUNTIME_REVISION,
} from "./observations/types.ts";
export type {
  ObservationState, SourceReliability, ObservationProvenance, ConsoleObservation,
  ObservationFreshness, ReadOutcome,
} from "./observations/types.ts";
export {
  redactSecretMaterial, redactCredentialMaterial, transportErrorCode,
} from "./observations/redaction.ts";
export { projectReadOutcome, sensitiveJoinByTenant } from "./observations/core.ts";
export type { ReadOutcomeProjectionInput } from "./observations/core.ts";

export { projectJobSummary } from "./observations/domain-job.ts";
export type { JobSummaryRow, JobSummaryValue, JobSummaryProjectionInput } from "./observations/domain-job.ts";
export { projectLocalStorageWalk } from "./observations/domain-storage.ts";
export type { LocalStorageWalkResult, LocalStorageValue, LocalStorageProjectionInput } from "./observations/domain-storage.ts";
export { projectNetworkProbe } from "./observations/domain-network.ts";
export type { NetworkProbeResult, NetworkProbeProjectionInput } from "./observations/domain-network.ts";
export { REUSE_OWNER_PROVENANCE_W01_GATE, projectReuseSource } from "./observations/domain-reuse.ts";
export type { ReuseEcosystemName, ReuseMeasurementQuality, ReuseTelemetryFixture, ReuseSourceProjectionInput, ReuseMetricsValue } from "./observations/domain-reuse.ts";
export { projectComputeCostObservation } from "./observations/domain-compute.ts";
export type { ComputeCostSource, ComputeCostValue, ComputeCostProjectionInput } from "./observations/domain-compute.ts";
export { projectProviderStatus } from "./observations/domain-provider.ts";
export type { ProviderStatusProjectionInput, ProviderStatusValue } from "./observations/domain-provider.ts";
export { projectNodeImages, projectRuntimeRevisionDetail } from "./observations/domain-images.ts";
export type { NodeImageProjectionInput, RuntimeRevisionProjectionInput } from "./observations/domain-images.ts";

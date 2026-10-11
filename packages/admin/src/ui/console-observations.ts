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
 * - leaf-style: zero imports, zero I/O — W01 can import it without
 *   modifying any current route. The module's only environment read is the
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

// ---------------------------------------------------------------------------
// UI status vocabulary and provenance
// ---------------------------------------------------------------------------

export type ObservationState = "known" | "empty" | "unknown" | "unavailable" | "denied" | "stale";

/**
 * How the underlying observation was obtained. `derived` marks values
 * computed from other observations (e.g. a sensitive join) rather than
 * directly observed.
 */
export type SourceReliability = "owner_api" | "local_fs_walk" | "live_probe" | "configured_only" | "derived";

export interface ObservationProvenance {
  /** Authoritative source the value was observed from (route/owner scoped). */
  source: string;
  /** Tenant scope of the observation; null only where the source is not tenant-scoped. */
  tenant: string | null;
  /** ISO-8601 observation timestamp reported by the source, if any. */
  observed_at: string | null;
  source_reliability: SourceReliability;
}

export interface ConsoleObservation<V = unknown> {
  object_id: string;
  owner_domain: string;
  state: ObservationState;
  /** null unless the state carries real observed data (KNOWN/EMPTY/STALE keep data; UNKNOWN keeps only observed configuration facts, e.g. provider status). */
  value: V | null;
  /** Sanitized human-readable reason for non-known states; null for clean KNOWN/EMPTY. */
  detail: string | null;
  provenance: ObservationProvenance;
}

/** Fixed owner domains used by the bundled projectors (U02-NEG-KINDS). */
export const OWNER_DOMAIN_JOB_SUMMARY = "job_summary" as const;
export const OWNER_DOMAIN_NODE_IMAGE = "node_image" as const;
export const OWNER_DOMAIN_RUNTIME_REVISION = "runtime_revision" as const;

/** Freshness window: observations older than `maxAgeSeconds` project as STALE. */
export interface ObservationFreshness {
  now: Date | string;
  maxAgeSeconds: number;
}

/**
 * Bounded outcome of one already-performed read, modeled on the existing
 * admin/CP call results (fetch outcome + typed payload). Callers own all
 * I/O; this module never performs any.
 */
export type ReadOutcome<V> =
  | { kind: "ok"; value: V; observedAt?: string }
  | { kind: "http_error"; status: number; observedAt?: string }
  | { kind: "transport_error"; message: string; observedAt?: string };

// ---------------------------------------------------------------------------
// Secret hygiene (no credential echo)
// ---------------------------------------------------------------------------

const SECRET_KEY_PATTERN =
  /token|secret|password|passwd|authorization|cookie|private[-_]?key|api[-_]?key|credential|signature/i;

/**
 * F289-02: a projected map KEY is an output field like any other and must
 * never echo credential material (e.g. `by_state["token=<secret>"]` — the
 * r1–r3 scrubbers cleaned values under secret-like keys but copied keys
 * verbatim). A bare standard field name ("api_key", "ssh_private_key")
 * survives as a key with its value redacted; a key that EMBEDS a value
 * shape (separator/pair material beyond the bare identifier, e.g.
 * "token=…", "DB_PASSWORD: …") is dropped to a fixed bucket and echoes
 * nothing.
 */
const BARE_IDENTIFIER_KEY = /^[A-Za-z0-9_-]+$/;

function sanitizeProjectedKey(key: string): string {
  if (SECRET_KEY_PATTERN.test(key) && !BARE_IDENTIFIER_KEY.test(key)) return "[REDACTED_KEY]";
  return redactCredentialMaterial(key);
}

/**
 * Deep-copy `value` replacing values under secret-like keys with
 * "[REDACTED]", scrubbing credential material from string leaves AND from
 * every projected map KEY (F289-02). Key-based, conservative, and never
 * echoes the original material anywhere in a projection.
 */
export function redactSecretMaterial<T>(value: T): T {
  return walkSecrets(value, new WeakSet<object>()) as T;
}

function walkSecrets(raw: unknown, seen: WeakSet<object>): unknown {
  // F284-01: string leaves are credential-scrubbed too — credential material
  // can ride under a non-secret key ("description": "Authorization: Bearer …").
  if (typeof raw === "string") return redactCredentialMaterial(raw);
  if (typeof raw !== "object" || raw === null) return raw;
  if (raw instanceof Date) return raw;
  if (seen.has(raw)) return "[circular]";
  seen.add(raw);
  if (Array.isArray(raw)) return raw.map((item) => walkSecrets(item, seen));
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(raw as Record<string, unknown>)) {
    // F289-02: the key path is sanitized at the same boundary as the values.
    out[sanitizeProjectedKey(key)] = SECRET_KEY_PATTERN.test(key) ? "[REDACTED]" : walkSecrets(child, seen);
  }
  return out;
}

/**
 * F273-01 + F284-01: string-level credential scrubber applied to EVERY
 * projected free text (detail lines, object_id, provenance source/tenant/
 * observed_at and every string leaf inside projected values). Scrubs URL
 * query credentials, Authorization/Bearer challenges, `key=value`/`key:
 * value` secret pairs (including env-style keys like `DB_PASSWORD=`), bare
 * credential keywords followed by a token-shaped value, and userinfo in
 * URLs. Non-secret text is preserved.
 */
export function redactCredentialMaterial(text: string): string {
  return text
    // URL query parameters carrying credentials: ?token=...&api_key=...
    .replace(
      /([?&][A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|credential|auth|signature|sid|bearer)[A-Za-z0-9_.-]*=)[^&\s]+/gi,
      "$1[REDACTED]",
    )
    // Authorization-style header/challenge: "Authorization: Bearer xxx"
    .replace(/(authorization[ \t]*[:=][ \t]*)\S+(?:[ \t]+\S+)?/gi, "$1[REDACTED]")
    // F284-01: bare Bearer challenges with or without the header prefix
    // ("...:Bearer xxx", "Bearer xxx"). The credential must be token-shaped
    // (8+ token characters including a digit) so ordinary prose survives.
    .replace(
      /\b(bearer)[ \t]+(?=[A-Za-z0-9._~+/=-]{8,})(?=[A-Za-z0-9._~+/=-]*[0-9])([A-Za-z0-9._~+/=-]+)/gi,
      "$1 [REDACTED]",
    )
    // key=value / key: value pairs whose KEY contains a credential keyword:
    // "token=abc", "DB_PASSWORD: xyz", "x-api-key=...". F284-01: containment
    // match (the r2 exact-keyword form missed env-style keys); the value must
    // be token-shaped with a digit so uppercase diagnostic codes followed by
    // prose ("TELEMETRY_AUTHORITY_UNPROVEN: telemetry ...") are not mangled.
    .replace(
      /([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|credential|auth|signature|sid|bearer)[A-Za-z0-9_.-]*)([ \t]*[:=][ \t]*)(?=[^\s&]{8,})(?=[^\s&]*[0-9])[^\s&]+/gi,
      "$1$2[REDACTED]",
    )
    // F284-01: credential keyword followed by a token-shaped value even
    // without a separator ("token abc123...", "apikey sk-...").
    .replace(
      /\b(access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|api[-_]?key|apikey|token|secret|password|passwd|credential|cookie|sid)[ \t]+(?=[A-Za-z0-9._~+/=-]{8,})(?=[A-Za-z0-9._~+/=-]*[0-9])([A-Za-z0-9._~+/=-]+)/gi,
      "$1 [REDACTED]",
    )
    // userinfo in URLs: https://user:pass@host
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]:[REDACTED]@");
}

/**
 * F273-01 + F284-01: bounded non-sensitive transport error taxonomy. The
 * allow-list is strictly FINITE — there is deliberately no wildcard arm
 * (the former `ERR_[A-Z0-9_]{3,30}` let an attacker-controlled message mint
 * codes like `ERR_<credential>`); an unrecognized error name, including any
 * unknown `ERR_*` shape, falls back to the generic `transport_error` code.
 * The raw transport message (which can embed URLs, headers or credentials)
 * is never echoed either way.
 */
const TRANSPORT_ERROR_CODE_PATTERN =
  /\b(ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETRESET|EPROTO|EPIPE|EACCES|ABORT_ERR|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_CERT_ALTNAME_INVALID)\b/;

export function transportErrorCode(message: string): string {
  const match = TRANSPORT_ERROR_CODE_PATTERN.exec(String(message ?? ""));
  return match?.[1] ?? "transport_error";
}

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

function timestampTrust(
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
function isParseableTimestamp(at: string | null | undefined): boolean {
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
function resolveFreshness(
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

function incompleteWindowObservation<V>(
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

function provenanceOf(
  source: string,
  tenant: string | null,
  observedAt: string | null | undefined,
  reliability: SourceReliability,
): ObservationProvenance {
  // F273-01: a source label can carry credentials in a query string; the
  // provenance never echoes them.
  return { source: redactCredentialMaterial(source), tenant, observed_at: observedAt ?? null, source_reliability: reliability };
}

function observation<V>(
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

function httpDetail(source: string, status: number): string {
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
// 概览 — Job summary (modeled on `GET /api/v1/summary` + `cp.listJobs`)
// ---------------------------------------------------------------------------

/** Minimal structural mirror of the legacy `JobLike` rows the admin reads. */
export interface JobSummaryRow {
  job_id?: string;
  state?: string;
}

export interface JobSummaryValue {
  jobs_total: number;
  by_state: Record<string, number>;
}

/**
 * F289-02: the ONLY job-state keys a projection may emit — the frozen CP
 * job state machine vocabulary (contracts/src/job.ts `JobStateSchema`,
 * mirrored here so this leaf module stays import-free). Any other reported
 * state — including attacker-shaped strings like "token=<secret>" — folds
 * into the fixed `other` bucket with its COUNT preserved; an arbitrary
 * source-controlled string can never become an output key. A missing state
 * folds the same way (it previously produced a raw "?" key).
 */
const FROZEN_JOB_STATES: ReadonlySet<string> = new Set([
  "Queued",
  "Placing",
  "Acquiring",
  "Preparing",
  "Running",
  "Collecting",
  "Completed",
  "Failed",
  "Interrupted",
  "Cancelled",
]);
const NON_ENUM_STATE_BUCKET = "other";

export interface JobSummaryProjectionInput {
  tenant: string | null;
  outcome: ReadOutcome<JobSummaryRow[]>;
  now?: Date | string;
  maxAgeSeconds?: number;
}

/** Overview Job counts: failed/denied CP reads are never `jobs_total: 0`. */
export function projectJobSummary(input: JobSummaryProjectionInput): ConsoleObservation<JobSummaryValue | null> {
  const source = "control-plane:/v1/jobs";
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — success reads fail closed to UNKNOWN with the
  // caller expiry preserved; failed reads keep UNAVAILABLE/DENIED.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  if (incomplete && input.outcome.kind === "ok") {
    return incompleteWindowObservation<JobSummaryValue>(
      "overview/jobs",
      OWNER_DOMAIN_JOB_SUMMARY,
      source,
      input.tenant,
      input.outcome.observedAt,
      "owner_api",
    );
  }
  if (input.outcome.kind !== "ok") {
    return projectReadOutcome<JobSummaryRow[]>({
      objectId: "overview/jobs",
      ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
      source,
      tenant: input.tenant,
      outcome: input.outcome,
      freshness,
    }) as ConsoleObservation<JobSummaryValue | null>;
  }
  const rows = input.outcome.value;
  // F273-04: a successful complete authorized empty read is EMPTY (or STALE
  // past the freshness window), never KNOWN — with the legitimate zero count
  // preserved as data.
  if (rows.length === 0) {
    const emptyValue: JobSummaryValue = { jobs_total: 0, by_state: {} };
    const provenance = provenanceOf(source, input.tenant, input.outcome.observedAt, "owner_api");
    // F284-02: an untrustworthy timestamp fails closed to UNKNOWN (no
    // zero-count value is disclosed from an unverifiable read).
    const trust = timestampTrust(input.outcome.observedAt, freshness);
    if (trust === "untrusted") {
      return observation(
        "overview/jobs",
        OWNER_DOMAIN_JOB_SUMMARY,
        "unknown",
        null,
        "observation timestamp is malformed, non-finite or in the future; untrusted timestamps are not fresh evidence",
        provenance,
      );
    }
    // F273-04: a successful complete authorized empty read is EMPTY (or STALE
    // past the freshness window), never KNOWN — with the legitimate zero count
    // preserved as data.
    if (trust === "stale") {
      return observation(
        "overview/jobs",
        OWNER_DOMAIN_JOB_SUMMARY,
        "stale",
        emptyValue,
        `observation is older than ${freshness?.maxAgeSeconds}s`,
        provenance,
      );
    }
    return observation("overview/jobs", OWNER_DOMAIN_JOB_SUMMARY, "empty", emptyValue, null, provenance);
  }
  const byState: Record<string, number> = {};
  for (const row of rows) {
    // F289-02: bounded key taxonomy — non-enum/missing states fold into the
    // fixed `other` bucket; the row count stays truthful either way.
    const rawState = row.state ?? "";
    const state = FROZEN_JOB_STATES.has(rawState) ? rawState : NON_ENUM_STATE_BUCKET;
    byState[state] = (byState[state] ?? 0) + 1;
  }
  const value: JobSummaryValue = { jobs_total: rows.length, by_state: byState };
  return projectReadOutcome<JobSummaryValue>({
    objectId: "overview/jobs",
    ownerDomain: OWNER_DOMAIN_JOB_SUMMARY,
    source,
    tenant: input.tenant,
    outcome: { kind: "ok", value, observedAt: input.outcome.observedAt },
    freshness,
  });
}

// ---------------------------------------------------------------------------
// 资源→存储 — local FS walk (modeled on `GET /storage`)
// ---------------------------------------------------------------------------

export interface LocalStorageWalkResult {
  root: string;
  /** Root directory stat succeeded — a missing backend is UNKNOWN, not 0 bytes. */
  exists: boolean;
  /** False when any subtree read failed mid-walk: totals are incomplete. */
  walk_completed: boolean;
  total_bytes: number;
  by_kind: Record<string, { bytes: number; files: number }>;
  job_dirs?: number;
  observedAt?: string;
}

export interface LocalStorageValue {
  scope: "local_fs_path";
  root: string;
  total_bytes: number;
  by_kind: Record<string, { bytes: number; files: number }>;
  job_dirs: number | null;
}

export interface LocalStorageProjectionInput {
  outcome: ReadOutcome<LocalStorageWalkResult>;
}

/**
 * Local storage projection: a single-host directory walk is explicitly
 * local-path scope and can never be labeled a global OSS/object-storage
 * total; partial walks and missing backends stay UNKNOWN.
 */
export function projectLocalStorageWalk(input: LocalStorageProjectionInput): ConsoleObservation<LocalStorageValue | null> {
  const outcome = input.outcome;
  const source = "local-fs:/var/lib/ecf/storage";
  if (outcome.kind === "ok") {
    const walk = outcome.value;
    if (!walk.exists) {
      return observation(
        "storage/local-fs",
        "storage",
        "unknown",
        null,
        `storage root ${walk.root} not present (missing backend is UNKNOWN, not zero bytes)`,
        provenanceOf(`local-fs:${walk.root}`, null, walk.observedAt, "local_fs_walk"),
      );
    }
    if (!walk.walk_completed) {
      return observation(
        "storage/local-fs",
        "storage",
        "unknown",
        null,
        `partial local walk of ${walk.root}; totals incomplete, presenting no numbers`,
        provenanceOf(`local-fs:${walk.root}`, null, walk.observedAt, "local_fs_walk"),
      );
    }
    const value: LocalStorageValue = {
      scope: "local_fs_path",
      root: walk.root,
      total_bytes: walk.total_bytes,
      by_kind: walk.by_kind,
      job_dirs: walk.job_dirs ?? null,
    };
    return observation(
      "storage/local-fs",
      "storage",
      "known",
      value,
      null,
      provenanceOf(`local-fs:${walk.root}`, null, walk.observedAt, "local_fs_walk"),
    );
  }
  return projectReadOutcome<LocalStorageWalkResult>({
    objectId: "storage/local-fs",
    ownerDomain: "storage",
    source,
    tenant: null,
    outcome,
    reliability: "local_fs_walk",
  }) as ConsoleObservation<LocalStorageValue | null>;
}

// ---------------------------------------------------------------------------
// 资源→网络 — gateway proxy probe (modeled on `GET /network`)
// ---------------------------------------------------------------------------

export interface NetworkProbeResult {
  /** True only when an actual HTTP response from the proxy was observed. */
  listener_observed: boolean;
  latency_ms: number | null;
}

export interface NetworkProbeProjectionInput {
  outcome: ReadOutcome<NetworkProbeResult>;
  now?: Date | string;
  maxAgeSeconds?: number;
}

/**
 * Gateway probe projection: a failed probe is UNREACHABLE (UNAVAILABLE),
 * auth failures are DENIED, and a live KNOWN claim requires an actually
 * observed listener WITH a current observation timestamp (F273-02: old or
 * missing observations are STALE/UNKNOWN — elapsed time alone is never
 * evidence of health).
 */
export function projectNetworkProbe(input: NetworkProbeProjectionInput): ConsoleObservation<NetworkProbeResult | null> {
  const source = "admin:/network egress proxy probe";
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — the listener claim cannot be judged current and
  // fails closed to UNKNOWN; failed probes keep UNAVAILABLE/DENIED.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  if (input.outcome.kind === "ok") {
    const probe = input.outcome.value;
    const observedAt = input.outcome.observedAt ?? null;
    if (probe.listener_observed) {
      // F273-02: a health claim needs a timestamp; without one there is no
      // currentness evidence at all.
      if (observedAt == null) {
        return observation(
          "network/egress-proxy",
          "network",
          "unknown",
          null,
          "listener observation carries no observation timestamp; elapsed time alone is not evidence of health",
          provenanceOf(source, null, null, "live_probe"),
        );
      }
      // F284-02: the stamp must parse — window declared or not.
      if (!isParseableTimestamp(observedAt)) {
        return observation(
          "network/egress-proxy",
          "network",
          "unknown",
          null,
          "listener observation timestamp is malformed or unparseable; untrusted timestamps are not evidence of health",
          provenanceOf(source, null, observedAt, "live_probe"),
        );
      }
      // F296-P2-2: an incomplete freshness window can neither confirm nor
      // refute currentness — the caller-declared expiry is not silently
      // discarded and the probe is never rendered KNOWN from a half window.
      if (incomplete) {
        return incompleteWindowObservation<NetworkProbeResult>(
          "network/egress-proxy",
          "network",
          source,
          null,
          observedAt,
          "live_probe",
        );
      }
      const trust = timestampTrust(observedAt, freshness);
      if (trust === "stale") {
        return observation(
          "network/egress-proxy",
          "network",
          "stale",
          probe,
          `listener observation is older than ${freshness?.maxAgeSeconds}s; no longer current`,
          provenanceOf(source, null, observedAt, "live_probe"),
        );
      }
      // F284-02: a future stamp (no clock-skew allowance) or an invalid
      // freshness window fails closed — absence of staleness is not proof of
      // currentness.
      if (trust === "untrusted") {
        return observation(
          "network/egress-proxy",
          "network",
          "unknown",
          null,
          "listener observation is in the future or the freshness window is invalid; untrusted timestamps are not evidence of health",
          provenanceOf(source, null, observedAt, "live_probe"),
        );
      }
      return observation(
        "network/egress-proxy",
        "network",
        "known",
        probe,
        "listener observed via probe response",
        provenanceOf(source, null, observedAt, "live_probe"),
      );
    }
    return observation(
      "network/egress-proxy",
      "network",
      "unknown",
      null,
      "no listener observation; elapsed time alone is not evidence of health",
      provenanceOf(source, null, observedAt, "live_probe"),
    );
  }
  if (input.outcome.kind === "http_error") {
    const denied = input.outcome.status === 401 || input.outcome.status === 403;
    return observation(
      "network/egress-proxy",
      "network",
      denied ? "denied" : "unavailable",
      null,
      denied
        ? `PROBE_AUTH_FAILURE: ${httpDetail(source, input.outcome.status)}`
        : `UNREACHABLE: ${httpDetail(source, input.outcome.status)}`,
      provenanceOf(source, null, input.outcome.observedAt, "live_probe"),
    );
  }
  return observation(
    "network/egress-proxy",
    "network",
    "unavailable",
    null,
    // F273-01: bounded taxonomy code only — the raw transport message is
    // never echoed (it can embed URLs/headers/credentials).
    `UNREACHABLE: transport failure reading ${source}: ${transportErrorCode(input.outcome.message)}`,
    provenanceOf(source, null, input.outcome.observedAt, "live_probe"),
  );
}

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

// ---------------------------------------------------------------------------
// 资源→计算 — lease cost (modeled on `LeaseLike.offer` + measured usage)
// ---------------------------------------------------------------------------

export interface ComputeCostSource {
  lease_id: string;
  offer?: { instance_type?: string; price_per_hour?: number; currency?: string } | null;
  /** Real measured spending, when the owner actually accounted it. */
  usage: { measured_hours: number; amount: number; currency: string } | null;
  observedAt?: string;
}

export interface ComputeCostValue {
  lease_id: string;
  instance_type: string | null;
  offered_price_per_hour: number | null;
  offered_currency: string | null;
  spent_cost: { amount: number; currency: string; measured_hours: number } | null;
  spent_cost_measurement: "measured" | "not_measured";
}

export interface ComputeCostProjectionInput {
  objectId: string;
  tenant: string | null;
  outcome: ReadOutcome<ComputeCostSource>;
  now?: Date | string;
  maxAgeSeconds?: number;
}

/**
 * Compute cost projection: the offered price is a snapshot from the lease
 * offer; real spent cost exists only from measured usage. The offer NEVER
 * fills the spent-cost field.
 */
export function projectComputeCostObservation(
  input: ComputeCostProjectionInput,
): ConsoleObservation<ComputeCostValue | null> {
  const source = "control-plane:/v1/leases";
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — success reads fail closed to UNKNOWN with the
  // caller expiry preserved; failed reads keep UNAVAILABLE/DENIED.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  if (incomplete && input.outcome.kind === "ok") {
    return incompleteWindowObservation<ComputeCostValue>(
      input.objectId,
      "compute",
      source,
      input.tenant,
      input.outcome.observedAt,
      "owner_api",
    );
  }
  if (input.outcome.kind !== "ok") {
    return projectReadOutcome<ComputeCostSource>({
      objectId: input.objectId,
      ownerDomain: "compute",
      source,
      tenant: input.tenant,
      outcome: input.outcome,
      freshness,
    }) as ConsoleObservation<ComputeCostValue | null>;
  }
  const raw = input.outcome.value;
  const value: ComputeCostValue = {
    lease_id: raw.lease_id,
    instance_type: raw.offer?.instance_type ?? null,
    offered_price_per_hour: raw.offer?.price_per_hour ?? null,
    offered_currency: raw.offer?.currency ?? null,
    spent_cost: raw.usage ? { amount: raw.usage.amount, currency: raw.usage.currency, measured_hours: raw.usage.measured_hours } : null,
    spent_cost_measurement: raw.usage ? "measured" : "not_measured",
  };
  return projectReadOutcome<ComputeCostValue>({
    objectId: input.objectId,
    ownerDomain: "compute",
    source,
    tenant: input.tenant,
    outcome: { kind: "ok", value, observedAt: input.outcome.observedAt },
    freshness,
  });
}

// ---------------------------------------------------------------------------
// 集成→接入 — provider capability status (code vs configured vs live)
// ---------------------------------------------------------------------------

export interface ProviderStatusProjectionInput {
  name: string;
  code_installed: boolean;
  configured: boolean;
  live_verified: boolean;
  verified_at: string | null;
  now?: Date | string;
  maxAgeSeconds?: number;
}

export interface ProviderStatusValue {
  name: string;
  code_installed: boolean;
  configured: boolean;
  live_verified: boolean;
}

/**
 * Provider projection: code installed / configured / live verified are three
 * different facts. A configured-but-never-verified provider stays UNKNOWN
 * and can never render as online/available. F273-05: a live KNOWN claim
 * additionally requires a non-null verification timestamp (a bare
 * `live_verified:true` flag is UNKNOWN) and, when a freshness window is
 * declared, a verification within it (older proof is STALE).
 */
export function projectProviderStatus(input: ProviderStatusProjectionInput): ConsoleObservation<ProviderStatusValue | null> {
  const source = `provider-registry:${input.name}`;
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — the live verification cannot be judged current
  // and fails closed to UNKNOWN; the config-only UNKNOWN path is unchanged.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  const value: ProviderStatusValue = {
    name: input.name,
    code_installed: input.code_installed,
    configured: input.configured,
    live_verified: input.live_verified,
  };
  if (input.live_verified) {
    // F273-05: no timestamp, no live proof — the bare flag is not evidence.
    if (input.verified_at == null) {
      return observation(
        `provider/${input.name}`,
        "provider",
        "unknown",
        null,
        `LIVE_VERIFICATION_UNPROVEN: ${input.name} claims live_verified without a verification timestamp; not displayed as KNOWN`,
        provenanceOf(source, null, null, "configured_only"),
      );
    }
    // F284-02: the verification stamp must parse even without a declared
    // freshness window — a malformed stamp is no verification evidence.
    if (!isParseableTimestamp(input.verified_at)) {
      return observation(
        `provider/${input.name}`,
        "provider",
        "unknown",
        null,
        `LIVE_VERIFICATION_UNTRUSTED: ${input.name} carries a malformed or unparseable verification timestamp; not displayed as KNOWN`,
        provenanceOf(source, null, input.verified_at, "configured_only"),
      );
    }
    // F296-P2-2: an incomplete freshness window can neither confirm nor
    // refute verification currency — the caller-declared expiry is not
    // silently discarded and the provider is never rendered KNOWN from a
    // half window.
    if (incomplete) {
      return incompleteWindowObservation<ProviderStatusValue>(
        `provider/${input.name}`,
        "provider",
        source,
        null,
        input.verified_at,
        "configured_only",
      );
    }
    const trust = timestampTrust(input.verified_at, freshness);
    if (trust === "stale") {
      return observation(
        `provider/${input.name}`,
        "provider",
        "stale",
        value,
        `live verification is older than ${freshness?.maxAgeSeconds}s; no longer current`,
        provenanceOf(source, null, input.verified_at, "owner_api"),
      );
    }
    // F284-02: a future verification stamp (no clock-skew allowance in the
    // frozen spec) or an invalid freshness window fails closed — not KNOWN.
    if (trust === "untrusted") {
      return observation(
        `provider/${input.name}`,
        "provider",
        "unknown",
        null,
        `LIVE_VERIFICATION_UNTRUSTED: ${input.name} verification is in the future or the freshness window is invalid; not displayed as KNOWN`,
        provenanceOf(source, null, input.verified_at, "configured_only"),
      );
    }
    return observation(
      `provider/${input.name}`,
      "provider",
      "known",
      value,
      null,
      provenanceOf(source, null, input.verified_at, "owner_api"),
    );
  }
  const detail = input.configured
    ? `CONFIGURED_NOT_LIVE_VERIFIED: ${input.name} is configured but has no live verification`
    : `CODE_ONLY: ${input.name} provider code is installed but not configured`;
  // The configuration facts themselves are observed data; only the live
  // dimension is unknown, so the value stays visible with live_verified:false
  // (keepValue) — still passing the single output-boundary scrubbing (F284-01).
  return observation(
    `provider/${input.name}`,
    "provider",
    "unknown",
    value,
    detail,
    provenanceOf(source, null, null, "configured_only"),
    { keepValue: true },
  );
}

// ---------------------------------------------------------------------------
// 资源→计算 / 环境 — NodeImage vs RuntimeRevision identity separation
// ---------------------------------------------------------------------------

export interface NodeImageProjectionInput {
  outcome: ReadOutcome<{ revisions: unknown[]; active_revision_id: string | null }>;
  now?: Date | string;
  maxAgeSeconds?: number;
}

/** Node-image revisions always project under the node_image owner domain. */
export function projectNodeImages(input: NodeImageProjectionInput): ConsoleObservation<unknown> {
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — success reads fail closed to UNKNOWN with the
  // caller expiry preserved; failed reads keep UNAVAILABLE/DENIED.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  if (incomplete && input.outcome.kind === "ok") {
    return incompleteWindowObservation(
      "compute/node-images",
      OWNER_DOMAIN_NODE_IMAGE,
      "control-plane:/v1/node-images",
      null,
      input.outcome.observedAt,
      "owner_api",
    );
  }
  return projectReadOutcome({
    objectId: "compute/node-images",
    ownerDomain: OWNER_DOMAIN_NODE_IMAGE,
    source: "control-plane:/v1/node-images",
    tenant: null,
    outcome: input.outcome,
    freshness,
  });
}

export interface RuntimeRevisionProjectionInput {
  /** Known revision ID/context link; null means "no addressable revision". */
  revisionId: string | null;
  outcome: ReadOutcome<{ revision_id: string; repository: string; digest: string } | null>;
  now?: Date | string;
  maxAgeSeconds?: number;
}

/**
 * RuntimeRevision detail projection: distinct owner domain from NodeImage;
 * without a known ID there is no revision inventory (no public list —
 * address by known ID/context link only).
 */
export function projectRuntimeRevisionDetail(input: RuntimeRevisionProjectionInput): ConsoleObservation<unknown> {
  // F296-P2-2: a half-declared window (maxAgeSeconds without now, or vice
  // versa) is incomplete — success reads fail closed to UNKNOWN with the
  // caller expiry preserved; failed reads keep UNAVAILABLE/DENIED.
  const { freshness, incomplete } = resolveFreshness(input.now, input.maxAgeSeconds);
  const source = `admin:/api/v1/runtime-revisions/${input.revisionId ?? "by-known-id"}`;
  if (input.revisionId == null) {
    return observation(
      "environment/runtime-revision",
      OWNER_DOMAIN_RUNTIME_REVISION,
      "unknown",
      null,
      "RuntimeRevision list not available: address by known ID/context link only",
      provenanceOf(source, null, null, "configured_only"),
    );
  }
  if (incomplete && input.outcome.kind === "ok") {
    return incompleteWindowObservation(
      `environment/runtime-revision/${input.revisionId}`,
      OWNER_DOMAIN_RUNTIME_REVISION,
      source,
      null,
      input.outcome.observedAt,
      "owner_api",
    );
  }
  return projectReadOutcome({
    objectId: `environment/runtime-revision/${input.revisionId}`,
    ownerDomain: OWNER_DOMAIN_RUNTIME_REVISION,
    source,
    tenant: null,
    outcome: input.outcome,
    freshness,
  });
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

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
 * - leaf-style: zero imports, zero I/O, zero timers — W01 can import it
 *   without modifying any current route.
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
 * - transport failure text is only ever surfaced as a bounded non-sensitive
 *   taxonomy code (F273-01: the raw `transport_error.message` — which can
 *   embed URLs, headers or credentials — is never echoed into any detail or
 *   provenance field, and every projected free text passes a string-level
 *   credential scrubber);
 * - optional OCI/npm/PyPI reuse without live scoped owner telemetry is
 *   UNKNOWN — hits/bytes savings are never invented (absent `not_measured`
 *   telemetry is never coerced to zeros; F273-03: KNOWN additionally requires
 *   a non-null authenticated caller tenant, a matching non-null telemetry
 *   tenant stamp and `owner_api` telemetry authority — null/foreign/unproven
 *   scopes fail closed with zero metric disclosure);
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
 * Deep-copy `value` replacing values under secret-like keys with
 * "[REDACTED]". Key-based, conservative, and never echoes the original
 * material anywhere in a projection.
 */
export function redactSecretMaterial<T>(value: T): T {
  return walkSecrets(value, new WeakSet<object>()) as T;
}

function walkSecrets(raw: unknown, seen: WeakSet<object>): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  if (raw instanceof Date) return raw;
  if (seen.has(raw)) return "[circular]";
  seen.add(raw);
  if (Array.isArray(raw)) return raw.map((item) => walkSecrets(item, seen));
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(raw as Record<string, unknown>)) {
    out[key] = SECRET_KEY_PATTERN.test(key) ? "[REDACTED]" : walkSecrets(child, seen);
  }
  return out;
}

/**
 * F273-01: string-level credential scrubber applied to EVERY projected free
 * text (detail lines and provenance source labels). Unlike
 * `redactSecretMaterial` (object keys), this scrubs credential material
 * inside plain strings: URL query credentials, Authorization/Bearer headers,
 * `key=value`/`key: value` secret pairs and userinfo in URLs.
 */
export function redactCredentialMaterial(text: string): string {
  return text
    // URL query parameters carrying credentials: ?token=...&api_key=...
    .replace(
      /([?&][A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[-_]?key|access[-_]?key|credential|auth|signature|sid)[A-Za-z0-9_.-]*=)[^&\s]+/gi,
      "$1[REDACTED]",
    )
    // Authorization-style header/challenge: "Authorization: Bearer xxx"
    .replace(/(authorization[ \t]*[:=][ \t]*)\S+(?:[ \t]+\S+)?/gi, "$1[REDACTED]")
    // key=value / key: value credential pairs: "token=abc", "password: xyz"
    .replace(
      /\b(token|secret|password|passwd|api[_-]?key|access[_-]?token|credential|cookie|sid)\b([ \t]*[:=][ \t]*)\S+/gi,
      "$1$2[REDACTED]",
    )
    // userinfo in URLs: https://user:pass@host
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, "$1[REDACTED]:[REDACTED]@");
}

/**
 * F273-01: bounded non-sensitive transport error taxonomy. Only a recognized
 * errno/TLS code token may surface in a projection; the raw transport
 * message (which can embed URLs, headers or credentials) is never echoed.
 */
const TRANSPORT_ERROR_CODE_PATTERN =
  /\b(ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETRESET|EPROTO|EPIPE|EACCES|ABORT_ERR|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|ERR_TLS_CERT_ALTNAME_INVALID|ERR_[A-Z0-9_]{3,30})\b/;

export function transportErrorCode(message: string): string {
  const match = TRANSPORT_ERROR_CODE_PATTERN.exec(String(message ?? ""));
  return match?.[1] ?? "transport_error";
}

// ---------------------------------------------------------------------------
// Generic outcome → observation projection
// ---------------------------------------------------------------------------

function isObservedAtStale(observedAt: string | null | undefined, freshness: ObservationFreshness | undefined): boolean {
  if (observedAt == null || freshness == null) return false;
  const at = Date.parse(observedAt);
  const now = typeof freshness.now === "string" ? Date.parse(freshness.now) : freshness.now.getTime();
  if (Number.isNaN(at) || Number.isNaN(now)) return false;
  return now - at > freshness.maxAgeSeconds * 1000;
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
): ConsoleObservation<V | null> {
  return {
    object_id: objectId,
    owner_domain: ownerDomain,
    state,
    value: state === "unavailable" || state === "denied" || state === "unknown" ? null : value,
    // F273-01: every human-readable detail line passes the credential
    // scrubber, so no transport/HTTP failure text can leak secret material.
    detail: detail == null ? null : redactCredentialMaterial(detail),
    provenance,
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
  const value = redactSecretMaterial(outcome.value);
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
  if (Array.isArray(value) && value.length === 0) {
    if (isObservedAtStale(outcome.observedAt, freshness)) {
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
  if (isObservedAtStale(outcome.observedAt, freshness)) {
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

export interface JobSummaryProjectionInput {
  tenant: string | null;
  outcome: ReadOutcome<JobSummaryRow[]>;
  now?: Date | string;
  maxAgeSeconds?: number;
}

/** Overview Job counts: failed/denied CP reads are never `jobs_total: 0`. */
export function projectJobSummary(input: JobSummaryProjectionInput): ConsoleObservation<JobSummaryValue | null> {
  const freshness: ObservationFreshness | undefined =
    input.now != null && input.maxAgeSeconds != null ? { now: input.now, maxAgeSeconds: input.maxAgeSeconds } : undefined;
  const source = "control-plane:/v1/jobs";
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
    if (isObservedAtStale(input.outcome.observedAt, freshness)) {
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
    const state = row.state ?? "?";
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
      redactSecretMaterial(value),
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
  const freshness: ObservationFreshness | undefined =
    input.now != null && input.maxAgeSeconds != null ? { now: input.now, maxAgeSeconds: input.maxAgeSeconds } : undefined;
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
      if (isObservedAtStale(observedAt, freshness)) {
        return observation(
          "network/egress-proxy",
          "network",
          "stale",
          probe,
          `listener observation is older than ${freshness?.maxAgeSeconds}s; no longer current`,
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
  /** Tenant stamp carried by the telemetry envelope provenance (F273-03). */
  telemetry_tenant?: string | null;
  /** Authority assertion of the telemetry envelope; only "owner_api" proves scoped owner telemetry (F273-03). */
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
  // F273-03: scoped-owner provenance gate — no metrics may be disclosed
  // before the consumer scope is authenticated, aligned and authoritative.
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
    redactSecretMaterial(value),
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
  const freshness: ObservationFreshness | undefined =
    input.now != null && input.maxAgeSeconds != null ? { now: input.now, maxAgeSeconds: input.maxAgeSeconds } : undefined;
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
  const freshness: ObservationFreshness | undefined =
    input.now != null && input.maxAgeSeconds != null ? { now: input.now, maxAgeSeconds: input.maxAgeSeconds } : undefined;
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
    if (isObservedAtStale(input.verified_at, freshness)) {
      return observation(
        `provider/${input.name}`,
        "provider",
        "stale",
        redactSecretMaterial(value),
        `live verification is older than ${freshness?.maxAgeSeconds}s; no longer current`,
        provenanceOf(source, null, input.verified_at, "owner_api"),
      );
    }
    return observation(
      `provider/${input.name}`,
      "provider",
      "known",
      redactSecretMaterial(value),
      null,
      provenanceOf(source, null, input.verified_at, "owner_api"),
    );
  }
  const detail = input.configured
    ? `CONFIGURED_NOT_LIVE_VERIFIED: ${input.name} is configured but has no live verification`
    : `CODE_ONLY: ${input.name} provider code is installed but not configured`;
  // The configuration facts themselves are observed data; only the live
  // dimension is unknown, so the value stays visible with live_verified:false.
  return {
    object_id: `provider/${input.name}`,
    owner_domain: "provider",
    state: "unknown",
    value: redactSecretMaterial(value),
    detail,
    provenance: provenanceOf(source, null, null, "configured_only"),
  };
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
  const freshness: ObservationFreshness | undefined =
    input.now != null && input.maxAgeSeconds != null ? { now: input.now, maxAgeSeconds: input.maxAgeSeconds } : undefined;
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
  const freshness: ObservationFreshness | undefined =
    input.now != null && input.maxAgeSeconds != null ? { now: input.now, maxAgeSeconds: input.maxAgeSeconds } : undefined;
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

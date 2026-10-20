/** CQ06A: observation types and fixed owner-domain names. */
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


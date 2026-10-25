/**
 * T11 (#614) neutral reuse-catalog leaf types — the F0 cycle-break for the
 * reuse-catalog ↔ store import cycle (AD-6). This module is a LEAF: it holds
 * ONLY plain record/state/publication type definitions and the immutable
 * lifecycle vocabulary constants, importing nothing from the control-plane
 * package (only @ecf/contracts types). Both the catalog service
 * (../reuse-catalog.ts) and the store aggregate (./reuse-catalog-repository.ts,
 * ./store-contract.ts, ./sqlite.ts) resolve to THESE single definitions, so
 * `===` and structural identity hold across every import path. No store
 * schema/transaction/semantic content lives here — type/module movement only.
 */
import type {
  ReuseEvictionReason,
  ReuseSharingScope,
  Timestamp,
} from "@ecf/contracts";

// ---------------------------------------------------------------------------
// Lifecycle (L2 §9.3)
// ---------------------------------------------------------------------------

/** Persisted catalog states. ABSENT is the no-row state and is never stored. */
export const REUSE_CATALOG_STATES = [
  "FETCHING",
  "STAGING",
  "VERIFIED",
  "AVAILABLE",
  "REJECTED",
  "QUARANTINED",
  "EVICTING",
  "EVICTED",
] as const;
export type ReuseCatalogState = (typeof REUSE_CATALOG_STATES)[number];

/** Full §9.3 vocabulary; ABSENT surfaces only as a bounded lookup miss. */
export const REUSE_CATALOG_LIFECYCLE = ["ABSENT", ...REUSE_CATALOG_STATES] as const;

/**
 * Legal transitions. Store and service enforce the same map (defense in
 * depth): forward-only, terminal fail states accept nothing, and eviction is
 * reachable only from AVAILABLE. EVICTED → FETCHING is the single re-admission
 * edge and always opens a fresh monotonic publication epoch.
 */
export const REUSE_CATALOG_TRANSITIONS: Record<ReuseCatalogState, readonly ReuseCatalogState[]> = {
  FETCHING: ["STAGING", "REJECTED", "QUARANTINED"],
  STAGING: ["VERIFIED", "REJECTED", "QUARANTINED"],
  VERIFIED: ["AVAILABLE", "REJECTED", "QUARANTINED"],
  AVAILABLE: ["EVICTING"],
  EVICTING: ["EVICTED"],
  EVICTED: ["FETCHING"],
  REJECTED: [],
  QUARANTINED: [],
};

/** Publication outcomes recorded on the fenced reuse_catalog_publications row. */
export type ReuseCatalogPublicationOutcome = "open" | "published" | "rejected" | "quarantined" | "evicted";

/** Transition target → publication-bookkeeping outcome (single definition). */
export const REUSE_CATALOG_TRANSITION_OUTCOMES: Partial<Record<ReuseCatalogState, ReuseCatalogPublicationOutcome>> = {
  AVAILABLE: "published",
  REJECTED: "rejected",
  QUARANTINED: "quarantined",
  EVICTED: "evicted",
};

// ---------------------------------------------------------------------------
// Catalog-owned record shapes (storage shape: store/schema.ts tables)
// ---------------------------------------------------------------------------

/** One reusable-artifact catalog row: identity + publication/eviction state. */
export interface ReuseCatalogRecord {
  /** sha256 over the canonical identity JSON (T-001) — the row key. */
  fingerprint: string;
  /** Canonical identity JSON (T-001); equality guards fingerprint collisions. */
  canonical_json: string;
  ecosystem: string;
  object_kind: string;
  sharing_scope: ReuseSharingScope;
  /** Non-null exactly for tenant_private rows (participates in identity). */
  tenant_id: string | null;
  authority_id: string;
  size_bytes: number | null;
  state: ReuseCatalogState;
  /** Verified admission: publication requires this, fail closed. */
  verified: boolean;
  /** Verification facts (integrity evidence observed at verification time). */
  verification: unknown | null;
  /** Read-only admission metadata captured from the validated identity. */
  admission: unknown | null;
  /** Logical body reference; set only at the atomic publication confirm. */
  body_ref: string | null;
  /** Monotonic per-identity publication epoch (fence, starts at 1). */
  publication_epoch: number;
  /** Caller-supplied staging token owning the live publication (fence). */
  staging_token: string | null;
  rejection_code: string | null;
  reason: string | null;
  /** Bytes freed by eviction (§9.5) — null until EVICTED. */
  evicted_bytes: number | null;
  /** Bounded T-001 eviction reason vocabulary. */
  eviction_reason: ReuseEvictionReason | null;
  created_at: Timestamp;
  updated_at: Timestamp;
  available_at: Timestamp | null;
}

/** One publication attempt, fenced by (fingerprint, publication_epoch). */
export interface ReuseCatalogPublicationRecord {
  fingerprint: string;
  publication_epoch: number;
  staging_token: string;
  outcome: ReuseCatalogPublicationOutcome;
  created_at: Timestamp;
  updated_at: Timestamp;
}

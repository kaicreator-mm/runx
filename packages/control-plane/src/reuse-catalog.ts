/**
 * T-002 (#170) ReuseCatalogService — shared reusable-artifact catalog authority
 * (Frozen L2 §§3.1/4/9.3/9.4/11).
 *
 * Owns the catalog lifecycle (§9.3), fenced atomic publication and scoped
 * lookup over the reuse_catalog store tables. Consumes the T-001 contracts
 * (validateReusableArtifactIdentity / fingerprint / sharing scope) read-only;
 * body storage & eviction mechanics (T-003) drive the publication port below
 * without schema change, policy decisions (T-004) and telemetry (T-008) are
 * explicitly out of scope here.
 *
 * Failure model (pack §4): bounded codes, fail closed. Unknown state,
 * unverified admission and scope mismatch produce miss/rejection results —
 * never raw exceptions across this API boundary and never a guess. Digest
 * equality alone never grants entitlement: rows are keyed by the full typed
 * identity fingerprint, and authorization is checked BEFORE any reveal (§11.4).
 */
import {
  ReuseEvictionReasonSchema,
  validateReusableArtifactIdentity,
} from "@ecf/contracts";
import type {
  ReuseEvictionReason,
  ReuseSharingScope,
  Timestamp,
} from "@ecf/contracts";
import { defaultClock } from "./config.ts";
import type { Clock } from "./config.ts";
import { ReuseCatalogStoreError } from "./store/sqlite.ts";
import type { Store } from "./store/sqlite.ts";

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

// ---------------------------------------------------------------------------
// Bounded result types — never raw exceptions across this boundary (pack §4)
// ---------------------------------------------------------------------------

export type ReuseCatalogRejectionCode =
  | "invalid_identity"
  | "invalid_request"
  | "scope_denied"
  | "scope_not_admittable"
  | "identity_conflict"
  | "invalid_state_transition";

export type ReuseCatalogMissCode = "catalog_absent" | "not_available_yet" | "evicted";

/** Serve-able facts only: no canonical identity, no admission bookkeeping. */
export interface ReuseCatalogHit {
  fingerprint: string;
  body_ref: string;
  size_bytes: number | null;
  sharing_scope: ReuseSharingScope;
  tenant_id: string | null;
  publication_epoch: number;
  verification: unknown | null;
  available_at: Timestamp;
}

export type ReuseCatalogLookupResult =
  | { kind: "hit"; record: ReuseCatalogHit }
  | { kind: "miss"; code: ReuseCatalogMissCode }
  | { kind: "rejected"; code: ReuseCatalogRejectionCode; reason: string };

export type ReusePublicationOutcome =
  | { kind: "started"; fingerprint: string; publication_epoch: number; staging_token: string; state: ReuseCatalogState }
  | { kind: "replay"; fingerprint: string; publication_epoch: number; staging_token: string; state: ReuseCatalogState }
  | { kind: "rejected"; code: ReuseCatalogRejectionCode; reason: string };

export type ReuseTransitionOutcome =
  | { kind: "advanced"; fingerprint: string; state: ReuseCatalogState; record: ReuseCatalogRecord }
  | { kind: "rejected"; code: ReuseCatalogRejectionCode; reason: string };

// ---------------------------------------------------------------------------
// Publication port — T-003 storage mechanics plug in here, no schema change
// ---------------------------------------------------------------------------

/**
 * The staging/verification/confirm surface the storage layer (T-003) drives.
 * `stagingToken` is minted by the caller when opening a publication; every
 * subsequent call is fenced by it together with the publication epoch, so a
 * raced or stale writer can never drive a publication it does not own.
 */
export interface ReusePublicationPort {
  /** Open (or idempotently replay) the publication of one validated identity. */
  beginPublication(input: { identity: unknown; stagingToken: string; now?: Timestamp }): ReusePublicationOutcome;
  /** FETCHING → STAGING: origin fetch began streaming into staging. */
  recordStaging(input: { fingerprint: string; stagingToken: string; now?: Timestamp }): ReuseTransitionOutcome;
  /**
   * STAGING → VERIFIED: exact integrity verification result input. Publication
   * stays impossible until this succeeds (fail closed on unverified admission).
   */
  recordVerification(input: {
    fingerprint: string;
    stagingToken: string;
    verification: unknown;
    sizeBytes?: number | null;
    now?: Timestamp;
  }): ReuseTransitionOutcome;
  /**
   * VERIFIED → AVAILABLE: the ONE atomic exposure step. Requires the verified
   * flag and a confirmed body reference; until it commits, lookup misses.
   */
  confirmPublication(input: {
    fingerprint: string;
    stagingToken: string;
    bodyRef: string;
    now?: Timestamp;
  }): ReuseTransitionOutcome;
  /** Live state → REJECTED | QUARANTINED (terminal, bounded reason). */
  rejectPublication(input: {
    fingerprint: string;
    stagingToken: string;
    outcome: "REJECTED" | "QUARANTINED";
    code?: string | null;
    reason: string;
    now?: Timestamp;
  }): ReuseTransitionOutcome;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface ReuseCatalogServiceDeps {
  store: Store;
  clock?: Clock;
}

const STAGING_TOKEN_MAX = 128;
const BODY_REF_MAX = 512;

export class ReuseCatalogService implements ReusePublicationPort {
  private readonly store: Store;
  private readonly clock: Clock;

  constructor(deps: ReuseCatalogServiceDeps) {
    this.store = deps.store;
    this.clock = deps.clock ?? defaultClock;
  }

  private at(now?: Timestamp): Timestamp {
    return now ?? this.clock();
  }

  private static validToken(token: string): boolean {
    return typeof token === "string" && token.length >= 1 && token.length <= STAGING_TOKEN_MAX;
  }

  /** Map store-layer bounded errors onto the bounded rejection vocabulary. */
  private static rejection(err: unknown, code: ReuseCatalogRejectionCode): { kind: "rejected"; code: ReuseCatalogRejectionCode; reason: string } {
    if (err instanceof ReuseCatalogStoreError) {
      if (err.code === "conflict") {
        return { kind: "rejected", code: "identity_conflict", reason: err.message };
      }
      if (err.code === "invalid_state" || err.code === "fence" || err.code === "not_found") {
        return { kind: "rejected", code: "invalid_state_transition", reason: err.message };
      }
      return { kind: "rejected", code, reason: err.message };
    }
    throw err; // programming/unexpected errors are never masked as domain codes
  }

  private static bounded(err: unknown): ReuseTransitionOutcome {
    return ReuseCatalogService.rejection(err, "invalid_request");
  }

  private static boundedPublication(err: unknown): ReusePublicationOutcome {
    return ReuseCatalogService.rejection(err, "invalid_request");
  }

  beginPublication(input: { identity: unknown; stagingToken: string; now?: Timestamp }): ReusePublicationOutcome {
    const at = this.at(input.now);
    if (!ReuseCatalogService.validToken(input.stagingToken)) {
      return { kind: "rejected", code: "invalid_request", reason: "staging token must be a non-empty bounded string" };
    }
    const validated = validateReusableArtifactIdentity(input.identity);
    if (!validated.ok) {
      return { kind: "rejected", code: "invalid_identity", reason: validated.reason };
    }
    const identity = validated.identity;
    if (identity.sharing_scope === "local_ephemeral") {
      return {
        kind: "rejected",
        code: "scope_not_admittable",
        reason: "local_ephemeral identities are per-worker and never admitted to the shared catalog",
      };
    }
    const record: ReuseCatalogRecord = {
      fingerprint: validated.fingerprint,
      canonical_json: validated.canonical_json,
      ecosystem: identity.ecosystem,
      object_kind: identity.object_kind,
      sharing_scope: identity.sharing_scope,
      tenant_id: identity.tenant_id ?? null,
      authority_id: identity.source_authority.authority_id,
      size_bytes: identity.size_bytes ?? null,
      state: "FETCHING",
      verified: false,
      verification: null,
      admission: {
        integrity_algorithm: identity.integrity.algorithm,
        integrity_evidence_kind: identity.integrity.evidence_kind,
        authorization_class: identity.source_authority.authorization_class,
      },
      body_ref: null,
      publication_epoch: 1,
      staging_token: input.stagingToken,
      rejection_code: null,
      reason: null,
      evicted_bytes: null,
      eviction_reason: null,
      created_at: at,
      updated_at: at,
      available_at: null,
    };
    try {
      const claim = this.store.claimReuseCatalogPublication({ record, stagingToken: input.stagingToken, now: at });
      return {
        kind: claim.kind === "replayed" ? "replay" : "started",
        fingerprint: claim.record.fingerprint,
        publication_epoch: claim.record.publication_epoch,
        staging_token: claim.record.staging_token ?? input.stagingToken,
        state: claim.record.state,
      };
    } catch (err) {
      return ReuseCatalogService.boundedPublication(err);
    }
  }

  recordStaging(input: { fingerprint: string; stagingToken: string; now?: Timestamp }): ReuseTransitionOutcome {
    const at = this.at(input.now);
    try {
      const record = this.store.transitionReuseCatalog({
        fingerprint: input.fingerprint,
        from: "FETCHING",
        to: "STAGING",
        publicationEpoch: this.epochOf(input.fingerprint),
        stagingToken: input.stagingToken,
        updatedAt: at,
      });
      return { kind: "advanced", fingerprint: record.fingerprint, state: record.state, record };
    } catch (err) {
      return ReuseCatalogService.bounded(err);
    }
  }

  recordVerification(input: {
    fingerprint: string;
    stagingToken: string;
    verification: unknown;
    sizeBytes?: number | null;
    now?: Timestamp;
  }): ReuseTransitionOutcome {
    const at = this.at(input.now);
    if (input.verification == null) {
      return { kind: "rejected", code: "invalid_request", reason: "verification result input is required" };
    }
    if (input.sizeBytes != null && (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0)) {
      return { kind: "rejected", code: "invalid_request", reason: "sizeBytes must be a non-negative safe integer" };
    }
    try {
      const record = this.store.transitionReuseCatalog({
        fingerprint: input.fingerprint,
        from: "STAGING",
        to: "VERIFIED",
        publicationEpoch: this.epochOf(input.fingerprint),
        stagingToken: input.stagingToken,
        patch: { verified: true, verification: input.verification, size_bytes: input.sizeBytes ?? null },
        updatedAt: at,
      });
      return { kind: "advanced", fingerprint: record.fingerprint, state: record.state, record };
    } catch (err) {
      return ReuseCatalogService.bounded(err);
    }
  }

  confirmPublication(input: {
    fingerprint: string;
    stagingToken: string;
    bodyRef: string;
    now?: Timestamp;
  }): ReuseTransitionOutcome {
    const at = this.at(input.now);
    if (typeof input.bodyRef !== "string" || input.bodyRef.length === 0 || input.bodyRef.length > BODY_REF_MAX) {
      return { kind: "rejected", code: "invalid_request", reason: "bodyRef must be a non-empty bounded reference" };
    }
    try {
      const record = this.store.transitionReuseCatalog({
        fingerprint: input.fingerprint,
        from: "VERIFIED",
        to: "AVAILABLE",
        publicationEpoch: this.epochOf(input.fingerprint),
        stagingToken: input.stagingToken,
        patch: { body_ref: input.bodyRef },
        updatedAt: at,
      });
      return { kind: "advanced", fingerprint: record.fingerprint, state: record.state, record };
    } catch (err) {
      return ReuseCatalogService.bounded(err);
    }
  }

  rejectPublication(input: {
    fingerprint: string;
    stagingToken: string;
    outcome: "REJECTED" | "QUARANTINED";
    code?: string | null;
    reason: string;
    now?: Timestamp;
  }): ReuseTransitionOutcome {
    const at = this.at(input.now);
    const current = this.store.getReuseCatalogRecord(input.fingerprint);
    if (current == null) {
      return { kind: "rejected", code: "invalid_state_transition", reason: "catalog row is absent" };
    }
    try {
      const record = this.store.transitionReuseCatalog({
        fingerprint: input.fingerprint,
        from: current.state,
        to: input.outcome,
        publicationEpoch: current.publication_epoch,
        stagingToken: input.stagingToken,
        patch: { rejection_code: input.code ?? null, reason: input.reason },
        updatedAt: at,
      });
      return { kind: "advanced", fingerprint: record.fingerprint, state: record.state, record };
    } catch (err) {
      return ReuseCatalogService.bounded(err);
    }
  }

  /** AVAILABLE → EVICTING (in-flight eviction pin; no longer served). */
  beginEviction(input: { fingerprint: string; reason: ReuseEvictionReason; now?: Timestamp }): ReuseTransitionOutcome {
    const at = this.at(input.now);
    const reason = ReuseEvictionReasonSchema.safeParse(input.reason);
    if (!reason.success) {
      return { kind: "rejected", code: "invalid_request", reason: "eviction reason is outside the bounded vocabulary" };
    }
    const current = this.store.getReuseCatalogRecord(input.fingerprint);
    if (current == null) {
      return { kind: "rejected", code: "invalid_state_transition", reason: "catalog row is absent" };
    }
    try {
      const record = this.store.transitionReuseCatalog({
        fingerprint: input.fingerprint,
        from: "AVAILABLE",
        to: "EVICTING",
        publicationEpoch: current.publication_epoch,
        stagingToken: current.staging_token,
        patch: { eviction_reason: reason.data },
        updatedAt: at,
      });
      return { kind: "advanced", fingerprint: record.fingerprint, state: record.state, record };
    } catch (err) {
      return ReuseCatalogService.bounded(err);
    }
  }

  /** EVICTING → EVICTED: record bytes freed + bounded reason (§9.5). */
  completeEviction(input: {
    fingerprint: string;
    reason: ReuseEvictionReason;
    bytesFreed: number | null;
    now?: Timestamp;
  }): ReuseTransitionOutcome {
    const at = this.at(input.now);
    const reason = ReuseEvictionReasonSchema.safeParse(input.reason);
    if (!reason.success) {
      return { kind: "rejected", code: "invalid_request", reason: "eviction reason is outside the bounded vocabulary" };
    }
    if (input.bytesFreed != null && (!Number.isSafeInteger(input.bytesFreed) || input.bytesFreed < 0)) {
      return { kind: "rejected", code: "invalid_request", reason: "bytesFreed must be a non-negative safe integer" };
    }
    const current = this.store.getReuseCatalogRecord(input.fingerprint);
    if (current == null) {
      return { kind: "rejected", code: "invalid_state_transition", reason: "catalog row is absent" };
    }
    try {
      const record = this.store.transitionReuseCatalog({
        fingerprint: input.fingerprint,
        from: "EVICTING",
        to: "EVICTED",
        publicationEpoch: current.publication_epoch,
        stagingToken: current.staging_token,
        patch: { evicted_bytes: input.bytesFreed, eviction_reason: reason.data },
        updatedAt: at,
      });
      return { kind: "advanced", fingerprint: record.fingerprint, state: record.state, record };
    } catch (err) {
      return ReuseCatalogService.bounded(err);
    }
  }

  /**
   * Scoped lookup (§11.1/§11.4): validates the typed identity, refuses
   * fingerprint/canonical drift, checks authorization BEFORE any reveal, and
   * serves only AVAILABLE+verified rows. Everything else is a bounded miss.
   */
  lookup(input: { identity: unknown; requesterTenant: string | null }): ReuseCatalogLookupResult {
    const validated = validateReusableArtifactIdentity(input.identity);
    if (!validated.ok) {
      return { kind: "rejected", code: "invalid_identity", reason: validated.reason };
    }
    const row = this.store.getReuseCatalogRecord(validated.fingerprint);
    if (row == null) return { kind: "miss", code: "catalog_absent" };
    // Fingerprint collision with a different canonical identity: fail closed.
    if (row.canonical_json !== validated.canonical_json) {
      return {
        kind: "rejected",
        code: "identity_conflict",
        reason: "fingerprint collision with a different canonical reusable-artifact identity",
      };
    }
    // Authorization BEFORE reveal (digest equality is never entitlement).
    if (row.sharing_scope === "tenant_private" && (input.requesterTenant ?? null) !== (row.tenant_id ?? null)) {
      return {
        kind: "rejected",
        code: "scope_denied",
        reason: "tenant_private catalog row is not visible to another tenant scope",
      };
    }
    if (row.sharing_scope === "local_ephemeral") {
      return { kind: "rejected", code: "scope_denied", reason: "local_ephemeral rows are never shared" };
    }
    if (row.state === "EVICTED") return { kind: "miss", code: "evicted" };
    if (row.state !== "AVAILABLE" || !row.verified || row.body_ref == null) {
      return { kind: "miss", code: "not_available_yet" };
    }
    return {
      kind: "hit",
      record: {
        fingerprint: row.fingerprint,
        body_ref: row.body_ref,
        size_bytes: row.size_bytes,
        sharing_scope: row.sharing_scope,
        tenant_id: row.tenant_id,
        publication_epoch: row.publication_epoch,
        verification: row.verification,
        available_at: row.available_at ?? row.updated_at,
      },
    };
  }

  /** Non-terminal publications: the crash-recovery surface (never serve-able). */
  listRecoverablePublications(): ReuseCatalogRecord[] {
    return this.store.listUnfinishedReuseCatalog();
  }

  /** Current publication epoch for a fingerprint (1 when the row is absent). */
  private epochOf(fingerprint: string): number {
    return this.store.getReuseCatalogRecord(fingerprint)?.publication_epoch ?? 1;
  }
}

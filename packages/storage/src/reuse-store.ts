/**
 * T-003 (#171) ReuseObjectStore — shared reuse object store, physical-byte
 * accounting and eviction core (Frozen L2 §§4.4/9.1-9.6/11).
 *
 * Built ALONGSIDE the existing CacheManager (P8): it reuses the StorageBackend
 * abstraction (oss/fs/mem) without forking it and never touches cache.ts
 * semantics. All objects live strictly under the dedicated `reuse/` namespace
 * (§4.4 layout, see reuse-keys.ts); durable Product namespaces are structurally
 * unreachable by every listing/deletion/eviction surface here.
 *
 * Authority invariants (pack §4, fail closed):
 * - verified-before-publish: a body is streamed to staging while being hashed
 *   and is published only after its digest (and declared size) verify against
 *   the T-001 identity; unverified/incomplete staging is never served;
 * - scope+tenant verified before serve: lookup re-validates the typed identity
 *   and checks the requester against the tenant binding; the physical key is
 *   never an authorization decision (§11.4);
 * - quota/eviction never touch durable namespaces: budgets reject admission
 *   (bypass-with-reason), eviction selects only reuse-namespace objects;
 * - in-flight lease/pin: an active stream/read pins its object; physical
 *   deletion of a pinned object is refused (`in_use`), never truncating a serve;
 * - bounded failure codes across the API boundary —
 *     staging_failed  : staging/backing-store write failures, invalid admission input
 *     verify_failed   : digest or declared-size mismatch (staging cleaned)
 *     not_found       : lookup/read miss (includes unavailable-treated-as-miss)
 *     scope_denied    : cross-tenant/cross-scope, durable-namespace or unsafe-key attempts
 *     quota_exceeded  : global / per-tenant / per-object budget rejection
 *     in_use          : deletion attempted on a pinned object
 *     invalid_input   : malformed operation input (T-010 R1-F7; never a throw)
 *   with bounded reason strings; no raw backend error escapes;
 * - physical-byte accounting per §9.6: every byte figure comes from backend
 *   measurements (exact head sizes); unavailable history stays null — missing
 *   measurement is never coerced to zero and never fabricated.
 *
 * The optional `publicationSink` is the storage-side port to the T-002 catalog
 * (structurally compatible with control-plane's ReusePublicationPort); it is
 * wired by T-010 — this package never imports control-plane.
 */
import { createHash, randomUUID } from "node:crypto";
import type {
  MeasurementQuality,
  ReuseEvictionReason,
  ReuseEcosystem,
  ReuseIntegrityAlgorithm,
  ReuseObjectKind,
  StorageBackend,
  StorageObjectMeta,
  Timestamp,
} from "@ecf/contracts";
import { nowIso, ReuseEvictionReasonSchema, validateReusableArtifactIdentity } from "@ecf/contracts";
import { assertSafeKey } from "./keys.ts";
import {
  isReuseKey,
  parseReuseKey,
  REUSE_ROOT_PREFIX,
  REUSE_V1_STAGING_PREFIX,
  reuseKeyForIdentity,
} from "./reuse-keys.ts";

// ---------------------------------------------------------------------------
// Bounded vocabulary
// ---------------------------------------------------------------------------

/**
 * Closed store-op failure vocabulary (T003-FAIL-01). `invalid_input` was added
 * by T-010 for the R1-F7 deferred finding: malformed operation input (e.g. an
 * evict reason outside the T-001 vocabulary) surfaces as a bounded rejection
 * instead of a thrown error across this API boundary.
 */
export type ReuseStoreFailureCode =
  | "staging_failed"
  | "verify_failed"
  | "not_found"
  | "scope_denied"
  | "quota_exceeded"
  | "in_use"
  | "invalid_input";

export interface ReuseStoreRejection {
  kind: "rejected";
  code: ReuseStoreFailureCode;
  reason: string;
}

/**
 * §9.4 admission budgets; every field optional, all enforced pre-publication.
 */
export interface ReuseStoreBudgets {
  /** Maximum total retained reuse bytes (shared_public + tenant_private). */
  globalMaxBytes?: number;
  /** Maximum retained bytes per tenant_private tenant. */
  perTenantMaxBytes?: number;
  /** Maximum size of a single admitted object. */
  maxObjectBytes?: number;
  /**
   * R1-F3-partial bound (deferred from T-003 to T-010): bytes reserved per
   * IN-FLIGHT admission whose identity declares no size_bytes. Without this,
   * concurrent undeclared-size admissions reserve zero against the budgets
   * during staging — each still verifies and counts its own byte total at
   * completion (unbounded-during-flight, exact-at-completion), which stays the
   * documented behavior when this field is absent.
   */
  undeclaredSizeReservationBytes?: number;
}

/**
 * R1-F4 bounds (deferred from T-003 to T-010): concurrent staging session cap
 * and the default age bound for staging garbage collection.
 */
export interface ReuseStagingLimits {
  /** Maximum simultaneously open staging sessions (fail closed beyond it). */
  maxConcurrentSessions?: number;
  /** Default GC age (seconds) for collectStagingGarbage when no override is passed. */
  gcMaxAgeSeconds?: number;
}

/** Bounded report of one staging-GC run (strictly under reuse/v1/staging/). */
export interface ReuseStagingGcReport {
  /** Staging keys scanned under the dedicated prefix. */
  scanned: number;
  /** Skipped because a live session owns them. */
  skippedActive: number;
  /** Orphaned staging objects deleted (age-bound). */
  deleted: number;
  /** Physical staging bytes reclaimed. */
  freedBytes: number;
  /** Per-key cleanup failures (bounded; the run continues). */
  errors: number;
}

/**
 * Optional native chunked-read capability seam (T003-READ-02): when provided
 * and it returns a stream for the key, `openScopedStream` serves through it
 * without ever calling backend.getBytes(); otherwise a bounded degraded
 * single-chunk fallback (getBytes) is used and flagged via `native: false`.
 */
export interface ReuseStreamSource {
  getStream(key: string): AsyncIterable<Uint8Array> | undefined;
}

/**
 * Bounded publication-sink result: `{ ok: true }` on success, `{ ok: false,
 * reason }` on a bounded rejection. The sink reports; it never throws across
 * this boundary (a thrown error is caught and mapped onto the same shape).
 */
export type ReuseSinkResult = { ok: true } | { ok: false; reason: string };

/**
 * Storage-side publication port to the T-002 reuse catalog (T-010 wires a
 * ReuseCatalogService here via a small adapter; storage never imports
 * control-plane). A sink returns bounded results — a non-ok result surfaces
 * on the admission result as `publicationSync { ok: false, reason }` while the
 * physical publication itself stands; thrown errors are caught and mapped onto
 * the same bounded shape, never propagated.
 */
export interface ReusePublicationSink {
  recordVerification(input: {
    fingerprint: string;
    stagingToken: string;
    verification: unknown;
    sizeBytes?: number | null;
  }): ReuseSinkResult | void;
  confirmPublication(input: { fingerprint: string; stagingToken: string; bodyRef: string }): ReuseSinkResult | void;
  rejectPublication?(input: {
    fingerprint: string;
    stagingToken: string;
    outcome: "REJECTED" | "QUARANTINED";
    code?: string | null;
    reason: string;
  }): ReuseSinkResult | void;
}

/** §9.6 storage-side accounting event (byte facts only; T-008 owns envelopes). */
export type ReuseAccountingEventType = "admit" | "evict" | "refetch_after_eviction" | "staging_discarded";

export interface ReuseAccountingEvent {
  event: ReuseAccountingEventType;
  timestamp: Timestamp;
  key: string;
  fingerprint: string | null;
  scope: "shared_public" | "tenant_private" | null;
  tenantId: string | null;
  /** Signed retained-bytes delta (admit: +, evict: −, signals: null). */
  physical_retained_delta_bytes: number | null;
  /** Physical bytes freed (eviction only). */
  bytes_freed: number | null;
  /** Measured retained total (public+tenant bodies) after the operation. */
  current_measured_physical_bytes: number | null;
  eviction_reason: ReuseEvictionReason | null;
  /** Bounded reason (staging_discarded); null on the other event kinds. */
  reason: string | null;
  measurement_quality: MeasurementQuality;
}

export interface ReuseAccountingSnapshot {
  measuredAt: Timestamp;
  measurement_quality: MeasurementQuality;
  /** All bytes physically present under reuse/ (bodies + staging + unknown). */
  current_measured_physical_bytes: number | null;
  shared_public_bytes: number | null;
  tenant_private_bytes: number | null;
  per_tenant_private_bytes: Record<string, number> | null;
  staging_bytes: number | null;
  /** In-process ledgers; null after restart (never fabricated to zero). */
  admitted_bytes_total: number | null;
  evicted_bytes_total: number | null;
  refetch_after_eviction_events: number | null;
  /** Storage cannot observe native (e.g. builder-internal) caches: always null. */
  native_observable_bytes: null;
}

// ---------------------------------------------------------------------------
// Staging / lookup / read / eviction shapes
// ---------------------------------------------------------------------------

export interface ReuseStagingSession {
  stagingId: string;
  fingerprint: string;
  /** Final physical key (content address; never an authorization decision). */
  key: string;
  scope: "shared_public" | "tenant_private";
  tenantId: string | null;
  ecosystem: ReuseEcosystem;
  objectKind: ReuseObjectKind;
  algorithm: ReuseIntegrityAlgorithm;
  expectedDigest: string;
  expectedSizeBytes: number | null;
  createdAt: Timestamp;
}

export type ReuseStagingBeginResult =
  | { kind: "started"; session: ReuseStagingSession; stagingKey: string }
  | {
      kind: "already_present";
      fingerprint: string;
      key: string;
      sizeBytes: number;
      scope: "shared_public" | "tenant_private";
      tenantId: string | null;
    }
  | ReuseStoreRejection;

export type ReuseStagingWriteResult =
  | { kind: "staged"; stagingKey: string; stagedBytes: number; stagedDigest: string }
  | ReuseStoreRejection;

export interface ReusePublicationSyncReport {
  ok: boolean;
  reason?: string;
  /**
   * True when this admission deduplicated against an already-published
   * object: no sink invocation was made, so `ok` means "nothing to sync",
   * not "the catalog confirmed".
   */
  dedup?: boolean;
}

export type ReuseStagingCompleteResult =
  | {
      kind: "published";
      fingerprint: string;
      key: string;
      sizeBytes: number;
      scope: "shared_public" | "tenant_private";
      tenantId: string | null;
      deduplicated: boolean;
      /**
       * How the body reached the publish key: "streamed" (re-streamed from
       * staging through an incremental digest, no full-buffering) or
       * "degraded_getbytes" (explicit fallback when no stream capability
       * exists). Absent on the deduplicated path (nothing was copied).
       */
      publishPath?: "streamed" | "degraded_getbytes";
      publicationSync: ReusePublicationSyncReport;
    }
  | ReuseStoreRejection;

export interface ReuseHitFacts {
  fingerprint: string;
  key: string;
  sizeBytes: number;
  scope: "shared_public" | "tenant_private";
  tenantId: string | null;
}

/** Verified scope/tenant facts, before the physical existence check. */
interface ScopedFacts {
  fingerprint: string;
  key: string;
  scope: "shared_public" | "tenant_private";
  tenantId: string | null;
}

export type ReuseLookupResult =
  | ({ kind: "hit"; meta: StorageObjectMeta } & ReuseHitFacts)
  | { kind: "miss"; code: "not_found"; reason: string }
  | ReuseStoreRejection;

export type ReuseReadResult =
  | ({ kind: "hit"; bytes: Uint8Array } & ReuseHitFacts)
  | { kind: "miss"; code: "not_found"; reason: string }
  | ReuseStoreRejection;

export interface ReuseLeaseHandle {
  readonly leaseId: string;
  readonly key: string;
  readonly holder: string | null;
  /** Idempotent; releasing an already-released lease is a no-op. */
  release(): void;
}

export type ReuseLeaseResult = { kind: "acquired"; lease: ReuseLeaseHandle } | ReuseStoreRejection;

export type ReuseStreamReadResult =
  | {
      kind: "hit";
      fingerprint: string;
      key: string;
      sizeBytes: number;
      scope: "shared_public" | "tenant_private";
      tenantId: string | null;
      stream: AsyncIterable<Uint8Array>;
      lease: ReuseLeaseHandle;
      /** True when served through the native stream source (no getBytes). */
      native: boolean;
      /** Always undefined: this path never full-buffers. */
      bytes?: undefined;
    }
  | { kind: "miss"; code: "not_found"; reason: string }
  | ReuseStoreRejection;

export interface ReuseEvictInput {
  /** Bounded T-001 eviction reason vocabulary. */
  reason: ReuseEvictionReason;
  /** Stop once at least this many bytes are freed (default: evict all candidates). */
  targetFreeBytes?: number;
  /** Restrict candidates to one scope. */
  scope?: "shared_public" | "tenant_private";
  /** Restrict candidates to one tenant_private tenant. */
  tenantId?: string;
  /** Hard bound on deletions per run. */
  maxObjects?: number;
}

export interface ReuseEvictionResult {
  reason: ReuseEvictionReason;
  scanned: number;
  deleted: number;
  skippedInUse: number;
  freedBytes: number;
}

/**
 * R1-F7 (deferred from T-003 to T-010): malformed evict input surfaces as this
 * bounded rejection — zeroed counters plus the bounded `invalid_input` reason —
 * instead of a thrown error. The happy-path result shape is unchanged, so
 * every existing consumer keeps compiling and matching.
 */
export interface ReuseEvictInputRejection {
  kind: "rejected";
  code: "invalid_input";
  reason: string;
  scanned: 0;
  deleted: 0;
  skippedInUse: 0;
  freedBytes: 0;
}

/** evict() outcome: the eviction result, or the bounded R1-F7 input rejection. */
export type ReuseEvictResult = ReuseEvictionResult | ReuseEvictInputRejection;

export type ReuseListResult = { kind: "ok"; keys: string[] } | ReuseStoreRejection;

export type ReuseDeleteResult = { kind: "deleted"; freedBytes: number | null } | ReuseStoreRejection;

export interface ReuseObjectStoreDeps {
  backend: StorageBackend;
  budgets?: ReuseStoreBudgets;
  streamSource?: ReuseStreamSource;
  publicationSink?: ReusePublicationSink;
  onAccountingEvent?: (event: ReuseAccountingEvent) => void;
  clock?: () => Timestamp;
  stagingIdFactory?: () => string;
  /** R1-F4 bounds (T-010): staging session cap + default staging GC age. */
  stagingLimits?: ReuseStagingLimits;
}

// ---------------------------------------------------------------------------
// Internal state
// ---------------------------------------------------------------------------

const STAGING_TOKEN_MAX = 128;
const REASON_MAX = 512;
const EVENT_LEDGER_MAX = 10_000;

/**
 * Session lifecycle states (T-010 R3-F1 adds `aborting`): a caller abort
 * during an in-flight writeStaging marks the session `aborting`; the write
 * itself performs the one discard when it settles, so no orphan staging bytes
 * can survive and the discard still happens exactly once.
 */
type SessionState = "writing" | "streaming" | "staged" | "publishing" | "aborting" | "done";

interface InternalSession {
  session: ReuseStagingSession;
  stagingKey: string;
  contentType?: string;
  state: SessionState;
  stagedBytes: number | null;
  stagedDigest: string | null;
}

interface IndexEntry {
  fingerprint: string | null;
  scope: "shared_public" | "tenant_private";
  tenantId: string | null;
  sizeBytes: number;
  admittedAt: string | null;
  lastServedAt: string | null;
}

interface PhysicalMeasure {
  publicBytes: number;
  tenantBytes: number;
  perTenant: Record<string, number>;
  stagingBytes: number;
  total: number;
}

class StagingSizeOverflowError extends Error {
  readonly stagedBytes: number;
  constructor(stagedBytes: number, expectedMax: number) {
    super(`staged body exceeds declared size_bytes (declared ${expectedMax}, staged ${stagedBytes})`);
    this.name = "StagingSizeOverflowError";
    this.stagedBytes = stagedBytes;
  }
}

/** Thrown by the publish-copy stream when re-streamed bytes fail the digest. */
class PublishDigestMismatchError extends Error {
  constructor(expectedDigest: string) {
    super(`publish copy does not match expected digest ${expectedDigest}`);
    this.name = "PublishDigestMismatchError";
  }
}

/** Bound a failure reason string across the API boundary. */
function boundReason(reason: string): string {
  const flat = reason.replace(/\s+/g, " ").trim();
  return flat.length <= REASON_MAX ? flat : `${flat.slice(0, REASON_MAX - 3)}...`;
}

function backendReason(op: string, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return boundReason(`${op}: ${message}`);
}

function rejected(code: ReuseStoreFailureCode, reason: string): ReuseStoreRejection {
  return { kind: "rejected", code, reason: boundReason(reason) };
}

function missed(reason?: string): { kind: "miss"; code: "not_found"; reason: string } {
  return { kind: "miss", code: "not_found", reason: boundReason(reason ?? "no reusable object is available for the requested identity/scope") };
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class ReuseObjectStore {
  readonly backend: StorageBackend;
  private readonly budgets: ReuseStoreBudgets;
  private readonly streamSource: ReuseStreamSource | undefined;
  private readonly publicationSink: ReusePublicationSink | undefined;
  private readonly onAccountingEvent: ((event: ReuseAccountingEvent) => void) | undefined;
  private readonly clock: () => Timestamp;
  private readonly stagingIdFactory: () => string;
  private readonly stagingLimits: ReuseStagingLimits | undefined;

  private readonly sessions = new Map<string, InternalSession>();
  private readonly index = new Map<string, IndexEntry>();
  private readonly pins = new Map<string, Set<string>>();
  private readonly leases = new Map<string, string>();
  /**
   * R3-F3 (deferred from T-003 to T-010): same-key in-flight publish
   * reservations. Keyed by the derived physical key; the promise resolves to
   * whether that publish succeeded. A concurrent completion for the SAME key
   * awaits the in-flight outcome and deduplicates against it, so a same-key
   * race can never double-count an admission.
   */
  private readonly publishing = new Map<string, Promise<boolean>>();
  /**
   * R3-F3 companion: per-key exclusive completion queues. Completions for the
   * same derived physical key run one at a time (in-process), so the second
   * completion's dedup re-check deterministically observes the first's
   * published object (post-claim re-check) instead of racing it.
   */
  private readonly sameKeyQueues = new Map<string, { pending: number; tail: Promise<void> }>();
  /**
   * Evicted markers keyed by the DERIVED PHYSICAL KEY (not the fingerprint):
   * objects are addressed by scope+tenant+digest, so only operations on the
   * very same key may clear or consult an eviction marker. A same-digest copy
   * under a different key (other tenant/authority/scope) can then never clear
   * another entry's marker nor swallow its one-time refetch signal.
   */
  private readonly evictedMarkers = new Map<string, { refetchSignaled: boolean; reason: ReuseEvictionReason | null }>();
  private readonly accountingLedger: ReuseAccountingEvent[] = [];
  private reconciled = false;
  private admittedBytesTotal: number | null = null;
  private evictedBytesTotal: number | null = null;
  private refetchEventCount: number | null = null;

  constructor(deps: ReuseObjectStoreDeps) {
    this.backend = deps.backend;
    this.budgets = deps.budgets ?? {};
    this.streamSource = deps.streamSource;
    this.publicationSink = deps.publicationSink;
    this.onAccountingEvent = deps.onAccountingEvent;
    this.clock = deps.clock ?? nowIso;
    this.stagingIdFactory = deps.stagingIdFactory ?? (() => `stg-${randomUUID()}`);
    this.stagingLimits = deps.stagingLimits;
  }

  // -- admission ------------------------------------------------------------

  /**
   * Open a staging session for a validated reusable-artifact identity. The
   * identity is re-validated at runtime (fail closed). An identity whose
   * object is already physically present short-circuits to `already_present`
   * (content-addressed dedup, no double accounting).
   */
  async beginStaging(input: {
    identity: unknown;
    stagingToken?: string;
    contentType?: string;
  }): Promise<ReuseStagingBeginResult> {
    const validated = validateReusableArtifactIdentity(input.identity);
    if (!validated.ok) {
      return rejected("staging_failed", `invalid reusable-artifact identity: ${validated.code}: ${validated.reason}`);
    }
    const identity = validated.identity;
    if (identity.sharing_scope !== "shared_public" && identity.sharing_scope !== "tenant_private") {
      return rejected(
        "staging_failed",
        `scope ${identity.sharing_scope} is per-worker and never admitted to the shared reuse store`,
      );
    }
    let key: string;
    try {
      key = reuseKeyForIdentity(identity);
    } catch (err) {
      return rejected("staging_failed", backendReason("reuse key derivation failed", err));
    }

    // #238: content-addressed key existence is not integrity proof. Re-read and
    // hash the PHYSICAL existing body before returning already_present. A corrupt
    // object is removed only under the same-key fence and only when unpinned;
    // then the caller may stage the known-good origin body and self-heal.
    const existingDisposition = await this.runSameKeyExclusive(key, async () => {
      const existing = await this.headQuiet(key);
      if (existing === undefined) return { kind: "missing" as const };
      const checked = await this.verifyExistingBody({
        key,
        meta: existing,
        algorithm: identity.integrity.algorithm,
        expectedDigest: identity.integrity.value,
        expectedSizeBytes: identity.size_bytes ?? null,
      });
      if (checked.kind === "rejected") return checked;
      if (checked.kind === "verified") return { kind: "existing" as const, meta: existing };
      if (this.pins.has(key)) {
        return rejected("in_use", "corrupt reuse object is pinned by an active lease and cannot be repaired yet");
      }
      try {
        await this.backend.delete(key);
      } catch (err) {
        return rejected("staging_failed", backendReason("corrupt existing reuse object could not be removed", err));
      }
      this.index.delete(key);
      this.evictedMarkers.delete(key);
      return { kind: "missing" as const };
    });
    if (existingDisposition.kind === "rejected") return existingDisposition;
    if (existingDisposition.kind === "existing") {
      this.evictedMarkers.delete(key);
      return {
        kind: "already_present",
        fingerprint: validated.fingerprint,
        key,
        sizeBytes: existingDisposition.meta.size_bytes,
        scope: identity.sharing_scope,
        tenantId: identity.tenant_id ?? null,
      };
    }

    const stagingId = input.stagingToken ?? this.stagingIdFactory();
    if (typeof stagingId !== "string" || stagingId.length === 0 || stagingId.length > STAGING_TOKEN_MAX) {
      return rejected("staging_failed", `staging token must be a non-empty string of at most ${STAGING_TOKEN_MAX} characters`);
    }
    try {
      assertSafeKey(stagingId);
    } catch (err) {
      return rejected("staging_failed", backendReason("unsafe staging token", err));
    }
    if (stagingId.includes("/")) {
      return rejected("staging_failed", "staging token must not contain '/'");
    }
    if (this.sessions.has(stagingId)) {
      return rejected("staging_failed", `a staging session with token ${JSON.stringify(stagingId)} is already open`);
    }
    // R1-F4 (deferred from T-003 to T-010): bounded concurrent staging
    // sessions — the cap fails closed instead of letting sessions accumulate.
    const sessionCap = this.stagingLimits?.maxConcurrentSessions;
    if (sessionCap != null && this.sessions.size >= sessionCap) {
      return rejected(
        "staging_failed",
        `concurrent staging session cap reached (${sessionCap}); retry or complete an open session before staging another object`,
      );
    }

    const session: ReuseStagingSession = {
      stagingId,
      fingerprint: validated.fingerprint,
      key,
      scope: identity.sharing_scope,
      tenantId: identity.tenant_id ?? null,
      ecosystem: identity.ecosystem,
      objectKind: identity.object_kind,
      algorithm: identity.integrity.algorithm,
      expectedDigest: identity.integrity.value,
      expectedSizeBytes: identity.size_bytes ?? null,
      createdAt: this.clock(),
    };
    const stagingKey = `${REUSE_V1_STAGING_PREFIX}${stagingId}`;
    this.sessions.set(stagingId, {
      session,
      stagingKey,
      contentType: input.contentType,
      state: "writing",
      stagedBytes: null,
      stagedDigest: null,
    });
    return { kind: "started", session, stagingKey };
  }

  /**
   * Stream the body into staging while hashing it incrementally. The store
   * never requires a fully buffered body: chunks flow through an incremental
   * digest into backend.put. A body exceeding a declared size_bytes fails fast
   * mid-stream; backend/source failures clean staging and surface bounded.
   */
  async writeStaging(
    session: ReuseStagingSession,
    body: Uint8Array | AsyncIterable<Uint8Array>,
  ): Promise<ReuseStagingWriteResult> {
    const internal = this.sessions.get(session.stagingId);
    if (internal == null || internal.state !== "writing") {
      return rejected("staging_failed", "staging session is not open for writing");
    }
    internal.state = "streaming";
    const hash = createHash(session.algorithm);
    let size = 0;
    const expectedMax = session.expectedSizeBytes;
    async function* hashedStream(input: Uint8Array | AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array> {
      if (input instanceof Uint8Array) {
        hash.update(input);
        size += input.byteLength;
        if (expectedMax != null && size > expectedMax) throw new StagingSizeOverflowError(size, expectedMax);
        yield input;
        return;
      }
      for await (const chunk of input) {
        hash.update(chunk);
        size += chunk.byteLength;
        if (expectedMax != null && size > expectedMax) throw new StagingSizeOverflowError(size, expectedMax);
        yield chunk;
      }
    }
    try {
      await this.backend.put(internal.stagingKey, hashedStream(body), internal.contentType);
    } catch (err) {
      await this.discardSession(internal, "staging write failed");
      if (err instanceof StagingSizeOverflowError) {
        return rejected("verify_failed", `staged body exceeds declared size_bytes (declared ${expectedMax}, staged ${err.stagedBytes})`);
      }
      return rejected("staging_failed", backendReason("staging write failed", err));
    }
    // R3-F1 (deferred from T-003 to T-010): the caller aborted while the write
    // was still streaming. The in-flight write is the only owner of the
    // discard and performs it exactly once AFTER the backend put settles, so
    // the interleaving can never leave orphan staging bytes behind. (The read
    // goes through a helper because control-flow narrowing would otherwise
    // keep the pre-await "streaming" view of the mutated field.)
    if (this.currentSessionState(internal) === "aborting") {
      await this.discardSession(internal, "aborted by caller during the staging write");
      return rejected("staging_failed", "staging session was aborted by the caller during the write");
    }
    internal.state = "staged";
    internal.stagedBytes = size;
    internal.stagedDigest = hash.digest("hex");
    return {
      kind: "staged",
      stagingKey: internal.stagingKey,
      stagedBytes: size,
      stagedDigest: internal.stagedDigest,
    };
  }

  /**
   * Verify the staged body against the identity's integrity evidence and —
   * only on success and within budget — publish it to its physical key.
   * Fail closed: any verification or budget failure cleans staging and leaves
   * the store without a new object.
   */
  async completeStaging(session: ReuseStagingSession): Promise<ReuseStagingCompleteResult> {
    const internal = this.sessions.get(session.stagingId);
    if (internal == null || internal.state === "done") {
      return rejected("staging_failed", "staging session is already completed or aborted (single-flight)");
    }
    if (internal.state === "publishing") {
      // Single-flight: a concurrent completion of the same session is refused
      // with a bounded result instead of racing the in-flight publish.
      return rejected("staging_failed", "staging session is already completing (single-flight)");
    }
    if (internal.state === "aborting") {
      // R3-F1: the caller aborted during the write; the write owns the discard.
      return rejected("staging_failed", "staging session is aborting; completion refused (single-flight)");
    }
    if (internal.state !== "staged" || internal.stagedBytes == null || internal.stagedDigest == null) {
      return rejected("staging_failed", "staging session has no staged body to verify");
    }
    // Atomically (synchronously, before the first await) claim the session so
    // a racing complete/abort observes the in-flight publish.
    internal.state = "publishing";
    const stagedBytes = internal.stagedBytes;
    const stagedDigest = internal.stagedDigest;
    const self = this;

    // R3-F3: everything from the dedup re-check through publication runs
    // SAME-KEY EXCLUSIVE — a concurrent completion for this physical key waits
    // here, then its own dedup re-check observes the published object, so a
    // same-key race can never double-count an admission.
    return this.runSameKeyExclusive(session.key, async (): Promise<ReuseStagingCompleteResult> => {
    const session = internal.session;

    // 1. Integrity verification BEFORE any publication step.
    if (stagedDigest !== session.expectedDigest) {
      await self.discardSession(internal, "integrity verification failed");
      self.rejectWithCatalog(internal, "REJECTED", "integrity_mismatch", "staged digest does not match expected integrity");
      return rejected(
        "verify_failed",
        `staged body digest ${stagedDigest} does not match expected ${session.algorithm} digest ${session.expectedDigest}`,
      );
    }
    if (session.expectedSizeBytes != null && stagedBytes !== session.expectedSizeBytes) {
      await self.discardSession(internal, "size verification failed");
      self.rejectWithCatalog(internal, "REJECTED", "invalid_measurement", "staged size does not match declared size_bytes");
      return rejected(
        "verify_failed",
        `staged body size ${stagedBytes} does not match declared size_bytes ${session.expectedSizeBytes}`,
      );
    }
    const stagedObject = await self.headQuiet(internal.stagingKey);
    if (stagedObject == null || stagedObject.size_bytes !== stagedBytes) {
      await self.discardSession(internal, "staged object missing or resized");
      return rejected("staging_failed", "staged object vanished or resized before publication");
    }

    // 2. Content-addressed dedup BEFORE budgets: a re-admission of an
    //    already-published object adds zero bytes and must never be
    //    quota_exceeded (§9.4 budgets gate new retained bytes only).
    const existing = await self.headQuiet(session.key);
    if (existing !== undefined) {
      const checked = await self.verifyExistingBody({
        key: session.key,
        meta: existing,
        algorithm: session.algorithm,
        expectedDigest: session.expectedDigest,
        expectedSizeBytes: session.expectedSizeBytes,
      });
      if (checked.kind === "rejected") {
        await self.discardSession(internal, checked.reason);
        return checked;
      }
      if (checked.kind === "verified") {
        await self.discardSession(internal, "deduplicated against the verified already-published object");
        self.evictedMarkers.delete(session.key);
        self.ensureIndexed(session.key, {
          fingerprint: session.fingerprint,
          scope: session.scope,
          tenantId: session.tenantId,
          sizeBytes: existing.size_bytes,
        });
        return {
          kind: "published",
          fingerprint: session.fingerprint,
          key: session.key,
          sizeBytes: existing.size_bytes,
          scope: session.scope,
          tenantId: session.tenantId,
          deduplicated: true,
          publicationSync: { ok: true, dedup: true },
        };
      }
      if (self.pins.has(session.key)) {
        await self.discardSession(internal, "corrupt existing object is pinned");
        return rejected("in_use", "corrupt reuse object is pinned by an active lease and cannot be repaired yet");
      }
      try {
        await self.backend.delete(session.key);
      } catch (err) {
        await self.discardSession(internal, "corrupt existing object removal failed");
        return rejected("staging_failed", backendReason("corrupt existing reuse object could not be removed", err));
      }
      self.index.delete(session.key);
      self.evictedMarkers.delete(session.key);
      // Continue with budgets + verified publish from THIS staged good body.
    }

    // 3. Budget checks (§9.4) with in-flight reservations: concurrently staged
    //    sessions hold their bytes until complete/abort, so interleaved
    //    completions can never jointly exceed a budget (in-process TOCTOU).
    //    Rejection never deletes durable state — only this transient staging
    //    object.
    let before: PhysicalMeasure;
    try {
      before = await self.measurePhysical();
    } catch (err) {
      await self.discardSession(internal, "budget measurement failed");
      return rejected("staging_failed", backendReason("budget measurement failed", err));
    }
    let reservedGlobal = 0;
    let reservedTenant = 0;
    for (const other of self.sessions.values()) {
      if (other === internal || other.session.key === session.key) continue; // same-key sessions dedup, they do not add bytes
      // R1-F3-partial (T-010): EVERY non-terminal session reserves against the
      // budgets — including ones still open in the "writing" state with no
      // staged bytes and no declared size (the undeclared-size hole). Such a
      // session reserves the configured undeclaredSizeReservationBytes;
      // without one it reserves zero (documented unbounded-during-flight,
      // exact-at-completion).
      if (other.state === "done") continue;
      const hold = other.stagedBytes ?? other.session.expectedSizeBytes ?? self.budgets.undeclaredSizeReservationBytes ?? 0;
      reservedGlobal += hold;
      if (
        session.scope === "tenant_private" &&
        other.session.scope === "tenant_private" &&
        other.session.tenantId === session.tenantId
      ) {
        reservedTenant += hold;
      }
    }
    const objectBudget = self.budgets.maxObjectBytes;
    if (objectBudget != null && stagedBytes > objectBudget) {
      await self.discardSession(internal, "object budget exceeded");
      self.rejectWithCatalog(internal, "REJECTED", "budget_not_permitted", "object exceeds the max object budget");
      return rejected(
        "quota_exceeded",
        `object size ${stagedBytes} exceeds the max object budget of ${objectBudget} bytes`,
      );
    }
    const globalBudget = self.budgets.globalMaxBytes;
    if (
      globalBudget != null &&
      before.publicBytes + before.tenantBytes + stagedBytes + reservedGlobal > globalBudget
    ) {
      await self.discardSession(internal, "global budget exceeded");
      self.rejectWithCatalog(internal, "REJECTED", "budget_not_permitted", "admission exceeds the global reuse budget");
      return rejected(
        "quota_exceeded",
        `admission would exceed the global reuse storage budget of ${globalBudget} bytes (retained ${before.publicBytes + before.tenantBytes}, incoming ${stagedBytes}, reserved for in-flight admissions ${reservedGlobal})`,
      );
    }
    const tenantBudget = self.budgets.perTenantMaxBytes;
    if (
      tenantBudget != null &&
      session.scope === "tenant_private" &&
      session.tenantId != null &&
      (before.perTenant[session.tenantId] ?? 0) + stagedBytes + reservedTenant > tenantBudget
    ) {
      await self.discardSession(internal, "per-tenant budget exceeded");
      self.rejectWithCatalog(internal, "REJECTED", "budget_not_permitted", "admission exceeds the per-tenant reuse budget");
      return rejected(
        "quota_exceeded",
        `admission would exceed the per-tenant reuse storage budget of ${tenantBudget} bytes for tenant ${JSON.stringify(session.tenantId)} (incoming ${stagedBytes}, reserved for in-flight admissions ${reservedTenant})`,
      );
    }

    // 4. Publish: re-stream the staged bytes through an incremental digest so
    //    the copy itself is re-verified before the key becomes exposed (§9.1:
    //    getBytes is never the mandatory path for large bodies). Falls back to
    //    an explicit degraded full-buffer copy only when the store was given
    //    no stream capability; the degradation is reported on the result.
    //    The same-key reservation (R3-F3) is visible to concurrent completions
    //    from the moment the publish starts.
    const published = await self.withSameKeyReservation(
      session.key,
      () => self.publishStaged(internal),
      (r) => r.kind === "succeeded",
    );
    if (published.kind !== "succeeded") {
      await self.discardSession(internal, published.reason);
      return published;
    }
    // Terminal flip before the first await: a racing caller observes "done".
    internal.state = "done";
    self.sessions.delete(session.stagingId);
    await self.deleteQuiet(internal.stagingKey);

    // 5. Accounting + index (§9.6): truthful retained delta from this admission.
    self.evictedMarkers.delete(session.key);
    self.ensureIndexed(session.key, {
      fingerprint: session.fingerprint,
      scope: session.scope,
      tenantId: session.tenantId,
      sizeBytes: stagedBytes,
    });
    self.admittedBytesTotal = (self.admittedBytesTotal ?? 0) + stagedBytes;
    self.emitAccounting({
      event: "admit",
      timestamp: self.clock(),
      key: session.key,
      fingerprint: session.fingerprint,
      scope: session.scope,
      tenantId: session.tenantId,
      physical_retained_delta_bytes: stagedBytes,
      bytes_freed: null,
      current_measured_physical_bytes: await self.safeRetainedTotal(),
      eviction_reason: null,
      reason: null,
      measurement_quality: "exact",
    });

    // 6. Publication port (T-002 catalog; wired by T-010). The sink reports
    //    bounded results; a non-ok result — or a thrown error, mapped onto the
    //    same shape — surfaces as publicationSync { ok: false, reason } while
    //    the physical store stays the source of truth.
    let publicationSync: ReusePublicationSyncReport = { ok: true };
    const sink = self.publicationSink;
    if (sink != null) {
      try {
        const verified = sink.recordVerification({
          fingerprint: session.fingerprint,
          stagingToken: session.stagingId,
          verification: {
            algorithm: session.algorithm,
            expected_digest: session.expectedDigest,
            verified_digest: stagedDigest,
            evidence_kind: "verified_body_hash",
          },
          sizeBytes: stagedBytes,
        });
        if (verified != null && verified.ok === false) {
          publicationSync = { ok: false, reason: boundReason(verified.reason) };
        } else {
          const confirmed = sink.confirmPublication({
            fingerprint: session.fingerprint,
            stagingToken: session.stagingId,
            bodyRef: session.key,
          });
          if (confirmed != null && confirmed.ok === false) {
            publicationSync = { ok: false, reason: boundReason(confirmed.reason) };
          }
        }
      } catch (err) {
        publicationSync = { ok: false, reason: backendReason("publication sink failed", err) };
      }
    }
    return {
      kind: "published",
      fingerprint: session.fingerprint,
      key: session.key,
      sizeBytes: stagedBytes,
      scope: session.scope,
      tenantId: session.tenantId,
      deduplicated: false,
      publishPath: published.publishPath,
      publicationSync,
    };
    });
  }

  /**
   * R3-F3 (deferred from T-003 to T-010): run `run` exclusively per derived
   * physical key (in-process FIFO). Same-key completions serialize, so the
   * second one's dedup re-check deterministically observes the first's
   * published object (post-claim re-check) and never double-counts.
   */
  private async runSameKeyExclusive<T>(key: string, run: () => Promise<T>): Promise<T> {
    let entry = this.sameKeyQueues.get(key);
    if (entry == null) {
      entry = { pending: 0, tail: Promise.resolve() };
      this.sameKeyQueues.set(key, entry);
    }
    const queue = entry;
    queue.pending += 1;
    const previous = queue.tail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    queue.tail = previous.then(() => gate);
    await previous;
    try {
      return await run();
    } finally {
      queue.pending -= 1;
      release();
      if (queue.pending === 0) this.sameKeyQueues.delete(key);
    }
  }

  /**
   * R3-F3 companion: publish under a same-key reservation so a concurrently
   * STARTING completion can observe an in-flight publish even before the
   * exclusive queue is entered.
   */
  private async withSameKeyReservation<T>(
    key: string,
    run: () => Promise<T>,
    succeeded: (result: T) => boolean,
  ): Promise<T> {
    const resultPromise = run();
    const successPromise = resultPromise.then(succeeded, () => false);
    this.publishing.set(key, successPromise);
    try {
      return await resultPromise;
    } finally {
      this.publishing.delete(key);
    }
  }

  /**
   * Streaming publish: re-streams the staged body into the publish key through
   * an incremental digest; a mismatch (or declared-size overflow) aborts the
   * copy before the publish key is exposed. When no stream capability exists,
   * degrades to an explicit full-buffer getBytes copy (reported as
   * "degraded_getbytes"). The physical result is re-verified (size + digest)
   * after the write either way.
   */
  private async publishStaged(
    internal: InternalSession,
  ): Promise<{ kind: "succeeded"; publishPath: "streamed" | "degraded_getbytes" } | ReuseStoreRejection> {
    const session = internal.session;
    const nativeCandidate = this.streamSource?.getStream(internal.stagingKey) ?? undefined;
    if (nativeCandidate != null) {
      const stagedSource: AsyncIterable<Uint8Array> = nativeCandidate;
      const hash = createHash(session.algorithm);
      let streamed = 0;
      const expectedDigest = session.expectedDigest;
      const expectedMax = session.expectedSizeBytes;
      async function* verifiedStream(): AsyncIterable<Uint8Array> {
        for await (const chunk of stagedSource) {
          hash.update(chunk);
          streamed += chunk.byteLength;
          if (expectedMax != null && streamed > expectedMax) {
            throw new StagingSizeOverflowError(streamed, expectedMax);
          }
          yield chunk;
        }
        if (hash.digest("hex") !== expectedDigest) {
          throw new PublishDigestMismatchError(expectedDigest);
        }
      }
      try {
        const putMeta = await this.backend.put(session.key, verifiedStream(), internal.contentType);
        // The backend's putMeta.sha256 is always a sha256 hex, so the
        // cross-check is only meaningful for sha256 identities; for sha512 the
        // unconditional incremental digest + size checks carry verification.
        if (
          putMeta.size_bytes !== streamed ||
          (session.algorithm === "sha256" && putMeta.sha256 != null && putMeta.sha256 !== expectedDigest)
        ) {
          await this.deleteQuiet(session.key);
          return rejected("staging_failed", "published object failed physical re-verification; publication rolled back");
        }
        return { kind: "succeeded", publishPath: "streamed" };
      } catch (err) {
        // The publish key must never expose an unverified body: roll back and
        // abort with a bounded reason (the generator throws before any backend
        // finalizes its write, so nothing is exposed; the delete is defense
        // in depth for backends without atomic put).
        await this.deleteQuiet(session.key);
        if (err instanceof PublishDigestMismatchError) {
          return rejected(
            "staging_failed",
            `publish copy digest mismatch: streamed bytes do not match expected ${session.algorithm} digest ${expectedDigest}; publication aborted, key not exposed`,
          );
        }
        if (err instanceof StagingSizeOverflowError) {
          return rejected(
            "staging_failed",
            `publish copy exceeded declared size_bytes (declared ${expectedMax}, streamed ${err.stagedBytes}); publication aborted, key not exposed`,
          );
        }
        return rejected("staging_failed", backendReason("streaming publish failed", err));
      }
    }
    // Degraded fallback (documented, reported on the result): full-buffer copy
    // via getBytes when the store was constructed without a stream source.
    const stagedBody = await this.getBytesQuiet(internal.stagingKey);
    if (stagedBody == null) {
      return rejected("staging_failed", "staged object vanished before publication");
    }
    // R3-F2 (deferred from T-003 to T-010): symmetric integrity — the degraded
    // copy re-hashes the fetched buffer with the identity's OWN algorithm
    // before anything is written to the publish key. The streamed path always
    // carried an incremental digest; the degraded path previously leaned on
    // backend-reported sha256 meta, which is sha256-shaped only, so a sha512
    // identity (or a meta-less/corrupting backend) published unverified.
    const degradedDigest = createHash(session.algorithm).update(stagedBody).digest("hex");
    if (degradedDigest !== session.expectedDigest) {
      return rejected(
        "verify_failed",
        `degraded publish re-hash does not match expected ${session.algorithm} digest ${session.expectedDigest}; publication aborted, key not exposed`,
      );
    }
    try {
      const putMeta = await this.backend.put(session.key, stagedBody, internal.contentType);
      // Same algorithm caveat as the streamed path: the backend digest is
      // sha256-shaped; for sha512 identities the incremental digest + size
      // checks already verified the body.
      if (
        putMeta.size_bytes !== stagedBody.byteLength ||
        (session.algorithm === "sha256" && putMeta.sha256 != null && putMeta.sha256 !== session.expectedDigest)
      ) {
        await this.deleteQuiet(session.key);
        return rejected("staging_failed", "published object failed physical re-verification; publication rolled back");
      }
      return { kind: "succeeded", publishPath: "degraded_getbytes" };
    } catch (err) {
      await this.deleteQuiet(session.key);
      return rejected("staging_failed", backendReason("publication write failed", err));
    }
  }

  /**
   * Abort a staging session; staging bytes are cleaned (idempotent).
   *
   * R3-F1 (deferred from T-003 to T-010): an abort racing an in-flight
   * writeStaging no longer discards concurrently with the streaming backend
   * put (which could complete after the cleanup delete and leave orphan
   * staging bytes). The abort marks the session `aborting` synchronously; the
   * in-flight write itself performs the one discard after the put settles
   * (discard-once, no orphans).
   */
  async abortStaging(session: ReuseStagingSession, reason?: string): Promise<{ kind: "aborted" }> {
    const internal = this.sessions.get(session.stagingId);
    if (internal == null || internal.state === "done") return { kind: "aborted" };
    if (internal.state === "publishing") {
      // Bounded no-op: the in-flight publish owns the session; it cannot be
      // aborted mid-copy (only verified bytes ever publish, and the publish
      // path cleans up on its own failure).
      return { kind: "aborted" };
    }
    if (internal.state === "streaming") {
      // The write is mid-flight: mark it; the write's completion path owns the
      // single discard (never interleaved with the streaming put again).
      internal.state = "aborting";
      return { kind: "aborted" };
    }
    if (internal.state === "aborting") {
      return { kind: "aborted" }; // already marked by a racing abort
    }
    await this.discardSession(internal, reason ?? "aborted by caller");
    return { kind: "aborted" };
  }

  /**
   * R1-F4 (deferred from T-003 to T-010): age-bounded staging garbage
   * collection. Scans STRICTLY under the dedicated `reuse/v1/staging/`
   * prefix; keys owned by a live session are skipped; older-than-bound
   * orphans (e.g. left by a crashed process) are deleted with a bounded
   * `staging_discarded` accounting event. Durable Product namespaces are
   * structurally unreachable (the scan prefix is the staging prefix).
   * Fail-closed: an age bound must come from the options or the configured
   * staging limits — an unbounded GC is refused, never guessed.
   */
  async collectStagingGarbage(options?: {
    maxAgeSeconds?: number;
    now?: Timestamp;
  }): Promise<ReuseStagingGcReport | ReuseStoreRejection> {
    const maxAgeSeconds = options?.maxAgeSeconds ?? this.stagingLimits?.gcMaxAgeSeconds;
    if (maxAgeSeconds == null || !Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds <= 0) {
      return rejected("invalid_input", "staging GC requires an explicit positive maxAgeSeconds (configured or passed)");
    }
    const now = options?.now ?? this.clock();
    let nowInstant: number;
    try {
      nowInstant = Date.parse(now);
      if (Number.isNaN(nowInstant)) throw new Error("unparsable");
    } catch {
      return rejected("invalid_input", "staging GC requires a parsable now timestamp");
    }
    const listing = await this.listReuse(REUSE_V1_STAGING_PREFIX);
    if (listing.kind !== "ok") return listing;
    const report: ReuseStagingGcReport = { scanned: 0, skippedActive: 0, deleted: 0, freedBytes: 0, errors: 0 };
    for (const key of listing.keys) {
      report.scanned += 1;
      const parsed = parseReuseKey(key);
      if (parsed?.kind !== "staging") continue; // not a staging key under this prefix: ignore, never touch
      const owner = this.sessions.get(parsed.stagingId);
      if (owner != null && owner.state !== "done") {
        report.skippedActive += 1;
        continue;
      }
      const meta = await this.headQuiet(key);
      if (meta == null) continue;
      const modified = Date.parse(meta.last_modified ?? "");
      if (Number.isNaN(modified)) {
        report.errors += 1; // unknown age: fail closed, keep the object
        continue;
      }
      const ageSeconds = (nowInstant - modified) / 1000;
      if (ageSeconds < maxAgeSeconds) continue;
      try {
        await this.backend.delete(key);
      } catch {
        report.errors += 1;
        continue;
      }
      report.deleted += 1;
      report.freedBytes += meta.size_bytes;
      this.emitAccounting({
        event: "staging_discarded",
        timestamp: now,
        key,
        fingerprint: null,
        scope: null,
        tenantId: null,
        physical_retained_delta_bytes: 0,
        bytes_freed: meta.size_bytes,
        current_measured_physical_bytes: null,
        eviction_reason: null,
        reason: boundReason(`staging gc: age-bounded orphan cleanup (older than ${maxAgeSeconds}s)`),
        measurement_quality: "exact",
      });
    }
    return report;
  }

  // -- scoped lookup / reads ------------------------------------------------

  /**
   * Scoped exact lookup (§11.4): re-validates the typed identity, checks the
   * requester against the tenant binding BEFORE any reveal, and only then
   * consults the physical object. A refetch-after-eviction signal hook fires
   * (once per eviction) so downstream savings are not overstated (§9.6).
   */
  async lookup(input: { identity: unknown; requesterTenant: string | null }): Promise<ReuseLookupResult> {
    const facts = await this.resolveScoped(input);
    if (facts.kind !== "hit") return facts;
    const meta = await this.headQuiet(facts.key);
    if (meta == null) return missed();
    this.touchIndex(facts.key, facts, meta);
    return {
      kind: "hit",
      fingerprint: facts.fingerprint,
      key: facts.key,
      sizeBytes: meta.size_bytes,
      scope: facts.scope,
      tenantId: facts.tenantId,
      meta,
    };
  }

  /** Scoped read; the object is pinned for the duration of the getBytes read. */
  async readScoped(input: { identity: unknown; requesterTenant: string | null }): Promise<ReuseReadResult> {
    const facts = await this.resolveScoped(input);
    if (facts.kind !== "hit") return facts;
    const meta = await this.headQuiet(facts.key);
    if (meta == null) return missed();
    const leaseId = this.pin(facts.key);
    try {
      const bytes = await this.getBytesQuiet(facts.key);
      if (bytes == null) return missed("object disappeared between lookup and read");
      return {
        kind: "hit",
        fingerprint: facts.fingerprint,
        key: facts.key,
        sizeBytes: meta.size_bytes,
        scope: facts.scope,
        tenantId: facts.tenantId,
        bytes,
      };
    } finally {
      this.releaseLease(leaseId);
    }
  }

  /**
   * Streaming scoped read (T003-READ-02): serves through the native stream
   * source when available (never getBytes), else a bounded degraded fallback.
   * The returned lease pins the object until the stream completes (auto
   * release) or the caller releases early — eviction cannot truncate a serve.
   */
  async openScopedStream(input: { identity: unknown; requesterTenant: string | null }): Promise<ReuseStreamReadResult> {
    const facts = await this.resolveScoped(input);
    if (facts.kind !== "hit") return facts;
    const meta = await this.headQuiet(facts.key);
    if (meta == null) return missed();
    const lease = this.acquirePinInternal(facts.key, null);
    const nativeCandidate = this.streamSource?.getStream(facts.key) ?? undefined;
    const self = this;
    if (nativeCandidate != null) {
      const nativeStream: AsyncIterable<Uint8Array> = nativeCandidate;
      async function* nativeServe(): AsyncIterable<Uint8Array> {
        try {
          yield* nativeStream;
        } finally {
          lease.release();
        }
      }
      return {
        kind: "hit",
        fingerprint: facts.fingerprint,
        key: facts.key,
        sizeBytes: meta.size_bytes,
        scope: facts.scope,
        tenantId: facts.tenantId,
        stream: nativeServe(),
        lease,
        native: true,
      };
    }
    const bytes = await this.getBytesQuiet(facts.key);
    if (bytes == null) {
      lease.release();
      return missed("object disappeared between lookup and stream open");
    }
    const buffered: Uint8Array = bytes;
    async function* degradedServe(): AsyncIterable<Uint8Array> {
      try {
        yield buffered;
      } finally {
        self.releaseLease(lease.leaseId);
      }
    }
    return {
      kind: "hit",
      fingerprint: facts.fingerprint,
      key: facts.key,
      sizeBytes: meta.size_bytes,
      scope: facts.scope,
      tenantId: facts.tenantId,
      stream: degradedServe(),
      lease,
      native: false,
    };
  }

  // -- leases / pins ----------------------------------------------------------

  /**
   * Manually pin a reuse body object (e.g. for the duration of a multi-step
   * resolve). Only well-formed reuse body keys are leasable; durable
   * namespaces are refused with scope_denied.
   */
  async acquireLease(input: { key: string; holder?: string }): Promise<ReuseLeaseResult> {
    const guard = this.guardReuseBodyKey(input.key, "lease");
    if (guard != null) return guard;
    const meta = await this.headQuiet(input.key);
    if (meta == null) return rejected("not_found", `no reuse object at ${JSON.stringify(input.key)}`);
    const holder = input.holder ?? null;
    return { kind: "acquired", lease: this.acquirePinInternal(input.key, holder) };
  }

  // -- eviction / namespace-bounded admin -------------------------------------

  /**
   * Pressure/quota eviction (§9.5): selects ONLY reuse-namespace index entries
   * (LRU by last-served-then-admitted), refuses pinned objects (`in_use` skip,
   * never truncating a serve) and records freed bytes plus the bounded policy
   * reason as accounting events.
   */
  async evict(input: ReuseEvictInput): Promise<ReuseEvictResult> {
    // R1-F7 (deferred from T-003 to T-010): malformed input rejects with a
    // bounded zeroed-counter result instead of throwing across the boundary.
    const inputRejected = (reason: string): ReuseEvictInputRejection => ({
      kind: "rejected",
      code: "invalid_input",
      reason: boundReason(reason),
      scanned: 0,
      deleted: 0,
      skippedInUse: 0,
      freedBytes: 0,
    });
    if (input == null || typeof input !== "object") {
      return inputRejected("evict input must be an object");
    }
    if (!ReuseEvictionReasonSchema.safeParse(input.reason).success) {
      return inputRejected(`eviction reason is outside the bounded vocabulary: ${String(input.reason)}`);
    }
    if (input.targetFreeBytes != null && (!Number.isSafeInteger(input.targetFreeBytes) || input.targetFreeBytes < 0)) {
      return inputRejected("targetFreeBytes must be a non-negative safe integer");
    }
    if (input.maxObjects != null && (!Number.isSafeInteger(input.maxObjects) || input.maxObjects < 0)) {
      return inputRejected("maxObjects must be a non-negative safe integer");
    }
    await this.ensureReconciled();
    const candidates = [...this.index.entries()]
      .filter(([key, entry]) => {
        if (input.scope != null && entry.scope !== input.scope) return false;
        if (input.tenantId != null && entry.tenantId !== input.tenantId) return false;
        return parseReuseKey(key)?.kind === "public" || parseReuseKey(key)?.kind === "tenant";
      })
      .sort(([, a], [, b]) => {
        const aKey = a.lastServedAt ?? a.admittedAt ?? "";
        const bKey = b.lastServedAt ?? b.admittedAt ?? "";
        return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
      });

    const result: ReuseEvictionResult = {
      reason: input.reason,
      scanned: candidates.length,
      deleted: 0,
      skippedInUse: 0,
      freedBytes: 0,
    };
    for (const [key, entry] of candidates) {
      if (input.targetFreeBytes != null && result.freedBytes >= input.targetFreeBytes) break;
      if (input.maxObjects != null && result.deleted >= input.maxObjects) break;
      if (this.pins.has(key)) {
        result.skippedInUse += 1;
        continue;
      }
      try {
        await this.backend.delete(key);
      } catch {
        continue; // per-key failure counted as not deleted; bounded policy loop continues
      }
      this.index.delete(key);
      result.deleted += 1;
      result.freedBytes += entry.sizeBytes;
      this.evictedBytesTotal = (this.evictedBytesTotal ?? 0) + entry.sizeBytes;
      this.evictedMarkers.set(key, { refetchSignaled: false, reason: input.reason });
      this.emitAccounting({
        event: "evict",
        timestamp: this.clock(),
        key,
        fingerprint: entry.fingerprint,
        scope: entry.scope,
        tenantId: entry.tenantId,
        physical_retained_delta_bytes: -entry.sizeBytes,
        bytes_freed: entry.sizeBytes,
        current_measured_physical_bytes: await this.safeRetainedTotal(),
        eviction_reason: input.reason,
        reason: null,
        measurement_quality: "exact",
      });
    }
    return result;
  }

  /**
   * Namespace-bounded enumeration: the prefix MUST live under the dedicated
   * reuse/ namespace; anything else (durable Product namespaces, absolute or
   * traversal-shaped keys) is a bounded scope_denied — never enumerated.
   */
  async listReuse(prefix: string = REUSE_ROOT_PREFIX): Promise<ReuseListResult> {
    if (typeof prefix !== "string" || !prefix.startsWith(REUSE_ROOT_PREFIX)) {
      return rejected("scope_denied", `listing outside the dedicated "${REUSE_ROOT_PREFIX}" namespace is not permitted`);
    }
    try {
      assertSafeKey(prefix);
    } catch (err) {
      return rejected("scope_denied", backendReason("unsafe reuse listing prefix", err));
    }
    try {
      return { kind: "ok", keys: await this.backend.list(prefix) };
    } catch (err) {
      return rejected("not_found", backendReason("reuse listing unavailable (backend failure)", err));
    }
  }

  /**
   * Namespace-bounded keyed deletion. Only well-formed reuse/ keys are
   * deletable; pinned objects are refused (in_use) so a serve is never
   * truncated; durable Product namespaces are unreachable (scope_denied).
   */
  async deleteReuseKey(key: string): Promise<ReuseDeleteResult> {
    const guard = this.guardReuseBodyKey(key, "delete");
    if (guard != null) return guard;
    if (this.pins.has(key)) {
      return rejected("in_use", `reuse object ${JSON.stringify(key)} is pinned by an active lease and cannot be deleted`);
    }
    await this.ensureReconciled();
    const meta = await this.headQuiet(key);
    if (meta == null) return rejected("not_found", `no reuse object at ${JSON.stringify(key)}`);
    try {
      await this.backend.delete(key);
    } catch (err) {
      return rejected("staging_failed", backendReason("reuse delete failed", err));
    }
    const entry = this.index.get(key);
    this.index.delete(key);
    this.evictedBytesTotal = (this.evictedBytesTotal ?? 0) + meta.size_bytes;
    this.evictedMarkers.set(key, { refetchSignaled: false, reason: "manual_policy" });
    this.emitAccounting({
      event: "evict",
      timestamp: this.clock(),
      key,
      fingerprint: entry?.fingerprint ?? null,
      scope: entry?.scope ?? null,
      tenantId: entry?.tenantId ?? null,
      physical_retained_delta_bytes: -meta.size_bytes,
      bytes_freed: meta.size_bytes,
      current_measured_physical_bytes: await this.safeRetainedTotal(),
      eviction_reason: "manual_policy",
      reason: null,
      measurement_quality: "exact",
    });
    return { kind: "deleted", freedBytes: meta.size_bytes };
  }

  // -- accounting -------------------------------------------------------------

  /**
   * §9.6 physical-byte snapshot. Byte totals come from actual backend
   * measurement (exact head sizes — measurement_quality "exact"); in-process
   * ledgers (admitted/evicted/refetched) are null when this process has no
   * observations (e.g. right after restart) — never fabricated to zero.
   */
  async accountingSnapshot(): Promise<ReuseAccountingSnapshot> {
    const measuredAt = this.clock();
    try {
      const measure = await this.measurePhysical();
      return {
        measuredAt,
        measurement_quality: "exact",
        current_measured_physical_bytes: measure.total,
        shared_public_bytes: measure.publicBytes,
        tenant_private_bytes: measure.tenantBytes,
        per_tenant_private_bytes: measure.perTenant,
        staging_bytes: measure.stagingBytes,
        admitted_bytes_total: this.admittedBytesTotal,
        evicted_bytes_total: this.evictedBytesTotal,
        refetch_after_eviction_events: this.refetchEventCount,
        native_observable_bytes: null,
      };
    } catch {
      return {
        measuredAt,
        measurement_quality: "not_measured",
        current_measured_physical_bytes: null,
        shared_public_bytes: null,
        tenant_private_bytes: null,
        per_tenant_private_bytes: null,
        staging_bytes: null,
        admitted_bytes_total: null,
        evicted_bytes_total: null,
        refetch_after_eviction_events: null,
        native_observable_bytes: null,
      };
    }
  }

  /** Observed accounting events (bounded in-process ledger; oldest dropped). */
  listAccountingEvents(): readonly ReuseAccountingEvent[] {
    return this.accountingLedger;
  }

  // -- internals ---------------------------------------------------------------

  /** Current session state without control-flow narrowing (R3-F1 read helper). */
  private currentSessionState(internal: InternalSession): SessionState {
    return internal.state;
  }

  /** Shared scoped-verification gate for lookup/readScoped/openScopedStream. */
  private async resolveScoped(input: {
    identity: unknown;
    requesterTenant: string | null;
  }): Promise<{ kind: "hit" } & ScopedFacts | { kind: "miss"; code: "not_found"; reason: string } | ReuseStoreRejection> {
    const validated = validateReusableArtifactIdentity(input.identity);
    if (!validated.ok) {
      return rejected("scope_denied", `identity failed validation and cannot be served: ${validated.code}: ${validated.reason}`);
    }
    const identity = validated.identity;
    if (identity.sharing_scope !== "shared_public" && identity.sharing_scope !== "tenant_private") {
      return rejected("scope_denied", `scope ${identity.sharing_scope} objects are never shared or served`);
    }
    if (identity.sharing_scope === "tenant_private") {
      const boundTenant = identity.tenant_id ?? null;
      if ((input.requesterTenant ?? null) !== boundTenant) {
        return rejected("scope_denied", "tenant_private reuse object is not visible to another tenant scope");
      }
    }
    let key: string;
    try {
      key = reuseKeyForIdentity(identity);
    } catch (err) {
      return rejected("scope_denied", backendReason("reuse key derivation failed", err));
    }

    // Refetch-after-eviction gate, conditioned on THIS identity's derived key
    // (the same physical address the eviction removed): if the object
    // re-appeared there (e.g. re-admitted by another store instance on the
    // shared backend), the local marker is stale and physical truth wins. A
    // same-digest copy under a DIFFERENT key never touches this marker. When
    // the key is genuinely absent, the §9.6 signal hook fires (once per
    // eviction, so repeated misses do not overstate refetch work).
    const evicted = this.evictedMarkers.get(key);
    if (evicted != null) {
      if ((await this.headQuiet(key)) != null) {
        this.evictedMarkers.delete(key);
      } else {
        if (!evicted.refetchSignaled) {
          evicted.refetchSignaled = true;
          this.refetchEventCount = (this.refetchEventCount ?? 0) + 1;
          this.emitAccounting({
            event: "refetch_after_eviction",
            timestamp: this.clock(),
            key,
            fingerprint: validated.fingerprint,
            scope: identity.sharing_scope,
            tenantId: identity.tenant_id ?? null,
            physical_retained_delta_bytes: null,
            bytes_freed: null,
            current_measured_physical_bytes: null,
            eviction_reason: evicted.reason,
            reason: null,
            measurement_quality: "exact",
          });
        }
        return missed("reuse object was evicted; refetch from origin is required");
      }
    }
    return {
      kind: "hit",
      fingerprint: validated.fingerprint,
      key,
      scope: identity.sharing_scope,
      tenantId: identity.tenant_id ?? null,
    };
  }

  /**
   * #238 physical-integrity check for dedup/recovery. HEAD is only existence
   * metadata; this helper hashes the bytes that would actually be served.
   * Native stream capability avoids mandatory full-buffering, with getBytes as
   * the explicit degraded fallback. Read errors are bounded and never trigger
   * destructive repair because corruption was not proven.
   */
  private async verifyExistingBody(input: {
    key: string;
    meta: StorageObjectMeta;
    algorithm: ReuseIntegrityAlgorithm;
    expectedDigest: string;
    expectedSizeBytes: number | null;
  }): Promise<{ kind: "verified"; sizeBytes: number } | { kind: "corrupt"; reason: string } | ReuseStoreRejection> {
    if (input.expectedSizeBytes != null && input.meta.size_bytes !== input.expectedSizeBytes) {
      return { kind: "corrupt", reason: "existing reuse object size does not match declared size_bytes" };
    }
    const hash = createHash(input.algorithm);
    let readBytes = 0;
    try {
      const native = this.streamSource?.getStream(input.key) ?? undefined;
      if (native != null) {
        for await (const chunk of native) {
          hash.update(chunk);
          readBytes += chunk.byteLength;
        }
      } else {
        const body = await this.backend.getBytes(input.key);
        if (body === undefined) {
          return rejected("staging_failed", "existing reuse object disappeared during integrity verification");
        }
        hash.update(body);
        readBytes = body.byteLength;
      }
    } catch (err) {
      return rejected("staging_failed", backendReason("existing reuse object integrity read failed", err));
    }
    if (readBytes !== input.meta.size_bytes) {
      return { kind: "corrupt", reason: "existing reuse object byte count changed during integrity verification" };
    }
    if (input.expectedSizeBytes != null && readBytes !== input.expectedSizeBytes) {
      return { kind: "corrupt", reason: "existing reuse object size does not match declared size_bytes" };
    }
    const digest = hash.digest("hex");
    if (digest !== input.expectedDigest) {
      return { kind: "corrupt", reason: "existing reuse object digest does not match its content-addressed identity" };
    }
    return { kind: "verified", sizeBytes: readBytes };
  }

  private guardReuseBodyKey(key: string, op: string): ReuseStoreRejection | null {
    if (typeof key !== "string") {
      return rejected("scope_denied", `${op} target must be a string key`);
    }
    try {
      assertSafeKey(key);
    } catch (err) {
      return rejected("scope_denied", backendReason(`unsafe ${op} key`, err));
    }
    if (!isReuseKey(key)) {
      return rejected("scope_denied", `${op} outside the dedicated "${REUSE_ROOT_PREFIX}" namespace is not permitted`);
    }
    const parsed = parseReuseKey(key);
    if (parsed == null || parsed.kind === "staging") {
      return rejected("scope_denied", `${op} target is not a well-formed reuse body key`);
    }
    return null;
  }

  private acquirePinInternal(key: string, holder: string | null): ReuseLeaseHandle {
    const leaseId = `lease-${randomUUID()}`;
    let set = this.pins.get(key);
    if (set == null) {
      set = new Set();
      this.pins.set(key, set);
    }
    set.add(leaseId);
    this.leases.set(leaseId, key);
    const self = this;
    return {
      leaseId,
      key,
      holder,
      release(): void {
        self.releaseLease(leaseId);
      },
    };
  }

  private pin(key: string): string {
    let set = this.pins.get(key);
    if (set == null) {
      set = new Set();
      this.pins.set(key, set);
    }
    const leaseId = `lease-${randomUUID()}`;
    set.add(leaseId);
    this.leases.set(leaseId, key);
    return leaseId;
  }

  private releaseLease(leaseId: string): void {
    const key = this.leases.get(leaseId);
    if (key == null) return; // idempotent
    this.leases.delete(leaseId);
    const set = this.pins.get(key);
    if (set != null) {
      set.delete(leaseId);
      if (set.size === 0) this.pins.delete(key);
    }
  }

  private ensureIndexed(
    key: string,
    facts: { fingerprint: string; scope: "shared_public" | "tenant_private"; tenantId: string | null; sizeBytes: number },
  ): void {
    const existing = this.index.get(key);
    if (existing != null) {
      if (existing.fingerprint == null) existing.fingerprint = facts.fingerprint;
      return;
    }
    this.index.set(key, {
      fingerprint: facts.fingerprint,
      scope: facts.scope,
      tenantId: facts.tenantId,
      sizeBytes: facts.sizeBytes,
      admittedAt: this.clock(),
      lastServedAt: null,
    });
  }

  private touchIndex(key: string, facts: ScopedFacts, meta: StorageObjectMeta): void {
    const existing = this.index.get(key);
    if (existing != null) {
      existing.lastServedAt = this.clock();
      if (existing.fingerprint == null) existing.fingerprint = facts.fingerprint;
      return;
    }
    this.index.set(key, {
      fingerprint: facts.fingerprint,
      scope: facts.scope,
      tenantId: facts.tenantId,
      sizeBytes: meta.size_bytes,
      admittedAt: meta.last_modified ?? null,
      lastServedAt: this.clock(),
    });
  }

  /** Lazy reconcile with physical state (restart/reopen consistency). */
  private async ensureReconciled(): Promise<void> {
    if (this.reconciled) return;
    try {
      const keys = await this.backend.list(REUSE_ROOT_PREFIX);
      for (const key of keys) {
        const parsed = parseReuseKey(key);
        if (parsed == null || parsed.kind === "staging" || this.index.has(key)) continue;
        const meta = await this.headQuiet(key);
        if (meta == null) continue;
        this.index.set(key, {
          fingerprint: null,
          scope: parsed.kind === "public" ? "shared_public" : "tenant_private",
          tenantId: parsed.tenantId,
          sizeBytes: meta.size_bytes,
          admittedAt: meta.last_modified ?? null,
          lastServedAt: null,
        });
      }
      this.reconciled = true;
    } catch {
      // Physical state could not be enumerated; stay unreconciled and keep
      // every surface bounded (they re-measure per operation anyway).
    }
  }

  private async measurePhysical(): Promise<PhysicalMeasure> {
    const keys = await this.backend.list(REUSE_ROOT_PREFIX);
    const measure: PhysicalMeasure = { publicBytes: 0, tenantBytes: 0, perTenant: {}, stagingBytes: 0, total: 0 };
    for (const key of keys) {
      const meta = await this.headQuiet(key);
      const size = meta?.size_bytes ?? 0;
      measure.total += size;
      const parsed = parseReuseKey(key);
      if (parsed == null) continue; // unparsable reuse-prefixed bytes count in total only
      if (parsed.kind === "public") {
        measure.publicBytes += size;
      } else if (parsed.kind === "tenant") {
        measure.tenantBytes += size;
        if (parsed.tenantId != null) {
          measure.perTenant[parsed.tenantId] = (measure.perTenant[parsed.tenantId] ?? 0) + size;
        }
      } else {
        measure.stagingBytes += size;
      }
    }
    return measure;
  }

  /** Retained total (public + tenant bodies; transient staging excluded). */
  private async safeRetainedTotal(): Promise<number | null> {
    try {
      const measure = await this.measurePhysical();
      return measure.publicBytes + measure.tenantBytes;
    } catch {
      return null; // measurement unavailable: null, never fabricated
    }
  }

  /**
   * Clean up a staging session (abort / verification failure / budget
   * rejection / publish failure / dedup) and emit the bounded
   * staging_discarded accounting event exactly once per discard. The terminal
   * state flip happens synchronously before the first await so a racing
   * complete/abort can never double-emit.
   */
  private async discardSession(internal: InternalSession, reason: string): Promise<void> {
    internal.state = "done";
    this.sessions.delete(internal.session.stagingId);
    await this.deleteQuiet(internal.stagingKey);
    this.emitAccounting({
      event: "staging_discarded",
      timestamp: this.clock(),
      key: internal.stagingKey,
      fingerprint: internal.session.fingerprint,
      scope: internal.session.scope,
      tenantId: internal.session.tenantId,
      physical_retained_delta_bytes: 0,
      bytes_freed: internal.stagedBytes,
      current_measured_physical_bytes: null,
      eviction_reason: null,
      reason: boundReason(reason),
      measurement_quality: "exact",
    });
  }

  private rejectWithCatalog(
    internal: InternalSession,
    outcome: "REJECTED" | "QUARANTINED",
    code: string,
    reason: string,
  ): void {
    const sink = this.publicationSink;
    if (sink?.rejectPublication == null) return;
    try {
      sink.rejectPublication({
        fingerprint: internal.session.fingerprint,
        stagingToken: internal.session.stagingId,
        outcome,
        code,
        reason,
      });
    } catch {
      // bounded: catalog rejection reporting is best-effort
    }
  }

  private emitAccounting(event: ReuseAccountingEvent): void {
    this.accountingLedger.push(event);
    if (this.accountingLedger.length > EVENT_LEDGER_MAX) {
      this.accountingLedger.splice(0, this.accountingLedger.length - EVENT_LEDGER_MAX);
    }
    this.onAccountingEvent?.(event);
  }

  private async headQuiet(key: string): Promise<StorageObjectMeta | undefined> {
    try {
      return await this.backend.head(key);
    } catch {
      return undefined; // treated as unavailable (miss) — bounded, never a raw throw
    }
  }

  private async getBytesQuiet(key: string): Promise<Uint8Array | undefined> {
    try {
      return await this.backend.getBytes(key);
    } catch {
      return undefined; // treated as unavailable (miss) — bounded, never a raw throw
    }
  }

  private async deleteQuiet(key: string): Promise<void> {
    try {
      await this.backend.delete(key);
    } catch {
      // best-effort cleanup; the bounded result carries the failure
    }
  }
}

// Re-exported for consumers so the reuse-namespace facts stay single-sourced.
export { isReuseKey, parseReuseKey, reuseKeyForIdentity } from "./reuse-keys.ts";
export type { ReuseKeyParts } from "./reuse-keys.ts";

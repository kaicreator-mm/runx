/**
 * T-010 (#178) reuse stack composition — the single composition/wiring owner of
 * every v0.5 shared-reuse subsystem (Frozen L2 §§3.1/3.2 component/authority
 * map, §13 lifecycle integration, §14.1/14.2 disabled/outage, §22.2
 * convergence point 4; Execution Pack #178-comment-5983737286).
 *
 * What this module owns — and is the ONLY place that owns:
 * - strict, operation-scoped composition config (fail-closed on unknown
 *   keys/capabilities; bounded startup reports, never thrown deep errors);
 * - the T-002 catalog service over the provided control-plane store (schema
 *   readiness verified; the store constructor remains the single migration
 *   owner of the T-002 DDL);
 * - the T-003 object store over a selected backend capability, with the
 *   storage-side publication sink BOUND to the catalog publication port;
 * - the T-004 policy (single instance; Network verdicts consumed read-only);
 * - the T-006/T-007 relay adapter configs (parsed by the relays' own strict
 *   parsers — no second config authority) with shared lookup/admission ports
 *   bound to the composed store+catalog;
 * - the T-005 OCI seam config + shared port factory (the node-agent side
 *   adapts through `reuse-composition-hooks.ts`, structurally);
 * - the T-008 telemetry aggregation over ONE bounded in-process event sink,
 *   fed by the relay/adapter envelopes AND by the §9.6 evict /
 *   refetch_after_eviction ledger events bridged into T-001 envelopes
 *   (scope-level attribution marker when no operation context is in scope).
 *
 * Behavior contract:
 * - disabled / absent config => no-op composition: NOTHING is constructed,
 *   zero reuse calls occur, v0.4 behavior paths are untouched (the host never
 *   mounts reuse);
 * - missing/unavailable shared subsystem => bounded degradation to the valid
 *   v0.4 origin path or a truthful bounded failure per L2 §14.2 — never a
 *   startup crash, never a fabricated result;
 * - present-but-malformed config (including unknown keys/capabilities and
 *   relay configs the lanes' strict parsers reject) => fail-closed bounded
 *   rejection of the whole composition;
 * - no new external dependencies; cross-package lane modules are imported by
 *   relative path exactly like the existing composition precedents in this
 *   workspace (lane modules themselves are never edited here).
 */
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import {
  RESOURCE_REUSE_CONTRACT_VERSION,
  ReuseDecisionSchema,
  reusableArtifactIdentityFingerprint,
  validateReusableArtifactIdentity,
  validateReuseTelemetryEventEnvelope,
  type ReuseTelemetryEventEnvelope,
  type StorageBackend,
  type ValidatedReusableArtifactIdentity,
} from "@ecf/contracts";
import { defaultClock } from "./config.ts";
import type { Clock } from "./config.ts";
import type { Store } from "./store/sqlite.ts";
import { ReuseCatalogService } from "./reuse-catalog.ts";
import type { ReuseTransitionOutcome } from "./reuse-catalog.ts";
import { aggregateReuseEvents } from "./reuse-telemetry.ts";
import type { ReuseJourneyAggregate } from "./reuse-telemetry.ts";
import { ReuseObjectStore } from "../../storage/src/reuse-store.ts";
import type {
  ReuseAccountingEvent,
  ReuseObjectStoreDeps,
  ReusePublicationSink,
  ReusePublicationSyncReport,
  ReuseSinkResult,
  ReuseStreamSource,
} from "../../storage/src/reuse-store.ts";
import { evaluateReusePolicy, ReusePolicyConfigSchema } from "../../network/src/reuse-policy.ts";
import type {
  ReuseDecisionInputSpec,
  ReuseDecisionOutput,
  ReuseNetworkContextInput,
  ReusePolicyConfig,
} from "../../network/src/reuse-policy.ts";
import { handleNpmRequest } from "../../relay-npm/src/index.ts";
import { parseRelayNpmConfig } from "../../relay-npm/src/config.ts";
import type { RelayNpmConfig } from "../../relay-npm/src/config.ts";
import type {
  NativeStoreHintPort as NpmNativeStoreHintPort,
  NpmRelayResult,
  NpmRequestContext,
  OriginFetchPort as NpmOriginFetchPort,
  SharedAdmissionPort as NpmSharedAdmissionPort,
  SharedLookupPort as NpmSharedLookupPort,
} from "../../relay-npm/src/index.ts";
import { handlePyPiRequest } from "../../relay-pypi/src/index.ts";
import { validateRelayPypiConfig } from "../../relay-pypi/src/config.ts";
import type {
  OriginFetchPort as PypiOriginFetchPort,
  PyPiDecision,
  PyPiRequestContext,
  RelayPypiConfig,
} from "../../relay-pypi/src/index.ts";

// ---------------------------------------------------------------------------
// Bounded helpers
// ---------------------------------------------------------------------------

const REASON_MAX = 512;

function boundedReason(reason: string): string {
  const flat = reason.replace(/\s+/g, " ").trim();
  return flat.length <= REASON_MAX ? flat : `${flat.slice(0, REASON_MAX - 3)}...`;
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function firstZodIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue == null) return "invalid composition config";
  const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${path}${issue.message}`;
}

// ---------------------------------------------------------------------------
// Operation-scoped composition config (strict, fail-closed)
// ---------------------------------------------------------------------------

export const REUSE_COMPOSITION_CONFIG_VERSION = "0.5.0-reuse-composition-r1" as const;

/** Bounded backend capability vocabulary (fail-closed: unknown scheme rejects). */
export const ReuseCompositionBackendSchema = z.enum(["mem", "fs", "oss"]);
export type ReuseCompositionBackend = z.infer<typeof ReuseCompositionBackendSchema>;

const zPositiveInt = z.number().int().positive();

export const ReuseCompositionConfigSchema = z
  .object({
    contract_version: z.literal(REUSE_COMPOSITION_CONFIG_VERSION),
    /** Master switch: false/absent config => exactly v0.4 behavior (nothing mounted). */
    enabled: z.boolean(),
    storage: z
      .object({
        /** Selected backend capability (must be provided in deps.backends). */
        backend: ReuseCompositionBackendSchema,
        /** §9.4 admission budgets (all optional; enforced pre-publication by T-003). */
        budgets: z
          .object({
            globalMaxBytes: zPositiveInt.optional(),
            perTenantMaxBytes: zPositiveInt.optional(),
            maxObjectBytes: zPositiveInt.optional(),
            /** R1-F3 bound: reservation held for in-flight admissions with no declared size_bytes. */
            undeclaredSizeReservationBytes: zPositiveInt.optional(),
          })
          .strict()
          .prefault({}),
        /** R1-F4 bounds: concurrent staging session cap + staging GC age bound. */
        staging: z
          .object({
            maxConcurrentSessions: zPositiveInt.optional(),
            gcMaxAgeSeconds: zPositiveInt.optional(),
          })
          .strict()
          .prefault({}),
      })
      .strict(),
    endpoints: z
      .object({
        /** Shared immutable store endpoint id (echoed into every adapter config). */
        sharedStoreEndpointId: z.string().min(1).max(128),
      })
      .strict(),
    /** T-004 policy config; validated by the policy schema itself (single authority). */
    policy: ReusePolicyConfigSchema.prefault({}),
    /** T-005 OCI seam config (structural ReuseOciSeamConfig; node-agent normalizes fail-closed). */
    ociSeam: z
      .object({
        enabled: z.boolean().default(false),
        sharedEndpointId: z.string().min(1).max(128).nullish().default(null),
        originAuthority: z
          .object({
            authority_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
            canonical_origin: z.string().min(8).max(2048),
            authorization_class: z.enum(["public", "tenant_private"]),
          })
          .strict()
          .nullish()
          .default(null),
        tenantId: z.string().min(1).max(128).nullish().default(null),
        buildkitPublicCacheAllowed: z.boolean().default(false),
        originFallbackAuthorized: z.boolean().default(false),
      })
      .strict()
      .prefault({}),
    /** T-006 npm relay config; parsed by the relay's own strict parser (no re-definition). */
    npm: z.unknown().optional(),
    /** T-007 PyPI relay config; parsed by the relay's own strict validator (no re-definition). */
    pypi: z.unknown().optional(),
    telemetry: z
      .object({
        /** Bound of the in-process event sink (bounded memory, oldest dropped). */
        maxEvents: z.number().int().min(100).max(100_000).default(10_000),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type ReuseCompositionConfig = z.infer<typeof ReuseCompositionConfigSchema>;
export type ReuseCompositionConfigInput = z.input<typeof ReuseCompositionConfigSchema>;

// ---------------------------------------------------------------------------
// Bounded startup reporting
// ---------------------------------------------------------------------------

export type ReuseCompositionSubsystem =
  | "config"
  | "catalog-schema"
  | "catalog"
  | "object-store"
  | "policy"
  | "adapter-npm"
  | "adapter-pypi"
  | "adapter-oci-seam"
  | "telemetry";

export interface ReuseCompositionSubsystemReport {
  subsystem: ReuseCompositionSubsystem;
  status: "ok" | "degraded" | "failed" | "disabled";
  reason: string;
}

export interface ReuseCompositionStartup {
  /** composed | degraded | rejected — bounded, never a thrown deep error. */
  kind: "composed" | "degraded" | "rejected";
  enabled: boolean;
  reports: readonly ReuseCompositionSubsystemReport[];
}

// ---------------------------------------------------------------------------
// Composed subsystem surfaces
// ---------------------------------------------------------------------------

/** Bounded in-process T-001 event collection port + T-008 aggregation (single sink). */
export interface ComposedTelemetry {
  readonly maxEvents: number;
  /** Validate + collect one T-001 envelope; malformed entries are counted, never thrown. */
  collect(event: unknown): void;
  /** Bounded snapshot of the collected stream. */
  events(): readonly ReuseTelemetryEventEnvelope[];
  /** Malformed entries refused by the T-001 envelope validation. */
  readonly rejectedCount: number;
  /** Fold the collected stream through the T-008 aggregator (pure, deterministic). */
  aggregate(): ReuseJourneyAggregate;
}

/** The ONE composed policy instance shared by every adapter (no adapter re-defines it). */
export interface ComposedPolicy {
  readonly config: ReusePolicyConfig;
  /** evaluateReusePolicy bound to the composed config (Network verdicts consumed read-only). */
  evaluate(input: ReuseDecisionInputSpec, network: ReuseNetworkContextInput): ReuseDecisionOutput;
}

/** Bounded admission result; the T-003 publication-sync report is surfaced verbatim (F5). */
export type ComposedSharedAdmissionResult =
  | { ok: true; admissionId: string; deduplicated: boolean; publicationSync: ReusePublicationSyncReport }
  | { ok: false; reason: string };

/** Structural match of the T-005 seam config (node-agent normalizes fail-closed on consume). */
export interface ComposedOciSeamConfig {
  readonly enabled: boolean;
  readonly sharedEndpointId: string | null;
  readonly originAuthority: {
    authority_id: string;
    canonical_origin: string;
    authorization_class: "public" | "tenant_private";
  } | null;
  readonly tenantId: string | null;
  readonly buildkitPublicCacheAllowed: boolean;
  readonly originFallbackAuthorized: boolean;
}

/** Structural match of the T-005 seam port set (OciReusePorts); transports stay injected. */
export interface ComposedOciSeamPorts {
  native: { probe(ref: { image: string; digest: string }): Promise<{ hit: boolean; size_bytes?: number | null }> };
  shared: {
    lookup(
      identity: ValidatedReusableArtifactIdentity,
    ): Promise<
      | { status: "hit"; bytes: Uint8Array; admission_proof: { digest: string; identity_fingerprint: string } }
      | { status: "miss" }
      | { status: "unavailable"; detail?: string }
    >;
  };
  origin: {
    fetch(
      ref: { image: string; digest: string },
    ): Promise<
      | { status: "fetched"; bytes: Uint8Array }
      | { status: "denied"; detail?: string }
      | { status: "unavailable"; detail?: string }
    >;
  };
}

export interface ComposedNpmAdapter {
  /** Null when the adapter is not mounted (disabled composition / no config / rejected). */
  readonly config: RelayNpmConfig | null;
  readonly policy: ComposedPolicy;
  readonly sharedLookup: NpmSharedLookupPort | null;
  readonly sharedAdmission: NpmSharedAdmissionPort | null;
  /**
   * Run one npm relay request through the composed wiring; origin transport
   * (and optional native hint) stay injected. Result events feed the composed
   * telemetry sink. Bounded refusal when the adapter is not mounted.
   */
  handle(
    ctx: NpmRequestContext,
    transport: { originFetch: NpmOriginFetchPort; nativeStoreHint?: NpmNativeStoreHintPort },
  ): Promise<NpmRelayResult>;
}

export interface ComposedPypiAdapter {
  readonly config: RelayPypiConfig | null;
  readonly policy: ComposedPolicy;
  handle(ctx: PyPiRequestContext, transport: { origin: PypiOriginFetchPort }): Promise<PyPiDecision>;
}

export interface ComposedOciSeamAdapter {
  readonly config: ComposedOciSeamConfig;
  readonly policy: ComposedPolicy;
  /**
   * Admit one origin-verified OCI body into the shared store (the T-005 seam
   * has no write port by design — the composition performs the atomic
   * admission exactly the way the relays do). Tampered bodies land the
   * catalog QUARANTINED path; nothing is ever staged or served.
   */
  admitOriginArtifact(input: {
    identity: unknown;
    body: Uint8Array;
    operation: { operation_id: string; workload_id?: string | null; tenant_id?: string | null };
  }): Promise<ComposedSharedAdmissionResult>;
  /** Build the T-005 seam port set: shared bound to the composed store+catalog, transports injected. */
  buildPorts(transport: {
    native: ComposedOciSeamPorts["native"];
    origin: ComposedOciSeamPorts["origin"];
  }): ComposedOciSeamPorts;
}

export interface ReuseCompositionStack {
  /** Bounded startup result (which subsystem, why) — never a thrown deep error. */
  readonly startup: ReuseCompositionStartup;
  /** T-002 catalog service; null unless fully composed. */
  readonly catalog: ReuseCatalogService | null;
  /** T-003 object store with the catalog publication sink bound; null when degraded. */
  readonly objectStore: ReuseObjectStore | null;
  /** The ONE composed policy shared by every adapter. */
  readonly policy: ComposedPolicy;
  readonly adapters: {
    readonly npm: ComposedNpmAdapter;
    readonly pypi: ComposedPypiAdapter;
    readonly ociSeam: ComposedOciSeamAdapter;
  };
  readonly telemetry: ComposedTelemetry;
  /**
   * Raw §9.6 physical accounting ledger (T-003 shape). Storage evict /
   * refetch_after_eviction ledger events are ALSO bridged into the telemetry
   * sink as T-001 envelopes (operation id from the triggering call context
   * when in scope, else the documented "reuse-scope" marker); admit /
   * staging_discarded events stay ledger-only (admission envelopes are owned
   * by the relay/adapter paths — no double counting).
   */
  storageAccounting(): readonly ReuseAccountingEvent[];
  /** Bounded, idempotent teardown. Caller-owned deps (store/backends) are NOT closed. */
  dispose(): void;
}

export interface ReuseCompositionDeps {
  /** Control-plane store carrying the T-002 reuse catalog tables (owner: SqliteStore migrations). */
  catalogStore: Store;
  clock?: Clock;
  /**
   * Backend capability factories keyed by scheme. Selecting a configured scheme
   * with no provided factory degrades the object store (§14.2); selecting an
   * unknown scheme rejects the composition (fail-closed).
   */
  backends?: Partial<Record<ReuseCompositionBackend, () => StorageBackend>>;
  /** Optional native chunked stream source for the object store (T003-READ-02). */
  streamSource?: ReuseStreamSource;
  /** Optional external observer for every collected telemetry envelope (bounded, never awaited). */
  onTelemetryEvent?: (event: ReuseTelemetryEventEnvelope) => void;
  stagingTokenFactory?: () => string;
}

// ---------------------------------------------------------------------------
// Telemetry sink
// ---------------------------------------------------------------------------

class BoundedTelemetrySink implements ComposedTelemetry {
  readonly maxEvents: number;
  private readonly observer: ((event: ReuseTelemetryEventEnvelope) => void) | undefined;
  private collected: ReuseTelemetryEventEnvelope[] = [];
  private refused = 0;
  private disposed = false;

  constructor(maxEvents: number, observer: ((event: ReuseTelemetryEventEnvelope) => void) | undefined) {
    this.maxEvents = maxEvents;
    this.observer = observer;
  }

  collect(event: unknown): void {
    if (this.disposed) return;
    const validated = validateReuseTelemetryEventEnvelope(event);
    if (!validated.ok) {
      this.refused += 1;
      return;
    }
    this.collected.push(validated.envelope);
    if (this.collected.length > this.maxEvents) {
      this.collected.splice(0, this.collected.length - this.maxEvents);
    }
    try {
      this.observer?.(validated.envelope);
    } catch {
      // bounded: an observer defect never propagates into producers
    }
  }

  events(): readonly ReuseTelemetryEventEnvelope[] {
    return [...this.collected];
  }

  get rejectedCount(): number {
    return this.refused;
  }

  aggregate(): ReuseJourneyAggregate {
    return aggregateReuseEvents(this.collected);
  }

  dispose(): void {
    this.disposed = true;
    this.collected = [];
  }
}

// ---------------------------------------------------------------------------
// Storage §9.6 ledger -> T-001 envelope bridge (T-011/#179 Class B repair)
// ---------------------------------------------------------------------------

/**
 * Documented scope-level operation attribution marker for bridged storage
 * accounting events whose triggering call carries no operation context
 * (host-driven evictions, seam lookups). It never fabricates an operation id.
 */
export const REUSE_SCOPE_OPERATION_ID = "reuse-scope" as const;

/** Operation attribution captured from a composition call context, if any. */
interface AccountingAttribution {
  operation_id: string;
  workload_id: string | null;
  tenant_id: string | null;
}

/**
 * Map one storage §9.6 accounting event into a T-001 envelope. Only the
 * `evict` and `refetch_after_eviction` kinds are mapped (they are §12.1
 * family members the aggregator consumes); `admit` stays with the
 * relay/adapter-owned admission envelopes (no double counting) and
 * `staging_discarded` has no §12.1 event type. Bytes are carried verbatim
 * from the ledger (evicted bytes as the negative retained delta; refetch
 * signal bytes stay null — the paired origin_fetch envelope owns them).
 */
function storageAccountingEnvelope(
  event: ReuseAccountingEvent,
  attribution: AccountingAttribution | undefined,
): ReuseTelemetryEventEnvelope {
  const isEvict = event.event === "evict";
  return {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    event: isEvict ? "reuse.evict" : "reuse.refetch_after_eviction",
    timestamp: event.timestamp,
    operation_id: attribution?.operation_id ?? REUSE_SCOPE_OPERATION_ID,
    workload_id: attribution?.workload_id ?? null,
    tenant_id: event.tenantId,
    ecosystem: null,
    object_kind: null,
    identity_fingerprint: event.fingerprint,
    source_authority_id: null,
    sharing_scope: event.scope,
    locality: null,
    path: isEvict ? "shared" : "origin",
    verdict: isEvict ? "shared_lookup_hit" : "origin_only",
    reason_code: isEvict ? "shared_object_available" : null,
    eviction_reason: event.eviction_reason,
    metadata_control_bytes: 0,
    artifact_body_bytes: null,
    shared_bytes_served: 0,
    native_local_bytes_observed: null,
    physical_retained_delta_bytes: event.physical_retained_delta_bytes,
    current_measured_physical_bytes: event.current_measured_physical_bytes,
    network_destination_category: null,
    budget_verdict: "not_evaluated",
    measurement_quality: event.measurement_quality,
  };
}

// ---------------------------------------------------------------------------
// Storage publication sink bound to the catalog publication port (T-010 WIRE-01)
// ---------------------------------------------------------------------------

function catalogPublicationSink(catalog: ReuseCatalogService): ReusePublicationSink {
  const bounded = (outcome: ReuseTransitionOutcome): ReuseSinkResult =>
    outcome.kind === "advanced"
      ? { ok: true }
      : { ok: false, reason: boundedReason(`${outcome.code}: ${outcome.reason}`) };
  return {
    recordVerification: (input) => bounded(catalog.recordVerification(input)),
    confirmPublication: (input) => bounded(catalog.confirmPublication(input)),
    rejectPublication: (input) => bounded(catalog.rejectPublication(input)),
  };
}

// ---------------------------------------------------------------------------
// Shared reuse service — the single lookup/admission brain over catalog+store
// ---------------------------------------------------------------------------

type SharedLookupOutcome =
  | { kind: "hit"; bytes: Uint8Array; sizeBytes: number; key: string; fingerprint: string }
  | { kind: "miss"; reason: string }
  | { kind: "unavailable"; reason: string };

class ComposedSharedReuse {
  private readonly catalog: ReuseCatalogService | null;
  private readonly objectStore: ReuseObjectStore | null;
  private readonly catalogStore: Store | null;
  private readonly clock: Clock;
  private readonly tokenFactory: () => string;
  private readonly telemetry: BoundedTelemetrySink;
  private readonly attribution: AsyncLocalStorage<AccountingAttribution> | null;

  constructor(
    catalog: ReuseCatalogService | null,
    objectStore: ReuseObjectStore | null,
    catalogStore: Store | null,
    clock: Clock,
    tokenFactory: () => string,
    telemetry: BoundedTelemetrySink,
    attribution: AsyncLocalStorage<AccountingAttribution> | null = null,
  ) {
    this.catalog = catalog;
    this.objectStore = objectStore;
    this.catalogStore = catalogStore;
    this.clock = clock;
    this.tokenFactory = tokenFactory;
    this.telemetry = telemetry;
    this.attribution = attribution;
  }

  get available(): boolean {
    return this.catalog != null && this.objectStore != null && this.catalogStore != null;
  }

  /** Shared lookup by the validated identity (OCI seam path). */
  async lookupByIdentity(identity: ValidatedReusableArtifactIdentity): Promise<SharedLookupOutcome> {
    if (!this.available || this.catalog == null || this.objectStore == null) {
      return { kind: "unavailable", reason: "shared reuse store is unavailable (composition degraded)" };
    }
    const requesterTenant = identity.tenant_id ?? null;
    const catalogResult = this.catalog.lookup({ identity, requesterTenant });
    if (catalogResult.kind === "rejected") {
      return { kind: "miss", reason: boundedReason(`${catalogResult.code}: ${catalogResult.reason}`) };
    }
    if (catalogResult.kind === "miss") {
      return { kind: "miss", reason: `catalog ${catalogResult.code}` };
    }
    const read = await this.objectStore.readScoped({ identity, requesterTenant });
    if (read.kind === "hit") {
      return {
        kind: "hit",
        bytes: read.bytes,
        sizeBytes: read.sizeBytes,
        key: read.key,
        fingerprint: reusableArtifactIdentityFingerprint(identity),
      };
    }
    return read.kind === "miss"
      ? { kind: "miss", reason: boundedReason(read.reason) }
      : { kind: "unavailable", reason: boundedReason(`${read.code}: ${read.reason}`) };
  }

  /**
   * Shared lookup by identity fingerprint (npm/PyPI relay path): the catalog's
   * canonical identity row resolves the typed identity, scope is re-checked
   * BEFORE any reveal (§11.4), and the physical body is read through the
   * scoped storage surface.
   */
  async lookupByFingerprint(
    fingerprint: string,
    scope: { sharing_scope: "shared_public" | "tenant_private"; tenant_id: string | null },
  ): Promise<SharedLookupOutcome> {
    if (!this.available || this.catalog == null || this.objectStore == null || this.catalogStore == null) {
      return { kind: "unavailable", reason: "shared reuse store is unavailable (composition degraded)" };
    }
    let row;
    try {
      row = this.catalogStore.getReuseCatalogRecord(fingerprint);
    } catch (err) {
      return { kind: "unavailable", reason: boundedReason(`catalog read failed: ${errMessage(err)}`) };
    }
    if (row == null) return { kind: "miss", reason: "catalog absent" };
    // Authorization BEFORE reveal: a scope/tenant mismatch is a bounded miss.
    if (row.sharing_scope !== scope.sharing_scope) return { kind: "miss", reason: "sharing scope mismatch" };
    if (row.sharing_scope === "tenant_private" && (row.tenant_id ?? null) !== (scope.tenant_id ?? null)) {
      return { kind: "miss", reason: "tenant scope mismatch" };
    }
    if (row.state !== "AVAILABLE" || !row.verified || row.body_ref == null) {
      return { kind: "miss", reason: `catalog state ${row.state}` };
    }
    let canonical: unknown;
    try {
      canonical = JSON.parse(row.canonical_json);
    } catch {
      return { kind: "miss", reason: "catalog canonical identity unparsable" };
    }
    const validated = validateReusableArtifactIdentity(canonical);
    if (!validated.ok || reusableArtifactIdentityFingerprint(validated.identity) !== fingerprint) {
      return { kind: "miss", reason: "catalog canonical identity does not match the fingerprint" };
    }
    const read = await this.objectStore.readScoped({ identity: validated.identity, requesterTenant: scope.tenant_id });
    if (read.kind === "hit") {
      return { kind: "hit", bytes: read.bytes, sizeBytes: read.sizeBytes, key: read.key, fingerprint };
    }
    return read.kind === "miss"
      ? { kind: "miss", reason: boundedReason(read.reason) }
      : { kind: "unavailable", reason: boundedReason(`${read.code}: ${read.reason}`) };
  }

  /**
   * Atomic shared admission of a verified body: catalog publication (fenced)
   * -> storage staging/publish (the bound sink drives the catalog transitions)
   * -> bounded result with the T-003 publication-sync report surfaced.
   *
   * The composition re-verifies the body against the identity integrity BEFORE
   * any state is touched: a tampered body lands the catalog QUARANTINED path
   * (§11.3) and nothing is staged, published or served.
   */
  async admitIdentity(
    identityInput: unknown,
    body: Uint8Array,
    operation?: { operation_id: string; workload_id?: string | null; tenant_id?: string | null },
  ): Promise<ComposedSharedAdmissionResult> {
    // Operation attribution scope: §9.6 ledger events bridged while this
    // admission runs carry its operation id (never a fabricated one).
    if (operation == null || this.attribution == null) {
      return this.admitIdentityInner(identityInput, body, operation);
    }
    return this.attribution.run(
      { operation_id: operation.operation_id, workload_id: operation.workload_id ?? null, tenant_id: operation.tenant_id ?? null },
      () => this.admitIdentityInner(identityInput, body, operation),
    );
  }

  private async admitIdentityInner(
    identityInput: unknown,
    body: Uint8Array,
    operation?: { operation_id: string; workload_id?: string | null; tenant_id?: string | null },
  ): Promise<ComposedSharedAdmissionResult> {
    if (!this.available || this.catalog == null || this.objectStore == null) {
      return { ok: false, reason: "shared reuse store is unavailable (composition degraded); admission skipped" };
    }
    const validated = validateReusableArtifactIdentity(identityInput);
    if (!validated.ok) {
      return {
        ok: false,
        reason: boundedReason(`invalid reusable artifact identity: ${validated.code}: ${validated.reason}`),
      };
    }
    const identity = validated.identity;
    const algorithm = identity.integrity.algorithm;
    const bodyDigest = createHash(algorithm).update(body).digest("hex");
    if (bodyDigest !== identity.integrity.value) {
      // Quarantine path: open the publication and reject it terminally so the
      // corrupt attempt is recorded; nothing is ever staged or served.
      const quarantineToken = this.tokenFactory();
      const begin = this.catalog.beginPublication({ identity, stagingToken: quarantineToken });
      if (begin.kind === "started" || begin.kind === "replay") {
        this.catalog.rejectPublication({
          fingerprint: begin.fingerprint,
          stagingToken: quarantineToken,
          outcome: "QUARANTINED",
          code: "integrity_mismatch",
          reason: "admission body failed the identity integrity verification before staging",
        });
      }
      return {
        ok: false,
        reason: `admission body failed integrity verification (${algorithm} mismatch); catalog row QUARANTINED, nothing staged or served`,
      };
    }
    if (
      operation != null &&
      (typeof operation.operation_id !== "string" || operation.operation_id.length === 0 || operation.operation_id.length > 128)
    ) {
      return { ok: false, reason: "admission attribution requires a bounded operation_id (1..128)" };
    }

    const stagingToken = this.tokenFactory();
    const catalog = this.catalog;

    // Storage first: the content-addressed physical truth decides the shape of
    // the admission before any catalog publication is opened.
    const stagingBegin = await this.objectStore.beginStaging({ identity, stagingToken });
    if (stagingBegin.kind === "already_present") {
      // Content-addressed dedup: the physical object stands. The catalog row
      // either is already AVAILABLE (nothing to do) or must be advanced to
      // AVAILABLE directly with the existing body ref.
      const existing = catalog.lookup({ identity, requesterTenant: identity.tenant_id ?? null });
      if (existing.kind === "hit") {
        this.emitAdmission(identity, existing.record.fingerprint, operation, 0);
        return { ok: true, admissionId: stagingToken, deduplicated: true, publicationSync: { ok: true, dedup: true } };
      }
      const begin = catalog.beginPublication({ identity, stagingToken });
      if (begin.kind === "rejected") {
        return { ok: false, reason: boundedReason(`catalog publication refused: ${begin.code}: ${begin.reason}`) };
      }
      const verification = catalog.recordVerification({
        fingerprint: begin.fingerprint,
        stagingToken,
        verification: {
          algorithm,
          expected_digest: identity.integrity.value,
          verified_digest: bodyDigest,
          evidence_kind: "verified_body_hash",
        },
        sizeBytes: stagingBegin.sizeBytes,
      });
      if (verification.kind === "rejected") {
        return {
          ok: false,
          reason: boundedReason(`catalog verification refused: ${verification.code}: ${verification.reason}`),
        };
      }
      const confirmed = catalog.confirmPublication({
        fingerprint: begin.fingerprint,
        stagingToken,
        bodyRef: stagingBegin.key,
      });
      if (confirmed.kind === "rejected") {
        return {
          ok: false,
          reason: boundedReason(`catalog confirmation refused: ${confirmed.code}: ${confirmed.reason}`),
        };
      }
      this.emitAdmission(identity, begin.fingerprint, operation, 0);
      return { ok: true, admissionId: stagingToken, deduplicated: true, publicationSync: { ok: true, dedup: true } };
    }
    if (stagingBegin.kind === "rejected") {
      return {
        ok: false,
        reason: boundedReason(`shared store refused staging: ${stagingBegin.code}: ${stagingBegin.reason}`),
      };
    }

    // Fresh physical admission: open the fenced catalog publication, record
    // staging, then stage + publish through storage (whose bound sink drives
    // the catalog VERIFIED->AVAILABLE transitions).
    const begin = catalog.beginPublication({ identity, stagingToken });
    if (begin.kind === "rejected") {
      await this.objectStore.abortStaging(stagingBegin.session, "composition admission: catalog publication refused");
      return { ok: false, reason: boundedReason(`catalog publication refused: ${begin.code}: ${begin.reason}`) };
    }
    const fingerprint = begin.fingerprint;
    const rejectCatalog = (code: string, reason: string): void => {
      catalog.rejectPublication({ fingerprint, stagingToken, outcome: "REJECTED", code, reason });
    };

    const staged = catalog.recordStaging({ fingerprint, stagingToken });
    if (staged.kind === "rejected") {
      await this.objectStore.abortStaging(stagingBegin.session, "composition admission: catalog staging refused");
      return { ok: false, reason: boundedReason(`catalog staging refused: ${staged.code}: ${staged.reason}`) };
    }

    const written = await this.objectStore.writeStaging(stagingBegin.session, body);
    if (written.kind === "rejected") {
      await this.objectStore.abortStaging(stagingBegin.session, "composition admission: staging write failed");
      rejectCatalog(written.code, written.reason);
      return { ok: false, reason: boundedReason(`staging write failed: ${written.code}: ${written.reason}`) };
    }

    const completed = await this.objectStore.completeStaging(stagingBegin.session);
    if (completed.kind === "rejected") {
      rejectCatalog(completed.code, completed.reason);
      return { ok: false, reason: boundedReason(`publication failed: ${completed.code}: ${completed.reason}`) };
    }
    // The storage-bound sink already drove the catalog VERIFIED->AVAILABLE; its
    // bounded sync report is surfaced verbatim (T-003 F5).
    this.emitAdmission(identity, fingerprint, operation, completed.deduplicated ? 0 : completed.sizeBytes);
    return {
      ok: true,
      admissionId: stagingToken,
      deduplicated: completed.deduplicated,
      publicationSync: completed.publicationSync,
    };
  }

  /**
   * Physical-lane admission envelope (only when an operation attribution
   * exists — storage accounting events without one are never fabricated into
   * envelopes). Relay flows emit their own T-001 events with full request
   * context, so this stays null for relay-driven admissions.
   */
  private emitAdmission(
    identity: ValidatedReusableArtifactIdentity,
    fingerprint: string,
    operation: { operation_id: string; workload_id?: string | null; tenant_id?: string | null } | undefined,
    retainedDeltaBytes: number,
  ): void {
    if (operation == null) return;
    const envelope: ReuseTelemetryEventEnvelope = {
      contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
      event: "reuse.admission",
      timestamp: this.clock(),
      operation_id: operation.operation_id,
      workload_id: operation.workload_id ?? null,
      tenant_id: operation.tenant_id ?? null,
      ecosystem: identity.ecosystem,
      object_kind: identity.object_kind,
      identity_fingerprint: fingerprint,
      source_authority_id: identity.source_authority.authority_id,
      sharing_scope: identity.sharing_scope,
      locality: null,
      path: "origin",
      verdict: "origin_only",
      reason_code: "no_safe_shared_source",
      eviction_reason: null,
      metadata_control_bytes: 0,
      artifact_body_bytes: null,
      shared_bytes_served: 0,
      native_local_bytes_observed: null,
      physical_retained_delta_bytes: retainedDeltaBytes,
      current_measured_physical_bytes: null,
      network_destination_category: null,
      budget_verdict: "not_evaluated",
      measurement_quality: "exact",
    };
    this.telemetry.collect(envelope);
  }
}

// ---------------------------------------------------------------------------
// Adapter construction
// ---------------------------------------------------------------------------

function npmNotMountedRefusal(): NpmRelayResult {
  return {
    outcome: "refused",
    status: 503,
    headers: { "content-type": "application/json" },
    body: new TextEncoder().encode(
      JSON.stringify({ error: "reuse_disabled", detail: "reuse composition not mounted for this adapter" }),
    ),
    decision: ReuseDecisionSchema.parse({ verdict: "bypass", path: "bypass", reason_code: "reuse_disabled" }),
    events: [],
  };
}

function pypiNotMountedDecision(): PyPiDecision {
  return {
    request_class: "control",
    verdict: "bypass",
    path: "bypass",
    reason_code: "reuse_disabled",
    action: {
      kind: "fail",
      status: 503,
      reason_code: "reuse_disabled",
      message: "reuse composition not mounted for this adapter",
    },
    events: [],
    admission_fingerprint: null,
  };
}

function makeNpmAdapter(args: {
  config: RelayNpmConfig | null;
  policy: ComposedPolicy;
  shared: ComposedSharedReuse;
  telemetry: BoundedTelemetrySink;
  attribution?: AsyncLocalStorage<AccountingAttribution>;
}): ComposedNpmAdapter {
  const { config, policy, shared, telemetry, attribution } = args;
  const sharedLookup: NpmSharedLookupPort | null = config
    ? {
        lookup: async (query) => {
          const outcome = await shared.lookupByFingerprint(query.identity_fingerprint, {
            sharing_scope: query.sharing_scope === "tenant_private" ? "tenant_private" : "shared_public",
            tenant_id: query.tenant_id,
          });
          if (outcome.kind === "hit") return { ok: true, body: outcome.bytes };
          return {
            ok: false,
            reason:
              outcome.kind === "unavailable"
                ? ("shared_object_unavailable" as const)
                : ("shared_object_missing" as const),
          };
        },
      }
    : null;
  const sharedAdmission: NpmSharedAdmissionPort | null = config
    ? {
        admit: async (identity, verifiedBody) => {
          const result = await shared.admitIdentity(identity, verifiedBody);
          return result.ok ? { ok: true, admission_id: result.admissionId } : { ok: false, reason: result.reason };
        },
      }
    : null;
  return {
    config,
    policy,
    sharedLookup,
    sharedAdmission,
    async handle(ctx, transport) {
      if (config == null || sharedLookup == null || sharedAdmission == null) {
        return npmNotMountedRefusal();
      }
      const invoke = (): Promise<NpmRelayResult> =>
        handleNpmRequest(ctx, config, {
          originFetch: transport.originFetch,
          nativeStoreHint: transport.nativeStoreHint,
          sharedLookup,
          sharedAdmission,
        });
      const result =
        attribution == null
          ? await invoke()
          : await attribution.run(
              { operation_id: ctx.operation_id, workload_id: ctx.workload_id ?? null, tenant_id: ctx.tenant_id ?? null },
              invoke,
            );
      for (const event of result.events) telemetry.collect(event);
      return result;
    },
  };
}

function makePypiAdapter(args: {
  config: RelayPypiConfig | null;
  policy: ComposedPolicy;
  shared: ComposedSharedReuse;
  telemetry: BoundedTelemetrySink;
  attribution?: AsyncLocalStorage<AccountingAttribution>;
}): ComposedPypiAdapter {
  const { config, policy, shared, telemetry, attribution } = args;
  const ports =
    config == null
      ? null
      : {
          shared: {
            lookup: async (request: {
              identity_fingerprint: string;
              sharing_scope: "shared_public" | "tenant_private";
              tenant_id: string | null;
            }) => {
              const outcome = await shared.lookupByFingerprint(request.identity_fingerprint, {
                sharing_scope: request.sharing_scope,
                tenant_id: request.tenant_id,
              });
              if (outcome.kind === "hit") {
                return { found: true, body: outcome.bytes, size_bytes: outcome.sizeBytes };
              }
              return {
                found: false,
                body: null,
                size_bytes: null,
                ...(outcome.kind === "unavailable" ? { unavailable: true } : {}),
              };
            },
          },
          admission: {
            admit: async (request: { identity: ValidatedReusableArtifactIdentity; body: Uint8Array }) => {
              const result = await shared.admitIdentity(request.identity, request.body);
              return { admitted: result.ok };
            },
          },
        };
  return {
    config,
    policy,
    async handle(ctx, transport) {
      if (config == null || ports == null) {
        return pypiNotMountedDecision();
      }
      const invoke = (): Promise<PyPiDecision> =>
        handlePyPiRequest(ctx, config, {
          shared: ports.shared,
          admission: ports.admission,
          origin: transport.origin,
        });
      const decisionResult =
        attribution == null
          ? await invoke()
          : await attribution.run(
              { operation_id: ctx.operation_id, workload_id: ctx.workload_id ?? null, tenant_id: ctx.tenant_id ?? null },
              invoke,
            );
      for (const event of decisionResult.events) telemetry.collect(event);
      return decisionResult;
    },
  };
}

function makeOciSeamAdapter(args: {
  config: ComposedOciSeamConfig;
  policy: ComposedPolicy;
  shared: ComposedSharedReuse;
}): ComposedOciSeamAdapter {
  const { config, policy, shared } = args;
  return {
    config,
    policy,
    admitOriginArtifact: async (input) => shared.admitIdentity(input.identity, input.body, input.operation),
    buildPorts: (transport) => ({
      native: transport.native,
      origin: transport.origin,
      shared: {
        lookup: async (identity) => {
          const outcome = await shared.lookupByIdentity(identity);
          if (outcome.kind === "hit") {
            return {
              status: "hit" as const,
              bytes: outcome.bytes,
              admission_proof: {
                digest: `${identity.integrity.algorithm}:${identity.integrity.value}`,
                identity_fingerprint: outcome.fingerprint,
              },
            };
          }
          if (outcome.kind === "unavailable") return { status: "unavailable" as const, detail: outcome.reason };
          return { status: "miss" as const };
        },
      },
    }),
  };
}

// ---------------------------------------------------------------------------
// Unmounted / rejected stack skeleton
// ---------------------------------------------------------------------------

function unmountedStack(startup: ReuseCompositionStartup): ReuseCompositionStack {
  const telemetry = new BoundedTelemetrySink(10_000, undefined);
  const policyConfig = ReusePolicyConfigSchema.parse({});
  const policy: ComposedPolicy = {
    config: policyConfig,
    evaluate: (input, network) => evaluateReusePolicy(input, policyConfig, network),
  };
  const shared = new ComposedSharedReuse(null, null, null, defaultClock, () => `unmounted-${randomUUID()}`, telemetry);
  return {
    startup,
    catalog: null,
    objectStore: null,
    policy,
    adapters: {
      npm: makeNpmAdapter({ config: null, policy, shared, telemetry }),
      pypi: makePypiAdapter({ config: null, policy, shared, telemetry }),
      ociSeam: makeOciSeamAdapter({
        config: {
          enabled: false,
          sharedEndpointId: null,
          originAuthority: null,
          tenantId: null,
          buildkitPublicCacheAllowed: false,
          originFallbackAuthorized: false,
        },
        policy,
        shared,
      }),
    },
    telemetry,
    storageAccounting: () => [],
    dispose(): void {
      telemetry.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// composeReuseStack — the single composition owner
// ---------------------------------------------------------------------------

export function composeReuseStack(rawConfig: unknown, deps: ReuseCompositionDeps): ReuseCompositionStack {
  const reports: ReuseCompositionSubsystemReport[] = [];
  const clock = deps.clock ?? defaultClock;

  // 0. Absent config (undefined/null) is the disabled no-op — fail-safe, the
  //    exact v0.4 behavior (nothing mounted, zero reuse calls).
  if (rawConfig == null) {
    reports.push({
      subsystem: "config",
      status: "disabled",
      reason: "no reuse composition config provided: nothing is constructed; v0.4 behavior paths are untouched",
    });
    return unmountedStack({ kind: "composed", enabled: false, reports });
  }

  // 1. Strict, fail-closed config parse. A rejected composition constructs
  //    NOTHING and never throws across this boundary.
  const parsed = ReuseCompositionConfigSchema.safeParse(rawConfig);
  if (!parsed.success) {
    reports.push({
      subsystem: "config",
      status: "failed",
      reason: boundedReason(`composition config rejected (fail closed): ${firstZodIssue(parsed.error)}`),
    });
    return unmountedStack({ kind: "rejected", enabled: false, reports });
  }
  const config = parsed.data;

  // 2. Master switch disabled: v0.4 no-op — nothing constructed, zero reuse calls.
  if (!config.enabled) {
    reports.push({
      subsystem: "config",
      status: "disabled",
      reason:
        "reuse composition disabled: no subsystem is constructed and no reuse port exists; v0.4 behavior paths are untouched (the host does not mount reuse)",
    });
    return unmountedStack({ kind: "composed", enabled: false, reports });
  }

  // 3. Relay adapter configs — parsed by the lanes' own strict parsers. A
  //    present-but-malformed config rejects the composition (fail closed); an
  //    absent config degrades that adapter to the unmounted v0.4 passthrough.
  let npmConfig: RelayNpmConfig | null = null;
  if (config.npm !== undefined) {
    const npmParsed = parseRelayNpmConfig(config.npm);
    if (!npmParsed.ok) {
      reports.push({
        subsystem: "adapter-npm",
        status: "failed",
        reason: boundedReason(`npm relay config rejected: ${npmParsed.reason}`),
      });
      return unmountedStack({ kind: "rejected", enabled: true, reports });
    }
    npmConfig = npmParsed.config;
  } else {
    reports.push({
      subsystem: "adapter-npm",
      status: "degraded",
      reason: "no npm relay config provided: npm adapter unmounted (the v0.4 registry passthrough path is unaffected)",
    });
  }
  let pypiConfig: RelayPypiConfig | null = null;
  if (config.pypi !== undefined) {
    const pypiParsed = validateRelayPypiConfig(config.pypi);
    if (!pypiParsed.ok) {
      reports.push({
        subsystem: "adapter-pypi",
        status: "failed",
        reason: boundedReason(`pypi relay config rejected: ${pypiParsed.reason}`),
      });
      return unmountedStack({ kind: "rejected", enabled: true, reports });
    }
    pypiConfig = pypiParsed.config;
  } else {
    reports.push({
      subsystem: "adapter-pypi",
      status: "degraded",
      reason: "no pypi relay config provided: pypi adapter unmounted (the v0.4 index passthrough path is unaffected)",
    });
  }

  // 4. Catalog schema readiness: the T-002 DDL is applied idempotently by the
  //    store constructor (the single migration owner); the composition only
  //    verifies readiness through the store's own bounded surface.
  let catalog: ReuseCatalogService | null = null;
  try {
    deps.catalogStore.listUnfinishedReuseCatalog();
    catalog = new ReuseCatalogService({ store: deps.catalogStore, clock });
    reports.push({
      subsystem: "catalog-schema",
      status: "ok",
      reason:
        "T-002 reuse catalog tables present (DDL applied idempotently by the store constructor; exactly one migration owner)",
    });
    reports.push({
      subsystem: "catalog",
      status: "ok",
      reason: "ReuseCatalogService composed over the provided control-plane store",
    });
  } catch (err) {
    reports.push({
      subsystem: "catalog-schema",
      status: "failed",
      reason: boundedReason(`reuse catalog schema unavailable: ${errMessage(err)}`),
    });
    return unmountedStack({ kind: "rejected", enabled: true, reports });
  }

  // 5. Object store: backend capability selection (unknown scheme already
  //    rejected by the config enum; a known-but-unprovided capability degrades).
  //    The §9.6 accounting hook bridges evict/refetch_after_eviction ledger
  //    events into the SAME bounded telemetry sink the aggregator consumes
  //    (T-011/#179 Class B repair): operation attribution comes from the
  //    triggering call context when one is in scope, else the documented
  //    scope-level marker — never a fabricated operation id.
  const attributionContext = new AsyncLocalStorage<AccountingAttribution>();
  let objectStore: ReuseObjectStore | null = null;
  const backendFactory = deps.backends?.[config.storage.backend];
  if (backendFactory == null) {
    reports.push({
      subsystem: "object-store",
      status: "degraded",
      reason: `no "${config.storage.backend}" backend capability provided: shared store degraded to the v0.4 origin path (L2 §14.2)`,
    });
  } else {
    try {
      const storeDeps: ReuseObjectStoreDeps = {
        backend: backendFactory(),
        budgets: config.storage.budgets,
        streamSource: deps.streamSource,
        publicationSink: catalogPublicationSink(catalog),
        clock,
        onAccountingEvent: (event) => {
          if (event.event !== "evict" && event.event !== "refetch_after_eviction") return;
          telemetry.collect(storageAccountingEnvelope(event, attributionContext.getStore()));
        },
      };
      if (config.storage.staging.maxConcurrentSessions != null || config.storage.staging.gcMaxAgeSeconds != null) {
        storeDeps.stagingLimits = {
          ...(config.storage.staging.maxConcurrentSessions != null
            ? { maxConcurrentSessions: config.storage.staging.maxConcurrentSessions }
            : {}),
          ...(config.storage.staging.gcMaxAgeSeconds != null
            ? { gcMaxAgeSeconds: config.storage.staging.gcMaxAgeSeconds }
            : {}),
        };
      }
      objectStore = new ReuseObjectStore(storeDeps);
      reports.push({
        subsystem: "object-store",
        status: "ok",
        reason: `ReuseObjectStore composed on the "${config.storage.backend}" backend with the catalog publication sink bound (T-003 publication port)`,
      });
    } catch (err) {
      reports.push({
        subsystem: "object-store",
        status: "degraded",
        reason: boundedReason(
          `backend capability failed to initialize: ${errMessage(err)} (degraded to the v0.4 origin path)`,
        ),
      });
    }
  }

  // 6. The ONE composed policy (Network verdicts consumed read-only).
  const policy: ComposedPolicy = {
    config: config.policy,
    evaluate: (input, network) => evaluateReusePolicy(input, config.policy, network),
  };
  reports.push({
    subsystem: "policy",
    status: "ok",
    reason: "reuse policy composed from the operation-scoped config; every adapter receives this single instance",
  });

  // 7. Telemetry sink + aggregation wiring (T-008).
  const telemetry = new BoundedTelemetrySink(config.telemetry.maxEvents, deps.onTelemetryEvent);
  reports.push({
    subsystem: "telemetry",
    status: "ok",
    reason: `bounded in-process event sink (${config.telemetry.maxEvents} events) wired to the T-008 journey aggregator`,
  });

  // 8. Shared reuse service + adapters (shared lookup/admission bound to the
  //    composed store+catalog; §14.2 stubs when the store is degraded).
  const shared = new ComposedSharedReuse(
    catalog,
    objectStore,
    deps.catalogStore,
    clock,
    deps.stagingTokenFactory ?? (() => `t010-${randomUUID()}`),
    telemetry,
    attributionContext,
  );
  const npmAdapter = makeNpmAdapter({ config: npmConfig, policy, shared, telemetry, attribution: attributionContext });
  reports.push({
    subsystem: "adapter-npm",
    status: npmConfig == null ? "degraded" : "ok",
    reason:
      npmConfig == null
        ? "npm adapter unmounted (no config)"
        : "npm relay adapter composed (config parsed by the T-006 parser; shared ports bound to the composed store+catalog)",
  });
  const pypiAdapter = makePypiAdapter({ config: pypiConfig, policy, shared, telemetry, attribution: attributionContext });
  reports.push({
    subsystem: "adapter-pypi",
    status: pypiConfig == null ? "degraded" : "ok",
    reason:
      pypiConfig == null
        ? "pypi adapter unmounted (no config)"
        : "pypi relay adapter composed (config parsed by the T-007 parser; shared ports bound to the composed store+catalog)",
  });
  const ociSeamConfig: ComposedOciSeamConfig = {
    enabled: config.ociSeam.enabled,
    sharedEndpointId: config.ociSeam.sharedEndpointId ?? config.endpoints.sharedStoreEndpointId,
    originAuthority: config.ociSeam.originAuthority,
    tenantId: config.ociSeam.tenantId ?? null,
    buildkitPublicCacheAllowed: config.ociSeam.buildkitPublicCacheAllowed,
    originFallbackAuthorized: config.ociSeam.originFallbackAuthorized,
  };
  const ociSeamAdapter = makeOciSeamAdapter({ config: ociSeamConfig, policy, shared });
  reports.push({
    subsystem: "adapter-oci-seam",
    status: "ok",
    reason:
      "OCI seam config composed (structural T-005 shape; node-agent hooks build the seam ports on the composed shared lookup)",
  });

  const objectStoreRef = objectStore;
  let disposed = false;
  const stack: ReuseCompositionStack = {
    startup: {
      kind: reports.some((r) => r.status === "degraded") ? "degraded" : "composed",
      enabled: true,
      reports,
    },
    catalog,
    objectStore,
    policy,
    adapters: { npm: npmAdapter, pypi: pypiAdapter, ociSeam: ociSeamAdapter },
    telemetry,
    storageAccounting: () => (objectStoreRef?.listAccountingEvents() ?? []) as readonly ReuseAccountingEvent[],
    dispose(): void {
      if (disposed) return;
      disposed = true;
      telemetry.dispose();
      // Caller-owned deps (catalog store, backends) are deliberately NOT
      // closed here — the composition is not their owner.
    },
  };
  return stack;
}

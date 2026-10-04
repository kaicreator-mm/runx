/**
 * T-005 OCI / BuildKit delegation seam (Execution Pack #173-comment-5974867318,
 * rebind 49ec9f0; Frozen L2 §5.1/§5.2/§5.3, §8, §10, §13.2, §14).
 *
 * ONE bounded, pure decision/orchestration seam between the v0.4 runtime flow
 * (RuntimeRef repository@manifest_digest -> materialize by exact digest) and
 * v0.5 shared-artifact reuse + BuildKit cache delegation:
 *
 *   resolveOciReuse(request, config, ports, networkInput)
 *     -> disabled?                       v0.4-equivalent no-op passthrough
 *     -> mutable/unresolved reference?   NO shared immutable lookup, ever (§8.2)
 *     -> digest-pinned reference         build T-001 reusable identity (§4.1/§4.2)
 *        -> native probe                 same-worker native-first (§13.2)
 *        -> shared lookup                exact validated identity, admission proof
 *        -> verified serve               sha256(bytes) == digest BEFORE any serve
 *        -> fallback                     ONLY the authorized origin, only when the
 *                                        Network input permits; otherwise truthful
 *                                        bounded failure (fail closed)
 *                                        A shared hit that fails integrity verification is rejected first
 *                                        (integrity_reject telemetry), then the origin fallback proceeds only
 *                                        under that same authorization (L2 8.1/8.2, 11.3 step 4); the corrupt
 *                                        shared object itself is never served.
 *
 * Everything remote is an injected port (SharedObjectLookupPort / OriginFetchPort
 * / NativeStoreProbePort) defined HERE and wired later by T-010. The seam imports
 * only @ecf/contracts (T-001 reuse contracts + runtime identity schemas) and the
 * type of the v0.4 RuntimeRefInput — no control-plane, storage or network
 * internals, no resolver authority, no BuildKit graph, no local-store-write port
 * (a shared hit NEVER mandates a second worker-local runx store).
 *
 * RuntimeRevision identity is never derived from cache records: a BuildKit
 * cache_record identity is type-distinct and can neither convert to nor
 * substitute for a RuntimeRef/RuntimeRevision (T005-BUID-01/03).
 *
 * All outcomes are bounded and truthful (L2 §8.2): mutable-unresolved, digest
 * mismatch, shared outage, origin denied/unavailable — every decision carries a
 * T-001 telemetry envelope with separated metadata/body byte accounting and no
 * credential material.
 */
import { createHash } from "node:crypto";
import {
  canonicalReusableArtifactIdentity,
  EcfError,
  OciDigestSchema,
  RESOURCE_REUSE_CONTRACT_VERSION,
  ReuseDecisionSchema,
  RuntimeRefSchema,
  reusableArtifactIdentityFingerprint,
  validateReusableArtifactIdentity,
  validateReuseTelemetryEventEnvelope,
  type MeasurementQuality,
  type ReuseDecision,
  type ReuseNetworkDestinationCategory,
  type ReuseReason,
  type ReuseSourceAuthority,
  type ReuseTelemetryEventEnvelope,
  type ReuseTelemetryEventType,
  type ReuseVerdict,
  type ReusePath,
  type ValidatedReusableArtifactIdentity,
} from "@ecf/contracts";
import type { RuntimeRefInput } from "./runtime.ts";
import type { ReuseOciSeamConfig } from "./reuse-oci-seam-config.ts";

// ---------------------------------------------------------------------------
// Ports — defined here, injected by T-010 wiring. No other I/O exists.
// ---------------------------------------------------------------------------

/** Proof binding a shared-store hit to the exact identity it was admitted under. */
export interface SharedAdmissionProof {
  /** sha256 digest the shared store asserts for the stored body. */
  digest: string;
  /** T-001 canonical identity fingerprint the object was admitted under. */
  identity_fingerprint: string;
}

export type SharedObjectLookupOutcome =
  | { status: "hit"; bytes: Uint8Array; admission_proof: SharedAdmissionProof }
  | { status: "miss" }
  | { status: "unavailable"; detail?: string };

/** Lookup by the VALIDATED T-001 identity — never by a mutable tag or loose ref. */
export interface SharedObjectLookupPort {
  lookup(identity: ValidatedReusableArtifactIdentity): Promise<SharedObjectLookupOutcome>;
}

export type OriginFetchOutcome =
  | { status: "fetched"; bytes: Uint8Array }
  | { status: "denied"; detail?: string }
  | { status: "unavailable"; detail?: string };

/** Exact-origin verified fetch (the origin stays authorized by config + Network). */
export interface OriginFetchPort {
  fetch(ref: RuntimeRefInput): Promise<OriginFetchOutcome>;
}

export interface NativeStoreProbeResult {
  hit: boolean;
  size_bytes?: number | null;
}

/** Same-worker native store probe (hot layers / local runtime store, §12.3). */
export interface NativeStoreProbePort {
  probe(ref: RuntimeRefInput): Promise<NativeStoreProbeResult>;
}

/** The complete injected port surface — deliberately has NO local-store-write port. */
export interface OciReusePorts {
  native: NativeStoreProbePort;
  shared: SharedObjectLookupPort;
  origin: OriginFetchPort;
}

// ---------------------------------------------------------------------------
// Request / decision shapes
// ---------------------------------------------------------------------------

export interface OciReuseAttributionContext {
  /** Bounded operation id for the telemetry envelope (required). */
  operation_id: string;
  workload_id?: string | null;
  tenant_id?: string | null;
  node_id?: string | null;
  agent_incarnation_id?: string | null;
}

export interface OciReuseRequest {
  /** Repository reference (may carry a tag; only digest-pinned refs are reusable). */
  image: string;
  /** Immutable manifest digest; absent/blank => mutable/unresolved (§8.2). */
  digest?: string | null;
  /** Default oci_manifest (the RuntimeRevision object); oci_blob supported. */
  object_kind?: "oci_manifest" | "oci_blob";
  attribution: OciReuseAttributionContext;
}

/** Network-layer permission input; the seam never grants network access itself. */
export interface OciReuseNetworkInput {
  origin_fetch_permitted: boolean;
}

/** What the caller should do next. `native_materialization` carries verified bytes only. */
export type OciReuseServe =
  | { via: "existing_native" }
  | { via: "origin_flow" }
  | {
      via: "native_materialization";
      source: "shared" | "origin";
      /** sha256 digest proven equal to the body actually handed to materialization. */
      verified_body_digest: string;
      verified_body_bytes: number;
    };

export interface OciReuseResolution {
  /** v0.4 RuntimeRef flow ref — unchanged passthrough when digest-pinned, else null. */
  ref: RuntimeRefInput | null;
  /** T-001 closed decision (schema-validated verdict/path/reason). */
  decision: ReuseDecision;
  /** Validated T-001 reusable identity, when one could be established. */
  identity: ValidatedReusableArtifactIdentity | null;
  identity_fingerprint: string | null;
  serve: OciReuseServe | null;
  /** T-001 telemetry envelope (validated at construction; no credentials). */
  attribution: ReuseTelemetryEventEnvelope;
  /**
   * Bounded telemetry events recorded BEFORE the final attribution, in emission
   * order — e.g. the integrity_reject for a corrupt shared object that was
   * rejected ahead of an authorized origin fallback (L2 §8.1/§8.2). Absent when
   * no intermediate event occurred.
   */
  prior_events?: ReuseTelemetryEventEnvelope[];
}

// ---------------------------------------------------------------------------
// BuildKit cache identity — distinct BY CONSTRUCTION from runtime authority
// ---------------------------------------------------------------------------

/**
 * BuildKit external cache record identity (T-001 object kind
 * `buildkit_cache_record`). Carries no image/digest fields, so it is not
 * assignable to RuntimeRef/RuntimeRevision and can never form runtime authority.
 */
export interface BuildKitCacheIdentity {
  readonly object_kind: "buildkit_cache_record";
  readonly backend_namespace: string;
  readonly cache_record_id: string;
}

const BUILDKIT_NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,254}$/;
const BUILDKIT_RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,254}$/;

export function buildKitCacheIdentity(backendNamespace: string, cacheRecordId: string): BuildKitCacheIdentity {
  if (!BUILDKIT_NAMESPACE.test(backendNamespace)) {
    throw new EcfError("validation", `invalid BuildKit backend namespace: ${backendNamespace.slice(0, 64)}`);
  }
  if (!BUILDKIT_RECORD_ID.test(cacheRecordId)) {
    throw new EcfError("validation", `invalid BuildKit cache record id: ${cacheRecordId.slice(0, 64)}`);
  }
  return { object_kind: "buildkit_cache_record", backend_namespace: backendNamespace, cache_record_id: cacheRecordId };
}

/**
 * External cache sharing scope: tenant_private by default; shared_public ONLY
 * with the explicit policy flag (T005-BUID-02). Public eligibility still has to
 * survive T-001 identity validation (public source authority), so the flag alone
 * never makes a tenant-scoped record public.
 */
export function buildKitCacheSharingScope(
  policy: { buildkitPublicCacheAllowed?: boolean | null } | null | undefined,
): "shared_public" | "tenant_private" {
  return policy?.buildkitPublicCacheAllowed === true ? "shared_public" : "tenant_private";
}

/** True only for a well-formed v0.4 runtime image identity (repository@digest). */
export function isRuntimeImageIdentity(value: unknown): boolean {
  return RuntimeRefSchema.safeParse(value).success;
}

export interface BuildKitCacheRecordIdentityInput {
  backend_namespace: string;
  cache_record_id: string;
  source_authority: ReuseSourceAuthority;
  tenant_id?: string | null;
  /** Backend-provided integrity evidence for the record; required, never fabricated here. */
  integrity: {
    algorithm: "sha256" | "sha512";
    value: string;
    evidence_kind: "digest" | "lock_integrity" | "index_hash" | "verified_body_hash";
  };
  /** Explicit policy flag; absent => tenant_private. */
  policy?: { buildkitPublicCacheAllowed?: boolean | null } | null;
}

/** Build a validated T-001 buildkit_cache_record identity, or null when rejected. */
export function buildKitCacheRecordIdentity(
  input: BuildKitCacheRecordIdentityInput,
): ValidatedReusableArtifactIdentity | null {
  const scope = buildKitCacheSharingScope(input.policy);
  const validated = validateReusableArtifactIdentity({
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    ecosystem: "oci",
    object_kind: "buildkit_cache_record",
    source_authority: input.source_authority,
    protocol_identity: {
      object_kind: "buildkit_cache_record",
      backend_namespace: input.backend_namespace,
      cache_record_id: input.cache_record_id,
    },
    integrity: input.integrity,
    sharing_scope: scope,
    tenant_id: scope === "tenant_private" ? input.tenant_id ?? null : null,
  });
  return validated.ok ? validated.identity : null;
}

// ---------------------------------------------------------------------------
// Core decision/orchestration (pure apart from the injected ports)
// ---------------------------------------------------------------------------

const SHA256_PREFIX = "sha256:";

function sha256HexOfBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
}

function decisionOf(verdict: ReuseVerdict, path: ReusePath, reason: ReuseReason): ReuseDecision {
  return ReuseDecisionSchema.parse({ verdict, path, reason_code: reason });
}

function buildEnvelope(args: {
  event: ReuseTelemetryEventType;
  attribution: OciReuseAttributionContext;
  decision: ReuseDecision;
  identity: ValidatedReusableArtifactIdentity | null;
  metadataControlBytes: number;
  artifactBodyBytes: number | null;
  sharedBytesServed: number;
  nativeLocalBytesObserved: number | null;
  networkDestinationCategory: ReuseNetworkDestinationCategory | null;
  measurementQuality: MeasurementQuality;
}): ReuseTelemetryEventEnvelope {
  const envelope: ReuseTelemetryEventEnvelope = {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    event: args.event,
    timestamp: new Date().toISOString(),
    operation_id: args.attribution.operation_id,
    workload_id: args.attribution.workload_id ?? null,
    tenant_id: args.attribution.tenant_id ?? null,
    ecosystem: args.identity?.ecosystem ?? "oci",
    object_kind: args.identity?.object_kind ?? null,
    identity_fingerprint: args.identity ? reusableArtifactIdentityFingerprint(args.identity) : null,
    source_authority_id: args.identity?.source_authority.authority_id ?? null,
    sharing_scope: args.identity?.sharing_scope ?? null,
    locality: args.attribution.node_id
      ? {
          node_id: args.attribution.node_id,
          agent_incarnation_id: args.attribution.agent_incarnation_id ?? null,
        }
      : null,
    path: args.decision.path,
    verdict: args.decision.verdict,
    reason_code: args.decision.reason_code,
    eviction_reason: null,
    metadata_control_bytes: args.metadataControlBytes,
    artifact_body_bytes: args.artifactBodyBytes,
    shared_bytes_served: args.sharedBytesServed,
    native_local_bytes_observed: args.nativeLocalBytesObserved,
    physical_retained_delta_bytes: null,
    current_measured_physical_bytes: null,
    network_destination_category: args.networkDestinationCategory,
    budget_verdict: "not_evaluated",
    measurement_quality: args.measurementQuality,
  };
  const check = validateReuseTelemetryEventEnvelope(envelope);
  if (!check.ok) {
    // Internal invariant: the seam never emits an envelope outside the T-001 shape.
    throw new EcfError("internal", `reuse oci seam produced an invalid telemetry envelope: ${check.reason}`);
  }
  return check.envelope;
}

function metadataBytes(identity: ValidatedReusableArtifactIdentity | null, decision: ReuseDecision): number {
  return identity
    ? Buffer.byteLength(canonicalReusableArtifactIdentity(identity))
    : Buffer.byteLength(JSON.stringify(decision));
}

/**
 * Resolve the OCI reuse decision for one runtime image reference.
 *
 * Disabled config short-circuits to the v0.4-equivalent passthrough BEFORE any
 * port is touched. Enabled paths are native-first, then shared lookup by exact
 * validated identity, then — only for an authorized origin under Network
 * permission — a digest-verified origin fetch. Every other outcome is a bounded,
 * truthful failure (fail closed).
 */
export async function resolveOciReuse(
  request: OciReuseRequest,
  config: ReuseOciSeamConfig,
  ports: OciReusePorts,
  networkInput: OciReuseNetworkInput,
): Promise<OciReuseResolution> {
  const attribution = request.attribution;
  if (
    typeof attribution?.operation_id !== "string" ||
    attribution.operation_id.length === 0 ||
    attribution.operation_id.length > 128
  ) {
    throw new EcfError("validation", "resolveOciReuse requires a bounded operation_id for attribution");
  }
  // Every attribution id must satisfy the T-001 IdSchema bound (1..128) up
  // front, so an oversized or mistyped id gets the bounded validation rejection
  // here instead of an unbounded internal throw from envelope construction
  // later (fail closed; nothing is silently repaired).
  const attributionIdOutOfBounds = (value: unknown): boolean =>
    value != null && (typeof value !== "string" || value.length === 0 || value.length > 128);
  if (
    attributionIdOutOfBounds(attribution.workload_id) ||
    attributionIdOutOfBounds(attribution.tenant_id) ||
    attributionIdOutOfBounds(attribution.node_id) ||
    attributionIdOutOfBounds(attribution.agent_incarnation_id)
  ) {
    throw new EcfError(
      "validation",
      "resolveOciReuse attribution ids must satisfy the T-001 id bound (1..128) or be null",
    );
  }
  const image = typeof request.image === "string" ? request.image : "";
  // No silent repair: the digest is validated exactly as received. A padded or
  // otherwise malformed digest is a bounded rejection, never a trimmed key.
  const digest = typeof request.digest === "string" ? request.digest : "";
  const objectKind = request.object_kind === "oci_blob" ? ("oci_blob" as const) : ("oci_manifest" as const);

  // --- disabled: v0.4-equivalent no-op passthrough; no reuse port is touched ---
  if (!config.enabled) {
    const decision = decisionOf("bypass", "bypass", "reuse_disabled");
    return {
      ref: { image, digest },
      decision,
      identity: null,
      identity_fingerprint: null,
      serve: { via: "origin_flow" },
      attribution: buildEnvelope({
        event: "reuse.bypass",
        attribution,
        decision,
        identity: null,
        metadataControlBytes: metadataBytes(null, decision),
        artifactBodyBytes: null,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
        networkDestinationCategory: null,
        measurementQuality: "not_measured",
      }),
    };
  }

  // --- request surface validation (fail closed; never look up an unsafe ref) ---
  if (image === "" || image.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(image)) {
    const decision = decisionOf("reject", "failure", "unsafe_source");
    return {
      ref: null,
      decision,
      identity: null,
      identity_fingerprint: null,
      serve: null,
      attribution: buildEnvelope({
        event: "reuse.policy_reject",
        attribution,
        decision,
        identity: null,
        metadataControlBytes: metadataBytes(null, decision),
        artifactBodyBytes: null,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
        networkDestinationCategory: null,
        measurementQuality: "not_measured",
      }),
    };
  }

  const originAllowed = networkInput.origin_fetch_permitted === true && config.originFallbackAuthorized === true;
  // The destination category is derived ONLY from a configured origin authority;
  // without one there is no authorization class to assert, so it stays null
  // rather than asserting an unbacked tenant_private_origin.
  const originDestination: ReuseNetworkDestinationCategory | null =
    config.originAuthority != null
      ? config.originAuthority.authorization_class === "public"
        ? "public_origin"
        : "tenant_private_origin"
      : null;

  // --- mutable / unresolved reference (§8.2): NO shared immutable lookup, ever ---
  if (digest === "") {
    if (originAllowed) {
      // v0.4 flow resolves tag -> digest itself; the seam adds no resolver authority.
      const decision = decisionOf("origin_only", "origin", "mutable_reference_requires_resolution");
      return {
        ref: null,
        decision,
        identity: null,
        identity_fingerprint: null,
        serve: { via: "origin_flow" },
        attribution: buildEnvelope({
          event: "reuse.resolution_required",
          attribution,
          decision,
          identity: null,
          metadataControlBytes: metadataBytes(null, decision),
          artifactBodyBytes: null,
          sharedBytesServed: 0,
          nativeLocalBytesObserved: null,
          networkDestinationCategory: originDestination,
          measurementQuality: "not_measured",
        }),
      };
    }
    const decision = decisionOf("failure", "failure", "resolution_failed");
    return {
      ref: null,
      decision,
      identity: null,
      identity_fingerprint: null,
      serve: null,
      attribution: buildEnvelope({
        event: "reuse.resolution_required",
        attribution,
        decision,
        identity: null,
        metadataControlBytes: metadataBytes(null, decision),
        artifactBodyBytes: null,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
        networkDestinationCategory: null,
        measurementQuality: "not_measured",
      }),
    };
  }

  // A BuildKit cache-record id (or any non-OCI-digest string) is never runtime authority.
  if (!OciDigestSchema.safeParse(digest).success) {
    const decision = decisionOf("reject", "failure", "unsafe_source");
    return {
      ref: null,
      decision,
      identity: null,
      identity_fingerprint: null,
      serve: null,
      attribution: buildEnvelope({
        event: "reuse.policy_reject",
        attribution,
        decision,
        identity: null,
        metadataControlBytes: metadataBytes(null, decision),
        artifactBodyBytes: null,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
        networkDestinationCategory: null,
        measurementQuality: "not_measured",
      }),
    };
  }

  const ref: RuntimeRefInput = { image, digest };

  const noSafeSharedSource = (
    event: ReuseTelemetryEventType,
    fallbackDecision: ReuseDecision,
    serve: OciReuseServe | null,
  ): OciReuseResolution => ({
    ref,
    decision: fallbackDecision,
    identity: null,
    identity_fingerprint: null,
    serve,
    attribution: buildEnvelope({
      event,
      attribution,
      decision: fallbackDecision,
      identity: null,
      metadataControlBytes: metadataBytes(null, fallbackDecision),
      artifactBodyBytes: null,
      sharedBytesServed: 0,
      nativeLocalBytesObserved: null,
      networkDestinationCategory: serve === null ? null : originDestination,
      measurementQuality: "not_measured",
    }),
  });

  // --- shared reuse needs a configured, scoping source authority ---
  const authority = config.originAuthority;
  const authorityProblem = (() => {
    if (authority == null) return "no origin source authority configured";
    const slash = image.indexOf("/");
    if (slash <= 0) return "image reference carries no registry host; shared reuse cannot be scoped";
    let host: string;
    try {
      host = new URL(authority.canonical_origin).host;
    } catch {
      return "configured canonical origin is not a valid URL";
    }
    if (image.slice(0, slash) !== host) return "image registry host does not match the configured source authority";
    return null;
  })();

  // Established once, best effort: the native path reports the identity when one
  // is establishable; the shared path requires it.
  const identityAttempt = (() => {
    if (authorityProblem !== null || authority === null) return null;
    const scope = authority.authorization_class === "public" ? ("shared_public" as const) : ("tenant_private" as const);
    const tenantId = scope === "tenant_private" ? attribution.tenant_id ?? config.tenantId ?? null : null;
    const validated = validateReusableArtifactIdentity({
      contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
      ecosystem: "oci",
      object_kind: objectKind,
      source_authority: authority,
      protocol_identity: objectKind === "oci_manifest" ? { object_kind: "oci_manifest", digest } : { object_kind: "oci_blob", digest },
      integrity: { algorithm: "sha256", value: digest.slice(SHA256_PREFIX.length), evidence_kind: "digest" },
      sharing_scope: scope,
      tenant_id: tenantId,
    });
    if (!validated.ok) return { ok: false as const, code: validated.code };
    return { ok: true as const, identity: validated.identity, fingerprint: validated.fingerprint };
  })();

  // --- native-first (§5.1/§8.1): the probe runs BEFORE any shared-scope
  // disposition, so a digest-pinned reference with a same-worker hit serves
  // native even when no safe shared source exists (hostless/unscoped image,
  // missing authority); no mandatory second store (§13.2) ---
  let nativeHit = false;
  let nativeSize: number | null = null;
  try {
    const probe = await ports.native.probe(ref);
    nativeHit = probe.hit === true;
    if (
      typeof probe.size_bytes === "number" &&
      Number.isSafeInteger(probe.size_bytes) &&
      probe.size_bytes >= 0
    ) {
      nativeSize = probe.size_bytes;
    }
  } catch {
    nativeHit = false; // a dead native probe degrades to a miss, stays truthful
  }
  if (nativeHit) {
    const nativeIdentity = identityAttempt?.ok === true ? identityAttempt.identity : null;
    const nativeFingerprint = identityAttempt?.ok === true ? identityAttempt.fingerprint : null;
    const decision = decisionOf("native_hit", "native", "native_hit");
    return {
      ref,
      decision,
      identity: nativeIdentity,
      identity_fingerprint: nativeFingerprint,
      serve: { via: "existing_native" },
      attribution: buildEnvelope({
        event: "reuse.native_observed",
        attribution,
        decision,
        identity: nativeIdentity,
        metadataControlBytes: metadataBytes(nativeIdentity, decision),
        artifactBodyBytes: null,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: nativeSize,
        networkDestinationCategory: null,
        measurementQuality: nativeSize === null ? "not_measured" : "exact",
      }),
    };
  }

  // --- no safe shared source (authority missing/unscoped/mismatched): origin
  // flow when authorized, else truthful failure ---
  if (authorityProblem !== null || authority === null) {
    if (originAllowed) {
      return noSafeSharedSource(
        "reuse.origin_decision",
        decisionOf("origin_only", "origin", "no_safe_shared_source"),
        { via: "origin_flow" },
      );
    }
    return noSafeSharedSource("reuse.auth_reject", decisionOf("failure", "failure", "origin_denied"), null);
  }
  if (identityAttempt === null || !identityAttempt.ok) {
    // Misconfigured authority/scope: fail closed, never look up with a rejected identity.
    if (identityAttempt?.ok === false && identityAttempt.code === "unsafe_source_authority") {
      return noSafeSharedSource("reuse.policy_reject", decisionOf("reject", "failure", "unsafe_source"), null);
    }
    if (originAllowed) {
      return noSafeSharedSource(
        "reuse.origin_decision",
        decisionOf("origin_only", "origin", "no_safe_shared_source"),
        { via: "origin_flow" },
      );
    }
    return noSafeSharedSource("reuse.auth_reject", decisionOf("failure", "failure", "origin_denied"), null);
  }
  const identity = identityAttempt.identity;
  const fingerprint = identityAttempt.fingerprint;

  // --- shared lookup by the exact validated identity ---
  if (typeof config.sharedEndpointId !== "string" || config.sharedEndpointId === "") {
    if (originAllowed) {
      return noSafeSharedSource(
        "reuse.origin_decision",
        decisionOf("origin_only", "origin", "no_safe_shared_source"),
        { via: "origin_flow" },
      );
    }
    return noSafeSharedSource("reuse.auth_reject", decisionOf("failure", "failure", "origin_denied"), null);
  }

  let shared: SharedObjectLookupOutcome;
  try {
    shared = await ports.shared.lookup(identity);
  } catch (err) {
    shared = { status: "unavailable", detail: errorDetail(err) };
  }

  // Bounded reject/quarantine record for a shared object that failed integrity
  // verification (§8.1). Emitted BEFORE any authorized origin fallback continues.
  const integrityRejectEnvelope = (): ReuseTelemetryEventEnvelope => {
    const decision = decisionOf("reject", "failure", "integrity_mismatch");
    return buildEnvelope({
      event: "reuse.integrity_reject",
      attribution,
      decision,
      identity,
      metadataControlBytes: metadataBytes(identity, decision),
      artifactBodyBytes: null,
      sharedBytesServed: 0,
      nativeLocalBytesObserved: null,
      networkDestinationCategory: null,
      measurementQuality: "not_measured",
    });
  };

  /** Integrity rejections recorded ahead of an authorized origin fallback. */
  const priorEvents: ReuseTelemetryEventEnvelope[] = [];
  const withPriorEvents = (resolution: OciReuseResolution): OciReuseResolution =>
    priorEvents.length === 0 ? resolution : { ...resolution, prior_events: [...priorEvents] };

  const integrityReject = (): OciReuseResolution =>
    withPriorEvents({
      ref,
      decision: decisionOf("reject", "failure", "integrity_mismatch"),
      identity,
      identity_fingerprint: fingerprint,
      serve: null,
      attribution: integrityRejectEnvelope(),
    });

  let sharedReason: ReuseReason =
    shared.status === "miss" ? "shared_object_missing" : "shared_object_unavailable";
  let fallbackVerdict: ReuseVerdict = shared.status === "miss" ? "shared_lookup_miss" : "bypass";

  if (shared.status === "hit") {
    const proof = shared.admission_proof;
    const problems: string[] = [];
    if (proof.identity_fingerprint !== fingerprint) {
      problems.push("admission proof does not bind the looked-up identity fingerprint");
    }
    if (proof.digest !== digest) {
      problems.push("admission proof digest does not match the requested manifest digest");
    }
    if (sha256HexOfBytes(shared.bytes) !== digest.slice(SHA256_PREFIX.length)) {
      problems.push("shared body sha256 does not match the requested digest");
    }
    if (problems.length > 0) {
      if (!originAllowed) {
        // No authorized fallback: the integrity rejection is terminal (fail closed).
        return integrityReject();
      }
      // §8.1/§8.2/§11.3 step 4: reject/quarantine the corrupt shared object
      // first (integrity_reject telemetry recorded ahead of the origin outcome),
      // then continue into the origin fallback ONLY because policy + Network
      // permit it. The corrupt shared bytes are never served; only digest-
      // verified origin bytes can be.
      priorEvents.push(integrityRejectEnvelope());
      sharedReason = "shared_object_unavailable"; // no verifiable shared object was available
      fallbackVerdict = "bypass";
    } else {
      // Verified shared serve: digest equality proven on the exact bytes handed to
      // materialization; no worker-local store write is mandated (T005-NATIVE-02).
      const decision = decisionOf("shared_lookup_hit", "shared", "shared_object_available");
      return {
        ref,
        decision,
        identity,
        identity_fingerprint: fingerprint,
        serve: {
          via: "native_materialization",
          source: "shared",
          verified_body_digest: digest,
          verified_body_bytes: shared.bytes.length,
        },
        attribution: buildEnvelope({
          event: "reuse.shared_serve",
          attribution,
          decision,
          identity,
          metadataControlBytes: metadataBytes(identity, decision),
          artifactBodyBytes: shared.bytes.length,
          sharedBytesServed: shared.bytes.length,
          nativeLocalBytesObserved: null,
          networkDestinationCategory: "shared_internal",
          measurementQuality: "exact",
        }),
      };
    }
  }

  // --- miss / outage (or a rejected corrupt hit): the ONLY fallback is the
  // authorized origin under Network permission ---

  const sharedOutcomeFailure = (reason: ReuseReason, event: ReuseTelemetryEventType): OciReuseResolution => {
    const decision = decisionOf("failure", "failure", reason);
    return {
      ref,
      decision,
      identity,
      identity_fingerprint: fingerprint,
      serve: null,
      attribution: buildEnvelope({
        event,
        attribution,
        decision,
        identity,
        metadataControlBytes: metadataBytes(identity, decision),
        artifactBodyBytes: null,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
        networkDestinationCategory: null,
        measurementQuality: "not_measured",
      }),
    };
  };

  if (!originAllowed) {
    return withPriorEvents(sharedOutcomeFailure("origin_denied", "reuse.auth_reject"));
  }

  let origin: OriginFetchOutcome;
  try {
    origin = await ports.origin.fetch(ref);
  } catch (err) {
    origin = { status: "unavailable", detail: errorDetail(err) };
  }
  if (origin.status === "denied") {
    return withPriorEvents(sharedOutcomeFailure("origin_denied", "reuse.auth_reject"));
  }
  if (origin.status === "unavailable") {
    return withPriorEvents(sharedOutcomeFailure("origin_unavailable", "reuse.origin_decision"));
  }
  if (sha256HexOfBytes(origin.bytes) !== digest.slice(SHA256_PREFIX.length)) {
    return integrityReject();
  }

  const decision = decisionOf(fallbackVerdict, "origin", sharedReason);
  return withPriorEvents({
    ref,
    decision,
    identity,
    identity_fingerprint: fingerprint,
    serve: {
      via: "native_materialization",
      source: "origin",
      verified_body_digest: digest,
      verified_body_bytes: origin.bytes.length,
    },
    attribution: buildEnvelope({
      event: "reuse.origin_fetch",
      attribution,
      decision,
      identity,
      metadataControlBytes: metadataBytes(identity, decision),
      artifactBodyBytes: origin.bytes.length,
      sharedBytesServed: 0,
      nativeLocalBytesObserved: null,
      networkDestinationCategory: originDestination,
      measurementQuality: "exact",
    }),
  });
}

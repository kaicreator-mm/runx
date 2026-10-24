/**
 * T-006 npm-compatible relay adapter (v0.5, Frozen L2 §6.1/§6.2/§6.3, §8, §10, §11).
 *
 * Decision core `handleNpmRequest` plus a thin node:http-style handler adapter.
 * The adapter fronts the registry endpoint package managers are pointed at
 * (NPM_CONFIG_REGISTRY); npm/pnpm/yarn remain resolver/store authority:
 * metadata is passed through byte-preserving and is NEVER promoted to a shared
 * immutable authority, resolved versions are never rewritten, and packument
 * bodies are never edited.
 *
 * Tarball body path (L2 §6.2): resolver evidence (registry authority + exact
 * resolved tarball URL + integrity) -> T-001 validated npm identity
 * (ecosystem `npm`, object_kind `npm_tarball`) -> optional shared lookup ->
 * origin fetch of the exact resolved URL only -> SRI re-verification before
 * anything is served or admitted -> policy-gated atomic admission.
 *
 * Fail-closed rules: SRI mismatch never serves; private-registry auth failure
 * is reported truthfully and never falls back to another source; credentials
 * never enter keys, catalog metadata, telemetry or log fields. Ports are local
 * types injected by T-010; tests inject fakes (no real network). All
 * accounting is emitted in the T-001 telemetry envelope shape with metadata
 * control bytes and artifact body bytes accounted separately.
 *
 * Outage isolation (§14.2): injected ports are failure-isolated — a port that
 * throws degrades to a bounded truthful failure (origin_unavailable) with a
 * reuse.origin_decision accounting event, and the HTTP adapter always
 * terminates its response instead of rejecting into the transport.
 */
import { createHash } from "node:crypto";
import {
  RESOURCE_REUSE_CONTRACT_VERSION,
  ReuseDecisionSchema,
  newId,
  nowIso,
  reusableArtifactIdentityFingerprint,
  validateReusableArtifactIdentity,
  validateReuseTelemetryEventEnvelope,
  type ReuseDecision,
  type ReuseNetworkDestinationCategory,
  type ReusePath,
  type ReuseReason,
  type ReuseSharingScope,
  type ReuseTelemetryEventEnvelope,
  type ReuseVerdict,
  type ValidatedReusableArtifactIdentity,
} from "@ecf/contracts";
import {
  admissionEligible,
  authorityForUrlOrigin,
  defaultNpmAuthority,
  scopeForAuthority,
  urlOriginOf,
  type NpmRegistryAuthorityConfig,
  type RelayNpmConfig,
} from "./config.ts";

// ---------------------------------------------------------------------------
// Request context
// ---------------------------------------------------------------------------

/** Hex integrity evidence in the T-001 trusted classes (SRI base64 is converted upstream by T-010 wiring). */
export interface NpmTarballIntegrityEvidence {
  algorithm: "sha256" | "sha512";
  /** Lowercase hex digest of the artifact body. */
  value: string;
  evidence_kind: "digest" | "lock_integrity" | "index_hash" | "verified_body_hash";
}

export interface NpmTarballEvidence {
  package_name: string;
  package_version: string;
  /** Exact resolved tarball identity as resolver evidence; must stay inside a configured authority. */
  resolved_tarball_url: string;
  integrity: NpmTarballIntegrityEvidence;
}

export type NpmRegistryRequest =
  | { kind: "registry_metadata"; url_path: string }
  | { kind: "tarball"; url_path: string; /** null => no trustworthy integrity evidence (proxy-only, never admitted). */ evidence: NpmTarballEvidence | null };

export interface NpmRequestContext {
  operation_id: string;
  workload_id: string | null;
  tenant_id: string | null;
  method: "GET" | "HEAD";
  request: NpmRegistryRequest;
  /** Inbound client headers; credentials are forwarded only to the owning authority. */
  headers: Readonly<Record<string, string>>;
}

// ---------------------------------------------------------------------------
// Ports (injected by T-010; fakes in tests — no real network)
// ---------------------------------------------------------------------------

export interface SharedLookupQuery {
  identity_fingerprint: string;
  sharing_scope: ReuseSharingScope;
  tenant_id: string | null;
}

export type SharedLookupOutcome =
  | { ok: true; body: Uint8Array }
  | { ok: false; reason: "shared_object_missing" | "shared_object_unavailable" };

/** Validated identity in, verified bytes out — lookup is scope-bound by construction. */
export interface SharedLookupPort {
  lookup(query: SharedLookupQuery): Promise<SharedLookupOutcome>;
}

export type SharedAdmissionOutcome = { ok: true; admission_id: string } | { ok: false; reason: string };

/** Single atomic call per admission; implementations own atomicity (§6.2 step 9). */
export interface SharedAdmissionPort {
  admit(identity: ValidatedReusableArtifactIdentity, verifiedBody: Uint8Array): Promise<SharedAdmissionOutcome>;
}

export interface OriginFetchRequest {
  url: string;
  method: "GET" | "HEAD";
  /** Sanitized allowlist (authorization/accept); never arbitrary header passthrough. */
  headers: Readonly<Record<string, string>>;
  destination_category: ReuseNetworkDestinationCategory;
}

export interface OriginFetchOutcome {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: Uint8Array | null;
}

export interface OriginFetchPort {
  fetch(request: OriginFetchRequest): Promise<OriginFetchOutcome>;
}

/**
 * Read-only worker-native-store presence hint (§6.3). Network-side source
 * only: the port contract has no write surface — the adapter never writes
 * worker-local runx stores.
 */
export type NativeStorePresence = "present" | "absent" | "unknown";
export interface NativeStoreHintPort {
  hint(identity_fingerprint: string): Promise<NativeStorePresence>;
}

export interface NpmRelayPorts {
  originFetch: OriginFetchPort;
  sharedLookup?: SharedLookupPort;
  sharedAdmission?: SharedAdmissionPort;
  nativeStoreHint?: NativeStoreHintPort;
}

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

export type NpmRelayResult =
  | {
      outcome: "served";
      status: number;
      headers: Record<string, string>;
      body: Uint8Array;
      served_from: "shared" | "origin";
      decision: ReuseDecision;
      events: ReuseTelemetryEventEnvelope[];
    }
  | {
      outcome: "refused";
      status: number;
      headers: Record<string, string>;
      body: Uint8Array;
      decision: ReuseDecision;
      events: ReuseTelemetryEventEnvelope[];
    };

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Response headers preserved from upstream, verbatim values (byte-preserving passthrough). */
const RESPONSE_HEADER_ALLOWLIST: readonly string[] = [
  "content-type",
  "content-length",
  "content-encoding",
  "etag",
  "last-modified",
  "cache-control",
  "expires",
  "date",
  "accept-ranges",
  // 401/403 challenges must reach the package manager for npm scope/OTP negotiation.
  "www-authenticate",
];

function pickResponseHeaders(upstream: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of RESPONSE_HEADER_ALLOWLIST) {
    const value = upstream[name];
    if (typeof value === "string") out[name] = value;
  }
  return out;
}

/** Bounded forward list: credentials go only to the owning authority origin. */
function forwardHeaders(
  headers: Readonly<Record<string, string>>,
  authorityOrigin: string,
  targetUrl: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  const accept = headers["accept"];
  if (typeof accept === "string" && accept.length > 0) out["accept"] = accept;
  const authorization = headers["authorization"];
  if (typeof authorization === "string" && authorization.length > 0 && urlOriginOf(targetUrl) === authorityOrigin) {
    out["authorization"] = authorization;
  }
  return out;
}

function joinUrl(origin: string, urlPath: string): string {
  return `${origin.replace(/\/+$/, "")}${urlPath.startsWith("/") ? urlPath : `/${urlPath}`}`;
}

function bodyHashMatches(body: Uint8Array, expected: { algorithm: "sha256" | "sha512"; value: string }): boolean {
  const hex = createHash(expected.algorithm).update(body).digest("hex");
  return hex === expected.value.toLowerCase();
}

/** Any dot-segment occurrence inside a decoded path segment (`..`, `../x`, `a/../b`, ...). */
const DOT_SEGMENT_RE = /(?:^|\/)\.{1,2}(?:\/|$)/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * F-E04 path normalization gate: literal or percent-encoded dot-segments,
 * backslashes and control/whitespace characters are ambiguous on the upstream
 * origin (its decoder, not ours, gives them meaning) — such paths are refused
 * before anything is proxied. The %-encoded scoped-name convention
 * (`/@acme%2Ftiny`) stays proxyable: an encoded `/` inside a segment is not a
 * dot-segment.
 */
export function npmUrlPathProblem(urlPath: string): string | null {
  if (urlPath.length === 0 || urlPath.length > 2048) return "path length out of bounds";
  if (/[\\\s]/.test(urlPath) || CONTROL_RE.test(urlPath)) return "path contains a backslash, whitespace or control character";
  const pathOnly = urlPath.split("?")[0] ?? urlPath;
  for (const segment of pathOnly.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return `path segment ${JSON.stringify(segment)} is not valid percent-encoding`;
    }
    if (decoded === "." || decoded === ".." || DOT_SEGMENT_RE.test(decoded)) {
      return `path segment ${JSON.stringify(segment)} decodes to a dot-segment (path traversal)`;
    }
    if (decoded.includes("\\")) {
      return `path segment ${JSON.stringify(segment)} decodes to a backslash (path traversal)`;
    }
    if (CONTROL_RE.test(decoded)) {
      return `path segment ${JSON.stringify(segment)} decodes to a control character`;
    }
  }
  return null;
}

function destinationCategory(authority: NpmRegistryAuthorityConfig): ReuseNetworkDestinationCategory {
  return authority.authorization_class === "public" ? "public_origin" : "tenant_private_origin";
}

function httpStatusForRefusal(reason: ReuseReason, upstreamStatus: number | null): number {
  switch (reason) {
    case "auth_failure":
      return upstreamStatus === 401 || upstreamStatus === 403 ? upstreamStatus : 401;
    case "origin_denied":
      return upstreamStatus != null && upstreamStatus >= 400 && upstreamStatus < 500 ? upstreamStatus : 404;
    case "origin_unavailable":
      return 502;
    case "integrity_mismatch":
      return 409;
    case "scope_not_authorized":
      return 403;
    default:
      return 400;
  }
}

interface EnvelopeBase {
  event: ReuseTelemetryEventEnvelope["event"];
  operationId: string;
  workloadId: string | null;
  tenantId: string | null;
  objectKind: ReuseTelemetryEventEnvelope["object_kind"];
  identityFingerprint: string | null;
  sourceAuthorityId: string | null;
  sharingScope: ReuseSharingScope | null;
  path: ReusePath;
  verdict: ReuseVerdict;
  reasonCode: ReuseReason | null;
  metadataControlBytes: number;
  artifactBodyBytes: number | null;
  sharedBytesServed: number;
  nativeLocalBytesObserved: number | null;
  destinationCategory: ReuseNetworkDestinationCategory | null;
}

/** Construct a T-001-valid accounting envelope; invalid construction is an internal invariant breach. */
function buildEnvelope(ctx: NpmRequestContext, base: EnvelopeBase): ReuseTelemetryEventEnvelope {
  const candidate = {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    event: base.event,
    timestamp: nowIso(),
    operation_id: ctx.operation_id,
    workload_id: base.workloadId,
    tenant_id: base.tenantId,
    ecosystem: "npm" as const,
    object_kind: base.objectKind,
    identity_fingerprint: base.identityFingerprint,
    source_authority_id: base.sourceAuthorityId,
    sharing_scope: base.sharingScope,
    locality: null,
    path: base.path,
    verdict: base.verdict,
    reason_code: base.reasonCode,
    eviction_reason: null,
    metadata_control_bytes: base.metadataControlBytes,
    artifact_body_bytes: base.artifactBodyBytes,
    shared_bytes_served: base.sharedBytesServed,
    native_local_bytes_observed: base.nativeLocalBytesObserved,
    physical_retained_delta_bytes: null,
    current_measured_physical_bytes: null,
    network_destination_category: base.destinationCategory,
    budget_verdict: "not_evaluated" as const,
    measurement_quality: "exact" as const,
  };
  const validated = validateReuseTelemetryEventEnvelope(candidate);
  if (!validated.ok) throw new Error(`internal: npm relay built an invalid accounting envelope: ${validated.reason}`);
  return validated.envelope;
}

function buildDecision(verdict: ReuseVerdict, path: ReusePath, reasonCode: ReuseReason | null): ReuseDecision {
  const candidate = { verdict, path, reason_code: reasonCode };
  const parsed = ReuseDecisionSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(`internal: npm relay built an invalid reuse decision: ${parsed.error.issues[0]?.message ?? "unknown"}`);
  }
  return parsed.data;
}

function refusedResult(
  ctx: NpmRequestContext,
  events: ReuseTelemetryEventEnvelope[],
  verdict: ReuseVerdict,
  reason: ReuseReason,
  upstreamStatus: number | null,
): NpmRelayResult {
  const decision = buildDecision(verdict, "failure", reason);
  const body = new TextEncoder().encode(JSON.stringify({ error: reason }));
  return {
    outcome: "refused",
    status: httpStatusForRefusal(reason, upstreamStatus),
    headers: { "content-type": "application/json" },
    body,
    decision,
    events,
  };
}

/**
 * §14.2 outage isolation: an injected port implementation that throws becomes
 * `null` — a bounded outage signal the flow maps to a truthful refusal — so a
 * shared/origin outage can never reject `handleNpmRequest` or crash the host.
 */
async function portCall<T>(call: () => Promise<T>): Promise<T | null> {
  try {
    return await call();
  } catch {
    return null;
  }
}

/** Identity-contextual bounded outage refusal: reuse.origin_decision failure event + truthful 502. */
function originUnavailableRefusal(
  ctx: NpmRequestContext,
  events: ReuseTelemetryEventEnvelope[],
  core: Pick<
    EnvelopeBase,
    | "operationId"
    | "workloadId"
    | "tenantId"
    | "objectKind"
    | "identityFingerprint"
    | "sourceAuthorityId"
    | "sharingScope"
    | "metadataControlBytes"
    | "destinationCategory"
  >,
): NpmRelayResult {
  events.push(
    buildEnvelope(ctx, {
      ...core,
      event: "reuse.origin_decision",
      path: "failure",
      verdict: "failure",
      reasonCode: "origin_unavailable",
      artifactBodyBytes: null,
      sharedBytesServed: 0,
      nativeLocalBytesObserved: null,
    }),
  );
  return refusedResult(ctx, events, "failure", "origin_unavailable", null);
}

function passthroughProxy(
  ctx: NpmRequestContext,
  config: RelayNpmConfig,
  ports: NpmRelayPorts,
  decision: ReuseDecision,
  eventName: ReuseTelemetryEventEnvelope["event"],
  objectKind: ReuseTelemetryEventEnvelope["object_kind"],
): Promise<NpmRelayResult> {
  const authority = defaultNpmAuthority(config);
  if (authority == null) {
    // Unreachable for validated configs (default authority must exist); fail closed anyway.
    return Promise.resolve(
      refusedResult(
        ctx,
        [
          buildEnvelope(ctx, {
            event: "reuse.origin_decision",
            operationId: ctx.operation_id,
            workloadId: ctx.workload_id,
            tenantId: ctx.tenant_id,
            objectKind,
            identityFingerprint: null,
            sourceAuthorityId: null,
            sharingScope: null,
            path: "failure",
            verdict: "failure",
            reasonCode: "origin_denied",
            metadataControlBytes: 0,
            artifactBodyBytes: null,
            sharedBytesServed: 0,
            nativeLocalBytesObserved: null,
            destinationCategory: null,
          }),
        ],
        "failure",
        "origin_denied",
        null,
      ),
    );
  }
  return proxyThroughOrigin(ctx, config, ports, authority, decision, eventName, objectKind);
}

async function proxyThroughOrigin(
  ctx: NpmRequestContext,
  _config: RelayNpmConfig,
  ports: NpmRelayPorts,
  authority: NpmRegistryAuthorityConfig,
  decision: ReuseDecision,
  eventName: ReuseTelemetryEventEnvelope["event"],
  objectKind: ReuseTelemetryEventEnvelope["object_kind"],
): Promise<NpmRelayResult> {
  const authorityOrigin = urlOriginOf(authority.canonical_origin) ?? authority.canonical_origin;
  const url = joinUrl(authority.canonical_origin, ctx.request.url_path);
  const outcome = await portCall(() =>
    ports.originFetch.fetch({
      url,
      method: ctx.method,
      headers: forwardHeaders(ctx.headers, authorityOrigin, url),
      destination_category: destinationCategory(authority),
    }),
  );
  if (outcome == null) {
    // §14.2 outage isolation: a throwing port degrades to a bounded truthful failure, never a rejection.
    return refusedResult(
      ctx,
      [
        buildEnvelope(ctx, {
          event: "reuse.origin_decision",
          operationId: ctx.operation_id,
          workloadId: ctx.workload_id,
          tenantId: ctx.tenant_id,
          objectKind,
          identityFingerprint: null,
          sourceAuthorityId: authority.authority_id,
          sharingScope: authority.authorization_class === "public" ? "shared_public" : "tenant_private",
          path: "failure",
          verdict: "failure",
          reasonCode: "origin_unavailable",
          metadataControlBytes: 0,
          artifactBodyBytes: null,
          sharedBytesServed: 0,
          nativeLocalBytesObserved: null,
          destinationCategory: destinationCategory(authority),
        }),
      ],
      "failure",
      "origin_unavailable",
      null,
    );
  }
  const body = outcome.body ?? new Uint8Array(0);
  const events = [
    buildEnvelope(ctx, {
      event: eventName,
      operationId: ctx.operation_id,
      workloadId: ctx.workload_id,
      tenantId: ctx.tenant_id,
      objectKind,
      identityFingerprint: null,
      sourceAuthorityId: authority.authority_id,
      sharingScope: authority.authorization_class === "public" ? "shared_public" : "tenant_private",
      path: decision.path,
      verdict: decision.verdict,
      reasonCode: decision.reason_code,
      metadataControlBytes: objectKind == null ? body.length : 0,
      artifactBodyBytes: objectKind == null ? null : body.length,
      sharedBytesServed: 0,
      nativeLocalBytesObserved: null,
      destinationCategory: destinationCategory(authority),
    }),
  ];
  return {
    outcome: "served",
    status: outcome.status,
    headers: pickResponseHeaders(outcome.headers),
    body,
    served_from: "origin",
    decision,
    events,
  };
}

// ---------------------------------------------------------------------------
// Tarball reuse flow (L2 §6.2 steps 1-9)
// ---------------------------------------------------------------------------

interface PreparedTarball {
  authority: NpmRegistryAuthorityConfig;
  scope: { sharing_scope: "shared_public" | "tenant_private"; tenant_id: string | null };
  identity: ValidatedReusableArtifactIdentity;
  fingerprint: string;
}

function prepareTarballIdentity(
  ctx: NpmRequestContext,
  config: RelayNpmConfig,
  evidence: NonNullable<Extract<NpmRegistryRequest, { kind: "tarball" }>["evidence"]>,
): { ok: true; prepared: PreparedTarball } | { ok: false; reason: ReuseReason } {
  // Step 1-2: the resolved tarball URL must belong to a configured registry authority.
  const authority = authorityForUrlOrigin(config, evidence.resolved_tarball_url);
  if (authority == null) return { ok: false, reason: "unsafe_source" };

  // Step 3: scope binding; tenant_private requires an explicit tenant binding.
  const scope = scopeForAuthority(config, authority, ctx.tenant_id);
  if (scope == null) return { ok: false, reason: "scope_not_authorized" };

  // Step 4: T-001 validated npm identity (also re-checks URL-inside-authority).
  const validation = validateReusableArtifactIdentity({
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    ecosystem: "npm",
    object_kind: "npm_tarball",
    source_authority: {
      authority_id: authority.authority_id,
      canonical_origin: authority.canonical_origin,
      authorization_class: authority.authorization_class,
    },
    protocol_identity: {
      object_kind: "npm_tarball",
      package_name: evidence.package_name,
      package_version: evidence.package_version,
      resolved_tarball_url: evidence.resolved_tarball_url,
    },
    integrity: {
      algorithm: evidence.integrity.algorithm,
      value: evidence.integrity.value,
      evidence_kind: evidence.integrity.evidence_kind,
    },
    sharing_scope: scope.sharing_scope,
    tenant_id: scope.tenant_id,
    media_type: "application/gzip",
    size_bytes: null,
  });
  if (!validation.ok) {
    return {
      ok: false,
      reason: validation.code === "tenant_required" || validation.code === "public_scope_not_authorized"
        ? "scope_not_authorized"
        : "unsafe_source",
    };
  }
  return {
    ok: true,
    prepared: {
      authority,
      scope,
      identity: validation.identity,
      fingerprint: reusableArtifactIdentityFingerprint(validation.identity),
    },
  };
}

async function tarballFlow(
  ctx: NpmRequestContext,
  config: RelayNpmConfig,
  ports: NpmRelayPorts,
  evidence: NonNullable<Extract<NpmRegistryRequest, { kind: "tarball" }>["evidence"]>,
): Promise<NpmRelayResult> {
  const prepared = prepareTarballIdentity(ctx, config, evidence);
  if (!prepared.ok) {
    // Bounded pre-network reject: no fetch, no lookup, no admission.
    const events = [
      buildEnvelope(ctx, {
        event: "reuse.policy_reject",
        operationId: ctx.operation_id,
        workloadId: ctx.workload_id,
        tenantId: ctx.tenant_id,
        objectKind: "npm_tarball",
        identityFingerprint: null,
        sourceAuthorityId: null,
        sharingScope: null,
        path: "failure",
        verdict: "reject",
        reasonCode: prepared.reason,
        metadataControlBytes: 0,
        artifactBodyBytes: null,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
        destinationCategory: null,
      }),
    ];
    return refusedResult(ctx, events, "reject", prepared.reason, null);
  }

  const { authority, scope, identity, fingerprint } = prepared.prepared;
  const envelopeCore = {
    operationId: ctx.operation_id,
    workloadId: ctx.workload_id,
    tenantId: ctx.tenant_id,
    objectKind: "npm_tarball" as const,
    identityFingerprint: fingerprint,
    sourceAuthorityId: authority.authority_id,
    sharingScope: scope.sharing_scope as ReuseSharingScope,
    metadataControlBytes: 0,
    destinationCategory: destinationCategory(authority),
  };
  const events: ReuseTelemetryEventEnvelope[] = [];

  // §6.3 native store presence is a read-only hint; never a write surface.
  // Best-effort: a hint-service outage is ignored (the event is additive accounting only).
  const hintPort = ports.nativeStoreHint;
  if (hintPort != null) {
    const presence = await portCall(() => hintPort.hint(fingerprint));
    if (presence === "present") {
      events.push(
        buildEnvelope(ctx, {
          ...envelopeCore,
          event: "reuse.native_observed",
          path: "native",
          verdict: "native_hit",
          reasonCode: "native_hit",
          artifactBodyBytes: null,
          sharedBytesServed: 0,
          nativeLocalBytesObserved: null,
        }),
      );
    }
  }

  // Shared lookup, scope-bound by the validated identity.
  let didSharedLookup = false;
  // F-E04: a degraded episode (thrown or structured shared-store outage) is
  // neither a healthy miss nor a refusal: fall back to the configured
  // authority origin below, but never admit into the degraded store.
  let sharedDegraded = false;
  const lookupPort = config.shared_store_endpoint_id == null ? undefined : ports.sharedLookup;
  if (lookupPort != null) {
    didSharedLookup = true;
    const lookup = await portCall(() =>
      lookupPort.lookup({
        identity_fingerprint: fingerprint,
        sharing_scope: scope.sharing_scope,
        tenant_id: scope.tenant_id,
      }),
    );
    if (lookup != null && lookup.ok) {
      // Re-verify shared bytes against expected integrity before serving (§11.3).
      if (!bodyHashMatches(lookup.body, evidence.integrity)) {
        events.push(
          buildEnvelope(ctx, {
            ...envelopeCore,
            event: "reuse.shared_lookup",
            path: "shared",
            verdict: "shared_lookup_hit",
            reasonCode: "shared_object_available",
            artifactBodyBytes: lookup.body.length,
            sharedBytesServed: 0,
            nativeLocalBytesObserved: null,
          }),
          buildEnvelope(ctx, {
            ...envelopeCore,
            event: "reuse.integrity_reject",
            path: "failure",
            verdict: "reject",
            reasonCode: "integrity_mismatch",
            artifactBodyBytes: null,
            sharedBytesServed: 0,
            nativeLocalBytesObserved: null,
          }),
        );
        return refusedResult(ctx, events, "reject", "integrity_mismatch", null);
      }
      events.push(
        buildEnvelope(ctx, {
          ...envelopeCore,
          event: "reuse.shared_lookup",
          path: "shared",
          verdict: "shared_lookup_hit",
          reasonCode: "shared_object_available",
          artifactBodyBytes: lookup.body.length,
          sharedBytesServed: 0,
          nativeLocalBytesObserved: null,
        }),
        buildEnvelope(ctx, {
          ...envelopeCore,
          event: "reuse.shared_serve",
          path: "shared",
          verdict: "shared_lookup_hit",
          reasonCode: "shared_object_available",
          artifactBodyBytes: lookup.body.length,
          sharedBytesServed: lookup.body.length,
          nativeLocalBytesObserved: null,
        }),
      );
      return {
        outcome: "served",
        status: 200,
        headers: { "content-type": "application/octet-stream", "content-length": String(lookup.body.length) },
        body: lookup.body,
        served_from: "shared",
        decision: buildDecision("shared_lookup_hit", "shared", "shared_object_available"),
        events,
      };
    }
    const missReason: "shared_object_missing" | "shared_object_unavailable" =
      lookup == null || lookup.reason === "shared_object_unavailable" ? "shared_object_unavailable" : "shared_object_missing";
    sharedDegraded = missReason === "shared_object_unavailable";
    events.push(
      buildEnvelope(ctx, {
        ...envelopeCore,
        event: "reuse.shared_lookup",
        path: "shared",
        verdict: "shared_lookup_miss",
        reasonCode: missReason,
        artifactBodyBytes: null,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
      }),
    );
  }

  // Shared miss => fetch the exact resolved artifact from the authorized origin only.
  const authorityOrigin = urlOriginOf(authority.canonical_origin) ?? authority.canonical_origin;
  const originOutcome = await portCall(() =>
    ports.originFetch.fetch({
      url: evidence.resolved_tarball_url,
      method: ctx.method,
      headers: forwardHeaders(ctx.headers, authorityOrigin, evidence.resolved_tarball_url),
      destination_category: destinationCategory(authority),
    }),
  );
  if (originOutcome == null) {
    return originUnavailableRefusal(ctx, events, envelopeCore);
  }
  events.push(
    buildEnvelope(ctx, {
      ...envelopeCore,
      event: "reuse.origin_fetch",
      path: "origin",
      verdict: didSharedLookup ? "shared_lookup_miss" : "origin_only",
      reasonCode: didSharedLookup ? "shared_object_missing" : "no_safe_shared_source",
      artifactBodyBytes: originOutcome.body == null ? null : originOutcome.body.length,
      sharedBytesServed: 0,
      nativeLocalBytesObserved: null,
    }),
  );

  if (originOutcome.status === 401 || originOutcome.status === 403) {
    // Truthful auth failure; never fall back to a public mirror or other source.
    events.push(
      buildEnvelope(ctx, {
        ...envelopeCore,
        event: "reuse.auth_reject",
        path: "failure",
        verdict: "failure",
        reasonCode: "auth_failure",
        artifactBodyBytes: null,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
      }),
    );
    return refusedResult(ctx, events, "failure", "auth_failure", originOutcome.status);
  }
  if (originOutcome.status === 404 || originOutcome.status === 410) {
    events.push(
      buildEnvelope(ctx, {
        ...envelopeCore,
        event: "reuse.origin_decision",
        path: "failure",
        verdict: "failure",
        reasonCode: "origin_denied",
        artifactBodyBytes: null,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
      }),
    );
    return refusedResult(ctx, events, "failure", "origin_denied", originOutcome.status);
  }
  // A HEAD tarball request answered 2xx without a body is a VALID empty response
  // (finding 2); a GET 2xx without a body stays an origin_unavailable refusal.
  const headEmptyResponse = ctx.method === "HEAD" && originOutcome.body == null;
  if (originOutcome.status < 200 || originOutcome.status > 299 || (originOutcome.body == null && !headEmptyResponse)) {
    events.push(
      buildEnvelope(ctx, {
        ...envelopeCore,
        event: "reuse.origin_decision",
        path: "failure",
        verdict: "failure",
        reasonCode: "origin_unavailable",
        artifactBodyBytes: null,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
      }),
    );
    return refusedResult(ctx, events, "failure", "origin_unavailable", originOutcome.status);
  }

  // SRI re-verification before anything is served or admitted (§11.3). A HEAD
  // empty response has no bytes to verify; nothing unverified is ever served.
  const body = originOutcome.body ?? new Uint8Array(0);
  if (!headEmptyResponse && !bodyHashMatches(body, evidence.integrity)) {
    events.push(
      buildEnvelope(ctx, {
        ...envelopeCore,
        event: "reuse.integrity_reject",
        path: "failure",
        verdict: "reject",
        reasonCode: "integrity_mismatch",
        artifactBodyBytes: body.length,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
      }),
    );
    return refusedResult(ctx, events, "reject", "integrity_mismatch", originOutcome.status);
  }

  const decision = buildDecision(
    didSharedLookup ? "shared_lookup_miss" : "origin_only",
    "origin",
    didSharedLookup ? (sharedDegraded ? "shared_object_unavailable" : "shared_object_missing") : "no_safe_shared_source",
  );

  // Policy-gated atomic admission of the verified bytes only (requires a configured shared endpoint
  // and actual body bytes — a HEAD 2xx empty response has nothing to admit). A degraded
  // (outage/fallback) episode is NEVER cached (F-E04): the degraded store receives no admission,
  // only a truthful bypass accounting event. An admission that reports failure or throws (§14.2)
  // never fails an already-verified serve: it emits a bounded failure accounting event instead of
  // reuse.admission (review findings 1 and 4).
  const admissionPort = ports.sharedAdmission;
  if (!headEmptyResponse && sharedDegraded && config.shared_store_endpoint_id != null) {
    events.push(
      buildEnvelope(ctx, {
        ...envelopeCore,
        event: "reuse.admission",
        path: "origin",
        verdict: "bypass",
        reasonCode: "shared_object_unavailable",
        artifactBodyBytes: body.length,
        sharedBytesServed: 0,
        nativeLocalBytesObserved: null,
      }),
    );
  } else if (
    !headEmptyResponse &&
    admissionPort != null &&
    config.shared_store_endpoint_id != null &&
    admissionEligible(config, scope.sharing_scope)
  ) {
    const admission = await portCall(() => admissionPort.admit(identity, body));
    if (admission != null && admission.ok) {
      events.push(
        buildEnvelope(ctx, {
          ...envelopeCore,
          event: "reuse.admission",
          path: "origin",
          verdict: decision.verdict,
          reasonCode: decision.reason_code,
          artifactBodyBytes: body.length,
          sharedBytesServed: 0,
          nativeLocalBytesObserved: null,
        }),
      );
    } else {
      events.push(
        buildEnvelope(ctx, {
          ...envelopeCore,
          event: "reuse.origin_decision",
          path: "failure",
          verdict: "failure",
          reasonCode: "origin_unavailable",
          artifactBodyBytes: body.length,
          sharedBytesServed: 0,
          nativeLocalBytesObserved: null,
        }),
      );
    }
  }

  return {
    outcome: "served",
    status: originOutcome.status,
    headers: pickResponseHeaders(originOutcome.headers),
    body,
    served_from: "origin",
    decision,
    events,
  };
}

// ---------------------------------------------------------------------------
// Decision core
// ---------------------------------------------------------------------------

/**
 * Handle one npm registry request. Metadata is byte-preserving passthrough
 * (never admitted, never rewritten); tarballs follow the §6.2 reuse flow;
 * disabled config degrades to v0.4-equivalent passthrough.
 *
 * F-E04: ambiguous or traversal-shaped request paths (literal or encoded
 * dot-segments, backslashes, control characters) are refused fail-closed
 * BEFORE any proxying — regardless of the reuse feature flag.
 */
export async function handleNpmRequest(
  ctx: NpmRequestContext,
  config: RelayNpmConfig,
  ports: NpmRelayPorts,
): Promise<NpmRelayResult> {
  const pathProblem = npmUrlPathProblem(ctx.request.url_path);
  if (pathProblem != null) {
    const objectKind = ctx.request.kind === "tarball" ? ("npm_tarball" as const) : null;
    return refusedResult(
      ctx,
      [
        buildEnvelope(ctx, {
          event: "reuse.policy_reject",
          operationId: ctx.operation_id,
          workloadId: ctx.workload_id,
          tenantId: ctx.tenant_id,
          objectKind,
          identityFingerprint: null,
          sourceAuthorityId: null,
          sharingScope: null,
          path: "failure",
          verdict: "reject",
          reasonCode: "unsafe_source",
          metadataControlBytes: 0,
          artifactBodyBytes: null,
          sharedBytesServed: 0,
          nativeLocalBytesObserved: null,
          destinationCategory: null,
        }),
      ],
      "reject",
      "unsafe_source",
      null,
    );
  }
  if (!config.enabled) {
    return passthroughProxy(
      ctx,
      config,
      ports,
      buildDecision("bypass", "bypass", "reuse_disabled"),
      "reuse.bypass",
      ctx.request.kind === "tarball" ? "npm_tarball" : null,
    );
  }
  switch (ctx.request.kind) {
    case "registry_metadata":
      // Metadata is never promoted to immutable shared authority: proxy verbatim, no identity, no admission.
      return passthroughProxy(
        ctx,
        config,
        ports,
        buildDecision("origin_only", "origin", "reuse_policy_not_eligible"),
        "reuse.origin_fetch",
        null,
      );
    case "tarball":
      if (ctx.request.evidence == null) {
        // No trustworthy integrity evidence: protocol passthrough allowed, admission skipped (recorded).
        return passthroughProxy(
          ctx,
          config,
          ports,
          buildDecision("origin_only", "origin", "no_safe_shared_source"),
          "reuse.origin_fetch",
          "npm_tarball",
        );
      }
      return tarballFlow(ctx, config, ports, ctx.request.evidence);
  }
}

// ---------------------------------------------------------------------------
// Thin node:http-style handler adapter (transport injected by T-010)
// ---------------------------------------------------------------------------

export interface NpmHttpRequestLike {
  method?: string | undefined;
  url?: string | undefined;
  headers: Record<string, string | string[] | undefined>;
}

export interface NpmHttpResponseLike {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body?: Uint8Array | string): unknown;
}

export interface NpmRelayRequestExtras {
  operation_id?: string;
  workload_id?: string | null;
  tenant_id?: string | null;
}

export interface NpmRelayHttpHandlerOptions {
  config: RelayNpmConfig;
  ports: NpmRelayPorts;
  /** Operation/tenant enrichment (T-010 wiring supplies the real bindings). */
  resolveContext?: (req: NpmHttpRequestLike) => NpmRelayRequestExtras | undefined;
  /** Resolver-side tarball evidence for `/-/*.tgz` paths (T-010 wiring; null => proxy-only). */
  resolveTarballEvidence?: (urlPath: string, headers: Readonly<Record<string, string>>) => NpmTarballEvidence | null;
}

function normalizeHeaders(input: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(input)) {
    if (typeof value === "string" && value.length > 0) out[name.toLowerCase()] = value;
    if (Array.isArray(value)) {
      const first = value[0];
      if (typeof first === "string" && first.length > 0) out[name.toLowerCase()] = first;
    }
  }
  return out;
}

/** npm registry tarball convention: `/<pkg>/-/<file>.tgz`. */
function isTarballPath(urlPath: string): boolean {
  const clean = urlPath.split("?")[0] ?? urlPath;
  return clean.includes("/-/") && clean.endsWith(".tgz");
}

export function createNpmRelayHttpHandler(options: NpmRelayHttpHandlerOptions) {
  return async function npmRelayHandler(req: NpmHttpRequestLike, res: NpmHttpResponseLike): Promise<void> {
    const urlPath = req.url ?? "/";
    const method = (req.method ?? "GET").toUpperCase() === "HEAD" ? "HEAD" : "GET";
    const headers = normalizeHeaders(req.headers);
    const extras = options.resolveContext?.(req) ?? {};
    const evidence =
      isTarballPath(urlPath) ? (options.resolveTarballEvidence?.(urlPath, headers) ?? null) : null;
    const ctx: NpmRequestContext = {
      operation_id: extras.operation_id ?? newId("op"),
      workload_id: extras.workload_id ?? null,
      tenant_id: extras.tenant_id ?? null,
      method,
      request: evidence == null && isTarballPath(urlPath)
        ? { kind: "tarball", url_path: urlPath, evidence: null }
        : evidence != null
          ? { kind: "tarball", url_path: urlPath, evidence }
          : { kind: "registry_metadata", url_path: urlPath },
      headers,
    };
    let result: NpmRelayResult;
    try {
      result = await handleNpmRequest(ctx, options.config, options.ports);
    } catch {
      // Last-resort boundary (L2 §14.2): the response must always end — never
      // reject into the transport (an unhandled rejection would kill the host).
      result = {
        outcome: "refused",
        status: 502,
        headers: { "content-type": "application/json" },
        body: new TextEncoder().encode(JSON.stringify({ error: "origin_unavailable" })),
        decision: buildDecision("failure", "failure", "origin_unavailable"),
        events: [],
      };
    }
    res.statusCode = result.status;
    for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
    res.end(result.body);
  };
}

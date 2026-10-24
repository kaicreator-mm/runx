/**
 * T-007 PyPI / pip-compatible relay adapter (v0.5 Resource Efficiency,
 * Frozen L2 §7; Execution Pack #175-comment-5974872544).
 *
 * Bounded scope:
 * - pip/uv remain the resolver and cache authority; this adapter never
 *   rewrites resolved versions, file selection or protocol semantics. Simple
 *   API index/metadata traffic is mutable control information that passes
 *   through verbatim (PEP 503 name normalization, PEP 691 json/html content
 *   negotiation, redirects and file links preserved).
 * - Only exact distribution-file requests backed by trusted resolver evidence
 *   (configured index authority + normalized project + exact distribution
 *   filename + index/lock hash evidence) participate in reuse: shared lookup
 *   first, re-verification of every served body, and admission only after the
 *   authoritative-origin body verified against that same evidence.
 * - Content without trustworthy hash evidence may be proxied as protocol
 *   traffic but is never promoted to offline-safe shared immutable content.
 * - Private-index auth failures are relayed truthfully; there is never a
 *   fallback to another index/source. Credentials never enter keys, metadata
 *   or telemetry.
 *
 * Ports are injected (T-010 wires them); this module performs no real I/O and
 * has no npm assumptions — no import from any npm relay package, and identity
 * is exclusively T-001 `pypi_wheel` / `pypi_sdist`.
 */
import { createHash } from "node:crypto";

import {
  RESOURCE_REUSE_CONTRACT_VERSION,
  nowIso,
  reusableArtifactIdentityFingerprint,
  validateReusableArtifactIdentity,
  validateReuseTelemetryEventEnvelope,
  type Id,
  type ReuseIntegrityAlgorithm,
  type ReuseNetworkDestinationCategory,
  type ReusePath,
  type ReuseReason,
  type ReuseSharingScope,
  type ReuseTelemetryEventEnvelope,
  type ReuseTelemetryEventType,
  type ReuseVerdict,
  type ValidatedReusableArtifactIdentity,
} from "@ecf/contracts";

import { validateRelayPypiConfig, type RelayPypiAuthorityConfig, type RelayPypiConfig } from "./config.ts";

export { validateRelayPypiConfig } from "./config.ts";
export type {
  RelayPypiAdmissionScope,
  RelayPypiAuthorizationClass,
  RelayPypiAuthorityConfig,
  RelayPypiConfig,
  RelayPypiConfigValidation,
} from "./config.ts";

// ---------------------------------------------------------------------------
// Ports (locally defined; injected later by central wiring, no cross-package
// imports between relay packages)
// ---------------------------------------------------------------------------

export interface SharedLookupRequest {
  identity_fingerprint: string;
  sharing_scope: "shared_public" | "tenant_private";
  tenant_id: Id | null;
}

export interface SharedLookupResult {
  found: boolean;
  /** Verified only after re-verification against the expected hash. */
  body: Uint8Array | null;
  size_bytes: number | null;
  /**
   * Structured §14.2 degradation signal: the shared store is temporarily
   * unavailable. Must only be set with found=false; treated exactly like a
   * thrown lookup error — degrade to the origin path, accounted as
   * shared_object_unavailable (never fabricated into a miss).
   */
  unavailable?: boolean;
}

/** Offline-safe shared content lookup. Implementations must enforce scope: a
 * tenant_private object is only ever visible inside its own tenant namespace.
 * A temporary shared-store outage is signalled either by returning
 * `{ found: false, unavailable: true }` or by throwing; the decision core maps
 * both to the same bounded degradation — it never escapes as an unhandled
 * rejection and never fails the request by itself. */
export interface SharedLookupPort {
  lookup(request: SharedLookupRequest): Promise<SharedLookupResult>;
}

export interface SharedAdmissionRequest {
  identity: ValidatedReusableArtifactIdentity;
  canonical_json: string;
  identity_fingerprint: string;
  body: Uint8Array;
  size_bytes: number;
  sharing_scope: "shared_public" | "tenant_private";
  tenant_id: Id | null;
}

export interface SharedAdmissionPort {
  admit(request: SharedAdmissionRequest): Promise<{ admitted: boolean }>;
}

export interface OriginFetchRequest {
  url: string;
  method: "GET" | "HEAD";
  /** Content-negotiation header forwarded verbatim for Simple API requests. */
  accept: string | null;
  tenant_id: Id | null;
}

/** Authoritative-origin fetch. Upstream credentials are owned by the
 * implementation and never passed through the decision core. Responses are
 * returned as-is (redirects are not followed). */
export interface OriginFetchPort {
  fetch(request: OriginFetchRequest): Promise<OriginFetchOutcome>;
}

export type OriginFetchOutcome =
  | { kind: "denied" }
  | { kind: "unavailable" }
  | { kind: "response"; status: number; content_type: string | null; body: Uint8Array | null };

export interface RelayPypiPorts {
  shared: SharedLookupPort;
  admission: SharedAdmissionPort;
  origin: OriginFetchPort;
}

// ---------------------------------------------------------------------------
// Request / response shapes
// ---------------------------------------------------------------------------

/** Resolver-side hash evidence attached to a file request (never credentials). */
export interface PypiResolverEvidence {
  algorithm: ReuseIntegrityAlgorithm;
  /** Lowercase hex digest expected for the exact distribution file. */
  value: string;
  evidence_kind: "index_hash" | "lock_integrity";
  /** Optional PEP 503 project name from the same index/lock evidence. */
  project?: string;
  /** Optional exact file URL evidence; must belong to the configured authority. */
  resolved_file_url?: string;
}

export interface PyPiRequestContext {
  operation_id: Id;
  workload_id: Id | null;
  tenant_id: Id | null;
  locality: { node_id: Id; agent_incarnation_id?: Id | null } | null;
  method: string;
  /** Path-form (or absolute) request URL as received; never rewritten. */
  url: string;
  /** Configured index authority this gateway route maps to. */
  authority_id: string;
  /** Request headers; content negotiation is forwarded, never recorded. */
  headers: Record<string, string>;
  integrity_evidence?: PypiResolverEvidence | null;
}

export interface PyPiRawRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  authority_id: string;
  operation_id: Id;
  workload_id: Id | null;
  tenant_id: Id | null;
  locality: { node_id: Id; agent_incarnation_id?: Id | null } | null;
  integrity_evidence?: PypiResolverEvidence | null;
}

export interface PyPiHttpResponse {
  status: number;
  content_type: string | null;
  body: Uint8Array | null;
}

export type PyPiResponseAction =
  | { kind: "passthrough_origin" }
  | { kind: "serve_body"; body: Uint8Array; content_type: string }
  /** Verbatim relay of an origin response already fetched by the core. */
  | { kind: "serve_origin_response"; status: number; content_type: string | null; body: Uint8Array | null }
  | { kind: "fail"; status: number; reason_code: ReuseReason; message: string };

export interface PyPiDecision {
  request_class: PyPiRequestClassKind;
  verdict: ReuseVerdict;
  path: ReusePath;
  reason_code: ReuseReason | null;
  action: PyPiResponseAction;
  /** Accounting hook output — T-001 telemetry envelope shape, metadata and
   * artifact body accounted as separate fields, credential-free by contract. */
  events: ReuseTelemetryEventEnvelope[];
  admission_fingerprint: string | null;
}

// ---------------------------------------------------------------------------
// PEP 503 normalization and request classification
// ---------------------------------------------------------------------------

/** PEP 503 project name normalization: runs of `-`, `_` and `.` become `-`,
 * then lowercase. This is deliberately NOT npm naming rules. */
export function normalizePep503(name: string): string {
  return name.replace(/[-_.]+/g, "-").toLowerCase();
}

export type PyPiRequestClassKind = "non_fetch" | "control" | "file";

export type PyPiRequestClass =
  | { kind: "non_fetch" }
  | { kind: "control"; pathname: string; search: string; normalized_project: string | null }
  | { kind: "file"; pathname: string; search: string; filename: string };

function parseRequestUrl(url: string): { pathname: string; search: string } | null {
  try {
    const parsed = new URL(url);
    return { pathname: parsed.pathname, search: parsed.search };
  } catch {
    // fall through to path-form
  }
  try {
    const parsed = new URL(url, "https://relay-pypi.invalid");
    return { pathname: parsed.pathname, search: parsed.search };
  } catch {
    return null;
  }
}

function decodeSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function classifyPyPiRequest(ctx: PyPiRequestContext): PyPiRequestClass | null {
  const parsed = parseRequestUrl(ctx.url);
  if (parsed == null) return null;
  const { pathname, search } = parsed;
  if (ctx.method !== "GET" && ctx.method !== "HEAD") return { kind: "non_fetch" };
  // HEAD has no body semantics: it is mutable control passthrough, never the
  // verified-body file path (the adapter additionally strips any body).
  if (ctx.method === "HEAD") return { kind: "control", pathname, search, normalized_project: null };
  if (pathname === "/simple" || pathname === "/simple/" || pathname === "" || pathname === "/") {
    return { kind: "control", pathname, search, normalized_project: null };
  }
  if (pathname.startsWith("/simple/")) {
    const rawProject = pathname.slice("/simple/".length).replace(/\/+$/, "");
    return { kind: "control", pathname, search, normalized_project: rawProject === "" ? null : normalizePep503(rawProject) };
  }
  if (pathname.endsWith("/")) return { kind: "control", pathname, search, normalized_project: null };
  const rawSegment = pathname.slice(pathname.lastIndexOf("/") + 1);
  const filename = decodeSegment(rawSegment);
  if (filename == null || filename === "") return { kind: "control", pathname, search, normalized_project: null };
  return { kind: "file", pathname, search, filename };
}

// ---------------------------------------------------------------------------
// Distribution filename parsing (PEP 427 wheels / PEP 625 sdists)
// ---------------------------------------------------------------------------

interface DistributionParts {
  dist: string;
  version: string;
}

export function parseWheelFilename(filename: string): DistributionParts | null {
  if (!filename.endsWith(".whl")) return null;
  const stem = filename.slice(0, -".whl".length);
  const parts = stem.split("-");
  const dist = parts[0];
  const version = parts[1];
  if (parts.length < 5 || dist == null || version == null || dist === "" || version === "") return null;
  return { dist, version };
}

export function parseSdistFilename(filename: string): DistributionParts | null {
  if (!filename.endsWith(".tar.gz")) return null;
  const stem = filename.slice(0, -".tar.gz".length);
  const idx = stem.lastIndexOf("-");
  if (idx <= 0) return null;
  const dist = stem.slice(0, idx);
  const version = stem.slice(idx + 1);
  if (dist === "" || version === "") return null;
  return { dist, version };
}

/** Same exact PEP 440 version shape the shared contract enforces. */
const PYPI_EXACT_VERSION = /^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?(?:\+[A-Za-z0-9.]+)?$/;

// ---------------------------------------------------------------------------
// Integrity helpers
// ---------------------------------------------------------------------------

function verifyBodyHash(body: Uint8Array, algorithm: ReuseIntegrityAlgorithm, expectedHex: string): boolean {
  const digest = createHash(algorithm).update(body).digest("hex");
  return digest === expectedHex.toLowerCase();
}

// ---------------------------------------------------------------------------
// Port exception boundaries (L2 §14.2 bounded degradation)
// ---------------------------------------------------------------------------

interface SharedLookupOutcome {
  result: SharedLookupResult;
  /** True when the lookup degraded (throw or structured unavailable). */
  degraded: boolean;
}

const MISSED_LOOKUP: SharedLookupResult = { found: false, body: null, size_bytes: null };

/** A throwing shared-lookup port degrades to a bounded miss with
 * shared_object_unavailable semantics; it never fails the request. */
async function safeSharedLookup(ports: RelayPypiPorts, request: SharedLookupRequest): Promise<SharedLookupOutcome> {
  try {
    const result = await ports.shared.lookup(request);
    if (result.unavailable === true) {
      return { result: MISSED_LOOKUP, degraded: true };
    }
    return { result, degraded: false };
  } catch {
    return { result: MISSED_LOOKUP, degraded: true };
  }
}

/** A throwing origin port maps to the bounded unavailable outcome
 * (truthful origin_unavailable failure); it never escapes unhandled. */
async function safeOriginFetch(ports: RelayPypiPorts, request: OriginFetchRequest): Promise<OriginFetchOutcome> {
  try {
    return await ports.origin.fetch(request);
  } catch {
    return { kind: "unavailable" };
  }
}

/** Admission is optional (§8.1): a throwing admission port degrades to
 * "not admitted" and never fails an already-verified serve. */
async function safeSharedAdmission(ports: RelayPypiPorts, request: SharedAdmissionRequest): Promise<{ admitted: boolean }> {
  try {
    return await ports.admission.admit(request);
  } catch {
    return { admitted: false };
  }
}

function originOf(url: string): string | null {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

function joinOriginWithPath(canonicalOrigin: string, pathname: string, search: string): string {
  return `${canonicalOrigin.replace(/\/+$/, "")}${pathname}${search}`;
}

const PYPI_CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * F-E04 path normalization gate: pip/pypi distribution paths never contain
 * percent-encoded separators or dot-segments — anything that DECODES to a
 * dot-segment, a path separator or a control character is ambiguous (the
 * origin's decoder, not ours, gives it meaning) and is refused before any
 * proxying. Literal dot-segments are already normalized by URL parsing.
 */
export function pypiUrlPathProblem(pathname: string): string | null {
  if (pathname.length === 0 || pathname.length > 2048) return "path length out of bounds";
  if (pathname.includes("\\") || PYPI_CONTROL_RE.test(pathname)) return "path contains a backslash or control character";
  for (const segment of pathname.split("/")) {
    if (segment === "") continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return `path segment ${JSON.stringify(segment)} is not valid percent-encoding`;
    }
    if (decoded === "." || decoded === "..") {
      return `path segment ${JSON.stringify(segment)} decodes to a dot-segment (path traversal)`;
    }
    if (decoded.includes("/") || decoded.includes("\\")) {
      return `path segment ${JSON.stringify(segment)} decodes to a path separator (ambiguous encoded path)`;
    }
    if (PYPI_CONTROL_RE.test(decoded)) {
      return `path segment ${JSON.stringify(segment)} decodes to a control character`;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Telemetry accounting (T-001 envelope; credential-free, closed vocabulary)
// ---------------------------------------------------------------------------

interface EventFields {
  event: ReuseTelemetryEventType;
  object_kind: "pypi_wheel" | "pypi_sdist" | null;
  identity_fingerprint: string | null;
  sharing_scope: ReuseSharingScope | null;
  source_authority_id: Id | null;
  path: ReusePath;
  verdict: ReuseVerdict;
  reason_code: ReuseReason | null;
  destination: ReuseNetworkDestinationCategory | null;
  artifact_body_bytes: number | null;
  shared_bytes_served: number;
}

function buildEvent(ctx: PyPiRequestContext, fields: EventFields): ReuseTelemetryEventEnvelope {
  const candidate = {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    event: fields.event,
    timestamp: nowIso(),
    operation_id: ctx.operation_id,
    workload_id: ctx.workload_id,
    tenant_id: ctx.tenant_id,
    ecosystem: "pypi" as const,
    object_kind: fields.object_kind,
    identity_fingerprint: fields.identity_fingerprint,
    source_authority_id: fields.source_authority_id,
    sharing_scope: fields.sharing_scope,
    locality: ctx.locality ?? undefined,
    path: fields.path,
    verdict: fields.verdict,
    reason_code: fields.reason_code,
    metadata_control_bytes: new TextEncoder().encode(ctx.url).byteLength,
    artifact_body_bytes: fields.artifact_body_bytes,
    shared_bytes_served: fields.shared_bytes_served,
    native_local_bytes_observed: null,
    physical_retained_delta_bytes: null,
    current_measured_physical_bytes: null,
    network_destination_category: fields.destination,
    budget_verdict: "not_evaluated" as const,
    measurement_quality: "observed" as const,
  };
  const validated = validateReuseTelemetryEventEnvelope(candidate);
  if (!validated.ok) throw new Error(`internal invariant violated: invalid reuse telemetry envelope: ${validated.reason}`);
  return validated.envelope;
}

function authorityDestination(authority: RelayPypiAuthorityConfig): ReuseNetworkDestinationCategory {
  return authority.authorization_class === "public" ? "public_origin" : "tenant_private_origin";
}

// ---------------------------------------------------------------------------
// Decision core
// ---------------------------------------------------------------------------

interface SharingPlan {
  sharing_scope: "shared_public" | "tenant_private";
  identity_tenant: Id | null;
}

function resolveSharingPlan(authority: RelayPypiAuthorityConfig, ctx: PyPiRequestContext): SharingPlan | null {
  if (authority.admission_scope === "shared_public") {
    return { sharing_scope: "shared_public", identity_tenant: null };
  }
  if (authority.admission_scope === "tenant_private") {
    if (ctx.tenant_id == null || ctx.tenant_id.length === 0) return null;
    return { sharing_scope: "tenant_private", identity_tenant: ctx.tenant_id };
  }
  return null;
}

function decision(
  ctx: PyPiRequestContext,
  requestClass: PyPiRequestClassKind,
  verdict: ReuseVerdict,
  path: ReusePath,
  reasonCode: ReuseReason | null,
  action: PyPiResponseAction,
  events: ReuseTelemetryEventEnvelope[],
  admissionFingerprint: string | null = null,
): PyPiDecision {
  return { request_class: requestClass, verdict, path, reason_code: reasonCode, action, events, admission_fingerprint: admissionFingerprint };
}

/** Simple API index/metadata and non-fetch methods: mutable control
 * information — protocol passthrough, never admitted or promoted. */
function controlTrafficDecision(
  ctx: PyPiRequestContext,
  requestClass: PyPiRequestClassKind,
  enabled: boolean,
  authorities: RelayPypiAuthorityConfig[],
): PyPiDecision {
  const destination: ReuseNetworkDestinationCategory | null = enabled
    ? (authorities.find((a) => a.authority_id === ctx.authority_id) != null
      ? authorityDestination(authorities.find((a) => a.authority_id === ctx.authority_id) as RelayPypiAuthorityConfig)
      : null)
    : null;
  if (!enabled) {
    return decision(ctx, requestClass, "bypass", "bypass", "reuse_disabled", { kind: "passthrough_origin" }, [
      buildEvent(ctx, {
        event: "reuse.bypass",
        object_kind: null,
        identity_fingerprint: null,
        sharing_scope: null,
        source_authority_id: null,
        path: "bypass",
        verdict: "bypass",
        reason_code: "reuse_disabled",
        destination: null,
        artifact_body_bytes: null,
        shared_bytes_served: 0,
      }),
    ]);
  }
  return decision(ctx, requestClass, "origin_only", "origin", "reuse_policy_not_eligible", { kind: "passthrough_origin" }, [
    buildEvent(ctx, {
      event: "reuse.origin_decision",
      object_kind: null,
      identity_fingerprint: null,
      sharing_scope: null,
      source_authority_id: null,
      path: "origin",
      verdict: "origin_only",
      reason_code: "reuse_policy_not_eligible",
      destination,
      artifact_body_bytes: null,
      shared_bytes_served: 0,
    }),
  ]);
}

/** Protocol-traffic file proxy: no trusted identity → shared lookup and
 * admission are skipped entirely; the decision is recorded. */
function protocolFileTrafficDecision(ctx: PyPiRequestContext, objectKind: "pypi_wheel" | "pypi_sdist" | null, authorityId: string | null): PyPiDecision {
  return decision(ctx, "file", "origin_only", "origin", "no_safe_shared_source", { kind: "passthrough_origin" }, [
    buildEvent(ctx, {
      event: "reuse.origin_decision",
      object_kind: objectKind,
      identity_fingerprint: null,
      sharing_scope: null,
      source_authority_id: authorityId,
      path: "origin",
      verdict: "origin_only",
      reason_code: "no_safe_shared_source",
      destination: "public_origin",
      artifact_body_bytes: null,
      shared_bytes_served: 0,
    }),
  ]);
}

/**
 * Decide one PyPI relay request. Pure decision core over injected ports:
 * no socket, no filesystem, no worker-local store.
 *
 * F-E04: ambiguous or traversal-shaped request paths are refused fail-closed
 * BEFORE any dispatch — including the disabled-config passthrough.
 */
export async function handlePyPiRequest(
  ctx: PyPiRequestContext,
  config: RelayPypiConfig,
  ports: RelayPypiPorts,
): Promise<PyPiDecision> {
  const parsedRequestUrl = parseRequestUrl(ctx.url);
  if (parsedRequestUrl != null) {
    // The WHATWG URL parser silently RESOLVES %2e-variant dot-segments during
    // normalization, so an encoded traversal may vanish from the parsed
    // pathname while the origin-visible request has been rewritten. PyPI
    // distribution paths never carry encoded dots: any %2e in the raw URL is
    // an ambiguous encoded path, refused fail-closed before dispatch.
    if (/%2e/i.test(ctx.url)) {
      return decision(ctx, "control", "reject", "failure", "unsafe_source", {
        kind: "fail",
        status: 400,
        reason_code: "unsafe_source",
        message: "path contains percent-encoded dot characters (ambiguous encoded path)",
      }, [
        buildEvent(ctx, {
          event: "reuse.policy_reject",
          object_kind: null,
          identity_fingerprint: null,
          sharing_scope: null,
          source_authority_id: null,
          path: "failure",
          verdict: "reject",
          reason_code: "unsafe_source",
          destination: null,
          artifact_body_bytes: null,
          shared_bytes_served: 0,
        }),
      ]);
    }
    const pathProblem = pypiUrlPathProblem(parsedRequestUrl.pathname);
    if (pathProblem != null) {
      return decision(ctx, "control", "reject", "failure", "unsafe_source", {
        kind: "fail",
        status: 400,
        reason_code: "unsafe_source",
        message: pathProblem,
      }, [
        buildEvent(ctx, {
          event: "reuse.policy_reject",
          object_kind: null,
          identity_fingerprint: null,
          sharing_scope: null,
          source_authority_id: null,
          path: "failure",
          verdict: "reject",
          reason_code: "unsafe_source",
          destination: null,
          artifact_body_bytes: null,
          shared_bytes_served: 0,
        }),
      ]);
    }
  }
  const classified = classifyPyPiRequest(ctx);
  const requestClass: PyPiRequestClassKind = classified == null ? "control" : classified.kind;
  if (!config.enabled) {
    // v0.4-equivalent: everything is protocol passthrough, no reuse at all.
    return controlTrafficDecision(ctx, requestClass, false, config.index_authorities);
  }
  if (classified == null || classified.kind === "non_fetch" || classified.kind === "control") {
    return controlTrafficDecision(ctx, requestClass, true, config.index_authorities);
  }
  return handleFileRequest(ctx, config, ports, classified);
}

async function handleFileRequest(
  ctx: PyPiRequestContext,
  config: RelayPypiConfig,
  ports: RelayPypiPorts,
  classified: Extract<PyPiRequestClass, { kind: "file" }>,
): Promise<PyPiDecision> {
  const authority = config.index_authorities.find((a) => a.authority_id === ctx.authority_id);
  if (authority == null) {
    // Fail closed: file traffic for an unmanaged authority is never proxied.
    return decision(ctx, "file", "reject", "failure", "unsafe_source", {
      kind: "fail",
      status: 403,
      reason_code: "unsafe_source",
      message: "request does not map to a managed index authority",
    }, [
      buildEvent(ctx, {
        event: "reuse.policy_reject",
        object_kind: null,
        identity_fingerprint: null,
        sharing_scope: null,
        source_authority_id: null,
        path: "failure",
        verdict: "reject",
        reason_code: "unsafe_source",
        destination: null,
        artifact_body_bytes: null,
        shared_bytes_served: 0,
      }),
    ]);
  }

  // Query strings cannot form durable identities; proxy as protocol traffic.
  if (classified.search !== "") {
    return protocolFileTrafficDecision(ctx, null, authority.authority_id);
  }

  const wheel = parseWheelFilename(classified.filename);
  const sdist = wheel == null ? parseSdistFilename(classified.filename) : null;
  if (wheel == null && sdist == null) {
    return protocolFileTrafficDecision(ctx, null, authority.authority_id);
  }
  const objectKind = wheel != null ? "pypi_wheel" : "pypi_sdist";
  const parts = (wheel ?? sdist) as DistributionParts;

  const evidence = ctx.integrity_evidence ?? null;
  if (evidence == null) {
    // T007-HASH-02: unsafe-no-hash content may be proxied, never promoted.
    return protocolFileTrafficDecision(ctx, objectKind, authority.authority_id);
  }

  const project = normalizePep503(parts.dist);
  if (evidence.project != null && normalizePep503(evidence.project) !== project) {
    return rejectSubstitution(ctx, authority, objectKind, null, "resolver evidence project does not match the requested distribution");
  }

  const fileUrl = joinOriginWithPath(authority.canonical_origin, classified.pathname, "");
  if (evidence.resolved_file_url != null) {
    const evidenceOrigin = originOf(evidence.resolved_file_url);
    const authorityOrigin = originOf(authority.canonical_origin);
    if (evidenceOrigin == null || authorityOrigin == null || evidenceOrigin !== authorityOrigin) {
      // T007-ID-02: no cross-index substitution.
      return rejectSubstitution(ctx, authority, objectKind, null, "resolver evidence file URL does not belong to the configured index authority");
    }
  }

  const plan = resolveSharingPlan(authority, ctx);
  if (plan == null) {
    return protocolFileTrafficDecision(ctx, objectKind, authority.authority_id);
  }
  if (!PYPI_EXACT_VERSION.test(parts.version)) {
    return protocolFileTrafficDecision(ctx, objectKind, authority.authority_id);
  }

  // Candidate durable identity; `verified_body_hash` becomes true evidence
  // only if (and after) the served body re-verifies against the expected hash.
  const candidateInput = {
    contract_version: RESOURCE_REUSE_CONTRACT_VERSION,
    ecosystem: "pypi" as const,
    object_kind: objectKind,
    source_authority: {
      authority_id: authority.authority_id,
      canonical_origin: authority.canonical_origin,
      authorization_class: authority.authorization_class,
    },
    protocol_identity: {
      object_kind: objectKind,
      project,
      package_version: parts.version,
      distribution_filename: classified.filename,
      resolved_file_url: fileUrl,
    },
    integrity: {
      algorithm: evidence.algorithm,
      value: evidence.value.toLowerCase(),
      evidence_kind: "verified_body_hash" as const,
    },
    sharing_scope: plan.sharing_scope,
    tenant_id: plan.identity_tenant,
    media_type: null,
    size_bytes: null,
  };
  const validation = validateReusableArtifactIdentity(candidateInput);
  if (!validation.ok) {
    // Untrusted evidence details → protocol traffic only.
    return protocolFileTrafficDecision(ctx, objectKind, authority.authority_id);
  }
  const fingerprint = validation.fingerprint;

  // F-E04 scope alignment: the lookup carries the SAME tenant binding the
  // identity was validated under (plan.identity_tenant) — never the raw
  // request tenant, which for shared_public authorities would fork the
  // shared namespace per caller.
  const lookup = await safeSharedLookup(ports, {
    identity_fingerprint: fingerprint,
    sharing_scope: plan.sharing_scope,
    tenant_id: plan.identity_tenant,
  });
  const lookupResult = lookup.result;
  const sharedLookupEvent = buildEvent(ctx, {
    event: "reuse.shared_lookup",
    object_kind: objectKind,
    identity_fingerprint: fingerprint,
    sharing_scope: plan.sharing_scope,
    source_authority_id: authority.authority_id,
    path: "shared",
    verdict: lookupResult.found ? "shared_lookup_hit" : "shared_lookup_miss",
    reason_code: lookupResult.found
      ? "shared_object_available"
      : lookup.degraded
        ? "shared_object_unavailable"
        : "shared_object_missing",
    destination: "shared_internal",
    artifact_body_bytes: null,
    shared_bytes_served: 0,
  });

  if (lookupResult.found && lookupResult.body != null && lookupResult.size_bytes != null) {
    // T007-COLD-01: re-verify shared bytes against the expected hash before valid.
    if (!verifyBodyHash(lookupResult.body, evidence.algorithm, evidence.value)) {
      return decision(ctx, "file", "reject", "failure", "integrity_mismatch", {
        kind: "fail",
        status: 409,
        reason_code: "integrity_mismatch",
        message: "shared object failed integrity re-verification",
      }, [
        sharedLookupEvent,
        buildEvent(ctx, {
          event: "reuse.integrity_reject",
          object_kind: objectKind,
          identity_fingerprint: fingerprint,
          sharing_scope: plan.sharing_scope,
          source_authority_id: authority.authority_id,
          path: "failure",
          verdict: "reject",
          reason_code: "integrity_mismatch",
          destination: "shared_internal",
          artifact_body_bytes: lookupResult.size_bytes,
          shared_bytes_served: 0,
        }),
      ], fingerprint);
    }
    return decision(ctx, "file", "shared_lookup_hit", "shared", "shared_object_available", {
      kind: "serve_body",
      body: lookupResult.body,
      content_type: "application/octet-stream",
    }, [
      sharedLookupEvent,
      buildEvent(ctx, {
        event: "reuse.shared_serve",
        object_kind: objectKind,
        identity_fingerprint: fingerprint,
        sharing_scope: plan.sharing_scope,
        source_authority_id: authority.authority_id,
        path: "shared",
        verdict: "shared_lookup_hit",
        reason_code: "shared_object_available",
        destination: "shared_internal",
        artifact_body_bytes: lookupResult.size_bytes,
        shared_bytes_served: lookupResult.size_bytes,
      }),
    ], fingerprint);
  }

  // Shared miss → fetch the exact selected file from the authoritative origin
  // only; verify; admit only then. A throwing origin port is bounded to the
  // same truthful unavailable failure.
  const originOutcome = await safeOriginFetch(ports, {
    url: fileUrl,
    method: "GET",
    accept: null,
    tenant_id: ctx.tenant_id,
  });

  if (originOutcome.kind === "denied") {
    return boundedFailure(ctx, authority, objectKind, fingerprint, plan.sharing_scope, sharedLookupEvent, "origin_denied", 502, "origin denied the exact file request");
  }
  if (originOutcome.kind === "unavailable") {
    return boundedFailure(ctx, authority, objectKind, fingerprint, plan.sharing_scope, sharedLookupEvent, "origin_unavailable", 504, "authoritative origin unavailable");
  }

  const response = originOutcome;
  if (response.status === 401 || response.status === 403 || response.status === 407) {
    // T007-PRIV-01: truthful upstream auth failure; never a fallback.
    return decision(ctx, "file", "failure", "failure", "auth_failure", {
      kind: "serve_origin_response",
      status: response.status,
      content_type: response.content_type,
      body: response.body,
    }, [
      sharedLookupEvent,
      buildEvent(ctx, {
        event: "reuse.auth_reject",
        object_kind: objectKind,
        identity_fingerprint: fingerprint,
        sharing_scope: plan.sharing_scope,
        source_authority_id: authority.authority_id,
        path: "failure",
        verdict: "failure",
        reason_code: "auth_failure",
        destination: authorityDestination(authority),
        artifact_body_bytes: null,
        shared_bytes_served: 0,
      }),
    ], fingerprint);
  }
  if (response.status < 200 || response.status > 299) {
    // Truthful relay of the origin's own protocol response; no substitution.
    return decision(ctx, "file", "failure", "failure", "origin_denied", {
      kind: "serve_origin_response",
      status: response.status,
      content_type: response.content_type,
      body: response.body,
    }, [
      sharedLookupEvent,
      buildEvent(ctx, {
        event: "reuse.origin_decision",
        object_kind: objectKind,
        identity_fingerprint: fingerprint,
        sharing_scope: plan.sharing_scope,
        source_authority_id: authority.authority_id,
        path: "failure",
        verdict: "failure",
        reason_code: "origin_denied",
        destination: authorityDestination(authority),
        artifact_body_bytes: null,
        shared_bytes_served: 0,
      }),
    ], fingerprint);
  }
  if (response.body == null) {
    return boundedFailure(ctx, authority, objectKind, fingerprint, plan.sharing_scope, sharedLookupEvent, "origin_unavailable", 504, "origin returned no body for the exact file request");
  }

  // T007-HASH-01: verify before serve/admission.
  if (!verifyBodyHash(response.body, evidence.algorithm, evidence.value)) {
    return decision(ctx, "file", "reject", "failure", "integrity_mismatch", {
      kind: "fail",
      status: 409,
      reason_code: "integrity_mismatch",
      message: "origin body failed integrity verification",
    }, [
      sharedLookupEvent,
      buildEvent(ctx, {
        event: "reuse.integrity_reject",
        object_kind: objectKind,
        identity_fingerprint: fingerprint,
        sharing_scope: plan.sharing_scope,
        source_authority_id: authority.authority_id,
        path: "failure",
        verdict: "reject",
        reason_code: "integrity_mismatch",
        destination: authorityDestination(authority),
        artifact_body_bytes: response.body.byteLength,
        shared_bytes_served: 0,
      }),
    ], fingerprint);
  }

  // T007-MISS-01: atomically admit the verified artifact. Admission is
  // optional (§8.1): a throwing or refusing admission port degrades to a
  // bounded accounting event and never fails the already-verified serve.
  // F-E04: a DEGRADED shared episode (outage throw / structured unavailable)
  // is never cached as healthy — the degraded store receives no admission;
  // only the truthful bypass accounting event is emitted, and the decision
  // surfaces shared_lookup_miss / shared_object_unavailable.
  const admission = lookup.degraded
    ? { admitted: false }
    : await safeSharedAdmission(ports, {
        identity: validation.identity,
        canonical_json: validation.canonical_json,
        identity_fingerprint: fingerprint,
        body: response.body,
        size_bytes: response.body.byteLength,
        sharing_scope: plan.sharing_scope,
        tenant_id: plan.identity_tenant,
      });
  const admissionEvent = buildEvent(ctx, {
    event: "reuse.admission",
    object_kind: objectKind,
    identity_fingerprint: fingerprint,
    sharing_scope: plan.sharing_scope,
    source_authority_id: authority.authority_id,
    path: "origin",
    verdict: admission.admitted ? "origin_only" : "bypass",
    reason_code: admission.admitted ? "no_safe_shared_source" : "shared_object_unavailable",
    destination: admission.admitted ? authorityDestination(authority) : "shared_internal",
    artifact_body_bytes: response.body.byteLength,
    shared_bytes_served: 0,
  });
  const finalVerdict = lookup.degraded ? "shared_lookup_miss" : "origin_only";
  const finalReason = lookup.degraded ? "shared_object_unavailable" : "no_safe_shared_source";
  return decision(ctx, "file", finalVerdict, "origin", finalReason, {
    kind: "serve_origin_response",
    status: response.status,
    content_type: response.content_type ?? "application/octet-stream",
    body: response.body,
  }, [
    sharedLookupEvent,
    buildEvent(ctx, {
      event: "reuse.origin_fetch",
      object_kind: objectKind,
      identity_fingerprint: fingerprint,
      sharing_scope: plan.sharing_scope,
      source_authority_id: authority.authority_id,
      path: "origin",
      verdict: "origin_only",
      reason_code: "no_safe_shared_source",
      destination: authorityDestination(authority),
      artifact_body_bytes: response.body.byteLength,
      shared_bytes_served: 0,
    }),
    admissionEvent,
  ], fingerprint);
}

function rejectSubstitution(
  ctx: PyPiRequestContext,
  authority: RelayPypiAuthorityConfig,
  objectKind: "pypi_wheel" | "pypi_sdist",
  fingerprint: string | null,
  message: string,
): PyPiDecision {
  return decision(ctx, "file", "reject", "failure", "unsafe_source", {
    kind: "fail",
    status: 409,
    reason_code: "unsafe_source",
    message,
  }, [
    buildEvent(ctx, {
      event: "reuse.policy_reject",
      object_kind: objectKind,
      identity_fingerprint: fingerprint,
      sharing_scope: null,
      source_authority_id: authority.authority_id,
      path: "failure",
      verdict: "reject",
      reason_code: "unsafe_source",
      destination: null,
      artifact_body_bytes: null,
      shared_bytes_served: 0,
    }),
  ], fingerprint);
}

function boundedFailure(
  ctx: PyPiRequestContext,
  authority: RelayPypiAuthorityConfig,
  objectKind: "pypi_wheel" | "pypi_sdist",
  fingerprint: string,
  sharingScope: ReuseSharingScope,
  sharedLookupEvent: ReuseTelemetryEventEnvelope,
  reason: Extract<ReuseReason, "origin_denied" | "origin_unavailable">,
  status: number,
  message: string,
): PyPiDecision {
  return decision(ctx, "file", "failure", "failure", reason, { kind: "fail", status, reason_code: reason, message }, [
    sharedLookupEvent,
    buildEvent(ctx, {
      event: "reuse.origin_decision",
      object_kind: objectKind,
      identity_fingerprint: fingerprint,
      sharing_scope: sharingScope,
      source_authority_id: authority.authority_id,
      path: "failure",
      verdict: "failure",
      reason_code: reason,
      destination: authorityDestination(authority),
      artifact_body_bytes: null,
      shared_bytes_served: 0,
    }),
  ], fingerprint);
}

// ---------------------------------------------------------------------------
// Thin HTTP handler adapter
// ---------------------------------------------------------------------------

export interface PyPiRelayDeps {
  config: RelayPypiConfig;
  shared: SharedLookupPort;
  admission: SharedAdmissionPort;
  origin: OriginFetchPort;
}

function headerValue(headers: Record<string, string>, name: string): string | null {
  const direct = headers[name];
  if (direct != null) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

function encodeBody(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/**
 * Thin HTTP adapter over the decision core: resolves the passthrough origin
 * URL, forwards Simple API traffic verbatim (method, path, Accept content
 * negotiation, redirects, file links) and relays core outcomes. Never follows
 * redirects, never substitutes a different file/version/source. Bounded at the
 * boundary: only GET/HEAD are relayed (others get a bounded 405, never a
 * silent GET rewrite), HEAD responses never carry a body, and an unexpected
 * internal error never escapes as an unhandled rejection (bounded truthful
 * failure instead).
 */
export function createPyPiRequestHandler(
  deps: PyPiRelayDeps,
): (request: PyPiRawRequest) => Promise<PyPiHttpResponse> {
  return async (raw: PyPiRawRequest): Promise<PyPiHttpResponse> => {
    try {
      return await respondOnce(deps, raw);
    } catch {
      // Bounded safety net: a defect must not surface as an unhandled
      // rejection. No truthful reuse event can be emitted at this boundary,
      // so the failure is relayed to the caller without fabricated accounting.
      return {
        status: 502,
        content_type: "application/json",
        body: encodeBody(JSON.stringify({ error: "failure", detail: "relay-pypi relay boundary failure" })),
      };
    }
  };
}

async function respondOnce(deps: PyPiRelayDeps, raw: PyPiRawRequest): Promise<PyPiHttpResponse> {
  const ctx: PyPiRequestContext = {
    operation_id: raw.operation_id,
    workload_id: raw.workload_id,
    tenant_id: raw.tenant_id,
    locality: raw.locality,
    method: raw.method,
    url: raw.url,
    authority_id: raw.authority_id,
    headers: raw.headers,
    integrity_evidence: raw.integrity_evidence ?? null,
  };
    const decisionResult = await handlePyPiRequest(ctx, deps.config, {
      shared: deps.shared,
      admission: deps.admission,
      origin: deps.origin,
    });
    const action = decisionResult.action;
    if (action.kind === "serve_body") {
      return { status: 200, content_type: action.content_type, body: action.body };
    }
    if (action.kind === "serve_origin_response") {
      return { status: action.status, content_type: action.content_type, body: action.body };
    }
    if (action.kind === "fail") {
      return {
        status: action.status,
        content_type: "application/json",
        body: encodeBody(JSON.stringify({ error: action.reason_code, detail: action.message })),
      };
    }
    // passthrough_origin
    if (raw.method !== "GET" && raw.method !== "HEAD") {
      // Bounded protocol surface: only GET/HEAD are relayed; nothing else is
      // ever rewritten into a GET (no protocol-rewrite contract).
      return {
        status: 405,
        content_type: "application/json",
        body: encodeBody(JSON.stringify({ error: "method_not_allowed", detail: "only GET and HEAD are relayed" })),
      };
    }
    const authority = deps.config.index_authorities.find((a) => a.authority_id === raw.authority_id);
    if (authority == null) {
      return {
        status: 502,
        content_type: "application/json",
        body: encodeBody(JSON.stringify({ error: "unsafe_source", detail: "unmanaged index authority" })),
      };
    }
    const parsed = parseRequestUrl(raw.url);
    if (parsed == null) {
      return { status: 400, content_type: "application/json", body: encodeBody(JSON.stringify({ error: "unsafe_source", detail: "unparsable request URL" })) };
    }
    let outcome: OriginFetchOutcome;
    try {
      outcome = await deps.origin.fetch({
        url: joinOriginWithPath(authority.canonical_origin, parsed.pathname, parsed.search),
        method: raw.method === "HEAD" ? "HEAD" : "GET",
        accept: headerValue(raw.headers, "accept"),
        tenant_id: raw.tenant_id,
      });
    } catch {
      // §14.2: an origin-side fault degrades to the truthful unavailable
      // failure; it never escapes as an unhandled rejection.
      outcome = { kind: "unavailable" };
    }
    if (outcome.kind === "denied") {
      return { status: 502, content_type: "application/json", body: encodeBody(JSON.stringify({ error: "origin_denied" })) };
    }
    if (outcome.kind === "unavailable") {
      return { status: 504, content_type: "application/json", body: encodeBody(JSON.stringify({ error: "origin_unavailable" })) };
    }
    // HEAD responses never carry a body, regardless of what the origin returned.
    return { status: outcome.status, content_type: outcome.content_type, body: raw.method === "HEAD" ? null : outcome.body };
}

// Re-exported for wiring-time config validation convenience.
export const RELAY_PYPI_CONFIG_VALIDATOR = validateRelayPypiConfig;

/**
 * T-001 Shared reusable-artifact contracts (v0.5 Resource Efficiency, L2 §§4/8/11/12/14).
 *
 * Pure, versioned contracts and predicates only: typed reusable-artifact identity
 * (ecosystem / object kind / source authority / integrity evidence / sharing scope
 * / tenant binding), bounded reuse verdict/reason semantics and the telemetry
 * accounting event envelope. This module deliberately has no filesystem, Storage,
 * catalog, Network, HTTP, resolver, adapter, worker or control-plane I/O — those
 * concerns are owned by T-002..T-007; T-008 owns aggregation over these events.
 *
 * Authority invariants encoded here (Frozen L2):
 * - source authority and integrity stay separate; content equality is never
 *   source/authorization equality (§4.1, §11.4);
 * - digest equality alone never grants cross-scope authorization (§11.4);
 * - `shared_public` requires explicit public-source eligibility, never inferred
 *   from bytes (§4.3 rule 4);
 * - `tenant_private` requires a tenant binding that participates in canonical
 *   identity (§4.1, §4.3 rule 1);
 * - credentials, signed-token/query material and auth headers are never part of
 *   a durable identity or telemetry payload (§4.3 rule 5, §11.2, §12.2);
 * - mutable references (OCI tags, version ranges, dist tags) are not immutable
 *   identities (§4.2, §8.2);
 * - unavailable measurements stay nullable with `measurement_quality`; missing
 *   measurement is never coerced to zero (§12.2, §12.3).
 */
import { z } from "zod";
import { IdSchema, TimestampSchema, sha256Hex, stableStringify } from "./common.ts";
import { OciDigestSchema } from "./runtime.ts";

export const RESOURCE_REUSE_CONTRACT_VERSION = "0.5.0-resource-reuse-r1" as const;

// ---------------------------------------------------------------------------
// Bounded vocabularies
// ---------------------------------------------------------------------------

export const ReuseEcosystemSchema = z.enum(["oci", "npm", "pypi"]);
export type ReuseEcosystem = z.infer<typeof ReuseEcosystemSchema>;

/** Bounded protocol object kinds for this contract (T-001 does not broaden ecosystems). */
export const ReuseObjectKindSchema = z.enum([
  "oci_manifest",
  "oci_blob",
  "buildkit_cache_record",
  "npm_tarball",
  "pypi_wheel",
  "pypi_sdist",
]);
export type ReuseObjectKind = z.infer<typeof ReuseObjectKindSchema>;

const ECOSYSTEM_OBJECT_KINDS: Record<ReuseEcosystem, readonly ReuseObjectKind[]> = {
  oci: ["oci_manifest", "oci_blob", "buildkit_cache_record"],
  npm: ["npm_tarball"],
  pypi: ["pypi_wheel", "pypi_sdist"],
};

export const ReuseSharingScopeSchema = z.enum(["shared_public", "tenant_private", "local_ephemeral"]);
export type ReuseSharingScope = z.infer<typeof ReuseSharingScopeSchema>;

export const ReuseAuthorizationClassSchema = z.enum(["public", "tenant_private"]);
export type ReuseAuthorizationClass = z.infer<typeof ReuseAuthorizationClassSchema>;

export const ReuseIntegrityEvidenceKindSchema = z.enum([
  "digest",
  "lock_integrity",
  "index_hash",
  "verified_body_hash",
]);
export type ReuseIntegrityEvidenceKind = z.infer<typeof ReuseIntegrityEvidenceKindSchema>;

export const ReuseIntegrityAlgorithmSchema = z.enum(["sha256", "sha512"]);
export type ReuseIntegrityAlgorithm = z.infer<typeof ReuseIntegrityAlgorithmSchema>;

export const MeasurementQualitySchema = z.enum(["exact", "observed", "estimated", "not_measured"]);
export type MeasurementQuality = z.infer<typeof MeasurementQualitySchema>;

/** §12.2 path = native | shared | origin | bypass | failure. */
export const ReusePathSchema = z.enum(["native", "shared", "origin", "bypass", "failure"]);
export type ReusePath = z.infer<typeof ReusePathSchema>;

const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, "must be lowercase sha256 hex");
const ReuseByteCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** Accounting deltas may legitimately be negative (e.g. bytes reclaimed by eviction). */
const ReuseByteDeltaSchema = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);

// ---------------------------------------------------------------------------
// Source authority and integrity (§4.1) — intentionally separate families
// ---------------------------------------------------------------------------

const AuthorityIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "authority id must be a bounded configured identifier");

export const ReuseSourceAuthoritySchema = z
  .object({
    /** Stable configured source id (sanitized; never a credential or URL). */
    authority_id: AuthorityIdSchema,
    /** Sanitized canonical registry/index/repository authority (no userinfo/query/fragment). */
    canonical_origin: z.string().min(1).max(2048),
    /** Explicit authorization class; public eligibility is policy, never inferred. */
    authorization_class: ReuseAuthorizationClassSchema,
  })
  .strict();
export type ReuseSourceAuthority = z.infer<typeof ReuseSourceAuthoritySchema>;

export const ReuseIntegritySchema = z
  .object({
    algorithm: ReuseIntegrityAlgorithmSchema,
    /** Lowercase hex digest of the artifact body, length bound to the algorithm. */
    value: z.string().min(1).max(128),
    /** Independent evidence class the expected value came from (§11.3). */
    evidence_kind: ReuseIntegrityEvidenceKindSchema,
  })
  .strict();
export type ReuseIntegrity = z.infer<typeof ReuseIntegritySchema>;

// ---------------------------------------------------------------------------
// Protocol identities (§4.2) — discriminated per ecosystem, never flattened
// ---------------------------------------------------------------------------

const OciMediaTypeSchema = z.string().min(1).max(255).regex(/^[A-Za-z0-9./+-]+$/, "must be a bounded media type");

const BuildKitNamespaceSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/, "must be a bounded BuildKit backend namespace");
const CacheRecordIdSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/, "must be a backend-defined cache record id");

/** BuildKit cache identity stays a distinct object kind and is never RuntimeRevision authority. */
export const OciReusableProtocolIdentitySchema = z.discriminatedUnion("object_kind", [
  z
    .object({
      object_kind: z.literal("oci_manifest"),
      digest: OciDigestSchema,
      media_type: OciMediaTypeSchema.optional(),
    })
    .strict(),
  z
    .object({
      object_kind: z.literal("oci_blob"),
      digest: OciDigestSchema,
      media_type: OciMediaTypeSchema.optional(),
    })
    .strict(),
  z
    .object({
      object_kind: z.literal("buildkit_cache_record"),
      backend_namespace: BuildKitNamespaceSchema,
      cache_record_id: CacheRecordIdSchema,
    })
    .strict(),
]);
export type OciReusableProtocolIdentity = z.infer<typeof OciReusableProtocolIdentitySchema>;

const NpmPackageNameSchema = z
  .string()
  .min(1)
  .max(214)
  .regex(/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/, "must be a lowercase npm package name");
const NpmExactVersionSchema = z
  .string()
  .min(5)
  .max(64)
  .regex(
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/,
    "must be an exact resolved semver version",
  );
const TarballUrlSchema = z.string().min(1).max(2048);

export const NpmReusableProtocolIdentitySchema = z
  .object({
    object_kind: z.literal("npm_tarball"),
    package_name: NpmPackageNameSchema,
    package_version: NpmExactVersionSchema,
    /** Exact resolved tarball identity as resolver evidence; must stay inside the declared authority. */
    resolved_tarball_url: TarballUrlSchema,
  })
  .strict();
export type NpmReusableProtocolIdentity = z.infer<typeof NpmReusableProtocolIdentitySchema>;

const PypiProjectSchema = z
  .string()
  .min(1)
  .max(214)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/, "project must already be PEP 503 normalized");
const PypiExactVersionSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?(?:\+[A-Za-z0-9.]+)?$/,
    "must be an exact resolved PEP 440 version",
  );
const WheelFilenameSchema = z.string().min(5).max(255);
const SdistFilenameSchema = z.string().min(8).max(255);
const FileUrlSchema = z.string().min(1).max(2048);

export const PypiReusableProtocolIdentitySchema = z.discriminatedUnion("object_kind", [
  z
    .object({
      object_kind: z.literal("pypi_wheel"),
      project: PypiProjectSchema,
      package_version: PypiExactVersionSchema,
      distribution_filename: WheelFilenameSchema,
      resolved_file_url: FileUrlSchema.optional(),
    })
    .strict(),
  z
    .object({
      object_kind: z.literal("pypi_sdist"),
      project: PypiProjectSchema,
      package_version: PypiExactVersionSchema,
      distribution_filename: SdistFilenameSchema,
      resolved_file_url: FileUrlSchema.optional(),
    })
    .strict(),
]);
export type PypiReusableProtocolIdentity = z.infer<typeof PypiReusableProtocolIdentitySchema>;

export const ReuseProtocolIdentitySchema = z.discriminatedUnion("object_kind", [
  ...OciReusableProtocolIdentitySchema.options,
  NpmReusableProtocolIdentitySchema,
  ...PypiReusableProtocolIdentitySchema.options,
]);
export type ReuseProtocolIdentity = z.infer<typeof ReuseProtocolIdentitySchema>;

// ---------------------------------------------------------------------------
// Reusable artifact identity (§4.1)
// ---------------------------------------------------------------------------

export const ReusableArtifactIdentitySchema = z
  .object({
    contract_version: z.literal(RESOURCE_REUSE_CONTRACT_VERSION),
    ecosystem: ReuseEcosystemSchema,
    object_kind: ReuseObjectKindSchema,
    source_authority: ReuseSourceAuthoritySchema,
    protocol_identity: ReuseProtocolIdentitySchema,
    integrity: ReuseIntegritySchema,
    sharing_scope: ReuseSharingScopeSchema,
    /** Required non-empty exactly for tenant_private; participates in canonical identity. */
    tenant_id: IdSchema.nullish(),
    media_type: OciMediaTypeSchema.nullish(),
    size_bytes: ReuseByteCountSchema.nullish(),
  })
  .strict();
export type ReusableArtifactIdentity = z.infer<typeof ReusableArtifactIdentitySchema>;

declare const validatedReusableArtifactIdentityBrand: unique symbol;
/** Opaque proof that semantic validation (not just structural parsing) succeeded. */
export type ValidatedReusableArtifactIdentity = ReusableArtifactIdentity & {
  readonly [validatedReusableArtifactIdentityBrand]: true;
};

export const ReusableArtifactIdentityRejectionCodeSchema = z.enum([
  "invalid_schema",
  "unsupported_ecosystem_or_object_kind",
  "ecosystem_protocol_mismatch",
  "unsafe_source_authority",
  "missing_or_untrusted_integrity",
  "mutable_reference_not_immutable_identity",
  "tenant_required",
  "public_scope_not_authorized",
  "invalid_measurement",
]);
export type ReusableArtifactIdentityRejectionCode = z.infer<typeof ReusableArtifactIdentityRejectionCodeSchema>;

export type ReusableArtifactIdentityValidation =
  | { ok: true; identity: ValidatedReusableArtifactIdentity; canonical_json: string; fingerprint: string }
  | { ok: false; code: ReusableArtifactIdentityRejectionCode; reason: string };

function identityRejected(code: ReusableArtifactIdentityRejectionCode, reason: string): ReusableArtifactIdentityValidation {
  return { ok: false, code, reason };
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function expectedHexLength(algorithm: ReuseIntegrityAlgorithm): number {
  switch (algorithm) {
    case "sha256":
      return 64;
    case "sha512":
      return 128;
  }
}

function isHexOfLength(value: string, length: number): boolean {
  return value.length === length && /^[0-9a-f]+$/.test(value);
}

/**
 * Durable source authorities are sanitized canonical origins: http(s) only, no
 * userinfo, no query string, no fragment (§11.2 — signed-token/query material is
 * not durable identity). Secrets are rejected, never silently stripped.
 */
function unsafeAuthorityOriginProblem(origin: string): string | null {
  if (!/^https?:\/\//.test(origin)) return "canonical origin must be an http(s) URL";
  if (/[\s\u0000-\u001f\u007f]/.test(origin)) return "canonical origin must not contain whitespace or control characters";
  const withoutScheme = origin.slice(origin.indexOf("://") + 3);
  const authorityEnd = withoutScheme.search(/[/?#]/);
  const authorityPart = authorityEnd === -1 ? withoutScheme : withoutScheme.slice(0, authorityEnd);
  if (authorityPart.includes("@")) return "canonical origin must not carry userinfo credentials";
  if (origin.includes("?")) return "canonical origin must not carry query material (signed-token style)";
  if (origin.includes("#")) return "canonical origin must not carry fragment material";
  return null;
}

function urlOrigin(url: string): string | null {
  const schemeMatch = /^(https?:\/\/)([^/?#]*)/.exec(url);
  return schemeMatch == null ? null : (schemeMatch[1] ?? "") + (schemeMatch[2] ?? "");
}

function unsafeUrlProblem(url: string): string | null {
  if (/[\s\u0000-\u001f\u007f]/.test(url)) return "URL must not contain whitespace or control characters";
  const schemeIndex = url.indexOf("://");
  if (schemeIndex === -1 || !/^https?:\/\//.test(url)) return "URL must be an http(s) URL";
  const afterScheme = url.slice(schemeIndex + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authorityPart = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (authorityPart.includes("@")) return "URL must not carry userinfo credentials";
  if (url.includes("?")) return "URL must not carry query material (signed-token style)";
  if (url.includes("#")) return "URL must not carry fragment material";
  return null;
}

const MUTABLE_VERSION_MARKER = /[*^~<>|=,!\s]|\b(?:x|X|latest|next|canary)\b/;
const NPM_EXACT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const PYPI_EXACT_VERSION = /^\d+(?:\.\d+)*(?:(?:a|b|rc)\d+)?(?:\.post\d+)?(?:\.dev\d+)?(?:\+[A-Za-z0-9.]+)?$/;

function exactVersionProblem(
  raw: unknown,
  exact: RegExp,
  label: string,
): { code: "invalid_schema" | "mutable_reference_not_immutable_identity"; reason: string } | null {
  if (typeof raw !== "string") return { code: "invalid_schema", reason: `${label} must be a string` };
  if (exact.test(raw)) return null;
  if (MUTABLE_VERSION_MARKER.test(raw)) {
    return {
      code: "mutable_reference_not_immutable_identity",
      reason: `${label} is a mutable range/tag reference, not an exact resolved version`,
    };
  }
  return { code: "invalid_schema", reason: `${label} is not an exact resolved version` };
}

function wheelFilenameProblem(filename: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.whl$/.test(filename)) return "wheel filename must be a bounded distribution filename";
  if (filename.split("-").length < 5) return "wheel filename must follow {dist}-{version}-{python}-{abi}-{platform}.whl";
  return null;
}

function sdistFilenameProblem(filename: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$/.test(filename)) return "sdist filename must be a bounded .tar.gz distribution filename";
  if (filename.split("-").length < 2) return "sdist filename must follow {dist}-{version}.tar.gz";
  return null;
}

/**
 * Validate the complete typed identity before producing a canonical form.
 * Deterministic, fail-closed rejection precedence; there is no repair, source
 * guessing or credential stripping. Canonicalization/fingerprint are available
 * only on the branded validated identity.
 */
export function validateReusableArtifactIdentity(input: unknown): ReusableArtifactIdentityValidation {
  const raw = recordOf(input);
  if (raw == null) return identityRejected("invalid_schema", "identity must be an object");
  if (raw.contract_version !== RESOURCE_REUSE_CONTRACT_VERSION) {
    return identityRejected("invalid_schema", "unsupported resource-reuse contract version");
  }

  // 1. Bounded ecosystem / object kind vocabulary.
  const ecosystemParse = ReuseEcosystemSchema.safeParse(raw.ecosystem);
  if (!ecosystemParse.success) {
    return identityRejected("unsupported_ecosystem_or_object_kind", "unsupported reuse ecosystem");
  }
  const objectKindParse = ReuseObjectKindSchema.safeParse(raw.object_kind);
  if (!objectKindParse.success) {
    return identityRejected("unsupported_ecosystem_or_object_kind", "unsupported reuse object kind");
  }
  const ecosystem = ecosystemParse.data;
  const objectKind = objectKindParse.data;
  const kindSet = ECOSYSTEM_OBJECT_KINDS[ecosystem];
  if (!kindSet.includes(objectKind)) {
    return identityRejected(
      "ecosystem_protocol_mismatch",
      `object kind ${objectKind} does not belong to ecosystem ${ecosystem}`,
    );
  }

  // 2. Source authority safety (present-but-bad rejects as unsafe; absent falls through to schema).
  const rawAuthority = recordOf(raw.source_authority);
  if (rawAuthority != null) {
    const authorityId = rawAuthority.authority_id;
    if (typeof authorityId !== "string" || !AuthorityIdSchema.safeParse(authorityId).success) {
      return identityRejected("unsafe_source_authority", "source authority id must be a bounded configured identifier");
    }
    const canonicalOrigin = rawAuthority.canonical_origin;
    if (typeof canonicalOrigin !== "string" || canonicalOrigin.length === 0) {
      return identityRejected("unsafe_source_authority", "source authority must carry a canonical origin");
    }
    const originProblem = unsafeAuthorityOriginProblem(canonicalOrigin);
    if (originProblem != null) return identityRejected("unsafe_source_authority", originProblem);
    const authorizationClass = rawAuthority.authorization_class;
    if (authorizationClass !== "public" && authorizationClass !== "tenant_private") {
      return identityRejected("unsafe_source_authority", "source authority authorization class must be explicit");
    }
  }

  // 3. Integrity evidence presence and trustworthiness.
  const rawIntegrity = recordOf(raw.integrity);
  if (rawIntegrity == null) {
    return identityRejected(
      "missing_or_untrusted_integrity",
      "reusable immutable identity requires integrity evidence; name/version/filename/digest equality alone is insufficient",
    );
  }
  const evidenceKind = rawIntegrity.evidence_kind;
  if (
    evidenceKind !== "digest" &&
    evidenceKind !== "lock_integrity" &&
    evidenceKind !== "index_hash" &&
    evidenceKind !== "verified_body_hash"
  ) {
    return identityRejected("missing_or_untrusted_integrity", "integrity evidence kind is not a trusted bounded class");
  }
  const algorithm = rawIntegrity.algorithm;
  if (algorithm !== "sha256" && algorithm !== "sha512") {
    return identityRejected("missing_or_untrusted_integrity", "integrity algorithm must be a supported bounded algorithm");
  }
  const integrityValue = rawIntegrity.value;
  if (typeof integrityValue !== "string" || !isHexOfLength(integrityValue, expectedHexLength(algorithm))) {
    return identityRejected("missing_or_untrusted_integrity", "integrity value must be lowercase hex matching the algorithm");
  }

  // 4. Mutable references are never immutable identities (§4.2, §8.2).
  const rawProtocol = recordOf(raw.protocol_identity);
  if (rawProtocol != null) {
    if (objectKind === "oci_manifest" || objectKind === "oci_blob") {
      if (rawProtocol.tag !== undefined) {
        return identityRejected(
          "mutable_reference_not_immutable_identity",
          "an OCI tag is mutable and can never form the reusable immutable identity; resolve it to a digest first",
        );
      }
    }
    if (objectKind === "npm_tarball") {
      const versionProblem = exactVersionProblem(rawProtocol.package_version, NPM_EXACT_VERSION, "npm package version");
      if (versionProblem != null) return identityRejected(versionProblem.code, versionProblem.reason);
      if (typeof rawProtocol.resolved_tarball_url === "string") {
        const urlProblem = unsafeUrlProblem(rawProtocol.resolved_tarball_url);
        if (urlProblem != null) return identityRejected("unsafe_source_authority", urlProblem);
      }
    }
    if (objectKind === "pypi_wheel" || objectKind === "pypi_sdist") {
      const versionProblem = exactVersionProblem(rawProtocol.package_version, PYPI_EXACT_VERSION, "PyPI package version");
      if (versionProblem != null) return identityRejected(versionProblem.code, versionProblem.reason);
      const rawFilename = rawProtocol.distribution_filename;
      if (typeof rawFilename === "string") {
        const filenameProblem = objectKind === "pypi_wheel" ? wheelFilenameProblem(rawFilename) : sdistFilenameProblem(rawFilename);
        if (filenameProblem != null) return identityRejected("invalid_schema", filenameProblem);
      }
      if (typeof rawProtocol.resolved_file_url === "string") {
        const urlProblem = unsafeUrlProblem(rawProtocol.resolved_file_url);
        if (urlProblem != null) return identityRejected("unsafe_source_authority", urlProblem);
      }
    }
  }

  // 5. Measurements fail closed (never fabricate or coerce).
  if (raw.size_bytes !== undefined && raw.size_bytes !== null) {
    const size = raw.size_bytes;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      return identityRejected("invalid_measurement", "size_bytes must be a non-negative safe integer when present");
    }
  }

  // 6. Remaining structural rules (strict schema, bounded fields).
  const parsed = ReusableArtifactIdentitySchema.safeParse(input);
  if (!parsed.success) {
    return identityRejected("invalid_schema", parsed.error.issues[0]?.message ?? "invalid reusable artifact identity");
  }
  const identity = parsed.data;

  // 7. Scope/tenant binding (§4.1, §4.3).
  if (identity.sharing_scope === "tenant_private" && (identity.tenant_id == null || identity.tenant_id.length === 0)) {
    return identityRejected("tenant_required", "tenant_private identity requires a non-empty tenant binding");
  }
  if (identity.sharing_scope === "shared_public" && identity.tenant_id != null) {
    return identityRejected(
      "public_scope_not_authorized",
      "shared_public identity must not carry a tenant binding; public eligibility is explicit source policy",
    );
  }
  if (identity.sharing_scope === "shared_public" && identity.source_authority.authorization_class !== "public") {
    return identityRejected(
      "public_scope_not_authorized",
      "shared_public requires explicit public-source eligibility; digest equality never grants it",
    );
  }

  // 8. Protocol identity must agree with the declared ecosystem/object kind.
  if (identity.protocol_identity.object_kind !== identity.object_kind) {
    return identityRejected(
      "ecosystem_protocol_mismatch",
      `protocol identity ${identity.protocol_identity.object_kind} does not match declared object kind ${identity.object_kind}`,
    );
  }

  // 9. Resolver-evidence URLs must stay inside the declared source authority (§8.3).
  const expectedOrigin = urlOrigin(identity.source_authority.canonical_origin);
  if (identity.protocol_identity.object_kind === "npm_tarball") {
    const urlOriginValue = urlOrigin(identity.protocol_identity.resolved_tarball_url);
    if (urlOriginValue == null || urlOriginValue !== expectedOrigin) {
      return identityRejected(
        "unsafe_source_authority",
        "resolved tarball URL must belong to the configured registry authority",
      );
    }
  }
  if (
    (identity.protocol_identity.object_kind === "pypi_wheel" || identity.protocol_identity.object_kind === "pypi_sdist") &&
    identity.protocol_identity.resolved_file_url != null
  ) {
    const urlOriginValue = urlOrigin(identity.protocol_identity.resolved_file_url);
    if (urlOriginValue == null || urlOriginValue !== expectedOrigin) {
      return identityRejected("unsafe_source_authority", "resolved file URL must belong to the configured index authority");
    }
  }

  const validated = identity as ValidatedReusableArtifactIdentity;
  const canonical_json = canonicalReusableArtifactIdentity(validated);
  return { ok: true, identity: validated, canonical_json, fingerprint: reusableArtifactIdentityFingerprint(validated) };
}

/**
 * Canonical JSON of a validated identity. Source authority, sharing scope,
 * tenant binding, protocol identity and integrity all survive canonicalization;
 * property insertion order does not matter (sorted-key stable stringify).
 */
export function canonicalReusableArtifactIdentity(identity: ValidatedReusableArtifactIdentity): string {
  return stableStringify({
    contract_version: identity.contract_version,
    ecosystem: identity.ecosystem,
    object_kind: identity.object_kind,
    source_authority: {
      authority_id: identity.source_authority.authority_id,
      canonical_origin: identity.source_authority.canonical_origin,
      authorization_class: identity.source_authority.authorization_class,
    },
    protocol_identity: identity.protocol_identity,
    integrity: {
      algorithm: identity.integrity.algorithm,
      value: identity.integrity.value,
      evidence_kind: identity.integrity.evidence_kind,
    },
    sharing_scope: identity.sharing_scope,
    tenant_id: identity.tenant_id ?? null,
    media_type: identity.media_type ?? null,
    size_bytes: identity.size_bytes ?? null,
  });
}

/** Non-secret canonical fingerprint (§12.2 identity_fingerprint). */
export function reusableArtifactIdentityFingerprint(identity: ValidatedReusableArtifactIdentity): string {
  return sha256Hex(canonicalReusableArtifactIdentity(identity));
}

// ---------------------------------------------------------------------------
// Reuse verdict / reason (§8) — closed decision vocabulary
// ---------------------------------------------------------------------------

export const ReuseVerdictSchema = z.enum([
  "native_hit",
  "shared_lookup_hit",
  "shared_lookup_miss",
  "origin_only",
  "bypass",
  "reject",
  "failure",
]);
export type ReuseVerdict = z.infer<typeof ReuseVerdictSchema>;

export const ReuseReasonSchema = z.enum([
  "native_hit",
  "shared_object_available",
  "shared_object_missing",
  "shared_object_unavailable",
  "reuse_policy_not_eligible",
  "reuse_disabled",
  "no_safe_shared_source",
  "budget_not_permitted",
  "mutable_reference_requires_resolution",
  "integrity_mismatch",
  "scope_not_authorized",
  "unsafe_source",
  "origin_denied",
  "origin_unavailable",
  "auth_failure",
  "resolution_failed",
]);
export type ReuseReason = z.infer<typeof ReuseReasonSchema>;

/** Closed verdict→reason map; no verdict may invent a reason outside its set. */
export const REUSE_VERDICT_REASONS: Record<ReuseVerdict, readonly ReuseReason[]> = {
  native_hit: ["native_hit"],
  shared_lookup_hit: ["shared_object_available"],
  shared_lookup_miss: ["shared_object_missing", "shared_object_unavailable"],
  origin_only: [
    "reuse_policy_not_eligible",
    "no_safe_shared_source",
    "budget_not_permitted",
    "mutable_reference_requires_resolution",
  ],
  bypass: ["reuse_disabled", "shared_object_unavailable"],
  reject: ["integrity_mismatch", "scope_not_authorized", "unsafe_source"],
  failure: ["origin_denied", "origin_unavailable", "auth_failure", "resolution_failed"],
};

export function isReuseVerdictReasonAllowed(verdict: ReuseVerdict, reason: ReuseReason): boolean {
  return REUSE_VERDICT_REASONS[verdict].includes(reason);
}

export const ReuseDecisionSchema = z
  .object({
    verdict: ReuseVerdictSchema,
    path: ReusePathSchema,
    /** Null allowed only outside reject/failure; rejections must state their bounded reason. */
    reason_code: ReuseReasonSchema.nullable(),
  })
  .strict()
  .superRefine((decision, ctx) => {
    if (decision.reason_code == null) {
      if (decision.verdict === "reject" || decision.verdict === "failure") {
        ctx.addIssue({ code: "custom", message: `${decision.verdict} must carry a bounded reason_code` });
      }
      return;
    }
    if (!isReuseVerdictReasonAllowed(decision.verdict, decision.reason_code)) {
      ctx.addIssue({
        code: "custom",
        message: `reason_code ${decision.reason_code} is not allowed for verdict ${decision.verdict}`,
      });
    }
  });
export type ReuseDecision = z.infer<typeof ReuseDecisionSchema>;

// ---------------------------------------------------------------------------
// Telemetry / accounting event envelope (§12)
// ---------------------------------------------------------------------------

/** Exactly the Frozen L2 §12.1 event family. */
export const ReuseTelemetryEventTypeSchema = z.enum([
  "reuse.requested",
  "reuse.native_observed",
  "reuse.resolution_required",
  "reuse.shared_lookup",
  "reuse.shared_serve",
  "reuse.shared_miss",
  "reuse.origin_decision",
  "reuse.origin_fetch",
  "reuse.admission",
  "reuse.bypass",
  "reuse.integrity_reject",
  "reuse.auth_reject",
  "reuse.policy_reject",
  "reuse.evict",
  "reuse.refetch_after_eviction",
  "reuse.storage_snapshot",
]);
export type ReuseTelemetryEventType = z.infer<typeof ReuseTelemetryEventTypeSchema>;

export const ReuseEvictionReasonSchema = z.enum([
  "storage_quota",
  "storage_pressure",
  "ttl_expired",
  "manual_policy",
  "tenant_policy",
]);
export type ReuseEvictionReason = z.infer<typeof ReuseEvictionReasonSchema>;

export const ReuseNetworkDestinationCategorySchema = z.enum([
  "public_origin",
  "tenant_private_origin",
  "shared_internal",
]);
export type ReuseNetworkDestinationCategory = z.infer<typeof ReuseNetworkDestinationCategorySchema>;

export const ReuseBudgetVerdictSchema = z.enum(["within_budget", "budget_exceeded", "not_evaluated"]);
export type ReuseBudgetVerdict = z.infer<typeof ReuseBudgetVerdictSchema>;

/**
 * Bounded, credential-free accounting envelope (§12.2 safe fields). There is no
 * arbitrary metadata record, raw-body field or auth-header escape hatch; identity
 * fields are nullable so scope-wide events (snapshot/evict) stay truthful without
 * fabricating an artifact identity.
 */
export const ReuseTelemetryEventEnvelopeSchema = z
  .object({
    contract_version: z.literal(RESOURCE_REUSE_CONTRACT_VERSION),
    event: ReuseTelemetryEventTypeSchema,
    timestamp: TimestampSchema,
    operation_id: IdSchema,
    workload_id: IdSchema.nullable(),
    tenant_id: IdSchema.nullable(),
    ecosystem: ReuseEcosystemSchema.nullable(),
    object_kind: ReuseObjectKindSchema.nullable(),
    identity_fingerprint: Sha256HexSchema.nullable(),
    source_authority_id: IdSchema.nullable(),
    sharing_scope: ReuseSharingScopeSchema.nullable(),
    locality: z
      .object({
        node_id: IdSchema,
        agent_incarnation_id: IdSchema.nullish(),
      })
      .strict()
      .nullish(),
    path: ReusePathSchema,
    verdict: ReuseVerdictSchema,
    reason_code: ReuseReasonSchema.nullish(),
    eviction_reason: ReuseEvictionReasonSchema.nullish(),
    metadata_control_bytes: ReuseByteCountSchema,
    artifact_body_bytes: ReuseByteCountSchema.nullable(),
    shared_bytes_served: ReuseByteCountSchema,
    native_local_bytes_observed: ReuseByteCountSchema.nullable(),
    physical_retained_delta_bytes: ReuseByteDeltaSchema.nullable(),
    current_measured_physical_bytes: ReuseByteCountSchema.nullable(),
    network_destination_category: ReuseNetworkDestinationCategorySchema.nullish(),
    budget_verdict: ReuseBudgetVerdictSchema.nullish(),
    measurement_quality: MeasurementQualitySchema,
  })
  .strict();
export type ReuseTelemetryEventEnvelope = z.infer<typeof ReuseTelemetryEventEnvelopeSchema>;

const ENVELOPE_NONNEGATIVE_BYTE_FIELDS = [
  "metadata_control_bytes",
  "artifact_body_bytes",
  "shared_bytes_served",
  "native_local_bytes_observed",
  "current_measured_physical_bytes",
] as const;

export const ReuseTelemetryEventEnvelopeRejectionCodeSchema = z.enum(["invalid_schema", "invalid_measurement"]);
export type ReuseTelemetryEventEnvelopeRejectionCode = z.infer<typeof ReuseTelemetryEventEnvelopeRejectionCodeSchema>;

export type ReuseTelemetryEventEnvelopeValidation =
  | { ok: true; envelope: ReuseTelemetryEventEnvelope }
  | { ok: false; code: ReuseTelemetryEventEnvelopeRejectionCode; reason: string };

/** Envelope validation: byte-accounting fields fail closed on fabricated measurements. */
export function validateReuseTelemetryEventEnvelope(input: unknown): ReuseTelemetryEventEnvelopeValidation {
  const raw = recordOf(input);
  if (raw == null) return { ok: false, code: "invalid_schema", reason: "envelope must be an object" };
  const byteFields: readonly (typeof ENVELOPE_NONNEGATIVE_BYTE_FIELDS)[number][] = ENVELOPE_NONNEGATIVE_BYTE_FIELDS;
  for (const field of byteFields) {
    const value = raw[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      return {
        ok: false,
        code: "invalid_measurement",
        reason: `${field} must be a non-negative safe integer or null (unavailable measurement is never coerced to zero)`,
      };
    }
  }
  const delta = raw.physical_retained_delta_bytes;
  if (delta !== undefined && delta !== null && (typeof delta !== "number" || !Number.isSafeInteger(delta))) {
    return {
      ok: false,
      code: "invalid_measurement",
      reason: "physical_retained_delta_bytes must be a safe integer or null",
    };
  }
  const parsed = ReuseTelemetryEventEnvelopeSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, code: "invalid_schema", reason: parsed.error.issues[0]?.message ?? "invalid telemetry envelope" };
  }
  return { ok: true, envelope: parsed.data };
}

/**
 * T-005 OCI / BuildKit delegation seam — configuration (Execution Pack
 * #173-comment-5974867318 §2, rebind 49ec9f0).
 *
 * Pure config shape + fail-closed normalizer: no I/O, no environment reads, no
 * secret material. T-010 owns the control-plane wiring that produces this
 * value; the seam only consumes the normalized result. Anything the normalizer
 * cannot positively recognize normalizes to the safe default (disabled, null
 * endpoint, private cache, origin fallback unauthorized).
 */

/** Sanitized origin source authority (T-001 ReuseSourceAuthority shape). */
export interface ReuseOciSeamOriginAuthority {
  /** Stable configured source id; sanitized, never a credential or URL. */
  authority_id: string;
  /** Sanitized canonical registry authority: http(s), no userinfo/query/fragment. */
  canonical_origin: string;
  /** Explicit authorization class; public eligibility is policy, never inferred. */
  authorization_class: "public" | "tenant_private";
}

export interface ReuseOciSeamConfig {
  /** Master switch; anything but literal true normalizes to disabled (fail closed). */
  readonly enabled: boolean;
  /** Bounded configured shared endpoint id; null/empty means no shared lookups. */
  readonly sharedEndpointId: string | null;
  /** Origin source authority scoping shared reuse; null disables shared reuse. */
  readonly originAuthority: ReuseOciSeamOriginAuthority | null;
  /** Tenant binding used when the authority is tenant-scoped and the request carries none. */
  readonly tenantId: string | null;
  /**
   * Explicit policy flag for BuildKit external cache sharing. ABSENT/FALSE =>
   * the external cache namespace stays tenant_private (T005-BUID-02).
   */
  readonly buildkitPublicCacheAllowed: boolean;
  /**
   * Fallback authorization: after a shared miss/outage the authorized origin may
   * be fetched at the policy layer. The Network input must permit the fetch
   * independently; the seam never grants network permission itself.
   */
  readonly originFallbackAuthorized: boolean;
}

/** The v0.4-equivalent config: seam fully disabled, no reuse surface at all. */
export const REUSE_OCI_SEAM_DISABLED: ReuseOciSeamConfig = {
  enabled: false,
  sharedEndpointId: null,
  originAuthority: null,
  tenantId: null,
  buildkitPublicCacheAllowed: false,
  originFallbackAuthorized: false,
};

const ENDPOINT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AUTHORITY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TENANT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Same durability grammar as the T-001 contract: sanitized http(s) origin only. */
function safeCanonicalOrigin(origin: string): boolean {
  if (origin.length === 0 || origin.length > 2048) return false;
  if (!/^https?:\/\//.test(origin)) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(origin)) return false;
  const withoutScheme = origin.slice(origin.indexOf("://") + 3);
  const authorityEnd = withoutScheme.search(/[/?#]/);
  const authorityPart = authorityEnd === -1 ? withoutScheme : withoutScheme.slice(0, authorityEnd);
  if (authorityPart.includes("@")) return false;
  if (origin.includes("?") || origin.includes("#")) return false;
  return true;
}

function normalizeOriginAuthority(input: unknown): ReuseOciSeamOriginAuthority | null {
  if (typeof input !== "object" || input === null) return null;
  const raw = input as Record<string, unknown>;
  if (typeof raw.authority_id !== "string" || !AUTHORITY_ID.test(raw.authority_id)) return null;
  if (typeof raw.canonical_origin !== "string" || !safeCanonicalOrigin(raw.canonical_origin)) return null;
  if (raw.authorization_class !== "public" && raw.authorization_class !== "tenant_private") return null;
  return {
    authority_id: raw.authority_id,
    canonical_origin: raw.canonical_origin,
    authorization_class: raw.authorization_class,
  };
}

/**
 * Fail-closed normalization. Unknown shapes collapse to safe defaults; there is
 * no repair, no guessing and no credential material anywhere in the input.
 */
export function normalizeReuseOciSeamConfig(input: Partial<ReuseOciSeamConfig> | null | undefined): ReuseOciSeamConfig {
  const raw = (input ?? {}) as Partial<ReuseOciSeamConfig>;
  return {
    enabled: raw.enabled === true,
    sharedEndpointId: typeof raw.sharedEndpointId === "string" && ENDPOINT_ID.test(raw.sharedEndpointId)
      ? raw.sharedEndpointId
      : null,
    originAuthority: normalizeOriginAuthority(raw.originAuthority),
    tenantId: typeof raw.tenantId === "string" && TENANT_ID.test(raw.tenantId) ? raw.tenantId : null,
    buildkitPublicCacheAllowed: raw.buildkitPublicCacheAllowed === true,
    originFallbackAuthorized: raw.originFallbackAuthorized === true,
  };
}

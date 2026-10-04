/**
 * T-007 PyPI relay adapter configuration — strict, bounded, hand-rolled
 * validation (Frozen L2 §7; Execution Pack #175-comment-5974872544).
 *
 * Zero new external dependencies policy: node builtins plus `@ecf/contracts`
 * only. Strictness is therefore enforced by an explicit closed-key validator
 * (same fail-closed style as the hand-rolled checks inside
 * `@ecf/contracts` resource-reuse) instead of a schema library dependency.
 *
 * An index authority is a configured upstream PyPI-compatible index the relay
 * fronts. `admission_scope` is the scope policy for that authority:
 * - "shared_public"  — artifacts verified against trusted evidence from this
 *   public authority may be admitted to shared_public (never tenant-scoped);
 * - "tenant_private" — artifacts may only be admitted into the requesting
 *   tenant's private namespace;
 * - "none"           — proxy-only; never admitted.
 */

export type RelayPypiAuthorizationClass = "public" | "tenant_private";

export type RelayPypiAdmissionScope = "shared_public" | "tenant_private" | "none";

export interface RelayPypiAuthorityConfig {
  /** Stable configured source id (sanitized; never a credential or URL). */
  authority_id: string;
  /**
   * Sanitized canonical http(s) origin of the index/file authority
   * (no userinfo, no query, no fragment).
   */
  canonical_origin: string;
  authorization_class: RelayPypiAuthorizationClass;
  admission_scope: RelayPypiAdmissionScope;
}

export interface RelayPypiConfig {
  /**
   * When false the adapter is v0.4-equivalent protocol passthrough: every
   * request is forwarded to the authoritative origin untouched and no shared
   * lookup, verification or admission happens.
   */
  enabled: boolean;
  index_authorities: RelayPypiAuthorityConfig[];
}

export type RelayPypiConfigValidation =
  | { ok: true; config: RelayPypiConfig }
  | { ok: false; reason: string };

const AUTHORITY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const MAX_AUTHORITIES = 16;

const AUTHORIZATION_CLASSES: readonly RelayPypiAuthorizationClass[] = ["public", "tenant_private"];
const ADMISSION_SCOPES: readonly RelayPypiAdmissionScope[] = ["shared_public", "tenant_private", "none"];

/** Same canonical-origin safety rules as the shared source-authority contract. */
function unsafeAuthorityOriginProblem(origin: string): string | null {
  if (typeof origin !== "string" || origin.length === 0 || origin.length > 2048) {
    return "canonical_origin must be a bounded http(s) URL string";
  }
  if (!/^https?:\/\//.test(origin)) return "canonical_origin must be an http(s) URL";
  if (/[\s\u0000-\u001f\u007f]/.test(origin)) {
    return "canonical_origin must not contain whitespace or control characters";
  }
  const withoutScheme = origin.slice(origin.indexOf("://") + 3);
  const authorityEnd = withoutScheme.search(/[/?#]/);
  const authorityPart = authorityEnd === -1 ? withoutScheme : withoutScheme.slice(0, authorityEnd);
  if (authorityPart.includes("@")) return "canonical_origin must not carry userinfo credentials";
  if (origin.includes("?")) return "canonical_origin must not carry query material (signed-token style)";
  if (origin.includes("#")) return "canonical_origin must not carry fragment material";
  return null;
}

function strictRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Strictly validate a relay-pypi configuration. Unknown keys, bad types,
 * unsafe canonical origins, duplicate authority ids and scope-policy
 * inconsistencies all fail closed with a bounded reason.
 */
export function validateRelayPypiConfig(input: unknown): RelayPypiConfigValidation {
  const raw = strictRecord(input);
  if (raw == null) return { ok: false, reason: "relay-pypi config must be an object" };
  const allowedKeys = ["enabled", "index_authorities"] as const;
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.includes(key as (typeof allowedKeys)[number])) {
      return { ok: false, reason: `unknown relay-pypi config key: ${key}` };
    }
  }
  if (typeof raw.enabled !== "boolean") {
    return { ok: false, reason: "enabled must be a boolean" };
  }
  if (!Array.isArray(raw.index_authorities)) {
    return { ok: false, reason: "index_authorities must be an array" };
  }
  if (raw.index_authorities.length > MAX_AUTHORITIES) {
    return { ok: false, reason: `index_authorities must hold at most ${MAX_AUTHORITIES} authorities` };
  }
  const seen = new Set<string>();
  const authorities: RelayPypiAuthorityConfig[] = [];
  for (const entry of raw.index_authorities) {
    const authority = strictRecord(entry);
    if (authority == null) return { ok: false, reason: "each index authority must be an object" };
    const authorityKeys = ["authority_id", "canonical_origin", "authorization_class", "admission_scope"] as const;
    for (const key of Object.keys(authority)) {
      if (!authorityKeys.includes(key as (typeof authorityKeys)[number])) {
        return { ok: false, reason: `unknown index authority key: ${key}` };
      }
    }
    const authorityId = authority.authority_id;
    if (typeof authorityId !== "string" || !AUTHORITY_ID_PATTERN.test(authorityId) || authorityId.length > 128) {
      return { ok: false, reason: "authority_id must be a bounded configured identifier" };
    }
    if (seen.has(authorityId)) {
      return { ok: false, reason: `duplicate index authority id: ${authorityId}` };
    }
    seen.add(authorityId);
    const canonicalOrigin = authority.canonical_origin;
    if (typeof canonicalOrigin !== "string") {
      return { ok: false, reason: `${authorityId}: canonical_origin must be a string` };
    }
    const originProblem = unsafeAuthorityOriginProblem(canonicalOrigin);
    if (originProblem != null) return { ok: false, reason: `${authorityId}: ${originProblem}` };
    const authorizationClass = authority.authorization_class;
    if (!AUTHORIZATION_CLASSES.includes(authorizationClass as RelayPypiAuthorizationClass)) {
      return { ok: false, reason: `${authorityId}: authorization_class must be public or tenant_private` };
    }
    const admissionScope = authority.admission_scope;
    if (!ADMISSION_SCOPES.includes(admissionScope as RelayPypiAdmissionScope)) {
      return { ok: false, reason: `${authorityId}: admission_scope must be shared_public, tenant_private or none` };
    }
    if (admissionScope === "shared_public" && authorizationClass !== "public") {
      return {
        ok: false,
        reason: `${authorityId}: shared_public admission requires a public authorization class`,
      };
    }
    authorities.push({
      authority_id: authorityId,
      canonical_origin: authority.canonical_origin as string,
      authorization_class: authorizationClass as RelayPypiAuthorizationClass,
      admission_scope: admissionScope as RelayPypiAdmissionScope,
    });
  }
  return { ok: true, config: { enabled: raw.enabled, index_authorities: authorities } };
}

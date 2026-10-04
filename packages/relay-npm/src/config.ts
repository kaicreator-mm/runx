/**
 * T-006 npm-compatible relay adapter configuration (v0.5, Frozen L2 §6/§8/§14).
 *
 * Strict, bounded, fail-closed configuration for the npm relay. Validation is
 * hand-rolled on purpose: the pack forbids a direct zod dependency in this
 * package (contracts re-exports cover everything else we need), and strict
 * unknown-key rejection is expressed here exactly like the contract's own
 * record-based validation does.
 *
 * The relay fronts the registry endpoint package managers are pointed at
 * (`NPM_CONFIG_REGISTRY`, see network/gateway-config.ts — read-only context).
 * npm/pnpm/yarn remain resolver/store authority: this config never carries
 * version rewrite rules, and nothing here authorizes editing packument bodies.
 * Credentials never appear in configuration (§4.3 rule 5, §11.2): authorities
 * are sanitized canonical origins without userinfo, query or fragment.
 */

export const RELAY_NPM_CONFIG_VERSION = "0.5.0-npm-relay-r1" as const;

/** Mirrors the bounded configured-identifier rule from T-001 source authorities. */
const AUTHORITY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const ID_PATTERN = /^.{1,128}$/;

/** Authorization class vocabulary owned by T-001 contracts (`ReuseAuthorizationClass`). */
const AUTHORIZATION_CLASSES: readonly string[] = ["public", "tenant_private"];

export interface NpmRegistryAuthorityConfig {
  /** Stable configured source id (sanitized; never a credential or URL). */
  authority_id: string;
  /** Sanitized canonical registry origin: http(s), no userinfo/query/fragment. */
  canonical_origin: string;
  /** Explicit authorization class; public eligibility is policy, never inferred. */
  authorization_class: "public" | "tenant_private";
}

export interface NpmRelayScopePolicyConfig {
  /** Admission of public-authority artifacts into shared_public scope. */
  admit_shared_public: boolean;
  /** Admission of tenant artifacts into tenant_private scope. */
  admit_tenant_private: boolean;
}

export interface RelayNpmConfig {
  contract_version: typeof RELAY_NPM_CONFIG_VERSION;
  /** Disabled => byte-preserving passthrough (v0.4-equivalent), no reuse flow. */
  enabled: boolean;
  /** Authority the fronted registry endpoint maps to by default. */
  default_authority_id: string;
  /** Configured registry authorities, keyed by sanitized authority id. */
  authorities: Record<string, NpmRegistryAuthorityConfig>;
  /** Scope policy: which sharing scopes this relay may admit into. */
  scope_policy: NpmRelayScopePolicyConfig;
  /** Shared immutable store endpoint (T-002 wiring); null => proxy-only mode. */
  shared_store_endpoint_id: string | null;
  /** Equivalence-set reference consumed by aggregation (T-008+); opaque here. */
  equivalence_set_ref: string | null;
}

export type RelayNpmConfigParse =
  | { ok: true; config: RelayNpmConfig }
  | { ok: false; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max;
}

/** Same authority-safety rules as T-001: http(s) only, no secrets in the URL. */
export function canonicalOriginProblem(origin: unknown): string | null {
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
  if (!authorityPart.includes(".")) return "canonical_origin must carry a registry host";
  return null;
}

/** Scheme + host (+optional port), lowercased; null when the URL is not http(s). */
export function urlOriginOf(url: string): string | null {
  const match = /^(https?:\/\/[^/?#]+)/.exec(url);
  return match?.[0] ?? null;
}

const AUTHORITY_KEYS: readonly string[] = ["authority_id", "canonical_origin", "authorization_class"];
const CONFIG_KEYS: readonly string[] = [
  "contract_version",
  "enabled",
  "default_authority_id",
  "authorities",
  "scope_policy",
  "shared_store_endpoint_id",
  "equivalence_set_ref",
];
const SCOPE_POLICY_KEYS: readonly string[] = ["admit_shared_public", "admit_tenant_private"];

function parseAuthority(id: unknown, value: unknown): NpmRegistryAuthorityConfig | string {
  if (!isPlainObject(value)) return "each authority entry must be an object";
  for (const key of Object.keys(value)) {
    if (!AUTHORITY_KEYS.includes(key)) return `authority has unknown key "${key}"`;
  }
  const authorityId = value.authority_id;
  if (typeof authorityId !== "string" || !AUTHORITY_ID_PATTERN.test(authorityId) || authorityId.length > 128) {
    return "authority_id must be a bounded configured identifier";
  }
  if (authorityId !== id) return "authority_id must match its map key";
  const originProblem = canonicalOriginProblem(value.canonical_origin);
  if (originProblem != null) return `authority ${authorityId}: ${originProblem}`;
  const authorizationClass = value.authorization_class;
  if (typeof authorizationClass !== "string" || !AUTHORIZATION_CLASSES.includes(authorizationClass)) {
    return `authority ${authorityId}: authorization_class must be explicit ("public" | "tenant_private")`;
  }
  return {
    authority_id: authorityId,
    canonical_origin: value.canonical_origin as string,
    authorization_class: authorizationClass as "public" | "tenant_private",
  };
}

/**
 * Strict, fail-closed config parse: unknown keys reject, every authority is
 * validated, and the default authority must exist. There is no repair,
 * coercion or credential stripping — bad config refuses to start.
 */
export function parseRelayNpmConfig(input: unknown): RelayNpmConfigParse {
  if (!isPlainObject(input)) return { ok: false, reason: "config must be an object" };
  for (const key of Object.keys(input)) {
    if (!CONFIG_KEYS.includes(key)) return { ok: false, reason: `unknown config key "${key}"` };
  }
  if (input.contract_version !== RELAY_NPM_CONFIG_VERSION) {
    return { ok: false, reason: `contract_version must be ${RELAY_NPM_CONFIG_VERSION}` };
  }
  if (typeof input.enabled !== "boolean") return { ok: false, reason: "enabled must be a boolean" };

  const rawAuthorities = input.authorities;
  if (!isPlainObject(rawAuthorities) || Object.keys(rawAuthorities).length === 0) {
    return { ok: false, reason: "authorities must be a non-empty map of registry authorities" };
  }
  const authorities: Record<string, NpmRegistryAuthorityConfig> = {};
  for (const [id, value] of Object.entries(rawAuthorities)) {
    const parsed = parseAuthority(id, value);
    if (typeof parsed === "string") return { ok: false, reason: parsed };
    authorities[id] = parsed;
  }

  const defaultAuthorityId = input.default_authority_id;
  if (typeof defaultAuthorityId !== "string" || !(defaultAuthorityId in authorities)) {
    return { ok: false, reason: "default_authority_id must name a configured authority" };
  }

  const rawScopePolicy = input.scope_policy;
  if (!isPlainObject(rawScopePolicy)) return { ok: false, reason: "scope_policy must be an object" };
  for (const key of Object.keys(rawScopePolicy)) {
    if (!SCOPE_POLICY_KEYS.includes(key)) return { ok: false, reason: `scope_policy has unknown key "${key}"` };
  }
  if (typeof rawScopePolicy.admit_shared_public !== "boolean" || typeof rawScopePolicy.admit_tenant_private !== "boolean") {
    return { ok: false, reason: "scope_policy flags must be booleans" };
  }

  for (const key of ["shared_store_endpoint_id", "equivalence_set_ref"] as const) {
    const value = input[key];
    if (value !== null && !isBoundedString(value, 1, 128)) {
      return { ok: false, reason: `${key} must be null or a bounded identifier` };
    }
    if (typeof value === "string" && !ID_PATTERN.test(value)) {
      return { ok: false, reason: `${key} must be null or a bounded identifier` };
    }
  }

  return {
    ok: true,
    config: {
      contract_version: RELAY_NPM_CONFIG_VERSION,
      enabled: input.enabled,
      default_authority_id: defaultAuthorityId,
      authorities,
      scope_policy: {
        admit_shared_public: rawScopePolicy.admit_shared_public,
        admit_tenant_private: rawScopePolicy.admit_tenant_private,
      },
      shared_store_endpoint_id: input.shared_store_endpoint_id as string | null,
      equivalence_set_ref: input.equivalence_set_ref as string | null,
    },
  };
}

/** The authority the fronted registry endpoint maps to by default. */
export function defaultNpmAuthority(config: RelayNpmConfig): NpmRegistryAuthorityConfig | null {
  return config.authorities[config.default_authority_id] ?? null;
}

/** Find the configured authority whose canonical origin owns the given URL. */
export function authorityForUrlOrigin(
  config: RelayNpmConfig,
  url: string,
): NpmRegistryAuthorityConfig | null {
  const origin = urlOriginOf(url);
  if (origin == null) return null;
  for (const authority of Object.values(config.authorities)) {
    if (urlOriginOf(authority.canonical_origin) === origin) return authority;
  }
  return null;
}

/** Sharing scope an authority admits into; tenant_private requires a tenant binding. */
export function scopeForAuthority(
  config: RelayNpmConfig,
  authority: NpmRegistryAuthorityConfig,
  tenantId: string | null,
): { sharing_scope: "shared_public" | "tenant_private"; tenant_id: string | null } | null {
  if (authority.authorization_class === "public") return { sharing_scope: "shared_public", tenant_id: null };
  if (tenantId == null || tenantId.length === 0) return null;
  return { sharing_scope: "tenant_private", tenant_id: tenantId };
}

/** Admission eligibility is explicit policy; lookups stay allowed either way. */
export function admissionEligible(config: RelayNpmConfig, sharingScope: "shared_public" | "tenant_private"): boolean {
  return sharingScope === "shared_public" ? config.scope_policy.admit_shared_public : config.scope_policy.admit_tenant_private;
}

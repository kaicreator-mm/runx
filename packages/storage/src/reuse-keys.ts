/**
 * T-003 reuse-key layout (Frozen L2 §4.4).
 *
 * Every physical key of the shared reuse store is versioned, typed-identity
 * derived and lives under the dedicated `reuse/` namespace:
 *
 *   shared_public : reuse/v1/public/{ecosystem}/{alg}/{digest}
 *   tenant_private: reuse/v1/tenants/{tenant}/{source-authority-id}/{ecosystem}/{alg}/{digest}
 *   staging       : reuse/v1/staging/{staging-token}          (never servable)
 *
 * Keys are derived ONLY from T-001 validated identities
 * (ValidatedReusableArtifactIdentity); `local_ephemeral` identities are
 * per-worker and are refused here. The physical key is a content address, never
 * an authorization decision: serving goes through ReuseObjectStore's scoped
 * lookup, which re-validates the typed identity and checks scope+tenant before
 * any byte is revealed (§11.4 — digest/key equality is never entitlement).
 *
 * All reuse namespaces sit strictly under `reuse/`; durable Product namespaces
 * (jobs/…, evidence/…, artifact/…, caches/…) are structurally unreachable by
 * the store's list/delete/eviction surfaces (T003-NS-01 / T003-DURABLE-01).
 */
import type { ValidatedReusableArtifactIdentity } from "@ecf/contracts";
import { EcfError } from "@ecf/contracts";
import { assertSafePathPart } from "./keys.ts";

export const REUSE_ROOT_PREFIX = "reuse/";
export const REUSE_V1_PREFIX = "reuse/v1/";
export const REUSE_V1_PUBLIC_PREFIX = "reuse/v1/public/";
export const REUSE_V1_TENANTS_PREFIX = "reuse/v1/tenants/";
export const REUSE_V1_STAGING_PREFIX = "reuse/v1/staging/";

const ECOSYSTEM_SEGMENTS = new Set(["oci", "npm", "pypi"]);
const ALGORITHM_SEGMENT_LENGTHS: Record<string, number> = { sha256: 64, sha512: 128 };

/** Parsed shape of a servable reuse body key. */
export interface ReuseBodyKeyParts {
  kind: "public" | "tenant";
  tenantId: string | null;
  authorityId: string | null;
  ecosystem: string;
  algorithm: string;
  digest: string;
}

/** Parsed shape of a staging key (transient, never servable). */
export interface ReuseStagingKeyParts {
  kind: "staging";
  stagingId: string;
}

export type ReuseKeyParts = ReuseBodyKeyParts | ReuseStagingKeyParts;

/** True when the key belongs to the dedicated reuse/ namespace at all. */
export function isReuseKey(key: string): boolean {
  return typeof key === "string" && key.startsWith(REUSE_ROOT_PREFIX);
}

/**
 * Physical key for a validated reusable-artifact identity (§4.4). Throws
 * EcfError("validation") for local_ephemeral identities and for identities
 * whose tenant/authority segments are not safe path parts (defense in depth —
 * T-001 already bounds them).
 */
export function reuseKeyForIdentity(identity: ValidatedReusableArtifactIdentity): string {
  if (identity.sharing_scope !== "shared_public" && identity.sharing_scope !== "tenant_private") {
    throw new EcfError(
      "validation",
      `scope ${identity.sharing_scope} is never admitted to the shared reuse store (local_ephemeral is per-worker)`,
    );
  }
  const ecosystem = identity.ecosystem;
  const algorithm = identity.integrity.algorithm;
  const digest = identity.integrity.value;
  if (!ECOSYSTEM_SEGMENTS.has(ecosystem)) {
    throw new EcfError("validation", `unknown reuse ecosystem segment: ${ecosystem}`);
  }
  const digestLength = ALGORITHM_SEGMENT_LENGTHS[algorithm];
  if (digestLength === undefined || !/^[0-9a-f]+$/.test(digest) || digest.length !== digestLength) {
    throw new EcfError(
      "validation",
      `integrity value is not lowercase ${algorithm} hex and cannot form a physical key`,
    );
  }
  if (identity.sharing_scope === "shared_public") {
    return `${REUSE_V1_PUBLIC_PREFIX}${ecosystem}/${algorithm}/${digest}`;
  }
  const tenantId = identity.tenant_id ?? "";
  assertSafePathPart(tenantId, "tenant id");
  assertSafePathPart(identity.source_authority.authority_id, "source authority id");
  return `${REUSE_V1_TENANTS_PREFIX}${tenantId}/${identity.source_authority.authority_id}/${ecosystem}/${algorithm}/${digest}`;
}

/**
 * Parse a reuse key into its typed parts; null for anything that is not a
 * well-formed reuse/v1 key (never guess — unknown keys are not reuse objects).
 */
export function parseReuseKey(key: string): ReuseKeyParts | null {
  if (typeof key !== "string" || !key.startsWith(REUSE_V1_PREFIX)) return null;
  const rest = key.slice(REUSE_V1_PREFIX.length);

  if (rest.startsWith("staging/")) {
    const stagingId = rest.slice("staging/".length);
    if (stagingId.length === 0 || stagingId.includes("/")) return null;
    return { kind: "staging", stagingId };
  }

  const isPublic = rest.startsWith("public/");
  const isTenant = rest.startsWith("tenants/");
  if (!isPublic && !isTenant) return null;
  const segments = rest.slice((isPublic ? "public/" : "tenants/").length).split("/");
  const expectedSegments = isPublic ? 3 : 5;
  if (segments.length !== expectedSegments) return null;

  let tenantId: string | null = null;
  let authorityId: string | null = null;
  let index = 0;
  if (isTenant) {
    tenantId = segments[0] ?? null;
    authorityId = segments[1] ?? null;
    if (tenantId == null || tenantId.length === 0 || authorityId == null || authorityId.length === 0) {
      return null;
    }
    index = 2;
  }
  const ecosystem = segments[index] ?? "";
  const algorithm = segments[index + 1] ?? "";
  const digest = segments[index + 2] ?? "";
  if (!ECOSYSTEM_SEGMENTS.has(ecosystem)) return null;
  const digestLength = ALGORITHM_SEGMENT_LENGTHS[algorithm];
  if (digestLength === undefined) return null;
  if (!/^[0-9a-f]+$/.test(digest) || digest.length !== digestLength) return null;
  return { kind: isPublic ? "public" : "tenant", tenantId, authorityId, ecosystem, algorithm, digest };
}

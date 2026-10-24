/**
 * CacheManager — tenant-scoped caching on any StorageBackend (P8, §9.1).
 *
 * P8: public *immutable* data (OCI layers, verifiable public packages, trusted
 * mirrors) may be shared across tenants under caches/shared/; writable/private
 * derived data (build caches) MUST stay under per-tenant prefixes
 * caches/tenants/{tenant}/. The shared_public guard below enforces that at the API
 * boundary: writes to the shared scope require an explicit immutable flag and
 * a sha256-shaped content hash (verifiable identity), otherwise they are
 * rejected as an attempt to put writable/private data in the shared cache.
 *
 * Key layout is contracts' cacheKey(scope, tenant, name, hash), so every
 * package addresses cache entries identically.
 */
import type { CacheScope, StorageBackend, StorageObjectMeta, Timestamp } from "@ecf/contracts";
import { cacheKey, EcfError } from "@ecf/contracts";
import { assertSafeKey, assertSafePathPart, isSha256Hex } from "./keys.ts";

export interface CachePutOptions {
  /** REQUIRED true for shared_public writes (P8 immutability declaration). */
  immutable?: boolean;
  contentType?: string;
}

export interface CacheStats {
  prefix: string;
  count: number;
  keys: string[];
}

export interface CacheEvictResult {
  scanned: number;
  deleted: number;
  skipped: number;
  failed: number;
}

const SHARED_PREFIX = "caches/shared/";
const CACHE_ROOT_PREFIX = "caches/";

export class CacheManager {
  readonly backend: StorageBackend;

  constructor(backend: StorageBackend) {
    this.backend = backend;
  }

  /** The canonical cache key for an entry (contracts cacheKey). */
  key(scope: CacheScope, tenant: string, name: string, hash: string): string {
    this.validateIdentity(scope, tenant, name, hash);
    return cacheKey(scope, tenant, name, hash);
  }

  /** Cache read; undefined on miss. */
  async get(
    scope: CacheScope,
    tenant: string,
    name: string,
    hash: string,
  ): Promise<Uint8Array | undefined> {
    return this.backend.getBytes(this.key(scope, tenant, name, hash));
  }

  /**
   * Cache write. shared_public requires opts.immutable === true AND a sha256
   * hex hash (P8); tenant scope is private and has no such guard.
   */
  async put(
    scope: CacheScope,
    tenant: string,
    name: string,
    hash: string,
    bytes: Uint8Array | AsyncIterable<Uint8Array>,
    options?: CachePutOptions,
  ): Promise<StorageObjectMeta> {
    if (scope === "shared_public" && (options?.immutable !== true || !isSha256Hex(hash))) {
      throw new EcfError("validation", "writable/private data must not go to the shared cache (P8)", {
        immutable: options?.immutable ?? false,
        sha256_hash: isSha256Hex(hash),
      });
    }
    const key = this.key(scope, tenant, name, hash);
    return this.backend.put(key, bytes, options?.contentType ?? "application/octet-stream");
  }

  /** Best-effort cache stats via list (no per-object requests). */
  async stats(prefix?: string): Promise<CacheStats> {
    const effective = prefix ?? CACHE_ROOT_PREFIX;
    assertSafeKey(effective, { allowEmpty: true });
    const keys = await this.backend.list(effective);
    return { prefix: effective, count: keys.length, keys };
  }

  /**
   * Best-effort eviction of cache entries last modified before `cutoff`,
   * restricted to the explicitly requested scope (T06 F-G01).
   *
   * There is no all-tenant wildcard: scope is REQUIRED.
   *   - scope "tenant": `tenant` is required and the sweep is limited to
   *     caches/tenants/{tenant}/ — evicting one tenant can never erase other
   *     tenants.
   *   - scope "shared_public": only caches/shared/ (the shared immutable
   *     namespace) is touched, and only because the caller asked for it
   *     explicitly; a `tenant` argument is rejected to keep call sites honest.
   *
   * Uses head().last_modified where available: exact on fs/mem; on OSS it
   * costs one HEAD per key and reflects server mtime, so results are
   * approximate — treat as GC pressure relief, never as a correctness gate.
   * Per-key failures are counted, not thrown.
   */
  async evictOlderThan(cutoff: Timestamp, scope: CacheScope, tenant?: string): Promise<CacheEvictResult> {
    const cutoffMs = Date.parse(cutoff);
    if (Number.isNaN(cutoffMs)) {
      throw new EcfError("validation", `invalid cutoff timestamp: ${cutoff}`);
    }
    if (scope !== "tenant" && scope !== "shared_public") {
      throw new EcfError(
        "validation",
        `eviction requires an explicit scope ("tenant" or "shared_public"), got ${JSON.stringify(scope)}`,
      );
    }
    if (scope === "shared_public" && tenant !== undefined) {
      throw new EcfError(
        "validation",
        "shared_public eviction is tenant-less; pass no tenant (shared immutable entries are touched only when explicitly requested)",
      );
    }
    let prefix: string;
    if (scope === "tenant") {
      assertSafePathPart(tenant ?? "", "tenant");
      prefix = `caches/tenants/${tenant}/`;
    } else {
      prefix = SHARED_PREFIX;
    }
    const keys = await this.backend.list(prefix);
    const result: CacheEvictResult = { scanned: keys.length, deleted: 0, skipped: 0, failed: 0 };
    for (const key of keys) {
      try {
        const meta = await this.backend.head(key);
        const lastModified = meta?.last_modified;
        if (lastModified !== undefined && Date.parse(lastModified) < cutoffMs) {
          await this.backend.delete(key);
          result.deleted += 1;
        } else {
          result.skipped += 1;
        }
      } catch {
        result.failed += 1;
      }
    }
    return result;
  }

  private validateIdentity(scope: CacheScope, tenant: string, name: string, hash: string): void {
    if (scope === "tenant") assertSafePathPart(tenant, "tenant");
    else assertSafePathPart(tenant === "" ? "shared" : tenant, "tenant");
    // Names may nest ("npm/left-pad") but never traverse.
    assertSafeKey(name);
    assertSafeKey(hash);
  }
}

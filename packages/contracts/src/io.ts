/**
 * Storage domain contracts (§9) + artifact/IO shapes.
 *
 * P7: machines are disposable; job inputs, artifacts, caches and evidence live
 * in an independent persistent layer. P8: public immutable data may be shared
 * across tenants; private derived data (writable build cache) must not be.
 */
import { z } from "zod";
import { TimestampSchema } from "./common.ts";
import { NetworkUsageSchema } from "./network.ts";

/** "oss://bucket/key", "fs:///abs/path", "mem://name" */
export const StorageRefSchema = z.string().regex(/^(oss|fs|mem):\/\/.+$/, "expected oss://, fs:// or mem:// ref");
export type StorageRef = z.infer<typeof StorageRefSchema>;

export function parseStorageRef(ref: string): { scheme: "oss" | "fs" | "mem"; bucket: string; key: string } {
  const m = /^(oss|fs|mem):\/\/([^/]*)\/?(.*)$/s.exec(ref);
  if (!m) throw new Error(`invalid storage ref: ${ref}`);
  const scheme = m[1] as "oss" | "fs" | "mem";
  if (scheme === "oss") return { scheme, bucket: m[2] ?? "", key: m[3] ?? "" };
  return { scheme, bucket: "", key: ref.slice(scheme.length + 3) };
}

/** §7.1 storage block. */
export const StorageRefsSchema = z.object({
  source_ref: StorageRefSchema.nullish(),
  cache_ref: StorageRefSchema.nullish(),
  artifact_ref: StorageRefSchema.nullish(),
});
export type StorageRefs = z.infer<typeof StorageRefsSchema>;

export const ArtifactKindSchema = z.enum(["source", "input", "artifact", "log", "cache", "evidence"]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const ArtifactRefSchema = z.object({
  id: z.string(),
  job_id: z.string().nullish(),
  kind: ArtifactKindSchema,
  uri: StorageRefSchema,
  size_bytes: z.number().int().nonnegative().nullish(),
  sha256: z.string().nullish(),
  content_type: z.string().nullish(),
  created_at: TimestampSchema,
});
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

/**
 * Cache scoping (P8): tenant caches are private; shared_public is only for
 * immutable verifiable data (OCI layers, public packages, trusted mirrors).
 */
export const CacheScopeSchema = z.enum(["tenant", "shared_public"]);
export type CacheScope = z.infer<typeof CacheScopeSchema>;

export function cacheKey(scope: CacheScope, tenant: string, name: string, hash: string): string {
  // Tenants live under caches/tenants/… so a tenant literally named "shared"
  // can never collide with the shared_public namespace (P8 isolation).
  return scope === "shared_public"
    ? `caches/shared/${name}/${hash}`
    : `caches/tenants/${tenant}/${name}/${hash}`;
}

// ---------------------------------------------------------------------------
// Backend interface (§M4: OSS, local cache, artifacts, signed short-lived access)
// ---------------------------------------------------------------------------

export interface StorageObjectMeta {
  size_bytes: number;
  etag?: string;
  sha256?: string;
  last_modified?: string;
  content_type?: string;
}

export interface StorageBackend {
  readonly scheme: "oss" | "fs" | "mem";
  put(key: string, data: Uint8Array | AsyncIterable<Uint8Array>, contentType?: string): Promise<StorageObjectMeta>;
  /** Returns undefined when the key does not exist. */
  getBytes(key: string): Promise<Uint8Array | undefined>;
  head(key: string): Promise<StorageObjectMeta | undefined>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
  /**
   * Task-scoped, short-lived signed access (§16.3). Returns undefined when
   * the backend cannot sign (e.g. local fs in dev).
   */
  getSignedUrl(key: string, ttlSeconds: number, mode: "read" | "write"): Promise<string | undefined>;
}

/** Short-lived credentials handed to a worker for task-scoped storage access (§16.3). */
export const StorageCredentialsSchema = z.object({
  backend: z.enum(["oss", "fs", "mem"]),
  access_key_id: z.string().nullish(),
  access_key_secret: z.string().nullish(),
  security_token: z.string().nullish(),
  bucket: z.string().nullish(),
  region: z.string().nullish(),
  /** Internal endpoint preferred (§10.3). */
  endpoint: z.string().nullish(),
  /** Worker may only touch keys under this prefix. */
  key_prefix: z.string(),
  expires_at: TimestampSchema,
});
export type StorageCredentials = z.infer<typeof StorageCredentialsSchema>;

export { NetworkUsageSchema };

/**
 * OssBackend — Aliyun OSS StorageBackend (§9.1, M4).
 *
 * §10.3 internal-first: when `internal: true` and only a region is given, the
 * endpoint is constructed as `oss-<region>-internal.aliyuncs.com` (http inside
 * the VPC unless secure:true), which is exactly the form ali-oss itself would
 * derive — we construct it explicitly so endpoint selection is deterministic
 * and testable. Public endpoints use https by default.
 *
 * §16.3: getSignedUrl produces short-lived pre-signed GET (read) / PUT (write)
 * URLs via client.signatureUrl({expires: ttlSeconds, method}).
 *
 * ali-oss (which ships no TypeScript types in 6.23) is isolated behind the
 * structural OssClientLike interface below; tests inject a mock clientFactory
 * and never touch the network (CONVENTIONS rule 7).
 */
import OSS from "ali-oss";
import type { StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import { EcfError } from "@ecf/contracts";
import { collectBytes, sha256Bytes } from "./bytes.ts";
import { assertSafeKey } from "./keys.ts";
import { toIsoUtc } from "./time.ts";

// ---------------------------------------------------------------------------
// Structural client interface — only what this package actually uses.
// ---------------------------------------------------------------------------

export interface OssRes {
  status: number;
  headers: Record<string, string | string[] | undefined>;
}

export interface OssPutResult {
  name: string;
  url: string;
  res: OssRes;
}

export interface OssGetResult {
  content: Buffer | Uint8Array;
  res: OssRes;
}

export interface OssHeadResult {
  status: number;
  /** x-oss-meta-* user metadata (keys lowercased by ali-oss), null when none. */
  meta?: Record<string, string> | null;
  res: OssRes;
}

export interface OssDeleteResult {
  res: OssRes;
}

export interface OssListObject {
  name: string;
  url?: string;
  lastModified?: string;
  etag?: string;
  type?: string;
  size?: number;
  storageClass?: string;
}

export interface OssListV2Query {
  prefix?: string;
  delimiter?: string;
  "max-keys"?: number;
  "continuation-token"?: string;
  startAfter?: string;
}

export interface OssListV2Result {
  objects?: OssListObject[] | null;
  prefixes?: string[] | null;
  isTruncated?: boolean;
  keyCount?: number;
  continuationToken?: string | null;
  nextContinuationToken?: string | null;
  res?: OssRes;
}

export interface OssPutOptions {
  mime?: string;
  /** Stored as x-oss-meta-* headers. */
  meta?: Record<string, string>;
  headers?: Record<string, string>;
  timeout?: number;
}

export interface OssSignatureUrlOptions {
  /** Relative TTL in seconds (ali-oss adds it to the current time). */
  expires?: number;
  method?: "GET" | "PUT" | "POST" | "DELETE";
  process?: string;
  response?: Record<string, unknown>;
}

/** Minimal structural type of the ali-oss client used by OssBackend. */
export interface OssClientLike {
  put(name: string, data: Buffer, options?: OssPutOptions): Promise<OssPutResult>;
  get(name: string): Promise<OssGetResult>;
  head(name: string): Promise<OssHeadResult>;
  delete(name: string): Promise<OssDeleteResult>;
  listV2(query: OssListV2Query, options?: unknown): Promise<OssListV2Result>;
  signatureUrl(name: string, options?: OssSignatureUrlOptions): string;
}

// ---------------------------------------------------------------------------
// Config + endpoint construction
// ---------------------------------------------------------------------------

export interface OssCredentials {
  accessKeyId: string;
  accessKeySecret: string;
  /** STS security token for task-scoped credentials (§16.3). */
  stsToken?: string;
  /** Alias accepted for convenience; stsToken wins when both are set. */
  securityToken?: string;
}

export interface OssBackendConfig {
  bucket: string;
  /** e.g. "cn-hangzhou" or already-prefixed "oss-cn-hangzhou". */
  region?: string;
  /** Explicit endpoint; wins over region-derived endpoints. */
  endpoint?: string;
  /** §10.3 internal-first: use the OSS internal endpoint inside the VPC. */
  internal?: boolean;
  /** Force https (public default) / http (internal default). */
  secure?: boolean;
  credentials: OssCredentials;
  /** Injectable client factory — tests pass mocks (no network). */
  clientFactory?: OssClientFactory;
  timeout?: number;
}

/** Options handed to the client factory; mirrors `new OSS({...})` args. */
export type OssClientOptions = {
  bucket: string;
  region?: string;
  endpoint?: string;
  internal?: boolean;
  secure?: boolean;
  accessKeyId: string;
  accessKeySecret: string;
  stsToken?: string;
  timeout?: number;
};

export type OssClientFactory = (options: OssClientOptions) => OssClientLike;

/** Aliyun expects regions as "oss-cn-hangzhou"; accept both forms. */
export function normalizeOssRegion(region: string): string {
  return region.startsWith("oss-") ? region : `oss-${region}`;
}

/**
 * Construct an OSS endpoint from a region (§10.3):
 * internal => `oss-<region>-internal.aliyuncs.com`, else the public form.
 */
export function buildOssEndpoint(
  region: string,
  options?: { internal?: boolean; secure?: boolean },
): string {
  const normalized = normalizeOssRegion(region);
  const internal = options?.internal === true;
  if (internal) {
    // Internal VPC traffic conventionally runs over http (ali-oss default).
    const scheme = options?.secure === true ? "https" : "http";
    return `${scheme}://${normalized}-internal.aliyuncs.com`;
  }
  const scheme = options?.secure === false ? "http" : "https";
  return `${scheme}://${normalized}.aliyuncs.com`;
}

/** Translate OssBackendConfig into ali-oss client constructor options. */
export function buildOssClientOptions(config: OssBackendConfig): OssClientOptions {
  if (!config.bucket) throw new EcfError("validation", "oss backend requires a bucket");
  if (!config.credentials?.accessKeyId || !config.credentials?.accessKeySecret) {
    throw new EcfError("validation", "oss backend requires credentials.accessKeyId/accessKeySecret");
  }
  if (!config.endpoint && !config.region) {
    throw new EcfError("validation", "oss backend requires a region or an explicit endpoint");
  }
  const options: OssClientOptions = {
    bucket: config.bucket,
    accessKeyId: config.credentials.accessKeyId,
    accessKeySecret: config.credentials.accessKeySecret,
  };
  const stsToken = config.credentials.stsToken ?? config.credentials.securityToken;
  if (stsToken !== undefined) options.stsToken = stsToken;
  if (config.endpoint !== undefined) {
    options.endpoint = config.endpoint;
  } else if (config.region !== undefined) {
    options.endpoint = buildOssEndpoint(config.region, {
      internal: config.internal,
      secure: config.secure,
    });
  }
  if (config.region !== undefined) options.region = normalizeOssRegion(config.region);
  if (config.internal !== undefined) options.internal = config.internal;
  if (config.secure !== undefined) options.secure = config.secure;
  if (config.timeout !== undefined) options.timeout = config.timeout;
  return options;
}

/**
 * Default factory: builds the real ali-oss client. Only called when no
 * clientFactory is injected, i.e. never in tests.
 */
export function defaultOssClientFactory(options: OssClientOptions): OssClientLike {
  return new OSS(options as unknown as Record<string, unknown>) as unknown as OssClientLike;
}

// ---------------------------------------------------------------------------
// Error mapping
// ---------------------------------------------------------------------------

/** Aliyun 404 shapes: {name:"NoSuchKeyError", code:"NoSuchKey", status:404}. */
function isOssNotFound(err: unknown): boolean {
  const e = err as { code?: unknown; name?: unknown; status?: unknown } | null;
  return e?.code === "NoSuchKey" || e?.name === "NoSuchKeyError" || e?.status === 404;
}

function wrapOssError(op: string, key: string, err: unknown): EcfError {
  const e = err as { message?: unknown; code?: unknown; status?: unknown; requestId?: unknown } | null;
  const message = typeof e?.message === "string" ? e.message : String(err);
  return new EcfError("provider_error", `oss ${op} failed for "${key}": ${message}`, {
    code: e?.code,
    status: e?.status,
    requestId: e?.requestId,
  });
}

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = headers[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

function unquoteEtag(value: string | undefined): string | undefined {
  return value === undefined ? undefined : value.replace(/^"|"$/g, "");
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

const LIST_PAGE_SIZE = 1000;
const MAX_LIST_PAGES = 10_000; // 10M objects safety valve

/**
 * Explicit signed URL TTL ceiling (T06 F-G03): §16.3 access is SHORT-LIVED.
 * 7 days is the Aliyun OSS presign protocol maximum; nothing may sign beyond
 * it, and callers should keep well below. Enforced with a typed error at sign
 * time for both read and write modes.
 */
export const MAX_SIGNED_URL_TTL_SECONDS = 7 * 24 * 60 * 60;

export class OssBackend implements StorageBackend {
  readonly scheme = "oss" as const;
  readonly bucket: string;
  /** Resolved client options (endpoint selection visible for tests/logs). */
  readonly clientOptions: OssClientOptions;
  private readonly client: OssClientLike;

  constructor(config: OssBackendConfig) {
    this.clientOptions = buildOssClientOptions(config);
    this.bucket = config.bucket;
    this.client = (config.clientFactory ?? defaultOssClientFactory)(this.clientOptions);
  }

  async put(
    key: string,
    data: Uint8Array | AsyncIterable<Uint8Array>,
    contentType?: string,
  ): Promise<StorageObjectMeta> {
    assertSafeKey(key);
    // ali-oss put() takes a Buffer (or stream/file); MVP objects are modest,
    // so async-iterable input is collected first, then hashed client-side.
    const bytes = await collectBytes(data);
    const buffer = Buffer.from(bytes);
    const sha256 = sha256Bytes(buffer);
    try {
      const putOptions: OssPutOptions = { meta: { sha256 } };
      if (contentType !== undefined) putOptions.mime = contentType;
      const result = await this.client.put(key, buffer, putOptions);
      const headers = result?.res?.headers ?? {};
      const meta: StorageObjectMeta = {
        size_bytes: buffer.byteLength,
        sha256,
        last_modified: headerValue(headers, "last-modified") ?? toIsoUtc(new Date()),
      };
      const etag = unquoteEtag(headerValue(headers, "etag"));
      if (etag !== undefined) meta.etag = etag;
      if (contentType !== undefined) meta.content_type = contentType;
      return meta;
    } catch (err) {
      throw wrapOssError("put", key, err);
    }
  }

  /** NoSuchKey resolves to undefined (contract), everything else wraps. */
  async getBytes(key: string): Promise<Uint8Array | undefined> {
    assertSafeKey(key);
    try {
      const result = await this.client.get(key);
      const content = result?.content;
      if (content === undefined || content === null) return new Uint8Array(0);
      // Copy: Buffer may reference a shared pool.
      return new Uint8Array(content instanceof Uint8Array ? content : Buffer.from(content));
    } catch (err) {
      if (isOssNotFound(err)) return undefined;
      throw wrapOssError("get", key, err);
    }
  }

  async head(key: string): Promise<StorageObjectMeta | undefined> {
    assertSafeKey(key);
    try {
      const result = await this.client.head(key);
      const headers = result?.res?.headers ?? {};
      const lengthHeader = headerValue(headers, "content-length");
      const sizeParsed = lengthHeader !== undefined ? Number(lengthHeader) : Number.NaN;
      const meta: StorageObjectMeta = { size_bytes: Number.isFinite(sizeParsed) ? sizeParsed : 0 };
      const etag = unquoteEtag(headerValue(headers, "etag"));
      if (etag !== undefined) meta.etag = etag;
      const sha256 = result?.meta?.["sha256"];
      if (sha256 !== undefined) meta.sha256 = sha256;
      const lastModified = headerValue(headers, "last-modified");
      if (lastModified !== undefined) meta.last_modified = lastModified;
      const contentType = headerValue(headers, "content-type");
      if (contentType !== undefined) meta.content_type = contentType;
      return meta;
    } catch (err) {
      if (isOssNotFound(err)) return undefined;
      throw wrapOssError("head", key, err);
    }
  }

  /** OSS delete is idempotent server-side; NoSuchKey still resolves cleanly. */
  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    try {
      await this.client.delete(key);
    } catch (err) {
      if (isOssNotFound(err)) return;
      throw wrapOssError("delete", key, err);
    }
  }

  /** Recursive listing via listV2 pagination (no delimiter => all levels). */
  async list(prefix: string): Promise<string[]> {
    assertSafeKey(prefix, { allowEmpty: true });
    const keys: string[] = [];
    let token: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= MAX_LIST_PAGES) {
        throw new EcfError("internal", `oss list exceeded ${MAX_LIST_PAGES} pages for prefix "${prefix}"`);
      }
      const query: OssListV2Query = { "max-keys": LIST_PAGE_SIZE };
      if (prefix !== "") query.prefix = prefix;
      if (token !== undefined) query["continuation-token"] = token;
      let result: OssListV2Result;
      try {
        result = await this.client.listV2(query);
      } catch (err) {
        throw wrapOssError("listV2", prefix, err);
      }
      for (const obj of result?.objects ?? []) keys.push(obj.name);
      if (result?.isTruncated !== true || !result?.nextContinuationToken) return keys;
      token = result.nextContinuationToken;
    }
  }

  /**
   * Short-lived signed access (§16.3): read => pre-signed GET, write =>
   * pre-signed PUT, both expiring after ttlSeconds. Bounded contract (T06
   * F-G03): `mode` must be exactly "read"|"write" and ttlSeconds a positive
   * integer capped at MAX_SIGNED_URL_TTL_SECONDS — out-of-bounds values fail
   * with a typed validation error before the provider client is asked to sign.
   */
  async getSignedUrl(
    key: string,
    ttlSeconds: number,
    mode: "read" | "write",
  ): Promise<string | undefined> {
    assertSafeKey(key);
    if (mode !== "read" && mode !== "write") {
      throw new EcfError("validation", `signed URL mode must be "read" or "write", got ${JSON.stringify(String(mode))}`);
    }
    if (
      !Number.isInteger(ttlSeconds) ||
      ttlSeconds <= 0 ||
      ttlSeconds > MAX_SIGNED_URL_TTL_SECONDS
    ) {
      throw new EcfError(
        "validation",
        `ttlSeconds must be a positive integer <= ${MAX_SIGNED_URL_TTL_SECONDS}, got ${ttlSeconds}`,
      );
    }
    try {
      return this.client.signatureUrl(key, {
        expires: ttlSeconds,
        method: mode === "read" ? "GET" : "PUT",
      });
    } catch (err) {
      throw wrapOssError("signatureUrl", key, err);
    }
  }
}

/**
 * MemBackend — in-memory Map-based StorageBackend implementing the same
 * contract as FsBackend/OssBackend. Intended for tests in other packages and
 * for ephemeral dev runs; data does not survive the process.
 *
 * getSignedUrl() returns undefined (nothing to sign in-process).
 */
import type { StorageBackend, StorageObjectMeta, Timestamp } from "@ecf/contracts";
import { nowIso } from "@ecf/contracts";
import { collectBytes, sha256Bytes } from "./bytes.ts";
import { assertSafeKey } from "./keys.ts";

interface MemObject {
  bytes: Uint8Array;
  meta: StorageObjectMeta;
}

export interface MemBackendOptions {
  /** Injectable clock for deterministic last_modified values in tests. */
  now?: () => Timestamp;
}

export class MemBackend implements StorageBackend {
  readonly scheme = "mem" as const;
  private readonly objects = new Map<string, MemObject>();
  private readonly now: () => Timestamp;

  constructor(options?: MemBackendOptions) {
    this.now = options?.now ?? nowIso;
  }

  async put(
    key: string,
    data: Uint8Array | AsyncIterable<Uint8Array>,
    contentType?: string,
  ): Promise<StorageObjectMeta> {
    assertSafeKey(key);
    const collected = await collectBytes(data);
    // Defensive copy: callers must not be able to mutate stored bytes.
    const bytes = new Uint8Array(collected);
    const meta: StorageObjectMeta = {
      size_bytes: bytes.byteLength,
      sha256: sha256Bytes(bytes),
      last_modified: this.now(),
    };
    if (contentType !== undefined) meta.content_type = contentType;
    this.objects.set(key, { bytes, meta });
    return { ...meta };
  }

  async getBytes(key: string): Promise<Uint8Array | undefined> {
    assertSafeKey(key);
    const entry = this.objects.get(key);
    if (entry === undefined) return undefined;
    return new Uint8Array(entry.bytes); // copy on read as well
  }

  async head(key: string): Promise<StorageObjectMeta | undefined> {
    assertSafeKey(key);
    const entry = this.objects.get(key);
    return entry === undefined ? undefined : { ...entry.meta };
  }

  /** Deleting a missing key is a no-op. */
  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    this.objects.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    assertSafeKey(prefix, { allowEmpty: true });
    const keys: string[] = [];
    for (const key of this.objects.keys()) {
      if (prefix === "" || key.startsWith(prefix)) keys.push(key);
    }
    keys.sort();
    return keys;
  }

  async getSignedUrl(
    key: string,
    _ttlSeconds: number,
    _mode: "read" | "write",
  ): Promise<string | undefined> {
    assertSafeKey(key);
    return undefined;
  }

  /** Test helper: drop everything. */
  clear(): void {
    this.objects.clear();
  }
}

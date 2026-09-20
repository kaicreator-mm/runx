/**
 * FsBackend — local filesystem StorageBackend for development (§9.3: local
 * disk is scratch, never the long-term truth source; this backend stands in
 * for OSS in dev/test).
 *
 * Keys are slash-separated relative paths under rootDir. Traversal is rejected
 * twice: string-level validation (no "..", no leading "/", no backslashes) and
 * a resolved-path boundary check (path.resolve + startsWith), so even exotic
 * Windows forms (drive letters, UNC-ish) cannot escape the root.
 *
 * Writes are atomic: bytes stream into a sibling temp file (same directory =>
 * same volume) and are rename()d over the target, so readers never observe a
 * partial object and a crash leaves at worst a stray *.tmp file.
 *
 * getSignedUrl() always returns undefined: a local dev backend cannot sign
 * URLs (§16.3 signed short-lived access is an OSS-only capability).
 */
import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import * as nodePath from "node:path";
import type { StorageBackend, StorageObjectMeta } from "@ecf/contracts";
import { EcfError } from "@ecf/contracts";
import { assertSafeKey } from "./keys.ts";
import { toIsoUtc } from "./time.ts";

const HASH_CHUNK_BYTES = 64 * 1024;

function isNotFound(err: unknown): boolean {
  const code = (err as { code?: unknown })?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function wrapFsError(op: string, key: string, err: unknown): EcfError {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown })?.code;
  return new EcfError("internal", `fs ${op} failed for "${key}": ${message}`, { code });
}

/** Stream-sha256 a file on disk (fs head() recomputes; files are dev-sized). */
async function sha256File(file: string): Promise<string> {
  const handle = await open(file, "r");
  try {
    const hash = createHash("sha256");
    const buf = Buffer.alloc(HASH_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.byteLength, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    await handle.close();
  }
}

export class FsBackend implements StorageBackend {
  readonly scheme = "fs" as const;
  readonly rootDir: string;

  constructor(rootDir: string) {
    if (typeof rootDir !== "string" || rootDir.length === 0) {
      throw new EcfError("validation", "FsBackend requires a non-empty rootDir");
    }
    this.rootDir = nodePath.resolve(rootDir);
  }

  /** Key -> absolute path, hardened against traversal. */
  private resolveKey(key: string): string {
    assertSafeKey(key);
    const full = nodePath.resolve(this.rootDir, key);
    if (full !== this.rootDir && !full.startsWith(this.rootDir + nodePath.sep)) {
      throw new EcfError("validation", `storage key escapes the backend root: ${JSON.stringify(key)}`);
    }
    return full;
  }

  async put(
    key: string,
    data: Uint8Array | AsyncIterable<Uint8Array>,
    contentType?: string,
  ): Promise<StorageObjectMeta> {
    const target = this.resolveKey(key);
    // Temp file in the same directory => rename() is atomic on the same volume.
    const tmp = `${target}.${randomUUID()}.tmp`;
    const hash = createHash("sha256");
    let size = 0;
    let position = 0;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await mkdir(nodePath.dirname(target), { recursive: true });
      handle = await open(tmp, "w");
      if (data instanceof Uint8Array) {
        hash.update(data);
        size = data.byteLength;
        await handle.write(data, 0, data.byteLength, position);
        position += data.byteLength;
      } else {
        // Stream the input through to disk while hashing (§9.1 upload path).
        for await (const chunk of data) {
          hash.update(chunk);
          size += chunk.byteLength;
          await handle.write(chunk, 0, chunk.byteLength, position);
          position += chunk.byteLength;
        }
      }
      await handle.close();
      handle = undefined;
      await rename(tmp, target);
      const st = await stat(target);
      const meta: StorageObjectMeta = {
        size_bytes: size,
        sha256: hash.digest("hex"),
        last_modified: toIsoUtc(new Date(st.mtimeMs)),
      };
      if (contentType !== undefined) meta.content_type = contentType;
      return meta;
    } catch (err) {
      await handle?.close().catch(() => {});
      await unlink(tmp).catch(() => {});
      throw wrapFsError("put", key, err);
    }
  }

  async getBytes(key: string): Promise<Uint8Array | undefined> {
    const full = this.resolveKey(key);
    try {
      const buf = await readFile(full);
      return new Uint8Array(buf);
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw wrapFsError("get", key, err);
    }
  }

  async head(key: string): Promise<StorageObjectMeta | undefined> {
    const full = this.resolveKey(key);
    try {
      const st = await stat(full);
      if (!st.isFile()) return undefined; // directories are not objects
      const meta: StorageObjectMeta = {
        size_bytes: st.size,
        sha256: await sha256File(full),
        last_modified: toIsoUtc(new Date(st.mtimeMs)),
      };
      return meta;
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw wrapFsError("head", key, err);
    }
  }

  async delete(key: string): Promise<void> {
    const full = this.resolveKey(key);
    try {
      await unlink(full);
    } catch (err) {
      if (isNotFound(err)) return; // deleting a missing key is a no-op
      throw wrapFsError("delete", key, err);
    }
  }

  /**
   * Recursive listing of keys under root matching the string prefix (OSS
   * prefix semantics). Keys are slash-separated relative paths on every
   * platform (Windows separators are normalized).
   */
  async list(prefix: string): Promise<string[]> {
    assertSafeKey(prefix, { allowEmpty: true });
    const keys: string[] = [];
    for await (const full of this.walk(this.rootDir)) {
      const rel = nodePath.relative(this.rootDir, full).split(nodePath.sep).join("/");
      if (prefix === "" || rel.startsWith(prefix)) keys.push(rel);
    }
    keys.sort();
    return keys;
  }

  /** Local dev backend cannot sign URLs (§16.3) — use OssBackend for that. */
  async getSignedUrl(
    key: string,
    _ttlSeconds: number,
    _mode: "read" | "write",
  ): Promise<string | undefined> {
    assertSafeKey(key);
    return undefined;
  }

  private async *walk(dir: string): AsyncGenerator<string> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (isNotFound(err)) return; // missing (sub)tree lists as empty
      throw wrapFsError("list", dir, err);
    }
    for (const entry of entries) {
      const full = nodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        yield* this.walk(full);
      } else if (entry.isFile()) {
        yield full;
      }
      // Symlinks and special files are deliberately not followed/reported.
    }
  }
}

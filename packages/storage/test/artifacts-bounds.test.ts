/**
 * T08 F-D05 artifact-bounds regressions (packages/storage/src/artifacts.ts):
 * explicit object-count / per-object / total-byte limits with TYPED oversize
 * failures and streaming (chunked) upload — never a silent truncation and
 * never an unbounded whole-file buffer handed to the backend.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EcfError, type StorageBackend, type StorageObjectMeta } from "@ecf/contracts";
import { ArtifactBoundsError, BoundedArtifactUploader } from "../src/artifacts.ts";
import { MemBackend } from "../src/mem.ts";

const ROOT = "jobs/job-bounds/artifacts";

async function makeFile(dir: string, name: string, bytes: number): Promise<string> {
  const p = path.join(dir, name);
  await writeFile(p, Buffer.alloc(bytes, 0x61));
  return p;
}

/** Records the chunk shapes the backend receives (streaming proof). */
class ChunkRecordingBackend implements StorageBackend {
  readonly scheme = "mem" as const;
  readonly received: number[] = [];
  readonly stored = new Map<string, Uint8Array>();
  async put(key: string, data: Uint8Array | AsyncIterable<Uint8Array>): Promise<StorageObjectMeta> {
    let size = 0;
    const hash = createHash("sha256");
    if (data instanceof Uint8Array) {
      this.received.push(data.byteLength);
      size = data.byteLength;
      hash.update(data);
      this.stored.set(key, data);
    } else {
      for await (const chunk of data) {
        this.received.push(chunk.byteLength);
        size += chunk.byteLength;
        hash.update(chunk);
      }
    }
    return { size_bytes: size, sha256: hash.digest("hex") };
  }
  async getBytes(key: string): Promise<Uint8Array | undefined> {
    return this.stored.get(key);
  }
  async head(key: string): Promise<StorageObjectMeta | undefined> {
    const b = this.stored.get(key);
    return b == null ? undefined : { size_bytes: b.byteLength };
  }
  async delete(key: string): Promise<void> {
    this.stored.delete(key);
  }
  async list(prefix: string): Promise<string[]> {
    return [...this.stored.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async getSignedUrl(): Promise<string | undefined> {
    return undefined;
  }
}

describe("BoundedArtifactUploader (F-D05)", () => {
  it("uploads within bounds: sha256 + size match the streamed content", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ecf-bounds-"));
    try {
      const file = await makeFile(dir, "ok.bin", 1024);
      const backend = new MemBackend();
      const uploader = new BoundedArtifactUploader(backend, { maxObjects: 4, maxObjectBytes: 4096, maxTotalBytes: 8192 });
      const out = await uploader.uploadFile(`${ROOT}/ok.bin`, file);
      expect(out.sizeBytes).toBe(1024);
      expect(out.sha256).toBe(createHash("sha256").update(Buffer.alloc(1024, 0x61)).digest("hex"));
      const stored = await backend.getBytes(`${ROOT}/ok.bin`);
      expect(stored?.byteLength).toBe(1024);
      expect(uploader.objects).toBe(1);
      expect(uploader.totalBytes).toBe(1024);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("per-object oversize → typed ARTIFACT_LIMIT_OBJECT_BYTES error, object NOT stored", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ecf-bounds-"));
    try {
      const file = await makeFile(dir, "big.bin", 4096);
      const backend = new MemBackend();
      const uploader = new BoundedArtifactUploader(backend, { maxObjectBytes: 1024 });
      await expect(uploader.uploadFile(`${ROOT}/big.bin`, file)).rejects.toMatchObject({
        limitCode: "ARTIFACT_LIMIT_OBJECT_BYTES",
      });
      await expect(uploader.uploadFile(`${ROOT}/big.bin`, file)).rejects.toBeInstanceOf(ArtifactBoundsError);
      await expect(uploader.uploadFile(`${ROOT}/big.bin`, file)).rejects.toBeInstanceOf(EcfError);
      expect(await backend.getBytes(`${ROOT}/big.bin`)).toBeUndefined();
      expect(uploader.objects).toBe(0);
      expect(uploader.totalBytes).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("object-count limit → typed ARTIFACT_LIMIT_OBJECTS before any read", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ecf-bounds-"));
    try {
      const file = await makeFile(dir, "a.bin", 10);
      const backend = new MemBackend();
      const uploader = new BoundedArtifactUploader(backend, { maxObjects: 1 });
      await uploader.uploadFile(`${ROOT}/a.bin`, file);
      await expect(uploader.uploadFile(`${ROOT}/b.bin`, file)).rejects.toMatchObject({
        limitCode: "ARTIFACT_LIMIT_OBJECTS",
      });
      expect(await backend.getBytes(`${ROOT}/b.bin`)).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("total-bytes limit → typed ARTIFACT_LIMIT_TOTAL_BYTES when the next object crosses it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ecf-bounds-"));
    try {
      const file = await makeFile(dir, "a.bin", 600);
      const backend = new MemBackend();
      const uploader = new BoundedArtifactUploader(backend, { maxTotalBytes: 1000 });
      await uploader.uploadFile(`${ROOT}/a.bin`, file);
      expect(uploader.totalBytes).toBe(600);
      await expect(uploader.uploadFile(`${ROOT}/b.bin`, file)).rejects.toMatchObject({
        limitCode: "ARTIFACT_LIMIT_TOTAL_BYTES",
      });
      expect(uploader.totalBytes).toBe(600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("streams in bounded chunks: the backend never receives one whole-file buffer", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "ecf-bounds-"));
    try {
      const file = await makeFile(dir, "stream.bin", 256 * 1024);
      const backend = new ChunkRecordingBackend();
      const uploader = new BoundedArtifactUploader(backend, { maxObjectBytes: 1024 * 1024 }, { chunkBytes: 16 * 1024 });
      const out = await uploader.uploadFile(`${ROOT}/stream.bin`, file);
      expect(out.sizeBytes).toBe(256 * 1024);
      expect(backend.received.length).toBeGreaterThan(1);
      expect(Math.max(...backend.received)).toBeLessThanOrEqual(16 * 1024);
      expect(out.sha256).toBe(createHash("sha256").update(Buffer.alloc(256 * 1024, 0x61)).digest("hex"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

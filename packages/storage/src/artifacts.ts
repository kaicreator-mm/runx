/**
 * ArtifactManager — canonical persistent layout for job data (P7: machines are
 * disposable, inputs/artifacts/logs/evidence live in an independent storage
 * layer; §9.1 OSS holds source bundles, artifacts, logs).
 *
 * Layout (slash-separated keys, backend-agnostic):
 *   jobs/{job_id}/artifacts/{name}
 *   jobs/{job_id}/logs/{name}
 *   jobs/{job_id}/source/{name}
 *   evidence/{job_id}/{name}
 *
 * All writes go through StorageBackend.put, so size/sha256 come back in the
 * write meta and every produced ArtifactRef is content-verified (M4).
 */
import type { ArtifactKind, ArtifactRef, StorageBackend, StorageRef, Timestamp } from "@ecf/contracts";
import { EcfError, nowIso, sha256Hex } from "@ecf/contracts";
import { assertSafeKey, assertSafePathPart } from "./keys.ts";

/** jobs/{job_id}/artifacts/{name} */
export function jobArtifactKey(jobId: string, name: string): string {
  return `jobs/${jobId}/artifacts/${name}`;
}

/** jobs/{job_id}/logs/{name} */
export function jobLogKey(jobId: string, name: string): string {
  return `jobs/${jobId}/logs/${name}`;
}

/** jobs/{job_id}/source/{name} */
export function jobSourceKey(jobId: string, name: string): string {
  return `jobs/${jobId}/source/${name}`;
}

/** evidence/{job_id}/{name} (§19 placement/job evidence bundles) */
export function jobEvidenceKey(jobId: string, name: string): string {
  return `evidence/${jobId}/${name}`;
}

export interface ArtifactManagerOptions {
  /** Injectable clock for deterministic created_at values. */
  now?: () => Timestamp;
}

export class ArtifactManager {
  readonly backend: StorageBackend;
  private readonly now: () => Timestamp;

  constructor(backend: StorageBackend, options?: ArtifactManagerOptions) {
    this.backend = backend;
    this.now = options?.now ?? nowIso;
  }

  /**
   * Build a StorageRef uri for a key using the backend's scheme:
   * oss => `oss://{bucket}/{key}` (bucket read from the backend's config),
   * fs/mem => `{scheme}://{key}`. parseStorageRef() round-trips both forms.
   */
  uriFor(key: string): StorageRef {
    assertSafeKey(key);
    if (this.backend.scheme === "oss") {
      const bucket = (this.backend as { bucket?: unknown }).bucket;
      if (typeof bucket !== "string" || bucket.length === 0) {
        throw new EcfError("internal", "oss backend must expose a non-empty `bucket` for uri construction");
      }
      return `oss://${bucket}/${key}`;
    }
    return `${this.backend.scheme}://${key}`;
  }

  async putArtifact(
    jobId: string,
    name: string,
    bytes: Uint8Array | AsyncIterable<Uint8Array>,
    contentType?: string,
  ): Promise<ArtifactRef> {
    return this.putRef(jobId, "artifact", name, jobArtifactKey(jobId, name), bytes, contentType);
  }

  async getArtifact(jobId: string, name: string): Promise<Uint8Array | undefined> {
    this.validateParts(jobId, name);
    return this.backend.getBytes(jobArtifactKey(jobId, name));
  }

  async putLog(
    jobId: string,
    name: string,
    bytes: Uint8Array | AsyncIterable<Uint8Array>,
    contentType?: string,
  ): Promise<ArtifactRef> {
    return this.putRef(jobId, "log", name, jobLogKey(jobId, name), bytes, contentType ?? "text/plain; charset=utf-8");
  }

  async getLog(jobId: string, name: string): Promise<Uint8Array | undefined> {
    this.validateParts(jobId, name);
    return this.backend.getBytes(jobLogKey(jobId, name));
  }

  async putSource(
    jobId: string,
    name: string,
    bytes: Uint8Array | AsyncIterable<Uint8Array>,
    contentType?: string,
  ): Promise<ArtifactRef> {
    return this.putRef(jobId, "source", name, jobSourceKey(jobId, name), bytes, contentType ?? "application/octet-stream");
  }

  async getSource(jobId: string, name: string): Promise<Uint8Array | undefined> {
    this.validateParts(jobId, name);
    return this.backend.getBytes(jobSourceKey(jobId, name));
  }

  async putEvidence(
    jobId: string,
    name: string,
    bytes: Uint8Array | AsyncIterable<Uint8Array>,
    contentType?: string,
  ): Promise<ArtifactRef> {
    return this.putRef(jobId, "evidence", name, jobEvidenceKey(jobId, name), bytes, contentType ?? "application/json");
  }

  async getEvidence(jobId: string, name: string): Promise<Uint8Array | undefined> {
    this.validateParts(jobId, name);
    return this.backend.getBytes(jobEvidenceKey(jobId, name));
  }

  /**
   * Rebuild ArtifactRefs for everything under jobs/{job_id}/artifacts/ using
   * list + head (works for objects this manager wrote on any backend; sha256
   * comes from fs hashing / mem storage / oss x-oss-meta).
   */
  async listJobArtifacts(jobId: string): Promise<ArtifactRef[]> {
    assertSafePathPart(jobId, "job_id");
    const prefix = `jobs/${jobId}/artifacts/`;
    const keys = (await this.backend.list(prefix)).filter((k) => k.startsWith(prefix));
    keys.sort();
    const refs: ArtifactRef[] = [];
    for (const key of keys) {
      const name = key.slice(prefix.length);
      if (name.length === 0) continue; // the prefix itself is not an object
      const meta = await this.backend.head(key);
      refs.push({
        id: this.refId(jobId, "artifact", name, meta?.sha256),
        job_id: jobId,
        kind: "artifact",
        uri: this.uriFor(key),
        size_bytes: meta?.size_bytes ?? null,
        sha256: meta?.sha256 ?? null,
        content_type: meta?.content_type ?? null,
        created_at: meta?.last_modified ?? this.now(),
      });
    }
    return refs;
  }

  private validateParts(jobId: string, name: string): void {
    assertSafePathPart(jobId, "job_id");
    // Artifact names may nest ("dir/file.txt") but never traverse.
    assertSafeKey(name);
  }

  private async putRef(
    jobId: string,
    kind: ArtifactKind,
    name: string,
    key: string,
    bytes: Uint8Array | AsyncIterable<Uint8Array>,
    contentType?: string,
  ): Promise<ArtifactRef> {
    this.validateParts(jobId, name);
    const meta = await this.backend.put(key, bytes, contentType);
    const ref: ArtifactRef = {
      // Deterministic, content-addressed id: re-running the same job with the
      // same output yields the same artifact id (idempotent retries, §17.6).
      id: this.refId(jobId, kind, name, meta.sha256),
      job_id: jobId,
      kind,
      uri: this.uriFor(key),
      size_bytes: meta.size_bytes,
      sha256: meta.sha256 ?? null,
      content_type: contentType ?? meta.content_type ?? null,
      created_at: this.now(),
    };
    return ref;
  }

  private refId(jobId: string, kind: ArtifactKind, name: string, sha256: string | undefined): string {
    return `art-${sha256Hex(`${jobId}:${kind}:${name}:${sha256 ?? ""}`).slice(0, 32)}`;
  }
}

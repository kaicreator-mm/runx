/**
 * CHK002 op-scoped immutable checkpoint object transport.
 *
 * Wraps an existing StorageBackend (no backend rewrite). Object keys are
 * derived internally from validated tenant/op/checkpoint identities — callers
 * never supply a key or prefix. Every completed put is verified by head +
 * readback size/SHA-256 before CHK001 DurableCheckpointBacking facts are
 * returned. This transport deliberately exposes no delete/GC authority and no
 * signed-URL surface: object presence never implies currentness.
 */
import { createHash } from "node:crypto";
import { EcfError } from "@ecf/contracts";
import type { DurableCheckpointBacking, ImmutableObjectRef, StorageBackend } from "@ecf/contracts";

const TRANSPORT_DEPS_KEYS: readonly string[] = ["backend"];
const PUT_INPUT_KEYS: readonly string[] = ["tenant", "op_id", "checkpoint_id", "archive_bytes", "manifest_bytes"];

export interface CheckpointObjectTransportOptions {
  backend: StorageBackend;
}

export interface CheckpointObjectPutInput {
  tenant: string;
  op_id: string;
  checkpoint_id: string;
  archive_bytes: Uint8Array;
  manifest_bytes: Uint8Array;
}

export interface VerifiedCheckpointObjects {
  archive_object_ref: ImmutableObjectRef;
  manifest_object_ref: ImmutableObjectRef;
  archive_key: string;
  manifest_key: string;
  backing: DurableCheckpointBacking;
}

function requirePlainIdentity(part: string, name: string): string {
  if (typeof part !== "string" || part.length === 0 || part.length > 200) {
    throw new EcfError("validation", `checkpoint object identity ${name} is missing or oversized`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(part)) {
    throw new EcfError("validation", `checkpoint object identity ${name} contains unsupported characters`);
  }
  return part;
}

export function checkpointObjectPrefix(tenant: string, opId: string, checkpointId: string): string {
  return `checkpoints/tenants/${requirePlainIdentity(tenant, "tenant")}/ops/${requirePlainIdentity(opId, "op_id")}/${requirePlainIdentity(checkpointId, "checkpoint_id")}/`;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function strictKeys(input: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      throw new EcfError("validation", `${what} rejects unsupported key ${JSON.stringify(key)}`);
    }
  }
}

function observedRefFact(meta: { size_bytes: number } | undefined, bytes: Uint8Array | undefined, what: string): {
  size: number;
  sha256: string;
} {
  if (meta == null || bytes == null) {
    throw new EcfError("not_found", `checkpoint ${what} readback is unavailable; no durable backing proof exists`);
  }
  return { size: bytes.byteLength, sha256: sha256(bytes) };
}

export class CheckpointObjectTransport {
  private readonly backend: StorageBackend;

  constructor(options: CheckpointObjectTransportOptions) {
    strictKeys(options as unknown as Record<string, unknown>, TRANSPORT_DEPS_KEYS, "checkpoint transport options");
    if (options.backend == null) throw new EcfError("validation", "checkpoint transport requires a storage backend");
    this.backend = options.backend;
  }

  /**
   * Put archive + canonical manifest under the internally derived op-scoped
   * prefix and verify the completed backing by head + readback. Partial
   * verification failure returns no backing proof; bytes may remain as
   * non-authoritative orphans and are never deleted here.
   */
  async putCheckpointObjects(input: CheckpointObjectPutInput): Promise<VerifiedCheckpointObjects> {
    strictKeys(input as unknown as Record<string, unknown>, PUT_INPUT_KEYS, "checkpoint put input");
    const prefix = checkpointObjectPrefix(input.tenant, input.op_id, input.checkpoint_id);
    const archiveKey = `${prefix}archive.pax`;
    const manifestKey = `${prefix}manifest.json`;

    const archivePut = await this.backend.put(archiveKey, input.archive_bytes, "application/x-tar");
    const manifestPut = await this.backend.put(manifestKey, input.manifest_bytes, "application/json");
    if (archivePut == null || manifestPut == null) {
      throw new EcfError("internal", "checkpoint put did not complete; no durable backing proof exists");
    }

    const archiveHead = await this.backend.head(archiveKey);
    const archiveBytes = await this.backend.getBytes(archiveKey);
    const manifestHead = await this.backend.head(manifestKey);
    const manifestBytes = await this.backend.getBytes(manifestKey);
    const observedArchive = observedRefFact(archiveHead, archiveBytes, "archive");
    const observedManifest = observedRefFact(manifestHead, manifestBytes, "manifest");

    const expectedArchiveSha = sha256(input.archive_bytes);
    const expectedManifestSha = sha256(input.manifest_bytes);
    const versionIdOf = (value: unknown): string | undefined =>
      typeof value === "string" && value.length > 0 ? value : undefined;

    const backing: DurableCheckpointBacking = {
      object_present: true,
      put_completed: true,
      readback_completed: true,
      expected_archive_sha256: expectedArchiveSha,
      observed_archive_sha256: observedArchive.sha256,
      expected_archive_size_bytes: input.archive_bytes.byteLength,
      observed_archive_size_bytes: observedArchive.size,
      expected_manifest_sha256: expectedManifestSha,
      observed_manifest_sha256: observedManifest.sha256,
      expected_manifest_size_bytes: input.manifest_bytes.byteLength,
      observed_manifest_size_bytes: observedManifest.size,
    };
    if (
      backing.expected_archive_sha256 !== backing.observed_archive_sha256 ||
      backing.expected_archive_size_bytes !== backing.observed_archive_size_bytes ||
      backing.expected_manifest_sha256 !== backing.observed_manifest_sha256 ||
      backing.expected_manifest_size_bytes !== backing.observed_manifest_size_bytes
    ) {
      throw new EcfError("conflict", "checkpoint readback facts differ from the put expectations; backing is not durable");
    }

    return {
      archive_object_ref: { storage_key: archiveKey, version_id: versionIdOf(archivePut.etag) },
      manifest_object_ref: { storage_key: manifestKey, version_id: versionIdOf(manifestPut.etag) },
      archive_key: archiveKey,
      manifest_key: manifestKey,
      backing,
    };
  }
}

/**
 * RT002-K2 — buildx `--metadata-file` parser.
 *
 * Extracts the pushed image's manifest descriptor digest (never the config
 * image ID, never a mutable tag, never a short/incomplete digest) and its
 * manifest/index media type when the backend reports a descriptor. The config
 * digest is retained only as a distinct informational build fact.
 */
import { ManifestDigestSchema, ManifestMediaTypeSchema } from "@ecf/contracts";
import type { ManifestDigest, ManifestMediaType } from "@ecf/contracts";

export class MetadataRejection extends Error {
  readonly code = "METADATA_INVALID" as const;
  constructor(message: string) {
    super(message);
    this.name = "MetadataRejection";
  }
}

export interface BackendMetadata {
  /** Immutable manifest/index descriptor digest — the only success-identity digest. */
  digest: ManifestDigest;
  /** Manifest/index media type when the backend reported a descriptor; else null (verify step supplies it). */
  media_type: ManifestMediaType | null;
  /** Config image ID (informational build fact; never the manifest digest). */
  config_digest: string | null;
  image_name: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    throw new MetadataRejection("backend metadata is not a JSON object");
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** Parse a digest candidate strictly under the RT001 manifest-digest shape. */
function parseManifestDigest(candidate: unknown, source: string): ManifestDigest {
  if (typeof candidate !== "string") {
    throw new MetadataRejection(`backend metadata carries no usable manifest digest (${source})`);
  }
  const parsed = ManifestDigestSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new MetadataRejection(
      `backend metadata ${source} is not a manifest digest (tag/short/config-id form rejected)`,
    );
  }
  return parsed.data;
}

export function parseBackendMetadata(raw: unknown): BackendMetadata {
  const metadata = asRecord(raw);

  // Preferred: the container image descriptor (media type + digest).
  const descriptorRaw = metadata["containerimage.descriptor"];
  if (descriptorRaw != null) {
    const descriptor = asRecord(descriptorRaw);
    const digest = parseManifestDigest(descriptor.digest, "containerimage.descriptor.digest");
    const mediaTypeRaw = optionalString(descriptor.mediaType);
    if (mediaTypeRaw == null) {
      throw new MetadataRejection("backend descriptor carries no media type");
    }
    const mediaType = ManifestMediaTypeSchema.safeParse(mediaTypeRaw);
    if (!mediaType.success) {
      throw new MetadataRejection(
        `backend descriptor media type is not a manifest/index type: ${mediaTypeRaw}`,
      );
    }
    return {
      digest,
      media_type: mediaType.data,
      config_digest: optionalString(metadata["containerimage.config.digest"]),
      image_name: optionalString(metadata["image.name"]),
    };
  }

  // Fallback: bare container image digest (media type resolved by the verify step).
  const bare = metadata["containerimage.digest"];
  if (bare != null) {
    return {
      digest: parseManifestDigest(bare, "containerimage.digest"),
      media_type: null,
      config_digest: optionalString(metadata["containerimage.config.digest"]),
      image_name: optionalString(metadata["image.name"]),
    };
  }

  throw new MetadataRejection(
    "backend metadata carries only a config image ID / tag / nothing usable as a manifest digest",
  );
}

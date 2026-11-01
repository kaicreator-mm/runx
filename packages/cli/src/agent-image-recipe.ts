/**
 * A01 — official ZCode agent image recipe and provider size provenance.
 *
 * v0.6.3 #634: a ~1.1 GiB rootfs was baked through instance CreateImage into a
 * 40 GiB long-term image because the provider snapshot covers the WHOLE source
 * system disk (floored by the instance type), not the used bytes. This module
 * pins the repeatable small-image build (Alpine + Node >= 24 + official ZCode
 * AppImage, compressed qcow2 imported at the documented provider floor) and
 * the three-layer size attribution (in-guest root disk vs image metadata vs
 * snapshot size/cost) that must distinguish those layers before any image is
 * registered.
 *
 * Pure contract only: no network, no clock, no provider calls. The executable
 * E3 drivers live in scripts/image/agent-zcode-build.mjs (build recipe) and
 * scripts/image/agent-zcode-provenance.mjs (evidence collection + offline
 * attribution); their classification must stay semantically identical to
 * `classifyImageSizeDiscrepancy` below.
 */
import { EcfError, NodeImageRevisionSchema, NODE_IMAGE_SYSTEM_DISK_TARGET_GIB } from "@ecf/contracts";
import type { NodeImageRevision } from "@ecf/contracts";
import { z } from "zod";

const SHA256_RE = /^[a-f0-9]{64}$/;
const SHA512_RE = /^[a-f0-9]{128}$/;
const GPG_FPR_RE = /^[0-9A-F]{40}$/;
/** DescribeImages Size vs expected disk tolerance (GiB) — provider rounding. */
export const SIZE_TOLERANCE_GIB = 1;

/** Official ZCode artifact pin (https://zcode.z.ai/en#all-downloads). */
export const AgentImageArtifactSchema = z.object({
  kind: z.enum(["appimage", "deb", "rpm"]),
  arch: z.enum(["x86_64", "arm64"]),
  version: z.string().min(1),
  url: z.string().url().refine((u) => u.startsWith("https://"), "artifact URL must be https"),
  /**
   * sha256 measured over the artifact bytes at VERIFIED DOWNLOAD time. The
   * publisher publishes no sidecar checksums for these artifacts, so the
   * digest is a measured transport fact, not a publisher claim; the build
   * driver fail-closes when it is missing.
   */
  sha256: z.string().regex(SHA256_RE),
  checksum_source: z.string().default("measured at verified download; publisher publishes no sidecar checksum"),
});
export type AgentImageArtifact = z.infer<typeof AgentImageArtifactSchema>;

/** Publisher-verified Alpine cloud base pin (I001 trust model). */
export const AgentImageBaseSchema = z.object({
  version: z.string().min(1),
  url: z.string().url(),
  trusted_sha512: z.string().regex(SHA512_RE),
  publisher_key_fingerprint: z.string().regex(GPG_FPR_RE),
  publisher_key_file: z.string().min(1),
});
export type AgentImageBase = z.infer<typeof AgentImageBaseSchema>;

/** The single frozen build recipe for the ZCode agent image (§7.5 sizing). */
export const AgentImageRecipeSchema = z.object({
  recipe_id: z.string().min(1).regex(/^[a-z0-9][a-z0-9._-]*$/),
  alpine_base: AgentImageBaseSchema,
  node: z.object({
    version: z.string().min(1),
    sha256: z.string().regex(SHA256_RE),
    checksum_source: z.string().min(1),
  }),
  zcode: AgentImageArtifactSchema,
  /** Compressed qcow2 virtual size ceiling — keeps the rootfs small. */
  qcow2_virtual_max_gib: z.number().positive().max(NODE_IMAGE_SYSTEM_DISK_TARGET_GIB).default(3),
  /** ImportImage DiskImageSize — the documented provider floor for Linux. */
  import_disk_gib: z.literal(NODE_IMAGE_SYSTEM_DISK_TARGET_GIB),
  notes: z.string().default(""),
});
export type AgentImageRecipe = z.infer<typeof AgentImageRecipeSchema>;

export const IMAGE_BUILD_PATHS = ["importimage_qcow2", "createimage_from_instance"] as const;
export type ImageBuildPath = (typeof IMAGE_BUILD_PATHS)[number];

/** Layer 1 — in-guest truth (df/lsblk report fetched from a running instance). */
export const GuestRootDiskSchema = z
  .object({
    fs_size_gib: z.number().positive(),
    fs_used_gib: z.number().nonnegative(),
    reported_at: z.string().min(1),
    source: z.string().min(1),
  })
  .refine((g) => g.fs_used_gib <= g.fs_size_gib, {
    message: "fs_used_gib cannot exceed fs_size_gib",
    path: ["fs_used_gib"],
  });
export type GuestRootDisk = z.infer<typeof GuestRootDiskSchema>;

/** Layer 2 — provider image metadata (DescribeImages). */
export const ImageMetadataLayerSchema = z.object({
  provider: z.string().min(1),
  region: z.string().min(1),
  image_id: z.string().min(1),
  size_gib: z.number().positive(),
  boot_mode: z.string().nullish(),
  creation_time: z.string().min(1),
  build_path: z.enum(IMAGE_BUILD_PATHS),
  /** ImportImage DiskImageSize actually requested (import path only). */
  requested_disk_gib: z.number().positive().nullish(),
});
export type ImageMetadataLayer = z.infer<typeof ImageMetadataLayerSchema>;

/** Layer 3 — provider snapshot behind the image (DescribeSnapshots). */
export const SnapshotLayerSchema = z.object({
  snapshot_id: z.string().min(1),
  size_gib: z.number().positive(),
  creation_time: z.string().min(1),
});
export type SnapshotLayer = z.infer<typeof SnapshotLayerSchema>;

/** Optional — actual source system disk of the builder (DescribeDisks). */
export const SourceDiskLayerSchema = z.object({
  instance_id: z.string().min(1),
  disk_gib: z.number().positive(),
  category: z.string().min(1),
});
export type SourceDiskLayer = z.infer<typeof SourceDiskLayerSchema>;

export const ImageSizeEvidenceSchema = z.object({
  guest_root_disk: GuestRootDiskSchema,
  image_metadata: ImageMetadataLayerSchema,
  snapshot: SnapshotLayerSchema.nullish(),
  source_disk: SourceDiskLayerSchema.nullish(),
  /** System disk size requested by the build recipe, when known. */
  requested_system_disk_gib: z.number().positive().nullish(),
  /** Snapshot storage unit price (currency/GiB/month); cost omitted when null. */
  snapshot_unit_price_per_gib_month: z.number().positive().nullish(),
});
export type ImageSizeEvidence = z.infer<typeof ImageSizeEvidenceSchema>;

export type SizeVerdict =
  | "consistent_small"
  | "disk_size_bound"
  | "snapshot_full_disk"
  | "unexpected_expansion"
  | "insufficient_evidence";

export interface SizeAttribution {
  verdict: SizeVerdict;
  observed_gib: number | null;
  expected_gib: number | null;
  /** Snapshot monthly storage cost, only when a unit price was supplied. */
  snapshot_monthly_cost: number | null;
  missing_layers: string[];
  /** True when the actual provider disk exceeded the requested build size. */
  disk_floor_override: boolean;
  explanation: string;
}

function approxEqual(a: number, b: number): boolean {
  return Math.abs(a - b) <= SIZE_TOLERANCE_GIB;
}

/**
 * The #634 attribution core. Fail-closed: without the guest report AND image
 * metadata AND the snapshot record the verdict is `insufficient_evidence` and
 * callers must NOT claim any size attribution or register the image.
 */
export function classifyImageSizeDiscrepancy(evidence: ImageSizeEvidence): SizeAttribution {
  const missing: string[] = [];
  if (!evidence.guest_root_disk) missing.push("guest_root_disk");
  if (!evidence.image_metadata) missing.push("image_metadata");
  if (!evidence.snapshot) missing.push("snapshot");
  const attribution: SizeAttribution = {
    verdict: missing.length > 0 ? "insufficient_evidence" : "unexpected_expansion",
    observed_gib: evidence.image_metadata?.size_gib ?? null,
    expected_gib: null,
    snapshot_monthly_cost:
      evidence.snapshot && evidence.snapshot_unit_price_per_gib_month != null
        ? Math.round(evidence.snapshot.size_gib * evidence.snapshot_unit_price_per_gib_month * 1e4) / 1e4
        : null,
    missing_layers: missing,
    disk_floor_override:
      evidence.requested_system_disk_gib != null &&
      evidence.image_metadata != null &&
      evidence.image_metadata.size_gib > evidence.requested_system_disk_gib + SIZE_TOLERANCE_GIB,
    explanation: "",
  };
  if (attribution.verdict === "insufficient_evidence") {
    attribution.explanation = `missing provider-level layers: ${missing.join(", ")} — no size attribution may be claimed`;
    return attribution;
  }
  const { image_metadata, guest_root_disk, snapshot, source_disk } = {
    image_metadata: evidence.image_metadata as ImageMetadataLayer,
    guest_root_disk: evidence.guest_root_disk,
    snapshot: evidence.snapshot as SnapshotLayer,
    source_disk: evidence.source_disk ?? null,
  };
  const parts: string[] = [
    `rootfs fs=${guest_root_disk.fs_size_gib}GiB used=${guest_root_disk.fs_used_gib}GiB`,
    `image=${image_metadata.size_gib}GiB (${image_metadata.build_path})`,
    `snapshot=${snapshot.size_gib}GiB`,
  ];
  if (attribution.disk_floor_override) {
    parts.push(`requested=${evidence.requested_system_disk_gib}GiB but provider returned ${image_metadata.size_gib}GiB`);
  }
  if (image_metadata.build_path === "importimage_qcow2") {
    attribution.expected_gib = image_metadata.requested_disk_gib ?? null;
    if (attribution.expected_gib != null && approxEqual(image_metadata.size_gib, attribution.expected_gib)) {
      attribution.verdict = "consistent_small";
      attribution.explanation =
        `import path bound at ${attribution.expected_gib}GiB disk; used bytes (${guest_root_disk.fs_used_gib}GiB) do not expand the image — ${parts.join("; ")}`;
      return attribution;
    }
    attribution.explanation =
      `import path expected ~${attribution.expected_gib ?? "?"}GiB but provider reports ${image_metadata.size_gib}GiB — ${parts.join("; ")}`;
    return attribution;
  }
  // createimage_from_instance: the snapshot covers the whole SOURCE system
  // disk, so expected == source disk size, never used bytes.
  attribution.expected_gib = source_disk?.disk_gib ?? guest_root_disk.fs_size_gib;
  if (approxEqual(image_metadata.size_gib, attribution.expected_gib)) {
    attribution.verdict = "disk_size_bound";
    attribution.explanation =
      `snapshot equals the full source system disk (${attribution.expected_gib}GiB), not the ${guest_root_disk.fs_used_gib}GiB actually used — shrink the SOURCE disk or switch to the import path — ${parts.join("; ")}`;
    return attribution;
  }
  if (image_metadata.size_gib > attribution.expected_gib + SIZE_TOLERANCE_GIB) {
    attribution.verdict = "snapshot_full_disk";
    attribution.explanation =
      `image (${image_metadata.size_gib}GiB) exceeds even the observed source disk layer (${attribution.expected_gib}GiB) — provider expanded beyond every observed layer; rootfs content (${guest_root_disk.fs_used_gib}GiB used) is not the cause — ${parts.join("; ")}`;
    return attribution;
  }
  attribution.explanation =
    `image ${image_metadata.size_gib}GiB is below the expected ${attribution.expected_gib}GiB source disk — re-collect evidence — ${parts.join("; ")}`;
  return attribution;
}

/** Fail-closed gate: only a consistently small attributed image may register. */
export function assertConsistentSmall(attribution: SizeAttribution): void {
  if (attribution.verdict !== "consistent_small") {
    throw new EcfError(
      "validation",
      `image size attribution is ${attribution.verdict}, not consistent_small — registration refused`,
      attribution,
    );
  }
}

export interface AgentImageRevisionInput {
  recipe: AgentImageRecipe;
  /** sha256 of the compressed output qcow2 (the digest anchor). */
  qcow2_sha256: string;
  provider: string;
  region: string;
  image_id: string;
  created_at: string;
  attribution: SizeAttribution;
}

/**
 * Emit the CP registry record for the built image (NodeImageRevision, §12.2).
 * Refuses to build a record from a non-consistent attribution or when the
 * qcow2 digest is not a real measurement.
 */
export function buildAgentImageRevision(input: AgentImageRevisionInput): NodeImageRevision {
  assertConsistentSmall(input.attribution);
  if (!SHA256_RE.test(input.qcow2_sha256)) {
    throw new EcfError("validation", "qcow2_sha256 must be a measured sha256 digest");
  }
  return NodeImageRevisionSchema.parse({
    revision_id: `ni-${input.recipe.recipe_id}-${input.created_at.slice(0, 10).replaceAll("-", "")}`,
    created_at: input.created_at,
    build_source: `a01:${input.recipe.recipe_id}`,
    node_agent_version: `zcode ${input.recipe.zcode.version} + node ${input.recipe.node.version}`,
    system_disk_gib: input.recipe.import_disk_gib,
    images: [{ provider: input.provider, region: input.region, image_id: input.image_id }],
    digest: input.qcow2_sha256,
    hot_layers: [],
    notes: `${input.recipe.notes} size=consistent_small import=${input.recipe.import_disk_gib}GiB zcode=${input.recipe.zcode.version}@${input.recipe.zcode.sha256.slice(0, 12)}`.trim(),
  });
}

/** Deterministic size gate over the compressed build output. */
export function assertQcow2VirtualSize(virtual_size_bytes: number, recipe: AgentImageRecipe): void {
  const gib = virtual_size_bytes / 2 ** 30;
  if (!(gib > 0) || gib > recipe.qcow2_virtual_max_gib) {
    throw new EcfError(
      "validation",
      `qcow2 virtual size ${gib.toFixed(2)}GiB exceeds recipe ceiling ${recipe.qcow2_virtual_max_gib}GiB`,
    );
  }
}

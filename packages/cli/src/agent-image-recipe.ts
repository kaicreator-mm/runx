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
/** FullSnapshotSizeInBytes is exact byte evidence; do not reuse the 1 GiB capacity tolerance. */
export const SNAPSHOT_DATA_TOLERANCE_GIB = 0.01;

/**
 * Official ZCode artifact pin (https://zcode.z.ai/en#all-downloads).
 * kind selects the Linux packaging route: "appimage" (Alpine r6 lane, kept as
 * historical evidence — it proved musl/FUSE-incompatible) or "deb" (#847 P1-A:
 * the glibc lane; the official DEB bundles the headless agent CLI under
 * resources/glm/zcode.cjs, locally proven on Ubuntu 24.04 + Node 24).
 */
export const AgentImageArtifactSchema = z
  .object({
    kind: z.enum(["appimage", "deb"]),
    arch: z.literal("x86_64"),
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
  })
  .refine(
    (a) => {
      let parsed: URL;
      try {
        parsed = new URL(a.url);
      } catch {
        return false;
      }
      if (parsed.hostname !== "cdn-zcode.z.ai") return false;
      return (
        parsed.pathname ===
        `/zcode/electron/releases/${a.version}/linux-x64/ZCode-${a.version}-linux-x64.${a.kind === "deb" ? "deb" : "AppImage"}`
      );
    },
    { message: "artifact URL must match the official cdn-zcode.z.ai release path for the pinned version, architecture and packaging kind" },
  );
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

/**
 * Publisher-verified Ubuntu minimal cloud base pin (#847 P1-A glibc lane).
 * Dated, immutable release directory (never the moving release/ pointer);
 * SHA256SUMS is GPG-signed by the UEC image signing key.
 */
export const AgentImageUbuntuBaseSchema = z
  .object({
    version: z.string().min(1),
    url: z.string().url(),
    trusted_sha256: z.string().regex(SHA256_RE),
    publisher_key_fingerprint: z.string().regex(GPG_FPR_RE),
    publisher_key_file: z.string().min(1),
  })
  .refine(
    (b) => {
      try {
        const parsed = new URL(b.url);
        return (
          parsed.hostname === "cloud-images.ubuntu.com" &&
          /^\/minimal\/releases\/noble\/release-\d{8}\/ubuntu-24\.04-minimal-cloudimg-amd64\.img$/.test(parsed.pathname)
        );
      } catch {
        return false;
      }
    },
    { message: "ubuntu_base.url must be the dated official minimal noble cloud image (release-YYYYMMDD), not a moving pointer" },
  );
export type AgentImageUbuntuBase = z.infer<typeof AgentImageUbuntuBaseSchema>;

/**
 * Cell worker bootstrap entry (#825): the baked openrc service + dispatcher
 * that makes the image self-bootstrapping. Replaces every dependency on
 * cloud-vendor user-data/cloud-init (the A01 E3 proved the Alpine nocloud
 * cloud-init ships zero datasource classes). Star topology: the entry's ONLY
 * peer is the Cell's central runx instance — it mounts that instance's NFS
 * export, reads its per-worker manifest and dispatches by kind. Task kinds
 * (woodpecker-agent / zcode-llm-agent / cell-runtime) live in manifests and
 * NFS-staged handlers, never in image variants.
 */
export const AgentImageEntrySchema = z
  .object({
    entry_version: z.string().min(1).max(32).default("1"),
    /**
     * The Cell runx instance's NFS export, e.g. "cell-runx.internal:/export/cell"
     * or "172.30.0.10:/export/cell". No userinfo, no scheme, no query — the
     * entry treats this as its sole network + storage rendezvous.
     */
    cell_nfs_endpoint: z
      .string()
      .min(1)
      .max(256)
      .refine((v) => /^[0-9A-Za-z][0-9A-Za-z._-]*:[^\s@?]+$/.test(v) && !v.includes("://"), "must be host:/export/path without credentials"),
    /** Bounded fail-closed boot budget (metadata + mount + manifest) in seconds. */
    boot_timeout_seconds: z.number().int().min(30).max(600).default(120),
  })
  .strict();
export type AgentImageEntry = z.infer<typeof AgentImageEntrySchema>;

/**
 * The single frozen build recipe for the ZCode agent image (§7.5 sizing).
 * Exactly one base lane: alpine_base (musl/AppImage, historical r6 evidence)
 * or ubuntu_base (glibc + official DEB, #847 P1-A). The Node tarball flavor
 * follows the lane: musl for Alpine, glibc x64 for Ubuntu.
 */
export const AgentImageRecipeSchema = z
  .object({
    recipe_id: z.string().min(1).regex(/^[a-z0-9][a-z0-9._-]*$/),
    alpine_base: AgentImageBaseSchema.optional(),
    ubuntu_base: AgentImageUbuntuBaseSchema.optional(),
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
    /** #825: manifest-driven Cell bootstrap entry (absent = legacy A01 image). */
    agent_entry: AgentImageEntrySchema.optional(),
    notes: z.string().default(""),
  })
  .superRefine((r, ctx) => {
    if ((r.alpine_base ? 1 : 0) + (r.ubuntu_base ? 1 : 0) !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["alpine_base"],
        message: "exactly one of alpine_base or ubuntu_base must be pinned",
      });
    }
    if (r.ubuntu_base != null && r.zcode.kind !== "deb") {
      ctx.addIssue({
        code: "custom",
        path: ["zcode"],
        message: "the ubuntu_base (glibc) lane requires the official DEB packaging (kind=deb)",
      });
    }
    if (r.alpine_base != null && r.zcode.kind !== "appimage") {
      ctx.addIssue({
        code: "custom",
        path: ["zcode"],
        message: "the alpine_base lane pins the historical AppImage packaging (kind=appimage)",
      });
    }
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

export const ImageDiskMappingSchema = z.object({
  type: z.enum(["system", "data"]),
  device: z.string().min(1),
  size_gib: z.number().positive(),
  snapshot_id: z.string().min(1),
});
export type ImageDiskMapping = z.infer<typeof ImageDiskMappingSchema>;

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
  /** Complete DiskDeviceMappings read from DescribeImages; every snapshot is required. */
  disk_mappings: z.array(ImageDiskMappingSchema).min(1),
});
export type ImageMetadataLayer = z.infer<typeof ImageMetadataLayerSchema>;

/** Layer 3 — provider snapshot behind the image (DescribeSnapshots). */
export const SnapshotLayerSchema = z.object({
  snapshot_id: z.string().min(1),
  disk_type: z.enum(["system", "data"]),
  device: z.string().min(1),
  /** Logical source disk capacity returned by DescribeSnapshots, in GiB. */
  source_disk_gib: z.number().positive(),
  /** Full snapshot data size returned by DescribeSnapshots, in bytes. */
  full_snapshot_size_bytes: z.number().int().positive().refine(Number.isSafeInteger),
  status: z.literal("accomplished"),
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
  /** Complete snapshot set corresponding one-to-one with image_metadata.disk_mappings. */
  snapshots: z.array(SnapshotLayerSchema).min(1),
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
export function classifyImageSizeDiscrepancy(input: ImageSizeEvidence): SizeAttribution {
  const parsed = ImageSizeEvidenceSchema.safeParse(input);
  if (!parsed.success) {
    const invalid = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".") || "evidence"))];
    return {
      verdict: "insufficient_evidence",
      observed_gib: input.image_metadata?.size_gib ?? null,
      expected_gib: null,
      snapshot_monthly_cost: null,
      missing_layers: invalid,
      disk_floor_override:
        input.requested_system_disk_gib != null &&
        typeof input.image_metadata?.size_gib === "number" &&
        Number.isFinite(input.image_metadata.size_gib) &&
        input.image_metadata.size_gib > input.requested_system_disk_gib + SIZE_TOLERANCE_GIB,
      explanation: "invalid or incomplete provider evidence: " + invalid.join(", ") + " — no size attribution may be claimed",
    };
  }

  const evidence = parsed.data;
  const { image_metadata, guest_root_disk, snapshots } = evidence;
  const mappings = image_metadata.disk_mappings;
  const approxEqual = (a: number, b: number): boolean => Math.abs(a - b) <= SIZE_TOLERANCE_GIB;
  const snapshotBytes = snapshots.reduce((total, snapshot) => total + snapshot.full_snapshot_size_bytes, 0);
  const snapshotFullSizeGib = snapshotBytes / 2 ** 30;
  const attribution: SizeAttribution = {
    verdict: "unexpected_expansion",
    observed_gib: image_metadata.size_gib,
    expected_gib: null,
    snapshot_monthly_cost:
      evidence.snapshot_unit_price_per_gib_month != null
        ? Math.round(snapshotFullSizeGib * evidence.snapshot_unit_price_per_gib_month * 1e4) / 1e4
        : null,
    missing_layers: [],
    disk_floor_override:
      evidence.requested_system_disk_gib != null &&
      image_metadata.size_gib > evidence.requested_system_disk_gib + SIZE_TOLERANCE_GIB,
    explanation: "",
  };
  if (!Number.isSafeInteger(snapshotBytes) || snapshotBytes <= 0) {
    attribution.verdict = "insufficient_evidence";
    attribution.missing_layers.push("snapshot_full_size_bytes_total");
    attribution.snapshot_monthly_cost = null;
    attribution.explanation = "aggregate FullSnapshotSizeInBytes is outside the safe integer range — no size attribution may be claimed";
    return attribution;
  }

  const mappingIds = mappings.map((mapping) => mapping.snapshot_id);
  const snapshotIds = snapshots.map((snapshot) => snapshot.snapshot_id);
  const uniqueMappingIds = new Set(mappingIds);
  const uniqueSnapshotIds = new Set(snapshotIds);
  const snapshotsById = new Map(snapshots.map((snapshot) => [snapshot.snapshot_id, snapshot]));
  const completeMapping =
    uniqueMappingIds.size === mappingIds.length &&
    uniqueSnapshotIds.size === snapshotIds.length &&
    mappingIds.length === snapshotIds.length &&
    mappingIds.every((id) => uniqueSnapshotIds.has(id)) &&
    mappings.every((mapping) => {
      const snapshot = snapshotsById.get(mapping.snapshot_id);
      return (
        snapshot != null &&
        snapshot.disk_type === mapping.type &&
        snapshot.device === mapping.device &&
        approxEqual(snapshot.source_disk_gib, mapping.size_gib)
      );
    });

  if (!completeMapping) {
    attribution.verdict = "insufficient_evidence";
    attribution.missing_layers.push("complete_snapshot_mapping");
    attribution.explanation =
      "DescribeImages disk mappings and DescribeSnapshots evidence are not a complete one-to-one match — no size attribution may be claimed";
    return attribution;
  }

  const systemMappings = mappings.filter((mapping) => mapping.type === "system");
  const dataMappings = mappings.filter((mapping) => mapping.type === "data");
  if (systemMappings.length !== 1 || dataMappings.length !== 0 || mappings.length !== 1) {
    attribution.explanation =
      "A01 accepts exactly one system-disk mapping and no data-disk mappings; observed " +
      mappings.length + " mapping(s), system=" + systemMappings.length + ", data=" + dataMappings.length;
    return attribution;
  }

  const systemMapping = systemMappings[0];
  if (!systemMapping) {
    attribution.verdict = "insufficient_evidence";
    attribution.missing_layers.push("system_mapping");
    attribution.explanation = "system disk mapping is missing";
    return attribution;
  }
  const systemSnapshot = snapshotsById.get(systemMapping.snapshot_id);
  if (!systemSnapshot) {
    attribution.verdict = "insufficient_evidence";
    attribution.missing_layers.push("system_snapshot");
    attribution.explanation = "system snapshot evidence is missing";
    return attribution;
  }

  const parts = [
    "rootfs fs=" + guest_root_disk.fs_size_gib + "GiB used=" + guest_root_disk.fs_used_gib + "GiB",
    "image=" + image_metadata.size_gib + "GiB (" + image_metadata.build_path + ")",
    "system-disk=" + systemSnapshot.source_disk_gib + "GiB",
    "full-snapshot-data=" + snapshotFullSizeGib.toFixed(4) + "GiB",
  ];
  if (attribution.disk_floor_override) {
    parts.push(
      "requested=" + evidence.requested_system_disk_gib + "GiB but provider returned " + image_metadata.size_gib + "GiB",
    );
  }

  if (image_metadata.build_path === "importimage_qcow2") {
    attribution.expected_gib = image_metadata.requested_disk_gib ?? null;
    if (attribution.expected_gib == null) {
      attribution.explanation = "import path is missing requested_disk_gib — " + parts.join("; ");
      return attribution;
    }
    const requested = attribution.expected_gib;
    if (
      !approxEqual(image_metadata.size_gib, requested) ||
      !approxEqual(systemMapping.size_gib, requested) ||
      !approxEqual(systemSnapshot.source_disk_gib, requested)
    ) {
      attribution.explanation =
        "import path image, mapping and source-disk sizes must all match the requested " +
        requested + "GiB floor — " + parts.join("; ");
      return attribution;
    }
    if (snapshotFullSizeGib > requested + SNAPSHOT_DATA_TOLERANCE_GIB) {
      attribution.explanation =
        "full snapshot data size exceeds the requested import disk bound — " + parts.join("; ");
      return attribution;
    }
    attribution.verdict = "consistent_small";
    attribution.explanation =
      "import path is bounded at " + requested + "GiB; image metadata and the complete system snapshot mapping agree, and full snapshot data remains within the bound — " +
      parts.join("; ");
    return attribution;
  }

  // CreateImage attribution requires the actual provider system-disk record;
  // guest filesystem size is not a substitute for source virtual-disk size.
  if (!evidence.source_disk) {
    attribution.verdict = "insufficient_evidence";
    attribution.missing_layers.push("source_disk");
    attribution.explanation =
      "createimage_from_instance requires DescribeDisks source system-disk evidence; guest filesystem size is not a substitute";
    return attribution;
  }

  attribution.expected_gib = evidence.source_disk.disk_gib;
  if (
    approxEqual(image_metadata.size_gib, attribution.expected_gib) &&
    approxEqual(systemSnapshot.source_disk_gib, attribution.expected_gib)
  ) {
    if (snapshotFullSizeGib > attribution.expected_gib + SNAPSHOT_DATA_TOLERANCE_GIB) {
      attribution.verdict = "snapshot_full_disk";
      attribution.explanation =
        "full snapshot data exceeds the observed source system-disk capacity — " + parts.join("; ");
      return attribution;
    }
    attribution.verdict = "disk_size_bound";
    attribution.explanation =
      "snapshot/image size is bound to the full source system disk (" + attribution.expected_gib +
      "GiB), not the " + guest_root_disk.fs_used_gib + "GiB actually used — switch to the import path or shrink the source disk — " +
      parts.join("; ");
    return attribution;
  }
  if (
    image_metadata.size_gib > attribution.expected_gib + SIZE_TOLERANCE_GIB ||
    systemSnapshot.source_disk_gib > attribution.expected_gib + SIZE_TOLERANCE_GIB ||
    snapshotFullSizeGib > attribution.expected_gib + SIZE_TOLERANCE_GIB
  ) {
    attribution.verdict = "snapshot_full_disk";
    attribution.explanation =
      "image or snapshot exceeds the observed source system-disk capacity — rootfs used bytes are not a sufficient attribution — " +
      parts.join("; ");
    return attribution;
  }
  attribution.explanation =
    "image and source-disk evidence disagree; re-collect provider evidence — " + parts.join("; ");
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

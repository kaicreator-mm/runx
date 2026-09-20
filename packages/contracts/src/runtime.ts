/**
 * Runtime (§7.4) and Node Image (§7.5, §12) contracts.
 *
 * Runtime identity is an immutable OCI digest. Node OS and Runtime OS need not
 * match. The Node Image is the host environment of a compute node — it is NOT
 * a Runtime.
 */
import { z } from "zod";
import { TimestampSchema } from "./common.ts";
import { ArchSchema } from "./compute.ts";

export const OciDigestSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/, "must be an OCI sha256 digest");
export type OciDigest = z.infer<typeof OciDigestSchema>;

export const LibcSchema = z.enum(["glibc", "musl", "other"]);
export type Libc = z.infer<typeof LibcSchema>;

/** What a JobSpec references: image name + exact digest (§7.1 runtime block). */
export const RuntimeRefSchema = z.object({
  image: z.string().min(1),
  digest: OciDigestSchema,
});
export type RuntimeRef = z.infer<typeof RuntimeRefSchema>;

/** Full immutable runtime description (§7.4). */
export const RuntimeRevisionSchema = z.object({
  name: z.string(),
  digest: OciDigestSchema,
  image: z.string(),
  arch: ArchSchema,
  libc: LibcSchema.default("glibc"),
  requirements: z
    .object({
      kernel_min: z.string().nullish(),
      kvm: z.boolean().default(false),
    })
    .prefault({}),
  size_bytes: z.number().int().nonnegative().nullish(),
  description: z.string().default(""),
  registered_at: TimestampSchema.nullish(),
});
export type RuntimeRevision = z.infer<typeof RuntimeRevisionSchema>;

/** Reference to a node image revision by id (offers/leases carry the id). */
export const NodeImageRevisionRefSchema = z.object({
  revision_id: z.string(),
  provider_image_id: z.string().nullish(),
});
export type NodeImageRevisionRef = z.infer<typeof NodeImageRevisionRefSchema>;

export const NodeImageEntrySchema = z.object({
  provider: z.string(),
  region: z.string(),
  image_id: z.string(),
});
export type NodeImageEntry = z.infer<typeof NodeImageEntrySchema>;

/** System disk target for node images (§7.5): ~5 GiB. */
export const NODE_IMAGE_SYSTEM_DISK_TARGET_GIB = 5;

/**
 * A published node image revision (§12.2). Production workers MUST use a
 * fixed revision — never "latest public image" at run time (AC5).
 */
export const NodeImageRevisionSchema = z.object({
  revision_id: z.string(),
  created_at: TimestampSchema,
  build_source: z.string().default(""),
  kernel: z.string().default(""),
  container_runtime: z.string().default(""),
  node_agent_version: z.string().default(""),
  system_disk_gib: z.number().positive().default(NODE_IMAGE_SYSTEM_DISK_TARGET_GIB),
  /** Per-provider/region image ids produced by this build. */
  images: z.array(NodeImageEntrySchema).default([]),
  digest: z.string().nullish(),
  /** Pre-pulled hot OCI layers — cache only, never identity (§12.3). */
  hot_layers: z.array(z.string()).default([]),
  notes: z.string().default(""),
});
export type NodeImageRevision = z.infer<typeof NodeImageRevisionSchema>;

export function nodeImageFor(revision: NodeImageRevision, provider: string, region: string): string | undefined {
  return revision.images.find((i) => i.provider === provider && i.region === region)?.image_id;
}

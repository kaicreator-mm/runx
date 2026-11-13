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
 * M03 (#657): closed vocabulary of optional NodeImage Agent capabilities.
 * v0.6.3 defines exactly one vocabulary entry — the journal-driven agent-task
 * consumer arrives in a later bounded task that will extend this enum
 * additively. A binary that does not know a capability string rejects the
 * serialized revision at decode (fail-closed), and launch additionally
 * refuses revisions declaring capabilities the control plane does not yet
 * support (see control-plane `config.ts` launch gate).
 */
export const NodeImageAgentCapabilitySchema = z.enum(["agent_task_journal"]);
export type NodeImageAgentCapability = z.infer<typeof NodeImageAgentCapabilitySchema>;

/**
 * M03: optional, backward-compatible Agent capability metadata on a
 * NodeImageRevision. Legacy serialized revisions carry no `agent_capabilities`
 * key and continue to decode unchanged; unknown capability strings are
 * rejected by the closed enum at decode time.
 */
export const NodeImageAgentCapabilitiesSchema = z
  .object({
    features: z.array(NodeImageAgentCapabilitySchema).max(16).default([]),
  })
  .strict();
export type NodeImageAgentCapabilities = z.infer<typeof NodeImageAgentCapabilitiesSchema>;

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
  /** Provider-read OS family and CPU architecture; absent on legacy revisions. */
  platform: z.enum(["linux", "windows"]).optional(),
  arch: ArchSchema.optional(),
  /** Set only after a provider DescribeImages readback was validated. */
  provider_metadata_verified: z.boolean().optional(),
  system_disk_gib: z.number().positive().default(NODE_IMAGE_SYSTEM_DISK_TARGET_GIB),
  /** Per-provider/region image ids produced by this build. */
  images: z.array(NodeImageEntrySchema).default([]),
  digest: z.string().nullish(),
  /** Pre-pulled hot OCI layers — cache only, never identity (§12.3). */
  hot_layers: z.array(z.string()).default([]),
  notes: z.string().default(""),
  /** M03 (#657): optional Agent capability metadata; absent = legacy revision. */
  agent_capabilities: NodeImageAgentCapabilitiesSchema.nullish(),
});
export type NodeImageRevision = z.infer<typeof NodeImageRevisionSchema>;

export function nodeImageFor(revision: NodeImageRevision, provider: string, region: string): string | undefined {
  return revision.images.find((i) => i.provider === provider && i.region === region)?.image_id;
}

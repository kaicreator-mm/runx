/**
 * RT001 RuntimeRevision Contract (v0.4 Wave 0; L2 §§3–5).
 *
 * The single reusable immutable runtime identity for Generic Job and
 * Environment. The legacy `runtime.ts` projection (RuntimeRef/RuntimeRevision)
 * is a compatibility boundary, not a durable tenant/build registry — this
 * module wraps it with a durable versioned record and a compatible,
 * consumer-neutral projection. Pure contracts only: no buildx subprocess,
 * registry client, storage/Store, network, timers or filesystem code.
 *
 * Boundaries preserved here:
 * - Legacy names in `runtime.ts` are never edited, shadowed or re-exported;
 *   the projection output parses under the existing schemas unchanged.
 * - Immutable manifest digest is a branded kind distinct from config image ID
 *   and mutable tags; because a config ID and a manifest digest can be
 *   lexically identical (`sha256:<64hex>`), a record carrying a manifest
 *   digest must also carry the descriptor kind (`manifest_media_type`,
 *   OCI/Docker manifest or index media types only). Repository + digest is
 *   the materialization identity; a Job and an Environment consume the same
 *   authorized revision projection — no Environment-private type, and no
 *   mandatory revision id for old prebuilt callers.
 * - Terminal failure invariants are schema-enforced: a FAILED record carries
 *   no success facts (repository/digest/media type/provenance), and FAILED /
 *   PUBLICATION_AMBIGUOUS operations carry no success-shaped result and
 *   always a sanitized error; only safe failure facts (error, sanitized
 *   evidence_ref) are preserved.
 * - The input fingerprint conservatively hashes the full submitted context
 *   (including the ignore definition as submitted); .dockerignore parsing
 *   belongs to the backend, never to this contract.
 * - Secret inputs are references to a configured backend capability only;
 *   no field can carry a secret value; unsupported capability fails closed.
 */
import { z } from "zod";
import { IdSchema, TimestampSchema, sha256Hex, stableStringify } from "./common.ts";
import type { Id } from "./common.ts";
import { ArchSchema } from "./compute.ts";
import { OciDigestSchema, LibcSchema, RuntimeRefSchema, RuntimeRevisionSchema } from "./runtime.ts";
import type { RuntimeRef, RuntimeRevision } from "./runtime.ts";

/** Versioned contract identity declared inside the module (no shared registry). */
export const RUNTIME_REVISION_CONTRACT_VERSION = "0.4.0-rt001-r1" as const;

// ---------------------------------------------------------------------------
// Build capability descriptor (backend-provided facts the contract checks).
// ---------------------------------------------------------------------------

export const BuildBackendCapabilitySchema = z.object({
  backend_id: z.string().min(1),
  backend_version: z.string().min(1),
  /** Dockerfile frontend identity (e.g. dockerfile.v1 backend-owned frontend). */
  frontend: z.string().min(1),
  /** Configured secret-reference capability. Unsupported => secret-bearing requests fail closed. */
  secret_references: z.boolean(),
  supported_platforms: z.array(z.string().min(1)).min(1),
});
export type BuildBackendCapability = z.infer<typeof BuildBackendCapabilitySchema>;

export function isPlatformSupported(
  capability: Pick<BuildBackendCapability, "supported_platforms">,
  platform: string,
): boolean {
  return capability.supported_platforms.includes(platform);
}

// ---------------------------------------------------------------------------
// Secret references: names/slots only — never secret values.
// ---------------------------------------------------------------------------

export const BuildSecretRefSchema = z
  .object({
    /** Build-secret name; resolved by the backend against its configured capability. */
    secret_id: z.string().min(1),
    /** Backend capability slot that supplies the material at build time. */
    capability_slot: z.string().min(1),
  })
  .strict();
export type BuildSecretRef = z.infer<typeof BuildSecretRefSchema>;

// ---------------------------------------------------------------------------
// Safe relative Dockerfile path (N08).
// ---------------------------------------------------------------------------

export const DockerfilePathSchema = z
  .string()
  .min(1)
  .refine((p) => !p.startsWith("/") && !p.startsWith("\\") && !/^[A-Za-z]:[\\/]/.test(p), {
    message: "dockerfile path must be relative",
  })
  .refine((p) => !p.split(/[\\/]+/).includes(".."), {
    message: "dockerfile path must not traverse parents",
  });
export type DockerfilePath = z.infer<typeof DockerfilePathSchema>;

// ---------------------------------------------------------------------------
// BuildSource / BuildRequest (L2 §4/§5).
// ---------------------------------------------------------------------------

export const BuildSourceSchema = z.object({
  source_id: IdSchema,
  tenant: z.string().default("default"),
  /** Immutable context snapshot reference (tenant-scoped object key, never a client path). */
  context_ref: z.string().min(1),
  /** Hash of the full submitted context bytes including the ignore definition as submitted. */
  context_hash: z.string().min(1),
  /** Safe relative path of the Dockerfile inside the context. */
  dockerfile_path: DockerfilePathSchema,
  /** Authenticated uploader identity. */
  uploaded_by: z.string().min(1),
  /** Immutable source revision (e.g. git sha) when revisioned; absent for plain uploads. */
  source_revision: z.string().nullish(),
});
export type BuildSource = z.infer<typeof BuildSourceSchema>;

export const BuildRequestSchema = z.object({
  request_id: IdSchema,
  source: BuildSourceSchema,
  /** Public build arguments only (normalized by the fingerprint); secrets are refs below. */
  target: z.string().nullish(),
  args: z.record(z.string(), z.string()).default({}),
  platform: z.string().min(1),
  secrets: z.array(BuildSecretRefSchema).default([]),
});
export type BuildRequest = z.infer<typeof BuildRequestSchema>;

/** Request admission before any build/READY predicate: platform + fail-closed secrets. */
export type BuildAdmission = { admitted: true } | { admitted: false; reason: string };

export function admitBuildRequest(
  capability: Pick<BuildBackendCapability, "supported_platforms" | "secret_references">,
  request: Pick<BuildRequest, "platform" | "secrets">,
): BuildAdmission {
  if (!isPlatformSupported(capability, request.platform)) {
    return { admitted: false, reason: `platform ${request.platform} is not supported by this backend` };
  }
  if (request.secrets.length > 0 && !capability.secret_references) {
    return { admitted: false, reason: "backend has no configured secret-reference capability" };
  }
  return { admitted: true };
}

// ---------------------------------------------------------------------------
// Conservative full-context input fingerprint (P03/N01).
// Hashes the submitted snapshot as-is (ignore definition included); never
// parses .dockerignore. stableStringify sorts keys, so arg object key order
// does not affect identity.
// ---------------------------------------------------------------------------

export interface BuildFingerprintInput {
  context_hash: string;
  dockerfile_path: string;
  target: string | null;
  args: Record<string, string>;
  platform: string;
  backend_id: string;
  frontend: string;
}

export function buildInputFingerprint(input: BuildFingerprintInput): string {
  return sha256Hex(
    stableStringify({
      context_hash: input.context_hash,
      dockerfile_path: input.dockerfile_path,
      target: input.target ?? null,
      args: input.args,
      platform: input.platform,
      backend_id: input.backend_id,
      frontend: input.frontend,
    }),
  );
}

// ---------------------------------------------------------------------------
// Distinct digest kinds (R4, repaired per R4b): the immutable OCI manifest
// digest and the config image ID are mutually non-assignable branded kinds.
// Lexically a config ID and a manifest digest can both be `sha256:<64hex>`,
// so any value recorded as a manifest digest must also carry the descriptor
// kind: `manifest_media_type`, restricted to OCI/Docker manifest or index
// media types. A record-level check additionally forbids the same value in
// both digest fields.
// ---------------------------------------------------------------------------

/** Immutable OCI manifest digest — the only digest kind that is a materialization identity. */
export const ManifestDigestSchema = OciDigestSchema.brand<"RT001ManifestDigest">();
export type ManifestDigest = z.infer<typeof ManifestDigestSchema>;

/** Config image ID (build fact): hex with optional sha256: prefix; a branded
 *  kind distinct from ManifestDigest — neither type is assignable to the other. */
export const ConfigImageIdSchema = z
  .string()
  .regex(/^(?:sha256:)?[0-9a-f]{64}$/, "must be a config image id (hex, optional sha256: prefix)")
  .brand<"RT001ConfigImageId">();
export type ConfigImageId = z.infer<typeof ConfigImageIdSchema>;

/** Descriptor kind accompanying a manifest digest: OCI/Docker manifest or
 *  index media types only. Config descriptor media types
 *  (`application/vnd.oci.image.config.v1+json`,
 *  `application/vnd.docker.container.image.v1+json`) are not members, so a
 *  config image ID cannot be kinded as a manifest digest. */
export const ManifestMediaTypeSchema = z.enum([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);
export type ManifestMediaType = z.infer<typeof ManifestMediaTypeSchema>;

// ---------------------------------------------------------------------------
// BuildBackend result port + BuildOperation facts (L2 §4).
// ---------------------------------------------------------------------------

/** BUILDING/PUSHING/PUBLISHED are normal progress; FAILED and PUBLICATION_AMBIGUOUS
 *  are terminal failure facts (build success + push/verify timeout lands here). */
export const BuildOperationPhaseSchema = z.enum([
  "BUILDING",
  "PUSHING",
  "PUBLISHED",
  "FAILED",
  "PUBLICATION_AMBIGUOUS",
]);
export type BuildOperationPhase = z.infer<typeof BuildOperationPhaseSchema>;

/** Success-shaped result descriptor: pushed immutable manifest digest plus
 *  publication facts. Typed (not `unknown`) so terminal failure phases can
 *  provably exclude success-shaped/verified results (R5b). */
export const BuildOperationResultSchema = z
  .object({
    manifest_digest: ManifestDigestSchema,
    manifest_media_type: ManifestMediaTypeSchema,
    publication: z.object({
      complete: z.boolean(),
      platform_verified: z.boolean(),
    }),
  })
  .strict();
export type BuildOperationResult = z.infer<typeof BuildOperationResultSchema>;

export const BuildOperationSchema = z
  .object({
    build_id: IdSchema,
    source_id: IdSchema,
    request_id: IdSchema,
    /** Immutable input fingerprint this operation was admitted with. */
    input_fingerprint: z.string().min(1),
    /** Normalized public target/args/platform (dockerfile builds). */
    target: z.string().nullish(),
    args: z.record(z.string(), z.string()).default({}),
    platform: z.string().min(1),
    backend_id: z.string().min(1),
    backend_version: z.string().min(1),
    frontend: z.string().min(1),
    /** Operation token the completion transaction re-checks (currentness). */
    operation_token: z.string().min(1),
    phase: BuildOperationPhaseSchema.default("BUILDING"),
    /** Private log/evidence refs — never part of any consumer projection. */
    private_log_refs: z.array(z.string()).default([]),
    private_evidence_ref: z.string().nullish(),
    /** Success-shaped result descriptor; forbidden on terminal failure phases. */
    result: BuildOperationResultSchema.nullish(),
    /** Sanitized error fact; required on terminal failure phases. */
    error: z.string().nullish(),
  })
  .superRefine((op, ctx) => {
    // Terminal failure invariants (R5b): failure phases carry no
    // success-shaped facts and always carry a sanitized error/observation.
    if (op.phase === "FAILED") {
      // R5c: literal `result: null` is required — an omitted/undefined
      // result is rejected just like a success-shaped descriptor.
      if (op.result !== null) {
        ctx.addIssue({
          code: "custom",
          message: "FAILED operation requires literal result: null (omitted/undefined or a result descriptor is rejected)",
          path: ["result"],
        });
      }
      if (op.error == null || op.error.trim() === "") {
        ctx.addIssue({ code: "custom", message: "FAILED operation requires a sanitized error", path: ["error"] });
      }
    }
    if (op.phase === "PUBLICATION_AMBIGUOUS") {
      if (op.result != null && op.result.publication.complete && op.result.publication.platform_verified) {
        ctx.addIssue({
          code: "custom",
          message: "ambiguous publication must not carry a complete+verified result descriptor",
          path: ["result"],
        });
      }
      if (op.error == null || op.error.trim() === "") {
        ctx.addIssue({
          code: "custom",
          message: "PUBLICATION_AMBIGUOUS operation requires a sanitized error/observation",
          path: ["error"],
        });
      }
    }
  });
export type BuildOperation = z.infer<typeof BuildOperationSchema>;

/** Port only — RT002 owns backend invocation; the contract owns identity/provenance/currentness. */
export interface BuildBackendResultPort {
  execute(request: BuildRequest, capability: BuildBackendCapability): unknown;
}

// ---------------------------------------------------------------------------
// RuntimeRevisionRecord (L2 §4/§5).
// ---------------------------------------------------------------------------

export const RuntimeSourceKindSchema = z.enum(["dockerfile", "prebuilt"]);
export type RuntimeSourceKind = z.infer<typeof RuntimeSourceKindSchema>;

export const RuntimeRevisionVisibilitySchema = z.enum(["tenant", "shared"]);
export type RuntimeRevisionVisibility = z.infer<typeof RuntimeRevisionVisibilitySchema>;

export const RuntimeRevisionRequirementsSchema = z
  .object({
    /** Explicitly declared or independently measured only — never inferred from a hash (N09). */
    kernel_min: z.string().nullish(),
    libc: LibcSchema.nullish(),
  })
  .prefault({ kernel_min: null, libc: null });
export type RuntimeRevisionRequirements = z.infer<typeof RuntimeRevisionRequirementsSchema>;

export const RuntimeRevisionRecordSchema = z
  .object({
    contract_version: z.literal(RUNTIME_REVISION_CONTRACT_VERSION),
    revision_id: IdSchema,
    tenant: z.string().default("default"),
    visibility: RuntimeRevisionVisibilitySchema.default("tenant"),
    source_kind: RuntimeSourceKindSchema,
    /** dockerfile: source/build identity (required, see superRefine). prebuilt: both absent (index resolution below). */
    source_id: IdSchema.nullish(),
    build_id: IdSchema.nullish(),
    /** Prebuilt-only explicit image-index resolution (required for prebuilt, see superRefine). */
    prebuilt_index: z.string().nullish(),
    /** Selected platform; prebuilt resolution is explicit per platform. */
    platform: z.string().min(1),
    /** Repository without mutable tag (registry host:port allowed); materialization identity is repository@manifest_digest. */
    repository: z
      .string()
      .min(1)
      .refine((r) => !(r.split("/").pop() ?? "").includes(":"), {
        message: "repository must not carry a mutable tag",
      })
      .nullish(),
    /** Immutable OCI manifest digest; absent only on truthful FAILED records (no fabricated digest). */
    manifest_digest: ManifestDigestSchema.nullish(),
    /** Descriptor kind of the manifest digest (R4b) — required whenever manifest_digest
     *  is present; OCI/Docker manifest or index media types only; config media types rejected. */
    manifest_media_type: ManifestMediaTypeSchema.nullish(),
    /** Config image ID — a distinct build fact, validated by its own schema, never the manifest digest. */
    config_image_id: ConfigImageIdSchema.nullish(),
    requirements: RuntimeRevisionRequirementsSchema,
    /** Private provenance/evidence references — never in the consumer projection. */
    provenance_ref: z.string().nullish(),
    evidence_ref: z.string().nullish(),
    created_at: TimestampSchema,
    state: z.enum(["BUILDING", "READY", "FAILED"]).default("BUILDING"),
    /** Publication facts: complete retrievable publication + selected platform verified. */
    publication: z
      .object({
        complete: z.boolean(),
        platform_verified: z.boolean(),
        verified_at: TimestampSchema.nullish(),
      })
      .prefault({ complete: false, platform_verified: false, verified_at: null }),
    /** Current build token / input fingerprint at READY; completion re-checks them. */
    build_token: z.string().nullish(),
    input_fingerprint: z.string().nullish(),
    /** Sanitized failure fact preserved on non-READY outcomes (F05). */
    error: z.string().nullish(),
  })
  .superRefine((record, ctx) => {
    // Identity fields are required once the revision is a real candidate
    // (BUILDING/READY); a FAILED build truthfully has neither.
    if (record.state !== "FAILED") {
      if (record.repository == null) {
        ctx.addIssue({ code: "custom", message: "repository is required for a non-FAILED revision", path: ["repository"] });
      }
      if (record.manifest_digest == null) {
        ctx.addIssue({ code: "custom", message: "manifest_digest is required for a non-FAILED revision", path: ["manifest_digest"] });
      }
    }
    // Terminal failure invariants (R5b): a FAILED record carries no success
    // facts — only safe failure facts (error, sanitized evidence_ref) remain.
    if (record.state === "FAILED") {
      if (record.repository != null) {
        ctx.addIssue({ code: "custom", message: "FAILED revision must not carry repository", path: ["repository"] });
      }
      if (record.manifest_digest != null) {
        ctx.addIssue({ code: "custom", message: "FAILED revision must not carry manifest_digest", path: ["manifest_digest"] });
      }
      if (record.manifest_media_type != null) {
        ctx.addIssue({ code: "custom", message: "FAILED revision must not carry manifest_media_type", path: ["manifest_media_type"] });
      }
      if (record.provenance_ref != null) {
        ctx.addIssue({ code: "custom", message: "FAILED revision must not carry provenance_ref", path: ["provenance_ref"] });
      }
      if (record.publication.complete) {
        ctx.addIssue({ code: "custom", message: "FAILED revision publication must be incomplete", path: ["publication", "complete"] });
      }
      if (record.publication.platform_verified) {
        ctx.addIssue({ code: "custom", message: "FAILED revision platform must be unverified", path: ["publication", "platform_verified"] });
      }
    }
    // Descriptor-kind boundary (R4b): a manifest digest is only recordable
    // together with its manifest/index media type — without the descriptor
    // kind a lexically identical config image ID would be substitutable.
    if (record.manifest_digest != null && record.manifest_media_type == null) {
      ctx.addIssue({
        code: "custom",
        message: "manifest_media_type is required when manifest_digest is present",
        path: ["manifest_media_type"],
      });
    }
    // source_kind identity boundary (R2).
    if (record.source_kind === "dockerfile") {
      if (record.source_id == null) {
        ctx.addIssue({ code: "custom", message: "dockerfile revision requires source_id", path: ["source_id"] });
      }
      if (record.build_id == null) {
        ctx.addIssue({ code: "custom", message: "dockerfile revision requires build_id", path: ["build_id"] });
      }
      if (record.prebuilt_index != null) {
        ctx.addIssue({ code: "custom", message: "dockerfile revision must not carry prebuilt_index", path: ["prebuilt_index"] });
      }
    } else {
      if (record.build_id != null) {
        ctx.addIssue({ code: "custom", message: "prebuilt revision must not carry build_id", path: ["build_id"] });
      }
      if (record.prebuilt_index == null) {
        ctx.addIssue({ code: "custom", message: "prebuilt revision requires explicit prebuilt_index", path: ["prebuilt_index"] });
      }
    }
    // Digest-kind boundary (R4): the same value can never be both kinds. The
    // brands make the types non-overlapping (compile-time proof); the lexical
    // comparison stays as the runtime guard.
    if (
      record.config_image_id != null &&
      record.manifest_digest != null &&
      (record.config_image_id as string) === (record.manifest_digest as string)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "config_image_id must never equal manifest_digest",
        path: ["config_image_id"],
      });
    }
  });
export type RuntimeRevisionRecord = z.infer<typeof RuntimeRevisionRecordSchema>;

// ---------------------------------------------------------------------------
// READY / currentness / immutability predicates (F01/F02/F03).
// ---------------------------------------------------------------------------

/** Build success plus push timeout / incomplete / unverified publication is a
 *  FAILED/ambiguous-publication fact — never READY (F01). */
export function isAmbiguousPublication(
  record: Pick<RuntimeRevisionRecord, "state" | "publication">,
): boolean {
  return record.state !== "FAILED" && (!record.publication.complete || !record.publication.platform_verified);
}

export function isPublicationReady(
  record: Pick<RuntimeRevisionRecord, "state" | "publication">,
): boolean {
  return (
    record.state === "READY" &&
    record.publication.complete &&
    record.publication.platform_verified
  );
}

/** Completion attempt must carry the current build token, immutable input
 *  fingerprint and tenant; a stale/wrong value cannot publish (F02). */
export function isBuildCurrentnessValid(
  record: Pick<RuntimeRevisionRecord, "tenant" | "build_token" | "input_fingerprint">,
  attempt: { build_token: string; input_fingerprint: string; tenant: string },
): boolean {
  return (
    record.build_token != null &&
    record.input_fingerprint != null &&
    attempt.build_token === record.build_token &&
    attempt.input_fingerprint === record.input_fingerprint &&
    attempt.tenant === record.tenant
  );
}

/** READY implies successful build + complete retrievable publication with
 *  selected-platform verification + current token/input/tenant. */
export function isRuntimeRevisionReady(
  record: Pick<
    RuntimeRevisionRecord,
    "state" | "publication" | "tenant" | "build_token" | "input_fingerprint"
  >,
  attempt: { build_token: string; input_fingerprint: string; tenant: string },
): boolean {
  return isPublicationReady(record) && isBuildCurrentnessValid(record, attempt);
}

/** A READY record's repository / manifest digest / platform can never mutate (F03). */
export function isReadyMutationAllowed(
  current: Pick<RuntimeRevisionRecord, "state" | "repository" | "manifest_digest" | "platform">,
  next: Pick<RuntimeRevisionRecord, "repository" | "manifest_digest" | "platform">,
): boolean {
  if (current.state !== "READY") return true;
  return (
    next.repository === current.repository &&
    next.manifest_digest === current.manifest_digest &&
    next.platform === current.platform
  );
}

// ---------------------------------------------------------------------------
// Consumer reference + consumer-neutral legacy projection (P04/P05/N06).
// ---------------------------------------------------------------------------

export const RuntimeConsumerKindSchema = z.enum(["job", "environment"]);
export type RuntimeConsumerKind = z.infer<typeof RuntimeConsumerKindSchema>;

export const RuntimeConsumerReferenceSchema = z.object({
  tenant: z.string().default("default"),
  revision_id: IdSchema,
  consumer_kind: RuntimeConsumerKindSchema,
  consumer_id: IdSchema,
});
export type RuntimeConsumerReference = z.infer<typeof RuntimeConsumerReferenceSchema>;

/** Every-object tenant authorization: a tenant sees only its own revisions
 *  unless the revision is explicitly shared. */
export function canConsumeRuntimeRevision(
  record: Pick<RuntimeRevisionRecord, "tenant" | "visibility">,
  requester_tenant: string,
): boolean {
  return record.tenant === requester_tenant || record.visibility === "shared";
}

/** Pure platform "linux/amd64" → Arch mapping (explicit, never inferred from a hash). */
export function archFromPlatform(platform: string): z.infer<typeof ArchSchema> | undefined {
  const arch = platform.split("/")[1];
  if (arch === "amd64" || arch === "x86_64") return "x86_64";
  if (arch === "arm64" || arch === "aarch64") return "arm64";
  return undefined;
}

/**
 * Consumer-neutral projection: ONE function serves Job and Environment
 * consumers. Returns undefined for a non-authorized tenant; the projected
 * value parses under the legacy RuntimeRefSchema unchanged and carries no
 * private evidence/provenance fields.
 */
export function projectRuntimeRevision(
  record: Pick<RuntimeRevisionRecord, "tenant" | "visibility" | "repository" | "manifest_digest">,
  requester_tenant: string,
): RuntimeRef | undefined {
  if (!canConsumeRuntimeRevision(record, requester_tenant)) return undefined;
  if (record.manifest_digest == null || record.repository == null) return undefined;
  return RuntimeRefSchema.parse({ image: record.repository, digest: record.manifest_digest });
}

/**
 * CJ1 Docker P0: OCI-only RT003 assignment projection. The legacy full
 * RuntimeRevision compatibility type REQUIRES a known libc; an isolated OCI
 * workload is not a native process ABI requirement and may not invent one.
 *
 * This value is evidence-backed by a single completed, platform-verified
 * Dockerfile publication. Job/Lease/epoch authority stays in JobAssignment,
 * not in the projection; callers MUST bind tenant to the Job's effective
 * tenant, never the record's tenant chosen by repository/digest alone.
 */
export const QualifiedOciRuntimeAssignmentSchema = z.object({
  kind: z.literal("rt003_dockerfile_oci"),
  revision_id: IdSchema,
  repository: z.string().min(1),
  manifest_digest: ManifestDigestSchema,
  platform: z.enum(["linux/amd64", "linux/arm64"]),
  arch: ArchSchema,
}).strict().superRefine((candidate, ctx) => {
  const expected = archFromPlatform(candidate.platform);
  if (expected == null || candidate.arch !== expected) {
    ctx.addIssue({ code: "custom", message: "OCI platform architecture mismatch", path: ["arch"] });
  }
});
export type QualifiedOciRuntimeAssignment = z.infer<typeof QualifiedOciRuntimeAssignmentSchema>;

/**
 * Projection is deliberately source_kind=dockerfile ONLY; prebuilt and native
 * retain the old explicit-libc rules. Never treats a merely present digest,
 * incomplete publication, unknown platform or foreign tenant as an OCI ticket.
 */
export function projectQualifiedOciRuntimeAssignment(
  record: Pick<
    RuntimeRevisionRecord,
    "tenant" | "visibility" | "source_kind" | "revision_id" | "state" |
    "publication" | "repository" | "manifest_digest" | "manifest_media_type" |
    "platform" | "source_id" | "build_id" | "build_token" | "input_fingerprint"
  >,
  requester_tenant: string,
): QualifiedOciRuntimeAssignment | undefined {
  if (!canConsumeRuntimeRevision(record, requester_tenant)) return undefined;
  if (record.source_kind !== "dockerfile" || !isPublicationReady(record) ||
      record.publication.verified_at == null || record.source_id == null ||
      record.build_id == null || record.build_token == null || record.input_fingerprint == null ||
      record.manifest_media_type == null || record.repository == null ||
      record.manifest_digest == null ||
      (record.platform !== "linux/amd64" && record.platform !== "linux/arm64")) {
    return undefined;
  }
  return QualifiedOciRuntimeAssignmentSchema.parse({
    kind: "rt003_dockerfile_oci",
    revision_id: record.revision_id,
    repository: record.repository,
    manifest_digest: record.manifest_digest,
    platform: record.platform,
    arch: archFromPlatform(record.platform),
  });
}

/** Full legacy description projection (where a caller needs RuntimeRevision).
 *  Fails closed: refuses when the identity digest is absent, when the platform
 *  arch is unknown, or when libc is not established by the record — never
 *  fabricates arch/libc defaults (R3). Same tenant authorization applies. */
export function projectRuntimeRevisionDescription(
  record: Pick<
    RuntimeRevisionRecord,
    "tenant" | "visibility" | "revision_id" | "repository" | "manifest_digest" | "platform" | "requirements" | "created_at"
  >,
  requester_tenant: string,
): RuntimeRevision | undefined {
  if (!canConsumeRuntimeRevision(record, requester_tenant)) return undefined;
  if (record.manifest_digest == null || record.repository == null) return undefined;
  const arch = archFromPlatform(record.platform);
  if (arch == null) return undefined;
  if (record.requirements.libc == null) return undefined;
  return RuntimeRevisionSchema.parse({
    name: record.revision_id,
    digest: record.manifest_digest,
    image: record.repository,
    arch,
    libc: record.requirements.libc,
    requirements: { kernel_min: record.requirements.kernel_min ?? null, kvm: false },
    size_bytes: null,
    description: "",
    registered_at: record.created_at,
  });
}

// ---------------------------------------------------------------------------
// Retention (F04): uncertainty means retain — no destructive GC here.
// ---------------------------------------------------------------------------

/** Purge is eligible only with PROVEN zero consumer references; unknown
 *  reference state (undefined) retains. Registry GC behavior belongs to
 *  RT003/storage owners. */
export function isRuntimeRevisionPurgeEligible(
  references: readonly RuntimeConsumerReference[] | undefined,
): boolean {
  return references != null && references.length === 0;
}

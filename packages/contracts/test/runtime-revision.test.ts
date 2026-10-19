/**
 * RT001 RuntimeRevision Contract tests — one block per TEST_MATRIX.yaml id
 * (execution pack v0.4-RT001-615dadd0-E1). Pure contract fixtures/predicates;
 * proves no real build/registry/storage/reuse behavior.
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  admitBuildRequest,
  archFromPlatform,
  BuildBackendCapabilitySchema,
  BuildOperationSchema,
  BuildRequestSchema,
  BuildSourceSchema,
  buildInputFingerprint,
  BuildSecretRefSchema,
  canConsumeRuntimeRevision,
  ConfigImageIdSchema,
  DockerfilePathSchema,
  isAmbiguousPublication,
  isBuildCurrentnessValid,
  isPlatformSupported,
  isPublicationReady,
  isReadyMutationAllowed,
  isRuntimeRevisionPurgeEligible,
  isRuntimeRevisionReady,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  projectRuntimeRevision,
  projectRuntimeRevisionDescription,
  projectQualifiedOciRuntimeAssignment,
  QualifiedOciRuntimeAssignmentSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeConsumerReferenceSchema,
  RuntimeRevisionRecordSchema,
  type BuildBackendCapability,
  type BuildRequest,
  type ConfigImageId,
  type ManifestDigest,
  type RuntimeRevisionRecord,
} from "../src/runtime-revision.ts";
import { JobAssignmentSchema, JobSpecSchema, RuntimeRefSchema, RuntimeRevisionSchema } from "../src/index.ts";
import type { RuntimeRef } from "../src/index.ts";

const DIGEST_A = ManifestDigestSchema.parse(`sha256:${"a".repeat(64)}`);
const DIGEST_B = ManifestDigestSchema.parse(`sha256:${"b".repeat(64)}`);

const CAP: BuildBackendCapability = BuildBackendCapabilitySchema.parse({
  backend_id: "buildkit",
  backend_version: "1.0.0",
  frontend: "dockerfile.v1",
  secret_references: true,
  supported_platforms: ["linux/amd64"],
});

function makeSource(overrides: Record<string, unknown> = {}) {
  return BuildSourceSchema.parse({
    source_id: "src-1",
    tenant: "tenant-a",
    context_ref: "tenant-a/contexts/src-1.tar.gz",
    context_hash: "ctx-hash-1",
    dockerfile_path: "Dockerfile",
    uploaded_by: "user:alice",
    ...overrides,
  });
}

function makeRequest(overrides: Partial<BuildRequest> = {}): BuildRequest {
  return BuildRequestSchema.parse({
    request_id: "req-1",
    source: makeSource(),
    target: "prod",
    args: { A: "1", B: "2" },
    platform: "linux/amd64",
    ...overrides,
  });
}

function fingerprintFor(overrides: Partial<Parameters<typeof buildInputFingerprint>[0]> = {}): string {
  return buildInputFingerprint({
    context_hash: "ctx-hash-1",
    dockerfile_path: "Dockerfile",
    target: "prod",
    args: { A: "1", B: "2" },
    platform: "linux/amd64",
    backend_id: "buildkit",
    frontend: "dockerfile.v1",
    ...overrides,
  });
}

function makeRecord(overrides: Partial<RuntimeRevisionRecord> = {}): RuntimeRevisionRecord {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: "rev-1",
    tenant: "tenant-a",
    source_kind: "dockerfile",
    source_id: "src-1",
    build_id: "build-1",
    platform: "linux/amd64",
    repository: "registry.internal/tenant-a/app",
    manifest_digest: DIGEST_A,
    manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
    created_at: "2026-10-02T00:00:00Z",
    ...overrides,
  });
}

/** Truthful FAILED revision: no success facts (repository/digest/media type/
 *  provenance), only the sanitized error; overrides are raw parse input. */
function makeFailedRecord(overrides: Record<string, unknown> = {}): RuntimeRevisionRecord {
  return RuntimeRevisionRecordSchema.parse({
    contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
    revision_id: "rev-failed",
    tenant: "tenant-a",
    source_kind: "dockerfile",
    source_id: "src-failed",
    build_id: "build-failed",
    platform: "linux/amd64",
    created_at: "2026-10-02T02:00:00Z",
    state: "FAILED",
    error: "push timeout: published manifest not retrievable",
    ...overrides,
  });
}

const CURRENT_ATTEMPT = {
  build_token: "token-1",
  input_fingerprint: fingerprintFor(),
  tenant: "tenant-a",
};

function makeReadyRecord(overrides: Partial<RuntimeRevisionRecord> = {}): RuntimeRevisionRecord {
  return makeRecord({
    state: "READY",
    publication: { complete: true, platform_verified: true, verified_at: "2026-10-02T01:00:00Z" },
    build_token: "token-1",
    input_fingerprint: fingerprintFor(),
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Positive
// ---------------------------------------------------------------------------

describe("RT001-P01 dockerfile-source revision record shape", () => {
  it("parses with source/build identity, platform, repository+digest, tenant, provenance, created time, contract version", () => {
    const record = makeReadyRecord({ provenance_ref: "prov-1", evidence_ref: "ev-1" });
    expect(record.contract_version).toBe(RUNTIME_REVISION_CONTRACT_VERSION);
    expect(record.source_kind).toBe("dockerfile");
    expect(record.source_id).toBe("src-1");
    expect(record.build_id).toBe("build-1");
    expect(record.platform).toBe("linux/amd64");
    expect(record.repository).toBe("registry.internal/tenant-a/app");
    expect(record.manifest_digest).toBe(DIGEST_A);
    expect(record.tenant).toBe("tenant-a");
    expect(record.provenance_ref).toBe("prov-1");
    expect(record.created_at).toBe("2026-10-02T00:00:00Z");
  });

  it("rejects a record with a foreign contract version", () => {
    expect(() => makeRecord({ contract_version: "0.0.0-other" as never })).toThrow();
  });
});

describe("RT001-P02 prebuilt revision record shape", () => {
  it("parses with explicit platform/index resolution and no build identity requirement", () => {
    const record = makeRecord({
      source_kind: "prebuilt",
      source_id: null,
      build_id: null,
      prebuilt_index: "registry.internal/vendor/app@sha256:" + "c".repeat(64),
    });
    expect(record.source_kind).toBe("prebuilt");
    expect(record.source_id).toBeNull();
    expect(record.build_id).toBeNull();
    expect(record.prebuilt_index).toContain("sha256:");
  });

  it("source_kind identity invariants are enforced (R2)", () => {
    // dockerfile requires source_id and build_id; prebuilt_index must be absent
    expect(() => makeRecord({ source_id: null })).toThrow(/source_id/);
    expect(() => makeRecord({ build_id: null })).toThrow(/build_id/);
    expect(() => makeRecord({ prebuilt_index: "registry.internal/vendor/app@sha256:" + "c".repeat(64) })).toThrow(/prebuilt_index/);
    // prebuilt forbids build_id and requires explicit prebuilt_index
    expect(() =>
      makeRecord({ source_kind: "prebuilt", source_id: null, build_id: "build-1", prebuilt_index: "idx" }),
    ).toThrow(/build_id/);
    expect(() => makeRecord({ source_kind: "prebuilt", source_id: null, build_id: null })).toThrow(/prebuilt_index/);
  });
});

describe("RT001-P03 stable normalized same-input identity", () => {
  it("identical inputs yield identical fingerprint regardless of object key order", () => {
    const a = buildInputFingerprint({
      context_hash: "h",
      dockerfile_path: "Dockerfile",
      target: "prod",
      args: { A: "1", B: "2", C: "3" },
      platform: "linux/amd64",
      backend_id: "bk",
      frontend: "fe",
    });
    const b = buildInputFingerprint({
      frontend: "fe",
      backend_id: "bk",
      platform: "linux/amd64",
      args: { C: "3", A: "1", B: "2" },
      target: "prod",
      dockerfile_path: "Dockerfile",
      context_hash: "h",
    });
    expect(a).toBe(b);
  });
});

describe("RT001-P04 legacy prebuilt Job projection", () => {
  it("projection parses under existing RuntimeRefSchema unchanged", () => {
    const projected = projectRuntimeRevision(makeReadyRecord(), "tenant-a");
    expect(projected).toEqual({ image: "registry.internal/tenant-a/app", digest: DIGEST_A });
    expect(RuntimeRefSchema.safeParse(projected).success).toBe(true);
  });

  it("full description projection parses under RuntimeRevisionSchema unchanged", () => {
    const projected = projectRuntimeRevisionDescription(
      makeReadyRecord({ requirements: { kernel_min: null, libc: "glibc" } }),
      "tenant-a",
    );
    expect(projected).not.toBeUndefined();
    expect(RuntimeRevisionSchema.safeParse(projected).success).toBe(true);
  });

  it("existing JobSpec accepts an old prebuilt job without any revision id", () => {
    const spec = JobSpecSchema.parse({
      job: { idempotency_key: "k1" },
      compute: { cpu: 2, memory_gib: 4, max_seconds: 600 },
      runtime: { image: "registry.internal/old/app", digest: DIGEST_A },
      execution: { command: ["true"], timeout_seconds: 60 },
    });
    expect(spec.runtime.digest).toBe(DIGEST_A);
  });
});

describe("RT001-P05 same revision signature for Job and Environment consumers", () => {
  it("one consumer-neutral projection function; equal repository@digest for both kinds", () => {
    const record = makeReadyRecord();
    const forJob = projectRuntimeRevision(record, "tenant-a");
    const forEnvironment = projectRuntimeRevision(record, "tenant-a");
    expect(forJob).toEqual(forEnvironment);
    const ref = RuntimeConsumerReferenceSchema.parse({
      tenant: "tenant-a",
      revision_id: "rev-1",
      consumer_kind: "job",
      consumer_id: "job-1",
    });
    const envRef = RuntimeConsumerReferenceSchema.parse({ ...ref, consumer_kind: "environment", consumer_id: "env-1" });
    expect(ref.consumer_kind).toBe("job");
    expect(envRef.consumer_kind).toBe("environment");
  });

  it("compile-time: Job and Environment consumers accept the same projection type (R6)", () => {
    // Type-level only: compiled by `pnpm typecheck`; the identical projection
    // function type must serve both consumer kinds — no Environment-private type.
    const projectForJob = projectRuntimeRevision;
    const projectForEnvironment = projectRuntimeRevision;
    expectTypeOf(projectForJob).toEqualTypeOf<typeof projectForEnvironment>;
    expectTypeOf(projectRuntimeRevision).returns.toEqualTypeOf<RuntimeRef | undefined>();
    type JobProjection = ReturnType<typeof projectForJob>;
    type EnvironmentProjection = ReturnType<typeof projectForEnvironment>;
    expectTypeOf<JobProjection>().toEqualTypeOf<EnvironmentProjection>();
    // both consumer call shapes accept the projection without adaptation
    const consumeForJob = (p: JobProjection) => p?.digest;
    const consumeForEnvironment = (p: EnvironmentProjection) => p?.image;
    expect(consumeForJob(projectRuntimeRevision(makeReadyRecord(), "tenant-a"))).toBe(DIGEST_A);
    expect(consumeForEnvironment(projectRuntimeRevision(makeReadyRecord(), "tenant-a"))).toBe(
      "registry.internal/tenant-a/app",
    );
  });
});

describe("RT001-P06 retained consumer reference", () => {
  it("reference parses with tenant, revision_id, consumer kind and id", () => {
    const ref = RuntimeConsumerReferenceSchema.parse({
      tenant: "tenant-a",
      revision_id: "rev-1",
      consumer_kind: "environment",
      consumer_id: "env-9",
    });
    expect(ref.revision_id).toBe("rev-1");
    expect(RuntimeConsumerReferenceSchema.safeParse({ revision_id: "rev-1", consumer_kind: "job", consumer_id: "j" }).success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Negative
// ---------------------------------------------------------------------------

describe("RT001-N01 materially changed input distinguishes identity", () => {
  it.each([
    ["context hash", { context_hash: "ctx-hash-2" }],
    ["dockerfile path", { dockerfile_path: "docker/Dockerfile" }],
    ["target", { target: "dev" }],
    ["an arg", { args: { A: "1", B: "3" } }],
    ["platform", { platform: "linux/arm64" }],
    ["backend identity", { backend_id: "other-backend" }],
    ["frontend", { frontend: "dockerfile.v0" }],
  ])("changing %s changes the fingerprint", (_name, change) => {
    expect(fingerprintFor(change)).not.toBe(fingerprintFor());
  });

  it("changing the ignore definition inside the submitted context changes the context hash and the fingerprint", () => {
    // The fingerprint consumes the submitted context hash as-is; the contract
    // never parses .dockerignore — the changed definition is new context bytes.
    const before = fingerprintFor({ context_hash: "hash-of-context-with-ignore-v1" });
    const after = fingerprintFor({ context_hash: "hash-of-context-with-ignore-v2" });
    expect(after).not.toBe(before);
  });
});

describe("RT001-N02 mutable tag only rejected", () => {
  it("repository:tag without immutable digest cannot be a materialization identity", () => {
    expect(() => makeRecord({ repository: "registry.internal/tenant-a/app:latest" })).toThrow();
    expect(() => makeRecord({ repository: "app:1.0" })).toThrow();
    // registry host:port is fine
    expect(() => makeRecord({ repository: "localhost:5000/tenant-a/app" })).not.toThrow();
  });

  it("tag string cannot be recorded as the manifest digest", () => {
    expect(() => makeRecord({ manifest_digest: "registry.internal/app:latest" as never })).toThrow();
  });
});

describe("RT001-N03 config image id rejected as manifest digest", () => {
  it("a config/image ID value cannot be recorded as the manifest digest", () => {
    // bare hex / uppercase are rejected by the digest schema itself
    expect(() => makeRecord({ manifest_digest: "a".repeat(64) as never })).toThrow();
    expect(() => makeRecord({ manifest_digest: `sha256:${"A".repeat(64)}` as never })).toThrow();
  });

  it("type level: config ID and manifest digest are distinct branded kinds in both directions (R4b)", () => {
    const configId = ConfigImageIdSchema.parse(`sha256:${"c".repeat(64)}`);
    expect(configId).toBe(`sha256:${"c".repeat(64)}`);
    expect(() => {
      // @ts-expect-error — ConfigImageId is not assignable to ManifestDigest
      const asManifest: ManifestDigest = configId;
      return asManifest;
    }).toBeTruthy();
    expect(() => {
      // @ts-expect-error — ManifestDigest is not assignable to ConfigImageId
      const asConfig: ConfigImageId = DIGEST_A;
      return asConfig;
    }).toBeTruthy();
  });

  it("record level: config_image_id must never equal manifest_digest", () => {
    // a perfectly valid lowercase sha256 value used as BOTH kinds is rejected
    expect(() => makeRecord({ config_image_id: DIGEST_A as never })).toThrow();
    // a distinct valid config ID is accepted in its own field
    const configId = ConfigImageIdSchema.parse(`sha256:${"c".repeat(64)}`);
    const record = makeRecord({ config_image_id: configId });
    expect(record.config_image_id).toBe(`sha256:${"c".repeat(64)}`);
    expect(record.manifest_digest).toBe(DIGEST_A);
  });

  it("dispatched counterexample (R4b): a config ID value supplied as manifest digest is rejected via the descriptor-kind boundary", () => {
    // Lexically valid lowercase sha256:<64hex> config image ID; config_image_id
    // is ABSENT in every attempt below, so only the kind boundary can reject it.
    const configIdValue = `sha256:${"c".repeat(64)}`;
    // (a) supplied with a CONFIG media type → rejected: config descriptor kinds
    // are not manifest/index media types
    expect(() =>
      makeRecord({
        manifest_digest: configIdValue as never,
        manifest_media_type: "application/vnd.oci.image.config.v1+json" as never,
      }),
    ).toThrow();
    expect(() =>
      makeRecord({
        manifest_digest: configIdValue as never,
        manifest_media_type: "application/vnd.docker.container.image.v1+json" as never,
      }),
    ).toThrow();
    // (b) supplied with manifest_media_type MISSING → rejected: the descriptor
    // kind is required whenever a manifest digest is present
    expect(() => makeRecord({ manifest_digest: configIdValue as never, manifest_media_type: null })).toThrow(
      /manifest_media_type/,
    );
    expect(() => makeRecord({ manifest_digest: configIdValue as never, manifest_media_type: undefined })).toThrow(
      /manifest_media_type/,
    );
    // the same lexical value IS a valid manifest digest once the manifest
    // descriptor kind is carried — the kind, not the string, distinguishes them
    const asManifest = makeRecord({ manifest_digest: configIdValue as never });
    expect(asManifest.manifest_digest).toBe(configIdValue);
    expect(asManifest.manifest_media_type).toBe("application/vnd.oci.image.manifest.v1+json");
    // the legacy projection keeps producing the unchanged legacy RuntimeRef shape
    expect(Object.keys(projectRuntimeRevision(asManifest, "tenant-a") ?? {})).toEqual(["image", "digest"]);
  });

  it("manifest media type accepts only OCI/Docker manifest or index types", () => {
    for (const mt of [
      "application/vnd.oci.image.manifest.v1+json",
      "application/vnd.oci.image.index.v1+json",
      "application/vnd.docker.distribution.manifest.v2+json",
      "application/vnd.docker.distribution.manifest.list.v2+json",
    ] as const) {
      expect(ManifestMediaTypeSchema.safeParse(mt).success).toBe(true);
      expect(makeRecord({ manifest_media_type: mt }).manifest_media_type).toBe(mt);
    }
    for (const mt of [
      "application/vnd.oci.image.config.v1+json",
      "application/vnd.docker.container.image.v1+json",
      "application/json",
    ]) {
      expect(ManifestMediaTypeSchema.safeParse(mt).success).toBe(false);
    }
  });
});

describe("RT001-N04 incomplete or malformed digest rejected", () => {
  it.each([
    ["short digest", "sha256:abc123"],
    ["missing algorithm", "a".repeat(64)],
    ["uppercase hex", `sha256:${"A".repeat(64)}`],
    ["non-sha256 algorithm", `sha512:${"a".repeat(128)}`],
    ["empty", ""],
  ])("%s is rejected", (_name, digest) => {
    expect(() => makeRecord({ manifest_digest: digest as never })).toThrow();
  });
});

describe("RT001-N05 unsupported platform rejected", () => {
  it("platform outside the declared supported set is rejected before any READY predicate", () => {
    const verdict = admitBuildRequest(CAP, makeRequest({ platform: "linux/arm64" }));
    expect(verdict.admitted).toBe(false);
    expect(isPlatformSupported(CAP, "linux/arm64")).toBe(false);
    expect(isPlatformSupported(CAP, "linux/amd64")).toBe(true);
    expect(admitBuildRequest(CAP, makeRequest()).admitted).toBe(true);
  });
});

describe("RT001-N06 wrong tenant / private evidence leakage rejected", () => {
  it("projection refuses a revision of another tenant", () => {
    expect(projectRuntimeRevision(makeReadyRecord(), "tenant-b")).toBeUndefined();
    expect(canConsumeRuntimeRevision(makeReadyRecord(), "tenant-b")).toBe(false);
    expect(canConsumeRuntimeRevision(makeReadyRecord(), "tenant-a")).toBe(true);
    // shared visibility is consumable cross-tenant
    expect(canConsumeRuntimeRevision(makeReadyRecord({ visibility: "shared" }), "tenant-b")).toBe(true);
  });

  it("private evidence/provenance refs are not part of the consumer projection", () => {
    const projected = projectRuntimeRevision(makeReadyRecord({ provenance_ref: "prov-1", evidence_ref: "ev-1" }), "tenant-a");
    expect(Object.keys(projected ?? {})).toEqual(["image", "digest"]);
  });
});

describe("RT001-N07 unsupported secret capability fails closed", () => {
  const NO_SECRET_CAP = { ...CAP, secret_references: false };

  it("request with a secret reference is rejected when the capability is unsupported", () => {
    const verdict = admitBuildRequest(NO_SECRET_CAP, makeRequest({ secrets: [{ secret_id: "npmrc", capability_slot: "slot-1" }] }));
    expect(verdict.admitted).toBe(false);
    // no secrets -> admitted
    expect(admitBuildRequest(NO_SECRET_CAP, makeRequest()).admitted).toBe(true);
  });

  it("schema has no field that can hold a secret value", () => {
    const ref = BuildSecretRefSchema.parse({ secret_id: "npmrc", capability_slot: "slot-1" });
    expect(Object.keys(ref)).toEqual(["secret_id", "capability_slot"]);
    expect(BuildSecretRefSchema.safeParse({ secret_id: "npmrc", capability_slot: "slot-1", value: "hunter2" }).success).toBe(false);
  });
});

describe("RT001-N08 unsafe dockerfile path rejected", () => {
  it.each([
    ["absolute posix", "/etc/Dockerfile"],
    ["parent traversal", "../Dockerfile"],
    ["nested traversal", "src/../Dockerfile"],
    ["absolute windows", "C:\\Dockerfile"],
    ["empty", ""],
  ])("%s is rejected", (_name, path) => {
    expect(DockerfilePathSchema.safeParse(path).success).toBe(false);
  });

  it("relative contained path is accepted", () => {
    expect(DockerfilePathSchema.safeParse("docker/Dockerfile").success).toBe(true);
    expect(makeSource({ dockerfile_path: "docker/Dockerfile" }).dockerfile_path).toBe("docker/Dockerfile");
  });
});

describe("RT001-N09 kernel/libc not inferred from hash", () => {
  it("requirements are absent unless explicitly declared", () => {
    const record = makeRecord();
    expect(record.requirements.kernel_min).toBeNull();
    expect(record.requirements.libc).toBeNull();
    const declared = makeRecord({ requirements: { kernel_min: ">=5.15", libc: "glibc" } });
    expect(declared.requirements.kernel_min).toBe(">=5.15");
  });

  it("the module derives nothing from the digest", () => {
    // archFromPlatform maps an EXPLICIT platform string; identical digests with
    // different declared platforms do not share requirements.
    const a = makeRecord({ manifest_digest: DIGEST_A, platform: "linux/amd64" });
    const b = makeRecord({ manifest_digest: DIGEST_A, platform: "linux/arm64", repository: "registry.internal/tenant-a/app2" });
    expect(archFromPlatform(a.platform)).toBe("x86_64");
    expect(archFromPlatform(b.platform)).toBe("arm64");
    expect(a.requirements).toEqual(b.requirements);
  });

  it("description projection fails closed when arch or libc is not established (R3)", () => {
    const unknownArch = makeReadyRecord({ platform: "plan9/mips" });
    expect(projectRuntimeRevisionDescription(unknownArch, "tenant-a")).toBeUndefined();
    const undeclaredLibc = makeReadyRecord({ requirements: { kernel_min: null, libc: null } });
    expect(projectRuntimeRevisionDescription(undeclaredLibc, "tenant-a")).toBeUndefined();
    // the RuntimeRef projection is unaffected by arch/libc facts
    expect(projectRuntimeRevision(unknownArch, "tenant-a")).toEqual({
      image: "registry.internal/tenant-a/app",
      digest: DIGEST_A,
    });
    // established facts project fine
    const established = makeReadyRecord({ requirements: { kernel_min: ">=5.15", libc: "musl" } });
    const projected = projectRuntimeRevisionDescription(established, "tenant-a");
    expect(projected?.arch).toBe("x86_64");
    expect(projected?.libc).toBe("musl");
  });
});

// ---------------------------------------------------------------------------
// Failure oracle
// ---------------------------------------------------------------------------

describe("RT001-F01 build success plus push timeout is not READY", () => {
  it("READY is false when publication is incomplete, ambiguous, or platform verification missing", () => {
    const pushTimeout = makeRecord({
      state: "BUILDING",
      publication: { complete: false, platform_verified: false, verified_at: null },
      build_token: "token-1",
      input_fingerprint: fingerprintFor(),
    });
    expect(isPublicationReady(pushTimeout)).toBe(false);
    expect(isRuntimeRevisionReady(pushTimeout, CURRENT_ATTEMPT)).toBe(false);
    expect(isAmbiguousPublication(pushTimeout)).toBe(true);

    const unverified = makeReadyRecord({ publication: { complete: true, platform_verified: false, verified_at: null } });
    expect(isRuntimeRevisionReady(unverified, CURRENT_ATTEMPT)).toBe(false);

    const failed = makeFailedRecord({ error: "push timeout after build success" });
    expect(isRuntimeRevisionReady(failed, CURRENT_ATTEMPT)).toBe(false);
  });

  it("BUILDING + complete + verified + current is NOT ready (R1)", () => {
    const building = makeRecord({
      state: "BUILDING",
      publication: { complete: true, platform_verified: true, verified_at: "2026-10-02T01:00:00Z" },
      build_token: "token-1",
      input_fingerprint: fingerprintFor(),
    });
    expect(isPublicationReady(building)).toBe(false);
    expect(isRuntimeRevisionReady(building, CURRENT_ATTEMPT)).toBe(false);
  });
});

describe("RT001-F02 stale token or wrong immutable input cannot publish", () => {
  const ready = makeReadyRecord();

  it("rejects mismatched build token, input fingerprint, or tenant", () => {
    expect(isBuildCurrentnessValid(ready, { ...CURRENT_ATTEMPT, build_token: "token-stale" })).toBe(false);
    expect(isBuildCurrentnessValid(ready, { ...CURRENT_ATTEMPT, input_fingerprint: fingerprintFor({ target: "dev" }) })).toBe(false);
    expect(isBuildCurrentnessValid(ready, { ...CURRENT_ATTEMPT, tenant: "tenant-b" })).toBe(false);
    expect(isBuildCurrentnessValid(ready, CURRENT_ATTEMPT)).toBe(true);
  });

  it("a prebuilt record without token/fingerprint is never READY via build currentness", () => {
    const prebuilt = makeRecord({
      source_kind: "prebuilt",
      source_id: null,
      build_id: null,
      prebuilt_index: "registry.internal/vendor/app@sha256:" + "c".repeat(64),
      build_token: null,
      input_fingerprint: null,
    });
    expect(isBuildCurrentnessValid(prebuilt, CURRENT_ATTEMPT)).toBe(false);
  });
});

describe("RT001-F03 READY digest immutable", () => {
  it("update predicate refuses any change of repository/digest/platform on a READY record", () => {
    const ready = makeReadyRecord();
    expect(isReadyMutationAllowed(ready, { repository: ready.repository, manifest_digest: DIGEST_B, platform: ready.platform })).toBe(false);
    expect(isReadyMutationAllowed(ready, { repository: "registry.internal/tenant-a/other", manifest_digest: ready.manifest_digest, platform: ready.platform })).toBe(false);
    expect(isReadyMutationAllowed(ready, { repository: ready.repository, manifest_digest: ready.manifest_digest, platform: "linux/arm64" })).toBe(false);
    expect(
      isReadyMutationAllowed(ready, {
        repository: ready.repository,
        manifest_digest: ready.manifest_digest,
        platform: ready.platform,
      }),
    ).toBe(true);
    // non-READY records may be updated
    const building = makeRecord();
    expect(isReadyMutationAllowed(building, { repository: building.repository, manifest_digest: DIGEST_B, platform: building.platform })).toBe(true);
  });
});

describe("RT001-F04 retained reference forbids purge", () => {
  it("purge-eligibility is false when any reference exists or reference state is unknown", () => {
    const ref = RuntimeConsumerReferenceSchema.parse({ tenant: "tenant-a", revision_id: "rev-1", consumer_kind: "job", consumer_id: "job-1" });
    expect(isRuntimeRevisionPurgeEligible([ref])).toBe(false);
    expect(isRuntimeRevisionPurgeEligible(undefined)).toBe(false);
    expect(isRuntimeRevisionPurgeEligible([])).toBe(true);
  });
});

describe("RT001-F05 failed/ambiguous build facts preserved", () => {
  it("failed revision record carries no fabricated digest/provenance (built without success defaults)", () => {
    // Direct parse — no makeRecord() success defaults: a failed dockerfile build
    // truthfully has no repository, no manifest digest and no provenance.
    const failed = RuntimeRevisionRecordSchema.parse({
      contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
      revision_id: "rev-failed",
      tenant: "tenant-a",
      source_kind: "dockerfile",
      source_id: "src-failed",
      build_id: "build-failed",
      platform: "linux/amd64",
      created_at: "2026-10-02T02:00:00Z",
      state: "FAILED",
      publication: { complete: false, platform_verified: false, verified_at: null },
      error: "push timeout: published manifest not retrievable",
    });
    expect(failed.manifest_digest ?? null).toBeNull();
    expect(failed.repository ?? null).toBeNull();
    expect(failed.provenance_ref ?? null).toBeNull();
    expect(failed.evidence_ref ?? null).toBeNull();
    expect(failed.error).toContain("push timeout");
    expect(isRuntimeRevisionReady(failed, CURRENT_ATTEMPT)).toBe(false);
    expect(isAmbiguousPublication(failed)).toBe(false);
    // failure facts survive a round trip
    const reparsed = RuntimeRevisionRecordSchema.parse(JSON.parse(JSON.stringify(failed)));
    expect(reparsed.error).toBe(failed.error);
  });

  it("BuildOperation failure phases preserve sanitized error with no fabricated result", () => {
    const base = {
      build_id: "build-f1",
      source_id: "src-f1",
      request_id: "req-f1",
      input_fingerprint: fingerprintFor(),
      target: "prod",
      args: { A: "1" },
      platform: "linux/amd64",
      backend_id: "buildkit",
      backend_version: "1.0.0",
      frontend: "dockerfile.v1",
      operation_token: "token-f1",
    };
    const failed = BuildOperationSchema.parse({
      ...base,
      phase: "FAILED",
      error: "build failed: exit code 1",
      result: null,
    });
    expect(failed.phase).toBe("FAILED");
    expect(failed.error).toContain("exit code 1");
    expect(failed.result).toBeNull();

    // build succeeded but push/verification is ambiguous — no digest fabricated
    const ambiguous = BuildOperationSchema.parse({
      ...base,
      build_id: "build-f2",
      phase: "PUBLICATION_AMBIGUOUS",
      error: "push timeout after build success; publication unverified",
      result: null,
    });
    expect(ambiguous.phase).toBe("PUBLICATION_AMBIGUOUS");
    expect(ambiguous.result).toBeNull();
    expect(ambiguous.error).toContain("push timeout");
    expect("digest" in ambiguous).toBe(false);
  });

  it("FAILED record carrying success facts is rejected by the schema (R5b)", () => {
    // success facts are forbidden on a terminal failure record
    expect(() => makeFailedRecord({ repository: "registry.internal/tenant-a/app" })).toThrow(/repository/);
    expect(() =>
      makeFailedRecord({
        manifest_digest: DIGEST_A,
        manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
      }),
    ).toThrow(/manifest_digest/);
    expect(() =>
      makeFailedRecord({ manifest_media_type: "application/vnd.oci.image.manifest.v1+json" }),
    ).toThrow(/manifest_media_type/);
    expect(() => makeFailedRecord({ provenance_ref: "prov-1" })).toThrow(/provenance_ref/);
    expect(() =>
      makeFailedRecord({ publication: { complete: true, platform_verified: false, verified_at: null } }),
    ).toThrow(/complete/);
    expect(() =>
      makeFailedRecord({
        publication: { complete: false, platform_verified: true, verified_at: "2026-10-02T03:00:00Z" },
      }),
    ).toThrow(/platform_verified/);
    // a sanitized failure evidence_ref (private log reference) IS allowed —
    // only success facts are forbidden; safe failure facts are preserved
    const withEvidence = makeFailedRecord({ evidence_ref: "private-log://builds/build-failed" });
    expect(withEvidence.state).toBe("FAILED");
    expect(withEvidence.evidence_ref).toBe("private-log://builds/build-failed");
    expect(withEvidence.manifest_digest ?? null).toBeNull();
  });

  it("FAILED/AMBIGUOUS BuildOperation with a success-shaped result or without error is rejected (R5b)", () => {
    const base = {
      build_id: "build-f3",
      source_id: "src-f3",
      request_id: "req-f3",
      input_fingerprint: fingerprintFor(),
      target: "prod",
      args: { A: "1" },
      platform: "linux/amd64",
      backend_id: "buildkit",
      backend_version: "1.0.0",
      frontend: "dockerfile.v1",
      operation_token: "token-f3",
    };
    const successResult = {
      manifest_digest: DIGEST_A,
      manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
      publication: { complete: true, platform_verified: true },
    };
    // FAILED ⇒ result null and a sanitized error required
    expect(() =>
      BuildOperationSchema.parse({ ...base, phase: "FAILED", result: successResult, error: "boom" }),
    ).toThrow(/result/);
    expect(() => BuildOperationSchema.parse({ ...base, phase: "FAILED", result: null })).toThrow(/error/);
    expect(() => BuildOperationSchema.parse({ ...base, phase: "FAILED", result: null, error: "   " })).toThrow(
      /error/,
    );
    // PUBLICATION_AMBIGUOUS ⇒ no complete+verified publication descriptor, error required
    expect(() =>
      BuildOperationSchema.parse({ ...base, phase: "PUBLICATION_AMBIGUOUS", result: successResult, error: "push timeout" }),
    ).toThrow(/complete\+verified/);
    expect(() => BuildOperationSchema.parse({ ...base, phase: "PUBLICATION_AMBIGUOUS", result: null })).toThrow(
      /error/,
    );
    // an unverified partial result is not a success descriptor — the push may
    // have landed; only complete+verified is forbidden on the ambiguous phase
    const partial = BuildOperationSchema.parse({
      ...base,
      phase: "PUBLICATION_AMBIGUOUS",
      result: {
        manifest_digest: DIGEST_A,
        manifest_media_type: "application/vnd.oci.image.manifest.v1+json",
        publication: { complete: false, platform_verified: false },
      },
      error: "push timeout after build success; publication unverified",
    });
    expect(partial.phase).toBe("PUBLICATION_AMBIGUOUS");
    // success-shaped results remain valid on the success phase
    const published = BuildOperationSchema.parse({ ...base, phase: "PUBLISHED", result: successResult });
    expect(published.result?.publication.complete).toBe(true);
  });

  it("FAILED BuildOperation requires literal result: null — omitted result is rejected (R5c)", () => {
    const base = {
      build_id: "build-f4",
      source_id: "src-f4",
      request_id: "req-f4",
      input_fingerprint: fingerprintFor(),
      target: "prod",
      args: { A: "1" },
      platform: "linux/amd64",
      backend_id: "buildkit",
      backend_version: "1.0.0",
      frontend: "dockerfile.v1",
      operation_token: "token-f4",
    };
    // sanitized error present but result omitted (undefined) ⇒ rejected
    expect(() =>
      BuildOperationSchema.parse({ ...base, phase: "FAILED", error: "build failed: exit code 1" }),
    ).toThrow(/result/);
    // literal null remains the truthful terminal-failure shape
    const failed = BuildOperationSchema.parse({
      ...base,
      phase: "FAILED",
      error: "build failed: exit code 1",
      result: null,
    });
    expect(failed.result).toBeNull();
    // PUBLICATION_AMBIGUOUS behavior is unchanged: an omitted result stays acceptable there
    const ambiguous = BuildOperationSchema.parse({
      ...base,
      build_id: "build-f5",
      phase: "PUBLICATION_AMBIGUOUS",
      error: "push timeout after build success; publication unverified",
    });
    expect(ambiguous.result ?? null).toBeNull();
  });
});

describe("v0.6 CJ1 qualified OCI-only RT003 assignment (not native libc)", () => {
  it("projects one fully verified Dockerfile READY digest without inventing libc", () => {
    const record = makeReadyRecord({ requirements: { kernel_min: null, libc: null } });
    const projected = projectQualifiedOciRuntimeAssignment(record, "tenant-a");
    expect(projected).toEqual({
      kind: "rt003_dockerfile_oci", revision_id: "rev-1",
      repository: "registry.internal/tenant-a/app",
      manifest_digest: DIGEST_A, platform: "linux/amd64", arch: "x86_64",
    });
    expect(QualifiedOciRuntimeAssignmentSchema.parse(projected)).toEqual(projected);
    expect(projectRuntimeRevisionDescription(record, "tenant-a")).toBeUndefined();
    expect(Object.keys(projected!)).not.toContain("libc");
    expect(Object.keys(projected!)).not.toContain("evidence_ref");
    expect(Object.keys(projected!)).not.toContain("provenance_ref");
    const jobWire = JobAssignmentSchema.shape.oci_runtime.parse(projected);
    expect(jobWire?.revision_id).toBe("rev-1");
  });

  it("refuses foreign tenant, prebuilt, incomplete/unsigned publication and unknown platform", () => {
    const record = makeReadyRecord();
    expect(projectQualifiedOciRuntimeAssignment(record, "foreign")).toBeUndefined();
    expect(projectQualifiedOciRuntimeAssignment(makeReadyRecord({
      source_kind: "prebuilt", source_id: null, build_id: null, prebuilt_index: "vendor-index",
    }), "tenant-a")).toBeUndefined();
    expect(projectQualifiedOciRuntimeAssignment(makeRecord(), "tenant-a")).toBeUndefined();
    expect(projectQualifiedOciRuntimeAssignment(makeReadyRecord({
      publication: { complete: false, platform_verified: true, verified_at: null },
    }), "tenant-a")).toBeUndefined();
    expect(projectQualifiedOciRuntimeAssignment(makeReadyRecord({
      publication: { complete: true, platform_verified: false, verified_at: null },
    }), "tenant-a")).toBeUndefined();
    expect(projectQualifiedOciRuntimeAssignment(makeReadyRecord({ build_token: null }), "tenant-a")).toBeUndefined();
    expect(projectQualifiedOciRuntimeAssignment(makeReadyRecord({ platform: "windows/amd64" }), "tenant-a")).toBeUndefined();
    expect(projectQualifiedOciRuntimeAssignment(makeReadyRecord({ platform: "linux/riscv64" }), "tenant-a")).toBeUndefined();
  });

  it("rejects architecture/platform mismatch and smuggled authority fields", () => {
    const valid = projectQualifiedOciRuntimeAssignment(makeReadyRecord(), "tenant-a");
    expect(valid).toBeDefined();
    expect(QualifiedOciRuntimeAssignmentSchema.safeParse({ ...valid, arch: "arm64" }).success).toBe(false);
    expect(QualifiedOciRuntimeAssignmentSchema.safeParse({ ...valid, libc: "glibc" }).success).toBe(false);
    expect(QualifiedOciRuntimeAssignmentSchema.safeParse({ ...valid, tenant: "foreign" }).success).toBe(false);
    expect(QualifiedOciRuntimeAssignmentSchema.safeParse({ ...valid, job_id: "forged" }).success).toBe(false);
    expect(QualifiedOciRuntimeAssignmentSchema.safeParse({ ...valid, manifest_digest: "latest" }).success).toBe(false);
  });
});


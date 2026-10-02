import {
  BuildBackendCapabilitySchema,
  BuildRequestSchema,
  ManifestDigestSchema,
  ManifestMediaTypeSchema,
  RUNTIME_REVISION_CONTRACT_VERSION,
  RuntimeConsumerReferenceSchema,
  RuntimeRevisionRecordSchema,
  admitBuildRequest,
  buildInputFingerprint,
  isRuntimeRevisionPurgeEligible,
  newId,
  nowIso,
  projectRuntimeRevision,
  projectRuntimeRevisionDescription,
  sanitizeErrorText,
} from "@ecf/contracts";
import type {
  BuildBackendCapability,
  BuildBackendResultPort,
  BuildRequest,
  ManifestDigest,
  ManifestMediaType,
  RuntimeConsumerReference,
  RuntimeRef,
  RuntimeRevision,
  RuntimeRevisionRecord,
  RuntimeRevisionRequirements,
  Timestamp,
} from "@ecf/contracts";
import type {
  RuntimeBuildOperationRecord,
  RuntimeReferenceCertainty,
  RuntimeRevisionStore,
} from "./runtime-revisions/store.ts";
import { RuntimeRevisionStoreError } from "./runtime-revisions/store.ts";

export interface TrustedRuntimePrincipal {
  tenant: string;
  isAdmin: boolean;
}

export interface RuntimeManifestVerificationInput {
  repository: string;
  manifest_digest: ManifestDigest;
  manifest_media_type: ManifestMediaType;
  platform: string;
}

export type RuntimeManifestVerificationResult =
  | {
      verified: true;
      repository: string;
      manifest_digest: ManifestDigest;
      manifest_media_type: ManifestMediaType;
      platform: string;
      evidence_ref: string | null;
    }
  | { verified: false; error: string; evidence_ref: string | null };

export interface RuntimeManifestVerifier {
  verify(
    input: RuntimeManifestVerificationInput,
  ): RuntimeManifestVerificationResult | Promise<RuntimeManifestVerificationResult>;
}

export class RuntimeRevisionServiceError extends Error {
  readonly code: "validation" | "conflict" | "not_found" | "not_visible" | "verification";

  constructor(code: RuntimeRevisionServiceError["code"], message: string) {
    super(message);
    this.name = "RuntimeRevisionServiceError";
    this.code = code;
  }
}

interface NormalizedBuildSuccess {
  kind: "SUCCEEDED_PUBLISHED";
  repository: string;
  manifest_digest: ManifestDigest;
  manifest_media_type: ManifestMediaType;
  platform: string;
  input_fingerprint: string;
  provenance_ref: string | null;
  log_ref: string | null;
}

interface NormalizedBuildFailure {
  kind: "FAILED";
  message: string;
  log_ref: string | null;
}

interface NormalizedBuildAmbiguous {
  kind: "PUBLICATION_AMBIGUOUS";
  observed: string;
  reported_digest: ManifestDigest | null;
  log_ref: string | null;
}

type NormalizedBuildResult = NormalizedBuildSuccess | NormalizedBuildFailure | NormalizedBuildAmbiguous;

export interface VerifiedReadyCandidate {
  operation_id: string;
  tenant: string;
  input_hash: string;
  operation_token: string;
  revision: RuntimeRevisionRecord;
}

export type RuntimeVerificationOutcome =
  | { kind: "verified"; candidate: VerifiedReadyCandidate }
  | { kind: "not-ready"; operation: RuntimeBuildOperationRecord };

export type RuntimeReadyOutcome =
  | { kind: "ready"; revision: RuntimeRevisionRecord }
  | { kind: "not-ready"; operation: RuntimeBuildOperationRecord };

export interface RuntimeRevisionServiceDeps {
  store: RuntimeRevisionStore;
  backend: BuildBackendResultPort;
  capability: BuildBackendCapability;
  verifier: RuntimeManifestVerifier;
  now?: () => Timestamp;
  operationId?: () => string;
  operationToken?: () => string;
  revisionId?: (operationId?: string) => string;
}

export interface RequestRuntimeBuildInput {
  principal: TrustedRuntimePrincipal;
  requestKey: string;
  request: BuildRequest;
}

export interface RegisterPrebuiltInput {
  principal: TrustedRuntimePrincipal;
  revisionId?: string;
  repository: string;
  manifestDigest: string;
  manifestMediaType: string;
  platform: string;
  prebuiltIndex: string;
  visibility?: "tenant" | "shared";
  requirements?: RuntimeRevisionRequirements;
}

const verifiedCandidateAuthority = new WeakSet<object>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function normalizeBackendResult(value: unknown): NormalizedBuildResult {
  if (!isRecord(value) || typeof value["kind"] !== "string") {
    throw new RuntimeRevisionServiceError("validation", "build backend returned an invalid result shape");
  }
  if (value["kind"] === "SUCCEEDED_PUBLISHED") {
    if (
      typeof value["repository"] !== "string" ||
      typeof value["platform"] !== "string" ||
      typeof value["input_fingerprint"] !== "string"
    ) {
      throw new RuntimeRevisionServiceError("validation", "build backend success is missing immutable publication facts");
    }
    return {
      kind: "SUCCEEDED_PUBLISHED",
      repository: value["repository"],
      manifest_digest: ManifestDigestSchema.parse(value["manifest_digest"]),
      manifest_media_type: ManifestMediaTypeSchema.parse(value["manifest_media_type"]),
      platform: value["platform"],
      input_fingerprint: value["input_fingerprint"],
      provenance_ref: nullableString(value["provenance_ref"]),
      log_ref: nullableString(value["log_ref"]),
    };
  }
  if (value["kind"] === "FAILED") {
    if (typeof value["message"] !== "string") {
      throw new RuntimeRevisionServiceError("validation", "build backend failure is missing a sanitized message");
    }
    return {
      kind: "FAILED",
      message: sanitizeErrorText(value["message"]),
      log_ref: nullableString(value["log_ref"]),
    };
  }
  if (value["kind"] === "PUBLICATION_AMBIGUOUS") {
    if (typeof value["observed"] !== "string") {
      throw new RuntimeRevisionServiceError("validation", "ambiguous build result is missing an observation");
    }
    return {
      kind: "PUBLICATION_AMBIGUOUS",
      observed: sanitizeErrorText(value["observed"]),
      reported_digest:
        value["reported_digest"] == null ? null : ManifestDigestSchema.parse(value["reported_digest"]),
      log_ref: nullableString(value["log_ref"]),
    };
  }
  throw new RuntimeRevisionServiceError("validation", `unsupported build backend result kind ${value["kind"]}`);
}

function requireRepositoryWithoutTag(repository: string): string {
  const parsed = RuntimeRevisionRecordSchema.shape.repository.safeParse(repository);
  if (!parsed.success || parsed.data == null) {
    throw new RuntimeRevisionServiceError("validation", "repository must be a non-empty immutable repository without a tag");
  }
  return parsed.data;
}

function assertPrincipalCanSee(principal: TrustedRuntimePrincipal, tenant: string): void {
  if (!principal.isAdmin && principal.tenant !== tenant) {
    throw new RuntimeRevisionServiceError("not_visible", "runtime revision is not visible");
  }
}

function mapStoreError(error: unknown): never {
  if (error instanceof RuntimeRevisionStoreError) {
    if (error.code === "conflict") throw new RuntimeRevisionServiceError("conflict", error.message);
    if (error.code === "not_found") throw new RuntimeRevisionServiceError("not_found", error.message);
    throw new RuntimeRevisionServiceError("validation", error.message);
  }
  throw error;
}

export class RuntimeRevisionService {
  private readonly store: RuntimeRevisionStore;
  private readonly backend: BuildBackendResultPort;
  private readonly capability: BuildBackendCapability;
  private readonly verifier: RuntimeManifestVerifier;
  private readonly clock: () => Timestamp;
  private readonly newOperationId: () => string;
  private readonly newOperationToken: () => string;
  private readonly newRevisionId: (operationId?: string) => string;

  constructor(deps: RuntimeRevisionServiceDeps) {
    this.store = deps.store;
    this.backend = deps.backend;
    this.capability = BuildBackendCapabilitySchema.parse(deps.capability);
    this.verifier = deps.verifier;
    this.clock = deps.now ?? nowIso;
    this.newOperationId = deps.operationId ?? (() => newId("runtime-build"));
    this.newOperationToken = deps.operationToken ?? (() => newId("runtime-token"));
    this.newRevisionId = deps.revisionId ?? ((operationId) => (operationId == null ? newId("runtime-revision") : `runtime-${operationId}`));
  }

  async requestBuild(input: RequestRuntimeBuildInput): Promise<RuntimeBuildOperationRecord> {
    const request = BuildRequestSchema.parse(input.request);
    if (input.requestKey.trim() === "") {
      throw new RuntimeRevisionServiceError("validation", "requestKey must not be empty");
    }
    if (request.source.tenant !== input.principal.tenant) {
      throw new RuntimeRevisionServiceError("validation", "build source tenant must come from the trusted principal");
    }
    const admission = admitBuildRequest(this.capability, request);
    if (!admission.admitted) throw new RuntimeRevisionServiceError("validation", admission.reason);

    const inputHash = buildInputFingerprint({
      context_hash: request.source.context_hash,
      dockerfile_path: request.source.dockerfile_path,
      target: request.target ?? null,
      args: request.args,
      platform: request.platform,
      backend_id: this.capability.backend_id,
      frontend: this.capability.frontend,
    });

    let claim;
    try {
      claim = this.store.claimBuildOperation({
        operationId: this.newOperationId(),
        tenant: input.principal.tenant,
        requestKey: input.requestKey,
        inputHash,
        operationToken: this.newOperationToken(),
        source: request.source,
        request,
        createdAt: this.clock(),
      });
    } catch (error) {
      mapStoreError(error);
    }
    if (claim.kind === "replay") return claim.operation;

    const operation = claim.operation;
    try {
      this.store.transitionBuildOperation({
        operationId: operation.operation_id,
        tenant: operation.tenant,
        inputHash: operation.input_hash,
        operationToken: operation.operation_token,
        from: "REQUESTED",
        to: "BUILDING",
        updatedAt: this.clock(),
      });
    } catch (error) {
      mapStoreError(error);
    }

    let normalized: NormalizedBuildResult;
    try {
      normalized = normalizeBackendResult(await Promise.resolve(this.backend.execute(request, this.capability)));
    } catch (error) {
      const message = sanitizeErrorText(error instanceof Error ? error.message : String(error));
      try {
        return this.store.transitionBuildOperation({
          operationId: operation.operation_id,
          tenant: operation.tenant,
          inputHash: operation.input_hash,
          operationToken: operation.operation_token,
          from: "BUILDING",
          to: "FAILED",
          error: message,
          updatedAt: this.clock(),
        });
      } catch (storeError) {
        mapStoreError(storeError);
      }
    }

    if (normalized.kind === "FAILED") {
      try {
        return this.store.transitionBuildOperation({
          operationId: operation.operation_id,
          tenant: operation.tenant,
          inputHash: operation.input_hash,
          operationToken: operation.operation_token,
          from: "BUILDING",
          to: "FAILED",
          backendResult: normalized,
          error: normalized.message,
          privateEvidenceRef: normalized.log_ref,
          updatedAt: this.clock(),
        });
      } catch (error) {
        mapStoreError(error);
      }
    }
    if (normalized.kind === "PUBLICATION_AMBIGUOUS") {
      try {
        return this.store.transitionBuildOperation({
          operationId: operation.operation_id,
          tenant: operation.tenant,
          inputHash: operation.input_hash,
          operationToken: operation.operation_token,
          from: "BUILDING",
          to: "PUBLICATION_AMBIGUOUS",
          backendResult: normalized,
          error: normalized.observed,
          privateEvidenceRef: normalized.log_ref,
          updatedAt: this.clock(),
        });
      } catch (error) {
        mapStoreError(error);
      }
    }
    if (normalized.input_fingerprint !== operation.input_hash || normalized.platform !== request.platform) {
      try {
        return this.store.transitionBuildOperation({
          operationId: operation.operation_id,
          tenant: operation.tenant,
          inputHash: operation.input_hash,
          operationToken: operation.operation_token,
          from: "BUILDING",
          to: "PUBLICATION_AMBIGUOUS",
          backendResult: normalized,
          error: "backend publication facts do not match the admitted immutable input/platform",
          privateEvidenceRef: normalized.provenance_ref ?? normalized.log_ref,
          updatedAt: this.clock(),
        });
      } catch (error) {
        mapStoreError(error);
      }
    }
    requireRepositoryWithoutTag(normalized.repository);
    try {
      return this.store.transitionBuildOperation({
        operationId: operation.operation_id,
        tenant: operation.tenant,
        inputHash: operation.input_hash,
        operationToken: operation.operation_token,
        from: "BUILDING",
        to: "VERIFYING",
        backendResult: normalized,
        error: null,
        privateEvidenceRef: normalized.provenance_ref ?? normalized.log_ref,
        updatedAt: this.clock(),
      });
    } catch (error) {
      mapStoreError(error);
    }
  }

  async verifyForReady(
    principal: TrustedRuntimePrincipal,
    operationId: string,
  ): Promise<RuntimeVerificationOutcome> {
    const operation = this.store.getBuildOperation(operationId);
    if (!operation) throw new RuntimeRevisionServiceError("not_found", `build operation ${operationId} not found`);
    assertPrincipalCanSee(principal, operation.tenant);
    if (operation.state !== "VERIFYING") {
      throw new RuntimeRevisionServiceError("conflict", `operation ${operationId} is ${operation.state}, not VERIFYING`);
    }
    const backend = normalizeBackendResult(operation.backend_result);
    if (backend.kind !== "SUCCEEDED_PUBLISHED") {
      throw new RuntimeRevisionServiceError("validation", "VERIFYING operation lacks successful backend publication facts");
    }

    let verification: RuntimeManifestVerificationResult;
    try {
      verification = await Promise.resolve(
        this.verifier.verify({
          repository: backend.repository,
          manifest_digest: backend.manifest_digest,
          manifest_media_type: backend.manifest_media_type,
          platform: backend.platform,
        }),
      );
    } catch (error) {
      verification = {
        verified: false,
        error: sanitizeErrorText(error instanceof Error ? error.message : String(error)),
        evidence_ref: null,
      };
    }

    const exactVerification =
      verification.verified &&
      verification.repository === backend.repository &&
      verification.manifest_digest === backend.manifest_digest &&
      verification.manifest_media_type === backend.manifest_media_type &&
      verification.platform === backend.platform;
    if (!exactVerification) {
      const reason = verification.verified
        ? "independent registry verification returned mismatched immutable publication facts"
        : sanitizeErrorText(verification.error);
      try {
        const ambiguous = this.store.transitionBuildOperation({
          operationId: operation.operation_id,
          tenant: operation.tenant,
          inputHash: operation.input_hash,
          operationToken: operation.operation_token,
          from: "VERIFYING",
          to: "PUBLICATION_AMBIGUOUS",
          backendResult: backend,
          error: reason,
          privateEvidenceRef: verification.evidence_ref ?? operation.private_evidence_ref,
          updatedAt: this.clock(),
        });
        return { kind: "not-ready", operation: ambiguous };
      } catch (error) {
        mapStoreError(error);
      }
    }

    const verifiedAt = this.clock();
    const revision = RuntimeRevisionRecordSchema.parse({
      contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
      revision_id: this.newRevisionId(operation.operation_id),
      tenant: operation.tenant,
      visibility: "tenant",
      source_kind: "dockerfile",
      source_id: operation.source_id,
      build_id: operation.operation_id,
      prebuilt_index: null,
      platform: backend.platform,
      repository: backend.repository,
      manifest_digest: backend.manifest_digest,
      manifest_media_type: backend.manifest_media_type,
      config_image_id: null,
      requirements: { kernel_min: null, libc: null },
      provenance_ref: backend.provenance_ref,
      evidence_ref: verification.evidence_ref ?? operation.private_evidence_ref,
      created_at: verifiedAt,
      state: "READY",
      publication: { complete: true, platform_verified: true, verified_at: verifiedAt },
      build_token: operation.operation_token,
      input_fingerprint: operation.input_hash,
      error: null,
    });
    const candidate: VerifiedReadyCandidate = {
      operation_id: operation.operation_id,
      tenant: operation.tenant,
      input_hash: operation.input_hash,
      operation_token: operation.operation_token,
      revision,
    };
    verifiedCandidateAuthority.add(candidate);
    return { kind: "verified", candidate };
  }

  commitVerifiedReady(candidate: VerifiedReadyCandidate): RuntimeRevisionRecord {
    if (!verifiedCandidateAuthority.has(candidate)) {
      throw new RuntimeRevisionServiceError(
        "verification",
        "READY candidate was not produced by this service's independent verifier path",
      );
    }
    try {
      const revision = this.store.commitReady({
        operationId: candidate.operation_id,
        tenant: candidate.tenant,
        inputHash: candidate.input_hash,
        operationToken: candidate.operation_token,
        revision: candidate.revision,
        updatedAt: this.clock(),
      });
      verifiedCandidateAuthority.delete(candidate);
      return revision;
    } catch (error) {
      mapStoreError(error);
    }
  }

  async verifyAndCommitReady(
    principal: TrustedRuntimePrincipal,
    operationId: string,
  ): Promise<RuntimeReadyOutcome> {
    const outcome = await this.verifyForReady(principal, operationId);
    if (outcome.kind === "not-ready") return outcome;
    return { kind: "ready", revision: this.commitVerifiedReady(outcome.candidate) };
  }

  async retryVerification(
    principal: TrustedRuntimePrincipal,
    operationId: string,
  ): Promise<RuntimeReadyOutcome> {
    const operation = this.store.getBuildOperation(operationId);
    if (!operation) throw new RuntimeRevisionServiceError("not_found", `build operation ${operationId} not found`);
    assertPrincipalCanSee(principal, operation.tenant);
    if (operation.state !== "PUBLICATION_AMBIGUOUS") {
      throw new RuntimeRevisionServiceError("conflict", "retryVerification requires PUBLICATION_AMBIGUOUS state");
    }
    const backend = normalizeBackendResult(operation.backend_result);
    if (backend.kind !== "SUCCEEDED_PUBLISHED") {
      throw new RuntimeRevisionServiceError("conflict", "ambiguous operation has no successful publication facts to reverify");
    }
    let verifying: RuntimeBuildOperationRecord;
    try {
      verifying = this.store.transitionBuildOperation({
        operationId: operation.operation_id,
        tenant: operation.tenant,
        inputHash: operation.input_hash,
        operationToken: operation.operation_token,
        from: "PUBLICATION_AMBIGUOUS",
        to: "VERIFYING",
        error: null,
        updatedAt: this.clock(),
      });
    } catch (error) {
      mapStoreError(error);
    }
    return this.verifyAndCommitReady(principal, verifying.operation_id);
  }

  async registerPrebuilt(input: RegisterPrebuiltInput): Promise<RuntimeRevisionRecord> {
    const repository = requireRepositoryWithoutTag(input.repository);
    const manifestDigest = ManifestDigestSchema.parse(input.manifestDigest);
    const manifestMediaType = ManifestMediaTypeSchema.parse(input.manifestMediaType);
    if (input.platform.trim() === "" || input.prebuiltIndex.trim() === "") {
      throw new RuntimeRevisionServiceError("validation", "prebuilt platform and index resolution are required");
    }
    let verification: RuntimeManifestVerificationResult;
    try {
      verification = await Promise.resolve(
        this.verifier.verify({
          repository,
          manifest_digest: manifestDigest,
          manifest_media_type: manifestMediaType,
          platform: input.platform,
        }),
      );
    } catch (error) {
      throw new RuntimeRevisionServiceError(
        "verification",
        sanitizeErrorText(error instanceof Error ? error.message : String(error)),
      );
    }
    if (
      !verification.verified ||
      verification.repository !== repository ||
      verification.manifest_digest !== manifestDigest ||
      verification.manifest_media_type !== manifestMediaType ||
      verification.platform !== input.platform
    ) {
      throw new RuntimeRevisionServiceError(
        "verification",
        verification.verified
          ? "prebuilt verifier returned mismatched immutable publication facts"
          : sanitizeErrorText(verification.error),
      );
    }
    const at = this.clock();
    const revision = RuntimeRevisionRecordSchema.parse({
      contract_version: RUNTIME_REVISION_CONTRACT_VERSION,
      revision_id: input.revisionId ?? this.newRevisionId(),
      tenant: input.principal.tenant,
      visibility: input.visibility ?? "tenant",
      source_kind: "prebuilt",
      source_id: null,
      build_id: null,
      prebuilt_index: input.prebuiltIndex,
      platform: input.platform,
      repository,
      manifest_digest: manifestDigest,
      manifest_media_type: manifestMediaType,
      config_image_id: null,
      requirements: input.requirements ?? { kernel_min: null, libc: null },
      provenance_ref: null,
      evidence_ref: verification.evidence_ref,
      created_at: at,
      state: "READY",
      publication: { complete: true, platform_verified: true, verified_at: at },
      build_token: null,
      input_fingerprint: null,
      error: null,
    });
    try {
      return this.store.insertPrebuiltReady(revision);
    } catch (error) {
      mapStoreError(error);
    }
  }

  getRevision(principal: TrustedRuntimePrincipal, revisionId: string): RuntimeRevisionRecord | undefined {
    const revision = this.store.getRevision(revisionId);
    if (!revision) return undefined;
    if (!principal.isAdmin && revision.tenant !== principal.tenant) return undefined;
    return revision;
  }

  listRevisions(principal: TrustedRuntimePrincipal): RuntimeRevisionRecord[] {
    return principal.isAdmin ? this.store.listRevisions() : this.store.listRevisions(principal.tenant);
  }

  projectForJob(principal: TrustedRuntimePrincipal, revisionId: string): RuntimeRef | undefined {
    const revision = this.getRevision(principal, revisionId);
    return revision ? projectRuntimeRevision(revision, revision.tenant) : undefined;
  }

  projectForEnvironment(principal: TrustedRuntimePrincipal, revisionId: string): RuntimeRef | undefined {
    const revision = this.getRevision(principal, revisionId);
    return revision ? projectRuntimeRevision(revision, revision.tenant) : undefined;
  }

  projectDescription(principal: TrustedRuntimePrincipal, revisionId: string): RuntimeRevision | undefined {
    const revision = this.getRevision(principal, revisionId);
    return revision ? projectRuntimeRevisionDescription(revision, revision.tenant) : undefined;
  }

  addConsumerReference(
    principal: TrustedRuntimePrincipal,
    referenceInput: RuntimeConsumerReference,
    certainty: RuntimeReferenceCertainty = "retained",
  ): RuntimeConsumerReference {
    const reference = RuntimeConsumerReferenceSchema.parse(referenceInput);
    const revision = this.getRevision(principal, reference.revision_id);
    if (!revision || revision.tenant !== reference.tenant) {
      throw new RuntimeRevisionServiceError("not_visible", "runtime revision is not visible");
    }
    try {
      return this.store.addConsumerReference(reference, certainty, this.clock()).reference;
    } catch (error) {
      mapStoreError(error);
    }
  }

  removeConsumerReference(
    principal: TrustedRuntimePrincipal,
    referenceInput: RuntimeConsumerReference,
  ): boolean {
    const reference = RuntimeConsumerReferenceSchema.parse(referenceInput);
    const revision = this.getRevision(principal, reference.revision_id);
    if (!revision || revision.tenant !== reference.tenant) return false;
    return this.store.removeConsumerReference(reference);
  }

  getPurgeEligibility(
    principal: TrustedRuntimePrincipal,
    revisionId: string,
    referencesKnown = true,
  ): boolean | undefined {
    const revision = this.getRevision(principal, revisionId);
    if (!revision) return undefined;
    if (!referencesKnown) return isRuntimeRevisionPurgeEligible(undefined);
    const facts = this.store.listConsumerReferences(revision.tenant, revision.revision_id);
    if (facts.some((fact) => fact.certainty === "uncertain")) return false;
    return isRuntimeRevisionPurgeEligible(facts.map((fact) => fact.reference));
  }

  reconstructNonTerminalOperations(principal: TrustedRuntimePrincipal): RuntimeBuildOperationRecord[] {
    const operations = this.store.listRecoverableBuildOperations();
    return principal.isAdmin ? operations : operations.filter((operation) => operation.tenant === principal.tenant);
  }
}

export { createRuntimeRevisionStore } from "./runtime-revisions/store.ts";
export type {
  RuntimeBuildOperationRecord,
  RuntimeBuildOperationState,
  RuntimeReferenceCertainty,
  RuntimeReferenceFact,
  RuntimeRevisionStore,
} from "./runtime-revisions/store.ts";

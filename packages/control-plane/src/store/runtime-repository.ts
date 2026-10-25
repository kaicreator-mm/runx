/**
 * RuntimeRepository (T10) — the RT003 runtime aggregate: build operations,
 * runtime revisions, consumer references and the K01 successor
 * Job-from-Revision atomic binding. Transaction-sensitive methods run their
 * guards and mutations inside ONE StoreUnitOfWork.immediate() on the shared
 * handle — the cross-aggregate admission (revision + job row + binding +
 * reference) commits or rolls back whole through the JobRepository peer's
 * non-transactional insertJob primitive. This module holds no handle and
 * issues no BEGIN/COMMIT/ROLLBACK statements.
 */
import {
  AcceptedJobIntentSchema,
  BuildRequestSchema,
  BuildSourceSchema,
  RuntimeConsumerReferenceSchema,
  RuntimeRevisionRecordSchema,
  acceptedJobIntentFingerprint,
  archFromPlatform,
  canonicalJobFromRevisionIntent,
  isPublicationReady,
  isReadyMutationAllowed,
  JobSpecSchema,
  newId,
} from "@ecf/contracts";
import type {
  BuildRequest,
  BuildSource,
  JobFromRevisionFingerprint,
  JobFromRevisionRequest,
  JobSpec,
  RuntimeConsumerReference,
  RuntimeRevisionRecord,
  Timestamp,
} from "@ecf/contracts";
import { RuntimeRevisionStoreError } from "./errors.ts";
import { JobRepository } from "./jobs-repository.ts";
import { asString, rowToJob, rowToOperation, rowToRevision } from "./row-codecs.ts";
import type { JobRecord, RuntimeBuildOperationRecord } from "./records.ts";
import type {
  ClaimRuntimeBuildOperationInput,
  ClaimRuntimeBuildOperationResult,
  GuardedRuntimeOperationTransition,
  JobRevisionBindingIdentity,
  JobWithReferenceClaimInput,
  JobWithReferenceClaimResult,
  RuntimeReadyCommitInput,
  RuntimeReferenceCertainty,
  RuntimeReferenceFact,
} from "./store-contract.ts";
import { StoreUnitOfWork } from "./unit-of-work.ts";
import type { Bind, Row } from "./unit-of-work.ts";

// -- RT003 runtime revisions -------------------------------------------------
// Row mappers and READY-identity guards for the runtime_build_* /
// runtime_revisions / runtime_consumer_references tables.

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSuccessfulBackendResult(value: unknown): value is Record<string, unknown> & {
  kind: "SUCCEEDED_PUBLISHED";
  repository: string;
  manifest_digest: string;
  manifest_media_type: string;
  platform: string;
  input_fingerprint: string;
} {
  return (
    isRecord(value) &&
    value["kind"] === "SUCCEEDED_PUBLISHED" &&
    typeof value["repository"] === "string" &&
    typeof value["manifest_digest"] === "string" &&
    typeof value["manifest_media_type"] === "string" &&
    typeof value["platform"] === "string" &&
    typeof value["input_fingerprint"] === "string"
  );
}

function assertReadyIdentityMatchesOperation(
  operation: RuntimeBuildOperationRecord,
  revision: RuntimeRevisionRecord,
): void {
  if (revision.state !== "READY" || !isPublicationReady(revision)) {
    throw new RuntimeRevisionStoreError("invalid", "READY commit requires complete independently-verified READY revision");
  }
  if (
    revision.tenant !== operation.tenant ||
    revision.build_token !== operation.operation_token ||
    revision.input_fingerprint !== operation.input_hash
  ) {
    throw new RuntimeRevisionStoreError("conflict", "READY revision currentness does not match operation token/input/tenant");
  }
  if (
    revision.source_kind !== "dockerfile" ||
    revision.source_id !== operation.source_id ||
    revision.build_id !== operation.operation_id ||
    revision.prebuilt_index != null
  ) {
    throw new RuntimeRevisionStoreError("invalid", "dockerfile READY revision source identity does not match build operation");
  }
  const backend = operation.backend_result;
  if (!isSuccessfulBackendResult(backend)) {
    throw new RuntimeRevisionStoreError("invalid", "READY commit requires a successful persisted backend result");
  }
  if (
    revision.repository !== backend.repository ||
    revision.manifest_digest !== backend.manifest_digest ||
    revision.manifest_media_type !== backend.manifest_media_type ||
    revision.platform !== backend.platform ||
    operation.input_hash !== backend.input_fingerprint
  ) {
    throw new RuntimeRevisionStoreError("conflict", "READY revision identity differs from persisted backend publication facts");
  }
}

function sameReadyIdentity(current: RuntimeRevisionRecord, next: RuntimeRevisionRecord): boolean {
  return (
    isReadyMutationAllowed(current, next) &&
    current.source_kind === next.source_kind &&
    current.source_id === next.source_id &&
    current.build_id === next.build_id &&
    current.prebuilt_index === next.prebuilt_index
  );
}

export class RuntimeRepository {
  private readonly uow: StoreUnitOfWork;
  private readonly jobs: JobRepository;
  constructor(uow: StoreUnitOfWork, jobs: JobRepository) {
    this.uow = uow;
    this.jobs = jobs;
  }
  // -- RT003 runtime revisions -------------------------------------------------
  // Short BEGIN IMMEDIATE transactions (same pattern as the break-glass claim):
  // each transaction-sensitive method re-reads current facts, guards them, and
  // mutates inside ONE transaction on this same Store handle. No external
  // backend/registry I/O ever happens inside these transactions.


  claimBuildOperation(input: ClaimRuntimeBuildOperationInput): ClaimRuntimeBuildOperationResult {
    const source = BuildSourceSchema.parse(input.source);
    const request = BuildRequestSchema.parse(input.request);
    if (source.tenant !== input.tenant || request.source.tenant !== input.tenant || request.source.source_id !== source.source_id) {
      throw new RuntimeRevisionStoreError("invalid", "claim tenant/source/request identity mismatch");
    }
    return this.uow.immediate(() => {
      const existingRow = this.uow.get(
        `SELECT * FROM runtime_build_operations WHERE tenant = ? AND request_key = ?`,
        input.tenant,
        input.requestKey,
      );
      if (existingRow) {
        const existing = rowToOperation(existingRow);
        if (existing.input_hash !== input.inputHash) {
          throw new RuntimeRevisionStoreError("conflict", "request key is already bound to a different immutable input hash");
        }
        return { kind: "replay", operation: existing };
      }

      const sourceJson = JSON.stringify(source);
      const sourceRow = this.uow.get(
        `SELECT source_json FROM runtime_build_sources WHERE tenant = ? AND source_id = ?`,
        input.tenant,
        source.source_id,
      );
      if (sourceRow) {
        if (asString(sourceRow, "source_json") !== sourceJson) {
          throw new RuntimeRevisionStoreError("conflict", "source id is already bound to different immutable source facts");
        }
      } else {
        this.uow.run(
          `INSERT INTO runtime_build_sources (tenant, source_id, source_json, created_at) VALUES (?,?,?,?)`,
          input.tenant,
          source.source_id,
          sourceJson,
          input.createdAt,
        );
      }

      this.uow.run(
        `INSERT INTO runtime_build_operations (operation_id, tenant, request_key, input_hash, operation_token, state, source_id, request_json, backend_result_json, error, private_evidence_ref, created_at, updated_at) VALUES (?,?,?,?,?,'REQUESTED',?,?,NULL,NULL,NULL,?,?)`,
        input.operationId,
        input.tenant,
        input.requestKey,
        input.inputHash,
        input.operationToken,
        source.source_id,
        JSON.stringify(request),
        input.createdAt,
        input.createdAt,
      );
      const created = this.getBuildOperation(input.operationId);
      if (!created) throw new RuntimeRevisionStoreError("invalid", "build operation insert was not observable");
      return { kind: "created", operation: created };
    });
  }

  transitionBuildOperation(input: GuardedRuntimeOperationTransition): RuntimeBuildOperationRecord {
    return this.uow.immediate(() => {
      const row = this.uow.get(`SELECT * FROM runtime_build_operations WHERE operation_id = ?`, input.operationId);
      if (!row) throw new RuntimeRevisionStoreError("not_found", `build operation ${input.operationId} not found`);
      const current = rowToOperation(row);
      if (
        current.tenant !== input.tenant ||
        current.input_hash !== input.inputHash ||
        current.operation_token !== input.operationToken ||
        current.state !== input.from
      ) {
        throw new RuntimeRevisionStoreError("conflict", "stale build operation token/input/tenant/state");
      }

      const sets = ["state = ?", "updated_at = ?"];
      const params: Bind[] = [input.to, input.updatedAt];
      if (input.backendResult !== undefined) {
        sets.push("backend_result_json = ?");
        params.push(input.backendResult == null ? null : JSON.stringify(input.backendResult));
      }
      if (input.error !== undefined) {
        sets.push("error = ?");
        params.push(input.error);
      }
      if (input.privateEvidenceRef !== undefined) {
        sets.push("private_evidence_ref = ?");
        params.push(input.privateEvidenceRef);
      }
      params.push(input.operationId, input.tenant, input.inputHash, input.operationToken, input.from);
      const changes = this.uow.run(
        `UPDATE runtime_build_operations SET ${sets.join(", ")} WHERE operation_id = ? AND tenant = ? AND input_hash = ? AND operation_token = ? AND state = ?`,
        ...params,
      );
      if (changes !== 1) throw new RuntimeRevisionStoreError("conflict", "guarded operation transition mutated zero rows");
      const updated = this.getBuildOperation(input.operationId);
      if (!updated) throw new RuntimeRevisionStoreError("invalid", "updated build operation disappeared");
      return updated;
    });
  }

  getBuildOperation(operationId: string): RuntimeBuildOperationRecord | undefined {
    const row = this.uow.get(`SELECT * FROM runtime_build_operations WHERE operation_id = ?`, operationId);
    return row ? rowToOperation(row) : undefined;
  }

  listRecoverableBuildOperations(): RuntimeBuildOperationRecord[] {
    return this.uow.all(
      `SELECT * FROM runtime_build_operations WHERE state IN ('REQUESTED','BUILDING','VERIFYING','PUBLICATION_AMBIGUOUS') ORDER BY created_at ASC, operation_id ASC`,
    ).map(rowToOperation);
  }

  commitReady(input: RuntimeReadyCommitInput): RuntimeRevisionRecord {
    const revision = RuntimeRevisionRecordSchema.parse(input.revision);
    return this.uow.immediate(() => {
      const row = this.uow.get(`SELECT * FROM runtime_build_operations WHERE operation_id = ?`, input.operationId);
      if (!row) throw new RuntimeRevisionStoreError("not_found", `build operation ${input.operationId} not found`);
      const operation = rowToOperation(row);
      if (
        operation.tenant !== input.tenant ||
        operation.input_hash !== input.inputHash ||
        operation.operation_token !== input.operationToken ||
        operation.state !== "VERIFYING"
      ) {
        throw new RuntimeRevisionStoreError("conflict", "stale READY completion performs no mutation");
      }
      assertReadyIdentityMatchesOperation(operation, revision);

      this.uow.run(
        `INSERT INTO runtime_revisions (revision_id, tenant, state, source_kind, source_id, build_id, prebuilt_index, repository, manifest_digest, platform, record_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        revision.revision_id,
        revision.tenant,
        revision.state,
        revision.source_kind,
        revision.source_id ?? null,
        revision.build_id ?? null,
        revision.prebuilt_index ?? null,
        revision.repository as string,
        revision.manifest_digest as string,
        revision.platform,
        JSON.stringify(revision),
        revision.created_at,
      );
      const changes = this.uow.run(
        `UPDATE runtime_build_operations SET state = 'READY', error = NULL, updated_at = ? WHERE operation_id = ? AND tenant = ? AND input_hash = ? AND operation_token = ? AND state = 'VERIFYING'`,
        input.updatedAt,
        input.operationId,
        input.tenant,
        input.inputHash,
        input.operationToken,
      );
      if (changes !== 1) throw new RuntimeRevisionStoreError("conflict", "READY terminal transition mutated zero rows");
      return revision;
    });
  }

  insertPrebuiltReady(input: RuntimeRevisionRecord): RuntimeRevisionRecord {
    const revision = RuntimeRevisionRecordSchema.parse(input);
    if (
      revision.state !== "READY" ||
      revision.source_kind !== "prebuilt" ||
      revision.build_id != null ||
      revision.prebuilt_index == null ||
      !isPublicationReady(revision)
    ) {
      throw new RuntimeRevisionStoreError("invalid", "prebuilt insertion requires verified READY prebuilt identity");
    }
    return this.uow.immediate(() => {
      this.uow.run(
        `INSERT INTO runtime_revisions (revision_id, tenant, state, source_kind, source_id, build_id, prebuilt_index, repository, manifest_digest, platform, record_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        revision.revision_id,
        revision.tenant,
        revision.state,
        revision.source_kind,
        revision.source_id ?? null,
        null,
        revision.prebuilt_index ?? null,
        revision.repository as string,
        revision.manifest_digest as string,
        revision.platform,
        JSON.stringify(revision),
        revision.created_at,
      );
      return revision;
    });
  }

  getRevision(revisionId: string): RuntimeRevisionRecord | undefined {
    const row = this.uow.get(`SELECT record_json FROM runtime_revisions WHERE revision_id = ?`, revisionId);
    return row ? rowToRevision(row) : undefined;
  }

  listRevisions(tenant?: string): RuntimeRevisionRecord[] {
    const rows = tenant == null
      ? this.uow.all(`SELECT record_json FROM runtime_revisions ORDER BY created_at ASC, revision_id ASC`)
      : this.uow.all(
          `SELECT record_json FROM runtime_revisions WHERE tenant = ? ORDER BY created_at ASC, revision_id ASC`,
          tenant,
        );
    return rows.map(rowToRevision);
  }

  /** CQ04: inspect at most two canonical dockerfile OCI identities across ALL tenants/states. */
  findOciRevisions(repository: string, manifestDigest: string): RuntimeRevisionRecord[] {
    // Never trust redundant source_kind/repository/manifest_digest columns: replaceRevision
    // updates record_json only. Matching 2 is already ambiguous, so ORDER BY is unnecessary.
    const rows = this.uow.all(
      `SELECT record_json FROM runtime_revisions
       WHERE json_extract(record_json, '$.source_kind') = 'dockerfile'
         AND json_extract(record_json, '$.repository') = ?
         AND json_extract(record_json, '$.manifest_digest') = ?
       LIMIT 2`,
      repository, manifestDigest,
    );
    return rows.map(rowToRevision);
  }

  replaceRevision(input: RuntimeRevisionRecord): RuntimeRevisionRecord {
    const next = RuntimeRevisionRecordSchema.parse(input);
    return this.uow.immediate(() => {
      const row = this.uow.get(`SELECT record_json FROM runtime_revisions WHERE revision_id = ?`, next.revision_id);
      if (!row) throw new RuntimeRevisionStoreError("not_found", `revision ${next.revision_id} not found`);
      const current = rowToRevision(row);
      if (!sameReadyIdentity(current, next)) {
        throw new RuntimeRevisionStoreError("conflict", "READY repository/digest/platform/source identity is append-only");
      }
      this.uow.run(
        `UPDATE runtime_revisions SET record_json = ? WHERE revision_id = ?`,
        JSON.stringify(next),
        next.revision_id,
      );
      return next;
    });
  }

  addConsumerReference(
    input: RuntimeConsumerReference,
    certainty: RuntimeReferenceCertainty,
    createdAt: Timestamp,
  ): RuntimeReferenceFact {
    const reference = RuntimeConsumerReferenceSchema.parse(input);
    if (certainty !== "retained" && certainty !== "uncertain") {
      throw new RuntimeRevisionStoreError("invalid", "consumer reference certainty must be retained or uncertain");
    }
    return this.uow.immediate(() => {
      const revision = this.getRevision(reference.revision_id);
      if (!revision || revision.tenant !== reference.tenant) {
        throw new RuntimeRevisionStoreError("not_found", "revision not visible in reference tenant");
      }
      this.uow.run(
        `INSERT INTO runtime_consumer_references (tenant, revision_id, consumer_kind, consumer_id, certainty, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(tenant, revision_id, consumer_kind, consumer_id) DO UPDATE SET certainty = CASE WHEN excluded.certainty = 'uncertain' THEN 'uncertain' ELSE runtime_consumer_references.certainty END`,
        reference.tenant,
        reference.revision_id,
        reference.consumer_kind,
        reference.consumer_id,
        certainty,
        createdAt,
      );
      const fact = this.listConsumerReferences(reference.tenant, reference.revision_id).find(
        (item) =>
          item.reference.consumer_kind === reference.consumer_kind && item.reference.consumer_id === reference.consumer_id,
      );
      if (!fact) throw new RuntimeRevisionStoreError("invalid", "consumer reference insert was not observable");
      return fact;
    });
  }

  removeConsumerReference(input: RuntimeConsumerReference): boolean {
    const reference = RuntimeConsumerReferenceSchema.parse(input);
    return this.uow.immediate(() => {
      if (reference.consumer_kind === "job") {
        // K01 L2 §9 D-REF-01: successor reference release is DISABLED until an
        // independently tested CP-owned durable evidence producer exists. No
        // Job.state, lease absence, caller-supplied proof string, wall time or
        // UI assertion qualifies; the block is unconditional and sticky — zero
        // deletion, zero purge-eligibility change. Legacy (unbound) job-kind
        // references keep the pre-K01 behavior.
        const bound = this.uow.get(
          `SELECT job_id FROM job_revision_bindings WHERE tenant = ? AND job_id = ?`,
          reference.tenant,
          reference.consumer_id,
        );
        if (bound) {
          throw new RuntimeRevisionStoreError(
            "reference_release_not_qualified",
            "successor job reference release is disabled: no CP-owned durable retention proof exists in this version",
          );
        }
      }
      return (
        this.uow.run(
          `DELETE FROM runtime_consumer_references WHERE tenant = ? AND revision_id = ? AND consumer_kind = ? AND consumer_id = ?`,
          reference.tenant,
          reference.revision_id,
          reference.consumer_kind,
          reference.consumer_id,
        ) > 0
      );
    });
  }

  listConsumerReferences(tenant: string, revisionId: string): RuntimeReferenceFact[] {
    return this.uow.all(
      `SELECT tenant, revision_id, consumer_kind, consumer_id, certainty FROM runtime_consumer_references WHERE tenant = ? AND revision_id = ? ORDER BY consumer_kind ASC, consumer_id ASC`,
      tenant,
      revisionId,
    ).map((row) => ({
      reference: RuntimeConsumerReferenceSchema.parse({
        tenant: asString(row, "tenant"),
        revision_id: asString(row, "revision_id"),
        consumer_kind: asString(row, "consumer_kind"),
        consumer_id: asString(row, "consumer_id"),
      }),
      certainty: asString(row, "certainty") as RuntimeReferenceCertainty,
    }));
  }

  // -- K01 (#274): successor Job-from-Revision atomic binding (L2 §8 A03) ------
  //
  // Single owner of successor admission. All verification happens inside ONE
  // BEGIN IMMEDIATE on this handle: Revision columns AND record_json must
  // agree, then Job + unique binding + one retained reference commit together.
  // Injected failure between inserts (or any UNIQUE/FK rejection) rolls the
  // whole transaction back — zero partial records, zero side effects.

  /**
   * Recomputes the canonical accepted-intent fingerprint from persisted bytes
   * (stored revision id + spec_json). Never trusts a caller-supplied digest.
   */
  private admittedIntentFingerprint(revisionId: string, specJson: string): JobFromRevisionFingerprint {
    const spec = JSON.parse(specJson) as JobSpec;
    return acceptedJobIntentFingerprint(
      AcceptedJobIntentSchema.parse({
        revision_id: revisionId,
        compute: spec.compute,
        execution: spec.execution,
        network: spec.network,
        storage: spec.storage,
      }),
    );
  }

  private jobReferenceFact(tenant: string, revisionId: string, jobId: string): RuntimeReferenceFact | undefined {
    return this.listConsumerReferences(tenant, revisionId).find(
      (item) => item.reference.consumer_kind === "job" && item.reference.consumer_id === jobId,
    );
  }

  getJobRevisionBinding(tenant: string, jobId: string): JobRevisionBindingIdentity | undefined {
    const row = this.uow.get(
      `SELECT tenant, job_id, revision_id, idempotency_key FROM job_revision_bindings WHERE tenant = ? AND job_id = ?`,
      tenant,
      jobId,
    );
    if (!row) return undefined;
    return {
      tenant: asString(row, "tenant"),
      job_id: asString(row, "job_id"),
      revision_id: asString(row, "revision_id"),
      idempotency_key: asString(row, "idempotency_key"),
    };
  }

  claimJobWithReference(input: JobWithReferenceClaimInput): JobWithReferenceClaimResult {
    const tenant = input.tenant;
    const request = input.request;
    if (typeof tenant !== "string" || tenant.length === 0) {
      return { kind: "conflict", code: "conflict", message: "verified principal tenant is required" };
    }
    // Reproject the accepted workload through the frozen C01 building blocks
    // (defaults filled, canonical projection). Typed drift throws zod errors
    // here — upstream contract parsing is still re-verified, never trusted.
    const canonical = canonicalJobFromRevisionIntent(request);
    const revisionId = request.revision_id;
    const key = request.idempotency_key;
    return this.uow.immediate(() => {
      // 1. Authoritative Revision re-read inside the transaction (columns AND
      //    record_json must agree; foreign/guessed revisions are existence-
      //    hidden before any mutation).
      const row = this.uow.get(
        `SELECT revision_id, tenant, state, repository, manifest_digest, platform, record_json FROM runtime_revisions WHERE revision_id = ?`,
        revisionId,
      );
      if (!row || asString(row, "tenant") !== tenant) {
        return {
          kind: "conflict",
          code: "not_visible",
          message: "revision is not visible in the verified principal tenant",
        };
      }
      if (asString(row, "state") !== "READY") {
        return { kind: "conflict", code: "invalid_revision", message: "revision column state is not READY" };
      }
      const record = rowToRevision(row);
      // F280-02 (#280): the row's SQL primary key and the record_json primary
      // identity must be the SAME revision. A READY row whose JSON asserts a
      // different well-formed identity is a forged row/JSON boundary — deny
      // before any admission work, with zero side effects.
      if (asString(row, "revision_id") !== revisionId || record.revision_id !== revisionId) {
        return {
          kind: "conflict",
          code: "invalid_revision",
          message: "revision row primary key disagrees with record_json primary identity",
        };
      }
      if (record.tenant !== tenant) {
        return { kind: "conflict", code: "not_visible", message: "revision record tenant differs from the principal tenant" };
      }
      if (record.state !== "READY" || !isPublicationReady(record)) {
        return {
          kind: "conflict",
          code: "invalid_revision",
          message: "revision record_json is not a complete verified READY publication",
        };
      }
      const colRepo = asString(row, "repository");
      const colDigest = asString(row, "manifest_digest");
      const colPlatform = asString(row, "platform");
      if (record.repository !== colRepo || record.manifest_digest !== colDigest || record.platform !== colPlatform) {
        return {
          kind: "conflict",
          code: "invalid_revision",
          message: "READY state-vs-JSON drift: record_json disagrees with the immutable columns",
        };
      }
      if (archFromPlatform(colPlatform) === undefined) {
        return { kind: "conflict", code: "invalid_revision", message: `unsupported revision platform ${colPlatform}` };
      }

      // 2. Canonical accepted-intent fingerprint over the reprojected request.
      const requestFingerprint = acceptedJobIntentFingerprint(canonical);

      // 3. Idempotency resolution under the same write lock: replay never
      //    redispatches, conflicts never create twins or references. The
      //    binding table's UNIQUE(tenant, idempotency_key) is the durable
      //    authority: a job row whose tenant/key columns drifted away from its
      //    binding must NOT fall through to a twin admission (F280-01, #280).
      const binding = this.uow.get(
        `SELECT * FROM job_revision_bindings WHERE tenant = ? AND idempotency_key = ?`,
        tenant,
        key,
      );
      if (binding) {
        const existingId = asString(binding, "job_id");
        const existingRow = this.uow.get(`SELECT * FROM jobs WHERE id = ?`, existingId);
        if (!existingRow) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "binding references a job row that no longer exists",
          };
        }
        if (asString(binding, "tenant") !== tenant || asString(binding, "idempotency_key") !== key) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted binding identity drifted from the requested tenant/idempotency key",
          };
        }
        if (asString(existingRow, "tenant") !== tenant || asString(existingRow, "idempotency_key") !== key) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor job identity drifted from the requested tenant/idempotency key",
          };
        }
        if (asString(binding, "revision_id") !== revisionId) {
          return {
            kind: "conflict",
            code: "conflict",
            message: "same idempotency key is durably bound to a different revision",
          };
        }
        // F280-01 (#280): the persisted spec is mutable via Store.updateJob, so
        // replay must re-verify the immutable projection inside the lock: the
        // spec runtime must equal the CURRENT verified Revision publication
        // bytes, and the spec job identity must equal the requested durable
        // identity. Any drift is a typed unknown_state with zero new rows.
        const specJson = asString(existingRow, "spec_json");
        let persistedSpec: JobSpec;
        try {
          persistedSpec = JSON.parse(specJson) as JobSpec;
        } catch {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor job spec is not recoverable JSON",
          };
        }
        const persistedRuntime = (persistedSpec as { runtime?: { image?: unknown; digest?: unknown } }).runtime;
        if (persistedRuntime?.image !== colRepo || persistedRuntime?.digest !== colDigest) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor job runtime drifted from the verified READY revision publication",
          };
        }
        const persistedJobIdentity = (persistedSpec as { job?: { tenant?: unknown; idempotency_key?: unknown; source?: unknown } }).job;
        if (
          persistedJobIdentity?.tenant !== tenant ||
          persistedJobIdentity?.idempotency_key !== key ||
          persistedJobIdentity?.source !== "revision"
        ) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor job spec identity drifted from the accepted durable identity",
          };
        }
        let storedFingerprint: JobFromRevisionFingerprint;
        try {
          storedFingerprint = this.admittedIntentFingerprint(revisionId, specJson);
        } catch {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor job spec does not recover into the canonical accepted intent",
          };
        }
        if (asString(binding, "fingerprint") !== storedFingerprint) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted binding fingerprint does not match the persisted job spec",
          };
        }
        if (storedFingerprint !== requestFingerprint) {
          return {
            kind: "conflict",
            code: "conflict",
            message: "same idempotency key with a different canonical accepted intent",
          };
        }
        const fact = this.jobReferenceFact(tenant, revisionId, existingId);
        if (!fact) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "bound successor job is missing its committed protective reference",
          };
        }
        return { kind: "replay", job: rowToJob(existingRow), reference: fact, fingerprint: requestFingerprint };
      }

      // No binding for this (tenant, key): a job row here is either true legacy
      // history (never silently bound — unbound_existing) or a bound successor
      // whose binding identity drifted away from the job (typed unknown_state;
      // never rebound, never a twin admission).
      const legacyRow = this.uow.get(`SELECT * FROM jobs WHERE tenant = ? AND idempotency_key = ?`, tenant, key);
      if (legacyRow) {
        const driftedBinding = this.uow.get(
          `SELECT job_id FROM job_revision_bindings WHERE tenant = ? AND job_id = ?`,
          tenant,
          asString(legacyRow, "id"),
        );
        if (driftedBinding) {
          return {
            kind: "conflict",
            code: "unknown_state",
            message: "persisted successor binding identity drifted from the bound job; history is never rebound",
          };
        }
        return {
          kind: "conflict",
          code: "unbound_existing",
          message: "existing job for this idempotency key has no successor binding; legacy history is never silently bound",
        };
      }

      // 4. New admission: ordinary Queued Job with runtime derived from the
      //    stored immutable publication, Job + binding + reference committed
      //    atomically. Post-insert the binding fingerprint is recomputed from
      //    the persisted spec bytes; any disagreement rolls everything back.
      const spec = JobSpecSchema.parse({
        job: { idempotency_key: key, tenant, source: "revision" },
        compute: canonical.compute,
        runtime: { image: colRepo, digest: colDigest },
        storage: canonical.storage,
        network: canonical.network,
        execution: canonical.execution,
      });
      const now = input.createdAt;
      const job: JobRecord = {
        job_id: newId("job"),
        spec,
        state: "Queued",
        attempt: 1,
        lease_id: null,
        placement_id: null,
        cancel_requested: false,
        created_at: now,
        updated_at: now,
        queued_at: now,
        started_at: null,
        finished_at: null,
        result: null,
        last_error: null,
        not_before: null,
      };
      this.jobs.insertJob(job);
      this.uow.run(
        `INSERT INTO job_revision_bindings (tenant, job_id, revision_id, idempotency_key, fingerprint, created_at) VALUES (?,?,?,?,?,?)`,
        tenant,
        job.job_id,
        revisionId,
        key,
        requestFingerprint,
        now,
      );
      this.uow.run(
        `INSERT INTO runtime_consumer_references (tenant, revision_id, consumer_kind, consumer_id, certainty, created_at) VALUES (?,?,'job',?,'retained',?)`,
        tenant,
        revisionId,
        job.job_id,
        now,
      );
      const fact = this.jobReferenceFact(tenant, revisionId, job.job_id);
      if (!fact) {
        throw new RuntimeRevisionStoreError("invalid", "committed reference was not observable inside the transaction");
      }
      const persistedRow = this.uow.get(`SELECT spec_json FROM jobs WHERE id = ?`, job.job_id);
      if (!persistedRow) {
        throw new RuntimeRevisionStoreError("invalid", "committed job was not observable inside the transaction");
      }
      const committedFingerprint = this.admittedIntentFingerprint(revisionId, asString(persistedRow, "spec_json"));
      if (committedFingerprint !== requestFingerprint) {
        throw new RuntimeRevisionStoreError(
          "invalid",
          "persisted job spec does not reproduce the canonical accepted fingerprint; rolling back the admission",
        );
      }
      return { kind: "created", job, reference: fact, fingerprint: committedFingerprint };
    });
  }
}

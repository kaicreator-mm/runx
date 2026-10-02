import type { DatabaseSync } from "node:sqlite";
import {
  BuildRequestSchema,
  BuildSourceSchema,
  RuntimeConsumerReferenceSchema,
  RuntimeRevisionRecordSchema,
  isPublicationReady,
  isReadyMutationAllowed,
} from "@ecf/contracts";
import type {
  BuildRequest,
  BuildSource,
  RuntimeConsumerReference,
  RuntimeRevisionRecord,
  Timestamp,
} from "@ecf/contracts";
import { SqliteStore } from "../store/sqlite.ts";

export type RuntimeBuildOperationState =
  | "REQUESTED"
  | "BUILDING"
  | "VERIFYING"
  | "READY"
  | "FAILED"
  | "PUBLICATION_AMBIGUOUS";

export interface RuntimeBuildOperationRecord {
  operation_id: string;
  tenant: string;
  request_key: string;
  input_hash: string;
  operation_token: string;
  state: RuntimeBuildOperationState;
  source_id: string;
  request: BuildRequest;
  backend_result: unknown | null;
  error: string | null;
  private_evidence_ref: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ClaimRuntimeBuildOperationInput {
  operationId: string;
  tenant: string;
  requestKey: string;
  inputHash: string;
  operationToken: string;
  source: BuildSource;
  request: BuildRequest;
  createdAt: Timestamp;
}

export type ClaimRuntimeBuildOperationResult =
  | { kind: "created"; operation: RuntimeBuildOperationRecord }
  | { kind: "replay"; operation: RuntimeBuildOperationRecord };

export interface GuardedRuntimeOperationTransition {
  operationId: string;
  tenant: string;
  inputHash: string;
  operationToken: string;
  from: RuntimeBuildOperationState;
  to: RuntimeBuildOperationState;
  backendResult?: unknown | null;
  error?: string | null;
  privateEvidenceRef?: string | null;
  updatedAt: Timestamp;
}

export interface RuntimeReadyCommitInput {
  operationId: string;
  tenant: string;
  inputHash: string;
  operationToken: string;
  revision: RuntimeRevisionRecord;
  updatedAt: Timestamp;
}

export type RuntimeReferenceCertainty = "retained" | "uncertain";

export interface RuntimeReferenceFact {
  reference: RuntimeConsumerReference;
  certainty: RuntimeReferenceCertainty;
}

export class RuntimeRevisionStoreError extends Error {
  readonly code: "conflict" | "not_found" | "invalid";

  constructor(code: RuntimeRevisionStoreError["code"], message: string) {
    super(message);
    this.name = "RuntimeRevisionStoreError";
    this.code = code;
  }
}

export interface RuntimeRevisionStore {
  claimBuildOperation(input: ClaimRuntimeBuildOperationInput): ClaimRuntimeBuildOperationResult;
  transitionBuildOperation(input: GuardedRuntimeOperationTransition): RuntimeBuildOperationRecord;
  getBuildOperation(operationId: string): RuntimeBuildOperationRecord | undefined;
  listRecoverableBuildOperations(): RuntimeBuildOperationRecord[];

  commitReady(input: RuntimeReadyCommitInput): RuntimeRevisionRecord;
  insertPrebuiltReady(revision: RuntimeRevisionRecord): RuntimeRevisionRecord;
  getRevision(revisionId: string): RuntimeRevisionRecord | undefined;
  listRevisions(tenant?: string): RuntimeRevisionRecord[];
  replaceRevision(revision: RuntimeRevisionRecord): RuntimeRevisionRecord;

  addConsumerReference(
    reference: RuntimeConsumerReference,
    certainty: RuntimeReferenceCertainty,
    createdAt: Timestamp,
  ): RuntimeReferenceFact;
  removeConsumerReference(reference: RuntimeConsumerReference): boolean;
  listConsumerReferences(tenant: string, revisionId: string): RuntimeReferenceFact[];
}

type Row = Record<string, unknown>;
type Bind = string | number | null;

type SqliteStoreRuntimeAccess = { db: DatabaseSync };

function runtimeDb(store: SqliteStore): DatabaseSync {
  // SqliteStore's DatabaseSync handle is the existing S1 authority. RT003 does
  // not open a second connection/database; it layers bounded transactions on
  // the same handle while production Store integration remains line-local.
  return (store as unknown as SqliteStoreRuntimeAccess).db;
}

function asString(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new RuntimeRevisionStoreError("invalid", `column ${key} is not text`);
  return value;
}

function asNullableString(row: Row, key: string): string | null {
  const value = row[key];
  if (value == null) return null;
  if (typeof value !== "string") throw new RuntimeRevisionStoreError("invalid", `column ${key} is not text`);
  return value;
}

function parseJson(value: unknown, label: string): unknown {
  if (typeof value !== "string") throw new RuntimeRevisionStoreError("invalid", `${label} is not JSON text`);
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new RuntimeRevisionStoreError("invalid", `${label} is invalid JSON`);
  }
}

function rowToOperation(row: Row): RuntimeBuildOperationRecord {
  const backend = row["backend_result_json"];
  return {
    operation_id: asString(row, "operation_id"),
    tenant: asString(row, "tenant"),
    request_key: asString(row, "request_key"),
    input_hash: asString(row, "input_hash"),
    operation_token: asString(row, "operation_token"),
    state: asString(row, "state") as RuntimeBuildOperationState,
    source_id: asString(row, "source_id"),
    request: BuildRequestSchema.parse(parseJson(row["request_json"], "request_json")),
    backend_result: backend == null ? null : parseJson(backend, "backend_result_json"),
    error: asNullableString(row, "error"),
    private_evidence_ref: asNullableString(row, "private_evidence_ref"),
    created_at: asString(row, "created_at"),
    updated_at: asString(row, "updated_at"),
  };
}

function rowToRevision(row: Row): RuntimeRevisionRecord {
  return RuntimeRevisionRecordSchema.parse(parseJson(row["record_json"], "record_json"));
}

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

function run(db: DatabaseSync, sql: string, ...params: Bind[]): number {
  return Number(db.prepare(sql).run(...params).changes);
}

function get(db: DatabaseSync, sql: string, ...params: Bind[]): Row | undefined {
  return db.prepare(sql).get(...params) as Row | undefined;
}

function all(db: DatabaseSync, sql: string, ...params: Bind[]): Row[] {
  return db.prepare(sql).all(...params) as Row[];
}

function immediate<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const value = fn();
    db.exec("COMMIT;");
    return value;
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
}

class SqliteRuntimeRevisionStore implements RuntimeRevisionStore {
  private readonly db: DatabaseSync;

  constructor(store: SqliteStore) {
    this.db = runtimeDb(store);
  }

  claimBuildOperation(input: ClaimRuntimeBuildOperationInput): ClaimRuntimeBuildOperationResult {
    const source = BuildSourceSchema.parse(input.source);
    const request = BuildRequestSchema.parse(input.request);
    if (source.tenant !== input.tenant || request.source.tenant !== input.tenant || request.source.source_id !== source.source_id) {
      throw new RuntimeRevisionStoreError("invalid", "claim tenant/source/request identity mismatch");
    }
    return immediate(this.db, () => {
      const existingRow = get(
        this.db,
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
      const sourceRow = get(
        this.db,
        `SELECT source_json FROM runtime_build_sources WHERE tenant = ? AND source_id = ?`,
        input.tenant,
        source.source_id,
      );
      if (sourceRow) {
        if (asString(sourceRow, "source_json") !== sourceJson) {
          throw new RuntimeRevisionStoreError("conflict", "source id is already bound to different immutable source facts");
        }
      } else {
        run(
          this.db,
          `INSERT INTO runtime_build_sources (tenant, source_id, source_json, created_at) VALUES (?,?,?,?)`,
          input.tenant,
          source.source_id,
          sourceJson,
          input.createdAt,
        );
      }

      run(
        this.db,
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
    return immediate(this.db, () => {
      const row = get(this.db, `SELECT * FROM runtime_build_operations WHERE operation_id = ?`, input.operationId);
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
      const changes = run(
        this.db,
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
    const row = get(this.db, `SELECT * FROM runtime_build_operations WHERE operation_id = ?`, operationId);
    return row ? rowToOperation(row) : undefined;
  }

  listRecoverableBuildOperations(): RuntimeBuildOperationRecord[] {
    return all(
      this.db,
      `SELECT * FROM runtime_build_operations WHERE state IN ('REQUESTED','BUILDING','VERIFYING','PUBLICATION_AMBIGUOUS') ORDER BY created_at ASC, operation_id ASC`,
    ).map(rowToOperation);
  }

  commitReady(input: RuntimeReadyCommitInput): RuntimeRevisionRecord {
    const revision = RuntimeRevisionRecordSchema.parse(input.revision);
    return immediate(this.db, () => {
      const row = get(this.db, `SELECT * FROM runtime_build_operations WHERE operation_id = ?`, input.operationId);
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

      run(
        this.db,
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
      const changes = run(
        this.db,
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
    immediate(this.db, () => {
      run(
        this.db,
        `INSERT INTO runtime_revisions (revision_id, tenant, state, source_kind, source_id, build_id, prebuilt_index, repository, manifest_digest, platform, record_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        revision.revision_id,
        revision.tenant,
        revision.state,
        revision.source_kind,
        revision.source_id ?? null,
        null,
        revision.prebuilt_index,
        revision.repository as string,
        revision.manifest_digest as string,
        revision.platform,
        JSON.stringify(revision),
        revision.created_at,
      );
    });
    return revision;
  }

  getRevision(revisionId: string): RuntimeRevisionRecord | undefined {
    const row = get(this.db, `SELECT record_json FROM runtime_revisions WHERE revision_id = ?`, revisionId);
    return row ? rowToRevision(row) : undefined;
  }

  listRevisions(tenant?: string): RuntimeRevisionRecord[] {
    const rows = tenant == null
      ? all(this.db, `SELECT record_json FROM runtime_revisions ORDER BY created_at ASC, revision_id ASC`)
      : all(
          this.db,
          `SELECT record_json FROM runtime_revisions WHERE tenant = ? ORDER BY created_at ASC, revision_id ASC`,
          tenant,
        );
    return rows.map(rowToRevision);
  }

  replaceRevision(input: RuntimeRevisionRecord): RuntimeRevisionRecord {
    const next = RuntimeRevisionRecordSchema.parse(input);
    return immediate(this.db, () => {
      const row = get(this.db, `SELECT record_json FROM runtime_revisions WHERE revision_id = ?`, next.revision_id);
      if (!row) throw new RuntimeRevisionStoreError("not_found", `revision ${next.revision_id} not found`);
      const current = rowToRevision(row);
      if (!sameReadyIdentity(current, next)) {
        throw new RuntimeRevisionStoreError("conflict", "READY repository/digest/platform/source identity is append-only");
      }
      run(
        this.db,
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
    const revision = this.getRevision(reference.revision_id);
    if (!revision || revision.tenant !== reference.tenant) {
      throw new RuntimeRevisionStoreError("not_found", "revision not visible in reference tenant");
    }
    run(
      this.db,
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
  }

  removeConsumerReference(input: RuntimeConsumerReference): boolean {
    const reference = RuntimeConsumerReferenceSchema.parse(input);
    return (
      run(
        this.db,
        `DELETE FROM runtime_consumer_references WHERE tenant = ? AND revision_id = ? AND consumer_kind = ? AND consumer_id = ?`,
        reference.tenant,
        reference.revision_id,
        reference.consumer_kind,
        reference.consumer_id,
      ) > 0
    );
  }

  listConsumerReferences(tenant: string, revisionId: string): RuntimeReferenceFact[] {
    return all(
      this.db,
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
}

export function createRuntimeRevisionStore(store: SqliteStore): RuntimeRevisionStore {
  return new SqliteRuntimeRevisionStore(store);
}

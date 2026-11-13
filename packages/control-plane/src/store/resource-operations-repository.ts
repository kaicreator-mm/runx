/**
 * ResourceOperationsRepository (M03, #657) — the ONE CP Store journal for
 * image build create/status/list (and the reserved `agent_task` kind a later
 * bounded task reuses). Claim is tenant+request_key with an immutable
 * canonical input fingerprint (same fingerprint replays the existing row,
 * a different fingerprint is a typed conflict); transitions are guarded
 * token+fingerprint+from-status CAS over a frozen legal-transition set, and
 * OUTCOME_UNKNOWN is the typed terminal-uncertain status that stays
 * recoverable. Image READY publication is ATOMIC with the journal terminal
 * transition: the NodeImageRevision register and the SUCCEEDED transition
 * commit in one StoreUnitOfWork transaction. The journal records operations
 * only — it never controls Cloud acquisition, holds no lease/allocation
 * authority and leaves RT003's runtime_build_operations untouched. This
 * module holds no handle and issues no BEGIN/COMMIT/ROLLBACK statements.
 */
import { EcfError, NodeImageRevisionSchema } from "@ecf/contracts";
import type { NodeImageRevision } from "@ecf/contracts";
import { canonicalNodeImageJson } from "../config.ts";
import type { NodeImageRegistrySnapshot } from "./records.ts";
import { rowToNodeImageRevision, rowToResourceOperation, strOrNull } from "./row-codecs.ts";
import type { ResourceOperationKind, ResourceOperationRecord, ResourceOperationStatus } from "./records.ts";
import type {
  AgentTaskSuccessPublicationInput,
  ClaimResourceOperationInput,
  ClaimResourceOperationResult,
  ImageReadyPublicationInput,
  ImageReadyPublicationResult,
  ResourceOperationListQuery,
  ResourceOperationOutputUpdateInput,
  ResourceOperationTransitionInput,
} from "./store-contract.ts";
import { StoreUnitOfWork } from "./unit-of-work.ts";
import type { Bind, Row } from "./unit-of-work.ts";

/** Bounded journal listing (mirrors the B02 lease-page bound discipline). */
export const RESOURCE_OPERATION_LIST_DEFAULT_LIMIT = 100;
export const RESOURCE_OPERATION_LIST_MAX_LIMIT = 500;

export function clampResourceOperationListLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return RESOURCE_OPERATION_LIST_DEFAULT_LIMIT;
  return Math.max(1, Math.min(RESOURCE_OPERATION_LIST_MAX_LIMIT, Math.floor(limit)));
}

/** The recoverable (non-terminal) journal statuses — restart readback set. */
export const RESOURCE_OPERATION_RECOVERABLE_STATUSES: readonly ResourceOperationStatus[] = [
  "PENDING",
  "RUNNING",
  "OUTCOME_UNKNOWN",
];

/**
 * Frozen legal-transition set (fail-closed: anything not listed is a typed
 * validation error, never a silent rewrite). SUCCEEDED is reachable from
 * RUNNING/OUTCOME_UNKNOWN through the kind-specific ATOMIC publication path
 * only — the generic transition refuses it.
 */
const LEGAL_TRANSITIONS: ReadonlyMap<ResourceOperationStatus, readonly ResourceOperationStatus[]> = new Map([
  ["PENDING", ["RUNNING", "FAILED"]],
  ["RUNNING", ["SUCCEEDED", "OUTCOME_UNKNOWN", "FAILED"]],
  ["OUTCOME_UNKNOWN", ["SUCCEEDED", "FAILED"]],
  ["SUCCEEDED", []],
  ["FAILED", []],
]);

function assertLegalTransition(from: ResourceOperationStatus, to: ResourceOperationStatus): void {
  if (from === to) {
    throw new EcfError("validation", `resource operation transition ${from} -> ${to} is a no-op`);
  }
  const legal = LEGAL_TRANSITIONS.get(from);
  if (!legal || !legal.includes(to)) {
    throw new EcfError(
      "validation",
      `resource operation transition ${from} -> ${to} is not a legal typed transition`,
    );
  }
}

function readOperation(uow: StoreUnitOfWork, opId: string): ResourceOperationRecord {
  const row = uow.get(`SELECT * FROM resource_operations WHERE op_id = ?`, opId);
  if (!row) throw new EcfError("not_found", `resource operation ${opId} not found`);
  return rowToResourceOperation(row);
}

/**
 * Image READY publication verification: the revision is schema-parsed (which
 * applies the frozen NodeImageRevision invariants — positive system disk,
 * bounded layers) and must carry at least one fully-identified provider image
 * (provider/region/image_id all non-empty) — provider, target platform region
 * and disk size are exactly what launch consumes, so a revision without a
 * usable image identity is never registerable as READY.
 */
export function assertImageRevisionPublishable(revisionInput: NodeImageRevision): NodeImageRevision {
  const revision = NodeImageRevisionSchema.parse(revisionInput);
  if (revision.images.length === 0) {
    throw new EcfError("validation", "READY image publication requires at least one provider image entry");
  }
  for (const image of revision.images) {
    if (image.provider === "" || image.region === "" || image.image_id === "") {
      throw new EcfError(
        "validation",
        "READY image publication requires non-empty provider, region and image_id on every image entry",
      );
    }
  }
  return revision;
}

export class ResourceOperationsRepository {
  private readonly uow: StoreUnitOfWork;
  constructor(uow: StoreUnitOfWork) {
    this.uow = uow;
  }

  claimResourceOperation(input: ClaimResourceOperationInput): ClaimResourceOperationResult {
    if (input.opId === "" || input.tenant === "" || input.requestKey === "") {
      throw new EcfError("validation", "resource operation claim requires op id, tenant and request key");
    }
    if (input.inputFingerprint === "" || input.operationToken === "") {
      throw new EcfError("validation", "resource operation claim requires an input fingerprint and operation token");
    }
    let inputJson: string;
    try {
      inputJson = JSON.stringify(input.input);
    } catch {
      throw new EcfError("validation", "resource operation input is not serializable");
    }
    return this.uow.immediate(() => {
      const existingRow = this.uow.get(
        `SELECT * FROM resource_operations WHERE tenant = ? AND request_key = ?`,
        input.tenant,
        input.requestKey,
      );
      if (existingRow) {
        const existing = rowToResourceOperation(existingRow);
        if (existing.input_fingerprint !== input.inputFingerprint) {
          throw new EcfError(
            "conflict",
            "request key is already bound to a different immutable input fingerprint",
          );
        }
        if (existing.kind !== input.kind) {
          throw new EcfError("conflict", "request key is already bound to a different operation kind");
        }
        return { kind: "replay", operation: existing };
      }
      this.uow.run(
        `INSERT INTO resource_operations
           (op_id, tenant, request_key, kind, input_fingerprint, operation_token, status, input_json, output_json, error, created_at, updated_at)
         VALUES (?,?,?,?,?,?,'PENDING',?,NULL,NULL,?,?)`,
        input.opId,
        input.tenant,
        input.requestKey,
        input.kind,
        input.inputFingerprint,
        input.operationToken,
        inputJson,
        input.createdAt,
        input.createdAt,
      );
      return { kind: "created", operation: readOperation(this.uow, input.opId) };
    });
  }

  getResourceOperation(opId: string): ResourceOperationRecord | undefined {
    const row = this.uow.get(`SELECT * FROM resource_operations WHERE op_id = ?`, opId);
    return row ? rowToResourceOperation(row) : undefined;
  }

  getResourceOperationByRequestKey(tenant: string, requestKey: string): ResourceOperationRecord | undefined {
    const row = this.uow.get(
      `SELECT * FROM resource_operations WHERE tenant = ? AND request_key = ?`,
      tenant,
      requestKey,
    );
    return row ? rowToResourceOperation(row) : undefined;
  }

  /**
   * Guarded provider-result metadata update while RUNNING. This persists
   * externally created image/instance identities without pretending the
   * provider operation has reached a terminal state. Existing keys are
   * immutable; identical retries are idempotent.
   */
  updateResourceOperationOutput(input: ResourceOperationOutputUpdateInput): ResourceOperationRecord {
    if (input.output == null || typeof input.output !== "object" || Array.isArray(input.output)) {
      throw new EcfError("validation", "resource operation output update must be a JSON object");
    }
    let incoming: string;
    try {
      incoming = JSON.stringify(input.output);
    } catch {
      throw new EcfError("validation", "resource operation output update is not serializable");
    }
    return this.uow.immediate(() => {
      const current = readOperation(this.uow, input.opId);
      this.assertTransitionGuard(current, {
        tenant: input.tenant,
        inputFingerprint: input.inputFingerprint,
        operationToken: input.operationToken,
        from: input.expectedStatus,
      });
      const existing = current.output != null && typeof current.output === "object" && !Array.isArray(current.output)
        ? current.output as Record<string, unknown>
        : {};
      for (const [key, value] of Object.entries(input.output)) {
        if (Object.hasOwn(existing, key) && JSON.stringify(existing[key]) !== JSON.stringify(value)) {
          throw new EcfError("conflict", `resource operation output field ${key} is already bound to a different provider result`);
        }
      }
      const merged = { ...existing, ...input.output };
      const changes = this.uow.run(
        `UPDATE resource_operations SET output_json = ?, updated_at = ?
         WHERE op_id = ? AND tenant = ? AND input_fingerprint = ? AND operation_token = ? AND status = ?`,
        JSON.stringify(merged),
        input.updatedAt,
        input.opId,
        input.tenant,
        input.inputFingerprint,
        input.operationToken,
        input.expectedStatus,
      );
      if (changes !== 1) {
        throw new EcfError("conflict", "guarded resource operation output update mutated zero rows");
      }
      return readOperation(this.uow, input.opId);
    });
  }

  transitionResourceOperation(input: ResourceOperationTransitionInput): ResourceOperationRecord {
    assertLegalTransition(input.from, input.to);
    if (input.to === "SUCCEEDED") {
      throw new EcfError(
        "validation",
        "terminal SUCCEEDED is owned by the kind-specific atomic publication path, not by the generic transition",
      );
    }
    return this.uow.immediate(() => {
      const current = readOperation(this.uow, input.opId);
      this.assertTransitionGuard(current, input);
      const sets = ["status = ?", "updated_at = ?"];
      const params: Bind[] = [input.to, input.updatedAt];
      if (input.output !== undefined) {
        sets.push("output_json = ?");
        params.push(input.output == null ? null : JSON.stringify(input.output));
      }
      if (input.error !== undefined) {
        sets.push("error = ?");
        params.push(input.error);
      }
      params.push(input.opId, input.tenant, input.inputFingerprint, input.operationToken, input.from);
      const changes = this.uow.run(
        `UPDATE resource_operations SET ${sets.join(", ")}
         WHERE op_id = ? AND tenant = ? AND input_fingerprint = ? AND operation_token = ? AND status = ?`,
        ...params,
      );
      if (changes !== 1) {
        throw new EcfError("conflict", "guarded resource operation transition mutated zero rows");
      }
      return readOperation(this.uow, input.opId);
    });
  }

  listResourceOperations(query: ResourceOperationListQuery = {}): ResourceOperationRecord[] {
    const where: string[] = [];
    const params: Bind[] = [];
    if (query.tenant !== undefined) {
      where.push("tenant = ?");
      params.push(query.tenant);
    }
    if (query.kind !== undefined) {
      where.push("kind = ?");
      params.push(query.kind);
    }
    if (query.status !== undefined) {
      where.push("status = ?");
      params.push(query.status);
    }
    const limit = clampResourceOperationListLimit(query.limit);
    const sql = `SELECT * FROM resource_operations ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                 ORDER BY created_at DESC, op_id ASC LIMIT ${limit}`;
    return this.uow.all(sql, ...params).map(rowToResourceOperation);
  }

  listRecoverableResourceOperations(kind?: ResourceOperationKind): ResourceOperationRecord[] {
    const placeholders = RESOURCE_OPERATION_RECOVERABLE_STATUSES.map(() => "?").join(",");
    const params: Bind[] = [...RESOURCE_OPERATION_RECOVERABLE_STATUSES];
    let sql = `SELECT * FROM resource_operations WHERE status IN (${placeholders})`;
    if (kind !== undefined) {
      sql += ` AND kind = ?`;
      params.push(kind);
    }
    sql += ` ORDER BY created_at ASC, op_id ASC`;
    return this.uow.all(sql, ...params).map(rowToResourceOperation);
  }

  /**
   * Support-A03: publish an independently verified, immutable task-result
   * pointer and journal terminal SUCCEEDED in ONE existing Store transaction.
   * No AgentTask table, no provider/lease authority and no write to ZCode DB.
   * A verified duplicate call with the same pointer is an idempotent readback.
   */
  publishAgentTaskSuccess(input: AgentTaskSuccessPublicationInput): ResourceOperationRecord {
    const result = input.result;
    if (input.from !== "RUNNING" && input.from !== "OUTCOME_UNKNOWN") {
      throw new EcfError("validation", "agent task success requires RUNNING or OUTCOME_UNKNOWN");
    }
    if (result == null ||
        typeof result.task_id !== "string" ||
        result.task_id.trim() !== result.task_id ||
        result.task_id.length < 1 || result.task_id.length > 256 ||
        /[\x00-\x1f\x7f]/.test(result.task_id) ||
        typeof result.result_ref !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,511}$/.test(result.result_ref) ||
        result.result_ref.includes("..") ||
        !/^[a-f0-9]{64}$/.test(result.result_sha256) ||
        !Number.isSafeInteger(result.result_bytes) || result.result_bytes < 0) {
      throw new EcfError("validation", "agent task result must be a bounded immutable result pointer");
    }
    const output = {
      kind: "agent_task_result",
      task_id: result.task_id,
      result_ref: result.result_ref,
      result_sha256: result.result_sha256,
      result_bytes: result.result_bytes,
    } as const;
    const serializedOutput = JSON.stringify(output);
    return this.uow.immediate(() => {
      const current = readOperation(this.uow, input.opId);
      if (current.kind !== "agent_task") {
        throw new EcfError("validation", "agent task success requires an agent_task journal operation");
      }
      // Bind the output to the immutable task identity claimed in this row.
      // A valid token alone must not let an unrelated task reuse the journal.
      if (current.input == null || typeof current.input !== "object" ||
          Array.isArray(current.input) ||
          (current.input as Record<string, unknown>)["task_id"] !== result.task_id) {
        throw new EcfError("conflict", "agent task result does not match the claimed task id");
      }
      // The client may have lost the success response. Do not execute again:
      // return only the exact already-published result, never rebind a pointer.
      if (current.status === "SUCCEEDED") {
        if (current.tenant !== input.tenant ||
            current.input_fingerprint !== input.inputFingerprint ||
            current.operation_token !== input.operationToken ||
            JSON.stringify(current.output) !== serializedOutput) {
          throw new EcfError("conflict", "agent task terminal result already bound to another identity or pointer");
        }
        return current;
      }
      this.assertTransitionGuard(current, input);
      assertLegalTransition(current.status, "SUCCEEDED");
      const changes = this.uow.run(
        `UPDATE resource_operations
         SET status = 'SUCCEEDED', output_json = ?, error = NULL, updated_at = ?
         WHERE op_id = ? AND kind = 'agent_task' AND tenant = ?
           AND input_fingerprint = ? AND operation_token = ? AND status = ?`,
        serializedOutput, input.updatedAt, input.opId, input.tenant,
        input.inputFingerprint, input.operationToken, input.from,
      );
      if (changes !== 1) {
        throw new EcfError("conflict", "agent task success CAS mutated zero rows");
      }
      return readOperation(this.uow, input.opId);
    });
  }

  /**
   * Atomic image READY publication (M03): guarded journal terminal transition
   * + NodeImageRevision register (+ optional activation) in ONE transaction.
   * Same revision id + same canonical payload is idempotent; a different
   * payload for the same id is a typed conflict that rolls the WHOLE
   * publication back (journal stays non-terminal).
   */
  publishImageReadyOperation(input: ImageReadyPublicationInput): ImageReadyPublicationResult {
    const revision = assertImageRevisionPublishable(input.revision);
    if (input.from !== "RUNNING" && input.from !== "OUTCOME_UNKNOWN") {
      throw new EcfError(
        "validation",
        "image READY publication starts from RUNNING or OUTCOME_UNKNOWN, never from a fresh or terminal row",
      );
    }
    const result = this.uow.immediate(() => {
      const current = readOperation(this.uow, input.opId);
      if (current.kind !== "image_build") {
        throw new EcfError("validation", "image READY publication requires an image_build journal operation");
      }
      this.assertTransitionGuard(current, input);
      assertLegalTransition(current.status, "SUCCEEDED");

      if (!this.uow.get(`SELECT singleton FROM node_image_registry_state WHERE singleton = 1`)) {
        throw new EcfError("internal", "node image registry is not initialized; seed from config before publication");
      }
      const existingRow = this.uow.get(
        `SELECT payload_json FROM node_image_revisions WHERE revision_id = ?`,
        revision.revision_id,
      );
      if (existingRow) {
        const existing = rowToNodeImageRevision(existingRow);
        if (canonicalNodeImageJson(existing) !== canonicalNodeImageJson(revision)) {
          throw new EcfError(
            "conflict",
            `node image revision ${revision.revision_id} is already registered with different content`,
          );
        }
      } else {
        this.uow.run(
          `INSERT INTO node_image_revisions (revision_id, payload_json, created_at) VALUES (?,?,?)`,
          revision.revision_id,
          JSON.stringify(revision),
          revision.created_at,
        );
      }
      if (input.activate) {
        this.uow.run(
          `UPDATE node_image_registry_state SET active_revision_id = ?, updated_at = ? WHERE singleton = 1`,
          revision.revision_id,
          input.updatedAt,
        );
      }
      const output = { kind: "image_ready_publication", revision_id: revision.revision_id, activated: input.activate };
      const changes = this.uow.run(
        `UPDATE resource_operations
         SET status = 'SUCCEEDED', output_json = ?, error = NULL, updated_at = ?
         WHERE op_id = ? AND tenant = ? AND input_fingerprint = ? AND operation_token = ? AND status = ?`,
        JSON.stringify(output),
        input.updatedAt,
        input.opId,
        input.tenant,
        input.inputFingerprint,
        input.operationToken,
        input.from,
      );
      if (changes !== 1) {
        throw new EcfError("conflict", "guarded READY publication transition mutated zero rows");
      }
      return { operation: readOperation(this.uow, input.opId), revision, activated: input.activate };
    });
    return { operation: result.operation, snapshot: this.registrySnapshot() };
  }

  private assertTransitionGuard(
    current: ResourceOperationRecord,
    input: Pick<ResourceOperationTransitionInput, "tenant" | "inputFingerprint" | "operationToken" | "from">,
  ): void {
    if (
      current.tenant !== input.tenant ||
      current.input_fingerprint !== input.inputFingerprint ||
      current.operation_token !== input.operationToken ||
      current.status !== input.from
    ) {
      throw new EcfError("conflict", "stale resource operation token/input/tenant/status");
    }
  }

  /** Post-commit durable snapshot (same corruption guards as the registry). */
  private registrySnapshot(): NodeImageRegistrySnapshot {
    const state = this.uow.get(`SELECT * FROM node_image_registry_state WHERE singleton = 1`) as Row | undefined;
    const revisions = this.uow
      .all(`SELECT * FROM node_image_revisions ORDER BY created_at DESC, revision_id ASC`)
      .map(rowToNodeImageRevision);
    if (!state) {
      if (revisions.length > 0) {
        throw new EcfError(
          "internal",
          "node image registry durable state is corrupt: revision rows exist without the singleton initialization marker",
        );
      }
      return { initialized: false, revisions: [], activeRevisionId: null };
    }
    const active = strOrNull(state, "active_revision_id");
    if (active !== null && !revisions.some((r) => r.revision_id === active)) {
      throw new EcfError(
        "internal",
        `node image registry durable state is corrupt: active revision ${active} has no durable revision row`,
      );
    }
    return { initialized: true, revisions, activeRevisionId: active };
  }
}

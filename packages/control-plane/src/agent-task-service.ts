/**
 * AgentTaskOperations (A03, #661) — the CP service surface for Tally agent
 * tasks over the ONE two-kind resource-operation journal (M03 #657): create /
 * status / result with tenant+request_key claims, canonical input
 * fingerprints, guarded typed transitions (including typed OUTCOME_UNKNOWN),
 * restart-surviving replay and the ATOMIC agent_task result-pointer terminal
 * publication (support #820 `publishAgentTaskSuccess`). Task identity binds
 * the canonical CP Lease and the lease-pinned ZCode NodeImageRevision at
 * claim time; there is NO second AgentTask repository, table or scheduling
 * system. The task RESULT lives outside the session DB: runners persist an
 * immutable bounded result (e.g. on the Cell's private NFS) and this service
 * commits only the typed pointer + terminal state in one transaction. This
 * service performs no provider/cloud I/O and never treats a lost client
 * response as a failed/unexecuted task.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { EcfError, newId } from "@ecf/contracts";
import type { Timestamp } from "@ecf/contracts";
import { canonicalJson } from "./config.ts";
import type { Clock } from "./config.ts";
import type { ClaimResourceOperationResult, Store } from "./store/store-contract.ts";
import type { ResourceOperationRecord, ResourceOperationStatus } from "./store/records.ts";
import type { AgentTaskResultPointer } from "./store/store-contract.ts";

/**
 * Bounded, strict canonical journal input for one agent task. The pinned
 * node_image_revision_id is DERIVED from the canonical lease at claim time
 * (never caller-supplied authority) and frozen into the fingerprint, so any
 * later lease/revision drift under the same request key is a typed conflict.
 */
export const AgentTaskOperationInputSchema = z
  .object({
    task_id: z.string().min(1).max(256),
    /** Optional project namespace; if present it is included in the immutable task fingerprint. */
    project_id: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9_.-]*$/).optional(),
    lease_id: z.string().min(1).max(256),
    node_image_revision_id: z.string().min(1).max(256),
    /** The immutable tally task specification (command/prompt bundle). */
    request: z.string().min(1).max(8192),
    /** Display/recovery metadata. */
    note: z.string().max(512).default(""),
  })
  .strict();
export type AgentTaskOperationInput = z.infer<typeof AgentTaskOperationInputSchema>;

/**
 * Structural readback of the canonical worker/lease record the service binds
 * at claim time. Implemented in-process by the CP `WorkerOperations` (M04);
 * tests inject fakes. Authority never flows from callers.
 */
export interface AgentTaskLeasePort {
  statusWorker(input: { tenant: string; leaseId: string }):
    | { lease_id: string; state: string; node_image_revision_id: string | null }
    | undefined;
}

/**
 * Deterministic task id for callers that do not choose one: derived from the
 * immutable claim identity (tenant + request key), so retries replay while
 * different request keys yield different task ids.
 */
export function deterministicTaskId(tenant: string, requestKey: string): string {
  return `task-${createHash("sha256").update(`${tenant}
${requestKey}`, "utf8").digest("hex").slice(0, 24)}`;
}

/** Canonical input fingerprint: schema-parsed input over sorted JSON SHA-256. */
export function agentTaskFingerprint(input: unknown): string {
  const parsed = AgentTaskOperationInputSchema.parse(input);
  return createHash("sha256").update(canonicalJson(parsed), "utf8").digest("hex");
}

export interface CreateAgentTaskInput {
  tenant: string;
  requestKey: string;
  /** Caller task spec; `task_id` and the pinned revision derive here when absent. */
  input: {
    task_id?: string;
    project_id?: string;
    lease_id: string;
    request: string;
    note?: string;
  };
  /** Optional deterministic identity (tests/replay); minted when absent. */
  opId?: string;
  operationToken?: string;
  createdAt?: Timestamp;
}

export type CreateAgentTaskResult = ClaimResourceOperationResult;

/** Guarded transition/report input; fingerprint derives from the journal row. */
export interface AgentTaskGuardInput {
  tenant: string;
  opId: string;
  /** Capability proof captured from the claim — stale tokens fail closed. */
  operationToken: string;
  updatedAt?: Timestamp;
}

/** Independently verified immutable result pointer + terminal publication. */
export interface PublishAgentTaskResultInput extends AgentTaskGuardInput {
  result: AgentTaskResultPointer;
}

/** Bounded journal snapshot for MCP/CLI consumers (never raw storage text). */
export function agentTaskOperationSnapshot(operation: ResourceOperationRecord): {
  op_id: string;
  tenant: string;
  request_key: string;
  kind: string;
  status: ResourceOperationStatus;
  input_fingerprint: string;
  input: unknown;
  output: unknown;
  error: string | null;
  created_at: Timestamp;
  updated_at: Timestamp;
} {
  return {
    op_id: operation.op_id,
    tenant: operation.tenant,
    request_key: operation.request_key,
    kind: operation.kind,
    status: operation.status,
    input_fingerprint: operation.input_fingerprint,
    input: operation.input,
    output: operation.output,
    error: operation.error,
    created_at: operation.created_at,
    updated_at: operation.updated_at,
  };
}

/** Typed readback of a terminal (or in-flight) task result pointer. */
export interface AgentTaskResultReadback {
  found: boolean;
  status: ResourceOperationStatus | null;
  result: AgentTaskResultPointer | null;
  error: string | null;
}

export class AgentTaskOperations {
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly leases: AgentTaskLeasePort;

  constructor(deps: { store: Store; clock: Clock; leases: AgentTaskLeasePort }) {
    this.store = deps.store;
    this.clock = deps.clock;
    this.leases = deps.leases;
  }

  /**
   * Claim (or idempotently replay) one agent_task journal operation. The task
   * pins the canonical lease's NodeImageRevision at claim time; an unknown,
   * foreign or revision-less lease fails closed before any journal write.
   */
  createAgentTask(input: CreateAgentTaskInput): CreateAgentTaskResult {
    if (input.tenant === "" || input.requestKey === "") {
      throw new EcfError("validation", "agent task claim requires a tenant and a request key");
    }
    const worker = this.leases.statusWorker({ tenant: input.tenant, leaseId: input.input.lease_id });
    if (worker === undefined || worker.lease_id !== input.input.lease_id) {
      throw new EcfError("validation", `agent task requires a known lease ${input.input.lease_id} for this tenant`);
    }
    if (worker.state !== "Active") {
      throw new EcfError("conflict", `agent task requires an Active lease (lease ${input.input.lease_id} is ${worker.state})`);
    }
    if (worker.node_image_revision_id == null || worker.node_image_revision_id === "") {
      throw new EcfError("conflict", `lease ${input.input.lease_id} has no pinned node image revision`);
    }
    const parsed = AgentTaskOperationInputSchema.parse({
      // Deterministic when absent: a caller retrying the SAME request key
      // with the same task spec must replay, not conflict, on the minted id.
      task_id: input.input.task_id ?? deterministicTaskId(input.tenant, input.requestKey),
      ...(input.input.project_id === undefined ? {} : { project_id: input.input.project_id }),
      lease_id: input.input.lease_id,
      node_image_revision_id: worker.node_image_revision_id,
      request: input.input.request,
      note: input.input.note ?? "",
    });
    return this.store.claimResourceOperation({
      opId: input.opId ?? newId("rop"),
      tenant: input.tenant,
      requestKey: input.requestKey,
      kind: "agent_task",
      inputFingerprint: agentTaskFingerprint(parsed),
      operationToken: input.operationToken ?? newId("roptok"),
      input: parsed,
      createdAt: input.createdAt ?? this.clock(),
    });
  }

  /** Readback by op id or by (tenant, request key) — the restart/status path. */
  statusAgentTask(input: { tenant: string; opId?: string; requestKey?: string }): ResourceOperationRecord | undefined {
    if (input.opId !== undefined) {
      const operation = this.store.getResourceOperation(input.opId);
      if (operation === undefined || operation.tenant !== input.tenant || operation.kind !== "agent_task") {
        return undefined;
      }
      return operation;
    }
    if (input.requestKey !== undefined) {
      const operation = this.store.getResourceOperationByRequestKey(input.tenant, input.requestKey);
      if (operation === undefined || operation.kind !== "agent_task") return undefined;
      return operation;
    }
    return undefined;
  }

  /** Typed result readback: terminal pointer for SUCCEEDED rows, in-flight otherwise. */
  resultAgentTask(input: { tenant: string; opId?: string; requestKey?: string }): AgentTaskResultReadback {
    const operation = this.statusAgentTask(input);
    if (operation === undefined) return { found: false, status: null, result: null, error: null };
    if (operation.status === "SUCCEEDED") {
      const output = (operation.output ?? {}) as { kind?: string; task_id?: string; result_ref?: string; result_sha256?: string; result_bytes?: number };
      if (output.kind === "agent_task_result" &&
          typeof output.task_id === "string" && typeof output.result_ref === "string" &&
          typeof output.result_sha256 === "string" && typeof output.result_bytes === "number") {
        return {
          found: true,
          status: operation.status,
          result: {
            task_id: output.task_id,
            result_ref: output.result_ref,
            result_sha256: output.result_sha256,
            result_bytes: output.result_bytes,
          },
          error: null,
        };
      }
      // Terminal row without a well-formed pointer is corruption, not absence.
      throw new EcfError("internal", `agent task ${operation.op_id} succeeded without a well-formed result pointer`);
    }
    return { found: true, status: operation.status, result: null, error: operation.error };
  }

  /** Bounded listing of this tenant's agent task operations. */
  listAgentTasks(query: { tenant?: string; status?: ResourceOperationStatus; limit?: number }): ResourceOperationRecord[] {
    const listQuery: { kind: "agent_task"; status?: ResourceOperationStatus; limit?: number; tenant?: string } = {
      kind: "agent_task",
      status: query.status,
      limit: query.limit,
    };
    if (query.tenant !== undefined) listQuery.tenant = query.tenant;
    return this.store.listResourceOperations(listQuery);
  }

  /** Recoverable (PENDING/RUNNING/OUTCOME_UNKNOWN) agent tasks — restart resume set. */
  recoverableAgentTasks(): ResourceOperationRecord[] {
    return this.store.listRecoverableResourceOperations("agent_task");
  }

  /** PENDING → RUNNING (runner picked the task up). */
  startAgentTask(input: AgentTaskGuardInput): ResourceOperationRecord {
    return this.transition(input, "PENDING", "RUNNING");
  }

  /**
   * RUNNING → OUTCOME_UNKNOWN (runner lost the client/response window; the
   * task stays RECOVERABLE — it is never auto-failed as "unexecuted").
   */
  markAgentTaskOutcomeUnknown(input: AgentTaskGuardInput & { reason: string }): ResourceOperationRecord {
    return this.transition(input, "RUNNING", "OUTCOME_UNKNOWN", { error: input.reason });
  }

  /** RUNNING/OUTCOME_UNKNOWN/PENDING → FAILED (terminal, guarded). */
  failAgentTask(input: AgentTaskGuardInput & { reason: string }): ResourceOperationRecord {
    const current = this.requireOperation(input);
    return this.store.transitionResourceOperation({
      opId: input.opId,
      tenant: input.tenant,
      inputFingerprint: current.input_fingerprint,
      operationToken: input.operationToken,
      from: current.status,
      to: "FAILED",
      error: input.reason,
      updatedAt: input.updatedAt ?? this.clock(),
    });
  }

  /**
   * ATOMIC result publication: the runner's independently verified immutable
   * result pointer + journal terminal SUCCEEDED commit in ONE store
   * transaction (support #820). Callable from RUNNING or OUTCOME_UNKNOWN
   * (verified real result resolving a lost-response window); an identical
   * retry replays idempotently; a different pointer/identity is a typed
   * conflict, never an overwrite.
   */
  publishAgentTaskResult(input: PublishAgentTaskResultInput): ResourceOperationRecord {
    const current = this.requireOperation(input);
    if (current.status === "PENDING" || current.status === "FAILED") {
      throw new EcfError(
        "conflict",
        `agent task ${input.opId} is ${current.status}; a verified result can only be published from RUNNING or OUTCOME_UNKNOWN`,
      );
    }
    return this.store.publishAgentTaskSuccess({
      opId: input.opId,
      tenant: input.tenant,
      inputFingerprint: current.input_fingerprint,
      operationToken: input.operationToken,
      // SUCCEEDED rows take the store's identity-checked idempotent replay
      // branch (input.from is not consulted there); every other caller passes
      // the real recoverable status.
      from: current.status === "SUCCEEDED" ? "RUNNING" : current.status,
      result: input.result,
      updatedAt: input.updatedAt ?? this.clock(),
    });
  }

  private requireOperation(input: AgentTaskGuardInput): ResourceOperationRecord {
    const operation = this.store.getResourceOperation(input.opId);
    if (operation === undefined) {
      throw new EcfError("not_found", `resource operation ${input.opId} not found`);
    }
    if (operation.tenant !== input.tenant || operation.kind !== "agent_task") {
      // Existence-hiding denial for foreign-tenant probes.
      throw new EcfError("not_found", `resource operation ${input.opId} not found`);
    }
    return operation;
  }

  private transition(
    input: AgentTaskGuardInput,
    from: ResourceOperationStatus,
    to: ResourceOperationStatus,
    extra?: { error?: string },
  ): ResourceOperationRecord {
    const current = this.requireOperation(input);
    return this.store.transitionResourceOperation({
      opId: input.opId,
      tenant: input.tenant,
      inputFingerprint: current.input_fingerprint,
      operationToken: input.operationToken,
      from,
      to,
      error: extra?.error,
      updatedAt: input.updatedAt ?? this.clock(),
    });
  }
}

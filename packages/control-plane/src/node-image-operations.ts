/**
 * NodeImageOperations (M03, #657) — the CP service surface over the ONE
 * resource-operation journal: image build create/status/list with
 * tenant+request_key claims, canonical input fingerprints, guarded typed
 * transitions (including typed OUTCOME_UNKNOWN), restart-surviving replay and
 * the ATOMIC image READY publication into the existing NodeImageRevision
 * registry. This service holds no provider/cloud I/O — drivers (CLI admin
 * composition / future agent-task owners) perform external effects and report
 * through these transitions; the journal never controls Cloud acquisition.
 * Worker launch keeps binding the existing Lease/registry; nothing here
 * mutates RT003's runtime_build_operations.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { EcfError, newId } from "@ecf/contracts";
import type { NodeImageRevision, Timestamp } from "@ecf/contracts";
import { canonicalJson } from "./config.ts";
import type { Clock, NodeImageRegistry } from "./config.ts";
import type {
  ClaimResourceOperationResult,
  ResourceOperationListQuery,
} from "./store/store-contract.ts";
import type { Store } from "./store/store-contract.ts";
import type { ResourceOperationRecord, ResourceOperationStatus } from "./store/records.ts";

/** Bounded, strict canonical journal input for one image build operation. */
export const ImageBuildOperationInputSchema = z
  .object({
    provider: z.string().min(1).max(128),
    region: z.string().min(1).max(128),
    /** Revision the build was based on, when known (informational identity). */
    base_revision_id: z.string().min(1).max(256).nullable().default(null),
    /** Display/recovery metadata for CLI-owned image capture flows. */
    image_name: z.string().min(1).max(256).optional(),
    instance_id: z.string().min(1).max(256).optional(),
    /** Complete immutable request inputs for legacy instance-capture flows. */
    zone: z.string().min(1).max(128).optional(),
    script: z.string().max(32768).optional(),
    wait_seconds: z.number().int().min(60).max(3600).optional(),
    build_kind: z.enum(["qualified_build", "instance_capture"]),
    note: z.string().max(512).default(""),
  })
  .strict();
export type ImageBuildOperationInput = z.infer<typeof ImageBuildOperationInputSchema>;

/**
 * Canonical input fingerprint: schema-parsed input (defaults applied), then
 * sha256 over its key-sorted canonical JSON. Identical semantic inputs hash
 * identically across processes and restarts; any change under the same
 * request key is a typed conflict, never a silent overwrite. Invalid inputs
 * are rejected here (fail-closed) instead of fingerprinted as-is.
 */
export function imageBuildFingerprint(input: unknown): string {
  const parsed = ImageBuildOperationInputSchema.parse(input);
  return createHash("sha256").update(canonicalJson(parsed), "utf8").digest("hex");
}

export interface CreateImageBuildInput {
  tenant: string;
  requestKey: string;
  input: unknown;
  /** Optional deterministic identity (tests/replay); minted when absent. */
  opId?: string;
  operationToken?: string;
  createdAt?: Timestamp;
}

export type CreateImageBuildResult = ClaimResourceOperationResult;

/** Guarded transition/report input; fingerprint/current status derive from the journal row. */
export interface ImageBuildGuardInput {
  tenant: string;
  opId: string;
  /** Capability proof captured from the claim — stale tokens fail closed. */
  operationToken: string;
  updatedAt?: Timestamp;
}

export interface PublishImageReadyInput extends ImageBuildGuardInput {
  revision: NodeImageRevision;
  activate: boolean;
}

/**
 * Bounded JSON snapshot of a journal row for CLI/MCP consumers: identity +
 * status + typed error/output; the canonical input is included parsed (it is
 * small and schema-bounded), never as raw storage text.
 */
export function imageOperationSnapshot(operation: ResourceOperationRecord): {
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

export class NodeImageOperations {
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly registry?: NodeImageRegistry;

  constructor(deps: { store: Store; clock: Clock; registry?: NodeImageRegistry }) {
    this.store = deps.store;
    this.clock = deps.clock;
    this.registry = deps.registry;
  }

  /** Claim (or idempotently replay) one image build journal operation. */
  createImageBuild(input: CreateImageBuildInput): CreateImageBuildResult {
    const parsed = ImageBuildOperationInputSchema.parse(input.input);
    if (input.tenant === "" || input.requestKey === "") {
      throw new EcfError("validation", "image build claim requires a tenant and a request key");
    }
    return this.store.claimResourceOperation({
      opId: input.opId ?? newId("rop"),
      tenant: input.tenant,
      requestKey: input.requestKey,
      kind: "image_build",
      inputFingerprint: imageBuildFingerprint(parsed),
      operationToken: input.operationToken ?? newId("roptok"),
      input: parsed,
      createdAt: input.createdAt ?? this.clock(),
    });
  }

  /** Readback by op id or by (tenant, request key) — the restart/status path. */
  statusImageBuild(input: { tenant: string; opId?: string; requestKey?: string }): ResourceOperationRecord | undefined {
    if (input.opId !== undefined) {
      const operation = this.store.getResourceOperation(input.opId);
      if (operation === undefined || operation.tenant !== input.tenant || operation.kind !== "image_build") {
        return undefined;
      }
      return operation;
    }
    if (input.requestKey !== undefined) {
      const operation = this.store.getResourceOperationByRequestKey(input.tenant, input.requestKey);
      if (operation === undefined || operation.kind !== "image_build") return undefined;
      return operation;
    }
    return undefined;
  }

  /** Bounded listing of this tenant's image build operations. */
  listImageBuilds(query: { tenant?: string; status?: ResourceOperationStatus; limit?: number }): ResourceOperationRecord[] {
    const listQuery: ResourceOperationListQuery = {
      kind: "image_build",
      status: query.status,
      limit: query.limit,
    };
    if (query.tenant !== undefined) listQuery.tenant = query.tenant;
    return this.store.listResourceOperations(listQuery);
  }

  /** Recoverable (PENDING/RUNNING/OUTCOME_UNKNOWN) image builds — restart resume set. */
  recoverableImageBuilds(): ResourceOperationRecord[] {
    return this.store.listRecoverableResourceOperations("image_build");
  }

  /**
   * Persist provider-created identities while RUNNING. A retry may repeat the
   * same value, but a different provider image/instance identity conflicts.
   */
  recordImageBuildProviderResult(
    input: ImageBuildGuardInput & {
      imageId?: string;
      instanceId?: string;
      leaseId?: string;
      sourcePlanRevision?: string;
    },
  ): ResourceOperationRecord {
    const output: Record<string, unknown> = {};
    if (input.imageId !== undefined) {
      if (input.imageId.trim() === "") throw new EcfError("validation", "provider image id must be non-empty");
      output.image_id = input.imageId;
    }
    if (input.instanceId !== undefined) {
      if (input.instanceId.trim() === "") throw new EcfError("validation", "provider instance id must be non-empty");
      output.instance_id = input.instanceId;
    }
    if (input.leaseId !== undefined) {
      if (input.leaseId.trim() === "") throw new EcfError("validation", "source lease id must be non-empty");
      output.source_lease_id = input.leaseId;
    }
    if (input.sourcePlanRevision !== undefined) {
      if (!/^[0-9a-f]{64}$/.test(input.sourcePlanRevision)) {
        throw new EcfError("validation", "source WorkerLaunchPlan revision must be sha256");
      }
      output.source_plan_revision = input.sourcePlanRevision;
    }
    if (Object.keys(output).length === 0) {
      throw new EcfError("validation", "image build result must include a source or provider identity");
    }
    const current = this.requireOperation(input);
    if (current.status !== "RUNNING") {
      throw new EcfError("conflict", "provider result can only be recorded for a RUNNING image operation");
    }
    return this.store.updateResourceOperationOutput({
      opId: input.opId,
      tenant: input.tenant,
      inputFingerprint: current.input_fingerprint,
      operationToken: input.operationToken,
      expectedStatus: "RUNNING",
      output,
      updatedAt: input.updatedAt ?? this.clock(),
    });
  }

  /** PENDING → RUNNING (driver picked the operation up). */
  startImageBuild(input: ImageBuildGuardInput): ResourceOperationRecord {
    return this.transition(input, "PENDING", "RUNNING");
  }

  /** RUNNING → OUTCOME_UNKNOWN (driver hit a terminal-uncertain window; recoverable). */
  markImageBuildOutcomeUnknown(input: ImageBuildGuardInput & { reason: string }): ResourceOperationRecord {
    return this.transition(input, "RUNNING", "OUTCOME_UNKNOWN", { error: input.reason });
  }

  /** Fixed-state atomic pre-effect rejection; a competing RUNNING claim survives. */
  failPendingImageBuild(input: ImageBuildGuardInput & { reason: string }): ResourceOperationRecord {
    return this.transition(input, "PENDING", "FAILED", { error: input.reason });
  }

  /** RUNNING/OUTCOME_UNKNOWN/PENDING → FAILED (terminal, guarded). */
  failImageBuild(input: ImageBuildGuardInput & { reason: string }): ResourceOperationRecord {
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
   * ATOMIC image READY publication: verified NodeImageRevision register
   * (+ optional activation) and the guarded journal terminal SUCCEEDED
   * transition commit in ONE store transaction (M03 acceptance). Callable
   * from RUNNING or OUTCOME_UNKNOWN; verification failures leave the journal
   * non-terminal and publish nothing.
   */
  publishImageReady(input: PublishImageReadyInput): { operation: ResourceOperationRecord; activated: boolean } {
    const current = this.requireOperation(input);
    if (current.status === "SUCCEEDED") {
      // Idempotent republication: the same revision replays the terminal row;
      // a different revision under the same operation is a typed conflict.
      const output = (current.output ?? {}) as { revision_id?: string; activated?: boolean };
      if (output.revision_id === input.revision.revision_id) {
        // Also heal the process-local projection on an idempotent replay. The
        // durable row already owns this revision; adoption performs no write.
        this.registry?.adoptPublished(input.revision, output.activated === true);
        return { operation: current, activated: output.activated === true };
      }
      throw new EcfError(
        "conflict",
        `resource operation ${input.opId} already succeeded with revision ${String(output.revision_id)}`,
      );
    }
    const result = this.store.publishImageReadyOperation({
      opId: input.opId,
      tenant: input.tenant,
      inputFingerprint: current.input_fingerprint,
      operationToken: input.operationToken,
      from: current.status,
      revision: input.revision,
      activate: input.activate,
      updatedAt: input.updatedAt ?? this.clock(),
    });
    // SQLite has atomically committed both the revision and terminal journal
    // row. Bring the scheduler's in-process registry projection into sync
    // without issuing a second durable write.
    this.registry?.adoptPublished(input.revision, input.activate);
    return { operation: result.operation, activated: input.activate };
  }

  private requireOperation(input: ImageBuildGuardInput): ResourceOperationRecord {
    const operation = this.store.getResourceOperation(input.opId);
    if (operation === undefined) {
      throw new EcfError("not_found", `resource operation ${input.opId} not found`);
    }
    if (operation.tenant !== input.tenant || operation.kind !== "image_build") {
      // Existence-hiding denial for foreign-tenant probes.
      throw new EcfError("not_found", `resource operation ${input.opId} not found`);
    }
    return operation;
  }

  private transition(
    input: ImageBuildGuardInput,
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

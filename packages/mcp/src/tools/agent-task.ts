/**
 * A03 (#661): agent-task MCP tools — bounded create/status/result over the
 * control plane's ONE two-kind resource-operation journal. Tool injection
 * only, mirroring M03/M04: tenant and all provider/lease/image authority are
 * captured from trusted CLI composition; tool arguments can supply only a
 * bounded request key, the lease to bind and the immutable task request. The
 * pinned NodeImageRevision is DERIVED from the canonical lease by the CP
 * service — callers never choose provider, image or tenant. No provider/cloud
 * I/O, no journal authority and no scheduling semantics live here.
 */
import { z } from "zod";
import type { McpToolDefinition } from "../server.ts";

/**
 * Structural port over the CP agent-task service (A03). The shape is the
 * service surface minus internals so the composition injects the real service
 * without a package dependency from @ecf/mcp to @ecf/control-plane.
 */
export interface AgentTaskOperationsPort {
  createAgentTask(input: {
    tenant: string;
    requestKey: string;
    input: { task_id?: string; project_id?: string; lease_id: string; request: string; note?: string };
  }): { kind: "created" | "replay"; operation: AgentTaskOperationSnapshot };
  statusAgentTask(input: { tenant: string; opId?: string; requestKey?: string }): AgentTaskOperationSnapshot | undefined;
  resultAgentTask(input: { tenant: string; opId?: string; requestKey?: string }): {
    found: boolean;
    status: string | null;
    result: AgentTaskResultPointerSnapshot | null;
    error: string | null;
  };
}

/** Bounded journal snapshot consumed by these tools (structural mirror). */
export interface AgentTaskOperationSnapshot {
  op_id: string;
  tenant: string;
  request_key: string;
  kind: string;
  status: string;
  input_fingerprint: string;
  input: unknown;
  output: unknown;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentTaskResultPointerSnapshot {
  task_id: string;
  result_ref: string;
  result_sha256: string;
  result_bytes: number;
}

const OPERATION_STATUS = z.enum(["PENDING", "RUNNING", "OUTCOME_UNKNOWN", "SUCCEEDED", "FAILED"]);

/**
 * Zod's MCP raw-shape wrapper strips unknown keys. Explicitly reject every
 * authority-bearing field a caller might otherwise expect to control (same
 * posture as the M04 worker tools).
 */
const forbiddenAuthorityFields = {
  tenant: z.never().optional(),
  tenant_id: z.never().optional(),
  tenantId: z.never().optional(),
  deployment: z.never().optional(),
  deployment_id: z.never().optional(),
  deploymentId: z.never().optional(),
  provider: z.never().optional(),
  provider_id: z.never().optional(),
  providerId: z.never().optional(),
  region: z.never().optional(),
  zone: z.never().optional(),
  cell: z.never().optional(),
  cell_id: z.never().optional(),
  cellId: z.never().optional(),
  image: z.never().optional(),
  image_ref: z.never().optional(),
  imageRef: z.never().optional(),
  node_image: z.never().optional(),
  node_image_revision_id: z.never().optional(),
  nodeImageRevisionId: z.never().optional(),
  result_ref: z.never().optional(),
  resultRef: z.never().optional(),
  result_sha256: z.never().optional(),
  result_bytes: z.never().optional(),
};

/** Agent task create/status/result tools bound to one operations port. */
export function createAgentTaskTools(operations: AgentTaskOperationsPort, tenant: string): McpToolDefinition[] {
  if (tenant.trim() === "") throw new Error("A03 MCP agent-task tools require a trusted effective tenant");
  return [
    {
      name: "agent_task_create",
      title: "Create or replay an agent task",
      description:
        "Claim one journal agent task by tenant+request key bound to an Active lease; the lease-pinned " +
        "NodeImageRevision is frozen into the task identity by the control plane. The same key with " +
        "identical input replays the existing operation; different input is a conflict.",
      inputSchema: {
        request_key: z.string().min(1).max(256),
        lease_id: z.string().min(1).max(256),
        request: z.string().min(1).max(8192),
        task_id: z.string().min(1).max(256).optional(),
        project_id: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9_.-]*$/).optional(),
        note: z.string().max(512).optional(),
        ...forbiddenAuthorityFields,
      },
      outputSchema: {
        claim: z.enum(["created", "replay"]),
        operation: z.object({
          op_id: z.string(),
          status: OPERATION_STATUS,
          request_key: z.string(),
          input_fingerprint: z.string(),
          created_at: z.string(),
        }),
      },
      run: async (args) => {
        const result = operations.createAgentTask({
          tenant,
          requestKey: String(args["request_key"]),
          input: {
            lease_id: String(args["lease_id"]),
            request: String(args["request"]),
            ...(typeof args["task_id"] === "string" ? { task_id: args["task_id"] } : {}),
            ...(typeof args["project_id"] === "string" ? { project_id: args["project_id"] } : {}),
            ...(typeof args["note"] === "string" ? { note: args["note"] } : {}),
          },
        });
        return {
          claim: result.kind,
          operation: {
            op_id: result.operation.op_id,
            status: result.operation.status,
            request_key: result.operation.request_key,
            input_fingerprint: result.operation.input_fingerprint,
            created_at: result.operation.created_at,
          },
        };
      },
    },
    {
      name: "agent_task_status",
      title: "Read back an agent task",
      description:
        "Journal status readback by op id or (tenant, request key); survives process restart. " +
        "Returns found=false instead of leaking cross-tenant existence.",
      inputSchema: {
        op_id: z.string().min(1).optional(),
        request_key: z.string().min(1).max(256).optional(),
        ...forbiddenAuthorityFields,
      },
      outputSchema: {
        found: z.boolean(),
        operation: z
          .object({
            op_id: z.string(),
            status: OPERATION_STATUS,
            request_key: z.string(),
            error: z.string().nullable(),
            input: z.unknown().nullable(),
            created_at: z.string(),
            updated_at: z.string(),
          })
          .nullable(),
      },
      run: async (args) => {
        const operation = operations.statusAgentTask({
          tenant,
          opId: typeof args["op_id"] === "string" ? args["op_id"] : undefined,
          requestKey: typeof args["request_key"] === "string" ? args["request_key"] : undefined,
        });
        if (operation === undefined) return { found: false, operation: null };
        return {
          found: true,
          operation: {
            op_id: operation.op_id,
            status: operation.status,
            request_key: operation.request_key,
            error: operation.error,
            input: operation.input,
            created_at: operation.created_at,
            updated_at: operation.updated_at,
          },
        };
      },
    },
    {
      name: "agent_task_result",
      title: "Read back an agent task result pointer",
      description:
        "Typed result readback: for SUCCEEDED tasks the immutable result pointer (ref/sha256/bytes) " +
        "of the separately persisted result; for recoverable tasks the current in-flight status. " +
        "A lost client response is reported as OUTCOME_UNKNOWN — never as unexecuted or failed.",
      inputSchema: {
        op_id: z.string().min(1).optional(),
        request_key: z.string().min(1).max(256).optional(),
        ...forbiddenAuthorityFields,
      },
      outputSchema: {
        found: z.boolean(),
        status: OPERATION_STATUS.nullable(),
        result: z
          .object({
            task_id: z.string(),
            result_ref: z.string(),
            result_sha256: z.string(),
            result_bytes: z.number().int().nonnegative(),
          })
          .nullable(),
        error: z.string().nullable(),
      },
      run: async (args) => {
        return operations.resultAgentTask({
          tenant,
          opId: typeof args["op_id"] === "string" ? args["op_id"] : undefined,
          requestKey: typeof args["request_key"] === "string" ? args["request_key"] : undefined,
        });
      },
    },
  ];
}

/**
 * M03 (#657): image-operation MCP tools — bounded create/status/list over the
 * control plane's ONE resource-operation journal. This module defines tool
 * injection only: it binds a STRUCTURAL operations port (implemented by the
 * CP `NodeImageOperations` service in-process; `cli/src/mcp-composition.ts`
 * already exposes the `imageTools` injection slot). No provider/cloud I/O,
 * no journal authority and no Cloud acquisition semantics live here.
 */
import { z } from "zod";
import type { McpToolDefinition } from "../server.ts";

/**
 * Structural port over the CP node-image operations service (M03). Methods
 * are synchronous SQLite-backed reads/claims; the MCP layer wraps them in its
 * async tool loop. The shape is intentionally the service surface minus
 * internals so the composition can inject the real service without a
 * package dependency from @ecf/mcp to @ecf/control-plane.
 */
export interface ImageOperationsPort {
  createImageBuild(input: {
    tenant: string;
    requestKey: string;
    input: unknown;
  }): { kind: "created" | "replay"; operation: ImageOperationSnapshot };
  statusImageBuild(input: { tenant: string; opId?: string; requestKey?: string }): ImageOperationSnapshot | undefined;
  listImageBuilds(query: { tenant?: string; status?: string; limit?: number }): ImageOperationSnapshot[];
}

export interface ImageBuildToolContext {
  /** Derived from the frozen effective Cell; never accepted from MCP arguments. */
  provider: string;
  region: string;
  /** Schedules an already-journaled operation in the CP-owned runner. */
  schedule(opId: string): void;
}

/** Bounded journal snapshot consumed by these tools (structural mirror). */
export interface ImageOperationSnapshot {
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

const OPERATION_STATUS = z.enum(["PENDING", "RUNNING", "OUTCOME_UNKNOWN", "SUCCEEDED", "FAILED"]);

/** Image build create/status/list tools bound to one operations port. */
export function createImageOperationTools(
  operations: ImageOperationsPort,
  tenant: string,
  context: ImageBuildToolContext,
): McpToolDefinition[] {
  if (tenant.trim() === "") throw new Error("M03 MCP image tools require a trusted effective tenant");
  return [
    {
      name: "image_build_create",
      title: "Create or replay an image build",
      description:
        "Claim one journal image build by tenant+request key with a canonical input fingerprint; " +
        "the same key with identical input replays the existing operation, different input is a conflict.",
      inputSchema: {
        request_key: z.string().min(1).max(256),
        // These are server-composed authority facts, never MCP caller inputs.
        provider: z.never().optional(),
        region: z.never().optional(),
        tenant: z.never().optional(),
        effective_tenant: z.never().optional(),
        cell_id: z.never().optional(),
        deployment_id: z.never().optional(),
        image_name: z.string().min(1).max(256).optional(),
        instance_id: z.string().min(1).max(256).optional(),
        build_kind: z.enum(["qualified_build", "instance_capture"]),
        base_revision_id: z.string().min(1).max(256).nullable().optional(),
        note: z.string().max(512).optional(),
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
        if (context.provider.trim() === "" || context.region.trim() === "") {
          throw new Error("MCP image build requires a trusted effective Cell provider and region");
        }
        const result = operations.createImageBuild({
          tenant,
          requestKey: String(args["request_key"]),
          input: {
            provider: context.provider,
            region: context.region,
            build_kind: args["build_kind"],
            base_revision_id: args["base_revision_id"] ?? null,
            note: typeof args["note"] === "string" ? args["note"] : "",
            ...(typeof args["image_name"] === "string" ? { image_name: args["image_name"] } : {}),
            ...(typeof args["instance_id"] === "string" ? { instance_id: args["instance_id"] } : {}),
          },
        });
        // The journal claim is the durable authority. The runner deduplicates
        // by op id and will resume recoverable rows after a process restart.
        context.schedule(result.operation.op_id);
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
      name: "image_build_status",
      title: "Read back an image build",
      description:
        "Journal status readback by op id or (tenant, request key); survives process restart. " +
        "Returns found=false instead of leaking cross-tenant existence.",
      inputSchema: {
        op_id: z.string().min(1).optional(),
        request_key: z.string().min(1).max(256).optional(),
      },
      outputSchema: {
        found: z.boolean(),
        operation: z
          .object({
            op_id: z.string(),
            status: OPERATION_STATUS,
            request_key: z.string(),
            error: z.string().nullable(),
            output: z.unknown().nullable(),
            created_at: z.string(),
            updated_at: z.string(),
          })
          .nullable(),
      },
      run: async (args) => {
        const operation = operations.statusImageBuild({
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
            output: operation.output,
            created_at: operation.created_at,
            updated_at: operation.updated_at,
          },
        };
      },
    },
    {
      name: "image_build_list",
      title: "List image builds (bounded)",
      description:
        "Bounded journal listing of image build operations, newest first; limit is clamped by the store ceiling.",
      inputSchema: {
        status: OPERATION_STATUS.optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      outputSchema: {
        operations: z.array(z.object({ op_id: z.string(), status: OPERATION_STATUS, request_key: z.string() })),
      },
      run: async (args) => {
        const operationsList = operations.listImageBuilds({
          tenant,
          status: typeof args["status"] === "string" ? args["status"] : undefined,
          limit: typeof args["limit"] === "number" ? args["limit"] : undefined,
        });
        return {
          operations: operationsList.map((operation) => ({
            op_id: operation.op_id,
            status: operation.status,
            request_key: operation.request_key,
          })),
        };
      },
    },
  ];
}

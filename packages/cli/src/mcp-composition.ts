/**
 * M02 trusted MCP→Control Plane adapter. The transport authenticates the
 * loopback bearer BEFORE any tool invokes the real CP command/query service.
 * Request JSON never chooses a tenant, principal, deployment or provider.
 * HTTP application-assertion HMAC validation remains inside CP's HTTP path;
 * this is a separate operator-owned, local-token-authenticated ingress.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  V06CommandEnvelopeSchema,
  V06QueryEnvelopeSchema,
} from "@ecf/contracts";
import type { ControlPlane, V06AuthenticatedIngress } from "@ecf/control-plane";
import { composeMcpOperationTools } from "../../mcp/src/ports.ts";
import type { McpToolDefinition } from "@ecf/mcp";

export interface M02OperationPorts {
  readonly imageTools?: readonly McpToolDefinition[];
  readonly workerTools?: readonly McpToolDefinition[];
}

export interface M02Composition {
  readonly tools: readonly McpToolDefinition[];
  readonly deployment: string;
  readonly tenant: string;
}

/**
 * Bind to the ONE composed, real CP, not a parallel fake database.
 * The operator identity is fixed at composition and never selected by tool
 * input; a signed HTTP assertion is NEVER simulated or forwarded by MCP.
 */
export function composeM02McpTools(
  cp: Pick<ControlPlane, "v06CommandService" | "config">,
  extensions: M02OperationPorts = {},
): M02Composition {
  if (cp.v06CommandService == null ||
      cp.config.effectiveTenant == null ||
      cp.config.effectiveTenant.trim() === "" ||
      cp.config.deployment.trim() === "") {
    throw new Error("M02 requires a configured and trusted live CP deployment domain");
  }
  const service = cp.v06CommandService;
  const tenant = cp.config.effectiveTenant;
  const deployment = cp.config.deployment;

  function verifiedLocalOperator(): V06AuthenticatedIngress {
    // The operator is authenticated by M01's constant-time loopback bearer
    // before this handler runs. Never accept identity from MCP arguments.
    // signed_assertion_tenant is a trusted CP-domain projection, not a
    // caller-supplied assertion or an HTTP HMAC claim.
    return {
      principal_id: "mcp-local-operator",
      role: "operator",
      authenticated_principal_tenant: tenant,
      signed_assertion_tenant: tenant,
      deployment_id: deployment,
      request_id: randomUUID(),
    };
  }

  const commands: McpToolDefinition = {
    name: "v06_command",
    description: "Submit a typed operation to the existing trusted CP command service; never call providers directly.",
    inputSchema: V06CommandEnvelopeSchema.shape,
    outputSchema: { result: z.unknown() },
    run: async (raw) => ({
      result: await service.command("mcp", verifiedLocalOperator(), V06CommandEnvelopeSchema.parse(raw)),
    }),
  };
  const queries: McpToolDefinition = {
    name: "v06_query",
    description: "Read a typed, tenant-scoped result from the existing durable CP query service.",
    inputSchema: V06QueryEnvelopeSchema.shape,
    outputSchema: { result: z.unknown() },
    run: async (raw) => ({
      result: await service.query("mcp", verifiedLocalOperator(), V06QueryEnvelopeSchema.parse(raw)),
    }),
  };
  return {
    deployment,
    tenant,
    tools: composeMcpOperationTools([commands, queries], extensions),
  };
}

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
import { createImageOperationTools } from "@ecf/mcp";
import type { ImageOperationsPort, McpToolDefinition } from "@ecf/mcp";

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
  cp: Pick<ControlPlane, "v06CommandService" | "config" | "nodeImageOperations">,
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
  // M03: the same CP Store journal backs Admin and MCP. Tenant is fixed by
  // the verified deployment composition; no tool argument can select it.
  const imageOperations: ImageOperationsPort = cp.nodeImageOperations;
  const imageTools = createImageOperationTools(imageOperations, tenant);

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

  // The M01 MCP SDK validates a Zod raw shape and strips unknown keys by
  // default. Explicitly prohibit authority-looking tool parameters here:
  // silently stripping a foreign tenant/Cell would turn a denied request
  // into a valid call under the bound tenant (confused-deputy risk).
  const forbiddenAuthorityFields = {
    // Both naming conventions are forbidden at the SDK's raw-shape gate.
    // Otherwise Zod strips the field before CP can inspect its authority.
    tenant: z.never().optional(),
    tenant_id: z.never().optional(),
    tenantId: z.never().optional(),
    selected_tenant: z.never().optional(),
    selectedTenant: z.never().optional(),
    effective_tenant: z.never().optional(),
    effectiveTenant: z.never().optional(),
    deployment: z.never().optional(),
    deployment_id: z.never().optional(),
    deploymentId: z.never().optional(),
    cell: z.never().optional(),
    cell_id: z.never().optional(),
    cellId: z.never().optional(),
    cell_profile: z.never().optional(),
    cellProfile: z.never().optional(),
    provider: z.never().optional(),
    provider_id: z.never().optional(),
    providerId: z.never().optional(),
    principal: z.never().optional(),
    principal_id: z.never().optional(),
    principalId: z.never().optional(),
    role: z.never().optional(),
    authenticated_principal_tenant: z.never().optional(),
    authenticatedPrincipalTenant: z.never().optional(),
    signed_assertion_tenant: z.never().optional(),
    signedAssertionTenant: z.never().optional(),
  };

  const commands: McpToolDefinition = {
    name: "v06_command",
    description: "Submit a typed operation to the existing trusted CP command service; never call providers directly.",
    inputSchema: { ...V06CommandEnvelopeSchema.shape, ...forbiddenAuthorityFields },
    outputSchema: { result: z.unknown() },
    run: async (raw) => ({
      result: await service.command("mcp", verifiedLocalOperator(), V06CommandEnvelopeSchema.parse(raw)),
    }),
  };
  const queries: McpToolDefinition = {
    name: "v06_query",
    description: "Read a typed, tenant-scoped result from the existing durable CP query service.",
    inputSchema: { ...V06QueryEnvelopeSchema.shape, ...forbiddenAuthorityFields },
    outputSchema: { result: z.unknown() },
    run: async (raw) => ({
      result: await service.query("mcp", verifiedLocalOperator(), V06QueryEnvelopeSchema.parse(raw)),
    }),
  };
  return {
    deployment,
    tenant,
    tools: (() => {
      // CLI owns the trusted composition boundary. Extensions use only
      // @ecf/mcp's declared public McpToolDefinition contract, not a deep
      // import into its private src tree or a second server registry.
      const tools: McpToolDefinition[] = [
        commands, queries,
        ...imageTools,
        ...(extensions.imageTools ?? []),
        ...(extensions.workerTools ?? []),
      ];
      const names = new Set<string>();
      for (const tool of tools) {
        if (!/^[a-z][a-z0-9_]{0,63}$/.test(tool.name) || names.has(tool.name)) {
          throw new Error("duplicate or invalid MCP operation tool name");
        }
        names.add(tool.name);
      }
      return Object.freeze(tools);
    })(),
  };
}

/**
 * v0.6 A01 — transport-neutral CP command/query facade.
 *
 * HTTP, MCP and Docker-style facades MUST call this same service with a
 * server-authenticated deployment scope. These adapters are not a scheduler,
 * and never expose raw shell, Docker socket or provider secrets.
 * Shared central server registration stays exclusively X01.
 */
import {
  V06CommandEnvelopeSchema, V06QueryEnvelopeSchema,
  V06CommandOutcomeSchema, V06EffectiveContextSchema,
  v06CommandInputFingerprint,
} from "../../contracts/src/v06-command.ts";
import type {
  V06CommandKind, V06QueryKind, V06CommandOutcome, V06EffectiveContext,
} from "../../contracts/src/v06-command.ts";
import { createV06TenantGuard } from "./v06-tenant-guard.ts";
import type { V06DeploymentDomain } from "./v06-tenant-guard.ts";

type V06CommandHandler = (request: {
  input: unknown;
  expected_revision: string | undefined;
  context: V06EffectiveContext;
  input_fingerprint: string;
}) => Promise<V06CommandOutcome>;
type V06QueryHandler = (request: {
  resource_ref: string | undefined;
  cursor: string | undefined;
  limit: number;
  context: V06EffectiveContext;
}) => Promise<unknown>;
export interface V06CommandServicePorts {
  commands: Partial<Record<V06CommandKind, V06CommandHandler>>;
  queries: Partial<Record<V06QueryKind, V06QueryHandler>>;
}
export interface V06AuthenticatedIngress {
  principal_id: string;
  role: "viewer" | "operator" | "admin";
  authenticated_principal_tenant: string;
  signed_assertion_tenant: string | null;
  deployment_id: string;
  request_id: string;
}
/** Frozen allowlist is enforced by schema, regardless of handler injection. */
export function createV06CommandService(deps: {
  deployment: V06DeploymentDomain;
  ports: V06CommandServicePorts;
}) {
  const guard = createV06TenantGuard(deps.deployment);
  function scope(principal: V06AuthenticatedIngress, requestId: string, idempotencyKey?: string) {
    const trusted = guard({
      authenticated_principal_tenant: principal.authenticated_principal_tenant,
      signed_assertion_tenant: principal.signed_assertion_tenant,
    });
    if (trusted.deployment_id !== principal.deployment_id) {
      throw new Error("deployment identity mismatch");
    }
    return V06EffectiveContextSchema.parse({
      principal_id: principal.principal_id,
      role: principal.role,
      deployment_id: trusted.deployment_id,
      effective_tenant: trusted.effective_tenant,
      tenant_source: "deployment",
      request_id: requestId,
      ...(idempotencyKey === undefined ? {} : { idempotency_key: idempotencyKey }),
    });
  }
  return {
    async command(transport: "http" | "mcp" | "docker", principal: V06AuthenticatedIngress, raw: unknown) {
      const envelope = V06CommandEnvelopeSchema.parse(raw);
      // Transport is only an audit field; execution depends solely on the
      // same CP-owned method and canonical request/idempotency identity.
      if (transport === "docker" && !["job.submit", "job.cancel"].includes(envelope.kind)) {
        return { status: "UNSUPPORTED" as const };
      }
      const context = scope(principal, envelope.request_id, envelope.idempotency_key);
      if (context.role === "viewer") return { status: "DENIED" as const };
      const handler = deps.ports.commands[envelope.kind];
      if (handler == null) return { status: "UNSUPPORTED" as const };
      const outcome = await handler({
        input: envelope.input,
        expected_revision: envelope.expected_revision,
        context,
        input_fingerprint: v06CommandInputFingerprint(envelope),
      });
      return { status: "OK" as const, outcome: V06CommandOutcomeSchema.parse(outcome) };
    },
    async query(_transport: "http" | "mcp" | "docker", principal: V06AuthenticatedIngress, raw: unknown) {
      const envelope = V06QueryEnvelopeSchema.parse(raw);
      const context = scope(principal, principal.request_id);
      const handler = deps.ports.queries[envelope.kind];
      if (handler == null) return { status: "UNSUPPORTED" as const };
      return { status: "OK" as const, result: await handler({
        resource_ref: envelope.resource_ref,
        cursor: envelope.cursor,
        limit: envelope.limit,
        context,
      }) };
    },
  };
}

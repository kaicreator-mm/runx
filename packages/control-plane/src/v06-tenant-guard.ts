/**
 * runx v0.6 T01 — single Control Plane deployment-domain admission.
 *
 * New v0.6 effect-entrypoints MUST call this guard after authenticating the
 * request but BEFORE any tenant-scoped Store, secret, provider or subprocess
 * access. The existing v0.5.1 gateway may opt in via the pinned config port.
 *
 * This function does not trust the verified HMAC tenant as deployment tenant
 * authority: the immutable server config is the only effective domain.
 */
import { admitV06DeploymentTenant } from "../../contracts/src/v06-command.ts";

export interface V06DeploymentDomain {
  /** Immutable deployment configuration. Missing tenant means fail closed. */
  readonly tenant: string | null;
  readonly deployment_id: string;
}

export class V06TenantGuardError extends Error {
  readonly code: "DEPLOYMENT_TENANT_DENIED" | "DEPLOYMENT_TENANT_UNAVAILABLE";
  constructor(code: "DEPLOYMENT_TENANT_DENIED" | "DEPLOYMENT_TENANT_UNAVAILABLE") {
    super(code === "DEPLOYMENT_TENANT_DENIED"
      ? "deployment security domain denied"
      : "deployment security domain unavailable");
    this.code = code;
    this.name = "V06TenantGuardError";
  }
}

export function createV06TenantGuard(domain: V06DeploymentDomain) {
  // Pin immutable primitives at creation. Never re-read a caller-mutable object.
  const tenant = domain.tenant;
  const deploymentId = domain.deployment_id;
  if (typeof deploymentId !== "string" || deploymentId.trim() !== deploymentId ||
      deploymentId.length < 1 || deploymentId.length > 128) {
    throw new V06TenantGuardError("DEPLOYMENT_TENANT_UNAVAILABLE");
  }
  return (input: {
    authenticated_principal_tenant: string | null | undefined;
    signed_assertion_tenant: string | null | undefined;
    requested_tenant?: string | null;
  }): { deployment_id: string; effective_tenant: string } => {
    const verdict = admitV06DeploymentTenant({
      configured_deployment_tenant: tenant,
      authenticated_principal_tenant: input.authenticated_principal_tenant,
      signed_assertion_tenant: input.signed_assertion_tenant,
      requested_tenant: input.requested_tenant,
    });
    if (!verdict.admitted) throw new V06TenantGuardError(verdict.code);
    return { deployment_id: deploymentId, effective_tenant: verdict.effective_tenant };
  };
}

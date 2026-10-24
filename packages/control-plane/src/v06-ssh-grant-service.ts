/**
 * SSH S1 — strictly in-process Control Plane grant issuer/currentness.
 * Not a public HTTP endpoint. Only server-verified principal ingress and a
 * trusted permission port may authorize issuance; no client target IP/port.
 */
import { randomUUID } from "node:crypto";
import { EcfError } from "@ecf/contracts";
import { admitV06SshGrant, V06SshAccessGrantSchema } from "../../contracts/src/v06-ssh-access.ts";
import type { V06SshAccessGrant, V06SshTargetSnapshot } from "../../contracts/src/v06-ssh-access.ts";
import { createV06TenantGuard } from "./v06-tenant-guard.ts";
import type { V06DeploymentDomain } from "./v06-tenant-guard.ts";
import type { V06AuthenticatedIngress } from "./v06-command-service.ts";
import type { createV06SshCurrentnessReader } from "./v06-ssh-currentness.ts";
import type { SqliteStore } from "./store/sqlite.ts";

type TargetReader = Pick<ReturnType<typeof createV06SshCurrentnessReader>, "readTarget">;
type GrantStore = Pick<SqliteStore,
  "createV06SshAccessGrant" | "getActiveV06SshAccessGrantByGatewayKey" |
  "getV06SshAccessGrant" | "transitionV06SshAccessGrant">;

export type V06SshGrantOutcome =
  | { state: "ISSUED"; grant: V06SshAccessGrant }
  | { state: "DENIED" | "UNAVAILABLE"; reason: string };
const denied = (reason: string): V06SshGrantOutcome => ({ state: "DENIED", reason });
const unavailable = (reason: string): V06SshGrantOutcome => ({ state: "UNAVAILABLE", reason });

/** Physical Gateway-side fencing verdict for a revoked Grant. "UNKNOWN" is a
 * truthful, non-success outcome: the OS session kill could not be confirmed. */
export type V06SshGrantFenceOutcome = "FENCED" | "ALREADY_GONE" | "UNKNOWN" | "NOT_COMPOSED";
export type V06SshGrantRevokeOutcome =
  | { state: "REVOKED"; fence: V06SshGrantFenceOutcome; fence_reason?: string }
  | { state: "DENIED" | "UNAVAILABLE" };

export interface V06SshGrantServicePorts {
  deployment: V06DeploymentDomain;
  gateway: { id: string; host_key_fingerprint: string };
  store: GrantStore;
  reader: TargetReader;
  /** Explicit trusted CP ACL port; do not derive authority from an instance ID. */
  canAccessInstance(input: {
    principal_ref: string; effective_tenant: string; deployment_id: string;
    target: V06SshTargetSnapshot;
  }): Promise<boolean>;
  /** Explicit trust-sourced client public key registration / delegation proof.
   * The ability to access an instance alone must NOT imply arbitrary key ownership. */
  isClientGatewayKeyApproved(input: {
    principal_ref: string; effective_tenant: string; deployment_id: string;
    client_gateway_key_fingerprint: string;
  }): Promise<boolean>;
  /** Authenticated-principal currentness on Gateway admission. */
  isPrincipalCurrent(input: {
    principal_ref: string; effective_tenant: string; deployment_id: string;
    target: V06SshTargetSnapshot;
  }): Promise<boolean>;
  /** Trusted Gateway-side physical fencing callback for a revoked Grant.
   * Always invoked AFTER the durable CAS to REVOKED; an UNKNOWN/failing
   * outcome never rolls the CAS back — the durable revoke intent stands and
   * a same-key retry reattempts the physical fencing. */
  fenceRevokedGrant?: (grant: V06SshAccessGrant) =>
    Promise<"FENCED" | "ALREADY_GONE" | "UNKNOWN">;
  now: () => string;
  newGrantId?: () => string;
}
export function createV06SshGrantService(ports: V06SshGrantServicePorts) {
  const scope = createV06TenantGuard(ports.deployment);
  const trusted = Object.freeze({ ...ports.gateway });
  const tenant = ports.deployment.tenant;
  const deploymentId = ports.deployment.deployment_id;
  if (tenant == null) throw new Error("SSH Grant requires pinned deployment tenant");
  function validated(principal: V06AuthenticatedIngress) {
    if (principal.role !== "operator" && principal.role !== "admin") return null;
    // Same rule as v06-command-service: a nullable historical assertion is
    // never authority; SSH grant issuance requires a bound assertion subject.
    if (principal.signed_assertion_tenant == null) return null;
    try {
      const domain = scope({
        authenticated_principal_tenant: principal.authenticated_principal_tenant,
        signed_assertion_tenant: principal.signed_assertion_tenant,
      });
      if (principal.deployment_id !== domain.deployment_id ||
          !/^[A-Za-z0-9._-]{1,128}$/.test(principal.principal_id)) return null;
      return domain;
    } catch { return null; }
  }
  const resolve = (instanceId: string) =>
    ports.reader.readTarget(instanceId, {
      effective_tenant: tenant,
      deployment_id: deploymentId,
    });
  return {
    async issue(principal: V06AuthenticatedIngress, input: {
      instance_id: string; client_gateway_key_fingerprint: string;
    }): Promise<V06SshGrantOutcome> {
      const domain = validated(principal);
      if (domain == null) return denied("principal/deployment admission failed");
      try {
        if (!(await ports.isClientGatewayKeyApproved({
          principal_ref: principal.principal_id,
          effective_tenant: tenant, deployment_id: deploymentId,
          client_gateway_key_fingerprint: input.client_gateway_key_fingerprint,
        }))) return denied("Gateway key is not approved for principal");
      } catch { return unavailable("Gateway key approval unavailable"); }
      let result: Awaited<ReturnType<typeof resolve>>;
      try { result = await resolve(input.instance_id); }
      catch { return unavailable("CP target unavailable"); }
      if (!result.available) return result.reason === "CP_UNAVAILABLE"
        ? unavailable("CP target unavailable") : denied("instance not currently owned");
      const target = result.target;
      try {
        if (!(await ports.canAccessInstance({
          principal_ref: principal.principal_id,
          effective_tenant: tenant,
          deployment_id: deploymentId, target,
        }))) return denied("instance permission denied");
      } catch { return unavailable("CP permission unavailable"); }
      const issued = Date.parse(ports.now());
      if (!Number.isFinite(issued)) return unavailable("CP clock unavailable");
      let grant: V06SshAccessGrant;
      try {
        grant = V06SshAccessGrantSchema.parse({
          grant_id: ports.newGrantId?.() ?? "ssh-" + randomUUID(),
          effective_tenant: tenant, deployment_id: deploymentId,
          principal_ref: principal.principal_id,
          ...{
            instance_id: target.instance_id, owner_id: target.owner_id,
            generation: target.generation, lease_id: target.lease_id,
            epoch: target.epoch, agent_incarnation_id: target.agent_incarnation_id,
            target_private_ip: target.target_private_ip, target_ssh_port: 22,
            target_host_key_fingerprint: target.target_host_key_fingerprint,
          },
          gateway_id: trusted.id,
          gateway_key_fingerprint: trusted.host_key_fingerprint,
          client_gateway_key_fingerprint: input.client_gateway_key_fingerprint,
          issued_at: new Date(issued).toISOString(),
          expires_at: new Date(issued + 300_000).toISOString(),
          state: "ACTIVE", revision: 1,
        });
      } catch { return denied("invalid Gateway key/grant fields"); }
      // A lapsed grant keeps state ACTIVE until a terminal CAS, and the unique
      // ACTIVE (gateway, key) slot would otherwise lock this key out forever.
      // Only a grant already past expires_at is retired; a live one still conflicts.
      let prior: V06SshAccessGrant | undefined;
      try {
        prior = ports.store.getActiveV06SshAccessGrantByGatewayKey({
          gateway_id: trusted.id,
          client_gateway_key_fingerprint: input.client_gateway_key_fingerprint,
        });
      } catch { return unavailable("SSH grant Store unavailable during renewal"); }
      if (prior != null && issued >= Date.parse(prior.expires_at)) {
        try {
          ports.store.transitionV06SshAccessGrant({
            grant_id: prior.grant_id, expected_revision: prior.revision,
            terminal_state: "EXPIRED", updated_at: grant.issued_at,
          });
        } catch (error) {
          // Only a real CAS conflict may be reconciled by the unique-index
          // insert below. Never mask Store faults as an occupied key.
          if (!(error instanceof EcfError && error.code === "conflict"))
            return unavailable("SSH grant Store unavailable during expiry");
        }
      }
      try { ports.store.createV06SshAccessGrant(grant); }
      catch (error) {
        return error instanceof EcfError && error.code === "conflict"
          ? denied("SSH key already assigned or grant identity conflict")
          : unavailable("SSH grant Store unavailable during issuance");
      }
      // A concurrent owner rollover MUST NOT return a valid-looking grant.
      let after: Awaited<ReturnType<typeof resolve>>;
      try { after = await resolve(input.instance_id); }
      catch { after = { available: false, reason: "CP_UNAVAILABLE" }; }
      const verdict = admitV06SshGrant({
        grant, current: after.available ? after.target : null,
        now: ports.now(), cp_currentness_available: after.available,
        authenticated_principal_ref: principal.principal_id,
        effective_tenant: tenant, deployment_id: deploymentId,
        gateway_id: trusted.id,
        gateway_key_fingerprint: trusted.host_key_fingerprint,
        client_gateway_key_fingerprint: input.client_gateway_key_fingerprint,
      });
      if (!verdict.admitted) {
        try {
          ports.store.transitionV06SshAccessGrant({
            grant_id: grant.grant_id, expected_revision: grant.revision,
            terminal_state: "REVOKED", updated_at: ports.now(),
          });
        } catch { return unavailable("post-issue revoke outcome unknown"); }
        return unavailable("CP target changed during grant issuance");
      }
      return { state: "ISSUED", grant };
    },
    /** Called by a trusted Gateway helper AFTER identifying its authentic SSH key. */
    async admitGatewayKey(clientGatewayFingerprint: string): Promise<
      { state: "ADMITTED"; grant: V06SshAccessGrant } |
      { state: "DENIED" | "UNAVAILABLE"; reason: string }
    > {
      let grant: V06SshAccessGrant | undefined;
      try {
        grant = ports.store.getActiveV06SshAccessGrantByGatewayKey({
          gateway_id: trusted.id,
          client_gateway_key_fingerprint: clientGatewayFingerprint,
        });
      } catch { return { state: "UNAVAILABLE", reason: "CP grant Store unavailable" }; }
      if (grant == null || grant.effective_tenant !== tenant ||
          grant.deployment_id !== deploymentId) {
        return { state: "DENIED", reason: "grant unavailable" };
      }
      let result: Awaited<ReturnType<typeof resolve>>;
      try { result = await resolve(grant.instance_id); }
      catch { return { state: "UNAVAILABLE", reason: "CP target unavailable" }; }
      if (!result.available) return {
        state: result.reason === "CP_UNAVAILABLE" ? "UNAVAILABLE" : "DENIED",
        reason: "CP target currentness refused",
      };
      try {
        if (!(await ports.isPrincipalCurrent({
          principal_ref: grant.principal_ref,
          effective_tenant: tenant, deployment_id: deploymentId,
          target: result.target,
        }))) return { state: "DENIED", reason: "principal no longer authorized" };
      } catch { return { state: "UNAVAILABLE", reason: "principal currentness unavailable" }; }
      // Delegated client keys are independently revocable while a 5-minute
      // durable grant remains ACTIVE. Recheck the exact principal/key binding
      // on every *new* sshd authorization, not just at grant issuance.
      try {
        if (!(await ports.isClientGatewayKeyApproved({
          principal_ref: grant.principal_ref,
          effective_tenant: tenant, deployment_id: deploymentId,
          client_gateway_key_fingerprint: clientGatewayFingerprint,
        }))) return { state: "DENIED", reason: "Gateway key approval withdrawn" };
      } catch { return { state: "UNAVAILABLE", reason: "Gateway key approval unavailable" }; }
      // #512's post-await durable grant revision read below is still required:
      // key-delegation checks themselves may race with grant revocation.
      const verdict = admitV06SshGrant({
        grant, current: result.target, now: ports.now(),
        cp_currentness_available: true,
        authenticated_principal_ref: grant.principal_ref,
        effective_tenant: tenant, deployment_id: deploymentId,
        gateway_id: trusted.id, gateway_key_fingerprint: trusted.host_key_fingerprint,
        client_gateway_key_fingerprint: clientGatewayFingerprint,
      });
      if (!verdict.admitted) return { state: "DENIED", reason: verdict.reason };
      // The principal-currentness callback and resolver are asynchronous.
      // A grant can be revoked while either awaited call is in flight. Do
      // not issue a stale AUTHORIZED response from the earlier row snapshot.
      try {
        const latest = ports.store.getV06SshAccessGrant(grant.grant_id);
        if (latest == null || latest.revision !== grant.revision ||
            latest.state !== "ACTIVE" ||
            latest.client_gateway_key_fingerprint !== clientGatewayFingerprint) {
          return { state: "DENIED", reason: "grant revoked during admission" };
        }
      } catch { return { state: "UNAVAILABLE", reason: "CP grant Store unavailable" }; }
      return { state: "ADMITTED", grant };
    },
    /** Read only the requesting verified principal's own still-current
     * Grant. This is a CP authority query, NOT a public SSH admission token.
     * Caller must never cache the result across owner/Lease or key changes.
     */
    async currentGrant(principal: V06AuthenticatedIngress, grantId: string): Promise<
      { state: "CURRENT"; grant: V06SshAccessGrant } |
      { state: "DENIED" | "UNAVAILABLE"; reason: string }
    > {
      if (validated(principal) == null) return {
        state: "DENIED", reason: "principal/deployment admission failed",
      };
      let grant: V06SshAccessGrant | undefined;
      try { grant = ports.store.getV06SshAccessGrant(grantId); }
      catch { return { state: "UNAVAILABLE", reason: "Grant Store unavailable" }; }
      // No cross-principal/tenant lookup, even for an admin. An admin can
      // revoke through the separate explicit admin operation.
      if (grant == null || grant.principal_ref !== principal.principal_id ||
          grant.effective_tenant !== tenant || grant.deployment_id !== deploymentId ||
          grant.gateway_id !== trusted.id || grant.state !== "ACTIVE") {
        return { state: "DENIED", reason: "Grant not current or not owned" };
      }
      let target: Awaited<ReturnType<typeof resolve>>;
      try { target = await resolve(grant.instance_id); }
      catch { return { state: "UNAVAILABLE", reason: "current target unavailable" }; }
      if (!target.available) return {
        state: target.reason === "CP_UNAVAILABLE" ? "UNAVAILABLE" : "DENIED",
        reason: "owner/Lease is not current",
      };
      try {
        if (!(await ports.isPrincipalCurrent({
          principal_ref: grant.principal_ref, effective_tenant: tenant,
          deployment_id: deploymentId, target: target.target,
        }))) return { state: "DENIED", reason: "principal permission withdrawn" };
        if (!(await ports.isClientGatewayKeyApproved({
          principal_ref: grant.principal_ref, effective_tenant: tenant,
          deployment_id: deploymentId,
          client_gateway_key_fingerprint: grant.client_gateway_key_fingerprint,
        }))) return { state: "DENIED", reason: "Gateway key approval withdrawn" };
      } catch { return { state: "UNAVAILABLE", reason: "principal/key authority unavailable" }; }
      const verdict = admitV06SshGrant({
        grant, current: target.target, now: ports.now(),
        cp_currentness_available: true,
        authenticated_principal_ref: principal.principal_id,
        effective_tenant: tenant, deployment_id: deploymentId,
        gateway_id: trusted.id, gateway_key_fingerprint: trusted.host_key_fingerprint,
        client_gateway_key_fingerprint: grant.client_gateway_key_fingerprint,
      });
      if (!verdict.admitted) return { state: "DENIED", reason: verdict.reason };
      // The async permissions lookup may race with terminal CAS.
      try {
        const latest = ports.store.getV06SshAccessGrant(grant.grant_id);
        if (latest == null || latest.state !== "ACTIVE" ||
            latest.revision !== grant.revision ||
            latest.client_gateway_key_fingerprint !== grant.client_gateway_key_fingerprint)
          return { state: "DENIED", reason: "Grant changed during currentness read" };
      } catch { return { state: "UNAVAILABLE", reason: "Grant Store unavailable" }; }
      return { state: "CURRENT", grant };
    },
    /** Read-only by-id Grant read for the trusted Gateway-side session
     * fencer composition. Never an admission decision by itself; a Store
     * fault reads as "no current grant" so every consumer fails closed. */
    readGrant(grantId: string): V06SshAccessGrant | null {
      try { return ports.store.getV06SshAccessGrant(grantId) ?? null; }
      catch { return null; }
    },
    async revoke(principal: V06AuthenticatedIngress, grantId: string): Promise<V06SshGrantRevokeOutcome> {
      if (validated(principal) == null) return { state: "DENIED" };
      let grant: V06SshAccessGrant | undefined;
      try { grant = ports.store.getV06SshAccessGrant(grantId); }
      catch { return { state: "UNAVAILABLE" }; }
      if (grant == null || grant.effective_tenant !== tenant ||
          grant.deployment_id !== deploymentId ||
          (grant.principal_ref !== principal.principal_id && principal.role !== "admin")) {
        return { state: "DENIED" };
      }
      // Same-key retry on an already-revoked grant: the durable CAS is a
      // no-op but the physical fencing IS reattempted (a prior UNKNOWN must
      // not strand a live OS session behind a revoked grant).
      if (grant.state === "REVOKED") {
        return { state: "REVOKED", ...(await attemptFence(grant)) };
      }
      if (grant.state !== "ACTIVE") return { state: "DENIED" };
      try {
        ports.store.transitionV06SshAccessGrant({
          grant_id: grantId, expected_revision: grant.revision,
          terminal_state: "REVOKED", updated_at: ports.now(),
        });
      } catch { return { state: "UNAVAILABLE" }; }
      // CAS revoke precedes physical fencing; the truthful fence verdict is
      // part of the reply (UNKNOWN is reported, never swallowed as success).
      return { state: "REVOKED", ...(await attemptFence(grant)) };
    },
  };

  async function attemptFence(grant: V06SshAccessGrant): Promise<{
    fence: V06SshGrantFenceOutcome; fence_reason?: string;
  }> {
    if (ports.fenceRevokedGrant == null) return { fence: "NOT_COMPOSED" };
    try {
      const outcome = await ports.fenceRevokedGrant(grant);
      return outcome === "UNKNOWN"
        ? { fence: "UNKNOWN", fence_reason: "physical session fencing unconfirmed" }
        : { fence: outcome };
    } catch {
      return { fence: "UNKNOWN", fence_reason: "fence callback unavailable" };
    }
  }
}

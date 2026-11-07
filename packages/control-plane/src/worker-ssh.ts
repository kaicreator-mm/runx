/**
 * M05 SUPPORT-M05-SSH — Worker SSH currentness + grant authority (worker lane).
 *
 * This is the WORKER-LEASE counterpart of the v0.6 Environment SSH lane. It
 * deliberately does NOT reinterpret Environment owner/allocation rows as
 * Worker authority: Worker currentness is derived from the canonical
 * worker-purpose Lease, the provider-observed private address, the current
 * authenticated Agent identity/epoch and the trusted heartbeat Host Key.
 *
 * Explicit Worker→snapshot projection (the Environment reader projects
 * Environment/generation/owner facts; the worker lease has its own):
 *   instance_id          := Worker lease id (the CP-issued worker identity;
 *                           the provider instance id is not an SSH authority
 *                           surface and is never accepted from callers)
 *   owner_id             := lease.tenant (canonical worker lease owner)
 *   generation           := lease.epoch (the only binding-rollover counter a
 *                           worker lease carries)
 *   agent_incarnation_id := the agent_id of the agent row currently bound to
 *                           the lease at the lease's current epoch
 *
 * Grant issuance/admission itself is REUSED verbatim from the frozen V06
 * durable grant service (CAS, one ACTIVE grant per gateway+key, ≤10-minute
 * TTL, post-issue currentness re-verify): this module only supplies a
 * Worker-specific currentness reader. No second grant store, no Store table
 * changes, no Environment behavior change.
 */
import { isV06PrivateSshTarget, V06SshTargetSnapshotSchema } from "@ecf/contracts";
import type { Timestamp, V06SshTargetSnapshot } from "@ecf/contracts";
import { createV06SshGrantService } from "./v06-ssh-grant-service.ts";
import type { V06SshGrantServicePorts } from "./v06-ssh-grant-service.ts";
import type { V06SshCurrentnessResult } from "./v06-ssh-currentness.ts";
import type { V06DeploymentDomain } from "./v06-tenant-guard.ts";
import type { LeaseManager } from "./leases.ts";
import type { AgentGateway } from "./agent-gateway.ts";
import type { SqliteStore, Store } from "./store/sqlite.ts";

/** Live worker-purpose lease states that may carry SSH currentness. */
const LIVE_WORKER_LEASE_STATES = ["Bound", "Active"] as const;

/** Worker lease ids are CP-issued identities; bound the accepted ref shape. */
const WORKER_LEASE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface WorkerSshCurrentnessReaderInput {
  domain: { effective_tenant: string; deployment_id: string };
  store: Pick<Store, "getLease" | "findAgentByLease">;
  /** Provider-observed private address through the canonical lease engine. */
  leases: Pick<LeaseManager, "observeWorkerPrivateIp">;
  /** Trusted heartbeat host-key facts (process-local, fail-closed reader). */
  gatewayHostKeys: Pick<AgentGateway, "currentWorkerHostKey">;
  now: () => Timestamp;
  /** Heartbeat/agent freshness bound; default matches the V06 grant TTL. */
  heartbeatStalenessMs?: number;
}

export type WorkerSshCurrentnessReader = {
  readTarget(
    ref: string,
    requestedDomain: { effective_tenant: string; deployment_id: string },
  ): Promise<V06SshCurrentnessResult>;
};

/**
 * Worker-lease currentness reader with the exact readTarget shape of the
 * frozen Environment reader, so the existing V06 grant service consumes it
 * unchanged. Every check fails closed; a provider observation fault is
 * CP_UNAVAILABLE while every drift/mismatch is TARGET_STALE.
 */
export function createWorkerSshCurrentnessReader(
  input: WorkerSshCurrentnessReaderInput,
): WorkerSshCurrentnessReader {
  const tenant = input.domain.effective_tenant;
  const deployment = input.domain.deployment_id;
  if (!tenant || !deployment || tenant.trim() !== tenant || deployment.trim() !== deployment) {
    throw new Error("Worker SSH currentness reader requires trusted deployment identity");
  }
  const stalenessMs = input.heartbeatStalenessMs ?? 300_000;
  return {
    async readTarget(ref, requestedDomain): Promise<V06SshCurrentnessResult> {
      if (requestedDomain.effective_tenant !== tenant ||
          requestedDomain.deployment_id !== deployment ||
          !WORKER_LEASE_REF_PATTERN.test(ref)) {
        return { available: false, reason: "TARGET_STALE" };
      }
      try {
        const lease = input.store.getLease(ref);
        // Canonical worker lease authority: purpose-pinned, live, unexpired,
        // bound to a real provider resource. Never an Environment row.
        if (lease == null || lease.purpose !== "worker" ||
            !(LIVE_WORKER_LEASE_STATES as readonly string[]).includes(lease.state) ||
            lease.resource_id == null ||
            Date.parse(input.now()) >= Date.parse(lease.expires_at)) {
          return { available: false, reason: "TARGET_STALE" };
        }
        // R6 P1: Worker SSH currentness exists only for a worker whose
        // immutable persisted launch plan carries the validated per-worker
        // authorized_key — that key is what the bootstrap installs into the
        // (root) management account. A no-key worker has no SSH admission to
        // grant into and must never resolve to a target.
        const planAuthorizedKey = lease.worker_launch_plan?.ssh?.authorized_key ?? null;
        if (planAuthorizedKey == null || planAuthorizedKey.trim() === "") {
          return { available: false, reason: "TARGET_STALE" };
        }
        // Current Agent identity: the agent row bound to this lease at the
        // lease's current epoch, fresh within the heartbeat staleness bound.
        const agent = input.store.findAgentByLease(ref);
        const nowMs = Date.parse(input.now());
        const lastSeenMs = agent?.last_seen == null ? Number.NaN : Date.parse(agent.last_seen);
        if (agent == null || agent.epoch !== lease.epoch ||
            !Number.isFinite(lastSeenMs) || !Number.isFinite(nowMs) ||
            nowMs - lastSeenMs > stalenessMs) {
          return { available: false, reason: "TARGET_STALE" };
        }
        // Trusted Host Key: bound by the authenticated heartbeat to the exact
        // agent/lease/epoch. Missing, stale, duplicate-tainted or mismatched
        // identity fails closed.
        const hostKey = input.gatewayHostKeys.currentWorkerHostKey(ref);
        if (hostKey == null || hostKey.epoch !== lease.epoch ||
            hostKey.agent_id !== agent.agent_id) {
          return { available: false, reason: "TARGET_STALE" };
        }
        // Provider-observed private address, resolved live through the lease
        // engine. Never a caller-supplied address, never a cached fact.
        const observed = await input.leases.observeWorkerPrivateIp(ref);
        if (observed.status === "unavailable") {
          return { available: false, reason: "CP_UNAVAILABLE" };
        }
        if (observed.private_ip == null || !isV06PrivateSshTarget(observed.private_ip)) {
          return { available: false, reason: "TARGET_STALE" };
        }
        const snapshot = V06SshTargetSnapshotSchema.safeParse({
          instance_id: lease.lease_id,
          owner_id: lease.tenant,
          generation: lease.epoch,
          lease_id: lease.lease_id,
          epoch: lease.epoch,
          agent_incarnation_id: agent.agent_id,
          target_private_ip: observed.private_ip,
          target_ssh_port: 22,
          target_host_key_fingerprint: hostKey.fingerprint,
          public_ip: false,
        } satisfies V06SshTargetSnapshot);
        if (!snapshot.success) {
          return { available: false, reason: "TARGET_STALE" };
        }
        return { available: true, target: snapshot.data };
      } catch {
        // Store/engine faults must never read as "no current worker" authority
        // either — they read as an unavailable control plane.
        return { available: false, reason: "CP_UNAVAILABLE" };
      }
    },
  };
}

/** Grant Store surface reused verbatim from the frozen V06 grant service. */
export type WorkerSshGrantStore = Pick<SqliteStore,
  "createV06SshAccessGrant" | "getActiveV06SshAccessGrantByGatewayKey" |
  "getV06SshAccessGrant" | "transitionV06SshAccessGrant">;

/**
 * The full Store surface the Worker SSH composition binds: the durable grant
 * tables plus the canonical lease/agent reads of the currentness reader. One
 * CP Store instance provides both (the ControlPlane interface exposes only
 * the narrow Store projection; compositions bind the composed SqliteStore by
 * this surface).
 */
export type WorkerSshStore = WorkerSshGrantStore & Pick<Store, "getLease" | "findAgentByLease">;

export interface WorkerSshServicePorts {
  deployment: V06DeploymentDomain;
  /** Trusted operator Gateway identity; never caller/MCP input. */
  gateway: { id: string; host_key_fingerprint: string };
  store: WorkerSshGrantStore;
  reader: WorkerSshCurrentnessReader;
  canAccessInstance: V06SshGrantServicePorts["canAccessInstance"];
  isClientGatewayKeyApproved: V06SshGrantServicePorts["isClientGatewayKeyApproved"];
  isPrincipalCurrent: V06SshGrantServicePorts["isPrincipalCurrent"];
  now: () => string;
  newGrantId?: () => string;
}

/** Worker SSH grant authority = the frozen V06 durable grant service surface. */
export type WorkerSshGrantService = Pick<
  ReturnType<typeof createV06SshGrantService>,
  "issue" | "admitGatewayKey" | "currentGrant" | "revoke" | "readGrant"
>;

/**
 * Compose the Worker SSH grant authority over the FROZEN V06 durable grant
 * service: identical CAS/unique-slot/TTL/post-issue re-verify semantics, one
 * key → one target, with this module's Worker currentness reader as the only
 * difference from the Environment lane. No second grant store exists.
 */
export function createWorkerSshService(ports: WorkerSshServicePorts): WorkerSshGrantService {
  const grants = createV06SshGrantService({
    deployment: ports.deployment,
    gateway: ports.gateway,
    store: ports.store,
    reader: ports.reader,
    canAccessInstance: ports.canAccessInstance,
    isClientGatewayKeyApproved: ports.isClientGatewayKeyApproved,
    isPrincipalCurrent: ports.isPrincipalCurrent,
    now: ports.now,
    ...(ports.newGrantId == null ? {} : { newGrantId: ports.newGrantId }),
  });
  return {
    issue: grants.issue,
    admitGatewayKey: grants.admitGatewayKey,
    currentGrant: grants.currentGrant,
    revoke: grants.revoke,
    readGrant: grants.readGrant,
  };
}

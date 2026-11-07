/**
 * M05 Worker SSH Gateway composition (SUPPORT-M05-SSH).
 *
 * Trusted OPERATOR-owned CLI composition for the Worker SSH trust path:
 * - the operator Gateway endpoint/host key/client identity are read ONLY from
 *   the CLI environment (never ecf.config.json, MCP arguments or HTTP);
 * - the Worker SSH grant authority is the CP Worker currentness reader bound
 *   into the FROZEN V06 durable grant service;
 * - the rendered client profile reuses the strict V06 ProxyJump/known_hosts
 *   renderer: pinned Gateway+Worker host keys, StrictHostKeyChecking=yes,
 *   IdentitiesOnly, no private key material anywhere in the artifact.
 *
 * Absent or invalid operator Gateway configuration reports a typed
 * UNAVAILABLE — no Gateway is provisioned, no public Worker IP/EIP or direct
 * public port 22 exists, and no fallback target is ever invented.
 */
import { randomUUID } from "node:crypto";
import { parseSshEd25519PublicKey } from "@ecf/contracts";
import type { Timestamp, V06SshAccessGrant } from "@ecf/contracts";
import { renderV06SshClientProfile } from "./v06-ssh-client-config.ts";
import {
  createWorkerSshCurrentnessReader,
  createWorkerSshService,
} from "@ecf/control-plane";
import type {
  AgentGateway,
  LeaseManager,
  WorkerSshGrantService,
  WorkerSshStore,
} from "@ecf/control-plane";
import type {
  WorkerSshInfoPort,
  WorkerSshInfoResult,
} from "@ecf/mcp";

/** The fixed local-operator principal of this trusted composition. */
const LOCAL_OPERATOR_PRINCIPAL_ID = "worker-ssh-local-operator";

export interface WorkerSshGatewayConfig {
  /** Stable operator Gateway identity (grant-scoped). */
  id: string;
  /** Public Gateway DNS/IPv4 the operator dials; never a Worker address. */
  hostname: string;
  /** Public Gateway sshd port. */
  port: number;
  /** Dedicated non-root Gateway login account. */
  username: string;
  /** Gateway sshd host PUBLIC key (trusted configuration). */
  gatewayHostPublicKey: string;
  /** The operator's unique gateway-login PUBLIC key (registered once). */
  clientGatewayPublicKey: string;
  /** Worker management account (the single account bootstrap admits). */
  workerUsername: string;
  /** Operator-local OpenSSH identity file paths (~/.ssh/...), by reference. */
  gatewayIdentityFile: string;
  workerIdentityFile: string;
  knownHostsFile: string;
}

export type WorkerSshGatewayEnv =
  | { state: "configured"; config: WorkerSshGatewayConfig }
  | { state: "absent" }
  | { state: "invalid"; reason: string };

const GATEWAY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HOSTNAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const ACCOUNT_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
const SSH_PATH_PATTERN = /^~\/\.ssh\/[A-Za-z0-9_.\/-]{1,128}$/;

const REQUIRED_ENV_KEYS = [
  "ECF_SSH_GATEWAY_ID",
  "ECF_SSH_GATEWAY_HOSTNAME",
  "ECF_SSH_GATEWAY_USERNAME",
  "ECF_SSH_GATEWAY_HOST_PUBLIC_KEY",
  "ECF_SSH_CLIENT_GATEWAY_PUBLIC_KEY",
  "ECF_SSH_GATEWAY_IDENTITY_FILE",
  "ECF_SSH_WORKER_IDENTITY_FILE",
  "ECF_SSH_KNOWN_HOSTS_FILE",
] as const;

function present(value: string | undefined): value is string {
  return value != null && value.trim() !== "";
}

function validSshPath(value: string): boolean {
  return SSH_PATH_PATTERN.test(value) && !value.includes("..");
}

/**
 * Parse the trusted operator Gateway configuration. All-or-nothing: every
 * required variable absent ⇒ the Worker SSH feature is unconfigured (the
 * tool answers typed UNAVAILABLE); a partial or malformed set is invalid.
 * Values are validated against the exact shapes the strict V06 client
 * renderer and grant service accept.
 */
export function parseWorkerSshGatewayEnv(
  env: Record<string, string | undefined>,
): WorkerSshGatewayEnv {
  const requiredPresent = REQUIRED_ENV_KEYS.filter((key) => present(env[key]));
  if (requiredPresent.length === 0) return { state: "absent" };
  if (requiredPresent.length !== REQUIRED_ENV_KEYS.length) {
    return {
      state: "invalid",
      reason: "operator Worker SSH Gateway configuration is partial (some required variables are missing)",
    };
  }
  const id = env.ECF_SSH_GATEWAY_ID!.trim();
  const hostname = env.ECF_SSH_GATEWAY_HOSTNAME!.trim();
  const username = env.ECF_SSH_GATEWAY_USERNAME!.trim();
  const gatewayHostPublicKey = env.ECF_SSH_GATEWAY_HOST_PUBLIC_KEY!.trim();
  const clientGatewayPublicKey = env.ECF_SSH_CLIENT_GATEWAY_PUBLIC_KEY!.trim();
  const gatewayIdentityFile = env.ECF_SSH_GATEWAY_IDENTITY_FILE!.trim();
  const workerIdentityFile = env.ECF_SSH_WORKER_IDENTITY_FILE!.trim();
  const knownHostsFile = env.ECF_SSH_KNOWN_HOSTS_FILE!.trim();
  if (!GATEWAY_ID_PATTERN.test(id)) {
    return { state: "invalid", reason: "ECF_SSH_GATEWAY_ID must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}" };
  }
  if (!HOSTNAME_PATTERN.test(hostname) || hostname.includes("..") || hostname.endsWith(".")) {
    return { state: "invalid", reason: "ECF_SSH_GATEWAY_HOSTNAME must be a Gateway DNS name or IPv4" };
  }
  if (!ACCOUNT_PATTERN.test(username)) {
    return { state: "invalid", reason: "ECF_SSH_GATEWAY_USERNAME must be a dedicated lowercase account" };
  }
  if (parseSshEd25519PublicKey(gatewayHostPublicKey) === null) {
    return { state: "invalid", reason: "ECF_SSH_GATEWAY_HOST_PUBLIC_KEY must be an OpenSSH ssh-ed25519 public key" };
  }
  if (parseSshEd25519PublicKey(clientGatewayPublicKey) === null) {
    return { state: "invalid", reason: "ECF_SSH_CLIENT_GATEWAY_PUBLIC_KEY must be an OpenSSH ssh-ed25519 public key" };
  }
  if (!validSshPath(gatewayIdentityFile) || !validSshPath(workerIdentityFile) || !validSshPath(knownHostsFile)) {
    return {
      state: "invalid",
      reason: "ECF_SSH_*_IDENTITY_FILE / ECF_SSH_KNOWN_HOSTS_FILE must be ~/.ssh/... paths without '..'",
    };
  }
  const workerUsername = present(env.ECF_WORKER_SSH_USERNAME) ? env.ECF_WORKER_SSH_USERNAME!.trim() : "root";
  if (!ACCOUNT_PATTERN.test(workerUsername)) {
    return { state: "invalid", reason: "ECF_WORKER_SSH_USERNAME must be a lowercase account name" };
  }
  // R6 P2: the bootstrap-v1 contract installs the per-worker admission key
  // ONLY into /root/.ssh/authorized_keys — the worker management account is
  // root. A non-root username would render a client profile targeting an
  // account the worker does not have; rejected fail-closed until a bootstrap
  // contract explicitly installs that account.
  if (workerUsername !== "root") {
    return {
      state: "invalid",
      reason: "ECF_WORKER_SSH_USERNAME must be 'root': the bootstrap-v1 contract admits only the root worker management account",
    };
  }
  let port = 22;
  if (present(env.ECF_SSH_GATEWAY_PORT)) {
    const parsed = Number(env.ECF_SSH_GATEWAY_PORT);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      return { state: "invalid", reason: "ECF_SSH_GATEWAY_PORT must be an integer in 1..65535" };
    }
    // R6 P2: the strict V06 client renderer emits the Gateway Host block
    // without a Port line (OpenSSH then dials 22). A configured non-22 port
    // would never appear in the generated OpenSSH config — rejected instead
    // of reporting one port while the artifact silently dials another.
    if (parsed !== 22) {
      return {
        state: "invalid",
        reason: "ECF_SSH_GATEWAY_PORT must be 22: the strict Worker SSH client profile renders the Gateway dial port as 22 only",
      };
    }
    port = parsed;
  }
  return {
    state: "configured",
    config: {
      id,
      hostname,
      port,
      username,
      gatewayHostPublicKey,
      clientGatewayPublicKey,
      workerUsername,
      gatewayIdentityFile,
      workerIdentityFile,
      knownHostsFile,
    },
  };
}

export interface WorkerSshGatewayDeps {
  config: WorkerSshGatewayConfig;
  /** The ONE real CP composition: the combined grant+lease Store surface
   * (the composed SqliteStore), the canonical lease engine and the
   * AgentGateway heartbeat host-key trust. */
  store: WorkerSshStore;
  leases: LeaseManager;
  gateway: AgentGateway;
  /** Deployment domain pinned by trusted CLI composition. */
  domain: { effective_tenant: string; deployment_id: string };
  now: () => Timestamp;
  newGrantId?: () => string;
}

/**
 * The Worker SSH MCP port over the real CP: Worker currentness reader →
 * frozen V06 grant service → strict client profile rendering. Typed
 * UNAVAILABLE covers Gateway/CP unavailability and incomplete/mismatched
 * trust; typed DENIED covers stale worker state and policy refusal.
 */
export function composeWorkerSshGateway(deps: WorkerSshGatewayDeps): WorkerSshInfoPort {
  const config = deps.config;
  const gatewayKeyFingerprint = parseSshEd25519PublicKey(config.gatewayHostPublicKey)!.fingerprint;
  const clientKeyFingerprint = parseSshEd25519PublicKey(config.clientGatewayPublicKey)!.fingerprint;
  const reader = createWorkerSshCurrentnessReader({
    domain: { effective_tenant: deps.domain.effective_tenant, deployment_id: deps.domain.deployment_id },
    store: deps.store,
    leases: deps.leases,
    gatewayHostKeys: deps.gateway,
    now: deps.now,
  });
  const grants: WorkerSshGrantService = createWorkerSshService({
    deployment: {
      tenant: deps.domain.effective_tenant,
      deployment_id: deps.domain.deployment_id,
    },
    gateway: { id: config.id, host_key_fingerprint: gatewayKeyFingerprint },
    store: deps.store,
    reader,
    // Trusted composition policy: the local operator administers the pinned
    // deployment tenant only, and the only approved gateway-login key is the
    // exact key configured above (never an HTTP/MCP-supplied key).
    canAccessInstance: async ({ effective_tenant, target }) => target.owner_id === effective_tenant,
    isClientGatewayKeyApproved: async ({ client_gateway_key_fingerprint }) =>
      client_gateway_key_fingerprint === clientKeyFingerprint,
    isPrincipalCurrent: async ({ principal_ref, effective_tenant }) =>
      principal_ref === LOCAL_OPERATOR_PRINCIPAL_ID &&
      effective_tenant === deps.domain.effective_tenant,
    now: () => deps.now(),
    ...(deps.newGrantId == null ? {} : { newGrantId: deps.newGrantId }),
  });

  return {
    async workerSshInfo(input: { tenant: string; leaseId: string }): Promise<WorkerSshInfoResult> {
      const tenant = input.tenant.trim();
      if (tenant === "" || tenant !== deps.domain.effective_tenant) {
        return { status: "DENIED", reason: "worker ssh info is pinned to the composed deployment tenant" };
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.leaseId)) {
        return { status: "DENIED", reason: "invalid worker lease reference" };
      }
      let grant: V06SshAccessGrant;
      try {
        const outcome = await grants.issue(
          {
            principal_id: LOCAL_OPERATOR_PRINCIPAL_ID,
            role: "operator",
            authenticated_principal_tenant: deps.domain.effective_tenant,
            signed_assertion_tenant: deps.domain.effective_tenant,
            deployment_id: deps.domain.deployment_id,
            request_id: randomUUID(),
          },
          { instance_id: input.leaseId, client_gateway_key_fingerprint: clientKeyFingerprint },
        );
        if (outcome.state !== "ISSUED") {
          return outcome.state === "DENIED"
            ? { status: "DENIED", reason: outcome.reason }
            : { status: "UNAVAILABLE", reason: outcome.reason };
        }
        grant = outcome.grant;
      } catch {
        return { status: "UNAVAILABLE", reason: "worker ssh grant service unavailable" };
      }
      // The Worker host PUBLIC key must still be current at render time; the
      // renderer itself re-proves the fingerprint pin before emitting bytes.
      const hostKey = deps.gateway.currentWorkerHostKey(grant.lease_id);
      if (hostKey == null || hostKey.fingerprint !== grant.target_host_key_fingerprint) {
        return { status: "UNAVAILABLE", reason: "worker host key is no longer current" };
      }
      try {
        const profile = renderV06SshClientProfile({
          grant,
          gatewayHostname: config.hostname,
          gatewayUsername: config.username,
          instanceUsername: config.workerUsername,
          gatewayIdentityFile: config.gatewayIdentityFile,
          instanceIdentityFile: config.workerIdentityFile,
          knownHostsFile: config.knownHostsFile,
          gatewayHostPublicKey: config.gatewayHostPublicKey,
          instanceHostPublicKey: hostKey.host_key_public,
          now: deps.now(),
        });
        return {
          status: "AVAILABLE",
          lease_id: grant.lease_id,
          grant_id: grant.grant_id,
          expires_at: grant.expires_at,
          gateway: {
            id: config.id,
            hostname: config.hostname,
            port: config.port,
            username: config.username,
            host_key_fingerprint: grant.gateway_key_fingerprint,
            host_public_key: config.gatewayHostPublicKey,
          },
          target: {
            lease_id: grant.lease_id,
            private_ip: grant.target_private_ip,
            ssh_port: 22,
            host_key_fingerprint: grant.target_host_key_fingerprint,
            host_public_key: hostKey.host_key_public,
            public_ip: false,
          },
          client_config: {
            config: profile.config,
            known_hosts: profile.knownHosts,
            ssh_host: profile.sshHost,
          },
        };
      } catch {
        // A profile that cannot be strictly rendered (host-key pin drift,
        // grant state change) is never partially emitted.
        return { status: "UNAVAILABLE", reason: "worker ssh client profile could not be rendered" };
      }
    },
  };
}

/**
 * Typed-unavailable Worker SSH port for deployments without (valid) operator
 * Gateway configuration. The tool stays registered and honestly reports why
 * it cannot serve; no grant is ever issued without trusted configuration.
 */
export function unavailableWorkerSshGateway(reason: string): WorkerSshInfoPort {
  return {
    async workerSshInfo(): Promise<WorkerSshInfoResult> {
      return { status: "UNAVAILABLE", reason };
    },
  };
}

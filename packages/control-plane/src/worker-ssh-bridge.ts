/**
 * Private, authenticated Worker SSH authority owned by the heartbeat-serving
 * Control Plane process. The separate loopback listener is deliberately not
 * registered on the public Fastify API: an MCP process can resolve only a
 * lease id, while every Gateway/Worker identity remains pinned by this CP.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { parseSshEd25519PublicKey } from "@ecf/contracts";
import type { Timestamp, V06SshAccessGrant } from "@ecf/contracts";
import type { AgentGateway, WorkerHostKeyRecord } from "./agent-gateway.ts";
import type { LeaseManager } from "./leases.ts";
import type { V06DeploymentDomain } from "./v06-tenant-guard.ts";
import {
  createWorkerSshCurrentnessReader,
  createWorkerSshService,
} from "./worker-ssh.ts";
import type {
  WorkerSshGrantService,
  WorkerSshStore,
} from "./worker-ssh.ts";

export const WORKER_SSH_BRIDGE_PATHS = Object.freeze({
  identity: "/v1/worker-ssh/identity",
  issue: "/v1/worker-ssh/grant",
});

export interface WorkerSshBridgeIdentity {
  state: "IDENTITY";
  effective_tenant: string;
  deployment_id: string;
  gateway_id: string;
  gateway_key_fingerprint: string;
  gateway_host_public_key: string;
  client_gateway_key_fingerprint: string;
}

export type WorkerSshBridgeIssueResult =
  | { state: "ISSUED"; grant: V06SshAccessGrant; worker_host_key: WorkerHostKeyRecord }
  | { state: "DENIED" | "UNAVAILABLE"; reason: string };

export interface WorkerSshBridgeConfig {
  /** Trusted Gateway identity shared with the UDS admission composition. */
  gateway: {
    id: string;
    host_key_fingerprint: string;
    host_public_key: string;
  };
  /** The sole operator Gateway-login public key approved for Worker grants. */
  clientGatewayPublicKey: string;
  /** Independent loopback-only listener; never the public CP API. */
  listen: { host: string; port: number; token: string };
}

export interface WorkerSshBridgeDeps {
  domain: V06DeploymentDomain;
  store: WorkerSshStore;
  leases: LeaseManager;
  gatewayHostKeys: Pick<AgentGateway, "currentWorkerHostKey">;
  config: WorkerSshBridgeConfig;
  now: () => Timestamp;
  newGrantId?: () => string;
  fenceRevokedGrant?: (grant: V06SshAccessGrant) =>
    Promise<"FENCED" | "ALREADY_GONE" | "UNKNOWN">;
}

function loopback(host: string): boolean {
  return host === "localhost" || host === "::1" ||
    (isIP(host) === 4 && host.split(".")[0] === "127");
}

function authenticated(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`, "utf8");
  const presented = Buffer.from(header ?? "", "utf8");
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

function send(reply: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  reply.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  reply.end(body);
}

/**
 * Compose the one Worker grant service and its narrow CP transport. The
 * returned `grants` is also the instance consumed by the real Gateway UDS;
 * MCP and sshd therefore cannot drift into separate identity/currentness
 * authorities. Closing the listener never persists Host-Key state.
 */
export function createWorkerSshBridge(deps: WorkerSshBridgeDeps) {
  const tenant = deps.domain.tenant;
  if (tenant == null || tenant.trim() === "" || tenant.trim() !== tenant ||
      deps.domain.deployment_id.trim() === "" ||
      deps.domain.deployment_id.trim() !== deps.domain.deployment_id) {
    throw new Error("Worker SSH bridge requires a pinned deployment identity");
  }
  const gatewayHost = parseSshEd25519PublicKey(deps.config.gateway.host_public_key);
  const clientKey = parseSshEd25519PublicKey(deps.config.clientGatewayPublicKey);
  if (gatewayHost == null || gatewayHost.fingerprint !== deps.config.gateway.host_key_fingerprint ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(deps.config.gateway.id)) {
    throw new Error("Worker SSH bridge Gateway identity is invalid");
  }
  if (clientKey == null) throw new Error("Worker SSH bridge client key is invalid");
  const authorityTenant = tenant;
  const authorityClientKey = clientKey;
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(deps.config.listen.token) ||
      !loopback(deps.config.listen.host) || !Number.isInteger(deps.config.listen.port) ||
      deps.config.listen.port < 0 || deps.config.listen.port > 65535) {
    throw new Error("Worker SSH bridge requires a loopback address, valid port and protected token");
  }

  const reader = createWorkerSshCurrentnessReader({
    domain: {
      effective_tenant: tenant,
      deployment_id: deps.domain.deployment_id,
    },
    store: deps.store,
    leases: deps.leases,
    gatewayHostKeys: deps.gatewayHostKeys,
    now: deps.now,
  });
  const grants: WorkerSshGrantService = createWorkerSshService({
    deployment: { tenant, deployment_id: deps.domain.deployment_id },
    gateway: {
      id: deps.config.gateway.id,
      host_key_fingerprint: gatewayHost.fingerprint,
    },
    store: deps.store,
    reader,
    canAccessInstance: async ({ effective_tenant, target }) => target.owner_id === effective_tenant,
    isClientGatewayKeyApproved: async ({ client_gateway_key_fingerprint }) =>
      client_gateway_key_fingerprint === clientKey.fingerprint,
    isPrincipalCurrent: async ({ principal_ref, effective_tenant }) =>
      principal_ref === "worker-ssh-local-operator" && effective_tenant === tenant,
    now: deps.now,
    ...(deps.newGrantId == null ? {} : { newGrantId: deps.newGrantId }),
    ...(deps.fenceRevokedGrant == null ? {} : { fenceRevokedGrant: deps.fenceRevokedGrant }),
  });

  const identity: WorkerSshBridgeIdentity = Object.freeze({
    state: "IDENTITY",
    effective_tenant: tenant,
    deployment_id: deps.domain.deployment_id,
    gateway_id: deps.config.gateway.id,
    gateway_key_fingerprint: gatewayHost.fingerprint,
    gateway_host_public_key: `${gatewayHost.type} ${gatewayHost.base64}`,
    client_gateway_key_fingerprint: clientKey.fingerprint,
  });

  async function issue(leaseId: string): Promise<WorkerSshBridgeIssueResult> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(leaseId)) {
      return { state: "DENIED", reason: "invalid worker lease reference" };
    }
    try {
      const outcome = await grants.issue({
        principal_id: "worker-ssh-local-operator",
        role: "operator",
        authenticated_principal_tenant: authorityTenant,
        signed_assertion_tenant: authorityTenant,
        deployment_id: deps.domain.deployment_id,
        request_id: randomUUID(),
      }, {
        instance_id: leaseId,
        client_gateway_key_fingerprint: authorityClientKey.fingerprint,
      });
      if (outcome.state !== "ISSUED") return outcome;
      const hostKey = deps.gatewayHostKeys.currentWorkerHostKey(leaseId);
      if (hostKey == null || hostKey.lease_id !== outcome.grant.lease_id ||
          hostKey.epoch !== outcome.grant.epoch ||
          hostKey.agent_id !== outcome.grant.agent_incarnation_id ||
          hostKey.fingerprint !== outcome.grant.target_host_key_fingerprint) {
        return { state: "UNAVAILABLE", reason: "worker host key is no longer current" };
      }
      return { state: "ISSUED", grant: outcome.grant, worker_host_key: hostKey };
    } catch {
      return { state: "UNAVAILABLE", reason: "Worker SSH authority unavailable" };
    }
  }

  async function handle(request: IncomingMessage, reply: ServerResponse): Promise<void> {
    if (!authenticated(request.headers.authorization, deps.config.listen.token)) {
      send(reply, 401, { state: "UNAVAILABLE", reason: "Worker SSH authority authentication failed" });
      return;
    }
    if (request.method === "GET" && request.url === WORKER_SSH_BRIDGE_PATHS.identity) {
      send(reply, 200, identity);
      return;
    }
    if (request.method !== "POST" || request.url !== WORKER_SSH_BRIDGE_PATHS.issue) {
      send(reply, 404, { state: "UNAVAILABLE", reason: "Worker SSH authority route not found" });
      return;
    }
    let raw = "";
    for await (const chunk of request) {
      raw += String(chunk);
      if (Buffer.byteLength(raw, "utf8") > 4096) {
        send(reply, 413, { state: "DENIED", reason: "Worker SSH authority request too large" });
        return;
      }
    }
    try {
      const decoded = JSON.parse(raw) as unknown;
      if (decoded == null || typeof decoded !== "object" || Array.isArray(decoded) ||
          Object.keys(decoded).sort().join(",") !== "lease_id" ||
          typeof (decoded as { lease_id?: unknown }).lease_id !== "string") {
        send(reply, 400, { state: "DENIED", reason: "Worker SSH authority request is invalid" });
        return;
      }
      send(reply, 200, await issue((decoded as { lease_id: string }).lease_id));
    } catch {
      send(reply, 400, { state: "DENIED", reason: "Worker SSH authority request is invalid" });
    }
  }

  const server: Server = createServer((request, reply) => {
    void handle(request, reply).catch(() => {
      if (!reply.headersSent) {
        send(reply, 500, { state: "UNAVAILABLE", reason: "Worker SSH authority unavailable" });
      } else {
        reply.end();
      }
    });
  });
  server.requestTimeout = 2000;
  server.headersTimeout = 2000;
  server.keepAliveTimeout = 1000;
  server.on("clientError", (_error, socket) => socket.destroy());

  let listening = false;
  let closing = false;
  let pending: Promise<void> | null = null;
  const listen = async (): Promise<void> => {
    if (listening || pending != null || closing) {
      throw new Error("Worker SSH bridge is already listening or closing");
    }
    const start = new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(deps.config.listen.port, deps.config.listen.host);
    });
    pending = start;
    try {
      await start;
      listening = true;
      if (closing) throw new Error("Worker SSH bridge is closing");
    } finally {
      if (pending === start) pending = null;
    }
  };

  return {
    grants,
    identity: () => identity,
    listen,
    address(): { host: string; port: number } | null {
      if (!listening) return null;
      const address = server.address();
      return address == null || typeof address === "string"
        ? null
        : { host: deps.config.listen.host, port: address.port };
    },
    async close(): Promise<void> {
      closing = true;
      if (pending != null) {
        try { await pending; } catch { /* no listener to drain */ }
      }
      if (!listening) return;
      listening = false;
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

export type WorkerSshBridge = ReturnType<typeof createWorkerSshBridge>;

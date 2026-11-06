/**
 * M05 worker_ssh_info MCP tool.
 *
 * Protocol adapter only: the operator Gateway identity, the worker target and
 * the grant come from the trusted CLI composition (Worker SSH service over the
 * real CP); tool arguments can name one tenant-owned worker lease. The tool
 * NEVER receives or returns private key material — the rendered client
 * profile references operator-owned local identity files by path only.
 */
import { z } from "zod";
import type { McpToolDefinition } from "../server.ts";

export interface WorkerSshGatewayFact {
  id: string;
  hostname: string;
  port: number;
  username: string;
  host_key_fingerprint: string;
  /** Public Gateway host key (trusted configuration, not secret material). */
  host_public_key: string;
}

export interface WorkerSshTargetFact {
  lease_id: string;
  private_ip: string;
  ssh_port: 22;
  host_key_fingerprint: string;
  /** The worker host PUBLIC key pinned into known_hosts. */
  host_public_key: string;
  public_ip: false;
}

export interface WorkerSshClientConfig {
  config: string;
  known_hosts: string;
  ssh_host: string;
}

/** One tenant-owned worker SSH info answer: fully rendered or typed failure. */
export type WorkerSshInfoResult =
  | {
      status: "AVAILABLE";
      lease_id: string;
      grant_id: string;
      expires_at: string;
      gateway: WorkerSshGatewayFact;
      target: WorkerSshTargetFact;
      client_config: WorkerSshClientConfig;
    }
  | { status: "DENIED"; reason: string }
  | { status: "UNAVAILABLE"; reason: string };

export interface WorkerSshInfoPort {
  workerSshInfo(input: { tenant: string; leaseId: string }): Promise<WorkerSshInfoResult>;
}

const WORKER_SSH_INFO_OUTPUT = {
  status: z.enum(["AVAILABLE", "DENIED", "UNAVAILABLE"]),
  lease_id: z.string().nullable(),
  reason: z.string().nullable(),
  grant_id: z.string().nullable(),
  expires_at: z.string().nullable(),
  gateway: z.object({
    id: z.string(),
    hostname: z.string(),
    port: z.number().int().min(1).max(65535),
    username: z.string(),
    host_key_fingerprint: z.string(),
    host_public_key: z.string(),
  }).strict().nullable(),
  target: z.object({
    lease_id: z.string(),
    private_ip: z.string(),
    ssh_port: z.literal(22),
    host_key_fingerprint: z.string(),
    host_public_key: z.string(),
    public_ip: z.literal(false),
  }).strict().nullable(),
  client_config: z.object({
    config: z.string(),
    known_hosts: z.string(),
    ssh_host: z.string(),
  }).strict().nullable(),
};

/**
 * Zod's MCP raw-shape wrapper strips unknown keys. Explicitly reject every
 * authority-bearing field and every private-key-shaped argument: the tool
 * admits only a lease reference (and never a key, address, port or tenant).
 */
const forbiddenAuthorityFields = {
  tenant: z.never().optional(),
  tenant_id: z.never().optional(),
  tenantId: z.never().optional(),
  deployment: z.never().optional(),
  deployment_id: z.never().optional(),
  deploymentId: z.never().optional(),
  principal: z.never().optional(),
  principal_id: z.never().optional(),
  principalId: z.never().optional(),
  role: z.never().optional(),
  instance_id: z.never().optional(),
  instanceId: z.never().optional(),
  target_ip: z.never().optional(),
  targetIp: z.never().optional(),
  host: z.never().optional(),
  ip: z.never().optional(),
  port: z.never().optional(),
  epoch: z.never().optional(),
  generation: z.never().optional(),
  gateway: z.never().optional(),
  gateway_id: z.never().optional(),
  gatewayId: z.never().optional(),
  gateway_host: z.never().optional(),
  gatewayHost: z.never().optional(),
  gateway_port: z.never().optional(),
  gatewayPort: z.never().optional(),
  gateway_host_key: z.never().optional(),
  gatewayHostKey: z.never().optional(),
  host_public_key: z.never().optional(),
  hostPublicKey: z.never().optional(),
  worker_host_key: z.never().optional(),
  workerHostKey: z.never().optional(),
  ssh_public_key: z.never().optional(),
  sshPublicKey: z.never().optional(),
  ssh_private_key: z.never().optional(),
  sshPrivateKey: z.never().optional(),
  private_key: z.never().optional(),
  privateKey: z.never().optional(),
  identity_file: z.never().optional(),
  identityFile: z.never().optional(),
  grant: z.never().optional(),
  grant_id: z.never().optional(),
  grantId: z.never().optional(),
  known_hosts: z.never().optional(),
  knownHosts: z.never().optional(),
} satisfies z.ZodRawShape;

/** The single worker_ssh_info tool bound to one trusted tenant + CP service. */
export function createWorkerSshTools(
  ssh: WorkerSshInfoPort,
  tenant: string,
): McpToolDefinition[] {
  if (tenant.trim() === "") throw new Error("M05 MCP worker SSH tools require a trusted effective tenant");
  return [
    {
      name: "worker_ssh_info",
      title: "Read Worker SSH access info",
      description:
        "Resolve current, CP-authoritative SSH access info for one tenant-owned worker: issues a short-lived " +
        "restricted V06 grant through the trusted Worker SSH service and renders a ProxyJump client profile " +
        "pinning both host keys. Never returns private key material; never accepts a caller target IP, port, " +
        "epoch or gateway identity. Missing operator Gateway configuration, stale lease/epoch, unready worker, " +
        "duplicate or missing host key returns typed DENIED/UNAVAILABLE.",
      inputSchema: {
        lease_id: z.string().min(1).max(256),
        ...forbiddenAuthorityFields,
      },
      outputSchema: WORKER_SSH_INFO_OUTPUT,
      run: async (args) => {
        const result = await ssh.workerSshInfo({
          tenant,
          leaseId: String(args["lease_id"]),
        });
        if (result.status === "AVAILABLE") {
          return {
            status: result.status,
            lease_id: result.lease_id,
            reason: null,
            grant_id: result.grant_id,
            expires_at: result.expires_at,
            gateway: result.gateway,
            target: result.target,
            client_config: result.client_config,
          };
        }
        return {
          status: result.status,
          lease_id: null,
          reason: result.reason,
          grant_id: null,
          expires_at: null,
          gateway: null,
          target: null,
          client_config: null,
        };
      },
    },
  ];
}

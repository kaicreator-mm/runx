import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { WORKER_SSH_BRIDGE_PATHS } from "@ecf/control-plane";
import type { WorkerSshBridgeIdentity } from "@ecf/control-plane";
import { composeWorkerSshGateway } from "../src/worker-ssh-gateway.ts";
import type { WorkerSshGatewayConfig } from "../src/worker-ssh-gateway.ts";
import { createWorkerSshClient, parseWorkerSshControlPlaneEnv } from "../src/worker-ssh-client.ts";

const TOKEN = "c".repeat(48);
const NOW = "2026-10-18T09:00:00Z";
function key(seed: number) {
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, seed),
  ]);
  return {
    publicKey: `ssh-ed25519 ${blob.toString("base64")}`,
    fingerprint: "SHA256:" + createHash("sha256").update(blob).digest("base64").replace(/=+$/, ""),
  };
}
const gateway = key(1);
const clientKey = key(2);
const worker = key(3);
const grant = {
  grant_id: "grant-worker-client",
  effective_tenant: "tenant-a",
  deployment_id: "deployment-a",
  principal_ref: "worker-ssh-local-operator",
  instance_id: "lease-a",
  owner_id: "tenant-a",
  generation: 1,
  lease_id: "lease-a",
  epoch: 1,
  agent_incarnation_id: "agent-a",
  target_private_ip: "10.40.0.15",
  target_ssh_port: 22 as const,
  target_host_key_fingerprint: worker.fingerprint,
  gateway_id: "gateway-a",
  gateway_key_fingerprint: gateway.fingerprint,
  client_gateway_key_fingerprint: clientKey.fingerprint,
  issued_at: "2026-10-18T08:55:00Z",
  expires_at: "2026-10-18T09:00:00Z",
  state: "ACTIVE" as const,
  revision: 1,
};
// Use a five-minute validity window around the fixed render clock.
grant.issued_at = "2026-10-18T08:56:00Z";
grant.expires_at = "2026-10-18T09:01:00Z";

const identity: WorkerSshBridgeIdentity = {
  state: "IDENTITY",
  effective_tenant: "tenant-a",
  deployment_id: "deployment-a",
  gateway_id: "gateway-a",
  gateway_key_fingerprint: gateway.fingerprint,
  gateway_host_public_key: gateway.publicKey,
  client_gateway_key_fingerprint: clientKey.fingerprint,
};
const config: WorkerSshGatewayConfig = {
  id: "gateway-a",
  hostname: "gw.example.internal",
  port: 22,
  username: "runx_access",
  gatewayHostPublicKey: gateway.publicKey,
  clientGatewayPublicKey: clientKey.publicKey,
  workerUsername: "root",
  gatewayIdentityFile: "~/.ssh/gateway",
  workerIdentityFile: "~/.ssh/worker",
  knownHostsFile: "~/.ssh/known_hosts",
};

interface Fixture {
  server: Server;
  port: number;
  identityValue: WorkerSshBridgeIdentity;
  issueValue: unknown;
  issueBodies: Record<string, unknown>[];
  close(): Promise<void>;
}
const fixtures: Fixture[] = [];
afterEach(async () => {
  while (fixtures.length > 0) await fixtures.pop()!.close();
});

async function fixture(expectedToken = TOKEN): Promise<Fixture> {
  const value: Fixture = {
    server: undefined as unknown as Server,
    port: 0,
    identityValue: { ...identity },
    issueValue: {
      state: "ISSUED",
      grant,
      worker_host_key: {
        agent_id: "agent-a", lease_id: "lease-a", epoch: 1,
        host_key_public: worker.publicKey, fingerprint: worker.fingerprint,
        reported_at: NOW,
      },
    },
    issueBodies: [],
    async close() {
      if (!value.server.listening) return;
      await new Promise<void>((resolve, reject) => {
        value.server.close(error => error ? reject(error) : resolve());
        value.server.closeAllConnections();
      });
    },
  };
  value.server = createServer((req, res) => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ state: "UNAVAILABLE", reason: "unauthorized" }));
        return;
      }
      if (req.method === "GET" && req.url === WORKER_SSH_BRIDGE_PATHS.identity) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value.identityValue));
        return;
      }
      if (req.method === "POST" && req.url === WORKER_SSH_BRIDGE_PATHS.issue) {
        let raw = "";
        for await (const chunk of req) raw += String(chunk);
        value.issueBodies.push(JSON.parse(raw));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(value.issueValue));
        return;
      }
      res.writeHead(404).end();
    })().catch(() => res.destroy());
  });
  await new Promise<void>(resolve => value.server.listen(0, "127.0.0.1", resolve));
  const address = value.server.address();
  if (address == null || typeof address === "string") throw new Error("fixture did not bind");
  value.port = address.port;
  fixtures.push(value);
  return value;
}

function client(port: number, token = TOKEN) {
  return createWorkerSshClient({ host: "127.0.0.1", port, token });
}

describe("Worker SSH loopback CP client and profile composition", () => {
  it("requires a complete loopback CP configuration with a protected token", () => {
    expect(parseWorkerSshControlPlaneEnv({})).toEqual({ state: "absent" });
    expect(parseWorkerSshControlPlaneEnv({ ECF_WORKER_SSH_CP_PORT: "12345" }))
      .toMatchObject({ state: "invalid", reason: expect.stringMatching(/TOKEN/) });
    expect(parseWorkerSshControlPlaneEnv({
      ECF_WORKER_SSH_CP_PORT: "12345", ECF_WORKER_SSH_CP_TOKEN: TOKEN,
      ECF_WORKER_SSH_CP_HOST: "0.0.0.0",
    })).toMatchObject({ state: "invalid", reason: expect.stringMatching(/loopback/) });
    expect(parseWorkerSshControlPlaneEnv({
      ECF_WORKER_SSH_CP_PORT: "12345", ECF_WORKER_SSH_CP_TOKEN: TOKEN,
    })).toEqual({
      state: "configured", config: { host: "127.0.0.1", port: 12345, token: TOKEN },
    });
  });

  it("uses the authenticated wire contract and sends only lease_id for issuance", async () => {
    const fix = await fixture();
    const cp = client(fix.port);
    await expect(cp.identity()).resolves.toEqual(identity);
    const issued = await cp.issue("lease-a");
    expect(issued.state).toBe("ISSUED");
    expect(fix.issueBodies).toEqual([{ lease_id: "lease-a" }]);
    expect(JSON.stringify(issued)).not.toContain(TOKEN);
  });

  it("renders an AVAILABLE strict profile only when CP and MCP pin the same identity", async () => {
    const fix = await fixture();
    const port = composeWorkerSshGateway({
      config,
      controlPlane: client(fix.port),
      domain: { effective_tenant: "tenant-a", deployment_id: "deployment-a" },
      now: () => NOW,
    });
    const result = await port.workerSshInfo({ tenant: "tenant-a", leaseId: "lease-a" });
    expect(result.status).toBe("AVAILABLE");
    if (result.status !== "AVAILABLE") return;
    expect(result.grant_id).toBe(grant.grant_id);
    expect(result.target).toMatchObject({
      private_ip: "10.40.0.15", ssh_port: 22,
      host_key_fingerprint: worker.fingerprint, public_ip: false,
    });
    expect(result.client_config.config).toContain("StrictHostKeyChecking yes");
    expect(result.client_config.known_hosts).toContain(gateway.publicKey);
    expect(result.client_config.known_hosts).toContain(worker.publicKey);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE KEY/);
  });

  it("matches a comment-stripped bridge identity against an env key carrying an ssh-keygen comment", async () => {
    // The CP bridge renders the gateway host key CANONICALLY (`type base64`,
    // comment stripped — worker-ssh-bridge.ts); the operator env value may
    // carry an ssh-keygen comment ("root@cell"). The identity comparison must
    // use the same canonical rendering (R9 physical E3 finding #6: every
    // worker_ssh_info returned UNAVAILABLE identity-mismatch when the env key
    // carried a comment).
    const fix = await fixture();
    const port = composeWorkerSshGateway({
      config: { ...config, gatewayHostPublicKey: `${gateway.publicKey} root@cell` },
      controlPlane: client(fix.port),
      domain: { effective_tenant: "tenant-a", deployment_id: "deployment-a" },
      now: () => NOW,
    });
    const result = await port.workerSshInfo({ tenant: "tenant-a", leaseId: "lease-a" });
    expect(result.status).toBe("AVAILABLE");
  });

  it("fails closed on Gateway id, host key, client key, tenant or deployment mismatch before issuance", async () => {
    const fix = await fixture();
    const mutations: Array<Partial<WorkerSshBridgeIdentity>> = [
      { gateway_id: "gateway-other" },
      { gateway_key_fingerprint: key(9).fingerprint },
      { client_gateway_key_fingerprint: key(10).fingerprint },
      { effective_tenant: "tenant-other" },
      { deployment_id: "deployment-other" },
    ];
    for (const mutation of mutations) {
      fix.identityValue = { ...identity, ...mutation };
      const port = composeWorkerSshGateway({
        config,
        controlPlane: client(fix.port),
        domain: { effective_tenant: "tenant-a", deployment_id: "deployment-a" },
        now: () => NOW,
      });
      const result = await port.workerSshInfo({ tenant: "tenant-a", leaseId: "lease-a" });
      expect(result).toMatchObject({ status: "UNAVAILABLE", reason: expect.any(String) });
    }
    expect(fix.issueBodies).toEqual([]);
  });

  it("returns typed UNAVAILABLE for wrong authentication and malformed grant responses", async () => {
    const fix = await fixture();
    await expect(client(fix.port, "x".repeat(48)).identity()).resolves.toMatchObject({
      state: "UNAVAILABLE",
    });
    fix.issueValue = { state: "ISSUED", grant: { ...grant, target_ssh_port: 2022 }, worker_host_key: {} };
    await expect(client(fix.port).issue("lease-a")).resolves.toMatchObject({
      state: "UNAVAILABLE", reason: expect.stringMatching(/invalid/),
    });
    fix.issueValue = { state: "ISSUED", grant, worker_host_key: {
      agent_id: "agent-other", lease_id: "lease-a", epoch: 1,
      host_key_public: worker.publicKey, fingerprint: worker.fingerprint, reported_at: NOW,
    } };
    await expect(client(fix.port).issue("lease-a")).resolves.toMatchObject({
      state: "UNAVAILABLE",
    });
  });
});

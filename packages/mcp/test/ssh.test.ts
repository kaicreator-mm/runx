/**
 * M05 worker_ssh_info MCP tool — protocol adapter tests.
 * Deterministic port fakes only; no CP, no Gateway, no SSH.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createWorkerSshTools, type WorkerSshInfoPort, type WorkerSshInfoResult } from "../src/index.ts";

const TENANT = "tenant-mcp-ssh";

function availableResult() {
  return {
    status: "AVAILABLE" as const,
    lease_id: "lease-m05-1",
    grant_id: "ssh-grant-1",
    expires_at: "2026-11-07T10:05:00.000Z",
    gateway: {
      id: "gw-1",
      hostname: "gw.example.internal",
      port: 22,
      username: "ecf-gw",
      host_key_fingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      host_public_key: "ssh-ed25519 AAAA",
    },
    target: {
      lease_id: "lease-m05-1",
      private_ip: "10.0.0.5",
      ssh_port: 22 as const,
      host_key_fingerprint: "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      host_public_key: "ssh-ed25519 CCCC",
      public_ip: false as const,
    },
    client_config: {
      config: "Host runx-instance-lease-m05-1\n  ProxyJump runx-gw-gw-1\n",
      known_hosts: "runx-gw-gw-1 ssh-ed25519 AAAA\n",
      ssh_host: "runx-instance-lease-m05-1",
    },
  };
}

function toolByName(tools: ReturnType<typeof createWorkerSshTools>, name: string) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`missing MCP tool: ${name}`);
  return tool;
}

describe("M05 worker_ssh_info MCP tool", () => {
  it("exposes one worker_ssh_info tool and maps AVAILABLE fully", async () => {
    const ssh: WorkerSshInfoPort = {
      workerSshInfo: vi.fn(async () => availableResult()),
    };
    const tools = createWorkerSshTools(ssh, TENANT);
    expect(tools.map((tool) => tool.name)).toEqual(["worker_ssh_info"]);
    const result = await toolByName(tools, "worker_ssh_info").run({ lease_id: "lease-m05-1" });
    expect(ssh.workerSshInfo).toHaveBeenCalledWith({ tenant: TENANT, leaseId: "lease-m05-1" });
    const parsed = z.object(toolByName(tools, "worker_ssh_info").outputSchema).safeParse(result);
    expect(parsed.success).toBe(true);
    expect(result).toMatchObject({
      status: "AVAILABLE",
      lease_id: "lease-m05-1",
      grant_id: "ssh-grant-1",
      reason: null,
      client_config: { ssh_host: "runx-instance-lease-m05-1" },
    });
    // The rendered artifact never contains private key material.
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE KEY|identity\s*:\s*secrets/i);
  });

  it("maps typed DENIED and UNAVAILABLE without leaking target facts", async () => {
    const denied: WorkerSshInfoPort = {
      workerSshInfo: vi.fn(async (): Promise<WorkerSshInfoResult> => ({ status: "DENIED", reason: "stale worker lease" })),
    };
    const deniedResult = await toolByName(createWorkerSshTools(denied, TENANT), "worker_ssh_info")
      .run({ lease_id: "lease-x" });
    expect(deniedResult).toMatchObject({
      status: "DENIED", reason: "stale worker lease", gateway: null, target: null, client_config: null,
    });
    const unavailable: WorkerSshInfoPort = {
      workerSshInfo: vi.fn(async (): Promise<WorkerSshInfoResult> => ({
        status: "UNAVAILABLE",
        reason: "operator Worker SSH Gateway configuration is absent (ECF_SSH_GATEWAY_* environment not set)",
      })),
    };
    const unavailableResult = await toolByName(createWorkerSshTools(unavailable, TENANT), "worker_ssh_info")
      .run({ lease_id: "lease-x" });
    expect(unavailableResult).toMatchObject({ status: "UNAVAILABLE", target: null });
  });

  it("rejects caller authority: tenant, gateway identity, target address, epoch and key material", () => {
    const ssh: WorkerSshInfoPort = {
      workerSshInfo: vi.fn(async () => availableResult()),
    };
    const schema = z.object(toolByName(createWorkerSshTools(ssh, TENANT), "worker_ssh_info").inputSchema);
    expect(schema.safeParse({ lease_id: "lease-1" }).success).toBe(true);
    for (const authority of [
      { tenant: "tenant-attacker" },
      { deployment_id: "deployment-attacker" },
      { target_ip: "10.0.0.6" },
      { ip: "10.0.0.6" },
      { port: 2222 },
      { epoch: 2 },
      { gateway_id: "attacker-gw" },
      { gateway_host: "attacker.example" },
      { gateway_host_key: "ssh-ed25519 AAAA" },
      { ssh_private_key: "-----BEGIN OPENSSH PRIVATE KEY-----" },
      { private_key: "-----BEGIN OPENSSH PRIVATE KEY-----" },
      { ssh_public_key: "ssh-ed25519 AAAA" },
      { identity_file: "~/.ssh/id_attacker" },
      { known_hosts: "attacker" },
      { grant_id: "attacker-grant" },
    ]) {
      expect(schema.safeParse({ lease_id: "lease-1", ...authority }).success).toBe(false);
    }
  });

  it("fails closed when no trusted tenant is composed", () => {
    const ssh: WorkerSshInfoPort = {
      workerSshInfo: vi.fn(async () => availableResult()),
    };
    expect(() => createWorkerSshTools(ssh, "   ")).toThrow(/trusted effective tenant/i);
  });
});

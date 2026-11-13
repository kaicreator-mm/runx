import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createWorkerOperationTools,
  type WorkerOperationsPort,
  type WorkerSnapshot,
} from "../src/index.ts";

const TENANT = "tenant-mcp-worker";

const worker: WorkerSnapshot = {
  lease_id: "lease-mcp-1",
  state: "Acquiring",
  certainty: "UNKNOWN",
  readiness: null,
  epoch: 1,
  provider: "aliyun",
  resource_class: "elastic",
  resource_id: null,
  region: "cn-home",
  zone: "cn-home-a",
  expires_at: "2026-11-07T20:00:00Z",
  interruptible: true,
  offer_id: "offer-mcp-1",
  node_image_revision_id: "ni-mcp-1",
  cell_id: "cell-mcp-1",
  cell_config_revision: "a".repeat(64),
  created_at: "2026-11-07T19:00:00Z",
  updated_at: "2026-11-07T19:00:00Z",
};

function toolByName(tools: ReturnType<typeof createWorkerOperationTools>, name: string) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`missing MCP tool: ${name}`);
  return tool;
}

describe("M04 worker MCP tools", () => {
  it("exposes create/status/list/release over a tenant-bound operations port", async () => {
    const operations: WorkerOperationsPort = {
      createWorker: vi.fn(async () => ({ kind: "created" as const, worker })),
      statusWorker: vi.fn(() => worker),
      listWorkers: vi.fn(() => ({ items: [worker], next_cursor: "next-page", has_more: true })),
      releaseWorker: vi.fn(async () => ({
        found: true,
        released: false,
        already_released: false,
        certainty: "UNKNOWN" as const,
        state: "Acquiring" as const,
      })),
    };
    const tools = createWorkerOperationTools(operations, TENANT);
    expect(tools.map((tool) => tool.name)).toEqual([
      "worker_create",
      "worker_status",
      "worker_list",
      "worker_release",
    ]);

    const created = await toolByName(tools, "worker_create").run({
      request_key: "request-1",
      max_seconds: 600,
      interruptible: false,
    });
    expect(created).toEqual({ claim: "created", worker });
    expect(z.object(toolByName(tools, "worker_create").outputSchema).safeParse(created).success).toBe(true);
    expect(operations.createWorker).toHaveBeenCalledWith({
      tenant: TENANT,
      requestKey: "request-1",
      maxSeconds: 600,
      interruptible: false,
    });

    const status = await toolByName(tools, "worker_status").run({ lease_id: worker.lease_id });
    expect(status).toEqual({ found: true, worker });
    expect(z.object(toolByName(tools, "worker_status").outputSchema).safeParse(status).success).toBe(true);
    expect(operations.statusWorker).toHaveBeenCalledWith({ tenant: TENANT, leaseId: worker.lease_id });

    const page = await toolByName(tools, "worker_list").run({ limit: 10, cursor: "cursor-1" });
    expect(page).toEqual({ workers: [worker], next_cursor: "next-page", has_more: true });
    expect(z.object(toolByName(tools, "worker_list").outputSchema).safeParse(page).success).toBe(true);
    expect(operations.listWorkers).toHaveBeenCalledWith({
      tenant: TENANT,
      limit: 10,
      cursor: "cursor-1",
    });

    const released = await toolByName(tools, "worker_release").run({ lease_id: worker.lease_id });
    expect(released).toEqual({
      found: true,
      released: false,
      already_released: false,
      certainty: "UNKNOWN",
      state: "Acquiring",
    });
    expect(z.object(toolByName(tools, "worker_release").outputSchema).safeParse(released).success).toBe(true);
    expect(operations.releaseWorker).toHaveBeenCalledWith({ tenant: TENANT, leaseId: worker.lease_id });
  });

  it("rejects caller-supplied tenant, identity-assertion, provider, Cell, image, credentials and launch-plan authority", () => {
    const tools = createWorkerOperationTools({
      createWorker: vi.fn(async () => ({ kind: "created" as const, worker })),
      statusWorker: vi.fn(() => worker),
      listWorkers: vi.fn(() => ({ items: [], next_cursor: null, has_more: false })),
      releaseWorker: vi.fn(async () => ({
        found: false,
        released: false,
        already_released: false,
        certainty: "KNOWN" as const,
        state: null,
      })),
    }, TENANT);
    const createSchema = z.object(toolByName(tools, "worker_create").inputSchema);
    const statusSchema = z.object(toolByName(tools, "worker_status").inputSchema);
    const listSchema = z.object(toolByName(tools, "worker_list").inputSchema);
    const releaseSchema = z.object(toolByName(tools, "worker_release").inputSchema);

    expect(createSchema.safeParse({ request_key: "r1", max_seconds: 600 }).success).toBe(true);
    for (const authority of [
      { tenant: "tenant-attacker" },
      { authenticated_principal_tenant: "tenant-attacker" },
      { authenticatedPrincipalTenant: "tenant-attacker" },
      { signed_assertion_tenant: "tenant-attacker" },
      { signedAssertionTenant: "tenant-attacker" },
      { provider: "attacker-cloud" },
      { region: "attacker-region" },
      { cell_id: "attacker-cell" },
      { image_ref: "attacker-image" },
      { required_capabilities: ["root"] },
      { credentials: { access_key_id: "secret" } },
      { worker_launch_plan: { backend: "attacker" } },
    ]) {
      expect(createSchema.safeParse({ request_key: "r1", max_seconds: 600, ...authority }).success).toBe(false);
      expect(statusSchema.safeParse({ lease_id: worker.lease_id, ...authority }).success).toBe(false);
      expect(listSchema.safeParse({ limit: 10, ...authority }).success).toBe(false);
      expect(releaseSchema.safeParse({ lease_id: worker.lease_id, ...authority }).success).toBe(false);
    }
  });

  it("selects only a CP-verified image build request key; raw authority inputs remain rejected", async () => {
    const operations: WorkerOperationsPort = {
      createWorker: vi.fn(async () => ({ kind: "created" as const, worker })),
      statusWorker: vi.fn(() => worker),
      listWorkers: vi.fn(() => ({ items: [], next_cursor: null, has_more: false })),
      releaseWorker: vi.fn(async () => ({ found: false, released: false, already_released: false, certainty: "KNOWN" as const, state: null })),
    };
    const tools = createWorkerOperationTools(operations, TENANT);
    const create = toolByName(tools, "worker_create");
    const schema = z.object(create.inputSchema);
    expect(schema.safeParse({ request_key: "w1", max_seconds: 600, image_build_request_key: "image-r1" }).success).toBe(true);
    for (const invalid of [
      { image_revision: "arbitrary" }, { node_image_revision_id: "arbitrary" },
      { image_ref: "attacker:latest" }, { provider: "attacker" }, { region: "foreign" },
    ]) {
      expect(schema.safeParse({ request_key: "w1", max_seconds: 600, ...invalid }).success).toBe(false);
    }
    expect(z.object(toolByName(tools, "worker_status").inputSchema).safeParse({
      lease_id: worker.lease_id, image_build_request_key: "image-r1",
    }).success).toBe(false);
    await create.run({ request_key: "w1", max_seconds: 600, image_build_request_key: "image-r1" });
    expect(operations.createWorker).toHaveBeenCalledWith({
      tenant: TENANT, requestKey: "w1", maxSeconds: 600, imageBuildRequestKey: "image-r1",
    });
  });

  it("M05: forwards an optional public ssh key but rejects private-key-shaped arguments", async () => {
    const operations: WorkerOperationsPort = {
      createWorker: vi.fn(async () => ({ kind: "created" as const, worker })),
      statusWorker: vi.fn(() => worker),
      listWorkers: vi.fn(() => ({ items: [], next_cursor: null, has_more: false })),
      releaseWorker: vi.fn(async () => ({
        found: false, released: false, already_released: false, certainty: "KNOWN" as const, state: null,
      })),
    };
    const tools = createWorkerOperationTools(operations, TENANT);
    const createTool = toolByName(tools, "worker_create");
    await createTool.run({
      request_key: "r-m05",
      max_seconds: 600,
      ssh_public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI",
    });
    expect(operations.createWorker).toHaveBeenCalledWith({
      tenant: TENANT,
      requestKey: "r-m05",
      maxSeconds: 600,
      sshPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI",
    });
    const createSchema = z.object(createTool.inputSchema);
    // Private-key material and any other SSH secret shape are rejected at the
    // protocol gate — never stripped, never forwarded.
    for (const bad of [
      { ssh_private_key: "-----BEGIN OPENSSH PRIVATE KEY-----" },
      { sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----" },
      { private_key: "-----BEGIN OPENSSH PRIVATE KEY-----" },
      { privateKey: "-----BEGIN OPENSSH PRIVATE KEY-----" },
    ]) {
      expect(createSchema.safeParse({ request_key: "r", max_seconds: 600, ...bad }).success).toBe(false);
    }
  });

  it("fails closed when no trusted tenant is composed", () => {
    const operations: WorkerOperationsPort = {
      createWorker: vi.fn(async () => ({ kind: "created" as const, worker })),
      statusWorker: vi.fn(() => undefined),
      listWorkers: vi.fn(() => ({ items: [], next_cursor: null, has_more: false })),
      releaseWorker: vi.fn(async () => ({
        found: false,
        released: false,
        already_released: false,
        certainty: "KNOWN" as const,
        state: null,
      })),
    };
    expect(() => createWorkerOperationTools(operations, "  ")).toThrow(/trusted effective tenant/i);
  });
});

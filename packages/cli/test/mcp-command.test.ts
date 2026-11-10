import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTaskOperations, WorkerOperations } from "@ecf/control-plane";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  buildSystem: vi.fn(),
  createImageOperationTools: vi.fn(),
  createWorkerOperationTools: vi.fn(),
  createAgentTaskTools: vi.fn(),
  createWorkerSshTools: vi.fn(),
  startMcpHttpServer: vi.fn(),
}));

vi.mock("../src/config.ts", () => ({ loadConfig: mocks.loadConfig }));
vi.mock("../src/compose.ts", () => ({ buildSystem: mocks.buildSystem }));
vi.mock("@ecf/mcp", () => ({
  createImageOperationTools: mocks.createImageOperationTools,
  createWorkerOperationTools: mocks.createWorkerOperationTools,
  createAgentTaskTools: mocks.createAgentTaskTools,
  createWorkerSshTools: mocks.createWorkerSshTools,
  startMcpHttpServer: mocks.startMcpHttpServer,
}));

import { run } from "../src/commands/mcp.ts";

const TENANT = "tenant-cli-m04";

function tool(name: string) {
  return {
    name,
    description: name,
    inputSchema: {},
    outputSchema: {},
    run: async () => ({}),
  };
}

/** One structurally valid OpenSSH ssh-ed25519 public key line. */
function makeEd25519PublicKeyLine(seed: number): string {
  const point = Buffer.alloc(32, seed);
  const blob = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519", "utf8"),
    Buffer.from([0, 0, 0, 32]),
    point,
  ]);
  return `ssh-ed25519 ${blob.toString("base64")}`;
}

describe("M04 production ecf mcp command wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadConfig.mockReturnValue({ config: {}, source: "test" });
    // Every composition has the same three A03 MCP tools; no cloud I/O.
    mocks.createAgentTaskTools.mockReturnValue([
      tool("agent_task_create"), tool("agent_task_status"), tool("agent_task_result"),
    ]);
  });

  it("constructs WorkerOperations from the one real CP and registers worker tools on the production command", async () => {
    const handle = {
      url: "http://127.0.0.1:43123",
      host: "127.0.0.1",
      port: 43123,
      mcpPath: "/mcp",
      close: vi.fn(async () => undefined),
    };
    const system = {
      cp: {
        config: {
          effectiveTenant: TENANT,
          deployment: "deployment-m04",
          allowOnDemandFallback: false,
          costSettings: {},
        },
        store: {},
        leases: {},
        gateway: {},
        nodeImages: {},
        nodeImageOperations: {},
        v06CommandService: {
          command: vi.fn(async () => ({})),
          query: vi.fn(async () => ({})),
        },
      },
      offerEngine: {},
      dispose: vi.fn(async () => undefined),
    };
    mocks.buildSystem.mockReturnValue(system);
    mocks.createImageOperationTools.mockReturnValue([tool("image_build_create")]);
    mocks.createWorkerOperationTools.mockReturnValue([
      tool("worker_create"), tool("worker_status"), tool("worker_list"), tool("worker_release"),
    ]);
    mocks.createWorkerSshTools.mockReturnValue([tool("worker_ssh_info")]);
    mocks.startMcpHttpServer.mockResolvedValue(handle);

    const signalSource = {
      once: (_signal: "SIGINT" | "SIGTERM", listener: () => void) => listener(),
    };
    const ctx = {
      env: { ECF_MCP_TOKEN: "t".repeat(48) },
      stdout: vi.fn(),
      stderr: vi.fn(),
    };

    await expect(run([], ctx, { signalSource })).resolves.toBe(0);

    expect(mocks.createWorkerOperationTools).toHaveBeenCalledTimes(1);
    const [operations, tenant] = mocks.createWorkerOperationTools.mock.calls[0] as [unknown, string];
    expect(operations).toBeInstanceOf(WorkerOperations);
    expect(tenant).toBe(TENANT);
    expect(mocks.createAgentTaskTools).toHaveBeenCalledTimes(1);
    const [agentService, agentTenant] = mocks.createAgentTaskTools.mock.calls[0] as [unknown, string];
    expect(agentService).toBeInstanceOf(AgentTaskOperations);
    expect(agentTenant).toBe(TENANT);
    // The service consumes the exact worker operations instance created above,
    // never a second lease authority or request-supplied provider/tenant.
    expect((agentService as unknown as { leases: unknown }).leases).toBe(operations);

    const serverOptions = mocks.startMcpHttpServer.mock.calls[0]?.[0] as {
      tools: Array<{ name: string }>;
    };
    expect(serverOptions.tools.map((entry) => entry.name)).toEqual([
      "v06_command",
      "v06_query",
      "image_build_create",
      "worker_create",
      "worker_status",
      "worker_list",
      "worker_release",
      "worker_ssh_info",
      "agent_task_create",
      "agent_task_status",
      "agent_task_result",
    ]);
    expect(system.dispose).toHaveBeenCalledTimes(1);
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it("M05: keeps worker_ssh_info registered and typed-unavailable when the operator Gateway config is absent", async () => {
    const handle = {
      url: "http://127.0.0.1:43124", host: "127.0.0.1", port: 43124, mcpPath: "/mcp",
      close: vi.fn(async () => undefined),
    };
    mocks.buildSystem.mockReturnValue({
      cp: {
        config: { effectiveTenant: TENANT, deployment: "deployment-m05" },
        store: {}, leases: {}, gateway: {}, nodeImages: {}, nodeImageOperations: {},
        v06CommandService: { command: vi.fn(async () => ({})), query: vi.fn(async () => ({})) },
      },
      offerEngine: {},
      dispose: vi.fn(async () => undefined),
    });
    mocks.createImageOperationTools.mockReturnValue([]);
    mocks.createWorkerOperationTools.mockReturnValue([]);
    mocks.createWorkerSshTools.mockReturnValue([tool("worker_ssh_info")]);
    mocks.startMcpHttpServer.mockResolvedValue(handle);
    const stdout = vi.fn();
    await run([], {
      env: { ECF_MCP_TOKEN: "t".repeat(48) },
      stdout,
      stderr: vi.fn(),
    }, { signalSource: { once: (_s, listener) => listener() } });

    expect(mocks.createWorkerSshTools).toHaveBeenCalledTimes(1);
    const [port, tenant] = mocks.createWorkerSshTools.mock.calls[0] as [unknown, string];
    expect(tenant).toBe(TENANT);
    // The composed port is the typed-unavailable one: no config, no grant.
    await expect((port as { workerSshInfo(): Promise<unknown> }).workerSshInfo())
      .resolves.toMatchObject({
        status: "UNAVAILABLE",
        reason: expect.stringMatching(/absent/i),
      });
    expect(stdout).toHaveBeenCalledWith(
      expect.stringContaining("worker_ssh_info: registered, typed-unavailable"),
    );
  });

  it("M05: composes the real Worker SSH gateway when trusted operator env configuration is present", async () => {
    const handle = {
      url: "http://127.0.0.1:43125", host: "127.0.0.1", port: 43125, mcpPath: "/mcp",
      close: vi.fn(async () => undefined),
    };
    mocks.buildSystem.mockReturnValue({
      cp: {
        config: { effectiveTenant: TENANT, deployment: "deployment-m05" },
        store: {}, leases: {}, gateway: {}, nodeImages: {}, nodeImageOperations: {},
        v06CommandService: { command: vi.fn(async () => ({})), query: vi.fn(async () => ({})) },
      },
      offerEngine: {},
      dispose: vi.fn(async () => undefined),
    });
    mocks.createImageOperationTools.mockReturnValue([]);
    mocks.createWorkerOperationTools.mockReturnValue([]);
    mocks.createWorkerSshTools.mockReturnValue([tool("worker_ssh_info")]);
    mocks.startMcpHttpServer.mockResolvedValue(handle);
    const stdout = vi.fn();
    const hostKey = makeEd25519PublicKeyLine(0x81);
    const clientKey = makeEd25519PublicKeyLine(0x82);
    await run([], {
      env: {
        ECF_MCP_TOKEN: "t".repeat(48),
        ECF_SSH_GATEWAY_ID: "gw-prod-1",
        ECF_SSH_GATEWAY_HOSTNAME: "gw.example.internal",
        ECF_SSH_GATEWAY_PORT: "22",
        ECF_SSH_GATEWAY_USERNAME: "ecf-gateway",
        ECF_SSH_GATEWAY_HOST_PUBLIC_KEY: hostKey,
        ECF_SSH_CLIENT_GATEWAY_PUBLIC_KEY: clientKey,
        ECF_SSH_GATEWAY_IDENTITY_FILE: "~/.ssh/gw_ed25519",
        ECF_SSH_WORKER_IDENTITY_FILE: "~/.ssh/worker_ed25519",
        ECF_SSH_KNOWN_HOSTS_FILE: "~/.ssh/runx_known_hosts",
        ECF_WORKER_SSH_CP_HOST: "127.0.0.1",
        ECF_WORKER_SSH_CP_PORT: "43125",
        ECF_WORKER_SSH_CP_TOKEN: "c".repeat(48),
      },
      stdout,
      stderr: vi.fn(),
    }, { signalSource: { once: (_s, listener) => listener() } });

    expect(stdout).toHaveBeenCalledWith(
      expect.stringContaining("worker_ssh_info: enabled (heartbeat-serving CP; operator Gateway gw-prod-1)"),
    );
  });

  it("M05 R6: rejects a non-22 gateway port and a non-root worker username as invalid operator configuration", async () => {
    const handle = {
      url: "http://127.0.0.1:43126", host: "127.0.0.1", port: 43126, mcpPath: "/mcp",
      close: vi.fn(async () => undefined),
    };
    mocks.buildSystem.mockReturnValue({
      cp: {
        config: { effectiveTenant: TENANT, deployment: "deployment-m05" },
        store: {}, leases: {}, gateway: {}, nodeImages: {}, nodeImageOperations: {},
        v06CommandService: { command: vi.fn(async () => ({})), query: vi.fn(async () => ({})) },
      },
      offerEngine: {},
      dispose: vi.fn(async () => undefined),
    });
    mocks.createImageOperationTools.mockReturnValue([]);
    mocks.createWorkerOperationTools.mockReturnValue([]);
    mocks.createWorkerSshTools.mockReturnValue([tool("worker_ssh_info")]);
    mocks.startMcpHttpServer.mockResolvedValue(handle);
    const baseEnv: Record<string, string> = {
      ECF_MCP_TOKEN: "t".repeat(48),
      ECF_SSH_GATEWAY_ID: "gw-prod-1",
      ECF_SSH_GATEWAY_HOSTNAME: "gw.example.internal",
      ECF_SSH_GATEWAY_USERNAME: "ecf-gateway",
      ECF_SSH_GATEWAY_HOST_PUBLIC_KEY: makeEd25519PublicKeyLine(0x81),
      ECF_SSH_CLIENT_GATEWAY_PUBLIC_KEY: makeEd25519PublicKeyLine(0x82),
      ECF_SSH_GATEWAY_IDENTITY_FILE: "~/.ssh/gw_ed25519",
      ECF_SSH_WORKER_IDENTITY_FILE: "~/.ssh/worker_ed25519",
      ECF_SSH_KNOWN_HOSTS_FILE: "~/.ssh/runx_known_hosts",
      ECF_WORKER_SSH_CP_HOST: "127.0.0.1",
      ECF_WORKER_SSH_CP_PORT: "43126",
      ECF_WORKER_SSH_CP_TOKEN: "c".repeat(48),
    };
    // Non-22 gateway port: the strict client profile renders the Gateway
    // dial port as 22 only — the configuration is invalid, never composed.
    await run([], {
      env: { ...baseEnv, ECF_SSH_GATEWAY_PORT: "2022" },
      stdout: vi.fn(),
      stderr: vi.fn(),
    }, { signalSource: { once: (_s, listener) => listener() } });
    // Non-root worker username: the bootstrap-v1 contract admits only the
    // root management account — the configuration is invalid, never composed.
    await run([], {
      env: { ...baseEnv, ECF_WORKER_SSH_USERNAME: "ecf-worker" },
      stdout: vi.fn(),
      stderr: vi.fn(),
    }, { signalSource: { once: (_s, listener) => listener() } });

    expect(mocks.createWorkerSshTools).toHaveBeenCalledTimes(2);
    const [portPort] = mocks.createWorkerSshTools.mock.calls[0] as [unknown, string];
    await expect((portPort as { workerSshInfo(): Promise<unknown> }).workerSshInfo())
      .resolves.toMatchObject({
        status: "UNAVAILABLE",
        reason: expect.stringMatching(/invalid: ECF_SSH_GATEWAY_PORT/),
      });
    const [userPort] = mocks.createWorkerSshTools.mock.calls[1] as [unknown, string];
    await expect((userPort as { workerSshInfo(): Promise<unknown> }).workerSshInfo())
      .resolves.toMatchObject({
        status: "UNAVAILABLE",
        reason: expect.stringMatching(/invalid: ECF_WORKER_SSH_USERNAME must be 'root'/),
      });
  });
});

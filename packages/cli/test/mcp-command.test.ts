import { beforeEach, describe, expect, it, vi } from "vitest";
import { WorkerOperations } from "@ecf/control-plane";

const mocks = vi.hoisted(() => ({
  loadConfig: vi.fn(),
  buildSystem: vi.fn(),
  createImageOperationTools: vi.fn(),
  createWorkerOperationTools: vi.fn(),
  startMcpHttpServer: vi.fn(),
}));

vi.mock("../src/config.ts", () => ({ loadConfig: mocks.loadConfig }));
vi.mock("../src/compose.ts", () => ({ buildSystem: mocks.buildSystem }));
vi.mock("@ecf/mcp", () => ({
  createImageOperationTools: mocks.createImageOperationTools,
  createWorkerOperationTools: mocks.createWorkerOperationTools,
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

describe("M04 production ecf mcp command wiring", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadConfig.mockReturnValue({ config: {}, source: "test" });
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
    ]);
    expect(system.dispose).toHaveBeenCalledTimes(1);
    expect(handle.close).toHaveBeenCalledTimes(1);
  });
});

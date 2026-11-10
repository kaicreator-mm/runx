/**
 * ecf mcp -- local operator-owned standard Streamable HTTP /mcp facade.
 *
 * This is a separate executable command (no auto-start in serve/admin).
 * The CP is composed ONCE through the real production buildSystem; no
 * parallel fake store, no direct provider calls from the MCP package.
 */
import { parseArgs } from "node:util";
import { EcfError } from "@ecf/contracts";
import { AgentTaskOperations, WorkerOperations, defaultClock } from "@ecf/control-plane";
import {
  createAgentTaskTools,
  createImageOperationTools,
  createWorkerOperationTools,
  createWorkerSshTools,
  startMcpHttpServer,
} from "@ecf/mcp";
import type { ImageOperationsPort, McpHttpServerHandle, WorkerOperationsPort } from "@ecf/mcp";
import { loadConfig } from "../config.ts";
import { buildSystem } from "../compose.ts";
import { composeM02McpTools } from "../mcp-composition.ts";
import type { M02OperationPorts } from "../mcp-composition.ts";
import type { CommandContext } from "../context.ts";
import {
  composeWorkerSshGateway,
  parseWorkerSshGatewayEnv,
  unavailableWorkerSshGateway,
} from "../worker-ssh-gateway.ts";
import {
  createWorkerSshClient,
  parseWorkerSshControlPlaneEnv,
} from "../worker-ssh-client.ts";

export interface McpSignalSource {
  once(signal: "SIGINT" | "SIGTERM", listener: () => void): void;
}
export interface McpRunOptions {
  readonly signalSource?: McpSignalSource;
  /** Deterministic in-process tests can inspect the real bound server. */
  readonly onReady?: (handle: McpHttpServerHandle) => void;
  /** Only trusted in-process composition may supply M03/M04 operation ports. */
  readonly trustedOperationPorts?: M02OperationPorts;
}

export async function run(
  args: string[],
  ctx: CommandContext,
  options: McpRunOptions = {},
): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: "string" },
      port: { type: "string" },
      dev: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  const rawToken = ctx.env.ECF_MCP_TOKEN;
  if (rawToken == null || !/^[A-Za-z0-9_-]{32,256}$/.test(rawToken)) {
    throw new EcfError("validation", "ECF_MCP_TOKEN must be a protected, high-entropy base64url token (32..256 chars)");
  }
  const port = values.port === undefined ? 0 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new EcfError("validation", "MCP --port must be an integer in 0..65535");
  }

  const { config, source } = loadConfig(values.config, ctx.env);
  // Startup fails closed if the trusted deployment/tenant domain is missing.
  // No CP HTTP listener, provider operation or background scheduling is started.
  const system = buildSystem(config, {
    dev: values.dev,
    env: ctx.env,
    configSource: source,
  });
  let handle: McpHttpServerHandle | null = null;
  try {
    const tenant = system.cp.config.effectiveTenant;
    if (tenant == null || tenant.trim() === "") {
      throw new EcfError("validation", "M03/M04 MCP tools require a configured effective tenant");
    }
    const imageOperations: ImageOperationsPort = system.cp.nodeImageOperations;
    const imageTools = createImageOperationTools(imageOperations, tenant);
    const workerOperations: WorkerOperationsPort = new WorkerOperations({
      store: system.cp.store,
      leases: system.cp.leases,
      offerEngine: system.offerEngine,
      config: system.cp.config,
      nodeImages: system.cp.nodeImages,
      // #830: surface the handler-ACK readiness projection on the SAME
      // WorkerOperations lease authority (null = manifest path disabled).
      ...(system.cp.agentBoot != null ? { agentBoot: system.cp.agentBoot } : {}),
    });
    const workerTools = createWorkerOperationTools(workerOperations, tenant);
    // A03: bind the task journal service to the SAME WorkerOperations lease
    // readback and CP Store used by worker_create/status/release; this adds
    // no provider access, task table or request-selected tenant.
    const agentTaskOperations = new AgentTaskOperations({
      store: system.cp.store,
      clock: defaultClock,
      leases: workerOperations,
    });
    const agentTaskTools = createAgentTaskTools(agentTaskOperations, tenant);
    // M05 Worker SSH: the worker_ssh_info tool is registered by the REAL
    // production ecf mcp composition. Trusted operator Gateway configuration
    // comes only from the CLI environment; absent/invalid config keeps the
    // tool registered but typed-UNAVAILABLE (never a silent partial grant).
    const sshGatewayEnv = parseWorkerSshGatewayEnv(ctx.env);
    const sshControlPlaneEnv = parseWorkerSshControlPlaneEnv(ctx.env);
    const workerSshEnabled = sshGatewayEnv.state === "configured" &&
      sshControlPlaneEnv.state === "configured";
    const workerSshGateway = workerSshEnabled
      ? composeWorkerSshGateway({
          config: sshGatewayEnv.config,
          controlPlane: createWorkerSshClient(sshControlPlaneEnv.config),
          domain: { effective_tenant: tenant, deployment_id: system.cp.config.deployment },
          now: () => new Date().toISOString(),
        })
      : unavailableWorkerSshGateway(
          sshGatewayEnv.state === "absent"
            ? "operator Worker SSH Gateway configuration is absent (ECF_SSH_GATEWAY_* environment not set)"
            : sshGatewayEnv.state === "invalid"
              ? `operator Worker SSH Gateway configuration is invalid: ${sshGatewayEnv.reason}`
              : sshControlPlaneEnv.state === "invalid"
                ? `heartbeat-serving Worker SSH CP configuration is invalid: ${sshControlPlaneEnv.reason}`
                : "heartbeat-serving Worker SSH CP configuration is absent (ECF_WORKER_SSH_CP_* environment not set)",
        );
    const sshTools = createWorkerSshTools(workerSshGateway, tenant);
    const trustedPorts = options.trustedOperationPorts;
    const tools = composeM02McpTools(system.cp, {
      ...(trustedPorts ?? {}),
      imageTools: [...imageTools, ...(trustedPorts?.imageTools ?? [])],
      workerTools: [...workerTools, ...sshTools, ...agentTaskTools, ...(trustedPorts?.workerTools ?? [])],
    });
    handle = await startMcpHttpServer({
      host: "127.0.0.1",
      port,
      token: rawToken,
      tools: tools.tools,
    });
    ctx.stdout(`MCP local operator endpoint: ${handle.url}/mcp`);
    ctx.stdout("  Authentication: ECF_MCP_TOKEN from environment (never printed)");
    ctx.stdout(`  deployment: ${tools.deployment}`);
    ctx.stdout(
      workerSshEnabled
        ? `  worker_ssh_info: enabled (heartbeat-serving CP; operator Gateway ${sshGatewayEnv.config.id})`
        : "  worker_ssh_info: registered, typed-unavailable (operator Gateway/CP configuration absent/invalid)",
    );
    // The CP's owner-verified tenant is fixed at composition. The MCP caller
    // cannot choose or override it in any tool argument.
    options.onReady?.(handle);
    const signals = options.signalSource ?? process;
    await new Promise<void>((resolve) => {
      let stopped = false;
      const stop = (): void => {
        if (stopped) return;
        stopped = true;
        resolve();
      };
      signals.once("SIGINT", stop);
      signals.once("SIGTERM", stop);
    });
  } finally {
    try {
      await handle?.close();
    } finally {
      // Closing the real CP releases handles only; persisted operations and
      // snapshots are owned by its durable Store and are never erased here.
      await system.dispose();
    }
  }
  return 0;
}

/**
 * ecf mcp -- local operator-owned standard Streamable HTTP /mcp facade.
 *
 * This is a separate executable command (no auto-start in serve/admin).
 * The CP is composed ONCE through the real production buildSystem; no
 * parallel fake store, no direct provider calls from the MCP package.
 */
import { parseArgs } from "node:util";
import { EcfError } from "@ecf/contracts";
import { startMcpHttpServer } from "@ecf/mcp";
import type { McpHttpServerHandle } from "@ecf/mcp";
import { loadConfig } from "../config.ts";
import { buildSystem } from "../compose.ts";
import type { M02OperationPorts } from "../mcp-composition.ts";
import { composeMcpFacadeTools } from "../mcp-facade.ts";
import type { CommandContext } from "../context.ts";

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
  let imageBuildRunner: ReturnType<typeof composeMcpFacadeTools>["imageBuildRunner"] | null = null;
  try {
    const tenant = system.cp.config.effectiveTenant;
    if (tenant == null || tenant.trim() === "") {
      throw new EcfError("validation", "M03/M04 MCP tools require a configured effective tenant");
    }
    // #847 P1-C: the tool set comes from the ONE shared facade composition
    // (identical for the standalone command and `ecf serve --mcp-port`).
    const facade = composeMcpFacadeTools(system, ctx.env, tenant, options.trustedOperationPorts ?? null);
    imageBuildRunner = facade.imageBuildRunner;
    const tools = facade.tools;
    const workerSshEnabled = facade.workerSshEnabled;
    handle = await startMcpHttpServer({
      host: "127.0.0.1",
      port,
      token: rawToken,
      tools: tools.tools,
    });
    imageBuildRunner.start();
    ctx.stdout(`MCP local operator endpoint: ${handle.url}/mcp`);
    ctx.stdout("  Authentication: ECF_MCP_TOKEN from environment (never printed)");
    ctx.stdout(`  deployment: ${tools.deployment}`);
    ctx.stdout(`  worker_ssh_info: ${facade.workerSshStatus}`);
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
    imageBuildRunner?.stop();
    try {
      facadeRunner?.stop();
      await handle?.close();
    } finally {
      // Closing the real CP releases handles only; persisted operations and
      // snapshots are owned by its durable Store and are never erased here.
      await system.dispose();
    }
  }
  return 0;
}

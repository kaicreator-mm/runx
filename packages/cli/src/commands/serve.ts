/**
 * `ecf serve [--dev] [--config f] [--host h] [--port p]`
 *
 * Composition root at work (§21 M6): buildSystem → listen → start background
 * loops → print endpoints → graceful stop on SIGINT/SIGTERM.
 */
import { parseArgs } from "node:util";
import type { AddressInfo } from "node:net";
import { loadConfig } from "../config.ts";
import { buildSystem } from "../compose.ts";
import { resolveV06OperatorBootstrap } from "../v06-operator-loopback-env.ts";
import type { CommandContext } from "../context.ts";

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      dev: { type: "boolean", default: false },
      config: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
    },
    allowPositionals: false,
  });

  const overrides: Record<string, unknown> = {};
  const listen: Record<string, unknown> = {};
  if (values.host) listen.host = values.host;
  if (values.port !== undefined) {
    const port = Number(values.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      ctx.stderr(`invalid --port: ${values.port}`);
      return 2;
    }
    listen.port = port;
  }
  if (Object.keys(listen).length > 0) overrides.listen = listen;

  const { config, warnings, source } = loadConfig(values.config, ctx.env, overrides);
  for (const w of warnings) ctx.stderr(`[ecf] warning: ${w}`);

  // No ingress starts on normal serve. Only complete operator-owned env
  // metadata enables the private loopback adapter, never a public Worker bind.
  const operatorIngress = resolveV06OperatorBootstrap(config, ctx.env);
  const system = buildSystem(config, {
    ...(operatorIngress == null ? {} : { v06OperatorLoopback: operatorIngress.binding }),
    dev: values.dev,
    env: ctx.env,
    configSource: source,
    warn: (msg) => ctx.stderr(`[ecf] warning: ${msg}`),
  });

  try {
    await system.cp.api.listen({ host: config.listen.host, port: config.listen.port });
    if (operatorIngress != null) {
      if (system.cp.v06OperatorIngress == null) {
        throw new Error("operator ingress unavailable in unqualified CP deployment");
      }
      await system.cp.v06OperatorIngress.listenLoopback(operatorIngress.port);
    }
    system.cp.start();
  } catch (err) {
    await system.cp.close();
    throw err;
  }

  const addr = system.cp.api.server.address();
  const actualPort = typeof addr === "object" && addr !== null ? (addr as AddressInfo).port : config.listen.port;
  const displayHost = config.listen.host === "0.0.0.0" ? "127.0.0.1" : config.listen.host;
  const url = `http://${displayHost}:${actualPort}`;

  ctx.stdout(`ECF control plane listening on ${url}`);
  if (operatorIngress != null) {
    ctx.stdout(`  operator ingress: loopback 127.0.0.1:${operatorIngress.port} (external TLS/tunnel NOT verified)`);
  }
  ctx.stdout(`  deployment:   ${config.deployment}${values.dev ? "  (dev mode)" : ""}`);
  ctx.stdout(`  home region:  ${config.homeRegion}`);
  ctx.stdout(`  config file:  ${source ?? "(none — defaults + env)"}`);
  ctx.stdout(`  db:           ${config.dbPath}`);
  ctx.stdout(`  storage:      ${config.storage.scheme}${config.storage.scheme === "fs" ? ` (${config.storage.root})` : ""}`);
  ctx.stdout(`  providers:    ${system.providers.map((p) => p.name).join(", ") || "(none)"}`);
  ctx.stdout(`  admin token:  ${config.adminToken ? "required (Bearer)" : "not set (open API)"}`);
  ctx.stdout(`  endpoints:    GET ${url}/v1/health · POST ${url}/v1/jobs · GET ${url}/v1/leases · GET ${url}/v1/pool/nodes`);
  ctx.stdout("Press Ctrl+C to stop.");

  await new Promise<void>((resolve) => {
    let closing = false;
    const onSignal = (signal: string): void => {
      if (closing) return;
      closing = true;
      ctx.stderr(`[ecf] ${signal} received — shutting down`);
      system.cp.stop();
      void system.cp.close().then(
        () => resolve(),
        (err: unknown) => {
          ctx.stderr(`[ecf] error during close: ${err instanceof Error ? err.message : String(err)}`);
          resolve();
        },
      );
    };
    process.once("SIGINT", () => onSignal("SIGINT"));
    process.once("SIGTERM", () => onSignal("SIGTERM"));
  });
  return 0;
}

/**
 * `ecf serve [--dev] [--config f] [--host h] [--port p]`
 *
 * Composition root at work (§21 M6): buildSystem → listen → start background
 * loops → print endpoints → graceful stop on SIGINT/SIGTERM.
 */
import { parseArgs } from "node:util";
import type { AddressInfo } from "node:net";
import { EcfError, parseSshEd25519PublicKey } from "@ecf/contracts";
import { loadConfig } from "../config.ts";
import { buildSystem, controlPlaneConfig } from "../compose.ts";
import type { BuildSystemOptions } from "../compose.ts";
import { resolveV06OperatorExposureProfile } from "../v06-operator-exposure-profile.ts";
import { resolveV06OperatorBootstrap } from "../v06-operator-loopback-env.ts";
import type { CommandContext } from "../context.ts";
import { parseWorkerSshGatewayEnv } from "../worker-ssh-gateway.ts";
import { parseWorkerSshControlPlaneEnv } from "../worker-ssh-client.ts";

/**
 * T07 trusted operator-only SSH composition: the ONLY way `ecf serve` can
 * enable dedicated SSH session admission. The CLI entry never passes this —
 * ordinary 2-arg serve stays SSH-disabled with no public endpoint. An
 * operator composition root (or a test) supplies the trusted CP Gateway
 * capability together with the privileged OS session ports; it is typed as
 * the existing trusted BuildSystemOptions subset and is never sourced from
 * ecf.config.json, env JSON or client input.
 */
export interface ServeTrustedSshComposition {
  v06SshGateway: NonNullable<BuildSystemOptions["v06SshGateway"]>;
  v06SshSessions: NonNullable<BuildSystemOptions["v06SshSessions"]>;
}
/** Shutdown signal seam; production waits on the real process signals,
 * tests inject a synthetic source so the real run lifecycle can be driven
 * without signalling the test worker itself. */
export interface ServeSignalSource {
  once(event: "SIGINT" | "SIGTERM", listener: () => void): void;
}
export interface ServeRunOptions {
  trustedSsh?: ServeTrustedSshComposition;
  signalSource?: ServeSignalSource;
}

export async function run(args: string[], ctx: CommandContext,
                          options: ServeRunOptions = {}): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      dev: { type: "boolean", default: false },
      config: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      "operator-exposure-profile": { type: "string" },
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
  const configDomain = controlPlaneConfig(config, source ?? null);
  const tenant = configDomain["effectiveTenant"];
  const operatorExposure = resolveV06OperatorExposureProfile({
    file: values["operator-exposure-profile"],
    config, bootstrap: operatorIngress,
    pinned: typeof tenant === "string"
      ? { effective_tenant: tenant, deployment_id: config.deployment }
      : null,
  });
  const workerGateway = parseWorkerSshGatewayEnv(ctx.env);
  const workerControlPlane = parseWorkerSshControlPlaneEnv(ctx.env);
  const workerConfigured = workerGateway.state !== "absent" || workerControlPlane.state !== "absent";
  if (workerConfigured && (
      workerGateway.state !== "configured" || workerControlPlane.state !== "configured" ||
      options.trustedSsh == null)) {
    const reason = workerGateway.state === "invalid"
      ? workerGateway.reason
      : workerControlPlane.state === "invalid"
        ? workerControlPlane.reason
        : "complete Gateway, loopback CP and trusted session composition is required";
    throw new EcfError("validation", `Worker SSH serve composition is invalid: ${reason}`);
  }
  const workerSshGateway = workerGateway.state === "configured" &&
      workerControlPlane.state === "configured"
    ? {
        gateway: {
          id: workerGateway.config.id,
          host_key_fingerprint: parseSshEd25519PublicKey(
            workerGateway.config.gatewayHostPublicKey,
          )!.fingerprint,
          host_public_key: workerGateway.config.gatewayHostPublicKey,
        },
        clientGatewayPublicKey: workerGateway.config.clientGatewayPublicKey,
        listen: workerControlPlane.config,
      }
    : undefined;
  const system = buildSystem(config, {
    ...(operatorExposure == null ? {} : { v06OperatorExposure: operatorExposure }),
    ...(operatorIngress == null ? {} : { v06OperatorLoopback: operatorIngress.binding }),
    ...(options.trustedSsh == null ? {} : {
      v06SshGateway: options.trustedSsh.v06SshGateway,
      v06SshSessions: options.trustedSsh.v06SshSessions,
    }),
    ...(workerSshGateway == null ? {} : { workerSshGateway }),
    dev: values.dev,
    env: ctx.env,
    configSource: source,
    warn: (msg) => ctx.stderr(`[ecf] warning: ${msg}`),
  });

  let exposureTimer: ReturnType<typeof setInterval> | null = null;
  try {
    await system.cp.api.listen({ host: config.listen.host, port: config.listen.port });
    if (operatorIngress != null) {
      if (system.cp.v06OperatorIngress == null) {
        throw new Error("operator ingress unavailable in unqualified CP deployment");
      }
      await system.cp.v06OperatorIngress.listenLoopback(operatorIngress.port);
    }
    system.cp.start();
    if (system.v06SshSessions != null) {
      // T07 startup barrier: reconcile/terminate orphaned dedicated SSH
      // sessions, prove zero survivors, then open the authorization intake
      // behind the running bounded sweep watchdog. BLOCKED keeps intake
      // closed (fail-closed) while the CP itself keeps serving.
      const sessions = await system.v06SshSessions.start();
      if (sessions.state === "READY") {
        if (system.cp.workerSsh != null) {
          await system.cp.workerSsh.listen();
          const bridge = system.cp.workerSsh.address();
          if (bridge == null) throw new Error("Worker SSH bridge did not bind its loopback listener");
          ctx.stdout(`  worker_ssh_info: heartbeat CP bridge ${bridge.host}:${bridge.port} (token required)`);
        }
        ctx.stdout("  ssh gateway: dedicated session admission open (sweep watchdog armed)");
      } else {
        ctx.stderr(`[ecf] ssh gateway session admission BLOCKED: ${sessions.reason} — intake stays closed`);
      }
    }
    if (operatorExposure != null) {
      // Operator opt-in only: wait for the genuinely READY Service/ENV003
      // live Agent state; pre-admission BLOCKED has zero provider effect.
      // An ambiguous external install is NEVER blindly replayed.
      const deadline = Date.now() + 5 * 60_000;
      let running = false;
      const tick = async () => {
        if (running) return;
        running = true;
        try {
          const result = await system.publishApprovedV06Exposure();
          if (result.state === "HEALTHY") {
            ctx.stdout("[ecf] approved operator Exposure published (not external E3)");
            if (exposureTimer != null) clearInterval(exposureTimer);
            exposureTimer = null;
          } else if (result.state === "AMBIGUOUS" || Date.now() >= deadline) {
            ctx.stderr("[ecf] operator Exposure publication not qualified: " +
              (result.state === "AMBIGUOUS" ? result.reason : "bounded readiness deadline exceeded"));
            if (exposureTimer != null) clearInterval(exposureTimer);
            exposureTimer = null;
          }
        } catch {
          // A thrown uncertain provider effect MUST NOT be replayed.
          ctx.stderr("[ecf] operator Exposure publication outcome unknown; manual reconciliation required");
          if (exposureTimer != null) clearInterval(exposureTimer);
          exposureTimer = null;
        } finally { running = false; }
      };
      exposureTimer = setInterval(() => { void tick(); }, 2_000);
      exposureTimer.unref();
      void tick();
    }
  } catch (err) {
    // Startup failure must not leak a started watchdog/intake: dispose the
    // whole composed system (SSH intake/watchdog stop before CP close), not
    // just the CP listener.
    await system.dispose();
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

  const signals: ServeSignalSource = options.signalSource ?? process;
  const shutdownFailed = await new Promise<boolean>((resolve) => {
    let closing = false;
    const onSignal = (signal: string): void => {
      if (closing) return;
      closing = true;
      ctx.stderr(`[ecf] ${signal} received — shutting down`);
      if (exposureTimer != null) clearInterval(exposureTimer);
      void (async () => {
        // Close the SSH authorization intake and stop the independent
        // watchdog BEFORE the CP, awaited — never fire-and-forget racing
        // cp.stop()/cp.close(): the watchdog stop is acknowledged and
        // receipted before the CP tears down. Shutdown truth propagates:
        // an incomplete/unconfirmed watchdog stop or a failed CP close
        // makes the run exit nonzero (CP cleanup is still attempted).
        let failed = false;
        try {
          const stopResult = await system.v06SshSessions?.stop();
          if (stopResult != null && stopResult.state !== "STOPPED") {
            failed = true;
            ctx.stderr("[ecf] ssh session watchdog stop incomplete: " + stopResult.reason);
          }
        } catch (err) {
          failed = true;
          ctx.stderr(
            `[ecf] ssh session intake stop error: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        system.cp.stop();
        try {
          await system.cp.close();
        } catch (err) {
          failed = true;
          ctx.stderr(`[ecf] error during close: ${err instanceof Error ? err.message : String(err)}`);
        }
        resolve(failed);
      })();
    };
    signals.once("SIGINT", () => onSignal("SIGINT"));
    signals.once("SIGTERM", () => onSignal("SIGTERM"));
  });
  return shutdownFailed ? 1 : 0;
}

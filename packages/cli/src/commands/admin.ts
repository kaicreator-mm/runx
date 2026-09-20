/**
 * `ecf admin` — start the management backend (Web UI + JSON API) against the
 * configured control plane.
 *
 *   ecf admin [--config f] [--host h] [--port p] [--db path]
 *
 * Env: ECF_ADMIN_HOST/PORT/DB/BOOTSTRAP_PASSWORD, ECF_CP_URL, ECF_ADMIN_TOKEN
 * (control-plane admin token), ECF_REPORTS_DIR.
 */
import { parseArgs } from "node:util";
import { createAdminServer } from "@ecf/admin";
import { defaultControlPlaneUrl, loadConfig } from "../config.ts";
import type { CommandContext } from "../context.ts";

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      config: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      db: { type: "string" },
    },
    allowPositionals: false,
  });
  const { config } = loadConfig(values.config, ctx.env);
  const port = values.port ? Number(values.port) : Number(ctx.env.ECF_ADMIN_PORT ?? 8788);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    ctx.stderr(`[ecf] invalid --port: ${values.port}`);
    return 2;
  }
  const { app, store } = createAdminServer({
    host: values.host ?? ctx.env.ECF_ADMIN_HOST ?? "127.0.0.1",
    port,
    dbPath: values.db ?? ctx.env.ECF_ADMIN_DB ?? ".ecf/admin.sqlite",
    controlPlaneUrl: ctx.env.ECF_CP_URL ?? defaultControlPlaneUrl(config),
    controlPlaneAdminToken: ctx.env.ECF_ADMIN_TOKEN ?? config.adminToken ?? "",
    reportsDir: ctx.env.ECF_REPORTS_DIR ?? "verify-reports",
    bootstrapPassword: ctx.env.ECF_ADMIN_BOOTSTRAP_PASSWORD ?? undefined,
  });
  const addr = await app.listen({ host: values.host ?? ctx.env.ECF_ADMIN_HOST ?? "127.0.0.1", port });
  ctx.stdout(`ECF Admin listening on ${addr}`);
  ctx.stdout(`  control plane: ${ctx.env.ECF_CP_URL ?? defaultControlPlaneUrl(config)}`);
  ctx.stdout(`  db: ${values.db ?? ctx.env.ECF_ADMIN_DB ?? ".ecf/admin.sqlite"}`);
  ctx.stdout(`  first boot: admin/<printed once on the login page>, or set ECF_ADMIN_BOOTSTRAP_PASSWORD`);
  await new Promise<void>((resolve) => {
    const shutdown = () => {
      void (async () => {
        await app.close();
        store.close();
        resolve();
      })();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return 0;
}

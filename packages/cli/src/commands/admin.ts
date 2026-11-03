/**
 * `ecf admin` — start the management backend (Web UI + JSON API).
 *
 *   ecf admin [--config f] [--host h] [--port p] [--db path]
 *   ecf admin --dev        embed the control plane (FakeProvider + fs storage)
 *                          and let the UI start/stop local worker agents and run
 *                          the self-test — the whole platform operable from the
 *                          browser, no other command needed.
 *
 * Env: ECF_ADMIN_HOST/PORT/DB/BOOTSTRAP_PASSWORD, ECF_CP_URL, ECF_ADMIN_TOKEN
 * (control-plane admin token), ECF_REPORTS_DIR.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import type { AddressInfo } from "node:net";
import { createAdminServer, AdminStore } from "@ecf/admin";
import type { AdminRuntime } from "@ecf/admin";
import { SqliteStore } from "@ecf/control-plane";
import { defaultControlPlaneUrl, loadConfig } from "../config.ts";
import { resolveEffectiveCell } from "../cell-compose.ts";
import { buildV06AdminProjection } from "../v06-admin-projection.ts";
import { buildSystem, hasAliyunCredentials, hasTencentCredentials } from "../compose.ts";
import type { System } from "../compose.ts";
import { createLocalNodeManager } from "../local-nodes.ts";
import { createCiScaler } from "../ci-scaler.ts";
import { createNodeImageAdmin, createNodeImageJournalPort, httpRegistryClient, localRegistryClient } from "../node-images.ts";
import { createSshAccess } from "../ssh-access.ts";
import { createMarketPoller } from "../market-poller.ts";
import { createWebSsh, createInstanceProbe } from "../web-ssh.ts";
import { SshKeyRegistry, createSshKeyState, parseEnvKeys } from "../ssh-keys.ts";
import { runE2e } from "../e2e.ts";
import type { CommandContext } from "../context.ts";

export async function run(args: string[], ctx: CommandContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      dev: { type: "boolean", default: false },
      config: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      db: { type: "string" },
    },
    allowPositionals: false,
  });
  // --dev: embed the control plane in this process on an ephemeral localhost
  // port, so `ecf admin` alone yields a fully working system in the browser.
  // Elastic providers are REAL clouds when credentials are in env (aliyun/
  // tencent); FakeProvider is only the fallback when neither is available.
  // Fixed-pool nodes + local agents always execute jobs for real.
  const providerOverrides: Record<string, unknown> = {};
  if (values.dev) {
    if (hasAliyunCredentials(ctx.env)) providerOverrides.aliyun = {};
    if (hasTencentCredentials(ctx.env)) providerOverrides.tencent = {};
    if (Object.keys(providerOverrides).length === 0) providerOverrides.fake = true;
  }
  const { config, source } = loadConfig(values.config, ctx.env, values.dev ? { providers: providerOverrides } : {});
  // C05: share the exact Cell profile and revision with the CP/CLI composition.
  // Validate before creating a standalone admin's file-backed admission latch
  // or binding any listener. No second config overlay or secret material here.
  const effectiveCell = resolveEffectiveCell(config);
  const port = values.port ? Number(values.port) : Number(ctx.env.ECF_ADMIN_PORT ?? 8788);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    ctx.stderr(`[ecf] invalid --port: ${values.port}`);
    return 2;
  }

  // S001 fail-closed bootstrap: check BEFORE any listener (including the
  // --dev embedded control plane) binds. Fresh admin DB requires an explicit
  // non-empty ECF_ADMIN_BOOTSTRAP_PASSWORD; the value itself is never echoed.
  const adminDbPath = values.db ?? ctx.env.ECF_ADMIN_DB ?? ".ecf/admin.sqlite";
  const bootstrapPassword = ctx.env.ECF_ADMIN_BOOTSTRAP_PASSWORD ?? undefined;
  {
    const probe = new AdminStore(adminDbPath);
    const fresh = !probe.hasUsers();
    probe.close();
    if (fresh && (bootstrapPassword ?? "").trim() === "") {
      ctx.stderr("[ecf] admin DB has no users and ECF_ADMIN_BOOTSTRAP_PASSWORD is not set;");
      ctx.stderr("[ecf] refusing to start with no bootstrap credential (fail-closed).");
      ctx.stderr("[ecf] set ECF_ADMIN_BOOTSTRAP_PASSWORD=<non-empty secret> and retry — the value is never printed or stored in plaintext.");
      return 2;
    }
  }

  let system: System | null = null;
  // Single-admin-per-deployment admission (see standalone branch below).
  let admissionStore: SqliteStore | null = null;
  const runtime: AdminRuntime = {};
  // Recomputed per request: tenant and live health follow the in-process CP.
  runtime.v06Projection = () => buildV06AdminProjection({
    config, configSource: source ?? null,
    // Standalone admin only composes providers. Its CP was not started and
    // cannot represent the external CP's live ingress health.
    system: values.dev ? system : null,
  });
  let controlPlaneUrl = ctx.env.ECF_CP_URL ?? defaultControlPlaneUrl(config);
  let cpAdminToken = ctx.env.ECF_ADMIN_TOKEN ?? config.adminToken ?? "";
  // Admin-managed SSH keys (lazy closures → providers read them at acquire).
  const keyState = createSshKeyState();
  const keyRegistry = new SshKeyRegistry(new AdminStore(adminDbPath), parseEnvKeys(ctx.env));
  keyState.bind(keyRegistry);
  runtime.sshKeys = keyRegistry;
  if (values.dev) {
    system = buildSystem(config, {
      dev: false,
      env: ctx.env,
      configSource: source,
      warn: (msg) => ctx.stderr(`[ecf] warning: ${msg}`),
      sshKeyState: keyState,
    });
    await system.cp.api.listen({ host: "127.0.0.1", port: 0 });
    system.cp.start();
    const addr = system.cp.api.server.address();
    if (typeof addr !== "object" || addr === null) {
      ctx.stderr("[ecf] embedded control plane did not bind an address");
      return 1;
    }
    controlPlaneUrl = `http://127.0.0.1:${(addr as AddressInfo).port}`;
    cpAdminToken = config.adminToken ?? "";
    runtime.embedded = true;
    runtime.providers = system.providers.map((p) => ({ name: p.name, real: p.name !== "fake" }));
    runtime.localNodes = createLocalNodeManager(system, controlPlaneUrl);
    runtime.nodeImages = createNodeImageAdmin(
      {
        registry: localRegistryClient(system.cp.nodeImages),
        getProvider: (n) => system?.registry.get(n),
        // --dev embeds the actual CP and its durable Store in this process.
        // Standalone Admin intentionally does not bind its inert memory CP.
        operations: createNodeImageJournalPort(
          system.cp.nodeImageOperations,
          system.cp.config.effectiveTenant,
        ),
      },
      (msg) => ctx.stdout(msg),
    );
    runtime.sshAccess = createSshAccess(system);
    runtime.marketPoller = createMarketPoller(system, (msg) => ctx.stdout(msg));
    runtime.webSsh = createWebSsh((n) => system?.registry.get(n), (msg) => ctx.stdout(msg));
    runtime.instanceProbe = createInstanceProbe((n) => system?.registry.get(n));
    runtime.selfTest = async () => {
      const result = await runE2e({ log: (msg) => ctx.stdout(msg) });
      return { pass: result.pass, checks: result.checks };
    };
    ctx.stdout(`[ecf] dev mode: embedded control plane at ${controlPlaneUrl}`);
    ctx.stdout(
      `[ecf]   db: ${config.dbPath} · storage: ${config.storage.root} · providers: ${
        system.providers.map((p) => `${p.name}(${p.name === "fake" ? "simulated elastic" : "real cloud"})`).join(", ") || "none"
      }`,
    );
    if (system.providers.every((p) => p.name === "fake")) {
      ctx.stdout("[ecf]   note: no cloud credentials in env — elastic overflow is SIMULATED (fixed-pool jobs still run for real).");
      ctx.stdout("[ecf]         set ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET or TENCENT_CLOUD_ACCESS_KEY_ID/SECRET for real clouds.");
    }
  } else {
    // Standalone mode (production): the CP runs as its own process, but cloud
    // capabilities (image baking, market polling, web SSH, probes) only need
    // the PROVIDERS — not the live CP. #635: the composed control plane is
    // INERT — never started or listened here, and its store is pinned to an
    // explicit `:memory:` DB — so same-config CP + Admin cannot contend the
    // real single-active file lock, and no second config copy is needed.
    //
    // That moves the one-real-CP-per-deployment boundary OFF this process's
    // back, so single-admin admission moves with it: this process latches the
    // REAL file-backed store class on a deterministic sidecar next to the CP
    // DB path. `serve` holding <db> and this process holding
    // <db>.admin-single-active.sqlite never contend (different files), while
    // a SECOND standalone admin on the same deployment is refused at store
    // admission — before any listener or bootstrap insert (S001/D003, S-T09).
    // The lock dies with the process, so an orderly restart is always
    // admitted; a crashed admin leaves no stale marker to clean up. A
    // `:memory:` deployment DB has no shared store to be single-active
    // about, so no sidecar admission applies there.
    if (config.dbPath !== ":memory:") {
      const admissionPath = `${config.dbPath}.admin-single-active.sqlite`;
      // The sidecar lives beside the CP DB; its directory is otherwise only
      // created inside buildSystem, which runs after this admission.
      mkdirSync(path.dirname(path.resolve(admissionPath)), { recursive: true });
      admissionStore = new SqliteStore(admissionPath);
    }
    system = buildSystem(config, {
      env: ctx.env,
      configSource: source,
      warn: (msg) => ctx.stderr(`[ecf] warning: ${msg}`),
      sshKeyState: keyState,
      inertCpMemoryStore: true,
    });
    if (system.providers.length > 0) {
      runtime.providers = system.providers.map((p) => ({ name: p.name, real: p.name !== "fake" }));
      runtime.nodeImages = createNodeImageAdmin(
        {
          registry: httpRegistryClient(controlPlaneUrl, cpAdminToken),
          getProvider: (n) => system?.registry.get(n),
          // Standalone Admin owns only an inert in-memory CP. Do not route
          // legacy image mutations through that Store or bypass the real CP journal.
          imagePolicy: "v06_qualified",
        },
        (msg) => ctx.stdout(msg),
      );
      // Break-glass SSH stays FAIL-CLOSED in standalone (#635/#646): its
      // durable single-operation authority is the REAL CP's SQLite store
      // (D001) — this process's inert memory store must never become a second
      // BreakGlass authority. Admin routes through the external CP over HTTP
      // would require a CP API amendment outside this task's write set.
      runtime.marketPoller = createMarketPoller(system, (msg) => ctx.stdout(msg));
      runtime.webSsh = createWebSsh((n) => system?.registry.get(n), (msg) => ctx.stdout(msg));
      runtime.instanceProbe = createInstanceProbe((n) => system?.registry.get(n));
      ctx.stdout(`[ecf] cloud capabilities injected (providers: ${system.providers.map((p) => p.name).join(", ")})`);
      ctx.stdout("[ecf]   break-glass SSH is unavailable in standalone mode (durable authority lives in the external CP); it stays available in --dev.");
    }
    ctx.stdout(`[ecf] control plane: ${controlPlaneUrl} (external)`);
  }

  const { app, store } = createAdminServer(
    {
      host: values.host ?? ctx.env.ECF_ADMIN_HOST ?? "127.0.0.1",
      port,
      dbPath: adminDbPath,
      controlPlaneUrl,
      controlPlaneAdminToken: cpAdminToken,
      // WIR001 (API002 Q3-A deferral accepted at API002 bind): the assertion
      // channel secret reaches the admin process through env; absent ⇒ the
      // application routes fail closed with the typed 503 (legacy routes
      // unchanged). Never logged, never echoed.
      applicationAssertionSecret: ctx.env.ECF_APPLICATION_ASSERTION_SECRET ?? undefined,
      applicationAssertionKeyId: ctx.env.ECF_APPLICATION_ASSERTION_KEY_ID ?? undefined,
      // W01: the tenant is pinned by trusted CLI config/embedded CP, NEVER
      // a browser request selector or ECF_TENANT environment override.
      effectiveTenant: system?.cp.config.effectiveTenant ?? undefined,
      reportsDir: ctx.env.ECF_REPORTS_DIR ?? "verify-reports",
      bootstrapPassword,
    },
    runtime,
  );
  const addr = await app.listen({ host: values.host ?? ctx.env.ECF_ADMIN_HOST ?? "127.0.0.1", port });
  // Embedded CI autoscaler (both modes): started/stopped from the admin UI
  // (CI 集成 → 连接配置/扩缩容), config persisted in the admin store.
  runtime.ciScaler = createCiScaler(controlPlaneUrl, cpAdminToken, (msg) => ctx.stdout(msg));
  if (effectiveCell?.configRevision !== system?.effectiveCell?.configRevision) {
    // Fail closed even in the impossible case of accidental process-local
    // config mutation between loadConfig() and buildSystem().
    await app.close();
    store.close();
    admissionStore?.close();
    if (system) {
      system.cp.stop();
      await system.dispose();
    }
    throw new Error("Admin/CP effective Cell revision drift during startup");
  }
  ctx.stdout(`ECF Admin listening on ${addr}`);
  if (effectiveCell) {
    ctx.stdout(`  Cell: ${effectiveCell.profile.cellId} revision=${effectiveCell.configRevision}`);
  }
  ctx.stdout(`  control plane: ${controlPlaneUrl}${values.dev ? " (embedded)" : ""}`);
  ctx.stdout(`  db: ${values.db ?? ctx.env.ECF_ADMIN_DB ?? ".ecf/admin.sqlite"}`);
  ctx.stdout("  auth: first boot requires ECF_ADMIN_BOOTSTRAP_PASSWORD (value never printed; change it in /account)");
  if (values.dev) ctx.stdout("  next: open the UI → Nodes → 启动本机 Agent → Jobs → 提交 Job");
  await new Promise<void>((resolve) => {
    const shutdown = () => {
      void (async () => {
        try {
          for (const n of runtime.localNodes?.list() ?? []) await runtime.localNodes?.stop(n.node_id);
        } catch {
          /* best-effort */
        }
        try {
          await runtime.ciScaler?.stop();
        } catch {
          /* best-effort */
        }
        await app.close();
        store.close();
        // The single-admin admission latch dies here (or with the process).
        admissionStore?.close();
        if (system) {
          system.cp.stop();
          await system.dispose();
        }
        resolve();
      })();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return 0;
}

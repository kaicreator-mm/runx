/**
 * ECF Admin backend — Fastify server: login/session auth, RBAC
 * (admin/operator/viewer), tenant scoping, Admin-Web static shell, successor
 * JSON routes and bounded same-origin compatibility actions. Legacy SSR
 * presentation handlers remain available only when the Admin-Web shell is off.
 *
 * T09 (#612) structural decomposition: this file is now the COMPOSITION ROOT
 * and the preserved public facade only. The former inline regions moved to
 * bounded internal modules without any behavior change:
 *
 * - authentication/session/role/CSRF/effective-tenant policy (single owner):
 *   ./auth-policy.ts — closures minted once per server here and injected into
 *   every registrar (T01 #604 + S01 #275 semantics verbatim).
 * - login/logout + T01 login guard/redirect corrections: ./routes/auth-routes.ts.
 * - pure presentation/data helpers (escaping, cost, timeline, sparkline):
 *   ./views.ts.
 * - domain route registrars (legacy mutation/page handlers, verbatim):
 *   ./routes/{workloads,images,nodes,diagnostics,settings,market,woodpecker,iam,v06}-routes.ts.
 * - neutral leaf types + finite CP ports + composition context:
 *   ./server-context.ts.
 * - CQ05A/B/C read registrars (unchanged): ./routes/read-*.ts.
 *
 * The S01 (#275) RESERVATION over the legacy inline handler ranges is
 * superseded by this split: the moved code keeps its semantics and comments;
 * the facade below owns composition order only.
 *
 * Facade stability: every prior export resolves identically — see the
 * re-export block below and `createAdminServer`'s returned
 * `{ app, store, config, readContext }`.
 */
import Fastify from "fastify";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AdminStore } from "./users.ts";
import { CpClient } from "./cp-client.ts";
import { layout } from "./pages.ts";
import { V06_NAV_KEY } from "./v06-product-page.ts";
import { APPLICATION_ASSERTION_KEY_ID, createApplicationAssertionTransport, registerApplicationApiRoutes } from "./application-api.ts";
import type { ApplicationApiRouteRegistrar } from "./application-api.ts";
import { ADMIN_JFR_API_PATH, createAdminJobFromRevisionFacade } from "./job-from-revision-api.ts";
// CQ05A (#566): public type declarations live in ./server-types.ts (single
// definition site); this facade keeps every legacy re-export identical.
// The Zod runtime schema values stay below with unchanged identity.
import type {
  AdminServerConfig,
  AdminRuntime,
  CiScalerHandle,
  CiScalerStatus,
  InstanceProbeHandle,
  LocalNodeManager,
  LocalNodeStatus,
  MarketHistoryPoint,
  MarketOfferInfo,
  MarketPollerHandle,
  MarketPollerStatus,
  MarketRegionSnapshot,
  NodeImageAdminHandle,
  NodeImageBuild,
  NodeImageRevisionInfo,
  SelfTestCheck,
  SelfTestFn,
  SshAccessControl,
  SshKeyHandle,
  WebSshHandle,
  WebSshSessionInfo,
  WoodpeckerSettings,
} from "./server-types.ts";
export type {
  AdminServerConfig,
  AdminRuntime,
  CiScalerHandle,
  CiScalerStatus,
  InstanceProbeHandle,
  LocalNodeManager,
  LocalNodeStatus,
  MarketHistoryPoint,
  MarketOfferInfo,
  MarketPollerHandle,
  MarketPollerStatus,
  MarketRegionSnapshot,
  NodeImageAdminHandle,
  NodeImageBuild,
  NodeImageRevisionInfo,
  SelfTestCheck,
  SelfTestFn,
  SshAccessControl,
  SshKeyHandle,
  WebSshHandle,
  WebSshSessionInfo,
  WoodpeckerSettings,
} from "./server-types.ts";
// CQ05A (#566): least-authority read-only registrar context (finite bound
// CP reads, server-minted opaque principal, fail-closed ownership).
import { createAdminReadContext } from "./routes/read-context.ts";
import type { AdminReadContext } from "./routes/read-context.ts";
import { createReadJobsHandler, createReadNewJobHandler, createReadJobDetailHandler, createReadLeasesHandler } from "./routes/read-workloads.ts";
import type { WorkloadReadContext } from "./routes/read-workloads.ts";
import { createReadOverviewHandler, createReadSearchHandler } from "./routes/read-overview.ts";
import { createReadNetworkHandler, createReadStorageHandler, createReadReportsHandler, createReadReportFileHandler, createReadAuditHandler, createReadSummaryHandler, createReadConsoleObservationsHandler } from "./routes/read-operations.ts";
import type { OperationsReadPorts } from "./routes/read-operations.ts";
export { AuthorizedReadPrincipal, ReadContextError, createAdminReadContext } from "./routes/read-context.ts";
export type {
  AdminReadCapabilities,
  AdminReadContext,
  AdminReadSource,
  ReadContextErrorCode,
} from "./routes/read-context.ts";

// T09 (#612): extracted internal modules. The facade re-exports keep every
// prior import (including the ones below) resolving identically.
import { registerAuthRoutes } from "./routes/auth-routes.ts";
import { registerV06Route } from "./routes/v06-routes.ts";
import { createUiRouter } from "./ui/menu.ts";
import { environmentUiModule } from "./ui/environment-pages.ts";
import { executionUiModule } from "./ui/execution-pages.ts";
import { workloadCreateUiModule } from "./ui/console-workload-create.ts";
import { registerAdminWebJsonRoutes } from "./routes/admin-web-json.ts";
import { registerAdminWebPoolRoutes } from "./routes/admin-web-pool.ts";
import { registerAdminWebJobDetailRoutes } from "./routes/admin-web-jobs.ts";
import { registerAdminWebImageRoutes } from "./routes/admin-web-images.ts";
import { registerAdminWebSshRoutes } from "./routes/admin-web-ssh.ts";
// SEP04-C (#730): identity/admin JSON boundary for the single Admin-Web UI.
import { registerAdminWebIdentityRoutes } from "./routes/admin-web-identity.ts";
import { registerAdminWebResourceRoutes } from "./api-v2/resources/registrar.ts";
import { registerEnvironmentsV2Routes } from "./api-v2/environments/registrar.ts";
import { registerIntegrationsRoutes } from "./api-v2/integrations/index.ts";
import { registerJobSubmitRoute, registerJobCancelRoute, registerLeaseOperationRoutes } from "./routes/workloads-routes.ts";
import { registerImageRoutes } from "./routes/images-routes.ts";
import { registerNodeRoutes } from "./routes/nodes-routes.ts";
import { registerDiagnosticsRoutes } from "./routes/diagnostics-routes.ts";
import { registerSettingsRoutes } from "./routes/settings-routes.ts";
import { readSubmitDefaults } from "./services/submit-defaults.ts";
import { registerMarketRoutes } from "./routes/market-routes.ts";
import { registerWoodpeckerRoutes } from "./routes/woodpecker-routes.ts";
import { registerIamRoutes } from "./routes/iam-routes.ts";
import { createAdminAuthPolicy, canOperate } from "./auth-policy.ts";
import type { AuthCtx } from "./auth-policy.ts";
import { WoodpeckerSettingsSchema } from "./server-context.ts";
import type { AdminServerContext, JobLike, LeaseLike } from "./server-context.ts";
import { errFlash, cpError, estimatedCost, jobSteps, leaseCost, leaseTenant, activeLeaseSection, leaseFeedUnknown } from "./views.ts";
export { friendlyError } from "./views.ts";
export { WoodpeckerSettingsSchema };
export type { AuthCtx, JobLike, LeaseLike };


const DEFAULT_ADMIN_WEB_DIST_DIR = fileURLToPath(new URL("../../admin-web/dist/", import.meta.url));
const ADMIN_WEB_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
const ADMIN_WEB_STATIC_TYPES: Readonly<Record<string, { file: string; contentType: string }>> = Object.freeze({
  "/main.js": { file: "main.js", contentType: "text/javascript; charset=utf-8" },
  "/api.js": { file: "api.js", contentType: "text/javascript; charset=utf-8" },
  "/form.js": { file: "form.js", contentType: "text/javascript; charset=utf-8" },
  "/environment-projection.js": { file: "environment-projection.js", contentType: "text/javascript; charset=utf-8" },
  "/search.js": { file: "search.js", contentType: "text/javascript; charset=utf-8" },
  "/legacy-route-map.js": { file: "legacy-route-map.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/jobs/create.js": { file: "screens/jobs/create.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/resources/screens.js": { file: "screens/resources/screens.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/environments/mod.js": { file: "screens/environments/mod.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/environments/client/mod.js": { file: "screens/environments/client/mod.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/environments/projection/mod.js": { file: "screens/environments/projection/mod.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/environments/plans/mod.js": { file: "screens/environments/plans/mod.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/environments/pages/mod.js": { file: "screens/environments/pages/mod.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/integrations/mcp.js": { file: "screens/integrations/mcp.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/integrations/reports.js": { file: "screens/integrations/reports.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/integrations/verification.js": { file: "screens/integrations/verification.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/identity/create-user.js": { file: "screens/identity/create-user.js", contentType: "text/javascript; charset=utf-8" },
  "/app.css": { file: "app.css", contentType: "text/css; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
});
const ADMIN_WEB_JSON_COMPATIBILITY_GETS = new Set(["/market", "/nodes", "/selftest"]);

export const AdminServerConfigSchema = z.object({
  host: z.string().default("127.0.0.1"),
  port: z.number().int().min(0).max(65535).default(8788),
  dbPath: z.string().default(".ecf/admin.sqlite"),
  controlPlaneUrl: z.string().default("http://127.0.0.1:8787"),
  controlPlaneAdminToken: z.string().default(""),
  // API002 authenticated application API (bound Q1/Q3): operator-configured
  // shared assertion-channel credential; unset => the application routes fail
  // closed with typed 503 (legacy routes unchanged).
  applicationAssertionSecret: z.string().nullish(),
  applicationAssertionKeyId: z.string().default(APPLICATION_ASSERTION_KEY_ID),
  /** T01 W01: explicit deployment-effective tenant for the successor lane. */
  effectiveTenant: z.string().min(1).nullish(),
  reportsDir: z.string().default("verify-reports"),
  /** Optional operator-owned probe target: missing means UNKNOWN, not healthy. */
  listenerProbeUrl: z.string().url().nullish(),
  /** Trusted host-owned storage root, never selected by a request. */
  storageRoot: z.string().default("/var/lib/ecf/storage"),
  bootstrapPassword: z.string().nullish(),
  autoRefreshSeconds: z.number().int().positive().default(15),
  /**
   * SEP02-03-BASE (#759): explicit opt-in for the successor Admin-Web JSON
   * gateway routes (/api/v2/admin/**). Default false keeps the frozen legacy
   * verb+path inventory byte-identical; the standalone server enables it via
   * ECF_ADMIN_WEB_JSON=1.
   */
  enableAdminWebJsonRoutes: z.boolean().default(false),
  /** Serve the Admin-Web dist from this Fastify origin; requires JSON APIs. */
  enableAdminWebShell: z.boolean().default(false),
  /** Trusted build directory; never derived from a request path. */
  adminWebDistDir: z.string().default(DEFAULT_ADMIN_WEB_DIST_DIR),
  /**
   * SEP04-I: mounts the SEP04-B environments v2 registrar. Lane-owned unit
   * tests self-register it with a mock authority on the app returned by
   * createAdminServer, so this stays OFF here even under the JSON opt-in and
   * is enabled only by the standalone composition (main, ECF_ADMIN_WEB_JSON=1).
   */
  mountEnvironmentsV2Routes: z.boolean().default(false),
});

export function createAdminServer(
  configInput: Partial<AdminServerConfig> = {},
  runtime: AdminRuntime = {},
): {
  app: FastifyInstance;
  store: AdminStore;
  config: AdminServerConfig;
  /** CQ05A (#566): least-authority read-only registrar context (composition-root surface, same trust level as the returned `store`/`app`). */
  readContext: AdminReadContext;
} {
  const config = AdminServerConfigSchema.parse(configInput);
  if (config.enableAdminWebShell && !config.enableAdminWebJsonRoutes) {
    throw new Error("Admin-Web shell requires the successor JSON route set");
  }
  const store = new AdminStore(config.dbPath);
  let bootstrap: { username: string; created: boolean };
  try {
    // S001 fail-closed: fresh DB without an explicit non-empty secret throws
    // here — construction fails, no listener can ever bind.
    bootstrap = store.ensureBootstrapAdmin(config.bootstrapPassword ?? undefined);
  } catch (err) {
    store.close(); // fail closed without leaking the DB handle
    throw err;
  }
  // T09: auth/session/role/CSRF/effective-tenant policy has exactly ONE owner
  // (./auth-policy.ts); its closures are minted here once and injected into
  // every registrar below. Effective-tenant pin (single-tenant Product
  // Amendment §2 ST-SEC01): every principal — session user or Bearer API
  // token, ANY role including admin — is pinned to its own stored tenant as
  // the immutable deployment-effective tenant. Privileged effects authorize
  // the target object AND its current state FIRST; denies are typed and leave
  // zero CP/worker side effects; a CP outage fails closed (never a
  // fake-empty success).
  const policy = createAdminAuthPolicy(store);
  const { requireRole, requireJsonRole, tenantFilter, csrfField, page403, audit } = policy;
  const cp = new CpClient(config.controlPlaneUrl, { adminToken: config.controlPlaneAdminToken });
  // CQ05A (#566): least-authority read-only registrar context over finite
  // bound CP reads — the raw CpClient/AdminStore/runtime and every mutation
  // handle are never injected. Composition-root surface only (alongside
  // `store`/`app`); no route is registered or changed in this leaf.
  const readContext = createAdminReadContext({
    listJobs: (params) => cp.listJobs(params),
    listLeases: (params) => cp.listLeases(params),
    getJob: (id) => cp.getJob(id),
    getJobEvidence: (id) => cp.getJobEvidence(id),
  }, (request, reply, minRole) => {
    // Bound to existing request authentication, tenant pin and CSRF policy.
    const auth = requireRole(minRole)(request, reply);
    return auth === undefined ? undefined : { role: auth.user.role, tenant: auth.user.tenant };
  });
  const app = Fastify({ logger: false, ...(config.enableAdminWebJsonRoutes ? { trustProxy: ["127.0.0.1", "::1", "::ffff:127.0.0.1"] } : {}) });
  if (config.enableAdminWebShell) {
    // The SPA shell owns every browser GET; JSON/API requests and the three
    // bounded legacy JSON compatibility reads still reach their existing
    // authenticated route registrars below.
    app.addHook("onRequest", async (request, reply) => {
      if (request.method !== "GET") return;
      let pathname: string;
      try {
        pathname = new URL(request.url, "http://localhost").pathname;
      } catch {
        return reply.status(400).send({ ok: false, error: { code: "invalid_url" } });
      }
      if (pathname === "/api" || pathname.startsWith("/api/")) return;
      const accept = typeof request.headers.accept === "string" ? request.headers.accept.toLowerCase() : "";
      if (accept.includes("application/json") && ADMIN_WEB_JSON_COMPATIBILITY_GETS.has(pathname)) return;
      const asset = ADMIN_WEB_STATIC_TYPES[pathname];
      const file = asset?.file ?? "index.html";
      try {
        const body = await readFile(join(config.adminWebDistDir, file));
        reply.header("content-type", asset?.contentType ?? "text/html; charset=utf-8");
        reply.header("cache-control", "no-store");
        reply.header("x-content-type-options", "nosniff");
        reply.header("referrer-policy", "same-origin");
        reply.header("content-security-policy", ADMIN_WEB_CSP);
        return reply.send(body);
      } catch {
        return reply.status(503).header("cache-control", "no-store")
          .send({ ok: false, error: { code: "admin_web_build_missing" } });
      }
    });
  }
  // 审计页固定在导航里（pages.ts 的 NAV 为只读共享层，经 extraNav 追加到末尾）。
  const extraNav: { href: string; label: string; key: string }[] = [{ href: "/audit", label: "审计", key: "audit" }];
  if (runtime.selfTest) extraNav.push({ href: "/selftest", label: "自检", key: "selftest" });
  if (runtime.v06Projection) extraNav.push({ href: "/v06", label: "v0.6", key: "v06" });

  // HTML forms post application/x-www-form-urlencoded; Fastify doesn't parse it
  // out of the box (would 415 without this).
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => {
      try {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      } catch (err) {
        done(err as Error, undefined);
      }
    },
  );

  /** Shared SSR renderer over layout + extraNav (composition-owned state). */
  function page(auth: AuthCtx, title: string, active: string, body: string, refresh = false): string {
    return layout(
      { title, user: auth.user, active, autoRefreshSeconds: refresh ? config.autoRefreshSeconds : undefined, extraNav },
      body,
    );
  }

  /** Finite composition context handed to the domain route registrars. */
  const ctx: AdminServerContext = {
    config,
    store,
    runtime,
    cp,
    requireRole,
    requireJsonRole,
    tenantFilter,
    canOperate,
    page,
    page403,
    csrfField,
    audit,
  };

  // In the single-UI composition, do not even register legacy SSR GET handlers.
  // Keep only the three same-origin JSON compatibility reads still consumed by
  // Admin-Web. All /api/** routes and every legacy POST action remain registered.
  const legacyJsonGetPaths = new Set(["/market", "/nodes", "/selftest"]);
  const legacyRouteApp: FastifyInstance = config.enableAdminWebShell
    ? new Proxy(app, {
      get(target, property) {
        if (property === "get") {
          const registerGet = target.get.bind(target) as unknown as (...args: unknown[]) => unknown;
          return (...args: unknown[]) => {
            const routePath = args[0];
            if (typeof routePath !== "string" || routePath.startsWith("/api/") ||
                legacyJsonGetPaths.has(routePath)) return registerGet(...args);
            return target;
          };
        }
        if (property === "route") {
          const registerRoute = target.route.bind(target) as unknown as
            (options: Record<string, unknown>) => unknown;
          return (options: Record<string, unknown>) => {
            const routePath = typeof options.url === "string" ? options.url :
              typeof options.path === "string" ? options.path : "";
            const methods = Array.isArray(options.method) ? options.method : [options.method];
            const hasGet = methods.some((method) => String(method).toUpperCase() === "GET");
            if (!hasGet || routePath.startsWith("/api/") || legacyJsonGetPaths.has(routePath)) {
              return registerRoute(options);
            }
            const remaining = methods.filter((method) => String(method).toUpperCase() !== "GET");
            if (remaining.length === 0) return target;
            return registerRoute({ ...options, method: remaining.length === 1 ? remaining[0] : remaining });
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    })
    : app;

  // ---- composition: registrars in the legacy registration order ---------------
  // Fastify's find-my-way router resolves by method+path specificity, not by
  // registration order; the route-inventory identity test (T09) locks the
  // observable verb/URL/status surface regardless.

  // auth routes (login/logout + T01 guard/redirect corrections)
  registerAuthRoutes(legacyRouteApp, { store, bootstrapCreated: bootstrap.created, enableAdminWebJsonRoutes: config.enableAdminWebJsonRoutes });

  // v0.6 truthful projection (X01)
  registerV06Route(legacyRouteApp, ctx);

  // ---- dashboard -------------------------------------------------------------

  // CQ05B: read overview/search are separately registered at original order,
  // with finite tenant-scoped CP reads and server-owned auth/page renderers.
  const overviewReads = {
    requireViewer: (req: FastifyRequest, reply: FastifyReply) => requireRole("viewer")(req, reply),
    tenantFilter: (auth: AuthCtx) => tenantFilter(auth),
    canOperate: (auth: AuthCtx) => canOperate(auth),
    listJobs: (params?: {tenant?: string}) => cp.listJobs(params),
    listLeases: () => cp.listLeases(),
    listPoolNodes: () => cp.listPoolNodes(),
    cpError: (error: unknown) => cpError(error),
    leaseTenant: (lease: LeaseLike) => leaseTenant(lease),
    activeLeaseSection: (leases: LeaseLike[]) => activeLeaseSection(leases),
    leaseFeedUnknown: () => leaseFeedUnknown(),
    hasWoodpeckerSetting: () => Boolean(store.getSetting("woodpecker")),
    hasLocalNodes: () => Boolean(runtime.localNodes),
    hasNodeImages: () => Boolean(runtime.nodeImages),
    hasSshKeys: () => Boolean(runtime.sshKeys),
    localNodes: () => runtime.localNodes?.list(),
    nodeImages: () => runtime.nodeImages?.revisions(),
    sshKeys: () => runtime.sshKeys?.list(),
    providers: () => runtime.providers ?? [],
    embedded: () => Boolean(runtime.embedded),
    page: (auth: AuthCtx, title: string, active: string, body: string, refresh?: boolean) => page(auth, title, active, body, refresh),
  };
  legacyRouteApp.get("/", createReadOverviewHandler(overviewReads));
  legacyRouteApp.get("/search", createReadSearchHandler(overviewReads));

  // ---- jobs ------------------------------------------------------------------

  const workloadReads: WorkloadReadContext = {
    requireViewer: (req, reply) => requireRole("viewer")(req, reply),
    requireOperator: (req, reply) => requireRole("operator")(req, reply),
    tenantFilter: (auth) => tenantFilter(auth),
    canOperate: (auth) => canOperate(auth),
    page: (auth, title, active, body, refresh) => page(auth, title, active, body, refresh),
    csrfField: (auth) => csrfField(auth),
    cpError: (error) => cpError(error),
    getJob: (id) => cp.getJob(id),
    // T06 F-G02: signature wiring only — pass the bounded pagination params
    // through to the cp-client (bounds/clamps live in cp-client.ts + CP).
    getJobLogs: (id, afterSeq, limit) => cp.getJobLogs(id, afterSeq, limit),
    getJobEvidence: (id) => cp.getJobEvidence(id),
    getJobArtifacts: (id) => cp.getJobArtifacts(id),
    listLeases: () => cp.listLeases(),
    leaseTenant: (lease) => leaseTenant(lease),
    leaseCost: (lease) => leaseCost(lease),
    sshAccessAvailable: () => Boolean(runtime.sshAccess),
    webSshAvailable: () => Boolean(runtime.webSsh),
    sshKeys: () => runtime.sshKeys?.list(),
    providers: () => runtime.providers,
    submitDefaults: () => readSubmitDefaults(store),
    errFlash: (error) => errFlash(error),
    page403: (auth) => page403(auth),
    estimatedCost: (evidence) => estimatedCost(evidence),
    jobSteps: (state) => jobSteps(state),
  };
  // CQ05B: GET /jobs read logic lives in the bounded workloads registrar.
  legacyRouteApp.get("/jobs", createReadJobsHandler(
    { listJobs: (params) => cp.listJobs(params) },
    {
      requireViewer: (req, reply) => requireRole("viewer")(req, reply),
      tenantFilter: (auth) => tenantFilter(auth),
      canOperate: (auth) => canOperate(auth),
    },
    {
      page: (auth, title, active, body, refresh) => page(auth, title, active, body, refresh),
      csrfField: (auth) => csrfField(auth),
      cpError: (error) => cpError(error),
    },
  ));

  // CQ05B: exact GET-only handler relocated; adjacent POST mutations remain server-owned.
  legacyRouteApp.get("/jobs/new", createReadNewJobHandler(workloadReads));

  // legacy POST /jobs (verbatim, registrar-owned; legacy position preserved)
  registerJobSubmitRoute(legacyRouteApp, ctx);

  // CQ05B: exact GET-only handler relocated; adjacent POST mutations remain server-owned.
  legacyRouteApp.get("/jobs/:id", createReadJobDetailHandler(workloadReads));

  // legacy POST /jobs/:id/cancel (verbatim, registrar-owned; legacy position preserved)
  registerJobCancelRoute(legacyRouteApp, ctx);

  // CQ05B: exact GET-only handler relocated; adjacent POST mutations remain server-owned.
  legacyRouteApp.get("/leases", createReadLeasesHandler(workloadReads));

  // legacy lease operations + instance detail (verbatim, registrar-owned)
  registerLeaseOperationRoutes(legacyRouteApp, ctx);

  // images / nodes / diagnostics domains (verbatim, registrar-owned)
  registerImageRoutes(legacyRouteApp, ctx);
  registerNodeRoutes(legacyRouteApp, ctx);
  registerDiagnosticsRoutes(legacyRouteApp, ctx);

  // ---- 网络页（② 出口与链路）------------------------------------------------------

  // CQ05C: bounded operational GET read ports. Each callback reads live server state;
  // no raw CP/Store/runtime or mutation handle escapes to the registrar.
  const operationReads: OperationsReadPorts = {
    requireViewer: (req, reply) => requireRole("viewer")(req, reply),
    requireAdmin: (req, reply) => requireRole("admin")(req, reply),
    tenantFilter: (auth) => tenantFilter(auth),
    cpError: (err) => cpError(err),
    listLeases: () => cp.listLeases(),
    listJobs: (params) => cp.listJobs(params),
    leaseTenant: (lease) => leaseTenant(lease),
    leaseCost: (lease) => leaseCost(lease),
    reportsDir: () => config.reportsDir,
    listenerProbeUrl: () => config.listenerProbeUrl ?? null,
    storageRoot: () => config.storageRoot,
    effectiveTenant: () => config.effectiveTenant ?? null,
    listAudit: () => store.listAudit(),
    page: (auth, title, active, body, refresh) => page(auth, title, active, body, refresh),
  };
  legacyRouteApp.get("/network", createReadNetworkHandler(operationReads));

  // ---- 存储页（⑤）：产物/日志统计 -------------------------------------------------

  legacyRouteApp.get("/storage", createReadStorageHandler(operationReads));

  // settings / market / woodpecker / identity domains (verbatim, registrar-owned)
  registerSettingsRoutes(legacyRouteApp, ctx);
  registerMarketRoutes(legacyRouteApp, ctx);
  registerWoodpeckerRoutes(legacyRouteApp, ctx);
  registerIamRoutes(legacyRouteApp, ctx);

  // ---- verification reports -----------------------------------------------------

  legacyRouteApp.get("/reports", createReadReportsHandler(operationReads));

  legacyRouteApp.get("/reports/:file", createReadReportFileHandler(operationReads));

  // ---- 审计日志 -----------------------------------------------------------------

  legacyRouteApp.get("/audit", createReadAuditHandler(operationReads));

  // ---- JSON API (token/session authed, for integrations + auto-refresh) ----------

  app.get("/api/v1/me", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    return { username: auth.user.username, role: auth.user.role, tenant: auth.user.tenant };
  });

  app.get("/api/v1/summary", createReadSummaryHandler(operationReads));

  // SEP02: JSON-only boundary for the standalone Admin-Web frontend.
  // SEP02-03-BASE (#759) reconciliation: registration is an EXPLICIT opt-in
  // (`enableAdminWebJsonRoutes`, or ECF_ADMIN_WEB_JSON=1 for the standalone
  // server). The default composition keeps the frozen legacy route inventory
  // byte-identical; the successor JSON delta is disclosed by
  // test/admin-web-route-freeze-delta.test.ts. SSR removal occurs only at the
  // SEP05 cutover task.
  if (config.enableAdminWebJsonRoutes) {
    // The frozen market preview route is registered exactly once by
    // registerMarketRoutes(app, ctx) above. Keep this opt-in block limited
    // to the successor JSON API registrars.

    registerAdminWebJsonRoutes(app, ctx);
    registerAdminWebPoolRoutes(app, ctx);
    registerAdminWebJobDetailRoutes(app, ctx);
    registerAdminWebImageRoutes(app, ctx);
    registerAdminWebSshRoutes(app, ctx);
    registerAdminWebIdentityRoutes(app, ctx);
    registerAdminWebResourceRoutes(app, ctx);
    registerIntegrationsRoutes(app, ctx);
  }

  // W01 U02 trusted origin: CP I/O occurs inside authenticated Admin,
  // caller-supplied telemetry provenance labels are never accepted as proof.
  app.get("/api/v1/console/observations", createReadConsoleObservationsHandler(operationReads));
  // ---- API002 authenticated application API (S4 first holder, #127) ---------
  // Additive registration only: the existing legacy routes above are
  // untouched. The application routes resolve principals through the same
  // authFrom/requireRole machinery and carry a signed request-bound assertion
  // to the control-plane application gateway (verified BEFORE domain entry).

  const applicationTransport = createApplicationAssertionTransport({
    baseUrl: config.controlPlaneUrl,
    channel: {
      secret: config.applicationAssertionSecret ?? null,
      keyId: config.applicationAssertionKeyId,
    },
  });
  // SEP04-B: reuse the one signed API002 transport; never mint a second authority.
  if (config.enableAdminWebJsonRoutes && config.mountEnvironmentsV2Routes) {
    registerEnvironmentsV2Routes(app, ctx, { authority: applicationTransport });
  }
  registerApplicationApiRoutes(
    app as unknown as ApplicationApiRouteRegistrar,
    {
      transport: applicationTransport,
      audit: (auth, action, target, detail) => store.addAudit(auth.user.username, action, target, detail),
    },
    {
      requireViewer: requireRole("viewer"),
      requireOperator: requireRole("operator"),
    },
  );

  // W01 successor Admin route: authenticate the ACTUAL stored session or
  // Bearer principal via legacy requireRole BEFORE calling the leaf facade.
  // Reuse its CSRF check, no body/query-supplied tenant, role or identity.
  const jobFromRevisionFacade = createAdminJobFromRevisionFacade({
    effectiveTenant: config.effectiveTenant ?? "",
    controlPlaneUrl: config.controlPlaneUrl,
    channel: {
      secret: config.applicationAssertionSecret ?? null,
      keyId: config.applicationAssertionKeyId,
    },
  });
  app.post(ADMIN_JFR_API_PATH, async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    if (!config.effectiveTenant) {
      return reply.status(503).send({
        ok: false, error: { code: "unavailable", message: "deployment-effective tenant is not configured" },
      });
    }
    const requestPath = req.url.split("?")[0] ?? "";
    const answer = await jobFromRevisionFacade.handle({
      auth,
      method: req.method,
      path: requestPath,
      query: (req.query ?? {}) as Record<string, unknown>,
      body: req.body,
      csrfVerified: auth.via === "token" || (req.body != null &&
        typeof req.body === "object" &&
        (req.body as Record<string, unknown>)["_csrf"] === auth.csrf),
    });
    return reply.status(answer.status).send(answer.body);
  });

  // Transitional SSR UI is retained only for the legacy mode. When the
  // Admin-Web shell is enabled, this entire router is omitted from composition.
  if (!config.enableAdminWebShell) {
    // ---- UX001 Environment Management UI (S4 SECOND holder, #129) -----------
    // Additive registration only, through the shared ui/ seam: the legacy routes
    // and the API002 block above are untouched. UX002 (S4 third holder) later
    // registers with exactly one additional createUiRouter().use(...) call here.
    // Nav: the registered modules' entries append through the EXISTING extraNav
    // plumbing (same mechanism as 审计/自检) so every page — legacy and UI —
    // renders the identical nav; the shared pages.ts NAV_GROUPS stay untouched.
    // Data path (binding Q1-A): every UI read/mutation goes through the real
    // API002 route stack via app.inject with the page request's session cookie
    // (and Authorization) forwarded; forwarded mutations carry the page request's
    // _csrf. UI code never imports domain services or the CP client.
    const uiParseJson = (raw: string | Buffer | null): unknown => {
      if (raw == null) return undefined;
      try {
        return JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
      } catch {
        return undefined;
      }
    };
    const uiRouter = createUiRouter();
    uiRouter.use(environmentUiModule());
    // UX002 (S4 third holder, #130): the ONE additive registration call through
    // the UX001 ui/ seam — execution form, execution view (escaped + bounded
    // output), execution history with diagnostics. Legacy routes, the API002
    // block and the UX001 module above stay untouched.
    uiRouter.use(executionUiModule());
    // W01 is the only production mount of the merged U03 leaf. Keep the
    // legacy /jobs/new and /environments routes unchanged.
    uiRouter.use(workloadCreateUiModule());
    uiRouter.registerAll({
      app,
      page,
      requireRole,
      csrfField,
      api: (auth, pageRequest) => (method, url, body) => {
        const headers: Record<string, string> = { "content-type": "application/json" };
        const cookieHeader = pageRequest.headers.cookie;
        if (typeof cookieHeader === "string" && cookieHeader !== "") headers.cookie = cookieHeader;
        const authorizationHeader = pageRequest.headers.authorization;
        if (typeof authorizationHeader === "string" && authorizationHeader !== "") headers.authorization = authorizationHeader;
        const payload =
          method === "POST" ? JSON.stringify({ ...(body ?? {}), _csrf: auth.via === "session" ? auth.csrf : "" }) : undefined;
        return app
          .inject({ method, url, payload, headers })
          .then((res) => ({ status: res.statusCode, body: uiParseJson(res.body) }));
      },
    });
    for (const link of uiRouter.navLinks()) extraNav.push(link);
  }
  return { app, store, config, readContext };
}

export async function main(): Promise<void> {
  const config = AdminServerConfigSchema.parse({
    host: process.env.ECF_ADMIN_HOST ?? undefined,
    port: process.env.ECF_ADMIN_PORT ? Number(process.env.ECF_ADMIN_PORT) : undefined,
    dbPath: process.env.ECF_ADMIN_DB ?? undefined,
    controlPlaneUrl: process.env.ECF_CP_URL ?? undefined,
    controlPlaneAdminToken: process.env.ECF_ADMIN_TOKEN ?? process.env.ECF_CP_ADMIN_TOKEN ?? undefined,
    applicationAssertionSecret: process.env.ECF_APPLICATION_ASSERTION_SECRET ?? undefined,
    applicationAssertionKeyId: process.env.ECF_APPLICATION_ASSERTION_KEY_ID ?? undefined,
    // Standalone direct server() has no authorized CLI/Store tenant proof:
    // successor writes remain fail-closed unless the operator passes a
    // trusted effectiveTenant through createAdminServer (CLI composition).
    reportsDir: process.env.ECF_REPORTS_DIR ?? undefined,
    bootstrapPassword: process.env.ECF_ADMIN_BOOTSTRAP_PASSWORD ?? undefined,
    // SEP02-03-BASE (#759): successor JSON gateway is an explicit operator
    // opt-in; the default standalone composition stays legacy-frozen.
    enableAdminWebJsonRoutes: process.env.ECF_ADMIN_WEB_JSON === "1" ? true : undefined,
    enableAdminWebShell: process.env.ECF_ADMIN_WEB_JSON === "1" ? true : undefined,
    adminWebDistDir: process.env.ECF_ADMIN_WEB_DIST_DIR ?? undefined,
    mountEnvironmentsV2Routes: process.env.ECF_ADMIN_WEB_JSON === "1" ? true : undefined,
  });
  let app: FastifyInstance;
  let store: AdminStore;
  try {
    ({ app, store } = createAdminServer(config));
  } catch (err) {
    // S001 fail-closed: no listener is bound when bootstrap preconditions fail.
    console.error(`ECF Admin failed to start: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const addr = await app.listen({ host: config.host, port: config.port });
  console.log(`ECF Admin listening on ${addr}`);
  console.log(`  control plane: ${config.controlPlaneUrl}`);
  console.log(`  db: ${config.dbPath}`);
  const shutdown = async () => {
    await app.close();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

const isMain = process.argv[1] != null && import.meta.url.endsWith(process.argv[1].replaceAll("\\", "/"));
if (isMain) {
  void main();
}

/**
 * ECF Admin backend — Fastify server: login/session auth, RBAC
 * (admin/operator/viewer), tenant scoping, server-rendered pages for
 * jobs/leases/pool/woodpecker/users/tokens/verification-reports.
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
import { z } from "zod";
import { AdminStore } from "./users.ts";
import { CpClient } from "./cp-client.ts";
import { layout } from "./pages.ts";
import { V06_NAV_KEY } from "./v06-product-page.ts";
import { APPLICATION_ASSERTION_KEY_ID, createApplicationAssertionTransport, registerApplicationApiRoutes } from "./application-api.ts";
import type { ApplicationApiRouteRegistrar } from "./application-api.ts";
// UX001 Environment Management UI (S4 second holder, #129): shared registration
// seam — later UI packs register through packages/admin/src/ui/ with one
// createUiRouter().use(...) call, never a second inline region here.
import { createUiRouter } from "./ui/menu.ts";
import { environmentUiModule } from "./ui/environment-pages.ts";
// UX002 Execution / History UI (S4 THIRD holder, #130): additive module import
// for the single use() call below (one registration through the UX001 seam).
import { executionUiModule } from "./ui/execution-pages.ts";
import { workloadCreateUiModule } from "./ui/console-workload-create.ts";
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
import { registerAdminWebJsonRoutes } from "./routes/admin-web-json.ts";
import { registerAdminWebPoolRoutes } from "./routes/admin-web-pool.ts";
import { registerAdminWebJobDetailRoutes } from "./routes/admin-web-jobs.ts";
import { registerAdminWebImageRoutes } from "./routes/admin-web-images.ts";
import { registerAdminWebCiRoutes } from "./routes/admin-web-ci.ts";
import { registerAdminWebSshRoutes } from "./routes/admin-web-ssh.ts";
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

  // ---- composition: registrars in the legacy registration order ---------------
  // Fastify's find-my-way router resolves by method+path specificity, not by
  // registration order; the route-inventory identity test (T09) locks the
  // observable verb/URL/status surface regardless.

  // auth routes (login/logout + T01 guard/redirect corrections)
  registerAuthRoutes(app, { store, bootstrapCreated: bootstrap.created, enableAdminWebJsonRoutes: config.enableAdminWebJsonRoutes });

  // v0.6 truthful projection (X01)
  registerV06Route(app, ctx);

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
  app.get("/", createReadOverviewHandler(overviewReads));
  app.get("/search", createReadSearchHandler(overviewReads));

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
  app.get("/jobs", createReadJobsHandler(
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
  app.get("/jobs/new", createReadNewJobHandler(workloadReads));

  // legacy POST /jobs (verbatim, registrar-owned; legacy position preserved)
  registerJobSubmitRoute(app, ctx);

  // CQ05B: exact GET-only handler relocated; adjacent POST mutations remain server-owned.
  app.get("/jobs/:id", createReadJobDetailHandler(workloadReads));

  // legacy POST /jobs/:id/cancel (verbatim, registrar-owned; legacy position preserved)
  registerJobCancelRoute(app, ctx);

  // CQ05B: exact GET-only handler relocated; adjacent POST mutations remain server-owned.
  app.get("/leases", createReadLeasesHandler(workloadReads));

  // legacy lease operations + instance detail (verbatim, registrar-owned)
  registerLeaseOperationRoutes(app, ctx);

  // images / nodes / diagnostics domains (verbatim, registrar-owned)
  registerImageRoutes(app, ctx);
  registerNodeRoutes(app, ctx);
  registerDiagnosticsRoutes(app, ctx);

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
  app.get("/network", createReadNetworkHandler(operationReads));

  // ---- 存储页（⑤）：产物/日志统计 -------------------------------------------------

  app.get("/storage", createReadStorageHandler(operationReads));

  // settings / market / woodpecker / identity domains (verbatim, registrar-owned)
  registerSettingsRoutes(app, ctx);
  registerMarketRoutes(app, ctx);
  registerWoodpeckerRoutes(app, ctx);
  registerIamRoutes(app, ctx);

  // ---- verification reports -----------------------------------------------------

  app.get("/reports", createReadReportsHandler(operationReads));

  app.get("/reports/:file", createReadReportFileHandler(operationReads));

  // ---- 审计日志 -----------------------------------------------------------------

  app.get("/audit", createReadAuditHandler(operationReads));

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
    // SEP01 freezes 98 legacy verb/path entries. The version/v0.6.3 base
    // retains the original 97-entry T09 oracle; restore its one additive
    // market-preview route only in the successor opt-in composition so the
    // default legacy server and its immutable 97-route oracle stay unchanged.
    const marketPreviewRedirect = (body: Record<string, unknown>): string | null => {
      if (body["_form_revision"] !== "market-interval-ui-v2-r1") return null;
      const mode = body["interval_mode"];
      if (mode !== "recommended" && mode !== "custom") return null;
      for (const key of Object.keys(body)) {
        if (!["_csrf", "_form_revision", "interval_mode", "interval_seconds"].includes(key)) return null;
      }
      const raw = body["interval_seconds"];
      const candidate = typeof raw === "string" && /^(?:0|[1-9][0-9]*)$/.test(raw)
        ? Number(raw) : 300;
      const seconds = Number.isSafeInteger(candidate) && candidate >= 30 && candidate <= 86400
        ? candidate : 300;
      return "/market?form_mode=" + mode + "&form_interval=" + seconds;
    };
    // This preview is presentation-only: it never reads or mutates the poller,
    // provider, settings store or control plane. Session CSRF/role policy is
    // still owned by the existing requireRole closure.
    app.post("/market/poller/preview", async (req, reply) => {
      const auth = requireRole("admin")(req, reply);
      if (!auth) return reply;
      const next = marketPreviewRedirect((req.body ?? {}) as Record<string, unknown>);
      if (!next) return reply.redirect("/market?err=" + encodeURIComponent("表单预览无效，请重新选择轮询模式"));
      return reply.redirect(next);
    });

    registerAdminWebJsonRoutes(app, ctx);
    registerAdminWebPoolRoutes(app, ctx);
    registerAdminWebJobDetailRoutes(app, ctx);
    registerAdminWebImageRoutes(app, ctx);
    registerAdminWebCiRoutes(app, ctx);
    registerAdminWebSshRoutes(app, ctx);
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

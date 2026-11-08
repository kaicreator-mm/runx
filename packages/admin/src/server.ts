/**
 * ECF Admin backend — Fastify server: login/session auth, RBAC
 * (admin/operator/viewer), tenant scoping and the SINGLE-UI composition.
 *
 * SEP05 (#732) atomic cutover (R2-preserving repair): the standalone
 * Admin-Web build is the ONLY browser UI. createAdminServer serves the shell
 * for every browser GET/HEAD (root/login/all legacy deep links) and registers
 * exactly the preserved public JSON APIs, the successor /api/v2/admin/**
 * JSON gateway, the bounded market/nodes/selftest JSON compatibility reads
 * and every legacy POST compatibility action with its existing
 * auth/session/RBAC/CSRF/tenant/audit checks. There is no dual mode, no
 * enableAdminWebShell switch and no legacy SSR GET registration: if the
 * Admin-Web build directory is missing, browser GETs fail closed with a
 * typed 503 and JSON APIs keep working. This is the default composition —
 * the real CLI entry (packages/cli) gets the single UI without flags.
 *
 * Preserved composition owners (unchanged behavior):
 * - authentication/session/role/CSRF/effective-tenant policy (single owner):
 *   ./auth-policy.ts — closures minted once per server here and injected
 *   into every registrar (T01 #604 + S01 #275 semantics verbatim).
 * - login/logout + T01 login guard: ./routes/auth-routes.ts.
 * - domain route registrars (legacy POST handlers, verbatim):
 *   ./routes/{workloads,images,nodes,diagnostics,settings,market,woodpecker,iam}-routes.ts.
 * - environment/workload POST compatibility actions: ./ui/compat-post-routes.ts.
 * - neutral leaf types + finite CP ports + composition context:
 *   ./server-context.ts.
 * - CQ05A read-only context: ./routes/read-context.ts.
 *
 * Facade stability: every prior export resolves identically — see the
 * re-export block below and `createAdminServer`'s returned
 * `{ app, store, config, readContext }`.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { AdminStore } from "./users.ts";
import { CpClient } from "./cp-client.ts";
import { APPLICATION_ASSERTION_KEY_ID, createApplicationAssertionTransport, registerApplicationApiRoutes } from "./application-api.ts";
import type { ApplicationApiRouteRegistrar } from "./application-api.ts";
import { ADMIN_JFR_API_PATH, createAdminJobFromRevisionFacade } from "./job-from-revision-api.ts";
import { registerEnvironmentCompatPostRoutes } from "./ui/compat-post-routes.ts";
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
import { createReadSummaryHandler, createReadConsoleObservationsHandler } from "./routes/read-operations.ts";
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
import { registerMarketRoutes } from "./routes/market-routes.ts";
import { registerWoodpeckerRoutes } from "./routes/woodpecker-routes.ts";
import { registerIamRoutes } from "./routes/iam-routes.ts";
import { createAdminAuthPolicy, canOperate } from "./auth-policy.ts";
import type { AuthCtx } from "./auth-policy.ts";
import { WoodpeckerSettingsSchema } from "./server-context.ts";
import type { AdminServerContext, JobLike, LeaseLike } from "./server-context.ts";
import { errFlash, cpError, leaseCost, leaseTenant } from "./views.ts";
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
  "/legacy-route-dispositions.js": { file: "legacy-route-dispositions.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/jobs/create.js": { file: "screens/jobs/create.js", contentType: "text/javascript; charset=utf-8" },
  "/screens/images/candidates.js": { file: "screens/images/candidates.js", contentType: "text/javascript; charset=utf-8" },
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
// The three bounded legacy JSON reads the single Admin-Web UI still consumes.
// Browser navigations to these paths are served the SPA shell before any
// fetch, so the registered handlers only ever serve authenticated JSON.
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
   * SEP05 (#732): the single-UI composition is unconditional — this is only
   * the trusted Admin-Web build directory, never derived from a request path.
   */
  adminWebDistDir: z.string().default(DEFAULT_ADMIN_WEB_DIST_DIR),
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
  const app = Fastify({ logger: false, trustProxy: ["127.0.0.1", "::1", "::ffff:127.0.0.1"] });

  // ---- single-UI static shell (the ONLY browser presentation) ----------------
  // The SPA shell owns every browser GET and HEAD; JSON/API requests and the
  // three bounded legacy JSON compatibility reads still reach their existing
  // authenticated route registrars below. Unknown /api/** requests fall
  // through to the router and keep the JSON-only 404 (never SPA HTML).
  app.addHook("onRequest", async (request, reply) => {
    if (request.method !== "GET" && request.method !== "HEAD") return;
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
      if (request.method === "HEAD") {
        // HEAD answers with the same status/headers and no body (P2).
        reply.header("content-length", body.byteLength);
        return reply.send();
      }
      return reply.send(body);
    } catch {
      return reply.status(503).header("cache-control", "no-store")
        .send({ ok: false, error: { code: "admin_web_build_missing" } });
    }
  });

  // HEAD on unknown routes answers with status/headers only (no body), the
  // same JSON-only 404 contract as GET (P2).
  app.setNotFoundHandler((req, reply) => {
    if (req.method === "HEAD") return reply.status(404).type("application/json; charset=utf-8").send();
    return reply.status(404).send({ message: `Route ${req.method}:${req.url} not found`, error: "Not Found", statusCode: 404 });
  });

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

  /**
   * Non-presentational error document for POST actions that previously
   * rendered an SSR error page. The old page chrome is gone; this minimal
   * document only carries the escaped error text. Form-based compatibility
   * posts from the Admin-Web shell receive redirects instead (see
   * ./ui/compat-post-routes.ts and the images/market registrars).
   */
  function page(auth: AuthCtx, title: string, _active: string, body: string, _refresh = false): string {
    void auth;
    return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>${title}</title></head><body><main>${body}</main></body></html>`;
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
  // registration order; the route-inventory identity test locks the
  // observable verb/URL/status surface.

  // auth routes (login/logout + T01 guard). GET /login is served by the shell;
  // POST /login/logout remain the compatibility actions.
  registerAuthRoutes(app, { store, bootstrapCreated: bootstrap.created });

  // ---- JSON API (token/session authed, for the single Admin-Web UI + integrations)

  app.get("/api/v1/me", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    return { username: auth.user.username, role: auth.user.role, tenant: auth.user.tenant };
  });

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
  app.get("/api/v1/summary", createReadSummaryHandler(operationReads));
  // W01 U02 trusted origin: CP I/O occurs inside authenticated Admin,
  // caller-supplied telemetry provenance labels are never accepted as proof.
  app.get("/api/v1/console/observations", createReadConsoleObservationsHandler(operationReads));

  // legacy POST /jobs (verbatim, registrar-owned; legacy position preserved)
  registerJobSubmitRoute(app, ctx);

  // legacy POST /jobs/:id/cancel (verbatim, registrar-owned)
  registerJobCancelRoute(app, ctx);

  // legacy lease operations (verbatim, registrar-owned; the old SSR instance
  // detail page is gone — deep links are served by the shell)
  registerLeaseOperationRoutes(app, ctx);

  // images / nodes / diagnostics domains (POST actions verbatim; the bounded
  // GET reads are JSON-only compatibility endpoints)
  registerImageRoutes(app, ctx);
  registerNodeRoutes(app, ctx);
  registerDiagnosticsRoutes(app, ctx);

  // settings / market / woodpecker / identity domains (POST actions verbatim)
  registerSettingsRoutes(app, ctx);
  registerMarketRoutes(app, ctx);
  registerWoodpeckerRoutes(app, ctx);
  registerIamRoutes(app, ctx);

  // ---- successor Admin-Web JSON gateway (single-UI composition, unconditional)
  registerAdminWebJsonRoutes(app, ctx);
  registerAdminWebPoolRoutes(app, ctx);
  registerAdminWebJobDetailRoutes(app, ctx);
  registerAdminWebImageRoutes(app, ctx);
  registerAdminWebSshRoutes(app, ctx);
  registerAdminWebIdentityRoutes(app, ctx);
  registerAdminWebResourceRoutes(app, ctx);
  registerIntegrationsRoutes(app, ctx);

  // ---- API002 authenticated application API (S4 first holder, #127) ---------
  const applicationTransport = createApplicationAssertionTransport({
    baseUrl: config.controlPlaneUrl,
    channel: {
      secret: config.applicationAssertionSecret ?? null,
      keyId: config.applicationAssertionKeyId,
    },
  });
  registerEnvironmentsV2Routes(app, ctx, { authority: applicationTransport });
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

  // UX001/UX002/W01 legacy POST compatibility actions (environment lifecycle,
  // execution, workload create). Their SSR pages are gone; the actions stay
  // registered with unchanged auth/CSRF/tenant/audit authority and call the
  // same API002 route stack through app.inject with the request's session.
  registerEnvironmentCompatPostRoutes(app, ctx, {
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
        .then((res) => ({ status: res.statusCode, body: parseJsonSafe(res.body) }));
    },
  });

  return { app, store, config, readContext };
}

function parseJsonSafe(raw: string | Buffer | null): unknown {
  if (raw == null) return undefined;
  try {
    return JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
  } catch {
    return undefined;
  }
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
    adminWebDistDir: process.env.ECF_ADMIN_WEB_DIST_DIR ?? undefined,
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

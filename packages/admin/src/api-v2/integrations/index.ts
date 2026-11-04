/**
 * SEP04-D (#731) — integrations/diagnostics JSON domain (Woodpecker, MCP,
 * reports, verification). JSON only; backend owns credentials, RBAC, audit,
 * runtime and authorization. This registrar is intentionally NOT mounted by
 * server.ts — central composition is #760; tests import this module directly
 * and #760 may mount it as one unit.
 *
 * Authority map (no second implementations):
 * - Woodpecker settings/scaler/status: composed verbatim from
 *   ../../routes/admin-web-ci.ts — the single existing authority.
 * - MCP capability/status: ONLY from the authoritative source injected via
 *   `ctx.integrations.mcpStatus`; absent/failing sources stay UNKNOWN /
 *   UNAVAILABLE and are never rendered healthy/zero.
 * - Reports/verification: reads stay in ../../inspection/local-reports.ts
 *   (fd-pinned, bounded, secret-scrubbed); these routes are read-only and
 *   forward truncated/unavailable state verbatim.
 * - Audit: already authoritative at GET /api/v2/admin/audit
 *   (admin-web-json.ts); this domain does not duplicate it.
 */
import type { FastifyInstance } from "fastify";
import type { AdminServerContext } from "../../server-context.ts";
import { registerAdminWebCiRoutes } from "../../routes/admin-web-ci.ts";
import { listLocalReports, readLocalReport } from "../../inspection/local-reports.ts";
import type { McpStatusSource } from "./mcp-status.ts";
import { mcpUnknown, mcpUnavailable, projectMcpSnapshot } from "./mcp-status.ts";
import { projectReportList, projectVerificationList, reportDetailStatus } from "./reports.ts";

/** Runtime ports owned by this domain, injected by the composition root (#760). */
export interface IntegrationsDomainRuntime {
  /** Authoritative registered MCP capability/status feed. Absent = UNKNOWN. */
  mcpStatus?: McpStatusSource;
}

export interface IntegrationsDomainContext extends AdminServerContext {
  integrations?: IntegrationsDomainRuntime;
}

export type IntegrationsRouteRegistrar =
  (app: FastifyInstance, ctx: IntegrationsDomainContext) => void;

export const registerIntegrationsRoutes: IntegrationsRouteRegistrar = (app, ctx) => {
  const { requireJsonRole, tenantFilter, config } = ctx;
  const headers = (reply: { header(n: string, v: string): unknown }) => {
    reply.header("cache-control", "no-store");
    reply.header("vary", "Cookie, Authorization");
    reply.header("x-content-type-options", "nosniff");
  };
  const noQuery = (req: { query?: unknown }): boolean =>
    Object.keys((req.query ?? {}) as Record<string, unknown>).length === 0;
  /** Deployment-wide integration facts: pin to the effective tenant like CI routes. */
  const tenantPinned = (auth: { user: { tenant: string } }): boolean =>
    Boolean(config.effectiveTenant) && config.effectiveTenant === tenantFilter(auth as never);

  // Woodpecker settings/scaler/status: single authority composed verbatim.
  registerAdminWebCiRoutes(app, ctx);

  /**
   * MCP capability/status from the authoritative registered source only.
   * No source registered → 200 with state "unknown" (nulls preserved).
   * Source throws or returns malformed data → typed 503; still nulls.
   */
  app.get("/api/v2/admin/integrations/mcp", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (!tenantPinned(auth))
      return reply.status(503).send({ ok: false, error: { code: "deployment_tenant_unverified" } });
    if (!noQuery(req))
      return reply.status(400).send({ ok: false, error: { code: "invalid_query" } });
    const source = ctx.integrations?.mcpStatus;
    if (!source) {
      const projection = mcpUnknown();
      return reply.send({ ok: true, ...projection });
    }
    let projection;
    try {
      projection = projectMcpSnapshot(await source.snapshot());
    } catch {
      projection = mcpUnavailable();
    }
    if (projection.state === "unavailable") {
      return reply.status(503).send({
        ok: false,
        error: { code: projection.reason ?? "mcp_status_unavailable" },
        state: projection.state, source: projection.source,
        observedAt: projection.observedAt, healthy: null, tools: null,
      });
    }
    return reply.send({ ok: true, ...projection });
  });

  /** Read-only bounded report list; truncated/unavailable forwarded verbatim. */
  app.get("/api/v2/admin/integrations/reports", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (!noQuery(req))
      return reply.status(400).send({ ok: false, error: { code: "invalid_query" } });
    const result = await listLocalReports(config.reportsDir);
    return reply.send(projectReportList(result, new Date().toISOString()));
  });

  /**
   * Read-only single report detail. The name grammar and fd-pinned open live
   * in local-reports.ts: traversal and symlink names fail closed as
   * not_found/unavailable. Content is CQ07B-redacted JSON — served as JSON,
   * so no HTML/XSS sink exists here.
   */
  app.get("/api/v2/admin/integrations/reports/:name", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    const name = (req.params as { name: string }).name ?? "";
    const result = await readLocalReport(config.reportsDir, name);
    if (result.state !== "complete" || result.content === null || result.name === null) {
      return reply.status(reportDetailStatus(result.state)).send({
        ok: false,
        error: { code: result.state },
        reason: result.reason,
      });
    }
    let report: unknown;
    try {
      report = JSON.parse(result.content);
    } catch {
      return reply.status(422).send({ ok: false, error: { code: "invalid" } });
    }
    return reply.send({ ok: true, name: result.name, report, observedAt: new Date().toISOString() });
  });

  /**
   * Verification parity: read-only projection over the verification reports.
   * No diagnostic action is exposed here; mutation requires an explicitly
   * authorized server contract which this domain does not add.
   */
  app.get("/api/v2/admin/integrations/verification", async (req, reply) => {
    headers(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (!noQuery(req))
      return reply.status(400).send({ ok: false, error: { code: "invalid_query" } });
    const result = await listLocalReports(config.reportsDir);
    return reply.send(projectVerificationList(result, new Date().toISOString()));
  });
};

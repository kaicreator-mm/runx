/**
 * T09 (#612) — diagnostics handlers (selftest + system topology), extracted
 * verbatim from server.ts. The F299-01 topo feed guards (lease/job feeds fail
 * closed on CP outage; effective-tenant filter before any render fact) are
 * preserved line-for-line; auth/CSRF/tenant come from the injected policy.
 */
import type { FastifyInstance } from "fastify";
import { EcfError } from "@ecf/contracts";
import { esc, flash, pill, refreshButton, table } from "../pages.ts";
import { asArray, cpError, leaseTenant } from "../views.ts";
import type { AdminRouteRegistrar, JobLike, LeaseLike } from "../server-context.ts";
import type { SelfTestCheck } from "../server-types.ts";

export const registerDiagnosticsRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { runtime, cp, requireRole, tenantFilter, page, csrfField } = ctx;

  // ---- selftest (dev runtime) ----------------------------------------------------

  app.get("/selftest", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (true) { // SEP05: single-UI composition — this route is JSON-only
      reply.header("cache-control", "no-store");
      return reply.send({ ok: true, available: Boolean(runtime.selfTest) });
    }
  });

  app.post("/selftest", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.selfTest) return reply.status(404).send({ error: { code: "not_found", message: "dev runtime not injected" } });
    const accept = typeof req.headers.accept === "string" ? req.headers.accept.toLowerCase() : "";
    void accept; // SEP05: single-UI composition — JSON-only
    const jsonMode = true;
    let result: { pass: boolean; checks: SelfTestCheck[] };
    try {
      result = await runtime.selfTest();
    } catch (err) {
      if (jsonMode) {
        reply.header("cache-control", "no-store");
        return reply.status(500).send({ ok: false, error: { code: "selftest_failed" } });
      }
      return reply.type("text/html").send(
        page(auth, "Selftest", "selftest", `<h1>自检失败</h1><div class="flash err">${esc(err instanceof Error ? err.message : String(err))}</div><a href="/selftest">返回</a>`),
      );
    }
    if (jsonMode) {
      reply.header("cache-control", "no-store");
      return reply.send({ ok: true, pass: result.pass, checks: result.checks });
    }
    const rows = result.checks.map((c) => [
      pill(c.pass ? "Completed" : "Failed"),
      `<span class="mono">${esc(c.name)}</span>`,
      esc(c.detail),
    ]);
    return reply.type("text/html").send(
      page(
        auth,
        "Selftest",
        "selftest",
        `<h1>自检结果 ${result.pass ? pill("Completed") : pill("Failed")}</h1>
        ${table(["结果", "检查项", "详情"], rows)}
        <p><a href="/selftest">← 重新运行</a></p>`,
      ),
    );
  });



};

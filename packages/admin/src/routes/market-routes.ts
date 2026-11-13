/**
 * T09 (#612) — market quote handlers (page + poller start/stop/now),
 * extracted verbatim from server.ts. Admin-only poller controls keep their
 * exact 30-86400s bound, persistence and audit actions; auth/CSRF come from
 * the injected policy closures.
 */
import type { FastifyInstance } from "fastify";
import { card, esc, escAttr, flash, fmtTime, table } from "../pages.ts";
import { errFlash, sparkline } from "../views.ts";
import type { AdminRouteRegistrar } from "../server-context.ts";

export const registerMarketRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { store, runtime, requireRole, page, csrfField, audit } = ctx;
  const wantsJson = (req: { headers: { accept?: string } }): boolean =>
    req.headers.accept?.toLowerCase().includes("application/json") === true;

  // ---- 报价（市场行情轮询）--------------------------------------------------------

  app.get("/market", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    if (true) { // SEP05: single-UI composition — this route is JSON-only
      reply.header("cache-control", "no-store");
      if (!runtime.marketPoller) {
        return reply.send({ ok: true, available: false, status: null, savedIntervalSeconds: null,
          observedAt: new Date().toISOString() });
      }
      try {
        const status = runtime.marketPoller.status();
        let savedIntervalSeconds: number | null = null;
        try {
          const raw = store.getSetting("marketPoller");
          const saved = raw ? JSON.parse(raw) as { intervalSeconds?: unknown } : {};
          if (typeof saved.intervalSeconds === "number" &&
              Number.isSafeInteger(saved.intervalSeconds) &&
              saved.intervalSeconds >= 30 && saved.intervalSeconds <= 86400) {
            savedIntervalSeconds = saved.intervalSeconds;
          }
        } catch { /* invalid persisted preference remains UNKNOWN */ }
        return reply.send({ ok: true, available: true, status, savedIntervalSeconds,
          observedAt: new Date().toISOString() });
      } catch {
        return reply.status(503).send({ ok: false, error: { code: "market_status_unavailable" } });
      }
    }
  });

  app.post("/market/poller/preview", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const json = wantsJson(req);
    const previewFailure = (message: string) => json
      ? reply.status(422).send({ ok: false, error: { code: "invalid_preview" } })
      : reply.redirect("/market?err=" + encodeURIComponent(message));
    // Preview is an interactive SSR form action, not a bearer-token API.
    if (auth.via !== "session") {
      return reply.status(403).send({ error: { code: "forbidden", message: "interactive session required" } });
    }
    const raw = req.body;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return previewFailure("轮询计划无效，请刷新并重新填写");
    }
    const body = raw as Record<string, unknown>;
    const allowed = new Set(["_csrf", "_form_revision", "interval_mode", "interval_seconds"]);
    if (Object.keys(body).some((key) => !allowed.has(key))) {
      return previewFailure("轮询计划包含未知字段，请刷新并重新填写");
    }
    if (body["_form_revision"] !== "market-interval-ui-v2-r1") {
      return previewFailure("轮询表单已过期，请刷新并重新填写");
    }
    const mode = body["interval_mode"];
    let seconds: number;
    if (mode === "recommended" && !("interval_seconds" in body)) {
      seconds = 300;
    } else if (mode === "custom" && typeof body["interval_seconds"] === "string" &&
      /^(?:0|[1-9][0-9]*)$/.test(body["interval_seconds"])) {
      seconds = Number(body["interval_seconds"]);
      if (!Number.isSafeInteger(seconds) || seconds < 30 || seconds > 86400) {
        return previewFailure("自定义轮询间隔必须为 30–86400 秒的整数");
      }
    } else {
      return previewFailure("轮询计划无效，请刷新并重新填写");
    }
    return json
      ? reply.send({ ok: true, mode, intervalSeconds: seconds })
      : reply.redirect("/market?form_mode=" + mode + "&form_interval=" + seconds);
  });

  app.post("/market/poller/start", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const json = wantsJson(req);
    if (!runtime.marketPoller) return reply.status(404).send({ error: { code: "not_found", message: "market poller not injected" } });
    const body = (req.body ?? {}) as Record<string, string>;
    const seconds = Number(body.interval_seconds);
    if (!Number.isSafeInteger(seconds) || seconds < 30 || seconds > 86400) {
      return json
        ? reply.status(422).send({ ok: false, error: { code: "invalid_interval" } })
        : reply.redirect("/market?err=" + encodeURIComponent("轮询间隔需在 30 秒 - 86400 秒之间"));
    }
    runtime.marketPoller.start(seconds * 1000);
    store.setSetting("marketPoller", JSON.stringify({ intervalSeconds: seconds }));
    audit(auth, "market.start", `${seconds}s`, `启动报价轮询（每 ${seconds} 秒一次）`);
    return json
      ? reply.send({ ok: true, accepted: true, intervalSeconds: seconds })
      : reply.redirect("/market?ok=" + encodeURIComponent(`轮询已启动（每 ${seconds} 秒一次），立即执行了首次轮询`));
  });

  app.post("/market/poller/stop", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const json = wantsJson(req);
    if (!runtime.marketPoller) return reply.status(404).send({ error: { code: "not_found", message: "market poller not injected" } });
    runtime.marketPoller.stop();
    audit(auth, "market.stop", "", "停止报价轮询");
    return json ? reply.send({ ok: true, accepted: true })
      : reply.redirect("/market?ok=" + encodeURIComponent("轮询已停止"));
  });

  app.post("/market/poller/now", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const json = wantsJson(req);
    if (!runtime.marketPoller) return reply.status(404).send({ error: { code: "not_found", message: "market poller not injected" } });
    try {
      await runtime.marketPoller.pollNow();
      return json ? reply.send({ ok: true, accepted: true })
        : reply.redirect("/market?ok=" + encodeURIComponent("已刷新"));
    } catch (err) {
      return json
        ? reply.status(502).send({ ok: false, error: { code: "poll_failed" } })
        : reply.redirect("/market?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });
};

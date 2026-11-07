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
    if (wantsJson(req) || ctx.config.enableAdminWebShell) {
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
    const q = req.query as Record<string, string>;
    if (!runtime.marketPoller) {
      return reply.type("text/html").send(
        page(auth, "报价", "market", `<h1>报价</h1><div class="flash err">行情轮询仅在 <code class="k">ecf admin --dev</code> 模式下可用。</div>`),
      );
    }
    const st = runtime.marketPoller.status();
    const saved = (() => {
      try {
        const raw = store.getSetting("marketPoller");
        return raw ? (JSON.parse(raw) as { intervalSeconds?: number }) : {};
      } catch {
        return {};
      }
    })();
    // 报价走势：从轮询历史里取该 provider/region 的 min_spot 序列（≤ 最近 50 点）画 sparkline
    const history = st.history ?? [];
    const spotSeries = new Map<string, (number | null)[]>();
    for (const h of history) {
      for (const r of h.regions) {
        const key = `${r.provider}|${r.region}`;
        const arr = spotSeries.get(key) ?? [];
        arr.push(r.min_spot);
        spotSeries.set(key, arr);
      }
    }
    const rows = st.regions.map((r) => [
      esc(r.provider),
      esc(r.region),
      String(r.offers),
      r.error
        ? `<span style="color:var(--bad)">${esc(r.error)}</span>`
        : r.top
            .map(
              (o) =>
                `<div>${esc(o.instance_type)} ${o.vcpu}C/${o.memory_gib}G · <b>${esc(o.price_per_hour)} ${esc(o.currency)}/h</b>${o.billing === "spot" ? ` · 中断率 ${o.interruption_rate != null ? esc(o.interruption_rate) : "?"}` : " · 按量"} <a href="/jobs/new?cpu=${escAttr(o.vcpu)}&mem=${escAttr(o.memory_gib)}&regions=${escAttr(r.region)}" title="以此规格预填提交表单">用此规格</a></div>`,
            )
            .join("") || '<span class="muted">（无报价）</span>',
      sparkline((spotSeries.get(`${r.provider}|${r.region}`) ?? []).slice(-50)),
    ]);
    const isAdmin = auth.user.role === "admin";
    const previewMode = q.form_mode;
    const previewRaw = q.form_interval;
    const previewSeconds = typeof previewRaw === "string" && /^(?:0|[1-9][0-9]*)$/.test(previewRaw)
      ? Number(previewRaw)
      : Number.NaN;
    const preview = isAdmin && Number.isSafeInteger(previewSeconds) &&
      previewSeconds >= 30 && previewSeconds <= 86400 &&
      ((previewMode === "recommended" && previewSeconds === 300) || previewMode === "custom")
      ? { mode: previewMode, seconds: previewSeconds }
      : undefined;
    const previewNotice = preview
      ? `<div class="flash ok" role="status">计划预览（尚未保存或启动）：${preview.mode === "recommended" ? "推荐模式" : "自定义模式"}，每 ${preview.seconds} 秒。</div>`
      : "";
    const selectedInterval = preview?.seconds ?? Math.round((saved.intervalSeconds ?? st.intervalMs / 1000));
    const controls = isAdmin
      ? `<div class="form-row">
          <form method="post" action="/market/poller/start" class="inline">
            ${csrfField(auth)}
            轮询间隔 <input name="interval_seconds" type="number" min="30" max="86400" value="${selectedInterval}" required style="width:90px"> 秒
            <button type="submit">${st.running ? "应用并重启轮询" : "启动轮询"}</button>
          </form>
          ${
            st.running
              ? `<form method="post" action="/market/poller/stop" class="inline">${csrfField(auth)}<button class="danger" type="submit">停止</button></form>`
              : ""
          }
          <form method="post" action="/market/poller/now" class="inline">${csrfField(auth)}<button class="ghost" type="submit">立即刷新</button></form>
        </div>`
      : "";
    return reply.type("text/html").send(
      page(
        auth,
        "报价",
        "market",
        `<h1>报价（云市场行情）</h1>${errFlash(q.err)}${flash("ok", q.ok)}${previewNotice}
        <p class="muted">定时轮询各厂商各区域的实例报价（与调度器同源的市场数据）。间隔可调（30 秒 - 24 小时），最小 30 秒以免触发云厂商限流。</p>
        <div class="cards">
          ${card("状态", st.running ? "轮询中" : "已停止")}
          ${card("间隔", `${Math.round(st.intervalMs / 1000)} 秒`)}
          ${card("已轮询", `${st.runs} 次`)}
          ${card("上次耗时", st.durationMs != null ? `${st.durationMs} ms` : "—")}
          ${card("上次时间", st.lastRunAt ? fmtTime(st.lastRunAt) : "—")}
        </div>
        ${st.lastError ? flash("err", `上次轮询有错误：${esc(st.lastError)}`) : ""}
        ${controls}
        <h2>最新快照${st.lastRunAt ? `（${fmtTime(st.lastRunAt)}）` : ""}</h2>
        ${table(["云商", "区域", "报价数", "最便宜的三档", "最低 Spot 走势"], rows, st.runs === 0 ? "尚未轮询——点「启动轮询」或「立即刷新」" : "")}`,
        st.running,
      ),
    );
  });

  // Product/L2 frozen legacy preview route. It validates the dynamic form
  // contract and redirects with a normalized preview only; it never starts
  // the poller, persists settings, or writes audit state.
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

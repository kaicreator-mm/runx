/**
 * T09 (#612) — Woodpecker CI integration handlers (leases page, settings,
 * scaler start/stop), extracted verbatim from server.ts. The S01 (#275)
 * secret-handling property is preserved: stored apiToken/preProvisionedTokens
 * are NEVER echoed back into any form or response; blank secret fields on
 * save keep the stored credentials.
 */
import type { FastifyInstance } from "fastify";
import { esc, escAttr, flash, fmtTime, pager, paginate, pill, refreshButton, table } from "../pages.ts";
import { asArray, errFlash } from "../views.ts";
import { WoodpeckerSettingsSchema } from "../server-context.ts";
import type { AdminRouteRegistrar } from "../server-context.ts";
import type { WoodpeckerSettings } from "../server-types.ts";

export const registerWoodpeckerRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { store, runtime, cp, requireRole, canOperate, page, csrfField, audit } = ctx;

  app.post("/woodpecker/settings", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    // S01 (#275): the form never carries the stored secrets back, so blank
    // secret fields mean "keep the previous credential" — never a wipe.
    let previous: WoodpeckerSettings | null = null;
    try {
      const raw = store.getSetting("woodpecker");
      previous = raw ? WoodpeckerSettingsSchema.parse(JSON.parse(raw)) : null;
    } catch {
      previous = null;
    }
    const preProvisionedRaw = (body.preProvisionedTokens ?? "").trim();
    const parsed = WoodpeckerSettingsSchema.safeParse({
      serverUrl: (body.serverUrl ?? "").trim(),
      agentServerUrl: (body.agentServerUrl ?? "").trim(),
      apiToken: (body.apiToken ?? "").trim() || previous?.apiToken || "",
      agentImage: (body.agentImage ?? "").trim(),
      preProvisionedTokens:
        preProvisionedRaw === "" && previous
          ? previous.preProvisionedTokens
          : preProvisionedRaw
            .split(/\r?\n/)
            .map((t) => t.trim())
            .filter(Boolean),
    });
    if (!parsed.success) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent("服务器地址必填"));
    }
    store.setSetting("woodpecker", JSON.stringify(parsed.data));
    audit(auth, "woodpecker.settings", parsed.data.serverUrl, "保存 CI 连接配置");
    return reply.redirect("/woodpecker?ok=" + encodeURIComponent("连接配置已保存"));
  });

  app.post("/woodpecker/scaler/start", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.ciScaler) return reply.status(404).send({ error: { code: "not_found", message: "ci scaler not injected" } });
    const raw = store.getSetting("woodpecker");
    let settings: WoodpeckerSettings;
    try {
      settings = WoodpeckerSettingsSchema.parse(raw ? JSON.parse(raw) : undefined);
    } catch {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent("请先正确填写连接配置（服务器地址必填）"));
    }
    const missing: string[] = [];
    if (!settings.apiToken) missing.push("管理 API Token");
    if (!settings.agentImage) missing.push("Agent 镜像（digest 锁定）");
    if (missing.length > 0) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent("缺少：" + missing.join("、")));
    }
    try {
      await runtime.ciScaler.start(settings);
      audit(auth, "woodpecker.scaler.start", settings.serverUrl, "启动 CI 扩缩容");
      return reply.redirect("/woodpecker?ok=" + encodeURIComponent("扩缩容已启动（每 15 秒对账一次队列）"));
    } catch (err) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/woodpecker/scaler/stop", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.ciScaler) return reply.status(404).send({ error: { code: "not_found", message: "ci scaler not injected" } });
    try {
      await runtime.ciScaler.stop();
      audit(auth, "woodpecker.scaler.stop", "", "停止 CI 扩缩容");
      return reply.redirect("/woodpecker?ok=" + encodeURIComponent("扩缩容已停止"));
    } catch (err) {
      return reply.redirect("/woodpecker?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });
};

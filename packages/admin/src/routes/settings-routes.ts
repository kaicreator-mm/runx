/**
 * T09 (#612) — settings handlers (SSH public keys + submit defaults),
 * extracted verbatim from server.ts. Admin-only mutations keep their exact
 * validation, audit actions and redirect envelopes; auth/CSRF/tenant come
 * from the injected policy closures.
 */
import type { FastifyInstance } from "fastify";
import { esc, escAttr, flash, pill, table } from "../pages.ts";
import { readSubmitDefaults } from "../services/submit-defaults.ts";
export { readSubmitDefaults } from "../services/submit-defaults.ts";
import type { AdminRouteRegistrar } from "../server-context.ts";

export const registerSettingsRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { store, runtime, requireRole, page, csrfField, audit } = ctx;

  // ---- 设置：SSH 公钥 + 提交默认值 ----------------------------------------------

  app.post("/settings/keys/add", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.sshKeys) return reply.status(404).send({ error: { code: "not_found", message: "ssh keys runtime not injected" } });
    const body = (req.body ?? {}) as Record<string, string>;
    try {
      await runtime.sshKeys.add(body.name ?? "", body.publicKey ?? "");
      if (body.makeDefault === "on") await runtime.sshKeys.setDefault(body.name ?? "");
      audit(auth, "sshkey.add", body.name ?? "", body.makeDefault === "on" ? "添加公钥并设为默认" : "添加公钥");
      return reply.redirect("/settings?ok=" + encodeURIComponent(`公钥 ${body.name} 已添加`));
    } catch (err) {
      return reply.redirect("/settings?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/settings/keys/delete", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.sshKeys) return reply.status(404).send({ error: { code: "not_found", message: "ssh keys runtime not injected" } });
    const name = ((req.body ?? {}) as Record<string, string>).name ?? "";
    try {
      await runtime.sshKeys.remove(name);
      audit(auth, "sshkey.delete", name, "删除公钥");
      return reply.redirect("/settings?ok=" + encodeURIComponent(`公钥 ${name} 已删除`));
    } catch (err) {
      return reply.redirect("/settings?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/settings/keys/default", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    if (!runtime.sshKeys) return reply.status(404).send({ error: { code: "not_found", message: "ssh keys runtime not injected" } });
    const name = ((req.body ?? {}) as Record<string, string>).name ?? "";
    try {
      await runtime.sshKeys.setDefault(name);
      audit(auth, "sshkey.default", name, "切换默认公钥");
      return reply.redirect("/settings?ok=" + encodeURIComponent(`默认公钥已切换为 ${name}`));
    } catch (err) {
      return reply.redirect("/settings?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/settings/defaults", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    // SEP02-03-BASE (#759) reconciliation: baseline parse/store behavior
    // (the candidate's typed ui-v2 form parser is out-of-scope).
    const body = (req.body ?? {}) as Record<string, string>;
    const regions = (body.regions ?? "")
      .split(/[,，\s]+/)
      .map((r) => r.trim())
      .filter(Boolean);
    store.setSetting("submitDefaults", JSON.stringify({ provider: body.provider ?? "", regions }));
    audit(auth, "settings.defaults", body.provider || "不限", `保存提交默认值（默认区域 ${regions.join("、") || "—"}）`);
    return reply.redirect("/settings?ok=" + encodeURIComponent("提交默认值已保存"));
  });
};

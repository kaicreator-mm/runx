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

  app.get("/settings", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    const isAdmin = auth.user.role === "admin";
    const keys = runtime.sshKeys?.list() ?? [];
    const keyRows = keys.map((k) => [
      `<span class="mono">${esc(k.name)}</span>${k.isDefault ? ` ${pill("active")}` : ""}`,
      `<span class="mono" style="word-break:break-all">${esc(k.publicKey.slice(0, 40))}…</span>`,
      k.source === "env" ? "环境变量（只读）" : "手工添加",
      isAdmin
        ? (k.isDefault ? "" : `<form method="post" action="/settings/keys/default" class="inline">${csrfField(auth)}<input type="hidden" name="name" value="${escAttr(k.name)}"><button class="ghost" type="submit">设为默认</button></form> `) +
          (k.source === "manual"
            ? `<form method="post" action="/settings/keys/delete" class="inline">${csrfField(auth)}<input type="hidden" name="name" value="${escAttr(k.name)}"><button class="danger" type="submit">删除</button></form>`
            : "")
        : "",
    ]);
    const keysSection = runtime.sshKeys
      ? `<h2>SSH 公钥（临时登录弹性实例用，§10.1）</h2>
        ${table(["名称", "公钥", "来源", "操作"], keyRows, keys.length === 0 ? "还没有公钥——添加一个，或在环境变量 ECF_SSH_PUBLIC_KEY(S) 里配置" : "")}
        ${
          isAdmin
            ? `<form method="post" action="/settings/keys/add" class="form-row">
              ${csrfField(auth)}
              <input name="name" placeholder="名称（如 ops-2026）" required style="width:160px">
              <input name="publicKey" placeholder="ssh-ed25519 AAAA… you@host" required style="flex:1;min-width:300px">
              <label style="color:var(--muted)"><input type="checkbox" name="makeDefault" checked> 设为默认</label>
              <button type="submit">添加</button>
            </form>
            <p class="muted">默认公钥会绑定到新创建的弹性实例；提交任务时也可按任务另选。环境变量密钥删除请清理对应变量。</p>`
            : `<p class="muted">仅 admin 角色可管理公钥。</p>`
        }`
      : `<h2>SSH 公钥</h2><p class="muted">公钥管理仅在 <code class="k">ecf admin --dev</code> 模式下可用。</p>`;
    const d = readSubmitDefaults(store);
    // SEP02-03-BASE (#759) reconciliation: the staged candidate's ui-v2
    // dynamic-form settings section lives in EXCLUDED (out-of-scope) files;
    // the legacy SSR form below is the frozen baseline behavior, restored
    // verbatim so the legacy route inventory stays byte-equivalent.
    const defaultsSection = isAdmin
      ? `<h2>提交任务的默认值</h2>
        <form method="post" action="/settings/defaults" class="form-row">
          ${csrfField(auth)}
          默认云厂商
          <select name="provider">
            <option value="">不限</option>
            ${(runtime.providers?.length ? runtime.providers : [{ name: "aliyun" }, { name: "tencent" }]).map((p) => `<option value="${escAttr(p.name)}"${d.provider === p.name ? " selected" : ""}>${esc(p.name)}</option>`).join("")}
          </select>
          默认区域 <input name="regions" placeholder="留空=主地域；多个逗号分隔" value="${escAttr(d.regions.join(", "))}" style="flex:1;min-width:200px">
          <button type="submit">保存</button>
        </form>`
      : "";
    return reply.type("text/html").send(
      page(
        auth,
        "设置",
        "settings",
        `<h1>设置</h1>${flash("err", q.err)}${flash("ok", q.ok)}
        ${keysSection}
        ${defaultsSection}`,
      ),
    );
  });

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

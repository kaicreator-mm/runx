/**
 * T09 (#612) — identity & access handlers (users, own account, API tokens,
 * JSON /api/v1/me), extracted verbatim from server.ts. The S01 (#275)
 * effective-tenant pins (users/tokens listing and mutation guards, one shared
 * deny, no existence oracle) and the T01 (#604) F-A01 mint-time role
 * vocabulary check are preserved line-for-line. Auth/CSRF/tenant come from
 * the injected policy closures — never re-implemented here.
 */
import type { FastifyInstance } from "fastify";
import { esc, escAttr, flash, pill, table } from "../pages.ts";
import type { AdminStore } from "../users.ts";
import { isAdminRole } from "../users.ts";
import type { AdminRole } from "../users.ts";
import { canOperate } from "../auth-policy.ts";
import type { AdminRouteRegistrar, AuthCtx } from "../server-context.ts";
import { parseNewUserForm, renderCreateUserForm } from "../ui-v2/administration/create-user.ts";

export const registerIamRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { store, requireRole, tenantFilter, page, csrfField, audit } = ctx;

  // ---- users (admin only) -----------------------------------------------------

  app.get("/users", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    // S01 (#275 F293-03): the listing is pinned to the deployment-effective
    // tenant — foreign-tenant user rows (usernames/roles/metadata) never render
    // for any admin principal, and the pins for foreign users in the round-1
    // mutation guards keep the no-existence-oracle property (one shared deny).
    const tenant = tenantFilter(auth);
    const rows = store.listUsers()
      .filter((u) => u.tenant === tenant)
      .map((u) => [
      `<span class="mono">${esc(u.username)}</span>`,
      pill(u.role),
      esc(u.tenant),
      esc(String(u.created_at).slice(0, 10)),
      u.disabled ? pill("disabled") : pill("active"),
      u.username !== auth.user.username
        ? `<form method="post" action="/users/${escAttr(u.username)}/${u.disabled ? "enable" : "disable"}" class="inline">${csrfField(auth)}<button class="${u.disabled ? "" : "danger"}" type="submit">${u.disabled ? "启用" : "禁用"}</button></form>
           <form method="post" action="/users/${escAttr(u.username)}/password" class="inline">${csrfField(auth)}<input name="password" type="password" placeholder="新密码" required minlength="8" style="width:110px"><button class="ghost" type="submit">重置密码</button></form>`
        : `<span class="muted">（当前账号）</span>`,
    ]);
    return reply.type("text/html").send(
      page(
        auth,
        "用户",
        "users",
        `<h1>用户管理</h1>${flash("err", q.err)}${flash("ok", q.ok)}
        ${table(["用户名", "角色", "租户", "创建", "状态", "操作"], rows)}
        ${renderCreateUserForm({
          role: auth.user.role,
          authVia: auth.via,
          csrf: auth.csrf,
          tenant: auth.user.tenant,
        })}`,
      ),
    );
  });

  app.post("/users", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const v2 = raw["_form_revision"] !== undefined ? parseNewUserForm(raw) : null;
    if (v2 && !v2.ok) {
      return reply.redirect("/users?err=" + encodeURIComponent("用户表单无效（" + v2.code + "）"));
    }
    const body: Record<string, string> = v2?.ok
      ? { ...v2.value, tenant: auth.user.tenant }
      : (req.body ?? {}) as Record<string, string>;
    try {
      // S01 (#275): user identities are pinned to the deployment-effective
      // tenant — a foreign-tenant creation is rejected before any store write.
      if (body.tenant != null && body.tenant !== "" && body.tenant !== auth.user.tenant) {
        throw new Error("用户租户固定为本部署租户，拒绝跨租户创建");
      }
      if ((body.password ?? "").length < 8) throw new Error("密码至少 8 位");
      store.createUser(body.username ?? "", body.password ?? "", body.role as AdminRole, body.tenant || auth.user.tenant);
      audit(auth, "user.create", body.username ?? "", `创建用户（角色 ${body.role}，租户 ${body.tenant || auth.user.tenant}）`);
      return reply.redirect("/users?ok=" + encodeURIComponent(`已创建 ${body.username}`));
    } catch (err) {
      return reply.redirect("/users?err=" + encodeURIComponent(err instanceof Error ? err.message : String(err)));
    }
  });

  app.post("/users/:name/:action", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const { name, action } = req.params as { name: string; action: string };
    if (name === auth.user.username) return reply.redirect("/users?err=" + encodeURIComponent("不能禁用自己"));
    // S01 (#275): authorize the target user's tenant before the mutation.
    const target = store.findUser(name);
    if (!target || target.tenant !== auth.user.tenant) {
      return reply.redirect("/users?err=" + encodeURIComponent("用户不存在或不可见"));
    }
    store.setUserDisabled(name, action === "disable");
    audit(auth, action === "disable" ? "user.disable" : "user.enable", name, action === "disable" ? "禁用账号" : "启用账号");
    return reply.redirect("/users");
  });

  app.post("/users/:name/password", async (req, reply) => {
    const auth = requireRole("admin")(req, reply);
    if (!auth) return reply;
    const { name } = req.params as { name: string };
    const body = (req.body ?? {}) as Record<string, string>;
    // S01 (#275): authorize the target user's tenant before the rotation.
    const target = store.findUser(name);
    if (!target || target.tenant !== auth.user.tenant) {
      return reply.redirect("/users?err=" + encodeURIComponent("用户不存在或不可见"));
    }
    if ((body.password ?? "").length < 8) {
      return reply.redirect("/users?err=" + encodeURIComponent("密码至少 8 位"));
    }
    store.setPassword(name, body.password ?? "");
    audit(auth, "user.password", name, "重置登录密码");
    return reply.redirect("/users?ok=" + encodeURIComponent(`已重置 ${name} 的密码`));
  });

  // ---- own account (any role) -------------------------------------------------

  app.get("/account", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const q = req.query as Record<string, string>;
    return reply.type("text/html").send(
      page(
        auth,
        "我的账号",
        "",
        `<h1>我的账号</h1>${flash("err", q.err)}${flash("ok", q.ok)}
        <p>用户 <code class="k">${esc(auth.user.username)}</code> · 角色 <code class="k">${esc(auth.user.role)}</code> · 租户 <code class="k">${esc(auth.user.tenant)}</code></p>
        <h2>修改密码</h2>
        <form method="post" action="/account/password" class="form-row">
          ${csrfField(auth)}
          <input name="old_password" type="password" placeholder="当前密码" required>
          <input name="new_password" type="password" placeholder="新密码（至少 8 位）" required minlength="8">
          <button type="submit">修改</button>
        </form>`,
      ),
    );
  });

  app.post("/account/password", async (req, reply) => {
    const auth = requireRole("viewer")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    if ((body.new_password ?? "").length < 8) {
      return reply.redirect("/account?err=" + encodeURIComponent("新密码至少 8 位"));
    }
    if (!store.authenticate(auth.user.username, body.old_password ?? "")) {
      return reply.redirect("/account?err=" + encodeURIComponent("当前密码不正确"));
    }
    store.setPassword(auth.user.username, body.new_password ?? "");
    return reply.redirect("/account?ok=" + encodeURIComponent("密码已更新"));
  });

  // ---- api tokens --------------------------------------------------------------

  app.get("/tokens", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    return reply.type("text/html").send(page(auth, "API 令牌", "tokens", tokensPageBody(store, auth, tenantFilter, csrfField)));
  });

  app.post("/tokens", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const body = (req.body ?? {}) as Record<string, string>;
    // T01 (#604) F-A01: mint fails closed on any role outside the real
    // ADMIN_ROLES vocabulary, before any store write.
    if (typeof body.role !== "string" || !isAdminRole(body.role)) {
      return reply.status(400).send({
        error: { code: "validation", message: `unknown role: ${String(body.role ?? "").slice(0, 32)}` },
      });
    }
    const role = body.role as AdminRole;
    if (role === "admin" && auth.user.role !== "admin") {
      return reply.redirect("/tokens?err=" + encodeURIComponent("仅 admin 可签发 admin token"));
    }
    // S01 (#275): token credentials are pinned to the deployment-effective
    // tenant — a foreign-tenant mint is rejected before any store write.
    const tenant = tenantFilter(auth);
    if (body.tenant != null && body.tenant !== "" && body.tenant !== tenant) {
      return reply.redirect("/tokens?err=" + encodeURIComponent("令牌租户固定为本部署租户，拒绝跨租户签发"));
    }
    const { token } = store.createApiToken(body.name ?? "token", role, tenant);
    audit(auth, "token.create", body.name ?? "token", `签发 API 令牌（角色 ${role}，租户 ${tenant}）`);
    return reply.type("text/html").send(page(auth, "API 令牌", "tokens", tokensPageBody(store, auth, tenantFilter, csrfField, token)));
  });

  app.post("/tokens/:id/revoke", async (req, reply) => {
    const auth = requireRole("operator")(req, reply);
    if (!auth) return reply;
    const id = (req.params as { id: string }).id;
    // S01 (#275): a foreign-tenant token cannot be revoked through this route.
    const target = store.listApiTokens().find((t) => t.id === Number(id));
    if (target && target.tenant !== auth.user.tenant) {
      return reply.redirect("/tokens?err=" + encodeURIComponent("令牌不存在或不可见"));
    }
    store.revokeApiToken(Number(id));
    audit(auth, "token.revoke", id, "吊销 API 令牌");
    return reply.redirect("/tokens");
  });
};

// S01 (#275): the tokens page body is shared by GET and POST — a minted
// token's one-time plaintext renders in the POST RESPONSE ONLY, never in a
// redirect Location (no token material in any URL).
function tokensPageBody(
  store: AdminStore,
  auth: AuthCtx,
  tenantFilter: (auth: AuthCtx) => string,
  csrfField: (auth: AuthCtx) => string,
  minted?: string,
): string {
  const qNew = minted != null
    ? `<div class="flash ok">新令牌（仅显示一次）：<code class="k mono">${esc(minted)}</code></div>`
    : "";
  // S01 (#275 F293-03): pinned listing — foreign-tenant token rows (names,
  // roles, metadata) never render, on GET and on the mint response alike.
  const tenant = tenantFilter(auth);
  const rows = store.listApiTokens()
    .filter((t) => t.tenant === tenant)
    .map((t) => [
    `<span class="mono">${esc(t.name)}</span>`,
    pill(t.role),
    esc(t.tenant),
    esc(String(t.created_at).slice(0, 10)),
    t.revoked_at ? pill("revoked") : pill("active"),
    !t.revoked_at
      ? `<form method="post" action="/tokens/${t.id}/revoke" class="inline">${csrfField(auth)}<button class="danger" type="submit">吊销</button></form>`
      : "",
  ]);
  const createForm =
    canOperate(auth)
      ? `<h2>签发 Token</h2>
      <form method="post" action="/tokens" class="form-row">
        ${csrfField(auth)}
        <input name="name" placeholder="名称（如 ci-bot）" required>
        <select name="role">${["viewer", "operator", ...(auth.user.role === "admin" ? ["admin"] : [])].map((r) => `<option value="${r}">${r}</option>`).join("")}</select>
        <input name="tenant" placeholder="租户" value="${escAttr(auth.user.tenant)}">
        <button type="submit">签发</button>
      </form>
      <p class="muted">Bearer 用法：<code class="k">Authorization: Bearer ecf-...</code>（明文仅显示一次）。</p>`
      : "";
  return `<h1>API 令牌</h1>${qNew}${table(["名称", "角色", "租户", "创建", "状态", "操作"], rows)}${createForm}`;
}

/**
 * SEP04-C (#730) — Admin-Web identity JSON boundary (users list, user
 * enable/disable, admin password reset, self password change).
 *
 * Backend owns auth/tenant/status truth; no HTML, no redirects. Identity,
 * role, CSRF and the tenant pin all come from the injected auth-policy
 * closures (./auth-policy.ts) — never re-implemented here. Route-param
 * usernames travel as `~:name` (the "~" sentinel survives WHATWG dot-segment
 * normalization for valid names like "..") and are validated against the
 * canonical contract in ../api-v2/identity/usernames.ts (same as users.ts
 * createUser): a non-canonical name is one shared 404 with zero Store/audit
 * side effect. Writes require an interactive session (Bearer tokens get
 * session_required); every success is audited; passwords are write-only and
 * never echoed.
 */
import type { AdminRouteRegistrar } from "../server-context.ts";
import type { AdminRole } from "../users.ts";
import {
  ACCOUNT_PASSWORD_REVISION,
  USER_PASSWORD_REVISION,
  USER_STATUS_REVISION,
  USER_CREATE_REVISION,
  identityFormsFor,
} from "../api-v2/identity/forms.ts";
import {
  changeOwnPassword,
  changeUserStatus,
  createTenantUser,
  listTenantUsers,
  resetUserPassword,
} from "../api-v2/identity/user-actions.ts";
import { usernameFromRouteParam } from "../api-v2/identity/usernames.ts";

/** Strict body whitelisting: any unknown key fails closed. */
function extractBody(body: unknown, allow: readonly string[]): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  return Object.keys(record).every((key) => allow.includes(key)) ? record : null;
}

function isPassword(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 && value.length <= 1024;
}

function isAdminRole(value: unknown): value is AdminRole {
  return value === "viewer" || value === "operator" || value === "admin";
}

export const registerAdminWebIdentityRoutes: AdminRouteRegistrar = (app, ctx) => {
  const { requireJsonRole, tenantFilter, store, audit } = ctx;
  const noStore = (reply: { header(name: string, value: string): unknown }) => {
    reply.header("cache-control", "no-store");
    reply.header("vary", "Cookie, Authorization");
    reply.header("x-content-type-options", "nosniff");
  };
  const err = (code: string) => ({ ok: false, error: { code } });

  /** Admin-only, tenant-pinned user listing; never returns password hashes. */
  app.get("/api/v2/admin/users", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("admin")(req, reply);
    if (!auth) return reply;
    const users = listTenantUsers(store, auth).map((u) => ({
      username: u.username,
      role: u.role,
      tenant: u.tenant,
      disabled: Boolean(u.disabled),
      createdAt: u.created_at,
    }));
    return reply.send({ ok: true, users, tenant: tenantFilter(auth) });
  });

  /** Admin-only user creation; tenant is pinned to the authenticated principal. */
  app.post("/api/v2/admin/users", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("admin")(req, reply);
    if (!auth) return reply;
    if (auth.via !== "session") return reply.status(403).send(err("session_required"));
    const body = extractBody(req.body, ["_csrf", "revision", "username", "password", "role"]);
    if (
      !body ||
      body.revision !== USER_CREATE_REVISION ||
      typeof body.username !== "string" ||
      !isPassword(body.password) ||
      !isAdminRole(body.role)
    ) {
      return reply.status(400).send(err("invalid_user_create"));
    }
    const decision = createTenantUser(store, auth, body.username, body.password, body.role);
    if (!decision.ok) {
      const status = decision.code === "user_exists" ? 409
        : decision.code === "tenant_unavailable" ? 403 : 400;
      return reply.status(status).send(err(decision.code));
    }
    const user = decision.user;
    audit(auth, "user.create", user.username, "Admin-Web 创建用户；租户绑定到创建者租户");
    return reply.status(201).send({
      ok: true,
      user: {
        username: user.username,
        role: user.role,
        tenant: user.tenant,
        disabled: Boolean(user.disabled),
        createdAt: user.created_at,
      },
    });
  });

  /** Form schemas for the identity screens; interactive sessions only. */
  app.get("/api/v2/admin/identity/forms", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    // One-time/identity forms are bound to the interactive principal only.
    if (auth.via !== "session") return reply.status(403).send(err("session_required"));
    return reply.send(identityFormsFor(auth.user.role === "admin"));
  });

  /** Admin enable/disable of another user (stale-state safe, audited). */
  app.post("/api/v2/admin/users/~:name/status", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("admin")(req, reply);
    if (!auth) return reply;
    if (auth.via !== "session") return reply.status(403).send(err("session_required"));
    const body = extractBody(req.body, ["_csrf", "revision", "disabled", "expectedDisabled"]);
    if (
      !body ||
      body.revision !== USER_STATUS_REVISION ||
      typeof body.disabled !== "boolean" ||
      typeof body.expectedDisabled !== "boolean"
    ) {
      return reply.status(400).send(err("invalid_user_status"));
    }
    const name = usernameFromRouteParam((req.params as { name: string }).name);
    const decision = changeUserStatus(store, auth, name, body.disabled, body.expectedDisabled);
    if (!decision.ok) {
      const status = decision.code === "not_found" ? 404
        : decision.code === "self_status_forbidden" ? 403 : 409;
      return reply.status(status).send(err(decision.code));
    }
    audit(auth, body.disabled ? "user.disable" : "user.enable", name, "Admin-Web 用户状态变更（会话已按状态失效）");
    return reply.send({ ok: true, disabled: body.disabled });
  });

  /** Admin password reset for another user; target sessions are revoked. */
  app.post("/api/v2/admin/users/~:name/password", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("admin")(req, reply);
    if (!auth) return reply;
    if (auth.via !== "session") return reply.status(403).send(err("session_required"));
    const body = extractBody(req.body, ["_csrf", "revision", "password"]);
    if (!body || body.revision !== USER_PASSWORD_REVISION || !isPassword(body.password)) {
      return reply.status(400).send(err("invalid_password_form"));
    }
    const name = usernameFromRouteParam((req.params as { name: string }).name);
    const decision = resetUserPassword(store, auth, name, body.password);
    if (!decision.ok) {
      const status = decision.code === "not_found" ? 404
        : decision.code === "use_account_password" ? 403 : 500;
      return reply.status(status).send(err(decision.code));
    }
    audit(auth, "user.password", name, "Admin-Web 管理员重置密码；目标会话失效");
    return reply.send({ ok: true, reauthRequired: true });
  });

  /** Self-service password change; verifies current password, revokes own sessions. */
  app.post("/api/v2/admin/account/password", async (req, reply) => {
    noStore(reply);
    const auth = requireJsonRole("viewer")(req, reply);
    if (!auth) return reply;
    if (auth.via !== "session") return reply.status(403).send(err("session_required"));
    const body = extractBody(req.body, ["_csrf", "revision", "oldPassword", "newPassword"]);
    if (
      !body ||
      body.revision !== ACCOUNT_PASSWORD_REVISION ||
      typeof body.oldPassword !== "string" ||
      !isPassword(body.newPassword)
    ) {
      return reply.status(400).send(err("invalid_account_password"));
    }
    const decision = changeOwnPassword(store, auth, body.oldPassword, body.newPassword);
    if (!decision.ok) return reply.status(403).send(err(decision.code));
    audit(auth, "account.password", auth.user.username, "Admin-Web 自助密码变更；会话失效");
    return reply.send({ ok: true, reauthRequired: true });
  });
};
